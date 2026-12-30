import { readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ChatMessage } from "./chat-types";
import { sessionManager } from "./sessions.server";
import type { SessionState } from "./sessions.server";

/**
 * The session-digest lane (docs/conductor.md — digest pipeline).
 *
 * Voir never runs a model, but the conductor needs cheap
 * "what is this chat about?" summaries of every session in the
 * fleet — too many to replay into context. So voir BATCHES the
 * material and seeds it into a designated digest agent (a normal
 * flagged folder, cheap model), whose reply lands through the
 * `set_digests` tool on the orchestration MCP server. The
 * digests are stored here and served to the conductor
 * (`session_digest` tool, `fleet_inventory` rows) and to the
 * session picker in classic voir.
 *
 * Flow:
 *
 *   agent-output chunk  →  markDirty (sessions.server hook;
 *                          replay included — resyncs should
 *                          refresh digests too)
 *   batcher timer       →  every VOIR_DIGEST_WINDOW_MS (60s),
 *                          take up to VOIR_DIGEST_BATCH_MAX (10)
 *                          dirty sessions, build material, seed
 *                          ONE conversation in the digest agent's
 *                          folder
 *   digest agent        →  replies by calling set_digests with
 *                          {folder, sessionId, text} per session
 *
 * Sessions grow between digests; a session is only re-digested
 * once it has ~10 new messages past its watermark (the batcher
 * re-checks at material-build time, so the dirty mark stays
 * cheap). No digest agent registered → the lane is inert (marks
 * stay in the dirty set; nothing seeds, nothing errors).
 */

// ── store ───────────────────────────────────────────────────────────

export interface DigestEntry {
  /** The one-line summary. */
  text: string;
  /** Epoch ms of the write (staleness bound for readers). */
  at: number;
  /** Transcript size at digest time — the watermark. */
  msgCount: number;
  /** Who wrote it ("<agent> · digest"). */
  by?: string;
}

interface DigestFile {
  version: 2;
  entries: Record<string, DigestEntry>;
  /**
   * The session lifecycle (docs/conductor.md — the worker list):
   * keyed the same way as entries, written by the same debounced
   * atomic write. Absent in v1 files (loaded as empty).
   */
  lifecycle: Record<string, LifecycleEntry>;
}

function storePath(): string {
  return join(
    process.env.VOIR_DATA_DIR ?? "dev-data",
    "session-digests.json",
  );
}

const KEY_SEP = "\u0000";
const keyOf = (folder: string, sessionId: string) =>
  `${folder}${KEY_SEP}${sessionId}`;

let cache: DigestFile | null = null;
let writeTimer: NodeJS.Timeout | null = null;
let writeQueued: DigestFile | null = null;

/** Sync lazy read (the session-status store pattern). */
function load(): DigestFile {
  if (cache) return cache;
  cache = { version: 2, entries: {}, lifecycle: {} };
  try {
    const raw = readFileSync(storePath(), "utf8");
    const parsed = JSON.parse(raw) as Partial<DigestFile>;
    if (parsed && typeof parsed === "object" && parsed.entries) {
      cache = {
        version: 2,
        entries: parsed.entries,
        lifecycle: parsed.lifecycle ?? {},
      };
    }
  } catch {
    // absent/corrupt → empty store; the write path recreates it.
  }
  return cache;
}

/** Debounced atomic write — chunks arrive in bursts; one write per. */
function scheduleWrite(): void {
  writeQueued = load();
  if (writeTimer) return;
  writeTimer = setTimeout(() => {
    writeTimer = null;
    const data = writeQueued;
    writeQueued = null;
    if (!data) return;
    void (async () => {
      try {
        const path = storePath();
        await mkdir(dirname(path), { recursive: true });
        const tmp = `${path}.${process.pid}.tmp`;
        await writeFile(tmp, JSON.stringify(data, null, 2) + "\n");
        await rename(tmp, path);
      } catch (err) {
        console.warn("[digest] store write failed:", (err as Error).message);
      }
    })();
  }, 1_500);
  writeTimer.unref?.();
}

// ── public store API ─────────────────────────────────────────────────

export const digestStore = {
  get(folder: string, sessionId: string): DigestEntry | undefined {
    return load().entries[keyOf(folder, sessionId)];
  },
  set(
    folder: string,
    sessionId: string,
    entry: DigestEntry,
  ): DigestEntry {
    const data = load();
    data.entries[keyOf(folder, sessionId)] = entry;
    scheduleWrite();
    return entry;
  },
  /** Everything, for fleet rows and tests. */
  all(): Array<{ folder: string; sessionId: string } & DigestEntry> {
    const out: Array<{ folder: string; sessionId: string } & DigestEntry> = [];
    for (const [k, v] of Object.entries(load().entries)) {
      const i = k.indexOf(KEY_SEP);
      if (i === -1) continue;
      out.push({ folder: k.slice(0, i), sessionId: k.slice(i + 1), ...v });
    }
    return out;
  },
};

/** A digest is "fresh" for a week; older reads as stale. */
const FRESH_MS = 7 * 24 * 3600 * 1000;

export function digestFresh(folder: string, sessionId: string): DigestEntry | undefined {
  const e = digestStore.get(folder, sessionId);
  if (!e) return undefined;
  if (Date.now() - e.at > FRESH_MS) return undefined;
  return e;
}

// ── material builder (pure, shared with the session_digest tool) ────

const EXCERPT = 240;

function clip(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > EXCERPT ? flat.slice(0, EXCERPT - 1) + "…" : flat;
}

function firstUserText(messages: ChatMessage[]): string | null {
  for (const m of messages) {
    if (m.role === "user" && m.kind === "text" && m.text) return m.text;
  }
  return null;
}

function lastUserText(messages: ChatMessage[]): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "user" && m.kind === "text" && m.text) return m.text;
  }
  return null;
}

function lastAgentText(messages: ChatMessage[]): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "agent" && m.kind === "text" && m.text) return m.text;
  }
  return null;
}

export interface DigestMaterial {
  folder: string;
  sessionId: string;
  title: string | null;
  msgCount: number;
  firstUser: string | null;
  lastUser: string | null;
  lastAgent: string | null;
}

/** Build the digest material from a held transcript. Pure. */
export function buildDigestMaterial(
  folder: string,
  session: Pick<SessionState, "id" | "title" | "messages">,
): DigestMaterial {
  return {
    folder,
    sessionId: session.id,
    title: session.title ?? null,
    msgCount: session.messages.length,
    firstUser: firstUserText(session.messages),
    lastUser: lastUserText(session.messages),
    lastAgent: lastAgentText(session.messages),
  };
}

/** The material as the digest agent reads it in its prompt. */
export function renderDigestMaterial(m: DigestMaterial): string {
  const lines = [
    `session ${m.sessionId}`,
    `folder: ${m.folder}`,
    `title: ${m.title ?? "(untitled)"}`,
    `messages: ${m.msgCount}`,
  ];
  if (m.firstUser) lines.push(`first user turn: ${clip(m.firstUser)}`);
  if (m.lastUser) lines.push(`latest user turn: ${clip(m.lastUser)}`);
  if (m.lastAgent) lines.push(`latest agent reply: ${clip(m.lastAgent)}`);
  return lines.join("\n");
}

// ── dirty queue + batcher ───────────────────────────────────────────

/** How many new messages past the watermark before re-digesting. */
const RE_DIGEST_DELTA = 10;

const dirty = new Map<string, { folder: string; sessionId: string }>();
let batchTimer: NodeJS.Timeout | null = null;

function digestWindowMs(): number {
  const n = Number(process.env.VOIR_DIGEST_WINDOW_MS);
  return Number.isFinite(n) && n > 0 ? n : 60_000;
}

function digestBatchMax(): number {
  const n = Number(process.env.VOIR_DIGEST_BATCH_MAX);
  return Number.isFinite(n) && n > 0 ? n : 10;
}

/** The registered digest agent's folder, or null when none. */
export function digestFolder(): string | null {
  const state = sessionManager
    .listFolders()
    .find((f) => f.role === "digest");
  return state ? state.path : null;
}

/**
 * The sessions.server hook: an agent-output update landed.
 * Marks the session dirty — the batcher decides (at window
 * close) whether it grew enough to be worth re-digesting.
 * Cheap by contract (fires per chunk).
 */
export function markDigestDirty(
  folder: string | undefined,
  sessionId: string,
): void {
  if (!folder) return;
  dirty.set(`${folder}${KEY_SEP}${sessionId}`, { folder, sessionId });
  if (batchTimer) return;
  batchTimer = setTimeout(() => {
    batchTimer = null;
    void runBatch();
  }, digestWindowMs());
  batchTimer.unref?.();
}

/**
 * One-time backfill: when a digest agent first registers, mark
 * every known session dirty (the in-memory held set) so the
 * first batch seeds the store with the whole fleet's history.
 */
export function backfillDigests(): void {
  for (const state of sessionManager.listFolders()) {
    for (const session of state.sessions.values()) {
      dirty.set(`${state.path}${KEY_SEP}${session.id}`, {
        folder: state.path,
        sessionId: session.id,
      });
    }
  }
}

/**
 * Take the dirty set, build one batch prompt, seed the digest
 * conversation. Exported for tests (which shrink the window
 * and stub the seeding path).
 */
export async function runBatch(): Promise<{ seeded: number }> {
  const target = digestFolder();
  if (!target) {
    dirty.clear();
    return { seeded: 0 };
  }
  // Collect candidates up to the batch cap.
  const candidates: DigestMaterial[] = [];
  for (const { folder, sessionId } of dirty.values()) {
    if (candidates.length >= digestBatchMax()) break;
    const found = sessionManager.lookupAnywhere(sessionId);
    // Held in memory anywhere? Only held transcripts have
    // material; stubs are title-only (worth digesting too, from
    // their titles, but the material builder needs messages —
    // loading every stub here would boot an agent child per
    // session; skip them, the backfill's in-memory pass covers
    // what was ever opened).
    if (!found || found.session.stub) continue;
    dirty.delete(`${folder}${KEY_SEP}${sessionId}`);
    const m = buildDigestMaterial(folder, found.session);
    const prior = digestStore.get(folder, sessionId);
    if (prior && m.msgCount < prior.msgCount + RE_DIGEST_DELTA) continue;
    candidates.push(m);
  }
  if (candidates.length === 0) return { seeded: 0 };
  const prompt = [
    "Digest these voir sessions. For EACH session below, call the set_digests tool with",
    'arguments {"digests": [{"folder": …, "sessionId": …, "text": …}, …]} — one entry per',
    "session, text ≤ 200 chars of plain prose: what the session is about and where it",
    "stands now (decision/next step if visible). Read the first user turn for intent and",
    "the latest exchange for state.",
    "",
    ...candidates.map((m) => renderDigestMaterial(m)),
  ].join("\n");
  const d = new Date();
  const title = `digest batch ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  try {
    await sessionManager.seedConversation({
      folder: target,
      prompt,
      title,
      origin: { kind: "seed", from: "digest-pipeline", mute: true },
    });
    console.log(
      `[digest] seeded batch (${candidates.length} session${candidates.length === 1 ? "" : "s"}) → ${target}`,
    );
    return { seeded: candidates.length };
  } catch (err) {
    console.warn("[digest] batch seed failed:", (err as Error).message);
    return { seeded: 0 };
  }
}

/** Sessions pending digest (test visibility). */
export function dirtyDigestCount(): number {
  return dirty.size;
}

// ── the session lifecycle (docs/conductor.md — the worker list) ─────

/**
 * Where each session sits in its lifecycle, as the owner settled it:
 *
 *   active   — work in flight or expected (dispatch ⇒ active)
 *   waiting  — blocked on the owner; carries a one-line reason
 *   parked   — dormant by design; cron-seeded sessions ALWAYS park
 *              after settle (never done — the sweep must not eat them)
 *   ready    — the worker closed itself out through the close-out
 *              protocol (evidence: last test state, what was verified,
 *              the delivered one-liner, next: nothing)
 *   archived — the owner's spot-check checked it off; folded out of
 *              the list, transcript + search intact forever
 *
 * Dispatching into any state re-opens it (active). Machine proposes,
 * owner confirms: ONLY his tap archives — there is no auto-done.
 */
export type LifecycleState =
  | "active"
  | "waiting"
  | "parked"
  | "ready"
  | "archived";

export interface LifecycleEvidence {
  /** Last e2e/test/verify state, one line. */
  tests?: string;
  /** What was actually verified (not "everything"). */
  verified?: string;
  /** What was delivered, in one line. */
  delivered?: string;
}

export interface LifecycleEntry {
  state: LifecycleState;
  /** Epoch ms of the last transition. */
  at: number;
  /** waiting: the one-line reason (whose call it is). */
  reason?: string;
  /** ready: the close-out evidence. */
  evidence?: LifecycleEvidence;
}

/** The lifecycle store, in the same file as the digests (one DB). */
export const lifecycleStore = {
  get(folder: string, sessionId: string): LifecycleEntry | undefined {
    return load().lifecycle[keyOf(folder, sessionId)];
  },
  /** Everything, for fleet rows and tests. */
  all(): Array<{ folder: string; sessionId: string } & LifecycleEntry> {
    const out: Array<{ folder: string; sessionId: string } & LifecycleEntry> =
      [];
    for (const [k, v] of Object.entries(load().lifecycle)) {
      const i = k.indexOf(KEY_SEP);
      if (i === -1) continue;
      out.push({ folder: k.slice(0, i), sessionId: k.slice(i + 1), ...v });
    }
    return out;
  },
};

/** Raw write — the transition functions below are the callers. */
export function lifecycleSet(
  folder: string,
  sessionId: string,
  entry: Omit<LifecycleEntry, "at"> & { at?: number },
): LifecycleEntry {
  const data = load();
  const full: LifecycleEntry = { at: Date.now(), ...entry };
  data.lifecycle[keyOf(folder, sessionId)] = full;
  scheduleWrite();
  return full;
}

/**
 * Does this session exist in a cron lane? Cron-seeded sessions carry
 * their seeding marker (`[from: cron/…`, the conductor-log shape) in
 * their earliest message — recurring by type, never done.
 */
export function isCronSession(messages: Array<ChatMessage>): boolean {
  const first = messages.find((m) => m.kind === "text");
  return /^(\[from: cron\/|\[cron:)/.test(first?.text ?? "");
}

/**
 * Does a settled worker's closing text end with the ball in the
 * owner's court? Same vocabulary as the blocked-on-user derivation
 * (orchestrator.server.ts) — the one-line reason is the sentence.
 */
export function ownerActionReason(text: string): string | undefined {
  // Quoted spans are examples, not admissions: a report that cites
  // the trigger phrase ("I need Bjørn …") isn't the worker asking.
  // Strip short straight-quoted spans before scanning — under-
  // flagging is the right bias for a blocked flag; the next settle
  // or a real ask_user catches the honest case.
  const scan = text.replace(/"[^"\n]{1,120}"/g, " ");
  const m =
    /\b(?:needs?|waiting (?:on|for)|blocked (?:on|by)) (?:Bjørn|you|the user|your)\b/i.exec(
      scan,
    );
  if (!m) return undefined;
  const start = Math.max(
    scan.lastIndexOf(".", m.index),
    scan.lastIndexOf("\n", m.index),
    scan.lastIndexOf("\n\n", m.index),
  ) + 1;
  let end = -1;
  for (const stop of [".", "!", "?", "\n"]) {
    const i = scan.indexOf(stop, m.index + m[0].length);
    if (i !== -1 && (end === -1 || i < end)) end = i;
  }
  return scan
    .slice(start, end === -1 ? scan.length : end)
    .trim()
    .slice(0, 160)
    .trim();
}

/**
 * The one transition function — every lifecycle move in voir goes
 * through here, so the rules live in exactly one place (unit-
 * tested). Undefined `prev` reads as "never dispatched, no state":
 * only an explicit event creates a state; relays/cron settle paths
 * always carry enough context to make one.
 */
export function lifecycleTransition(
  prev: LifecycleEntry | undefined,
  event:
    | { kind: "dispatch" }
    | {
        kind: "settle";
        cron: boolean;
        ownerAction?: string;
        workerText?: string;
      }
    | {
        kind: "closeOut";
        cron: boolean;
        evidence: LifecycleEvidence;
      }
    | { kind: "ownerCheck" }
    | { kind: "needsMore"; reason?: string }
    | { kind: "setState"; state: LifecycleState; reason?: string },
): { state: LifecycleState; entry: Omit<LifecycleEntry, "at"> } {
  switch (event.kind) {
    case "dispatch": {
      // ③ dispatching re-opens — the only road out of archived/ready.
      return { state: "active", entry: { state: "active" } };
    }
    case "settle": {
      if (event.cron) {
        // ② cron is recurring by type — it parks after settle,
        // whether or not a close-out ever arrives.
        return {
          state: "parked",
          entry: { state: "parked", reason: "cron — settles park by type" },
        };
      }
      if (event.ownerAction) {
        return {
          state: "waiting",
          entry: {
            state: "waiting",
            reason: event.ownerAction,
          },
        };
      }
      // Plain settle: unlisted by the owner's rules — the state stays
      // (no fabrication; dispatch may still come, close-out may still
      // land). An unclassified fresh session stays active.
      return {
        state: prev?.state ?? "active",
        entry: prev ?? { state: "active" },
      };
    }
    case "closeOut": {
      // ② close-out never completes a cron session — it parks.
      if (event.cron) {
        return {
          state: "parked",
          entry: {
            state: "parked",
            reason: "cron — closes park, never done",
          },
        };
      }
      return {
        state: "ready",
        entry: { state: "ready", evidence: event.evidence },
      };
    }
    case "ownerCheck": {
      // ① the machine proposes (ready), the owner confirms.
      return { state: "archived", entry: { state: "archived" } };
    }
    case "needsMore": {
      return {
        state: "waiting",
        entry: {
          state: "waiting",
          reason: event.reason ?? "owner: needs more work",
        },
      };
    }
    case "setState": {
      return {
        state: event.state,
        entry: { state: event.state, reason: event.reason },
      };
    }
  }
}
