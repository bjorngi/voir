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
  version: 1;
  entries: Record<string, DigestEntry>;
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
  cache = { version: 1, entries: {} };
  try {
    const raw = readFileSync(storePath(), "utf8");
    const parsed = JSON.parse(raw) as DigestFile;
    if (parsed && typeof parsed === "object" && parsed.entries) {
      cache = { version: 1, entries: parsed.entries };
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
