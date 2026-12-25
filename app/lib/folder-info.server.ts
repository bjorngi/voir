import { readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { FolderInfoEntry, FolderInfoKind } from "./chat-types";

/**
 * The folder-info store (docs/folder-info.md): the worktree's
 * Info board — links, state and notes pinned by the agent (via
 * voir's MCP server, /mcp) or by machines (POST /api/folder-info)
 * and read by the Info tab.
 *
 * Keyed by FOLDER, not session, on purpose: "the test env URL",
 * "test state: red" is worktree truth — the board survives every
 * session in the folder and both launcher and voir restarts
 * (paths are stable; ids are not involved at all). That is the
 * whole point of the surface: quick information that persists
 * between sessions, maintained by whoever is working there.
 *
 * Never pruned: DELETE /api/folders is routine launcher
 * lifecycle (bin/acp-spawn unregisters on teardown), so it must
 * not wipe boards — the same call session-status.md made. There
 * is no session-keyed row to prune on session/list either; a
 * stale board costs a few hundred bytes and errs on the side of
 * keeping.
 *
 * Path: `$VOIR_DATA_DIR/folder-info.json` — the same durable-state
 * convention as session-status.server.ts, whose flush machinery
 * this module mirrors (lazy sync reads, debounced atomic writes,
 * a globalThis-pinned singleton that survives HMR reloads).
 */

/** Upsert cap per folder — the board stays glanceable. */
export const MAX_ENTRIES = 20;

export const KINDS: readonly FolderInfoKind[] = ["link", "state", "note"];

/** Key identity: short, tame — it becomes a stable slug in the UI. */
export const KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;

interface StoreFile {
  version: 1;
  folders: Record<string, { entries: Record<string, FolderInfoEntry> }>;
}

export const FLUSH_DEBOUNCE_MS = 500;

function storeFile(): string {
  return join(process.env.VOIR_DATA_DIR ?? "dev-data", "folder-info.json");
}

/** Same semantics as `normalizeFolder` in sessions.server.ts (no import: one-way deps, the store must not reach back into the manager). */
function normalizeFolder(folder: string): string {
  return folder.replace(/\/+$/, "");
}

/**
 * Validate a parsed file into a clean shape. A corrupt or
 * hand-edited file must never crash the server: malformed
 * entries are dropped; a wrong `version` means "start empty"
 * (nothing has shipped that needs migrating).
 */
function sanitize(parsed: unknown): StoreFile | null {
  if (!parsed || typeof parsed !== "object") return null;
  const { version, folders } = parsed as {
    version?: unknown;
    folders?: unknown;
  };
  if (version !== 1 || !folders || typeof folders !== "object") return null;
  const clean: StoreFile["folders"] = {};
  for (const [path, section] of Object.entries(
    folders as Record<string, unknown>,
  )) {
    const raw = (section as { entries?: unknown } | null)?.entries;
    if (!raw || typeof raw !== "object") continue;
    const entries: Record<string, FolderInfoEntry> = {};
    for (const [key, entry] of Object.entries(raw as Record<string, unknown>)) {
      const e = entry as Partial<FolderInfoEntry> | null;
      const kind = KINDS.find((k) => k === e?.kind);
      if (
        e &&
        kind &&
        typeof e.key === "string" &&
        typeof e.label === "string" &&
        typeof e.value === "string" &&
        typeof e.at === "number" &&
        e.key === key
      ) {
        entries[key] = {
          key,
          kind,
          label: e.label,
          value: e.value,
          ...(typeof e.url === "string" ? { url: e.url } : {}),
          at: e.at,
          ...(typeof e.by === "string" ? { by: e.by } : {}),
        };
      }
    }
    if (Object.keys(entries).length > 0) clean[path] = { entries };
  }
  return { version: 1, folders: clean };
}

/** What `setEntry` accepts — `at` is stamped by the store. */
export type NewInfoEntry = Omit<FolderInfoEntry, "at">;

export class FolderInfoStore {
  /** Lazily loaded file state; null until first access. */
  private data: StoreFile | null = null;
  private flushTimer: NodeJS.Timeout | null = null;
  /** Serializes flushes so concurrent writers never interleave. */
  private flushing: Promise<void> = Promise.resolve();

  /**
   * @param fileOverride explicit store file — tests point this
   * at a tmpdir. Unset (the app's singleton): $VOIR_DATA_DIR/
   * folder-info.json.
   */
  constructor(private readonly fileOverride?: string) {}

  private path(): string {
    return this.fileOverride ?? storeFile();
  }

  /** The folder's board, freshest first. Never null. */
  getInfo(folder: string): FolderInfoEntry[] {
    const entries = this.load().folders[normalizeFolder(folder)]?.entries ?? {};
    return Object.values(entries).sort((a, b) => b.at - a.at);
  }

  /**
   * Upsert one entry by key — the write path for the MCP tools
   * and the HTTP API. Stamps `at`; caps the board at
   * MAX_ENTRIES by dropping the stalest entry that is not the
   * one being written. Persists via the debounced flush.
   */
  setEntry(folder: string, entry: NewInfoEntry): FolderInfoEntry {
    const data = this.load();
    const path = normalizeFolder(folder);
    let section = data.folders[path];
    if (!section) {
      section = { entries: {} };
      data.folders[path] = section;
    }
    const stamped: FolderInfoEntry = { ...entry, at: Date.now() };
    section.entries[entry.key] = stamped;
    const keys = Object.keys(section.entries);
    if (keys.length > MAX_ENTRIES) {
      // Drop the stalest OTHER entry — an upsert to a full board
      // must never evict the entry it just wrote.
      let stalest: string | null = null;
      for (const k of keys) {
        if (k === entry.key) continue;
        if (
          stalest === null ||
          section.entries[k].at < section.entries[stalest].at
        ) {
          stalest = k;
        }
      }
      if (stalest !== null) delete section.entries[stalest];
    }
    this.scheduleFlush();
    return stamped;
  }

  /**
   * Remove one entry by key (`key`), or the whole board
   * (`clearEntry(folder)` with no key). Returns how many
   * entries were removed — the echo the tools report.
   */
  clearEntry(folder: string, key?: string): number {
    const data = this.load();
    const path = normalizeFolder(folder);
    const section = data.folders[path];
    if (!section) return 0;
    if (key === undefined) {
      const n = Object.keys(section.entries).length;
      delete data.folders[path];
      if (n > 0) this.scheduleFlush();
      return n;
    }
    if (!(key in section.entries)) return 0;
    delete section.entries[key];
    if (Object.keys(section.entries).length === 0) delete data.folders[path];
    this.scheduleFlush();
    return 1;
  }

  /** Write the current state to disk now (cancels a pending debounce). */
  flush(): Promise<void> {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.flushing = this.flushing.then(() => this.write());
    return this.flushing;
  }

  private scheduleFlush() {
    if (this.flushTimer !== null) clearTimeout(this.flushTimer);
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flush();
    }, FLUSH_DEBOUNCE_MS);
  }

  private load(): StoreFile {
    if (this.data) return this.data;
    let data: StoreFile = { version: 1, folders: {} };
    try {
      const clean = sanitize(JSON.parse(readFileSync(this.path(), "utf8")));
      if (clean) data = clean;
    } catch (err) {
      // ENOENT = fresh install, not an error. Anything else
      // (corrupt JSON) degrades to "start empty" — the worst
      // case is losing the board, never the chat.
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        console.warn(
          `[folder-info] could not read ${this.path()}: ${(err as Error).message} — starting empty`,
        );
      }
    }
    this.data = data;
    return data;
  }

  private async write(): Promise<void> {
    if (!this.data) return;
    const file = this.path();
    try {
      await mkdir(dirname(file), { recursive: true });
      const tmp = file + ".tmp";
      await writeFile(tmp, JSON.stringify(this.data, null, 2) + "\n");
      // Atomic swap: a reader (or a kill -9 mid-write) never
      // sees a half-written store.
      await rename(tmp, file);
    } catch (err) {
      console.error(
        `[folder-info] flush failed: ${(err as Error).message}`,
      );
    }
  }
}

declare global {
  // eslint-disable-next-line no-var
  // Same HMR-cache contract as `__radharc_session_status` in
  // session-status.server.ts: the key pins the singleton across
  // dev-server reloads, or a reload would orphan the old
  // instance's debounced flush timer.
  var __radharc_folder_info: FolderInfoStore | undefined;
}

export const folderInfoStore: FolderInfoStore =
  globalThis.__radharc_folder_info ??
  (globalThis.__radharc_folder_info = new FolderInfoStore());

// -----------------------------------------------------------------------
// Request-shape validation — shared by POST /api/folder-info and the
// MCP tools, so the two write surfaces accept exactly the same entries.
// -----------------------------------------------------------------------

const LABEL_MAX = 80;
const VALUE_MAX = 500;
const URL_MAX = 500;
const BY_MAX = 120;

/** Parse + clamp an entry payload. Returns a ready `NewInfoEntry` or the error to echo (400). */
export function parseInfoEntry(
  input: unknown,
): { ok: true; entry: NewInfoEntry } | { ok: false; error: string } {
  if (!input || typeof input !== "object") {
    return { ok: false, error: "entry must be an object" };
  }
  const e = input as Record<string, unknown>;
  const key = typeof e.key === "string" ? e.key.trim() : "";
  if (!KEY_RE.test(key)) {
    return {
      ok: false,
      error: `key must be a short slug (letters, digits, . _ -), got ${JSON.stringify(key)}`,
    };
  }
  const label = typeof e.label === "string" ? e.label.trim() : "";
  if (!label || label.length > LABEL_MAX) {
    return { ok: false, error: `label is required (≤${LABEL_MAX} chars)` };
  }
  const kind: FolderInfoKind = KINDS.includes(e.kind as FolderInfoKind)
    ? (e.kind as FolderInfoKind)
    : "note";
  const value = typeof e.value === "string" ? e.value.trim() : "";
  if (!value || value.length > VALUE_MAX) {
    return { ok: false, error: `value is required (≤${VALUE_MAX} chars)` };
  }
  let url: string | undefined;
  if (typeof e.url === "string" && e.url.trim()) {
    url = e.url.trim();
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new Error(parsed.protocol);
      }
      if (url.length > URL_MAX) throw new Error("too long");
    } catch {
      return { ok: false, error: `url must be an absolute http(s) URL: ${JSON.stringify(url.slice(0, 60))}` };
    }
  }
  let by: string | undefined;
  if (typeof e.by === "string" && e.by.trim()) {
    by = e.by.trim().slice(0, BY_MAX);
  }
  return {
    ok: true,
    entry: {
      key,
      kind,
      label,
      value,
      ...(url ? { url } : {}),
      ...(by ? { by } : {}),
    },
  };
}
