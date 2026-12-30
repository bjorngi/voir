/**
 * The offline layer (docs/offline.md): one client component mounted
 * beside the router outlet for the life of the page. Its jobs:
 *
 *   1. Reachability probe on boot — the verdict the whole of offline
 *      mode trusts (never navigator.onLine).
 *   2. When online: cache this page's own document (the SW serves it
 *      for the exact URL when the same navigation is offline —
 *      hydration is always generation-consistent) and boot the
 *      outbox (reconcile + flush).
 *   3. When offline: the honesty banner, the offline home sections
 *      (conductor row + cached panes, folders view only), the
 *      queued line, failed-entry strips, and the "go live" reload
 *      bar. It renders NOTHING in the normal online case.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { useLocation } from "react-router";
import { sessionUrl } from "~/lib/urls";
import {
  bootOutbox,
  discardEntry,
  isOfflineNow,
  onOfflineChange,
  probeServer,
  retryFailedEntry,
  useOutboxList,
} from "~/lib/offline/outbox";
import {
  cacheThisDocument,
  offlineInventory,
  type OfflineInventory,
} from "~/lib/offline/pane-cache";

function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h`;
  return `${Math.round(h / 24)}d`;
}

export function OfflineLayer() {
  const location = useLocation();
  const [offline, setOffline] = useState(isOfflineNow());
  const [inventory, setInventory] = useState<OfflineInventory | null>(null);
  const entries = useOutboxList();
  const [delivered, setDelivered] = useState(0);
  const [probeDone, setProbeDone] = useState(false);
  const prevQueued = useRef<number | null>(null);

  // Boot: probe + (when online) outbox boot; every full page load
  // caches its own document once — that plus the SPA-nav deferral
  // below IS the document half of cache-on-visit.
  useEffect(() => {
    let alive = true;
    void (async () => {
      const ok = await probeServer();
      if (!alive) return;
      setOffline(!ok);
      setProbeDone(true);
      // Outbox boots (reconciliation + flush triggers) on BOTH
      // branches: a cold-offline boot must still arm the triggers so
      // the flush fires the moment connectivity returns.
      void bootOutbox().then((boot) => {
        prevQueued.current = boot.filter((e) => e.state !== "failed").length;
      });
      if (ok) {
        const t = setTimeout(() => {
          void cacheThisDocument();
        }, 2500);
        t.unref?.();
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    if (offline) return;
    const t = setTimeout(() => {
      void cacheThisDocument();
    }, 4000);
    return () => clearTimeout(t);
  }, [location.pathname, location.search, offline]);

  // The verdict channel drives the banner; the entries channel drives
  // the counts and the delivered tally.
  useEffect(
    () => onOfflineChange(() => setOffline(isOfflineNow())),
    [],
  );
  useEffect(() => {
    if (!probeDone || !offline) return;
    void offlineInventory().then((inv) => setInventory(inv));
  }, [offline, probeDone, location.pathname]);
  useEffect(() => {
    const queued = entries.filter((e) => e.state !== "failed").length;
    const prev = prevQueued.current;
    if (prev !== null && queued < prev) {
      setDelivered((d) => d + (prev - queued));
    }
    prevQueued.current = queued;
  }, [entries]);

  const onFoldersView = location.pathname === "/";
  const queuedCount = entries.filter((e) => e.state !== "failed").length;
  const failedEntries = entries.filter((e) => e.state === "failed");
  const conductorHome = inventory?.conductorHome;
  const conductorPane =
    conductorHome &&
    inventory?.panes.find(
      (p) =>
        p.isConductorHome ||
        (p.folder === conductorHome.folder &&
          p.sessionId === conductorHome.sessionId),
    );
  const cachedPanes = (inventory?.panes ?? []).filter(
    (p) => !p.isConductorHome,
  );
  const lastVisited = Math.max(
    0,
    ...(inventory?.panes ?? []).map((p) => p.visitedAt),
  );

  const paneHref = useCallback(
    (folder: string, sessionId: string) => {
      // Full document loads, not client navs — a client nav would
      // fetch loaders from a server this page just proved absent.
      return sessionUrl(folder, sessionId);
    },
    [],
  );

  return (
    <>
      {offline && (
        <div className="offline-banner" role="status">
          <span className="offline-dot" aria-hidden />
          <span>
            Offline — reading your cached conversations from{" "}
            {lastVisited ? ago(Date.now() - lastVisited) : "…"} ago. Replies
            arrive when you're back online.
          </span>
        </div>
      )}
      {offline && onFoldersView && (
        <div className="offline-home">
          <div className="offline-home-title">Cached conversations</div>
          {conductorPane && conductorHome && (
            <a
              className="offline-home-row offline-home-conductor"
              href={paneHref(conductorHome.folder, conductorHome.sessionId)}
            >
              <span className="offline-home-hint">conductor</span>
              <span>{conductorPane.title ?? "Conductor chat"}</span>
            </a>
          )}
          {cachedPanes.map((p) => (
            <a key={p.key} className="offline-home-row" href={paneHref(p.folder, p.sessionId)}>
              <span className="offline-home-hint">
                {ago(Date.now() - p.visitedAt)} ago
              </span>
              <span>{p.title ?? "conversation"}</span>
            </a>
          ))}
          {cachedPanes.length === 0 && !conductorPane && (
            <div className="offline-home-row offline-home-none">
              Nothing cached yet — open a conversation while online.
            </div>
          )}
          {queuedCount > 0 && (
            <div className="offline-home-row offline-queued-line">
              {queuedCount} queued — sending when you're back online
            </div>
          )}
        </div>
      )}
      {delivered > 0 && (
        <button
          type="button"
          className="offline-reload-bar"
          onClick={() => window.location.reload()}
        >
          Back online · {delivered} delivered — tap to go live
        </button>
      )}
      {failedEntries.length > 0 && offline && (
        <div className="offline-failed-strip">
          {failedEntries.slice(0, 3).map((e) => (
            <div key={e.id} className="offline-failed-row">
              <span className="offline-failed-what">
                couldn't send “{e.payload.text.slice(0, 40)}” — {e.lastError}
              </span>
              <button type="button" onClick={() => void retryFailedEntry(e.id)}>
                retry
              </button>
              <button type="button" onClick={() => void discardEntry(e.id)}>
                discard
              </button>
            </div>
          ))}
        </div>
      )}
    </>
  );
}
