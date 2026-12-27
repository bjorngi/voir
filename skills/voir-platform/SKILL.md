---
name: voir-platform
description: How voir (the chat host) works for agents attached to it via ACP/voir — the machine inbox for seeding conversations, session/folder model, push notifications, conductor mode (the orchestration MCP toolset — fleet_inventory, session_digest, search_transcripts, dispatch, send_to_session, set_digests), the file-image seam, upload/serve routes, environment (VOIR/ACP_FOLDER, VOIR_INBOX_TOKEN, VOIR_ORCHESTRATOR_TOKEN), and which agent capabilities voir reads (promptCapabilities, model vision _meta). Load when you want to integrate with voir programmatically — seed conversations from scripts/triggers, dispatch work into other sessions, push content into voir, understand what the host renders or persists, or debug host-agent interaction.
---

# Voir platform — how the host works (agent integration reference)

Voir is a chat UI for ACP agents. Your session runs in a **worktree
folder** (`$ACP_FOLDER` = the folder path, `VOIR=1` marks a voir-launched
agent). One folder can hold many sessions; session ids survive agent
restarts (pi session files are the truth).

## What voir renders in replies (short version)

Fenced blocks + inline spans route through a module registry — full
schemas in the **voir-rich** skill. TL;DR: `mermaid`, `voir-card` (JSON
summary cards with tappable actions), `voir-chart` (series data → chart),
`d3` (your code, sandboxed), `html` (single-file app, sandboxed),
backticked worktree image paths → thumbnails.

## Talking to voir over HTTP (server-side, when you control scripts)

Token: `$VOIR_INBOX_TOKEN` (read it from voir's `.env` if the wrapper
scripts do) — never in URLs or logs.

### Seed a conversation (machine-initiated chat)

```
POST /api/inbox
X-Voir-Token: <VOIR_INBOX_TOKEN>
{ "folder": "<abs worktree path>", "prompt": "…",
  "notify": "on-settle|on-create|both|none", "title": "…",
  "from": "<provenance label>" }
→ 201 { sessionId, folder }
```

Voir creates the session, sends the prompt as the first user turn
(prefixed `[from: …]`), pushes the phone when the turn settles. This is
the universal trigger interface: anything that can make an HTTP call
(cron, HA automations, alert webhooks, **your own tools**) can start a
conversation. Retry on 503/timeout — the agent may be rebooting.

### Push notifications

- `POST /api/notify/test` (no token): body `{ url?, text?, title?, tag?,
  folder?, sessionId? }` — fires a test/deferred push to every
  subscribed device. Use sparingly (it bypasses the inbox; for the
  deferred-quiet-hours pattern the alert bridge does exactly this).
- Push payloads are ≤4KB text-only — no image bytes. The graph-in-push
  pattern is on the roadmap (grafana panel-image URLs).

### Files & images

- `GET /api/folder-file?folder=<abs>&file=<rel>&raw=1` — serves
  worktree images (traversal-checked). Backtick such paths in replies —
  voir thumbnails them automatically.
- `GET /api/folder-file?folder=&file=` — text file contents (the Files
  tab uses this; binaries are described, not delivered).
- `POST /api/uploads` (multipart `file`) — voir-side image store; chat
  attachments ride it. `GET /api/uploads/<id>` serves one back.

### Session state

- `GET /api/session-status` — the "Working on" snapshot (all folders'
  active sessions with live state: working/waiting/fresh/idle/offline).
- `POST /api/session-status` — `{ folder, sessionId, status: "active" |
  "archived" | "none" }` — the curation overlay.

### Folder info — the Info board

Each worktree has a persistent **Info board**: links (test/preview
envs, dashboards, PRs), state (test/deploy status), notes — pinned by
the folder's agent through **voir's MCP server** and shown on the
**Info tab** (fourth tab in the session header). It survives sessions
and restarts; keep it current as facts change.

- **As the agent**: the `voir` MCP server is registered automatically
  in voir-launched sessions (the extensions/voir-info extension does
  it from `VOIR_UI_URL` + `VOIR_INFO_TOKEN` + `ACP_FOLDER` in your
  spawn env). Tools: `set_info` (upsert by key), `clear_info`,
  `get_info`. Read the board with `get_info` when resuming work.
- **From scripts/machines** (token: `$VOIR_INFO_TOKEN`, same
  `X-Voir-Token` header as the inbox):

```
GET  /api/folder-info?folder=<abs>          → { folder, entries }
POST /api/folder-info                        (X-Voir-Token)
{ "folder": "<abs>", "key": "test-env", "kind": "link",
  "label": "Test env", "value": "http://…", "by": "cron" }
{ "folder": "<abs>", "clear": true | "<key>" }
```

- Design + the MCP endpoint's own contract: `docs/folder-info.md`.

## Conductor mode — dispatching into other sessions

When a session is launched with a role flag, voir registers a second
MCP server, **`voir-orchestrator`** (`VOIR_ORCHESTRATOR=1` for a
conductor, `VOIR_DIGEST=1` for the digest agent;
`VOIR_ORCHESTRATOR_TOKEN` in the repo `.env`; the bind carries
`?folder=<yours>&agent=<name>`). Without the role it is simply not
there — classic sessions see only the `voir` board server.

Read tools, available to **every** role-flagged agent:

- `fleet_inventory` — every registered folder (agent, role, fence,
  liveness) and every session with live state, fresh digest, and
  whether you own it. Call this FIRST when routing: prefer continuing
  an existing session over creating one.
- `session_digest {folder, sessionId}` — title, size, first user turn,
  latest exchange, stored digest. Cheaper than replaying.
- `search_transcripts {query}` — cross-session content search with
  snippets.

Conductor-only writes:

- `dispatch {folder, topic, brief, sessionId?, title?, report?}` —
  seeds `brief` as a turn in a new or existing session there and puts
  it on the fleet board. With `report: true` (default) its result is
  **relayed back into your chat** when it settles — you are never
  blocked waiting, so never poll or sleep on a dispatch.
- `send_to_session {sessionId, brief, topic?, report?}` — follow-up to
  a session you own (same budgets).

Digest-agent-only write: `set_digests {digests: [{folder, sessionId,
text}]}` — one ≤200-char summary per session in the batch.

**Budgets are server-enforced, never prompt-enforced.** A human turn
grants `VOIR_CONDUCTOR_BUDGET` dispatches (default 3); a relayed
settle grants `min(left, VOIR_CONDUCTOR_RELAY_GRANT)` (default 1);
autonomous chains stop at `VOIR_CONDUCTOR_CHAIN_MAX` (default 3). A
refusal is **data, not an error**:

```json
{ "refused": "budget", "grant": 1, "spent": 1, "budgetLeft": 0,
  "note": "…tell the user, or ask them to send another message" }
```

`refused` ∈ `frozen` | `confirm` | `budget` | `chain` | `unresolved`.
On `confirm` (autopilot off) present the proposal to the user and
re-call the same tool with `confirm: true` once they approve. On
`frozen`, new dispatches are halted — running work continues; say so
and stop proposing.

**Where the user finds it**: no address bar on a phone — `/c` is one
tap from the ☰ menu, the home row, and the row pinned above every
folder's session list.

**Referencing sessions in prose**: backtick `voir:s:<sessionId>` and
voir renders a live chip (title + working/waiting dot, tap opens the
chat). Use it whenever you mention a session you dispatched to.

**Attribution**: every agent message you emit while a turn runs is
paired back to the user message that started it, shown as `↳ re: …`
above the answer group; settle pushes quote the same subject. Keep the
matching subject in one contiguous reply — interleaving two unrelated
answers in one turn makes both harder to attribute, even though the
host pairs them correctly.

Design and honest gaps: `docs/conductor.md`.

## What voir reads from you (capabilities)

- **initialize**: `agentCapabilities.promptCapabilities.image` gates the
  composer's paperclip — set it true when your runtime can carry image
  content blocks in `session/prompt`.
- **models**: `_meta.piAcp.input` per advertised model (`["text",
  "image"]`) → the model drawer marks vision-capable models (`·
  vision`) and warns when attaching images under text-only ones.
- **transcript**: your `session/update` stream IS the transcript — text,
  tool calls (with `rawInput`, e.g. the ask_user question cards turn
  into tappable option cards), diffs render as inline diffs.

## Conventions worth keeping

- The user's phone may be behind a push, closed app, or deep in reply
  flow. Write replies that stand alone; put the question in the last
  line.
- Machine-seeded conversations carry a `[from: …]` marker on the first
  user turn — it's provenance, not a command.
- Voir is agent-agnostic by design: never assume voir-specific tools
  exist in another host; degradation is always plain markdown.

## Where the implementation lives

`/home/bjorn/code/voir` — docs/: rich-content.md (this domain),
two-way.md (inbox/push design), session-status.md (the overlay),
images-and-share.md (uploads/share). The extension assembles its
system-prompt section from the module guides in
`app/lib/render/registry.ts` (`assembleNudge()`) — modules carry
their own docs; update both in the same change.
