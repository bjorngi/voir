/**
 * Cache-on-visit (docs/offline.md — read half): the pane the user is
 * ON is mirrored to IndexedDB after every change (debounced), and the
 * booting page's own SSR document is cached for the exact URL — the
 * SW serves that document when the same navigation is offline, so
 * hydration is always internally consistent (document + assets from
 * one generation, matched to its URL) and the IDB layer upgrades the
 * data on boot after the doc-level SSR data went stale.
 *
 * Not a background prefetcher: no pane is cached that was not
 * visited. LRU eviction across panes (conductor pinned), never the
 * outbox.
 */

import { storeAll, storeDelete, storeGet, storePut, paneKey } from "./db";
import { listOutbox } from "./outbox";
import type { OutboxEntry } from "./outbox-types";
import type { PaneEntry, NavEntry } from "./outbox-types";

/** Wire-schema constant (docs/offline.md open question 5): bump when
 *  the ChatMessage wire shape evolves; mismatched caches degrade
 *  honestly ("cache from an older voir"). */
export const PANE_SCHEMA = 1;

/** Per pane: the newest N messages (the cache is the recent end). */
export const PANE_MESSAGE_CAP = 400;
/** Across panes: LRU by visit, conductor pinned. */
export const PANE_COUNT_CAP = 8;
/** The offline read budget (rough; quota-checked separately). */
export const PANE_BUDGET_BYTES = 10_000_000;

export function bytesOf(entry: PaneEntry): number {
  let n = 84;
  for (const m of entry.messages) n += JSON.stringify(m).length + 16;
  return n;
}

export async function listPanes(): Promise<PaneEntry[]> {
  return storeAll<PaneEntry>("panes");
}

export async function getPane(folder: string, sessionId: string): Promise<PaneEntry | null> {
  return storeGet<PaneEntry>("panes", paneKey(folder, sessionId));
}

/** The visit-recording writer every cache-on-visit caller uses. */
export function stampPane(
  folder: string,
  sessionId: string,
  data: { title?: string; messages: PaneEntry["messages"] },
  isConductorHome = false,
): PaneEntry {
  return {
    key: paneKey(folder, sessionId),
    folder,
    sessionId,
    capturedAt: Date.now(),
    visitedAt: Date.now(),
    schema: PANE_SCHEMA,
    title: data.title,
    messages: data.messages,
    isConductorHome,
  };
}

/**
 * Put + enforce the caps. Exported so unit tests can drive the LRU
 * without a browser: the eviction order is `visitedAt` ascending,
 * the conductor pane (isConductorHome) never evicts, and quota
 * failures surface as thrown errors (the caller degrades honestly).
 */
/**
 * The eviction plan, pure (docs/offline.md — the caps): which pane
 * keys to drop, LRU by visitedAt ascending, the conductor pane
 * never evicted, over both the count and the byte budget. Exported
 * for the unit tests.
 */
export function evictPlan(
  all: PaneEntry[],
  counts = { countCap: PANE_COUNT_CAP, budget: PANE_BUDGET_BYTES },
): string[] {
  let total = all.reduce((n, p) => n + bytesOf(p), 0);
  const evict: string[] = [];
  const others = all
    .filter((p) => !p.isConductorHome)
    .sort((a, b) => a.visitedAt - b.visitedAt);
  for (const p of others) {
    if (all.length - evict.length <= counts.countCap && total <= counts.budget) {
      break;
    }
    evict.push(p.key);
    total -= bytesOf(p);
  }
  return evict;
}

export async function putPane(entry: PaneEntry): Promise<void> {
  entry.messages = entry.messages.slice(-PANE_MESSAGE_CAP);
  await storePut("panes", entry);
  const all = await listPanes();
  for (const key of evictPlan(all)) {
    await storeDelete("panes", key);
  }
}

// ── misc (nav cache, conductor home) ─────────────────────────────────

export const MISC_CONDUCTOR_HOME = "conductor-home";
export const MISC_NAV_CACHE = "nav-cache";

export async function setMisc(key: string, value: unknown): Promise<void> {
  await storePut("misc", { key, value });
}

export async function getMisc<T>(key: string, fallback?: T): Promise<T | undefined> {
  const row = await storeGet<{ key: string; value: T }>("misc", key);
  return row ? row.value : fallback;
}

// ── the document cache (the offline shell, per the design doc) ───────

export const DOCS_CACHE = "voir-docs-v1";
export const ASSETS_CACHE = "voir-assets-v1";
export const THUMBS_CACHE = "voir-thumbs-v1";

/**
 * URL normalization for doc keys: drop params that change per-visit
 * (`shared`, `attach`) — they mutate server state, not the pane.
 * `view`, `walk` and `file` stay: they choose what the page shows.
 * Origin-parameterized (the sw.js mirror needs the origin); the
 * default is the page's own.
 */
export function docUrlKey(url: string, origin = location.origin): string {
  const u = new URL(url, origin);
  u.searchParams.delete("shared");
  u.searchParams.delete("attach");
  u.searchParams.sort();
  return u.pathname + u.search;
}

/**
 * Cache this page's own document for its own URL. The extra GET is
 * the price of "the SW serves the consistent SSR doc later" — one
 * compressed request per visit, only while online. Fails soft: a
 * missed document cache means that navigation falls to offline.html,
 * never to a wrong page.
 */
export async function cacheThisDocument(): Promise<void> {
  try {
    if (typeof caches === "undefined") return;
    const key = docUrlKey(location.href);
    const res = await fetch(location.origin + key, {
      cache: "no-store",
      credentials: "same-origin",
    });
    if (!res.ok) return;
    const cache = await caches.open(DOCS_CACHE);
    await cache.put(key, res);
  } catch {
    // Best-effort by contract (docs/offline.md).
  }
}

// ── the offline home's inventory ─────────────────────────────────────

export interface OfflineInventory {
  panes: PaneEntry[];
  outbox: OutboxEntry[];
  conductorHome?: { folder: string; sessionId: string };
  nav: NavEntry[];
}

/**
 * Everything the offline read banner and home sections render from,
 * in one call (and what the ☰ menu's quota row reuses online).
 */
export async function offlineInventory(): Promise<OfflineInventory> {
  const [panes, outbox, conductorHome, nav] = await Promise.all([
    listPanes(),
    listOutbox(),
    getMisc<{ folder: string; sessionId: string } | undefined>(
      MISC_CONDUCTOR_HOME,
    ),
    getMisc<NavEntry[] | undefined>(MISC_NAV_CACHE, []),
  ]);
  const byVisit = [...panes].sort((a, b) => b.visitedAt - a.visitedAt);
  return {
    nav: nav ?? [],
    panes: byVisit,
    outbox,
    conductorHome,
  };
}

/**
 * The quota row (docs/offline.md): one honest line in ☰. Nulls when
 * storage APIs are unavailable — the row renders nothing rather than
 * guessing.
 */
export async function storageSummary(): Promise<{
  usage: number;
  quota: number;
  persisted: boolean;
  panes: number;
} | null> {
  try {
    if (!navigator.storage?.estimate) return null;
    const est = await navigator.storage.estimate();
    const persisted =
      (await navigator.storage.persisted?.()) ?? false;
    return {
      usage: est.usage ?? 0,
      quota: est.quota ?? 0,
      persisted,
      panes: (await listPanes()).length,
    };
  } catch {
    return null;
  }
}
