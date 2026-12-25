# Folder info: the Info board (agent-maintained quick info)

**Status:** implemented — store, HTTP API, MCP endpoint, Info
tab, pi extension, launcher env plumbing (see "Integration
points"). Anchored to the code; check the anchors before
changing.
**Scope:** a per-**worktree** board of quick information — links
to test/preview environments, current test/deploy state, working
notes — that the attached **agent** maintains (via voir's MCP
server) and the user reads on the **Info tab**. Folder-scoped on
purpose: the board survives every session in the worktree and
both launcher and voir restarts, which is the whole point —
"quick information with history between sessions".

## The problem

voir-cards and chat prose already carry links and state, but they
**scroll away with the transcript** — test env URLs and "tests:
red" get buried a hundred messages deep, and a new session in
the same worktree starts with none of it visible. The user asked
for the inverse: a small surface the *agent* updates "when it
sees fit" and the user can glance at from any session.

`docs/contextual-tools.md` already anticipated this as
mechanism #3 — "voir as MCP server, the agent-agnostic end
state" — but nothing was built. This doc is that, scoped down to
one concrete surface.

## The decision: folder-scoped board, MCP write path

Four layers, each independently useful, sharing one store:

```
agent process (per folder)                voir server
┌─────────────────────────┐   ┌──────────────────────────────────┐
│ extensions/voir-info    │   │ /mcp   set_info/clear_info/get_info
│ (env-gated on VOIR=1)   ├──▶│ /api/folder-info  (machines + UI) │
└─────────────────────────┘   │ folder-info.json (the store)      │
                              │ Info tab (the reader)             │
                              └──────────────────────────────────┘
```

1. **Store** — `app/lib/folder-info.server.ts`, a direct clone
   of the session-status store pattern (lazy sync reads,
   debounced 500ms atomic writes, globalThis-pinned singleton).
   `$VOIR_DATA_DIR/folder-info.json`, keyed by folder path,
   entries upserted by `key`, capped at 20 (stalest other entry
   evicted), `at`/`by` provenance on every entry.
2. **HTTP API** — `api.folder-info.tsx`: `GET ?folder=` (the
   tab's poll, no auth like every GET) and `POST` with the
   master token (upsert or clear). The machine lane: cron/HA
   can maintain a worktree's board the same way they seed
   conversations through the inbox.
3. **MCP server** — `api.mcp.tsx` at **`/mcp`**: hand-rolled
   JSON-RPC 2.0 over streamable HTTP, stateless (no
   `Mcp-Session-Id`, GET/DELETE → 405, notifications → 202,
   batches answered). Three tools: `set_info`, `clear_info`,
   `get_info`. Same validation as the HTTP twin
   (`parseInfoEntry`).
4. **Extension** — `extensions/voir-info/index.ts`: registers
   the MCP server via `pi.registerMcpServer` when `VOIR=1`, the
   same gate extensions/voir-rich uses. Terminal pi, print runs
   and other hosts stay silent; missing env (older voir, token
   unset) degrades to "no server, no tools".

## Attribution & security

The hard problem of "voir as MCP server" is attribution: an MCP
call arrives over HTTP with no session identity, and the agent
process is per-*folder*, not per-session. **Folder scoping
dissolves it** — the board's identity IS the folder:

- The extension binds `$ACP_FOLDER` into the registered URL
  (`/mcp?folder=…`), so the model can't aim writes at another
  worktree, and the tools stay argument-light.
- Auth is `X-Voir-Token: $VOIR_INFO_TOKEN` — one master token,
  the same class as `VOIR_INBOX_TOKEN` (host-local/tailnet
  posture, token in `.env`, unset ⇒ 503). The launchers load
  `.env` (`acp-lib.loadRepoEnv`) so agents get it in spawn env
  without ops exports.
- Tools echo what they wrote and where, so a wrong binding is
  self-evident in the tool result.

**Hardening path (deliberately not v1):** per-folder tokens
minted at registration would make the folder binding
unforgeable — it needs acp-spawn to mint *before* spawn (the
current lifecycle registers after) and a token registry; the
shared token matches the inbox's existing trust model, so it
ships first. The **end state** is protocol-native: voir already
passes `mcpServers` in `session/new` (`AcpClient`), pi-acp
accepts but doesn't wire them (`mcpCapabilities: { http: false,
sse: false }`) — once it does, voir can hand a per-session
server config at session creation and the env vars disappear.

## Data model

```json
{
  "version": 1,
  "folders": {
    "/home/bjorn/code/voir": {
      "entries": {
        "test-env": {
          "key": "test-env",
          "kind": "link",
          "label": "Test env",
          "value": "http://localhost:5173",
          "at": 1760000000000,
          "by": "pi · auth refactor"
        }
      }
    }
  }
}
```

- `kind`: `link | state | note` — drives the row icon and
  rendering (links are tappable anchors; state renders mono).
- `key`: upsert identity, slug `^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$`.
- `by`: free-text provenance — several sessions (and agents)
  share one board, so rows carry who wrote them.
- Validation (`parseInfoEntry`, shared by both write surfaces):
  label ≤ 80, value ≤ 500, `url` must be absolute http(s), `by`
  ≤ 120.
- **Never pruned**: `DELETE /api/folders` is routine launcher
  lifecycle (acp-spawn unregisters on teardown) and must not
  wipe boards — the same call session-status.md made. A stale
  board costs bytes.
- A per-key value **changelog** is reserved but not built: v2 can
  grow `history: [{value, at}]` on the entry without migration.

## UI: the Info tab

- Fourth segment in the one-bar tab strip — Chat | Files |
  Changes | **Info** — icons-only under 480px as today (4×36px
  fits the cover pane), labels above. Files and Changes are
  already folder-scoped tabs; Info joins them as the third
  folder surface, reachable from any session of the worktree
  (`?view=info` preserves the session id like the other tabs).
- A **blue dot** on the segment when the board has entries
  (`hasInfo` stamped by the chat/info loaders per navigation).
- `InfoView` (`app/components/InfoView.tsx`): rows of
  kind-icon, label, value (links tappable, state mono), `by ·
  timeAgo`. Polled every 2s while visible (`useFolderInfo` —
  the same poll-vs-SSE call useSessionStatus documents). Empty
  state explains the surface.
- **Read-only**: no user add/edit/clear in v1 — the agent owns
  the board, and a hand-edited row would just be stale at the
  next upsert. The user's lever is the chat ("update the Info
  board"), the agent's is the tool.

## Env plumbing (launchers)

- `bin/acp-lib.mjs` `loadRepoEnv()` — dotenv-style `.env` loader
  (shell wins, resolved from the repo, silent when absent),
  called by acp-spawn and the supervisor at boot: same file
  bin/server.ts loads.
- Both launchers inject `VOIR_UI_URL: <the --ui / config ui>` —
  the one thing the child can't know — next to the existing
  `ACP_FOLDER`/`VOIR=1`. `VOIR_INFO_TOKEN` rides plain
  `process.env` inheritance.
- `bin/dev.mjs` defaults `VOIR_INFO_TOKEN ??= "dev-voir-info"`
  so the dev/e2e stack is exercisable out of the box and the
  walkthrough pins entries deterministically. Note the mismatch
  this creates on purpose: an agent you spawn by hand against
  a dev stack must carry the same token — export
  `VOIR_INFO_TOKEN=dev-voir-info` for the spawn (shell env wins
  over the `.env` the launcher would otherwise load).
- Production: set `VOIR_INFO_TOKEN` in `.env`, restart voir
  (server reads it per request) and the supervisor (its children
  need the env; a supervisor restart restarts agents).

## Non-goals / out of scope (for now)

- **User editing of the board** — read-only UI; the agent is
  the writer.
- **Transcript echo** — the tool call already renders in the
  transcript (`mcp__voir__set_info` rows); no extra system
  message is synthesized.
- **Session-scoped entries** — the schema could grow a
  `scope: "folder" | "session"` flag later; nothing today needs
  a per-session row that the transcript doesn't already carry.
- **Registration coupling** — the write paths check only
  absolute-path existence, not SessionManager registration:
  machines may write before/after an agent leg exists, and a
  board with no live session is simply unreachable, not
  dangerous. Keeps the routes testable without the bridge.
- **ACP-native `mcpServers` handoff** — blocked on pi-acp (see
  Attribution); voir's client side is ready.

## Testing

- `test/folder-info.test.ts` — store (upsert/cap/eviction/
  clear/sanitize/persistence), `parseInfoEntry` matrix, the
  HTTP API (auth, shapes, 400s, 503) and the full MCP protocol
  (initialize/echo, notifications 202, tools/list, tools/call
  write+echo, isError vs -32602, batches, 405s) — all against
  real tmpdirs and Request objects, no bridge.
- `test/route-parse.test.ts` — the `?view=info` branches.
- `test/e2e/walkthrough.spec.ts` — "info" step: pin via the HTTP
  twin (the dev token), open the Info tab, assert rows, the
  tappable link, provenance line, tab round-trip, no sideways
  leak on all three displays.
