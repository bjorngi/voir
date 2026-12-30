// Voir service worker.
//
// Jobs:
// 1. Installability + the offline fallbacks of docs/offline.md:
//    navigations are network-first; when the network fails, the
//    exact previously-visited document is served from the `voir-docs`
//    cache (the pane it captured reads via IDB), falling back to
//    /offline.html. Vite assets are stale-while-revalidate (they are
//    fingerprinted, so a cached hit is always valid), thumbs are
//    cache-first. API calls and the SSE stream are ignored; the page
//    handles reconnection.
// 2. The outbox: on `sync` (Android background sync) the SW flushes
//    staged sends FIFO against the same IndexedDB store the page
//    uses — one POST in flight, verified by ack, failures left for
//    the page (docs/offline.md: the page owns the failed/queued UI;
//    the SW only removes acked entries).
// 3. Web Push for machine-initiated chats (docs/two-way.md), with the
//    notification's inline reply participating in the SAME outbox
//    contract: delivered directly when possible, STAGED (with a
//    client id) when the network is down — never silently dropped.

const VERSION = "voir-v2";
const OFFLINE_URL = "/offline.html";
// Distinct pools so the page's inventory/quota math (pane-cache.ts)
// can reason about them by name: documents, fingerprints, thumbs.
// Same pool names as pane-cache.ts — the page writes the docs, the
// SW serves them; a mismatch here is invisible online and fatal
// offline (the fallback reads an empty pool).
const DOCS_CACHE = "voir-docs-v1";
const GET_POOL = "voir-get-v1";
const THUMBS_CACHE = "voir-thumbs-v1";
const DB_NAME = "voir-db";
const ASSET_CAP = 400;
const THUMB_CAP = 200;

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(VERSION).then((cache) => cache.add(OFFLINE_URL)),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys.filter((k) => k !== VERSION).map((k) => caches.delete(k)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

// Mirrors pane-cache.ts's docUrlKey: the /:params that mutate server
// state (`shared`, `attach`) are dropped; everything else stays. The
// page caches the document under this key; the SW looks it up the
// same way, so a navigation offline hits the exact visited URL.
function docKey(url) {
  const u = new URL(url);
  u.searchParams.delete("shared");
  u.searchParams.delete("attach");
  u.searchParams.sort();
  return u.pathname + u.search;
}

async function trimCache(name, cap) {
  const cache = await caches.open(name);
  const keys = await cache.keys();
  if (keys.length <= cap) return;
  for (let i = 0; i < keys.length - cap; i++) {
    await cache.delete(keys[i]);
  }
}

// -- The outbox flusher (shared decision order with outbox.ts) --------

function swOpenDb() {
  if (!self.indexedDB) return Promise.resolve(null);
  return new Promise((resolve) => {
    const req = self.indexedDB.open(DB_NAME, 1);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => resolve(null);
    req.onblocked = () => resolve(null);
  });
}

function swAll(db, store) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, "readonly");
    const req = tx.objectStore(store).getAll();
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("idb failed"));
  });
}

function swDelete(db, store, key) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, "readwrite");
    const req = tx.objectStore(store).delete(key);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error ?? new Error("idb failed"));
  });
}

// The session URL: mirrors lib/urls.ts's sessionUrl — the folder may
// carry a slash-prefixed path (encodeURI, the leading `/` kept, the
// route reads it from the first char).
function swSessionUrl(folder, sessionId) {
  return `/f/${encodeURI(folder).replace(/^\//, "")}/s/${sessionId}`;
}

// FIFO, one POST in flight, verified by ack (docs/offline.md). The
// SW removes ENTRIES ONLY on a verified `{ok:true}` ack; anything
// else (no network, server refusal) is left untouched for the page,
// which owns the honest queued/failed UI. Entries are keyed by the
// client id, so a double-flush (SW + page racing) dedupes server-
// side by the same idempotency lane the online sends use.
async function swFlush() {
  const db = await swOpenDb();
  if (!db) return 0;
  let entries;
  try {
    entries = (await swAll(db, "outbox")) ?? [];
  } catch {
    return 0;
  }
  const queued = entries
    .filter((e) => e.state !== "failed")
    .sort((a, b) => a.at - b.at);
  let acked = 0;
  for (const entry of queued) {
    try {
      const body = new FormData();
      body.set("intent", "send");
      body.set("clientSend", "1");
      body.set("payload", JSON.stringify({ ...entry.payload, clientId: entry.id }));
      const res = await fetch(
        swSessionUrl(entry.folder, entry.sessionId),
        { method: "post", body },
      );
      if (!res.ok) continue; // server spoke and refused: leave for the page
      const out = await res.json().catch(() => ({}));
      if (!out.ok) continue;
      await swDelete(db, "outbox", entry.id);
      acked += 1;
    } catch {
      break; // network down: stop the pass, park the rest
    }
  }
  db.close();
  return acked;
}

self.addEventListener("sync", (event) => {
  if (event.tag !== "voir-outbox") return;
  event.waitUntil(swFlush());
});

// -- Fetch handling ----------------------------------------------------

self.addEventListener("fetch", (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // -- PWA share target (docs/images-and-share.md) ------------------
  // The OS POSTs a shared image/text to the manifest's action
  // URL. Stage it server-side (the files go through the normal
  // upload store; the manifest references their ids), then land
  // on /?shared=<id> — the ShareSheet overlay offers the pick of
  // target chats. respondWith is called synchronously (Chrome
  // requires it before any await); the async work happens inside.
  if (request.method === "POST" && url.pathname === "/share") {
    event.respondWith(
      (async () => {
        try {
          const form = await request.formData();
          const res = await fetch("/api/share", {
            method: "POST",
            body: form,
          });
          if (!res.ok) throw new Error(`staging failed: ${res.status}`);
          const manifest = await res.json();
          return Response.redirect(
            new URL("/?shared=" + encodeURIComponent(manifest.id),
              self.location.origin).href,
            303,
          );
        } catch (err) {
          return new Response(
            "Voir could not receive this share (server unreachable or rejected it). " +
              "Open Voir and share again.",
            {
              status: 502,
              headers: { "Content-Type": "text/plain; charset=utf-8" },
            },
          );
        }
      })(),
    );
    return;
  }

  // Thumbnail images (upload store + image file URLs): cache-first —
  // they are immutable content, and they are the heaviest thing an
  // offline replay fetches repeatedly.
  if (request.method === "GET" && (url.pathname.startsWith("/api/uploads/") || /\.(png|jpe?g|gif|webp|avif)$/i.test(url.pathname))) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(THUMBS_CACHE);
        const hit = await cache.match(request);
        if (hit) return hit;
        try {
          const res = await fetch(request);
          if (res.ok) {
            await cache.put(request, res.clone());
            void trimCache(THUMBS_CACHE, THUMB_CAP);
          }
          return res;
        } catch {
          return Response.error();
        }
      })(),
    );
    return;
  }

  // Only same-origin document navigations. Everything else —
  // Vite assets, fonts, API calls, the SSE stream — goes to the
  // network untouched (assets are served via the normal browser
  // cache; the SWR pool below is for offline replay).
  if (request.mode === "navigate") {
    event.respondWith(
      (async () => {
        try {
          const res = await fetch(request);
          return res;
        } catch {
          const cache = await caches.open(DOCS_CACHE);
          // Encoding drift between the page's location.href and this
          // request's url would be invisible online and fatal here —
          // an exact match first, then a normalized scan.
          const want = docKey(request.url);
          let doc = await cache.match(want);
          if (!doc) {
            const normalize = (k) => {
              const u = new URL(k.url);
              u.searchParams.delete("shared");
              u.searchParams.delete("attach");
              u.searchParams.sort();
              return u.pathname + u.search;
            };
            for (const k of await cache.keys()) {
              if (normalize(k) === want) {
                const m = await cache.match(k);
                if (m) {
                  doc = m;
                  break;
                }
              }
            }
          }
          if (doc) return doc;
          const offline = await cache.match(OFFLINE_URL);
          return offline || Response.error();
        }
      })(),
    );
    return;
  }

  // Same-origin static GETs (build assets, fonts, icons, the
  // manifest — and in dev mode, the unbundled module graph too):
  // stale-while-revalidate. NEVER /api/ — those are live data and
  // the SSE stream; the page owns their freshness. The cached hit
  // of a fingerprinted asset is always valid; a dev module may go
  // stale, but a cold offline boot reads it (the cache beats the
  // lie that nothing can load).
  if (request.method === "GET" && request.mode !== "navigate" && !url.pathname.startsWith("/api/")) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(GET_POOL);
        const hit = await cache.match(request);
        const network = fetch(request)
          .then((res) => {
            if (res && res.ok) {
              cache.put(request, res.clone());
              trimCache(GET_POOL, ASSET_CAP);
            }
            return res;
          })
          .catch(() => hit || Response.error());
        return hit || network;
      })(),
    );
  }
});

// -- Web Push -----------------------------------------------------------
//
// Payload shape (≤ 4 KB, encrypted end-to-end by the web-push
// library per subscription): { title, body, url, tag }.

self.addEventListener("push", (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    // Malformed payload: still show something. Chrome requires a
    // notification per pushed event or it shows its own "site
    // updated in background" fallback.
    data = { title: "Voir" };
  }
  const url = data.url ? new URL(data.url, self.location.origin).href : "/";
  // Native-style options: timestamp orders the notification,
  // the maskable icon survives Android's circle crop, and when
  // the payload carries a session the notification offers an
  // inline reply (type: "text" — messaging-app behavior on
  // Android Chrome; desktop shows buttons, iOS ignores actions).
  const options = {
    body: data.body || "",
    tag: data.tag,
    renotify: true,
    icon: "/icons/icon-maskable-512.png",
    badge: "/icons/icon-maskable-512.png",
    timestamp: Date.now(),
    data: { url, folder: data.folder, sessionId: data.sessionId },
  };
  if (data.folder && data.sessionId) {
    options.actions = [
      { action: "open", title: "Open chat" },
      {
        action: "reply",
        title: "Reply",
        type: "text",
        placeholder: "Reply to pi…",
      },
    ];
  }
  event.waitUntil(self.registration.showNotification(data.title || "Voir", options));
});

self.addEventListener("notificationclick", (event) => {
  // Inline reply: the user typed text straight into the shade.
  // POST it to the session — no app launch (that's the native
  // part) — and confirm with a quiet follow-up notification. A
  // network failure STAGES the reply into the outbox with its own
  // client id (docs/offline.md): re-entering the queue at flush
  // time, idempotent by the same lane as every other sender.
  if (event.action === "reply" && event.reply) {
    const { folder, sessionId } = event.notification.data || {};
    const text = event.reply;
    event.waitUntil(
      (async () => {
        let ok = false;
        let staged = false;
        if (folder && sessionId) {
          const clientId =
            "sw-" +
            Date.now().toString(36) +
            "-" +
            Math.random().toString(36).slice(2, 10);
          try {
            const body = new FormData();
            body.set("intent", "send");
            body.set("clientSend", "1");
            body.set(
              "payload",
              JSON.stringify({
                text,
                clientId,
                resources: [],
                images: [],
                medium: "text",
              }),
            );
            const res = await fetch(swSessionUrl(folder, sessionId), {
              method: "post",
              body,
            });
            ok = res.ok;
          } catch {
            ok = false;
          }
          if (!ok) {
            const db = await swOpenDb();
            if (db) {
              try {
                const tx = db.transaction("outbox", "readwrite");
                tx.objectStore("outbox").put({
                  id: clientId,
                  folder,
                  sessionId,
                  at: Date.now(),
                  payload: { text, resources: [], images: [], medium: "text" },
                  state: "queued",
                  by: "notification-reply",
                  attempts: 0,
                });
                await new Promise((resolve, reject) => {
                  tx.oncomplete = () => resolve();
                  tx.onerror = () => reject(tx.error);
                });
                staged = true;
                if (self.registration.sync) {
                  try {
                    await self.registration.sync.register("voir-outbox");
                  } catch {
                    // Not granted (permission, headless, iOS) — the
                    // page's flush loop is the fallback.
                  }
                }
              } catch {
                staged = false;
              } finally {
                db.close();
              }
            }
            void swFlush();
          }
        }
        await self.registration.showNotification(
          ok ? "Reply sent" : staged ? "Reply queued offline" : "Reply not delivered",
          {
            body: ok
              ? "pi is working — check the chat for the answer."
              : staged
                ? "You're offline — it sends when you're back online."
                : "Could not deliver — open the chat and resend.",
            tag: `voir:${sessionId}`,
            renotify: true,
            icon: "/icons/icon-maskable-512.png",
            data: { url: event.notification.data?.url || "/" },
          },
        );
      })(),
    );
    return;
  }

  event.notification.close();
  const url = event.notification.data?.url || "/";
  event.waitUntil(
    (async () => {
      // Focus an open window already sitting on that conversation;
      // otherwise open one. (A window on a different view is not
      // navigated — the user may be mid-conversation elsewhere.)
      const clientList = await self.clients.matchAll({
        type: "window",
        includeUncontrolled: true,
      });
      for (const client of clientList) {
        if (new URL(client.url).href === url && "focus" in client) {
          return client.focus();
        }
      }
      return self.clients.openWindow(url);
    })(),
  );
});

// The push service rotated our endpoint (or the subscription was
// dropped). Best effort: ask voir for the VAPID key, re-subscribe,
// and register the new endpoint. The old one is replaced
// server-side by endpoint dedup — and if the old endpoint simply
// expired, the next push delivery would have cleaned it up.
self.addEventListener("pushsubscriptionchange", (event) => {
  event.waitUntil(
    (async () => {
      try {
        const res = await fetch("/api/notify/config");
        const cfg = await res.json();
        if (!cfg.publicKey) return;
        const reg = await self.registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlB64ToUint8(cfg.publicKey),
        });
        await fetch("/api/notify/subscribe", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(reg.toJSON()),
        });
      } catch {
        // voir unreachable or push disabled — nothing to salvage.
      }
    })(),
  );
});

function urlB64ToUint8(base64String) {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(base64);
  const arr = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) arr[i] = raw.charCodeAt(i);
  return arr;
}
