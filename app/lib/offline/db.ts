/**
 * The offline store (docs/offline.md — one IndexedDB, three stores):
 *
 *   - `panes`  — the wire-capped last-known-good transcript per
 *     session pane, captured on visit (key `folder‖sessionId`).
 *   - `outbox` — staged sends keyed by their client message id;
 *     never evicted, mirrored to localStorage as a belt (the one
 *     loss that must never happen).
 *   - `misc`   — the nav index cache, the conductor-home mapping,
 *     last-visited bookkeeping (keyed strings → JSON values).
 *
 * One DB, three concerns, one eviction policy (panes evict LRU; the
 * outbox never does). No dependencies — raw IndexedDB, small enough
 * to read as its own spec. Every accessor degrades to no-op/null when
 * IndexedDB is absent (private-mode iOS, sandboxed tests): the
 * outbox's belt is the localStorage mirror, and nothing here is
 * allowed to crash the page.
 */

import type { ChatMessage } from "~/lib/chat-types";
import type { OutboxEntry, PaneEntry } from "./outbox-types";

export type { OutboxEntry, PaneEntry };

const DB_NAME = "voir-db";
const DB_VERSION = 1;

let dbPromise: Promise<IDBDatabase | null> | null = null;

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  dbPromise ??= new Promise((resolve) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("panes"))
        db.createObjectStore("panes", { keyPath: "key" });
      if (!db.objectStoreNames.contains("outbox"))
        db.createObjectStore("outbox", { keyPath: "id" });
      if (!db.objectStoreNames.contains("misc"))
        db.createObjectStore("misc", { keyPath: "key" });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => resolve(null);
    req.onblocked = () => resolve(null);
  });
  return dbPromise;
}

function reqAsPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("idb failed"));
  });
}

export async function storeAll<T>(name: string): Promise<T[]> {
  const db = await openDb();
  if (!db) return [];
  try {
    return await reqAsPromise(
      db.transaction(name).objectStore(name).getAll() as IDBRequest<T[]>,
    );
  } catch {
    return [];
  }
}

export async function storePut(name: string, value: unknown): Promise<boolean> {
  const db = await openDb();
  if (!db) return false;
  try {
    await reqAsPromise(
      db
        .transaction(name, "readwrite")
        .objectStore(name)
        .put(value as never),
    );
    return true;
  } catch (err) {
    // QuotaExceeded surfaces through the quota seam (pane-cache);
    // the outbox caller reports honestly (never silently truncates).
    throw err ?? new Error("idb put failed");
  }
}

export async function storeDelete(name: string, key: string): Promise<void> {
  const db = await openDb();
  if (!db) return;
  try {
    await reqAsPromise(
      db
        .transaction(name, "readwrite")
        .objectStore(name)
        .delete(key),
    );
  } catch {
    // A failed delete loses a tombstone, not data.
  }
}

export async function storeGet<T>(name: string, key: string): Promise<T | null> {
  const db = await openDb();
  if (!db) return null;
  try {
    const v = (await reqAsPromise(
      db.transaction(name).objectStore(name).get(key) as IDBRequest<T | undefined>,
    )) as T | undefined;
    return v ?? null;
  } catch {
    return null;
  }
}

// ── the pane key ─────────────────────────────────────────────────────

export function paneKey(folder: string, sessionId: string): string {
  return `${folder}\u0000${sessionId}`;
}

// ── outbox ───────────────────────────────────────────────────────────

const OUTBOX_MIRROR_KEYS = "voir-outbox-mirror-ids";
/** Belt-and-braces: IDB can be evicted where the mirror isn't. */
const OUTBOX_MIRROR_MAX_IDS = 20;
const OUTBOX_MIRROR_FULL_KEY = "voir-outbox-mirror-full";
const OUTBOX_MIRROR_FULL_MAX_BYTES = 256_000;

function writeMirror(entries: OutboxEntry[]): void {
  try {
    // Both mirrors best-effort: the ids prove how many (the badge
    // survives), the full copy (bounded, newest 8) restores content.
    localStorage.setItem(
      OUTBOX_MIRROR_KEYS,
      JSON.stringify(entries.slice(-OUTBOX_MIRROR_MAX_IDS).map((e) => e.id)),
    );
    const full = JSON.stringify(
      entries.filter((e) => e.state !== "sending").slice(-8),
    );
    if (full.length <= OUTBOX_MIRROR_FULL_MAX_BYTES) {
      localStorage.setItem(OUTBOX_MIRROR_FULL_KEY, full);
    } else {
      localStorage.removeItem(OUTBOX_MIRROR_FULL_KEY);
    }
  } catch {
    // No localStorage (private mode): the mirror is a belt, not
    // load-bearing — losing it silently is the contract.
  }
}

export async function outboxList(): Promise<OutboxEntry[]> {
  return storeAll<OutboxEntry>("outbox");
}

// ── mutation events (UI subscriptions live in outbox.ts's hooks) ─────

type DataListener = () => void;
const dataListeners = new Set<DataListener>();

export function onOutboxChanged(fn: DataListener): () => void {
  dataListeners.add(fn);
  return () => dataListeners.delete(fn);
}

function announceData(): void {
  for (const fn of dataListeners) fn();
}

export async function outboxPut(entry: OutboxEntry): Promise<void> {
  const ok = await storePut("outbox", entry).catch(() => false);
  if (!ok) {
    // IDB refused (eviction, private mode): the belt IS the store
    // now. The full-copy mirror already holds the entry below.
    const all = (await outboxList()).filter((e) => e.id !== entry.id);
    all.push(entry);
    writeMirror(all);
    announceData();
    return;
  }
  writeMirror(await outboxList());
  announceData();
}

export async function outboxRemove(id: string): Promise<void> {
  await storeDelete("outbox", id);
  writeMirror(await outboxList());
  announceData();
}

/**
 * Boot reconciliation (docs/offline.md): a `sending` entry left by a
 * session that died mid-POST returns to `queued` — a state field's
 * value is advice, not truth; acks are the only removal authority —
 * and entries the IDB lost but the mirror holds are restored (the
 * belt's purpose). Returns the reconciled list.
 */
export async function reconcileOutbox(): Promise<OutboxEntry[]> {
  const entries = await outboxList();
  // The belt only materializes when the IDB store is GONE (evicted —
  // the one loss that must never happen). A non-empty store is the
  // authority; a full-copy mirror that drifted stale (e.g. the
  // service worker acked an entry — it can't write localStorage)
  // must never resurrect acked sends: the dedupe would catch it
  // server-side, but the UI would show a ghost queue.
  if (entries.length > 0) {
    for (const e of entries) {
      if (e.state === "sending") {
        e.state = "queued";
        await storePut("outbox", e).catch(() => {});
      }
    }
    writeMirror(entries);
    return entries;
  }
  const mirrored: OutboxEntry[] = (() => {
    try {
      const full = localStorage.getItem(OUTBOX_MIRROR_FULL_KEY);
      return full ? (JSON.parse(full) as OutboxEntry[]) : [];
    } catch {
      return [];
    }
  })();
  for (const m of mirrored) {
    m.state = "queued";
    await storePut("outbox", m).catch(() => {});
  }
  writeMirror(mirrored);
  return mirrored;
}
