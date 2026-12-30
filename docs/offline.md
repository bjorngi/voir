# Offline voir — read the transcript, stage the queue (design)

**Status:** design (2026-12-30) — awaiting approval before build.
Companion docs: [two-way.md](./two-way.md) (push machinery — the wake-up
lane for a suspended PWA), [conductor.md](./conductor.md) (the /c surface,
offline mode's first-class pane, and the turn-attribution ledger the
`clientId` rides), and the in-flight wire lane this builds on:
`app/lib/wire-truncate.server.ts` (the wire view
that makes caches cheap) — see that module's header for the payload-size
problem offline mode inherits half-solved.

## Goal

Bjørn's ask, verbatim: **"Cache conductor chat and then stage a queue
and send off when phone is online again."** The phone loses signal for
minutes-to-hours; the conductor chat is the surface that must survive
that. Two halves:

- **READ:** the chat history readable offline — service worker +
  IndexedDB, cache-on-visit, last-known-good render, capped and
  evicted sanely.
- **WRITE:** a persistent local outbox; messages staged in order,
  flushed in order when connectivity returns; never a double-send,
  never a fake sent.

The mechanism is designed around the conductor pane but generalizes to
any session pane (a pane is a pane; /c is just the conductor's URL for
one).

## What exists to build on (the in-flight lane)

- **`public/sw.js`** — a real service worker already: navigation
  fallback to `/offline.html`, web push + inline-notification reply
  (`kind: "send"`), the share-target POST. Its fetch policy today is
  deliberately minimal ("API calls and the SSE stream are ignored
  entirely; reconnection is handled in the page (ChatView)").
- **ChatView's reconnect machinery** — SSE reconnect on
  `visibilitychange`/`online` plus a watchdog; the reconnect snapshot
  **wholesale-replaces** transcript state. That is the delta-sync on
  reconnect, for free.
- **Wire-truncation** (`wire-truncate.server.ts`) — tool messages are
  capped head+tail on the wire (default 6KB/block) and the client can
  fetch full content on demand. The wire view IS the page's live
  transcript state — so caching "what the page holds" is bounded by
  construction. Prose is never capped (the thing one reads offline).
- **Compression + the ☰ conductor row** (`/api/nav` carries
  `conductor`) — offline navigation's menu can render from the same
  payload cached on visit.
- **Uploads are durable** — the upload store is an in-memory index
  over real files (`write-through`, `uploads.server.ts`), so an image
  attached online before the signal died is still servable at flush
  time.

## Principles

1. **Never lie.** Queued ≠ sent; stale ≠ live; "working" online ≠ any
   claim offline. Every offline state is labeled as offline.
2. **One send path.** Offline staging is a *mode* of the single send
   seam, not a second code path — the idempotency lane (the
   make-or-break property) is always on, which is exactly what keeps it
   correct.
3. **Verify by ack, never by `navigator.onLine`.** `navigator.onLine`
   is a lie when wifi sits behind a captive portal. It drives hint
   labels only; flush and staging decisions come from real
   request/response outcomes.
4. **Device-local.** The cache never leaves the phone; no new network
   surface, no tokens involved. Same trust tier as the browser profile.
5. **Page-driven, SW-assisted.** The page owns flush (it is
   foreground when the user cares); the SW's Background Sync lane is an
   opportunistic Android extra, never the only path (iOS WebKit has no
   Background Sync).

## Decisions (2026-12, proposed for approval)

1. **One IndexedDB** (`voir-db`, versioned) with three stores:
   `panes` (key `folder‖sessionId` → the wire-capped transcript +
   meta + `capturedAt`), `outbox` (key `clientId` → the staged send),
   `misc` (nav index cache, the /c→pane mapping, last-visited
   bookkeeping). One DB, three concerns, one eviction policy.
2. **Cache-on-visit only** — the pane the user is *on* is mirrored to
   IDB (debounced ≤1s behind the transcript state it subscribes to).
   No background prefetch of unvisited panes in v1 (honest scope; open
   question 1). Thumbnails in cached panes are cached too
   (cache-first SW route, bounded LRU) — a chat is not readable
   offline with broken thumbnails.
3. **Offline navigation = one SPA shell document.** The SW never
   renders cached SSR HTML (per-URL document snapshots would hydrate
   stale React and fight IDB). Instead it serves: build assets
   stale-while-revalidate (fingerprinted, one cache generation), a
   tiny prebuilt **shell document** (`/shell`), and rewrites any
   failed *navigation* to the shell. The shell parses the offline URL
   (the shared `route-parse.ts`), reads IDB, synthesizes the normal
   `ChatLoaderData` payload, and renders **the same ChatApp/ChatView
   components** — no second renderer to drift from mermaid/cards/
   diffs.
4. **One send seam (`sendOrStage`)** used by every sender of user
   messages — composer, voice `onSend`, question-card answers, the
   SW's inline-reply path. Network-level failure → stage to the IDB
   outbox + optimistic queued render. Server rejection (4xx/5xx with
   a body) → inline error, **not** staged (staging would lie about
   recoverability). A staged entry's value is honest at stage time:
   it failed to reach the server, it is not gone.
5. **Idempotency = client message ids, end to end, via the
   transcript** (detailed below — the design centerpiece). The same
   id is generated for online sends, so online and offline sends take
   one path and one dedupe.
6. **Flush: FIFO per session, one POST in flight at a time,
   verified-ack state machine** — `queued → sending → acked (removed)`
   or `queued (backoff)` on network failure or `failed (needs a
   human: retry/discard)` on a server rejection. The queued state
   persists until an actual server `ok` returns, across app kills.
7. **Offline shell never claims liveness.** No busy dots, no "working"
   spinners; header says "Offline — conversations from <time>;
   replies when back online". The live page with a dropped SSE shows
   "offline — status unknown" instead of the last-seen busy state.
8. **Storage: persist + evict-panes-never-outbox.** Ask for
   `navigator.storage.persist()`; on quota pressure, panes evict
   (LRU by visit, conductor pane pinned), the outbox never does, and
   the outbox is mirrored to `localStorage` as a write-on-stage belt
   (the one loss that must never happen). `QuotaExceeded` surfaces
   honestly rather than silently truncating.
9. **Reconnect = the existing tools, honestly triggered.** Live page:
   the wholesale-replace SSE snapshot syncs the delta; unacked outbox
   entries re-append their optimistic copies (id-keyed, dupe-free).
   Shell: after the first successful flush, a persistent "Back online
   — tap to go live" bar (reload on tap; no surprise reloads
   mid-read).

## Architecture

```mermaid
flowchart TB
    subgraph online["Online (regular app)"]
        U2["composer / voice / card answer"] -->|"sendOrStage()"| P2["POST /f/…/s/…<br/>payload + clientId"]
        P2 -->|"ok / duplicate"| A2["ack → entry dropped,<br/>SSE message (id = clientId) converges"]
        U2 -->|"network failure"| IDB
    end
    subgraph offline["Offline"]
        NAV["navigation (cold start / tap)"] -->|"fetch fails"| SW["sw.js:<br/>assets SWR · shell · thumbs cache-first"]
        SW --> SHELL["/shell — OfflineBoot<br/>route-parse (offline URL) → IDB"]
        SHELL --> IDB["IndexedDB voir-db<br/>panes · outbox · misc"]
        IDB --> R["same ChatApp/ChatView<br/>last-known-good + queued pills"]
    end
    IDB -->|"connectivity returns<br/>visibility / online / bg-sync"| FLUSH["FIFO flush, one POST at a time<br/>verified by ack"]
```

## READ — the offline pane

### The cache

- **Shape.** A `panes` entry = `{ key, capturedAt, schema, title,
  status, imageSupported, availableModels, availableModes,
  currentModelId, currentModeId, availableCommands, messages }` — a
  capture of the loader payload the page already holds, in the
  wire-capped view (the exact objects ChatView keeps; the cache is the
  page's state, serialized, not a second projection).
- **Writes.** A subscriber hook debounces ≤1s; a pane write replaces
  the entry whole (messages array, not a patch log — patches would be
  the real complexity win but v1 buys none of it; a capped conductor
  pane is a few hundred KB and IDB writes are cheap at 1Hz).
- **Caps.** Per pane: the newest 400 messages (the conductor chat
  runs to thousands of objects live; a phone session reads the recent
  end, and the cap is generous). Across panes: LRU by last visit,
  keep 8, the conductor pane pinned (`misc.conductorHome` counts as
  visited whenever the conductor chat flushes/visits). Budget ≈ 10MB
  — checked against `navigator.storage.estimate()` and surfaced in
  the ☰ menu's settings area (one honest row, not a dashboard).
- **The full-content seam offline** — capped tool blocks can't fetch
  their full content offline; the existing `outputTruncated`
  affordance keeps working and says what's true ("truncated for
  transfer — full content available online"). No silent fake-completes.

### Offline navigation and the shell

The current SW policy ("the app shell is never cached; the transcript
always comes live") is amended, not inverted, by one concept: **the
shell is an app, not a cached transcript.** Build assets are
immutable-fingerprinted → stale-while-revalidate is version-skew-free
(cache holds one generation; activation purges older ones). Thumbs
(`/api/uploads/:id`, folder-file images) cache-first with a bounded
LRU — they're only re-fetched to refresh, never to exist. The shell
document (`/shell`) is a normal route whose loader returns instantly;
its SSR document is tiny and prebuilt in the SW cache at install.

Offline boots: URL parses offline (`route-parse.ts` is client-safe),
`/c` resolves through `misc.conductorHome` (the resolved pane recorded
whenever the conductor chat is visited online), `/f/x/s/y` resolves to
that pane. A pane not in the cache (never visited online) shows the
honest empty state: "not cached — visit online first" with a
list of what IS cached. A nav index cached on successful `/api/nav`
fetches lets the ☰ menu open offline with real structure.

### Honesty rules for cached panes

- `busy` in a cached pane is **not rendered as liveness**. The shell
  renders no working/waiting dots at all; the header carries
  "offline · from <relative time>".
- The live page's offline state (`everConnected && !connected`) grows
  from "reconnecting…" to "offline — status unknown" when the last
  known state was `busy: true` — the turn's fate is genuinely unknown
  mid-signal-loss, and the header must not pulse a live dot over that.
- Reply expectations are stated where the reader's eye is: the
  composer hint ("offline — replies arrive when connected"), not in a
  toast that scrolls away.

## WRITE — the outbox

### The sendOrStage seam

Every user message — composer submit (currently
`fetcher.submit`), voice `onSend`, question-card answer, SW inline
reply — funnels through `sendOrStage(folder, sessionId, payload)`:

1. Ensure `payload.clientId` (generate now; see idempotency).
2. `POST` the session URL with the normal FormData.
3. **Network-level failure** (fetch threw; no HTTP status — the
   captive-portal case included) → write the outbox entry
   `{id: clientId, folder, sessionId, at, payload, state: "queued",
   attempts: 0}` + mirror to `localStorage`; show the queued pill.
4. **Server said no** (any HTTP response, ok or not) → the response is
   the truth; errors render inline as today; nothing is staged —
   "unknown session" must not masquerade as "will retry".
5. Ok → the entry never existed (online sends skip the outbox
   entirely; the ack + SSE both carry `id = clientId` and converge).

The SW can't import the app's seam module — it isn't a React page.
What it implements is the same **protocol**: generate `clientId`,
POST with the normal payload shape, and on failure write the outbox
entry it could not deliver (with `by: "notification-reply"` marked)
into the same IDB store the page will flush. One outbox, one state
machine, four senders, one dedupe rule.

`navigator.onLine` appears in exactly one place: the offline *hint*
and the badge label. Every staging/flush decision reads the wire.

### Idempotency — the make-or-break property

The problem, honestly stated: a flush POST whose response is lost
(sleep mid-flight, reconnect during write, voir restarted) must not
double-send on retry; and voir's own message ids **do not survive
replay** (replayed user messages get fresh `cryptoRandom()` ids in
`handleSessionUpdate` — the in-memory transcript is rebuilt from pi's
transcript, whose turn text *does* survive). Voir-local dedupe against
live session state would silently break exactly across the restart
that makes retries likely.

The design makes **the transcript carry the idempotency marker**, so
every restart/replay path that can re-accept a send can also detect
it:

- The composer generates `clientId` (UUID) **at compose time** —
  before the first POST attempt, online or offline.
- `sendOrStage` puts the id in the payload; the chat action passes it
  to `sendMessage({clientId})`; the user message is born with
  `id = clientId`.
- The prompt content carries one marker line, `[voir: <clientId>]`,
  prepended to the first text block — the same convention the image
  markers (`[Image: <id>]`) already use to survive replay as text.
  pi's transcript stores it; the marker is durable agent truth.
- Display never shows it: the existing marker-projection seam
  (`projectImageTurn` gets a sibling, e.g. `projectVoirMarkers`)
  strips `[voir: …]` lines from display text — the same place image
  markers are stripped today, live and replayed.
- The replay bridge: `user_message_chunk` handling parses the marker
  and sets `id = clientId` on the replayed user message (strip marker,
  restore id). After a voir restart, a retried flush finds its
  predecessor in the replayed transcript **by id**.
- Accept-time dedupe: before pushing, a per-session id-Set (lazily
  seeded from `session.messages`, maintained on push) answers
  "already accepted" → `{ok: true, duplicate: true}`, no second push.
  This also, as a side effect, makes double-taps and react-router
  refetches idempotent **online** — one mechanism, both worlds.

Failure matrix (each row: what the retry meets):

| Failure | Retry sees | Outcome |
| --- | --- | --- |
| Response lost, voir still up | transcript has `id = clientId` | `duplicate: true` — no second push |
| Voir restarted before replay | replay restores `id = clientId` from pi's transcript | same |
| Voir crashed before the prompt reached the agent **and** before the message existed anywhere | nothing anywhere | the retry is the *first* send — correct, not a duplicate |
| Marker parse fails / old voir version wrote the message | no marker | honest degradation: the entry surfaces as `failed (no ack — server may have it; discard manually)` — never an automatic double-send |

The marker costs a few tokens in the model's context (pi persists the
prompt as-is). Accepted here for one always-correct mechanism; the
format is one string constant if it ever needs sharpening.

### Flush

- **Order:** FIFO per `(folder, sessionId)`, enforced by one global
  loop — strictly one POST in flight; entries flush in stage order.
  Per-session order is preserved; cross-session order is stage order
  ("typed first, sends first"). No parallelism to reason about.
- **Acks:** `{ok, id?, duplicate?}` → drop the entry (plus the
  localStorage mirror); the SSE message with the same id has already
  converged the render (transcript outranks outbox entry by id —
  the optimistic copy never double-renders).
- **Network failure mid-flush** → entry stays `queued`; the loop
  STOPS (the server is unreachable — further attempts just burn
  battery) and re-arms on the triggers (`online`,
  `visibilitychange`, a "Try now" tap), with jittered backoff
  (≈10s → ≤60s) while backgrounded. The loop runs only while the
  page lives; the queue IS durable state, so a killed app loses
  nothing but the retry timer. An entry left in `sending` by a
  session that died mid-POST is reconciled back to `queued` on boot —
  a state field's value is advice, not truth; acks are the only
  authority for removal.
- **Server rejection mid-flush** → `state: "failed"`, surfaced as a
  per-entry strip in the chat ("couldn't send: <server error>") with
  explicit retry and discard. Typical causes are real: the agent was
  unregistered while offline, an image ref evaporated, the session
  was deleted. A failure needs a human decision; it does not retry
  forever and it does not disappear.
- **Android Background Sync** (`sync` event, one-shot): the SW
  flushes from the IDB outbox (the SW reads/writes the same store;
  the same one-POST-at-a-time rule, guarded by the SW lock since the
  page may be dead). Page-driven flush remains the primary and the
  iOS-only path; bg-sync is opportunistic acceleration, not
  correctness (no dedupe difference — the protocol is identical).

### Ordering semantics — "the session moved while I was offline"

Nothing on the server needs new machinery, because flushes are just
normal sends arriving in stage order:

- A dispatch fired pre-signal-loss settles server-side while voir is
  offline unreachable — its turn, its relay, its transcript entries
  all land before the staged message is accepted. When the phone
  returns, the reconnect snapshot brings the settled state; the
  staged message then rides `sendMessage`'s normal path — appended as
  a user turn, queued behind any running turn by pi-acp's turnQueue,
  exactly as if it had been typed a minute later online. That is the
  honest semantics: **queued messages re-enter time at flush time**,
  visibly after what happened meanwhile.
- Two distinct queues must never blur in the UI: the server's turn
  queue ("Queued (n)" — the existing badge depth from
  `_meta.piAcp.queueDepth`) and the device outbox ("n stuck in
  outbox" / "queued (offline)"). Same word "queue", different
  authorities — the badges read differently and mean differently.

### Staged ≠ sent — the state surfaces

A staged message renders as a user message with a pending pill
("queued"), gray, with a tiny clock icon — never a delivered check.
Per-pane and menu-level badge: "3 queued — send when online" over the
composer. The state machine is the outbox entry's `state` field; the
UI is a projection of it, so app-suspension, reload and restart all
re-render the same truth. An entry in `failed` state is rose, not
gray, with the error sentence visible — the failure happened at a
knowable moment and deserves a visible line, not a log.

## The two surfaces' states (the honesty matrix)

| Surface | Header | Composer | Transcript |
| --- | --- | --- | --- |
| Live, connected | as today | as today (+ nothing new) | as today |
| Live, SSE dropped | "reconnecting…" → "offline — status unknown" (if last known busy) | hint: "offline — replies arrive when connected" | optimistic queued pills for staged entries |
| Shell, cold offline | "offline · from <time>" | text only (attachments disabled — nothing to upload to); "queued (offline)" badge | last-known-good + queued pills + failed strips; no dots, no spinners |
| Shell, flush acked | "Back online — tap to go live" bar; reload on tap | hint clears | queued → server-truth messages after reload |

The shell's composer is the normal Composer component with two
offline rules: the paperclip is disabled with an honest hint (v1:
images must be picked *online* — they upload at pick time and the
upload store then serves them at flush; staged attachment uploads are
open question 3), and the send button stages instead of posting.

## PWA lifecycle & storage

- **Suspend/restart survival** is structural: the outbox and the
  panes live in IDB (+ the localStorage mirror for the outbox);
  in-memory-only state is never load-bearing for a send. A POST in
  flight when the app suspends is simply an unresolved retry
  candidate for the next wake — the boot-time reconciliation above
  turns stale `sending` entries back to `queued`.
- Writes are flushed to IDB on `visibilitychange → hidden` before
  the freeze window (WebKit and Chrome both suspend JS there; a
  debounced-1s tail could otherwise die with the process carrying
  unsaved state).
- `navigator.storage.persist()` is requested on first outbox stage
  (a user-gesture-backed moment, the install or first send).
  Android/Chrome grants persistently; on iOS the 7-day script-writable
  storage cap that hits Safari browsing does **not** apply to
  installed home-screen PWAs, and IndexedDB is only solid on iOS 15.2+.
  Storage is still only *probably* durable — the evict-
  panes-never-outbox rule, quota checks and the mirror exist exactly
  for that.
- Push wake (Android): the settle push tappable from the shade opens
  or focuses voir online → the app boots, flushes, syncs. On iOS,
  notification taps open the PWA the same way when permitted.
- **Quota surfacing:** `navigator.storage.estimate()` shown as one
  quiet row in ☰ settings ("offline cache: 3.2MB / quota 300MB; 2
  conversations cached"); `QuotaExceededError` evicts LRU panes
  first, degrades to "cache capped — oldest conversations dropped",
  and *never* silently eats the outbox.

## Auth & security

Nothing new leaves the device. The IDB database is same-origin
device-local, protected by the same browser profile boundary as every
cookie and today's page state; the SW adds no endpoints and no tokens
— it only chooses *whether* to serve same-origin cached bytes for
same-origin requests (the existing origin check). A stolen phone sees
what a stolen unlocked-chat browser would see today — no change in
trust tier, and the honest note in ☰ settings. The shell serves no
API data; API/SSE URLs still hit the network and fail honestly
offline; no auth logic moves into the SW.

## Testing

- **Unit** (`test/offline.test.ts` over
  `fake-indexeddb`): pane cache caps/LRU/evict rules (outbox never
  evicted), outbox state machine transitions, localStorage mirror
  round-trip, shell route-parse → synthesized payload mapping. The
  idempotency lane gets its own suite (`test/outbox-idempotency.test.ts`):
  the marker projection (display strips, replay restores), the
  accept-time dedupe (fresh id, duplicate id, replayed transcript),
  and the retry matrix above — driven against the existing
  mock-bridge harness shapes.
- **E2E:** Playwright `context.setOffline(true)` works with the SW
  (the SW's cached responses still serve; network fetches fail) —
  the walkthrough gains steps: type offline → queued pill; go
  online → flush → single message in transcript (the double-send
  assertion via the session transcript's user-message count); kill
  & reopen → queue survives; shell boot at `/c` offline renders the
  cached conductor pane with the honesty badges.
- **The dev mock stack** exercises everything without an agent: the
  SW + shell run the same; `context.setOffline` against `:9300`.

## Build order

1. **Idempotency lane (server-side, always-on):** clientId through
   composer payload → chat action → `sendMessage({clientId})`
   (id, marker, projection, replay bridge, dedupe Set) + `{ok, id,
   duplicate}` action responses; unit tests. This lands value even
   online (double-submit proofing) and is the dependency for
   everything else.
2. **The sendOrStage seam + outbox store:** the `voir-db` IDB layer
   (stores, caps, LRU, mirror), the seam wired into all four senders,
   the flush loop + verified-ack state machine + backoff; queued/
   failed pills and badges.
3. **Cache-on-visit:** the pane subscriber (debounced IDB mirror),
   thumbs SWR cache, nav cache — the live app starts building its
   offline world.
4. **Offline shell:** `/shell` route + OfflineBoot (route-parse →
   IDB → `ChatLoaderData` → ChatApp/ChatView), SW
   asset-cache + navigation rewrite + thumbs cache-first, the
   honesty matrix's shell row.
5. **Lifecycle + walkthrough:** persist() request, visibility
   write-flush, quota row + evictions, Android bg-sync
   (opportunistic), the e2e offline steps.

## Open questions

1. **Pre-warm the conductor pane on settle pushes?** The SW's push
   handler can write IDB while the app is closed — a settle push
   could refresh the cached conductor pane so a cold-offline visit
   is never stale-beyond-last-push. Cheap, aligned, but a scope jump
   (SW rendering decisions → cached HTML? no — data-only into IDB is
   actually clean). Lean: v2, after the v1 cache-on-visit proves the
   shape.
2. **Auto-reload the shell after flush?** v1 says tap-to-go-live
   (reload mid-read destroys scroll position). If usage shows people
   immediately reload anyway, the bar auto-reloads after N seconds —
   trivial to change, left as a behavior knob.
3. **Staged attachment uploads** — attach offline now by staging the
   image *bytes* in the outbox and uploading at flush time. Doubling
   outbox size per image and a new upload-at-flush lane; the v1
   honest-disable is probably right forever, or at least for v1.
4. **Marker format** — `[voir: <id>]` is readable and conventional,
   at the cost of a few tokens of model context per message. If the
   context tax ever matters, a shorter prefix (`v:`) or
   trailing-line position is a one-constant change.
5. **Old-cache migration** — the `schema` constant bumps when the
   wire shape evolves; v1 degrades honestly ("cache from an older
   voir — connect to refresh") and refetches. A real migration path
   is unwritten until a schema bump actually happens.
6. **Background-refresh policy while foreground-idle in another
   pane** — today only the visited pane mirrors. A "keep conductor
   warm in background while online elsewhere" mode would fight the
   SSE subscription model (one stream per open chat). Parked: not
   until the visit-driven cache demonstrably misses.
