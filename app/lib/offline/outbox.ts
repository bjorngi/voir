/**
 * The outbox engine (docs/offline.md — write half): one send seam
 * (`sendOrStage`) for every sender of user messages, one flush loop,
 * one state machine, all verified by server ack — never by
 * navigator.onLine, which lies (wifi captive portals).
 *
 *   queued → sending → (acked: removed | queued: network down, backoff)
 *                     → failed: the server REPLIED no (needs a human:
 *                       retry/discard; never auto-retries past itself)
 *
 * Boot-time reconciliation turns stale `sending` entries (a session
 * that died mid-POST) back to `queued` — a state field's value is
 * advice, not truth; acks are the only removal authority.
 */

import { useEffect, useState } from "react";
import { sessionUrl } from "~/lib/urls";
import type { ComposerPayload } from "~/lib/composer-payload";
import type { ChatMessage } from "~/lib/chat-types";
import {
  outboxList,
  outboxPut,
  outboxRemove,
  onOutboxChanged,
  reconcileOutbox,
} from "./db";
import type { OutboxEntry } from "./outbox-types";

export type { OutboxEntry };

export { outboxList as listOutbox, outboxPut, outboxRemove, reconcileOutbox };

// ── the shared offline verdict (probe-based, never navigator.onLine) ──

type Listener = () => void;

const listeners = new Set<Listener>();
let offlineNow = false;
let probeInFlight: Promise<boolean> | null = null;

export function isOfflineNow(): boolean {
  return offlineNow;
}

export function onOfflineChange(fn: Listener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function setOffline(v: boolean): void {
  if (offlineNow === v) return;
  offlineNow = v;
  for (const fn of listeners) fn();
}

/**
 * One cheap reachability probe with a hard timeout; the truth this
 * module trusts. `navigator.onLine` is only a hint (captive portals
 * satisfy it while serving nothing).
 */
export function probeServer(timeoutMs = 2500): Promise<boolean> {
  probeInFlight ??= (async () => {
    try {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), timeoutMs);
      const res = await fetch("/healthz", {
        method: "HEAD",
        cache: "no-store",
        signal: ctl.signal,
      });
      clearTimeout(timer);
      // Any HTTP response — this one included — proves the server is
      // reachable: the dev vite server has no /healthz and answers
      // 404; production answers 200. Only a transport-level failure
      // (or the timeout) is offline. Never read res.ok here.
      setOffline(false);
    } catch {
      setOffline(true);
    } finally {
      const p = probeInFlight;
      probeInFlight = null;
      void p;
    }
    return !offlineNow;
  })();
  return probeInFlight;
}

// ── the send seam ────────────────────────────────────────────────────

/** The marker/regex contract lives server-side; the client only
 *  generates ids in the same vocabulary. */
export function newClientId(): string {
  return globalThis.crypto.randomUUID();
}

function formFor(entry: OutboxEntry): FormData {
  const body = new FormData();
  body.set("intent", "send");
  body.set("clientSend", "1");
  const payload = { ...entry.payload, clientId: entry.id };
  body.set("payload", JSON.stringify(payload));
  return body;
}

export type SendOutcome =
  | { ok: true; id: string; duplicate?: boolean }
  | { staged: true; entry: OutboxEntry }
  | { error: string; status?: number };

/**
 * One send seam for every sender (composer, voice, question-card
 * answers; the service worker implements the same protocol for its
 * inline replies). Network-level failure stages to the outbox; a
 * server rejection (any HTTP response) is returned as an error —
 * "unknown session" must not masquerade as "will retry".
 */
export async function sendOrStage(
  folder: string,
  sessionId: string,
  payload: ComposerPayload,
  by?: "notification-reply",
): Promise<SendOutcome> {
  const clientId =
    typeof payload.clientId === "string" && payload.clientId
      ? payload.clientId
      : newClientId();
  const withId = { ...payload, clientId };
  const entry: OutboxEntry = {
    id: clientId,
    folder,
    sessionId,
    at: Date.now(),
    payload: {
      text: withId.text,
      resources: withId.resources,
      images: withId.images,
      medium: withId.medium,
    },
    state: "queued",
    by,
    attempts: 0,
  };
  let res: Response;
  try {
    const body = new FormData();
    body.set("intent", "send");
    body.set("clientSend", "1");
    body.set("payload", JSON.stringify(withId));
    res = await fetch(sessionUrl(folder, sessionId), {
      method: "post",
      body,
    });
  } catch {
    // No response at all: the network failed. Stage (by id, so the
    // eventual flush is idempotent) and report the optimistic state.
    // The first stage is a user gesture — request persistence here
    // (docs/offline.md — PWA lifecycle).
    void navigator.storage?.persist?.().catch(() => {});
    await outboxPut(entry);
    void ensureFlushLoop();
    void requestSync();
    return { staged: true, entry };
  }
  return parseSendResponse(res);
}

/** The service worker's flusher shares this decoder: plain JSON
 *  out of the `clientSend=1` contract. */
export async function parseSendResponse(res: Response): Promise<SendOutcome> {
  if (res.ok) {
    try {
      const data = (await res.json()) as { id?: string; duplicate?: boolean };
      return { ok: true, id: data.id ?? "", duplicate: data.duplicate };
    } catch {
      return { ok: true, id: "" };
    }
  }
  // Server said no — the truth of the matter; not stageable.
  let error = `server refused (${res.status})`;
  try {
    const data = (await res.json()) as { error?: string };
    if (data?.error) error = data.error;
  } catch {
    // Body unreadable (turbo-stream or empty) — the status carries it.
  }
  return { error, status: res.status };
}

// ── the flush loop ───────────────────────────────────────────────────

let flushing = false;
let stopped = false;
let backoffTimer: ReturnType<typeof setTimeout> | null = null;
let backoffAttempt = 0;

function announce(): void {
  for (const fn of listeners) fn();
}

export type FlushResult = {
  acked: number;
  failed: number;
  networkDown: boolean;
};

/**
 * One FIFO pass (docs/offline.md): strictly one POST in flight,
 * entries in stage order, verified by ack. Stops at the first
 * network-level failure (the server is unreachable — more attempts
 * would just burn battery) and parks behind the backoff timer.
 * Exported pure-ish for the service worker sw.js mirror + tests.
 */
export type FlushVerdict =
  | { kind: "acked"; id: string }
  | { kind: "failed"; id: string; error: string }
  | { kind: "networkDown"; id: string };

/**
 * One FIFO pass over entries against a POST-callback — the pure core
 * of the flush loop, shared by the page and (via the same decision
 * order) the service worker. Exported for the unit tests: the ack /
 * failed / network-stop matrix is the correctness contract.
 */
export async function flushCore(
  entries: OutboxEntry[],
  post: (
    entry: OutboxEntry,
  ) => Promise<{ res: Response } | { networkError: true }>,
): Promise<{ verdicts: FlushVerdict[]; stopOn: string | null }> {
  const verdicts: FlushVerdict[] = [];
  let stopOn: string | null = null;
  const queued = entries
    .filter((e) => e.state !== "failed")
    .sort((a, b) => a.at - b.at);
  for (const entry of queued) {
    const outcome = await post(entry);
    if ("networkError" in outcome) {
      verdicts.push({ kind: "networkDown", id: entry.id });
      stopOn = entry.id; // server unreachable — stop, keep queued
      break;
    }
    if (outcome.res.ok) {
      verdicts.push({ kind: "acked", id: entry.id });
      continue;
    }
    const parsed = await parseSendResponse(outcome.res);
    verdicts.push({
      kind: "failed",
      id: entry.id,
      error:
        "error" in parsed
          ? parsed.error
          : `server refused (${outcome.res.status})`,
    });
    // Keep going: a later entry may hit a session whose target
    // healed; failures are per-entry state, not loop state.
  }
  return { verdicts, stopOn };
}

/**
 * One FIFO pass (docs/offline.md): strictly one POST in flight,
 * entries in stage order, verified by ack. Stops at the first
 * network-level failure (the server is unreachable — more attempts
 * would just burn battery) and parks behind the backoff timer.
 */
export async function flushOutboxOnce(): Promise<FlushResult> {
  const out: FlushResult = { acked: 0, failed: 0, networkDown: false };
  const entries = await outboxList();
  const { verdicts } = await flushCore(entries, async (entry) => {
    try {
      return {
        res: await fetch(sessionUrl(entry.folder, entry.sessionId), {
          method: "post",
          body: formFor(entry),
        }),
      };
    } catch {
      return { networkError: true };
    }
  });
  for (const v of verdicts) {
    const entry = entries.find((e) => e.id === v.id);
    if (v.kind === "acked") {
      out.acked += 1;
      backoffAttempt = 0;
      await outboxRemove(v.id);
      continue;
    }
    if (v.kind === "failed" && entry) {
      entry.state = "failed";
      entry.lastError = v.error;
      entry.attempts += 1;
      await outboxPut(entry);
      out.failed += 1;
      continue;
    }
    if (v.kind === "networkDown" && entry) {
      entry.state = "queued";
      entry.attempts += 1;
      await outboxPut(entry);
      out.networkDown = true;
    }
  }
  announce();
  return out;
}

export function ensureFlushLoop(): void {
  if (flushing || stopped) return;
  flushing = true;
  void (async () => {
    try {
      const out = await flushOutboxOnce();
      if (out.networkDown) scheduleBackoffRetry();
      // Passes beyond the first arrive from the triggers (online,
      // visibility, tap) — never a self-arming loop.
    } finally {
      flushing = false;
    }
  })();
}

function scheduleBackoffRetry(): void {
  backoffAttempt = Math.min(backoffAttempt + 1, 6);
  const delay = Math.min(60_000, 10_000 * Math.pow(2, backoffAttempt - 1));
  if (backoffTimer) clearTimeout(backoffTimer);
  backoffTimer = setTimeout(() => {
    backoffTimer = null;
    ensureFlushLoop();
  }, delay);
  backoffTimer.unref?.();
}

/** Triggers (docs/offline.md): online event, page visible, manual. */
export function installFlushTriggers(): void {
  if (typeof window === "undefined") return;
  window.addEventListener("online", () => {
    // Re-probe, not just flush: the offline flag (and with it the
    // banner) must clear when connectivity returns.
    void probeServer().then((ok) => {
      if (ok) ensureFlushLoop();
    });
  });
  window.addEventListener("offline", () => setOffline(true));
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) ensureFlushLoop();
  });
}

/** Flush everything a human can see failed (retry explicit). */
export async function retryFailedEntry(id: string): Promise<void> {
  const entries = await outboxList();
  const entry = entries.find((e) => e.id === id);
  if (!entry || entry.state !== "failed") return;
  entry.state = "queued";
  entry.lastError = undefined;
  await outboxPut(entry);
  ensureFlushLoop();
}

export async function discardEntry(id: string): Promise<void> {
  await outboxRemove(id);
}

/** The Android-only opportunistic lane: Background Sync registration
 *  (iOS ignores it; the page-driven loop is the primary path). */
export function requestSync(): void {
  try {
    void navigator.serviceWorker?.ready.then((reg) =>
      (reg as ServiceWorkerRegistration & {
        sync?: { register: (tag: string) => Promise<void> };
      }).sync?.register("voir-outbox"),
    );
  } catch {
    // No SW / no bg-sync: page-driven flush is the whole story.
  }
}

/** Reconcile at boot (stale `sending` → `queued`, mirror restore). */
export async function bootOutbox(): Promise<OutboxEntry[]> {
  const entries = await reconcileOutbox();
  installFlushTriggers();
  void probeServer();
  return entries;
}

// ── the optimistic projection (docs/offline.md — staged ≠ sent) ──────

/**
 * Entries not yet in the transcript, as user messages: the pending
 * pill rides the entry's state (queued gray, failed rose-with-error).
 * Transcript outranks outbox by id — the ack + SSE message with the
 * same id converge the optimistic copy away.
 */
export function outboxMessages(
  entries: OutboxEntry[],
  transcript: ChatMessage[],
  sessionId: string,
): ChatMessage[] {
  const present = new Set(transcript.map((m) => m.id));
  const out: ChatMessage[] = [];
  for (const e of entries) {
    if (e.sessionId !== sessionId || present.has(e.id)) continue;
    const resourceLines = e.payload.resources
      .map((r) => "@" + r.name)
      .join("\n");
    out.push({
      id: e.id,
      role: "user",
      kind: "text",
      text: [e.payload.text, resourceLines].filter(Boolean).join("\n"),
      pending: true,
      at: e.at,
    });
  }
  return out;
}
// ── the React hooks ──────────────────────────────────────────────────

/**
 * The outbox entries, re-read whenever any mutation announces. The
 * UI is a projection of the store (docs/offline.md).
 */
export function useOutboxList(): OutboxEntry[] {
  const [entries, setEntries] = useState<OutboxEntry[]>([]);
  useEffect(() => {
    let alive = true;
    const read = () => {
      void outboxList().then((list) => {
        if (alive)
          setEntries([...list].sort((a, b) => a.at - b.at));
      });
    };
    read();
    const off = onOutboxChanged(read);
    return () => {
      alive = false;
      off();
    };
  }, []);
  return entries;
}

/** The reachability verdict as a hook state (probe-based truth). */
export function useOfflineFlag(): boolean {
  const [offline, setFlag] = useState(isOfflineNow());
  useEffect(
    () =>
      onOfflineChange(() => {
        setFlag(isOfflineNow());
      }),
    [],
  );
  // Also reprobe on regaining visibility (the phone wakes online
  // often before any request notices).
  useEffect(() => {
    const onVis = () => {
      if (!document.hidden) {
        void probeServer().then((ok) => setFlag(isOfflineNow()));
      }
    };
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, []);
  return offline;
}
