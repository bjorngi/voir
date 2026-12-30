# Conductor mode — one chat that orchestrates the fleet (design)

**Status:** built (2026-12-27) — phases 1–4 of the build order landed in
one commit; phase 5 (roads) stays open. The section "What was built"
below maps the design onto the code, including the places the build
deviated. The rest of this doc is the contract the code follows. Companions: [two-way.md](./two-way.md) (the inbox machinery the
dispatch/relay lanes reuse), [session-status.md](./session-status.md)
(the overlay-store pattern and `activityOf`), [search.md](./search.md)
(the transcript index digests read), [folder-info.md](./folder-info.md)
(the MCP-server pattern the toolset copies), [contextual-tools.md]
(./contextual-tools.md) (env-gated tool registration), [supervisor.md]
(./supervisor.md) (fences — the only honest "hard constraint").

## Goal

One chat — the **conductor** — that is the front door to *everything*:
routing work to the fleet, but also the place where all your thoughts
land — implementation musings, "what's the weather in Manila",
half-formed ideas. It answers what it can answer itself (strong model,
its own general tools); it routes what deserves a session — an
**existing session when the thread matches, else a new one in a
registered folder** — seeds each with a brief ("constraints"), follows
their progress, and reports back when they settle. Every worker stays
an ordinary voir chat you can open and steer by hand at any time.

## Why — product principles

Decided with the mode (2026-12, "why" discussion); these outrank any
mechanism below when the two conflict.

1. **One place for all thoughts.** Work, ambient questions, life —
   one thread. The value is cross-domain: because everything flows
   through it, the conductor can notice that seemingly random
   information connects to fleet state ("Manila" ↔ the
   travel-app session) and surface the side effect nobody asked
   about.
2. **Never stuck in "waiting" — in either direction.** You never
   wait on the conductor; it never waits on workers. No state of
   the chat ever means "come back later" — see Never-waiting
   mechanics. This principle is why the relay loop is v1 scope:
   without it, dispatching means waiting by hand.
3. **Requests dispatch; observations propose.** Direct
   instructions autopilot (budget applies). Ambient-derived
   side-effect candidates are *surfaced* — in the reply or a card —
   and only spend budget on your confirmation. Autopilot covers
   what you asked for, not what it overheard.
4. **Answer in place; dispatch only when a session deserves it.**
   Cheap questions (weather, a quick fact) get answered by the
   conductor itself in the same turn. A worker is for work or for
   durable context — never a lookup.
5. **Multitasking by construction.** Parallelism comes from the
   fleet, not from you juggling chats — "keep five things moving"
   should cost one message each, and none of them should ever make
   you wait.
6. **Legible interleaving.** One thread carrying several subjects
   must stay parseable at a glance: every response names the
   subject it answers, every push names the subject it carries —
   fleet work and totally separate ambient questions alike.

Non-goals: worktree management (still the launcher's job — the conductor
dispatches only to *registered* folders; a folder that doesn't exist
yet is a card telling the human to register one), a task-DAG/queue UI
(dispatches are conversations, not cards), voir running any model
(the digest lane included — see below), and forking the app (the
conductor route is a skin, see Invariants).

## Decisions (2026-12, recorded)

1. **Surface: special top-level route** (`/c`) with its own header and
   fleet board — implemented as a skin over a normally-registered,
   flagged folder, not a parallel app.
2. **Autonomy: autopilot by default.** The conductor dispatches without
   asking. Guardrails are **server-enforced** (budgets, chain caps,
   freeze), never prompt-requested.
3. **Loop-back in v1:** worker settles relay into the conductor as
   seeded turns.
4. **Routing bias: reuse-first.** Prefer existing sessions; spawn only
   when nothing fits (the AGENTS.md contract, backed by digest/search
   tools).
5. **Summaries: background digest pipeline** — agent-mediated; voir
   itself never calls a model.

## Prior art (one paragraph, for honesty)

The pattern is a crowded 2026 category: twr (one orchestrator
conversation → named threads on any ACP agent), SpurCode (brain + ACP
workers), Vicoa, Polpo ("Alien Mind"), Dispatch, AIReins, vibe-kanban,
plus the framework classics (CrewAI hierarchical, LangGraph
supervisor). What those center is **spawning fresh task threads**; what
this design centers is **routing into durable, long-lived sessions** —
the fleet voir already has (worktree chats, machine-seeded checkups) —
with the chat host itself as the tool surface and event bus. That
router-first angle, on top of voir's production two-way machinery, is
the part worth building; the spawner is a degenerate case of the same
tool (`dispatch` without a matching session).

## Invariants (kept — they're load-bearing)

- **The conductor is still folder + ACP agent + sessions.** `/c`
  resolves to the flagged folder and renders its session(s). No second
  session store, no second event model. Registration grows an optional
  `role: "conductor"` (acp-spawn `--conductor`; supervisor presets may
  carry it too). `FolderState.role` in `sessions.server.ts`.
- **voir never runs a model.** Background digests are seeded into a
  designated **digest agent** (cheap model, supervisor-managed) which
  writes digests back through a token'd tool — the hiet-checkup shape,
  minus cron: voir's own event loop is the trigger.
- **Soft constraints are briefs** (seeded first turns, provenance-
  marked); **hard constraints are fences** (existing supervisor preset
  switching). v1 ships briefs; `switch_fence` is a road item and is
  card-gated, never autopilot.
- **Machine-seeded turns carry provenance** (`[from: …]`) — relays and
  digest seeds included, via one shared seeding path.

## Architecture

```mermaid
flowchart LR
    U["You (phone)"] -->|"just talk"| C["/c — conductor chat<br/>strong model · AGENTS.md role"]
    C -->|"fleet_inventory · digest · search"| V["voir server"]
    C -->|"dispatch / send_to_session<br/>(server-enforced budget)"| V
    V -->|"createSession + seed brief<br/>[from: conductor]"| W1["Existing or new<br/>worker session"]
    W1 -->|"settle → relay<br/>[from: worker] excerpt + state"| C
    V -->|"batch-seed raw material"| D["Digest agent<br/>cheap model"]
    D -->|"set_digests (token)"| V
    V -.->|"push (deep-link)"| U
    U -.->|"tap chip / fleet row"| W1
```

### Never-waiting mechanics

Principle 2 as mechanisms — mostly already true by construction;
pinned here so a regression is visible as one.

1. **Dispatch tools return immediately.** `dispatch`/
   `send_to_session` complete when the brief is seeded:
   `sendMessage` is fire-and-forget (`void runPrompt`), so the tool
   call never holds a turn for worker progress.
2. **The composer never blocks.** voir already queues user messages
   behind a running turn (pi-acp's turnQueue, the "Queued (n)"
   badge): fire the weather question mid-dispatch and it lands next
   turn. The keyboard is always usable.
3. **Conductor turns are short by contract.** The role forbids
   in-turn waiting on fleet state — no "checking if the worker is
   done"; that is what relays are for. Tool reads are capped
   (digest budgets); heavy synthesis is the background digest
   lane's job, not a turn's. Structurally underneath: the toolset
   has **no blocking primitive** — nothing in the orchestration
   grammar can await another session's progress — so waiting is
   unrepresentable, not merely discouraged. A polling loop burns
   only the conductor's own seconds, never yours.
4. **Results arrive; they are never fetched.** `report: true` →
   relay. `report: false` → the fleet board's live states plus one
   tap on the chip. "Go check the worker" is never the answer.
5. **Questions don't block.** ask_user is the sentinel pattern
   (contextual-tools.md): the turn ends with a card, you answer
   whenever, the chat stays usable.
6. **Away from the screen, push carries it.** On-settle pushes
   deep-link in; the conductor is the notification center (see
   Push policy).

### Turn attribution — which response answers which message

Principle 6's mechanism. In a conductor thread several subjects
interleave — your dispatch request, an ambient question, a relayed
worker result — and the flat transcript turns into soup the moment
two of them are in flight at once. voir fixes this **mechanically**;
no model cooperation is needed:

1. **Turn pairing ledger.** `sendMessage` stamps each queued input
   (human message or relay seed) with an input id; turns serialize
   FIFO per session (pi-acp's turnQueue is the guarantee), so each
   agent turn binds to the earliest unbound input. Every message
   of that turn carries `replyTo: <input id>`.
2. **Reply anchors.** The first agent message of each turn renders
   a compact anchor — "re: 'fix the flaky login test…'" for a
   human input, "re: [worker] login-test" for a relay seed. Tap
   scrolls to the input (the search `?focus=` mechanic). An ambient
   question answered three relays ago stays findable.
3. **Topic tags.** Dispatch-registry entries carry a topic (a slug
   from title/brief); relay seeds and their answers render it as a
   colored tag chip (color hashed from the slug) — scan-level
   separation of fleet subjects inside one thread.
4. **Attributed pushes.** The settle push leads with the bound
   subject (see Push policy) — "login-test · fixed, 31 tests pass",
   not a bare excerpt.

Honesty limits: pairing is **live-only** — it is not in agent
truth, so a replayed transcript (`session/load`, resync, restart)
renders without anchors until new turns arrive; degrade to plain
chat, never wrong anchors. Cancel drops queued inputs — unbind
them, mark unanswered.

### Conductor workspace — the durable brain

The conductor's folder (a small neutral repo dir, supervisor-managed,
ideally under a read-only fence — its edits happen through voir's
tools, not its shell) carries more than the role file:

- **NOTES.md** — the conductor's own running notes: project map
  (which sessions hold what), standing preferences and routing
  history, open side-effect ideas. Read on resume, updated as
  facts change. One long-lived thread accretes and compacts;
  NOTES.md is what survives — "all my thoughts in one place"
  needs a place that outlives the context window.
- **General tools** — the conductor answers ambient questions
  itself: web search/fetch for Manila, the estate HA MCP for home
  (and live `ha:` chips in its replies, rendered by the rich
  registry), charts/cards for anything visual. This wiring is
  agent-side config (the conductor agent's own MCP/extension set
  at spawn), not voir code — voir just renders what comes back.
- **Compaction** — the role says `/compact` on a cadence; NOTES.md
  is the durable carry across it.

### The orchestration toolset (agent-facing)

New server module `app/lib/orchestrator-mcp.server.ts` on the
`folder-info-mcp.server.ts` template (stateless streamable HTTP, thin
route wrapper in `routes/` — same "no route exports dragging node:fs
into the client" constraint as `api.mcp.tsx`). Mounted at a **second
endpoint** (`/orchestrator/mcp`) because its reach is deliberately
cross-folder — the folder-info server's URL-binding (`?folder=`) is the
_wrong_ scope here, and keeping them separate keeps the trust story
readable. Auth: `X-Voir-Token: VOIR_ORCHESTRATOR_TOKEN` (unset → 503,
the inbox convention).

Registered by the `extensions/voir-info` extension **only for flagged
agents** (`VOIR_ORCHESTRATOR=1` in the spawn env, alongside
`VOIR_ORCHESTRATOR_TOKEN` — the exact env-gated pattern the info
extension uses today). Read tools register for **every** voir-launched
agent (knowing the fleet is harmless and generally useful); write tools
only for `role: "conductor"`.

| tool | args → result | who gets it |
| --- | --- | --- |
| `fleet_inventory` | → folders (path, agent, fence, status), sessions (sessionId, folder, title, `digest?`, live state via `activityOf`, lastActivityAt, active/archived) | everyone |
| `session_digest` | sessionId → raw-material digest: first prompt (the task), last user+agent exchange, plan block, tool-call names — token-capped; the **tier-1 fallback** when no cached digest exists | everyone |
| `search_transcripts` | query → wraps `search.server.ts` | everyone |
| `dispatch` | {folder, sessionId?, title?, brief, report?} → reuse-or-create + seed the brief; stamps the ownership registry; returns {sessionId, chip: `` `voir:s:<id>` ``, budgetLeft} | conductor |
| `send_to_session` | {sessionId, text, report?} → same minus creation; queues normally behind a busy turn | conductor |
| `switch_fence` *(road)* | {agent, preset} → proxies `supervisor-proxy.server.ts`; **card-gated** — the tool result tells the conductor to propose, the call only happens after a human taps the card | conductor |

Tool results embed the chip syntax, so the conductor quotes session
references the way the host renders them — no UI convention the model
has to invent.

### Ownership registry (dispatch-registry)

`$VOIR_DATA_DIR/dispatch-registry.json`, status-store conventions
(atomic tmp+rename, debounced flush, prune on `listSessions` only —
the session-status rules apply verbatim). Entry keyed
`{folder, sessionId}` → `{conductorFolder, at, brief, budgetLeft,
relays, report}`. This drives the fleet board, the relay guards, and
pruning.

### The relay loop + guardrails (autopilot's brakes)

**`seedConversation`** — extracted from `api.inbox.tsx` into
`sessions.server.ts` — is the one seeding path (inbox, relays, digest
lane): create-or-target session, `[from: …]` marker, normal queue
semantics, settle-push arming where wanted.

**Relay.** `dispatch(report: true)` arms a settle watcher shaped like
`armSettlePush`: on `busy:false` → seed the conductor with
`[from: worker <title>] state: waiting · result: <140-char excerpt>`.
Skipped when `listenerCount > 0` on the worker (a human is watching;
the watcher still records the relay for the fleet board). One relay per
settle. Relays are best-effort like settle pushes: a conductor folder
that is down means the seed fails and is logged, never retried forever.

**Budgets — server-enforced in the toolset, not prompt-requested:**

- A **human** message in the conductor grants `VOIR_CONDUCTOR_BUDGET`
  (default 3) dispatches.
- A **relay seed** grants `min(entry.budgetLeft, VOIR_CONDUCTOR_RELAY_GRANT`
  (default 1)) — chains propagate but decay. Without a human turn,
  autonomous chaining caps at `VOIR_CONDUCTOR_CHAIN_MAX` (default 3)
  relay hops; beyond it the tools refuse with a **structured result**
  ("budget exhausted") the conductor can render as prose, not an error.
- Every `dispatch`/`send_to_session` decrements; refusals return the
  remaining count so the conductor can plan and say so.

**Freeze.** `POST /api/orchestration/freeze` toggles a conductor-scoped
in-memory flag; write tools refuse while frozen; the `/c` header shows
it. This is the kill switch for the whole mode — one tap from the
phone.

**Autopilot exceptions (AGENTS.md-mandated, card-backed):** fence
changes, budget exhaustion, dispatch-target ambiguity the tools can't
resolve, offline targets — and the requests/observations split
(principle 3): ambient-derived side effects are *proposed* in the
reply or as a card, and only dispatch on your confirmation. `ask_user`
cards exist and render; the conductor is prompted to use them only
for these cases — everything else it just does and reports.

### Digest lane (background, agent-mediated)

- **Store** `$VOIR_DATA_DIR/session-digests.json`:
  `{folder+sessionId → {text (≤40 words), at, msgCount}}`.
- **Trigger:** `broadcast` in `sessions.server.ts` →
  `scheduleDigest(folder, session)` debounced; a batcher coalesces
  (default 60s window, ≤10 sessions per seed — env knobs) and
  `seedConversation`s the designated **digest folder** with each dirty
  session's raw material (title, first prompt, last exchange, plan).
- **Return:** the digest agent calls `set_digests` (MCP tool on the
  same orchestration server; `VOIR_DIGEST_TOKEN`) which writes the
  store. Untrusted agent output is stored as prose and rendered as
  prose — never executed.
- **Watermark:** re-digest when `msgCount` grew ≥10 or age >7d; the
  settle hook only marks dirty, never digests inline.
- **Degradation:** no digest folder registered → tools fall back to
  tier-1 on-demand (`session_digest`); stale digests carry age. The
  conductor's routing quality degrades gracefully, never breaks.
- **Cold start / backfill:** the lane's raw material comes from
  transcripts voir holds (in-memory or the search index, written on
  first load) — the pre-existing pile has neither. First enable runs
  a **one-time backfill**: bounded batches (same knobs as the
  batcher) of `session/list → session/load → digest`, throttled in
  the background; afterwards the settle hook keeps pace. Until a
  session's backfill turn arrives, its inventory row shows no
  digest — an honest gap, not a stale one.
- **Classic-voir win, shipped regardless of `/c`:** the picker and
  "Working on" rows show the digest line under the title — the
  "better summarize sessions" ask, as a standalone improvement.

### Surface: `/c`

`route("c", "routes/conductor.tsx")`. Resolves the flagged folder (an
honest empty state with the `acp-spawn --conductor` hint when absent);
renders its latest/active session through the existing chat machinery —
same SSE stream, same composer, same deep links
(`/f/<path>/s/<id>` and `/c` are two views of one session). Header
grows:

- **Fleet board:** owned sessions (registry ∩ `activityOf`) — state
  dot, title, tap → jump, ✕ → un-own. Data from the existing
  `useSessionStatus` poll plus a registry endpoint.
- **Autopilot + Freeze toggles** (see above).
- **Chips:** `` `voir:s:<sessionId>` `` inline module — the
  `ha:<entity>` precedent (`render/registry.ts` inline detectors; new
  resolve route `GET /api/session-chip/:id` shaped like
  `api.ha.state.tsx`, resolving via `lookupSession` with a
  `cachedSessionsFor` fallback). Read-only, tap navigates
  (`sessionUrl`).
- The flagged folder stays in the classic tree, pinned and marked —
  `/c` is a shortcut to it, not a replacement (deep links must keep
  working; hiding it would be a lie).

### Push policy

**Turn-completion pushes, generalized (classic-voir win, not
conductor-specific).** The inbox's `armSettlePush` moves out of
`api.inbox.tsx` into the settle path itself: any prompt sent —
composer, inline-notification reply, machine seed, dispatch — arms
a push at turn settle, suppressed while a viewer watches
(`listenerCount`, the existing rule). Closing the app mid-turn no
longer means silence; the inbox becomes just one more caller.

**Attribution (principle 6).** Push bodies lead with the subject
from the turn pairing: a relayed worker result arrives as
"<worker title> · <excerpt>" on the *conductor's* settle; your
ambient question arrives as "re: Manila weather · <answer>".
Tags stay per-session (`voir:<sessionId>`) so parallel subjects
stack readably in the shade.

**Workers.** With `report: true` the relay carries the result and
the conductor's own settle push delivers it — one attributed push,
no double buzz. With `report: false` the worker pushes at settle
directly (direct-watch mode). Either way, a question card mid-turn
pushes immediately ("<worker title> asked: <first question>") —
a waiting worker is the one thing that *should* buzz.

Quiet-hours, suppression and dead-endpoint rules inherit
two-way.md unchanged.

### Security / trust

`VOIR_ORCHESTRATOR_TOKEN` + `VOIR_DIGEST_TOKEN` (same class as
`VOIR_INBOX_TOKEN`). Write tools execute server-side with voir's
authority — the fence around the conductor *process* does not constrain
them, which is exactly why only flagged agents get the registration
and why the freeze switch exists. Worker transcripts feeding the
conductor are untrusted input at the same trust tier as everything
else on this box; provenance markers and server-side budgets are the
structural mitigations, not the only ones worth having.

## Session lifecycle — the worker list (2026-12-30)

Every dispatched worker carries a lifecycle state; the fleet board
sorts the work, honest rows only. Machine proposes, owner confirms:

- **active** — a dispatch re-opens (the only road out of archived and
  ready). Not dispatched and never re-classified = active by default.
- **waiting** — blocked on the owner, one inline reason. Set by the
  worker text that hands the ball back, and by the owner's "needs
  more"; rows with a pending ask_user (or a final message naming the
  human) surface first regardless of state.
- **parked** — cron sessions always park, never done: settled cron
  parks by type, a cron close-out parks, and the archive sweep only
  ever takes ready sessions, so automated work can never be eaten.
- **ready** — the worker's own close-out (below). awaiting your check.
- **archived** — the owner's spot-check ("check") folds the row out;
  transcripts, chips and search stay (the chip reports archived).

### The close-out protocol (standing doctrine for dispatch briefs)

A worker whose work is fully done reports readiness through the
`set_digests` close-out — the session's own reply, only for its OWN
folder, with three evidence lines: `tests` (the last test/verify
state as run — "passing N/N", never "I assume"), `verified` (what
was actually verified, end to end, named), and `delivered` (the one
line of what arrived). The close-out is a PROPOSAL, not a completion:
it makes the session ready — awaiting the owner's check — and only
the owner's check marks it checked-off. A close-out without evidence
is an unfinished session; cron sessions cannot close out to done at
all. Done requires Bjørn's spot-check — machine proposes, owner
confirms.

## Edge cases

- **Conductor folder offline** → `/c` degrades like any chat (existing
  banners); tools 503; relays fail-and-log (best-effort by design).
- **Worker folder offline at dispatch** → tool error; the conductor
  reports instead of spawning.
- **Worker session pruned agent-side** → registry prunes on
  `listSessions` (status-store rules; never on folder DELETE).
- **Relay while the conductor is busy** → normal queue semantics
  (`inFlightPrompts`); the relay is just a prompt.
- **Human takes over a worker mid-flight** → nothing special: the
  next digest/relay reflects the manual turn; ownership is not
  exclusive control, it's bookkeeping.
- **Two humans** → out of scope; voir is single-user by charter.

## What was built (2026-12-27)

Everything below is in the tree; phase 5 (roads) is not.

**Server (`app/lib/`).**

| Piece | File |
| --- | --- |
| `role` end-to-end (`acp-spawn --conductor/--digest`, supervisor `--role`, `POST /api/folders {role}`, `FolderState.role`) | `bin/acp-spawn.mjs`, `bin/voir-supervisor.mjs`, `bin/acp-lib.mjs`, `app/routes/api.folders.tsx`, `sessions.server.ts` |
| `seedConversation` — the one create-or-target + seed path (inbox, dispatch, relay, digest) | `sessions.server.ts` |
| Dispatch registry (durable JSON, prune on list, unown) | `orchestrator.server.ts` |
| Relay loop (settle watcher → seeded conductor turn), budget/chain/freeze/confirm guards, fleet rows | `orchestrator.server.ts` |
| Orchestration MCP server (read tools everywhere; `dispatch`/`send_to_session` for conductors; `set_digests` for digest agents) | `orchestrator-mcp.server.ts` + `routes/api.mcp-orchestrator.tsx` |
| Digest store, dirty queue, batcher, backfill | `digests.server.ts` |
| Turn attribution: `TurnInput` queue, FIFO binding, `replyTo` stamps, attributed settle pushes | `sessions.server.ts` |
| Viewer counting (push suppression distinguishes SSE viewers from internal watchers) | `sessions.server.ts`, `routes/api.stream.tsx` |

**Wire/UI.** `voir:s:<sessionId>` inline chip (`render/modules/session-ref.tsx`
+ `GET /api/session-chip/:id`); `↳ re: …` reply anchors on the answer
groups of a live turn (`Message.tsx`, computed in `ChatView.tsx`);
`/c` (`routes/conductor.tsx`) = the classic chat payload + a `board`
prop that mounts `FleetBoard` (rows, freeze, autopilot) above the same
`ChatView`; `GET/POST /api/orchestration`; three tap targets for a
phone with no address bar — the ☰ menu (from every view), the home
row above "Working on", and the same row pinned on top of each
folder's session list (`/api/nav` and the sessions loader both carry
a `conductor` field);
`bin/dev.mjs` spawns a third mock (`mock-conductor`, `MOCK_VARIANT=c`)
so the whole surface is exercisable without an agent binary.

**Deviations from the design, and why.**

1. **Attribution is inferred from turn serialization, not from a
   turn-id on the wire.** ACP v1 has no turn id, so every `sendMessage`
   pushes a `TurnInput` and the first chunk of each turn binds the next
   one FIFO (pi-acp's `turnQueue` guarantees the order). It self-heals:
   no queued input → no stamp, and the UI renders no anchor rather than
   a wrong one.
2. **The settle push moved into `sessions.server`, not a watcher per
   seed.** One code path serves classic chats, inbox lanes, dispatches
   and relays; `origin.mute` is how quiet lanes and relayed workers stay
   silent. `armSettlePush` in `api.inbox.tsx` is gone.
3. **`/c` has no action of its own.** The composer posts to the
   session's normal `/f/…/s/<id>` URL, so sending from `/c` is
   byte-identical to classic voir. `/c` with no conductor renders a
   setup card instead of redirecting.
4. **The conductor chat is the folder's active session**, else its
   newest, else a fresh one — created on demand rather than at
   registration, so `/c` always has a composer.
5. **Freeze/autopilot are in-memory per folder** (like the fence cache),
   not persisted: a voir restart clears a freeze. Deliberate for v1 —
   a freeze that survives restarts is a promise about a fleet that
   itself restarts; revisit with real usage (open question 4's cousin).
6. **Digests skip stubs.** Building material for a never-opened session
   would mean a `session/load` per session (an agent child each);
   only held transcripts are digested, and the backfill covers what
   was ever opened.

**Known gaps (honest list).** No share-sheet routing yet; `switch_fence`
is not exposed to the conductor (road); the digest lane's `msgCount`
watermark is stamped `0` by `set_digests` (the batcher re-checks against
its own material, so the effect is "re-digest sooner", not "never");
`/c` does not render the fleet board when the conductor agent is
degraded (rows need a live session to resolve); reply anchors are
live-only, so a reloaded conductor thread reads as plain chat.

## Testing

- **Unit:** budget/epoch math (human grant, relay grant, chain cap,
  refusal shape); registry get/set/prune; digest watermark and batch
  throttling.
- **Mock-bridge harness** (the `multi-agent.test.ts` shape):
  dispatch seeds a worker; a worker settle relays into the conductor
  with provenance; budget refusal returns data; freeze blocks writes;
  `report: false` arms no relay but still pushes.
- **Walkthrough** (`test/e2e/walkthrough.spec.ts`): `bin/dev.mjs`
  gains a third mock agent spawned `--conductor`; a `/c` step — open,
  fleet board renders, chip tap navigates, freeze toggles.

## Build order

1. **Foundation:** `role` flag end-to-end (acp-spawn → registration →
   `FolderState`); `seedConversation` extraction; dispatch-registry;
   orchestration MCP server (read tools + `dispatch`/`send_to_session`
   + token, extension gating). Drivable from any flagged chat; no UI.
2. **Surface:** `/c` minimal (resolution + header + fleet board) +
   `voir:s:` chips + freeze endpoint/toggle + the turn-attribution
   ledger with reply anchors (classic chats get anchors too). The
   demoable slice.
3. **Loop:** settle watchers → relay seeds, budget enforcement;
   turn-completion pushes generalized out of the inbox with
   attributed bodies; topic tags on relay seeds and answers.
4. **Digests:** store, dirty queue, batcher, `set_digests`, digest
   rows in the picker (classic win).
5. **Roads:** `switch_fence` (card-gated), share-sheet "route via
   conductor", per-area conductors (registry already keys by
   conductorFolder), chain-depth tuning from real usage.

## Open questions

1. One conductor or per-area? v1: one flagged folder is *the*
   conductor; multiple compose later without migration.
2. Relay body: fixed excerpt vs a tier-1 digest of the settle? (lean:
   excerpt — keep the conductor's context small; it can call
   `session_digest` when it wants more).
3. Conductor's own fence: recommend a read-only preset (its edits
   happen through voir's tools, not its shell) — worth a preset in
   `supervisor.json`, nothing in voir.
4. Digest knobs (`VOIR_DIGEST_*`) — names/defaults tuned after the
   first week of real traffic.
5. Share-sheet "route via conductor" — with digests (phase 4) or
   earlier? (lean: with digests — routing suggestions need them.)
6. Parallel ambient turns: a single thread queues your next message
   behind a running turn. The short-turn contract keeps that window
   small but not zero — if it ever chafes, the answer is a second
   conductor session in the same folder ("scratch with the brain"),
   not new machinery. Decide when usage shows it.
7. Turn-completion pushes for every session change the
   notification volume of plain voir. Suppression-while-watched
   keeps it sane; if real usage disagrees, the bell grows a
   per-session scope (the subscription store's `folders` field is
   already reserved for prefs like this — two-way.md open
   question 3).
8. Turn-pairing persistence: live-only (lean) vs a per-session
   sidecar so anchors survive replays — revisit only if replayed
   conductor threads actually feel unreadable without them.
