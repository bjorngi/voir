import { readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type {
  AgentRole,
  ConductorInfo,
  FleetRow,
  InputOrigin,
} from "./chat-types";
import { sessionUrl as fleetUrl } from "./urls";
import { sessionManager, setServerHooks, type FolderState, type TurnInput, type SessionState } from "./sessions.server";
import { activityOf } from "./sessions.server";
import { markDigestDirty, backfillDigests, digestFolder } from "./digests.server";
import {
  lifecycleStore,
  lifecycleSet,
  lifecycleTransition,
  isCronSession,
  ownerActionReason,
  type LifecycleEvidence,
} from "./digests.server";
import { parseAskUserInput } from "./ask-user";

/**
 * The orchestrator core (docs/conductor.md): the dispatch
 * registry, the conductor state (freeze / autopilot), the relay
 * loop, and the server-enforced dispatch budget. The MCP
 * surface (orchestrator-mcp.server.ts) and the /c surface
 * (routes/conductor.tsx) are thin layers over this module.
 *
 * Composition root for sessions.server's hooks: this module is
 * loaded lazily (sessions.server.ensureServerHooks) on the first
 * role registration or list prune, and registers the digest
 * dirty-marker, the registry prune and the role hooks at module
 * load. Its own init then scans already-registered folders, so
 * a registration that raced the dynamic import still gets
 * picked up (the 30s re-register loop also re-fires onRole).
 *
 * Never-waiting rule (docs/conductor.md — Never-waiting
 * mechanics): nothing here blocks a request on a running agent
 * turn. Dispatches and relays are seeds (fire-and-forget into
 * the worker's transcript); the relay loop is a subscription
 * (push when the worker settles); the fleet board is a poll.
 */

// ── env knobs ───────────────────────────────────────────────────────

/** Human turns grant this many dispatches (VOIR_CONDUCTOR_BUDGET). */
export function humanBudget(): number {
  const n = Number(process.env.VOIR_CONDUCTOR_BUDGET);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 3;
}

/** A relay seed grants at most this many follow-up dispatches
 *  (VOIR_CONDUCTOR_RELAY_GRANT). */
export function relayGrantMax(): number {
  const n = Number(process.env.VOIR_CONDUCTOR_RELAY_GRANT);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 1;
}

/** Autonomous chain cap: consecutive non-human conductor turns
 *  (VOIR_CONDUCTOR_CHAIN_MAX). */
export function chainMax(): number {
  const n = Number(process.env.VOIR_CONDUCTOR_CHAIN_MAX);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 3;
}

// ── dispatch registry (durable JSON store) ──────────────────────────

/**
 * One dispatch: the conductor session that owns a worker
 * session, the topic it dispatched under, and what the relay
 * loop should do when the worker settles. Persisted across voir
 * restarts ($VOIR_DATA_DIR/dispatch-registry.json) so a restart
 * mid-work never orphans a worker.
 */
export interface DispatchEntry {
  /** The conductor worktree (role-flagged folder). */
  conductorFolder: string;
  /** The conductor chat session that dispatched (reply anchor). */
  conductorSessionId: string;
  /** The worker worktree. */
  workerFolder: string;
  /** The worker chat session (dispatch target). */
  sessionId: string;
  /** Short topic handle — relay seeds quote it, rows show it. */
  topic: string;
  /** The worker session's title at dispatch time. */
  title?: string;
  /** Epoch ms of the dispatch. */
  at: number;
  /** Relay the worker's settle into the conductor chat? */
  report: boolean;
  /** Dispatch budget left in the owning conductor turn. */
  budgetLeft: number;
  /** Relay seeds delivered so far (one per worker settle). */
  relays: number;
}

interface RegistryFile {
  version: 1;
  entries: Record<string, DispatchEntry>;
}

const KEY_SEP = "\u0000";
const keyOf = (e: { workerFolder: string; sessionId: string }) =>
  `${e.workerFolder}${KEY_SEP}${e.sessionId}`;

function registryPath(): string {
  return join(
    process.env.VOIR_DATA_DIR ?? "dev-data",
    "dispatch-registry.json",
  );
}

let registryCache: RegistryFile | null = null;
let registryWriteTimer: NodeJS.Timeout | null = null;

/** Sync lazy read (session-status store pattern). */
function registryLoad(): RegistryFile {
  if (registryCache) return registryCache;
  registryCache = { version: 1, entries: {} };
  try {
    const parsed = JSON.parse(
      readFileSync(registryPath(), "utf8"),
    ) as RegistryFile;
    if (parsed && typeof parsed === "object" && parsed.entries) {
      registryCache = { version: 1, entries: parsed.entries };
    }
  } catch {
    // absent/corrupt → empty; the write path recreates it.
  }
  return registryCache;
}

/** Debounced atomic write (entries change one dispatch at a time). */
function registryPersist(): void {
  if (registryWriteTimer) return;
  registryWriteTimer = setTimeout(() => {
    registryWriteTimer = null;
    const data = registryCache;
    if (!data) return;
    void (async () => {
      try {
        const path = registryPath();
        await mkdir(dirname(path), { recursive: true });
        const tmp = `${path}.${process.pid}.tmp`;
        await writeFile(tmp, JSON.stringify(data, null, 2) + "\n");
        await rename(tmp, path);
      } catch (err) {
        console.warn(
          "[orchestrator] registry write failed:",
          (err as Error).message,
        );
      }
    })();
  }, 800);
  registryWriteTimer.unref?.();
}

// ── conductor state (per flagged folder) ────────────────────────────

interface ConductorState {
  frozen: boolean;
  autopilot: boolean;
}

const conductorStates = new Map<string, ConductorState>();

function stateFor(folder: string): ConductorState {
  let s = conductorStates.get(folder);
  if (!s) {
    s = { frozen: false, autopilot: true };
    conductorStates.set(folder, s);
  }
  return s;
}

// ── the orchestrator ────────────────────────────────────────────────

/** Role-flagged conductor folders (first-wins in the UI). */
export function conductorFolders(): FolderState[] {
  return sessionManager.listFolders().filter((f) => f.role === "conductor");
}

/** The /c surface's conductor: the most recently registered. */
export function primaryConductor(): FolderState | undefined {
  return conductorFolders()[0];
}

export function conductorInfo(folder: string): ConductorInfo {
  const s = stateFor(folder);
  const state = sessionManager
    .listFolders()
    .find((f) => f.path === folder);
  return {
    folder,
    agentName: state?.agentName,
    frozen: s.frozen,
    autopilot: s.autopilot,
  };
}

export function setConductorState(
  folder: string,
  patch: { frozen?: boolean; autopilot?: boolean },
): ConductorInfo {
  const s = stateFor(folder);
  if (patch.frozen !== undefined) s.frozen = patch.frozen;
  if (patch.autopilot !== undefined) s.autopilot = patch.autopilot;
  if (s.frozen) {
    console.log(`[orchestrator] ${folder}: FROZEN — dispatches halted`);
  }
  return conductorInfo(folder);
}

// ── registry ops ─────────────────────────────────────────────────────

export function registerEntry(entry: DispatchEntry): DispatchEntry {
  const reg = registryLoad();
  const key = keyOf(entry);
  // One entry per worker session: re-dispatching to an owned
  // session refreshes the topic/owner rather than stacking rows.
  reg.entries[key] = entry;
  armRelay(entry);
  registryPersist();
  return entry;
}

export function entryFor(
  workerFolder: string,
  sessionId: string,
): DispatchEntry | undefined {
  return registryLoad().entries[`${workerFolder}${KEY_SEP}${sessionId}`];
}

/** Every entry (fleet board, tests). */
export function listEntries(): DispatchEntry[] {
  return Object.values(registryLoad().entries);
}

/** Release ownership of a worker session (the board's ✕). */
export function unown(workerFolder: string, sessionId: string): boolean {
  const reg = registryLoad();
  const key = `${workerFolder}${KEY_SEP}${sessionId}`;
  const had = key in reg.entries;
  if (had) {
    delete reg.entries[key];
    registryPersist();
  }
  disarmRelay(workerFolder, sessionId);
  return had;
}

/**
 * Drop entries whose worker session the agent no longer knows
 * (the sessions.server prune hook — same known-id picture the
 * status store trusts) and all entries of a removed folder.
 */
function pruneFolderSessions(folder: string, known: Set<string>): void {
  const reg = registryLoad();
  let changed = false;
  for (const key of Object.keys(reg.entries)) {
    const e = reg.entries[key];
    if (e.workerFolder !== folder) continue;
    if (!known.has(e.sessionId)) {
      delete reg.entries[key];
      disarmRelay(folder, e.sessionId);
      changed = true;
    }
  }
  if (changed) registryPersist();
}

function dropFolderEntries(path: string): void {
  const reg = registryLoad();
  let changed = false;
  for (const key of Object.keys(reg.entries)) {
    const e = reg.entries[key];
    if (e.workerFolder === path || e.conductorFolder === path) {
      delete reg.entries[key];
      disarmRelay(e.workerFolder, e.sessionId);
      changed = true;
    }
  }
  if (changed) registryPersist();
}

// ── fleet board rows ────────────────────────────────────────────────

/** Explicitly naming the human as what the turn is waiting for —
 *  the conservative statement signal (a match anywhere in the
 *  worker's final message). Case-insensitive, name-flexible. */
const NEEDS_YOU =
  /\b(?:needs?|waiting (?:on|for)|blocked (?:on|by)) (?:Bjørn|you|the user|your)\b/i;

/** The sentence containing `m` — what the worker needs, as a
 *  one-line display string. */
function sentenceAround(text: string, m: RegExpExecArray): string {
  const start = Math.max(text.lastIndexOf(".", m.index), text.lastIndexOf("\n", m.index)) + 1;
  let end = -1;
  for (const stop of [".", "!", "?", "\n"]) {
    const i = text.indexOf(stop, m.index + m[0].length);
    if (i !== -1 && (end === -1 || i < end)) end = i;
  }
  return clip(text.slice(start, end === -1 ? text.length : end), 140);
}

/**
 * Blocked-on-user — the distinct state `waiting` deliberately
 * doesn't encode (docs/conductor.md): the session needs a word
 * from the human, not just idle-waiting. Two real signals, both
 * PURE derivations from the transcript (no stored state, so a
 * human turn on the session clears it on the next poll):
 *
 *   1. A pending ask_user — a tool call awaiting a human answer
 *      (machine relays `[from: …]` are not answers).
 *   2. The worker's final message explicitly naming the user as
 *      what it's waiting for ("I need Bjørn to …").
 *
 * Walked backward from the transcript tail: the first human
 * message ends the search (everything before it is history);
 * the first ask_user before that is the pending question.
 */
export function blockedOnUserOf(
  session: SessionState,
): { what: string; at: number } | undefined {
  const msgs = session.messages;
  let lastAgentText: string | null = null;
  let lastAgentAt = 0;
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (m.role === "user" && m.kind === "text") {
      // Machine-seeded turns ([from: …] relays, inbox seeds) are
      // not the human's answer — same rule as the client card.
      if (!(m.text ?? "").startsWith("[from:")) break; // older = answered history
      continue; // a relay — keep walking to the real tail
    }
    if (m.role === "agent" && m.kind === "tool" && m.title === "ask_user") {
      // Newer than every human message → still pending.
      const questions = parseAskUserInput(m.rawInput);
      const first = questions?.[0]?.question;
      return {
        what: first ? `answer the question: ${clip(first, 120)}` : "answer its question",
        at: m.at,
      };
    }
    if (m.role === "agent" && m.kind === "text" && lastAgentText === null) {
      lastAgentText = m.text ?? "";
      lastAgentAt = m.at;
    }
  }
  // No pending question: the worker's newest agent text (by
  // construction nothing human followed it) may name the user.
  if (lastAgentText) {
    // Quoted spans are examples, not admissions (docs/conductor.md —
    // the false positive that named this rule: a report citing the
    // trigger phrase verbatim flagged its own author). Strip short
    // straight-quoted spans before scanning — under-flagging is the
    // right bias for a blocked flag.
    const scan = lastAgentText.replace(/"[^"\n]{1,120}"/g, " ");
    const m = NEEDS_YOU.exec(scan);
    if (m)
      return { what: sentenceAround(scan, m), at: lastAgentAt };
  }
  return undefined;
}

/**
 * The fleet: every owned entry resolved to a live row. Entries
 * whose session isn't held right now (restart, never re-opened)
 * are dropped from the board — the registry keeps them until
 * the prune hook or a ✕ removes them.
 */
export function fleetRows(): FleetRow[] {
  const rows: FleetRow[] = [];
  const life = new Map(
    lifecycleStore.all().map((e) => [`${e.folder}\u0000${e.sessionId}`, e]),
  );
  for (const e of listEntries()) {
    const found = sessionManager.lookupSession(e.workerFolder, e.sessionId);
    if (!found) continue;
    const a = activityOf(found.state, found.session);
    // Archived sessions fold out of the list (the owner's tap;
    // transcript + search stay intact). The rows never lie.
    const l = life.get(`${e.workerFolder}\u0000${e.sessionId}`);
    if (l && l.state === "archived") continue;
    rows.push({
      sessionId: e.sessionId,
      folder: e.workerFolder,
      title: found.session.title ?? e.title,
      topic: e.topic,
      state: a.state,
      queued: a.queued,
      lastActivityAt: a.lastActivityAt,
      relays: e.relays,
      blockedOnUser: blockedOnUserOf(found.session),
      lifecycle: l
        ? {
            state: l.state,
            at: l.at,
            reason: l.reason,
            evidence: l.evidence,
          }
        : undefined,
    });
  }
  // Blocked rows first — they're the ones asking for a human. Then
  // the lifecycle order (active > waiting > ready > parked — the
  // list reads top-down as "what needs doing"), recency inside.
  const LIFE_RANK: Record<string, number> = {
    active: 0,
    waiting: 1,
    ready: 2,
    parked: 3,
    archived: 4,
  };
  rows.sort((a, b) => {
    if (!!a.blockedOnUser !== !!b.blockedOnUser)
      return a.blockedOnUser ? -1 : 1;
    const la = LIFE_RANK[a.lifecycle?.state ?? "active"];
    const lb = LIFE_RANK[b.lifecycle?.state ?? "active"];
    if (la !== lb) return la - lb;
    return b.lastActivityAt - a.lastActivityAt;
  });
  return rows;
}

// ── the relay loop ───────────────────────────────────────────────────

/**
 * Watch a worker session and relay each settle into the
 * conductor chat as a seeded turn — the "never stuck waiting"
 * mechanic. One relay per settle (each settle broadcasts
 * busy:false exactly once); the subscription lives as long as
 * the entry, so user-driven follow-up turns on the worker
 * relay too. Suppressed while a viewer watches the worker
 * stream (they're watching live; the conductor chat gets the
 * relay anyway — it is the transcript of record).
 */
const relayWatchers = new Map<string, () => void>();

function watcherKey(entry: Pick<DispatchEntry, "workerFolder" | "sessionId">) {
  return keyOf(entry);
}

function armRelay(entry: DispatchEntry): void {
  const key = watcherKey(entry);
  relayWatchers.get(key)?.();
  const unsubscribe = sessionManager.subscribe(entry.sessionId, (msg) => {
    void relayOnMessage(entry, msg);
  });
  relayWatchers.set(key, unsubscribe);
}

function disarmRelay(workerFolder: string, sessionId: string): void {
  const off = relayWatchers.get(`${workerFolder}${KEY_SEP}${sessionId}`);
  if (off) {
    off();
    relayWatchers.delete(`${workerFolder}${KEY_SEP}${sessionId}`);
  }
}

async function relayOnMessage(
  entryIn: DispatchEntry,
  msg: { kind: string; busy?: boolean; text?: string },
): Promise<void> {
  // Re-read the entry: unown() may have dropped it since the
  // watcher fired; and relays/budgets mutate on delivery.
  const entry = entryFor(entryIn.workerFolder, entryIn.sessionId);
  if (!entry || !entry.report) return;
  const isSettle = msg.kind === "busy" && msg.busy === false;
  const isError = msg.kind === "error";
  if (!isSettle && !isError) return;
  entry.relays += 1;
  registryPersist();
  const errorText = isError ? (msg.text ?? "turn failed") : undefined;
  await relaySeed(entry, errorText);
}

/**
 * Seed the relay turn into the conductor chat. The grant is the
 * autonomy bound: a relay may dispatch at most
 * min(budgetLeft, VOIR_CONDUCTOR_RELAY_GRANT) follow-ups.
 */
async function relaySeed(
  entry: DispatchEntry,
  errorText?: string,
): Promise<void> {
  // Resolve the conductor chat: the flagged folder's current
  // active session, else its newest held session, else a fresh
  // one. Never blocks on the agent — seeding an unheld session
  // is a normal create.
  const target = await relayTarget(entry.conductorFolder);
  if (!target) return;
  const found = sessionManager.lookupSession(
    entry.workerFolder,
    entry.sessionId,
  );
  const reply = errorText
    ? null
    : lastAgentTextOf(found?.session.messages ?? []);
  const grant = Math.min(
    entry.budgetLeft,
    relayGrantMax(),
  );
  const lines = [
    `[from: worker ${entry.topic}] state: ${errorText ? "errored" : "waiting"}`,
  ];
  if (errorText) lines.push(`Error: ${clip(errorText, 300)}`);
  else if (reply) lines.push(`Result: ${clip(reply, 600)}`);
  lines.push(`Open: voir:s:${entry.sessionId}`);
  if (grant <= 0 && !errorText) {
    lines.push("(follow-up budget exhausted — reply in the worker chat)");
  }
  const origin: InputOrigin = {
    kind: "relay",
    topic: entry.topic,
    grant,
  };
  try {
    await sessionManager.seedConversation({
      folder: entry.conductorFolder,
      sessionId: target.id,
      prompt: lines.join("\n"),
      origin,
    });
    // Lifecycle auto-transition on settle (docs/conductor.md —
    // worker list): cron sessions ALWAYS park; a closing text that
    // ends with the ball in the owner's court becomes waiting with
    // the one-line reason; anything else doesn't move the state
    // (close-out → ready is the protocol's other door).
    const t = lifecycleTransition(
      lifecycleStore.get(entry.workerFolder, entry.sessionId),
      {
        kind: "settle",
        cron: isCronSession(found?.session.messages ?? []),
        ownerAction: reply ? ownerActionReason(reply) : undefined,
      },
    );
    lifecycleSet(entry.workerFolder, entry.sessionId, t.entry);
    console.log(
      `[orchestrator] relayed "${entry.topic}" → conductor chat (grant ${grant})`,
    );
  } catch (err) {
    console.warn(
      `[orchestrator] relay seed failed (${entry.topic}):`,
      (err as Error).message,
    );
  }
}

async function relayTarget(
  conductorFolder: string,
): Promise<{ id: string } | null> {
  const state = sessionManager.getFolder(conductorFolder);
  if (!state) return null;
  if (state.activeSessionId) return { id: state.activeSessionId };
  let newest: { id: string; createdAt: number } | null = null;
  for (const s of state.sessions.values()) {
    if (!newest || s.createdAt > newest.createdAt) newest = s;
  }
  if (newest) return newest;
  try {
    const fresh = await sessionManager.createSession(
      conductorFolder,
      "conductor",
    );
    return { id: fresh.id };
  } catch {
    return null;
  }
}

function lastAgentTextOf(
  messages: Array<{ role: string; kind: string; text?: string }>,
): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "agent" && m.kind === "text" && m.text) return m.text;
  }
  return null;
}

function clip(text: string, len: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > len ? flat.slice(0, len - 1) + "…" : flat;
}

// ── the dispatch path (shared by the MCP tool + tests) ───────────────

export type DispatchRefusal =
  | { refused: "frozen"; frozen: true; note: string }
  | {
      refused: "confirm";
      frozen: false;
      autopilot: false;
      proposal: string;
      note: string;
    }
  | {
      refused: "budget";
      grant: number;
      spent: number;
      budgetLeft: number;
      note: string;
    }
  | { refused: "chain"; chain: number; max: number; note: string }
  | { refused: "unresolved"; note: string };

export type DispatchResult =
  | {
      ok: true;
      sessionId: string;
      folder: string;
      topic: string;
      created: boolean;
      budgetLeft: number;
      relays: boolean;
      url: string;
    }
  | DispatchRefusal;

/**
 * Server-enforced dispatch (docs/conductor.md — Autopilot by
 * default). ALL guardrails live here, never in the model's
 * prompt: freeze halts everything; autopilot off requires a
 * confirming re-call; the turn's origin grants the budget and
 * the chain counter brakes autonomous loops. A refusal is
 * structured data the model can read and surface as a card.
 *
 * `confirm` marks a re-call that already went through the
 * "confirm" refusal (the only thing autopilot-off accepts).
 */
export async function dispatchTo(opts: {
  conductorFolder: string;
  conductorSessionId: string;
  folder: string;
  topic: string;
  brief: string;
  title?: string;
  sessionId?: string;
  report?: boolean;
  confirm?: boolean;
}): Promise<DispatchResult> {
  const conductor = stateFor(opts.conductorFolder);
  if (conductor.frozen) {
    return {
      refused: "frozen",
      frozen: true,
      note: "The conductor is frozen — dispatches are halted. Ask the user to unfreeze on the fleet board.",
    };
  }
  if (!conductor.autopilot && !opts.confirm) {
    return {
      refused: "confirm",
      frozen: false,
      autopilot: false,
      proposal: JSON.stringify({
        folder: opts.folder,
        topic: opts.topic,
        brief: opts.brief,
        ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
        ...(opts.title ? { title: opts.title } : {}),
      }),
      note: "Autopilot is off. Present this dispatch to the user as a proposal card; re-call dispatch with confirm=true when they approve.",
    };
  }

  // Budget: read the conductor turn that is producing right now
  // (the MCP tool call runs mid-turn). No bound input (a turn
  // from before a restart, or an orphan) grants nothing.
  const found = sessionManager.lookupSession(
    opts.conductorFolder,
    opts.conductorSessionId,
  );
  const input: TurnInput | undefined = found?.session.liveInput;
  if (!input) {
    return {
      refused: "budget",
      grant: 0,
      spent: 0,
      budgetLeft: 0,
      note: "No live conductor turn to charge this dispatch against. This should not happen during a normal turn — tell the user.",
    };
  }
  const grant =
    input.origin.kind === "human"
      ? humanBudget()
      : input.origin.kind === "relay"
        ? input.origin.grant
        : 0;
  {
    const budgetLeft = grant - input.spent;
    if (budgetLeft <= 0) {
      return {
        refused: "budget",
        grant,
        spent: input.spent,
        budgetLeft,
        note:
          input.origin.kind === "human"
            ? "This turn's dispatch budget is spent. Tell the user, or ask them to send another message."
            : "This relay's follow-up budget is spent. Reply in the worker chat instead of dispatching.",
      };
    }
  }
  // Chain brake: relays may relay, but only a bounded chain of
  // machine turns deep without a human in the loop.
  const chain = found?.session.chainSinceHuman ?? 0;
  const viaRelay = input?.origin.kind === "relay";
  if (viaRelay && chain >= chainMax()) {
    return {
      refused: "chain",
      chain,
      max: chainMax(),
      note: `Autonomous chain cap reached (${chain} relayed turns without a human message). Wait for the user.`,
    };
  }

  // Resolve the worker: existing session (reuse-first) or a
  // fresh one.
  let workerSessionId = opts.sessionId;
  let created = false;
  if (workerSessionId) {
    try {
      const held =
        sessionManager.lookupAnywhere(workerSessionId) ??
        (await sessionManager.findOrLoadSession(opts.folder, workerSessionId));
      if (!held) throw new Error("unknown session");
    } catch {
      return {
        refused: "unresolved",
        note: `Session ${workerSessionId} not found in ${opts.folder}.`,
      };
    }
  } else {
    try {
      const fresh = await sessionManager.createSession(
        opts.folder,
        opts.title ?? opts.topic,
      );
      workerSessionId = fresh.id;
      created = true;
    } catch (err) {
      return {
        refused: "unresolved",
        note: `Could not create a session in ${opts.folder}: ${(err as Error).message}`,
      };
    }
  }

  const report = opts.report !== false;
  if (input) input.spent += 1;
  const budgetLeft = grant - (input?.spent ?? 0);

  const prompt = `[from: conductor · ${opts.topic}] ${opts.brief}`;
  try {
    await sessionManager.seedConversation({
      folder: opts.folder,
      sessionId: workerSessionId,
      prompt,
      origin: {
        kind: "seed",
        from: "conductor",
        topic: opts.topic,
        // The relay carries the result to the conductor chat —
        // the worker itself must not also buzz (docs/
        // conductor.md — push policy).
        mute: report,
      },
    });
  } catch (err) {
    return {
      refused: "unresolved",
      note: `Could not seed the worker: ${(err as Error).message}`,
    };
  }

  const entry = registerEntry({
    conductorFolder: opts.conductorFolder,
    conductorSessionId: opts.conductorSessionId,
    workerFolder: opts.folder,
    sessionId: workerSessionId,
    topic: opts.topic,
    title: opts.title,
    at: Date.now(),
    report,
    budgetLeft,
    relays: 0,
  });

  // Lifecycle: dispatch re-opens (the only road out of archived
  // and ready — docs/conductor.md § worker list).
  const t = lifecycleTransition(
    lifecycleStore.get(opts.folder, workerSessionId),
    { kind: "dispatch" },
  );
  lifecycleSet(opts.folder, workerSessionId, t.entry);

  return {
    ok: true,
    sessionId: workerSessionId,
    folder: opts.folder,
    topic: opts.topic,
    created,
    budgetLeft,
    relays: report,
    url: fleetUrl(entry.workerFolder, entry.sessionId),
  };
}

/**
 * `send_to_session`: push a follow-up into an existing worker
 * chat under the same guards as dispatch. Owning an already
 * owned session refreshes it (new topic, budget from the
 * current turn); unowned sessions get owned so their settles
 * relay back too.
 */
export async function sendToSession(opts: {
  conductorFolder: string;
  conductorSessionId: string;
  sessionId: string;
  brief: string;
  topic?: string;
  report?: boolean;
  confirm?: boolean;
}): Promise<DispatchResult> {
  const held = sessionManager.lookupAnywhere(opts.sessionId);
  if (!held) {
    return {
      refused: "unresolved",
      note: `Session ${opts.sessionId} is not held by voir. It may be from a folder that is offline.`,
    };
  }
  const prior = entryFor(held.state.path, opts.sessionId);
  return dispatchTo({
    conductorFolder: opts.conductorFolder,
    conductorSessionId: opts.conductorSessionId,
    folder: held.state.path,
    sessionId: opts.sessionId,
    topic: opts.topic ?? prior?.topic ?? clip(held.session.title ?? opts.sessionId, 60),
    brief: opts.brief,
    report: opts.report ?? prior?.report ?? true,
    confirm: opts.confirm,
  });
}

function sessionUrl(e: Pick<DispatchEntry, "workerFolder" | "sessionId">) {
  return `/f/${e.workerFolder.replace(/^\//, "")}/s/${e.sessionId}`;
}

// ── hook registration (module init) ─────────────────────────────────

/**
 * Register the sessions.server hooks. This module is loaded by
 * ensureServerHooks() — first role registration or first list
 * prune — so this init runs exactly once per process, covering
 * every runtime (vite dev, serve, tests).
 */
setServerHooks({
  onAgentOutput: (folder, sessionId) => {
    markDigestDirty(folder, sessionId);
  },
  onPrune: (folder, known) => {
    pruneFolderSessions(folder, known);
  },
  onRole: (path, role) => {
    if (role === "digest" && !backfilled.has(path)) {
      backfilled.add(path);
      console.log(
        `[orchestrator] digest agent registered (${path}) — backfilling digests`,
      );
      backfillDigests();
    }
    if (role === "conductor") {
      console.log(`[orchestrator] conductor registered (${path}) — /c is live`);
    }
  },
  onFolderRemoved: (path) => {
    dropFolderEntries(path);
  },
});

const backfilled = new Set<string>();

// Scan already-registered folders — the first registration can
// race this module's load (see ensureServerHooks).
for (const state of sessionManager.listFolders()) {
  if (state.role) {
    if (state.role === "digest" && !backfilled.has(state.path)) {
      backfilled.add(state.path);
      backfillDigests();
    }
  }
}

// Re-arm relays for entries whose watchers were lost to a voir
// restart — the registry is durable, the subscriptions are not.
for (const entry of listEntries()) {
  armRelay(entry);
}

// ── the owner's lifecycle taps (docs/conductor.md — worker list) ────

/**
 * The owner's spot-check on a ready session: it checks off →
 * archived. Folded out of the list; transcript + search intact.
 * Returns false when the session isn't ready (only ready sessions
 * archive this way — machine proposes, owner confirms).
 */
export function ownerArchiveCheck(
  folder: string,
  sessionId: string,
): boolean {
  const prev = lifecycleStore.get(folder, sessionId);
  if (!prev || prev.state !== "ready") return false;
  const t = lifecycleTransition(prev, { kind: "ownerCheck" });
  lifecycleSet(folder, sessionId, t.entry);
  return true;
}

/** The owner's "needs more": back to waiting with the reason. */
export function ownerNeedsMore(
  folder: string,
  sessionId: string,
  reason?: string,
): void {
  const t = lifecycleTransition(lifecycleStore.get(folder, sessionId), {
    kind: "needsMore",
    reason,
  });
  lifecycleSet(folder, sessionId, t.entry);
}

/** The conductor's (or API's) explicit state set — any state. */
export function lifecycleOverride(
  folder: string,
  sessionId: string,
  state: "active" | "waiting" | "parked" | "ready" | "archived",
  reason?: string,
): void {
  const prev = lifecycleStore.get(folder, sessionId);
  const t = lifecycleTransition(prev, {
    kind: "setState",
    state,
    reason,
  });
  // Evidence carries: re-readying an overridden session must not
  // erase the close-out it is still waiting to be checked against
  // (the board's lane reads this store directly; the owner's
  // "awaiting your check" stays truthful). Only fresh evidence
  // (a real close-out) replaces it.
  const entry =
    !t.entry.evidence && prev?.evidence ? { ...t.entry, evidence: prev.evidence } : t.entry;
  lifecycleSet(folder, sessionId, entry);
}

/**
 * The one-time archive sweep (docs/conductor.md — the ~130 old
 * home-ass sessions as the demo case): archive every READY session
 * in a folder. Cron sessions always park, never ready, so the sweep
 * can never eat them (the never-done rule). Not run anywhere — the
 * owner calls it deliberately (the conductor API's bulkArchive).
 */
export function archiveReadySweep(folder?: string): number {
  let n = 0;
  for (const l of lifecycleStore.all()) {
    if (folder && l.folder !== folder) continue;
    if (l.state !== "ready") continue;
    lifecycleSet(l.folder, l.sessionId, { state: "archived" });
    n += 1;
  }
  return n;
}

/**
 * Worker close-out through the protocol (the orchestration MCP's
 * set_digests closeOut lane). Evidence is required — a close-out
 * without evidence is not a ready session, it's an unfinished one.
 */
export function workerCloseOut(
  folder: string,
  sessionId: string,
  evidence: LifecycleEvidence,
): { ok: boolean; state: string } {
  const found = sessionManager.lookupSession(folder, sessionId);
  const cron = isCronSession(found?.session.messages ?? []);
  const t = lifecycleTransition(lifecycleStore.get(folder, sessionId), {
    kind: "closeOut",
    cron,
    evidence,
  });
  lifecycleSet(folder, sessionId, t.entry);
  return { ok: true, state: t.state };
}
