#!/usr/bin/env node
// mock-acp — a tiny in-memory stand-in for an ACP-compatible agent.
//
// Used by docker-compose for local development. acp-spawn launches this
// as a child process and bridges its stdio to HTTP, exactly the way
// it would bridge `pi-acp` or `opencode acp`:
//
//   - reads JSON-RPC 2.0 requests, one per line, on stdin
//   - writes JSON-RPC 2.0 responses on stdout (newline-delimited)
//   - writes JSON-RPC 2.0 notifications on stdout too; acp-spawn
//     forwards these to its SSE clients, which is how the chat UI
//     sees streaming chunks
//
// The point is to have the chat UI do something interesting without
// requiring a real agent binary, an API key, or a network round-trip.
//
// Behaviour:
//   - initialize            → protocolVersion 1 + minimal capabilities
//   - session/new, /load    → canned sessionId, fake model & mode lists
//   - session/prompt        → stream a few agent_message_chunk
//                              notifications, then resolve with
//                              { stopReason: "end_turn" }
//   - session/set_model,
//     session/set_mode      → ack with the chosen id, plus a
//                              current_*_update notification
//   - session/cancel        → ack (+ idle signal)
//   - session/list          → return the sessions we've created
//   - session/resume        → ack
//   - ping                  → { ok: true }
//
//   Seeded sessions: a pre-populated history for the dev compose
//   (MOCK_VARIANT=a|b|c picks the flavour — see SEED_SESSIONS).
//
// Streaming cadence is deliberately slow (a small delay between chunks)
// so the chat UI's "streaming" cursor is visible during a turn.

import { randomUUID } from "node:crypto";

// ── canned data ─────────────────────────────────────────────────────
const MODELS = [
  {
    modelId: "mock/cheery-1",
    name: "Cheery 1 (mock)",
    description: "A cheerful, lightweight mock model.",
    // _meta.piAcp.input mirrors the voir pi-acp patch (docs/
    // images-and-share.md): cheery accepts images, cryptic is
    // text-only — exercises the drawer's image markers and the
    // composer's vision warning.
    _meta: { piAcp: { input: ["text", "image"] } },
  },
  {
    modelId: "mock/cryptic-2",
    name: "Cryptic 2 (mock)",
    description: "Speaks in riddles. For vibes.",
    _meta: { piAcp: { input: ["text"] } },
  },
];
// One of each renderable rich-content block (docs/rich-content.md),
// emitted as a single agent_message_chunk when a message mentions
// "rich" — the module seam exercisable end to end.
const RICH_DEMO = [
  "Here's the deploy flow:\n\n```mermaid\nflowchart LR\n  A[ci green] --> B{canary?}\n  B -- yes --> C[ship 10%]\n  C --> D{healthy?}\n  D -- yes --> E[ship 100%]\n  D -- no --> F[rollback]\n```\n\n",
  // 24 hourly points, two series.
  '```voir-chart\n' + JSON.stringify({
    title: "CPU & memory (last 6h)",
    unit: "pct",
    type: "line",
    series: [
      { label: "cpu", points: Array.from({ length: 24 }, (_, i) => [
        Date.now() - (23 - i) * 900_000,
        Math.round(20 + 30 * Math.abs(Math.sin(i / 3))),
      ]) },
      { label: "memory", points: Array.from({ length: 24 }, (_, i) => [
        Date.now() - (23 - i) * 900_000,
        Math.round(60 + 15 * Math.sin(i / 5)),
      ]) },
    ],
  }) + '\n```\n\n',
  "```csv\ntime,cpu,memory\n" +
    Array.from({ length: 8 }, (_, i) => `18:${(i * 2).toString().padStart(2, "0")},${20 + i * 3},${60 + i}`).join("\n") +
    "\n```\n\n",
  '```voir-card\n' + JSON.stringify({
    title: "hiet checkup 2026-11-04",
    pill: { text: "healthy", tone: "good" },
    rows: [
      { k: "disk /", v: "42%", delta: "-2%", spark: [30, 33, 41, 44, 43, 42] },
      { k: "memory pressure", v: "12%", delta: "0%", spark: [14, 12, 13, 12, 12, 12] },
      { k: "failing pods", v: "0" },
    ],
    actions: [
      { label: "Drill into disk", kind: "prefill", value: "Why did disk usage grow the last week?" },
      { label: "Ack", kind: "send", value: "Checkup acknowledged." },
    ],
  }) + '\n```\n\n',
  'Kitchen is 21.5° right now: `ha:sensor.kitchen_temperature` — say the word if you want the heater on.\n\n',
  // Bespoke d3: agent-authored JavaScript, d3 preloaded in the
  // sandbox (docs/rich-content.md — module 9).
  "```d3\nconst data = [12, 30, 22, 40, 18];\n" +
    'const svg = d3.select("#viz").append("svg")\n' +
    '  .attr("width", innerWidth).attr("height", innerHeight - 8);\n' +
    'const w = innerWidth / data.length;\n' +
    'svg.selectAll("text").data(data).join("text")\n' +
    '  .attr("x", (d, i) => i * w + 6).attr("y", innerHeight / 2)\n' +
    '  .text((d) => "▮".repeat(Math.round(d / 5)))\n' +
    '  .attr("fill", (d) => d > 35 ? "#f87171" : "#fbbf24");\n' +
    'svg.append("text").attr("x", 6).attr("y", 14).attr("fill", "#737373")\n' +
    '  .text("service latency p95 — 5 buckets");\n```\n\n',
  // A miniature single-file app in the sandboxed frame.
  '```html\n<!doctype html>\n<html><head><meta charset="utf-8"><style>\n  body{background:#17171a;color:#e5e5e5;font-family:monospace;padding:16px}\n  h1{font-size:14px;color:#fbbf24;margin:0 0 8px}\n  button{background:#262626;color:#e5e5e5;border:1px solid #444;padding:8px 12px;font-family:inherit}\n  #out{margin-top:8px;color:#a3a3a3}\n</style></head><body>\n  <h1>counter (sandboxed)</h1>\n  <button id="b">+1</button> <button id="r">reset</button>\n  <div id="out">n = 0</div>\n  <script>\n    let n = 0;\n    const out = document.getElementById("out");\n    document.getElementById("b").onclick = () => { n++; out.textContent = "n = " + n; };\n    document.getElementById("r").onclick = () => { n = 0; out.textContent = "n = 0"; };\n  <\/script>\n</body></html>\n```\n\n',
].join("");

const MODES = [
  { id: "off", name: "Off", description: "No thinking." },
  { id: "low", name: "Low", description: "A little thinking." },
  { id: "high", name: "High", description: "Lots of thinking." },
];

// Slash commands advertised on every new/loaded session. The
// chat surfaces these in the `/` popover; sending one to the
// mock is a no-op (the mock doesn't expand commands — the
// chat treats them as plain text, so typing `/help` is the
// same as typing the literal four characters + a space).
const COMMANDS = [
  {
    name: "help",
    description: "List the commands this agent supports.",
  },
  {
    name: "compact",
    description: "Summarize older turns to free context window.",
    inputHint: "optional focus area",
  },
  {
    name: "init",
    description: "Scaffold a project description from the worktree.",
  },
  {
    name: "clear",
    description: "Start a fresh session in this folder.",
  },
  {
    name: "status",
    description: "Show the current model, mode, and session id.",
  },
];

// Pre-seeded sessions: the mock pretends these existed before
// the user opened the dev compose, so `session/list` returns
// something interesting on first load and the folder view in
// Voir shows more than just "+ New chat". Each seed gets a
// stable id (slug + index) so re-opening the same session
// after a server round-trip finds the same record.
//
// MOCK_VARIANT picks the set: "a", "b" and "c" give the dev
// folders distinct flavours (bin/dev.mjs and docker-compose
// set it — project-a is app work, project-b is the experiments
// repo, c is the conductor's orchestration chat), while unset
// serves the shared seeds plus the "a" extras, so a bare
// `acp-spawn … mock-acp.mjs` still looks like a lived-in
// worktree. Ages are staggered deliberately — minutes, hours
// and days — so the sidebar exercises its time formatting
// across the whole range.
const SHARED_SEEDS = [
  { title: "What is Voir?", minutesAgo: 5 },
  { title: "Rich content tour", minutesAgo: 10 },
  { title: "Fix flaky E2E tests", minutesAgo: 47 },
];
const VARIANT_A_SEEDS = [
  { title: "Refactor auth middleware", minutesAgo: 18 },
  { title: "Add a /health endpoint", minutesAgo: 90 },
  { title: "Triage the task list", minutesAgo: 300 },
];
const VARIANT_B_SEEDS = [
  { title: "Parse CSV edge cases", minutesAgo: 35 },
  { title: "Sandbox escape hatches", hoursAgo: 4 },
  { title: "Audit sample data", daysAgo: 2 },
];
// The conductor folder (docs/conductor.md): the orchestration
// chat. Its own variant keeps the seed ids namespaced (`seed-c-…`)
// — voir dispatches session updates by sessionId across ALL
// agents, so a third mock reusing "a" would cross-wire replays.
// Seeds are shaped like a conductor's history: a briefing turn
// that fanned out to the other two mock worktrees.
const VARIANT_C_SEEDS = [
  { title: "Monday triage", minutesAgo: 3 },
  { title: "Ambient questions", minutesAgo: 26 },
];
const VARIANT = (process.env.MOCK_VARIANT ?? "").toLowerCase();
const SEED_SESSIONS =
  VARIANT === "b"
    ? [...SHARED_SEEDS, ...VARIANT_B_SEEDS]
    : VARIANT === "c"
      ? VARIANT_C_SEEDS
      : [...SHARED_SEEDS, ...VARIANT_A_SEEDS];

// Seed ids are namespaced by variant (or a per-boot tag when the
// variant is unset): `seed-a-what-is-voir`, `seed-b-what-is-voir`.
// Voir dispatches session/update notifications by sessionId
// across ALL registered agents (safe for real agents — ACP
// session ids are UUIDs, globally unique), so identical seed
// ids in two mock folders would cross-wire the replays:
// opening the session in folder A would stream chunks into
// folder B's list stub. Unique ids keep the two mocks fully
// independent, the way two real agents are.
const INSTANCE = VARIANT || randomUUID().slice(0, 8);
const seedId = (title) => `seed-${INSTANCE}-${slug(title)}`;

// History for each seeded session, replayed as a stream of
// session/update notifications when the user opens it. The
// shape mirrors what a real agent would replay on
// session/load: a sequence of user messages, agent thoughts,
// agent text, and tool calls. The chat coalesces consecutive
// `agent_message_chunk`s into a single message and renders
// tool calls as inline diffs (when the content is a `diff`
// block) or text (when it's a `content` block).
//
// Delays are small (10–40ms) so the replay feels like a
// fast-forwarded "loading the transcript" rather than a
// prompt-time stream. The end-of-replay signal is the
// `available_commands_update` notification — the chat's
// `loadSession` waits for the first non-chunk event before
// returning.
const SEED_HISTORY = {
  // A long, conversational tour of the project. The user
  // attaches @README.md so the agent reads it first; the rest
  // of the conversation is a Q&A covering what the project is,
  // what it isn't, the workflow, security caveats, and where
  // it stops being a finished product. Drawn from the same
  // material as the README, but in plain prose with the agent
  // admitting uncertainty and being opinionated where the
  // README is vague.
  "What is Voir?": [
    { kind: "user", text: "What is Voir? I'm new here. @README.md" },
    {
      kind: "thought",
      text: "Let me read the README first so I'm not making this up from memory.",
    },
    {
      kind: "tool",
      toolCallId: "tc-readme-1",
      toolKind: "read",
      title: "Read README.md",
      status: "in_progress",
      content: [
        {
          type: "content",
          content: {
            type: "text",
            text:
              "# Voir\n\n" +
              "A chat interface for ACP-compatible coding agents. One screen, one " +
              "conversation per session, mobile-first.\n\n" +
              "Voir does one thing: it talks JSON-RPC 2.0 to ACP agents and renders the " +
              "chat. It does not spawn agents, it does not run agents, and it does not " +
              "kill agents. That's the launcher's job.\n\n" +
              "[...] full README continues: Run it, Pick an ACP agent and add a chat, " +
              "Multiple sessions in one worktree, Add more chats, Tear down, Sandbox " +
              "the agent, Security: this is your job, What it is and isn't, Commands, " +
              "License.",
          },
        },
      ],
    },
    {
      kind: "tool_update",
      toolCallId: "tc-readme-1",
      status: "completed",
    },
    {
      // Giant tool output — the load-path worst case (see
      // app/lib/wire-truncate.server.ts and the walkthrough's
      // load-path guard). ~200KB, tail marker past the 6KB wire cap.
      kind: "tool",
      toolCallId: "tc-envdump-1",
      toolKind: "bash",
      title: "env | sort",
      status: "in_progress",
      content: [
        {
          type: "content",
          content: {
            type: "text",
            text:
              "PATH=/usr/local/bin:/usr/bin:/bin\n" +
              Array.from(
                { length: 3000 },
                (_, i) =>
                  `SEED_VAR_${String(i).padStart(4, "0")}=padding-0123456789abcdef-${i}`,
              ).join("\n") +
              "\nSEED_TAIL_MARKER=wire-cap-e2e\n",
          },
        },
      ],
    },
    {
      kind: "tool_update",
      toolCallId: "tc-envdump-1",
      status: "completed",
    },
    {
      kind: "agent",
      text:
        "Short version: Voir is a chat interface for ACP-compatible coding agents " +
        "— the kind of agents that speak the [Agent Client Protocol](https://agentclientprotocol.com). " +
        "It's a mobile-friendly chat UI that talks JSON-RPC 2.0 to whatever agent you point it at. " +
        "It does not spawn the agent, run the agent, or kill the agent — that part lives in a separate " +
        "launcher (`acp-spawn`) running on the host. Voir's job is just the conversation: render the " +
        "chat, stream the replies, show the diff of what the agent changed in the worktree.",
    },
    {
      kind: "user",
      text: "OK so what does it actually do day-to-day? Like, what's the workflow?",
    },
    {
      kind: "thought",
      text: "Concrete example would help. Let me describe what the user sees when they open the app.",
    },
    {
      kind: "agent",
      text:
        "You open it in a browser (or on a phone, it's mobile-first), and the first thing you see is a " +
        "list of folders. Each folder is a worktree on your machine, with an ACP-compatible agent attached " +
        "to it. Pick a folder, pick one of the sessions, type into the composer, hit send. The reply " +
        "streams in chunk by chunk — the chat shows a live cursor while the agent is still thinking. " +
        "There are a few extras: type `/` to see slash commands the agent advertises (`/compact`, `/init`, " +
        "that kind of thing); type `@` to attach a file from the worktree to your next message; the chevron " +
        "above the composer opens a drawer to switch the model mid-conversation. After the agent edits " +
        "some files, the worktree's **Diff** tab shows you exactly what it changed.",
    },
    {
      kind: "user",
      text: "And what doesn't it do? That list is usually more interesting.",
    },
    {
      kind: "thought",
      text: "Honesty about scope is the whole point. The README has a section called 'What it is and isn't' — let me lean on that.",
    },
    {
      kind: "agent",
      text:
        "Right. It does not create worktrees. It does not run or supervise the agent process. It does " +
        "not sandbox the agent. It does not authenticate users. It does not have a database — sessions " +
        "live in the agent's own storage and the launcher just tells Voir which endpoints to talk to. " +
        "The mobile chat shell is meant to be the smallest unit that's actually usable on a phone; " +
        "anything more ambitious — multi-agent orchestration, complex tool-approval flows, a hosted " +
        "version with proper auth — is something you'd build on top. The repo puts it bluntly: *this is " +
        "the smallest unit that does mobile development. You write the tooling.*",
    },
    {
      kind: "user",
      text: "How do I actually add a real agent? Is it a config file or…",
    },
    {
      kind: "thought",
      text: "There's a CLI for it. Let me sketch the shape of the call.",
    },
    {
      kind: "agent",
      text:
        "It's a CLI, not a config file. You `cd` into the worktree you want to chat with, then run " +
        "`acp-spawn --agent <whatever> --name <label> --ui http://localhost:9000`. The `<whatever>` is " +
        "any ACP-compatible binary — `pi-acp`, `opencode acp`, `claude-agent-acp`, `codex-acp`, " +
        "`copilot-acp`, anything in the [ACP registry](https://agentclientprotocol.com/get-started/agents). " +
        "The launcher spawns the agent, picks a free port, bridges its stdio to an HTTP JSON-RPC endpoint, " +
        "and POSTs to `/api/folders` on Voir to register the folder. The folder appears in the sidebar " +
        "immediately. You can have as many sessions per worktree as you like, and you can have multiple " +
        "agents in the same worktree by running two launchers with different `--name`s — each becomes " +
        "its own folder, with its own session list.",
    },
    {
      kind: "user",
      text: "What about the security caveats in the README? That section looked… pointed.",
    },
    {
      kind: "thought",
      text: "Be honest. The README is direct about this and I should be too.",
    },
    {
      kind: "agent",
      text:
        "It is pointed, on purpose. Out of the box Voir has no auth, binds the dev server to `0.0.0.0` " +
        "(so `npm run dev` is reachable on your LAN — fine in a container, not fine on a laptop), and " +
        "will fetch any `agentUrl` it's told to via `POST /api/folders` — meaning an attacker who can " +
        "reach the server can make it talk to internal services. The intended setup is: you run Voir " +
        "on 127.0.0.1 or behind a reverse proxy (Caddy, nginx, Traefik, Cloudflare Tunnel) with " +
        "whatever auth fits. It's not that Voir can't be exposed; it's that the author didn't want " +
        "to ship a half-baked auth layer and call it done. Sandboxing the agent is also the launcher's " +
        "job — you can wrap the agent in `fence` or `bwrap` or `firejail` before `--agent` and the " +
        "launcher will run whatever command you give it.",
    },
    {
      kind: "user",
      text: "If I want to use this from my phone, what's actually involved?",
    },
    {
      kind: "thought",
      text: "The mobile-friendly chat shell is the headline feature. Let me walk through the pieces that have to line up.",
    },
    {
      kind: "agent",
      text:
        "A few things have to line up. First, the dev server has to be reachable from your phone — " +
        "the easiest paths are `tailscale` or a Cloudflare Tunnel in front of Voir, with HTTP basic " +
        "auth or OIDC at the tunnel. Second, you need an agent running somewhere the phone can talk to; " +
        "the chat streams via SSE and the bridge is plain HTTP, so any path that lets the phone reach " +
        "the bridge port works. Third, you need a way to start a new session from the phone — the " +
        "launcher is a CLI on the host, so usually that means SSH-ing in to run `acp-spawn …`, or " +
        "wiring it up so a session is already attached to whatever worktree you want to talk to. " +
        "After that, the chat itself is fine on a phone: full-width tap targets, the slash menu and " +
        "the file picker work in mobile Safari and Chrome, the composer has a 44px send button.",
    },
    {
      kind: "user",
      text: "Is this done, or is there more to build?",
    },
    {
      kind: "thought",
      text: "Real answer: the chat shell is the minimum. The repo is honest about that, I should be too.",
    },
    {
      kind: "agent",
      text:
        "It's the minimum. The mobile chat shell is the smallest unit that's actually usable on a " +
        "phone. Everything else — orchestrating multiple agents, parallel sessions, fancier tool " +
        "approval, persisted history across agent restarts — is upstream of this. The repo is more " +
        "an invitation to build the rest of the stack than a finished product. If you want to compare " +
        "two agents in the same worktree, or attach three sessions to three different worktrees, or " +
        "run it from your phone while your laptop is closed, that all works today. If you want a " +
        "hosted multi-tenant version with proper auth and a session log, you'll be writing that.",
    },
  ],
  "Refactor auth middleware": [
    { kind: "user", text: "Move the JWT verify call out of every route handler." },
    {
      kind: "thought",
      text: "I should grep for verifyJwt call sites and find the common shape before refactoring.",
    },
    {
      kind: "agent",
      text: "Found 14 places that call `verifyJwt` directly. I'll add a `requireAuth` middleware in `src/middleware/auth.ts` and have the routes import that instead.",
    },
    {
      kind: "tool",
      toolCallId: "tc-auth-1",
      toolKind: "read",
      title: "Read src/middleware/auth.ts",
      status: "in_progress",
      content: [],
    },
    {
      kind: "tool_update",
      toolCallId: "tc-auth-1",
      status: "completed",
    },
    {
      kind: "agent",
      text: "Middleware is in place. The diff swaps 14 inline calls for one `requireAuth(req, res, next)` per route — net −40 lines.",
    },
  ],
  "Fix flaky E2E tests": [
    { kind: "user", text: "Tests timing out on CI when the worker pool is full." },
    {
      kind: "thought",
      text: "Likely port allocation. Let me check the playwright config first.",
    },
    {
      kind: "agent",
      text: "Confirmed — the tests were binding to fixed ports (`3000`, `3001`, …). Switching to dynamic allocation via `port: 0` so the OS picks free ones.",
    },
    {
      kind: "tool",
      toolCallId: "tc-e2e-1",
      toolKind: "edit",
      title: "Edit playwright.config.ts",
      status: "in_progress",
      content: [
        {
          type: "diff",
          path: "playwright.config.ts",
          oldText: "  use: {\n    baseURL: 'http://localhost:3000',\n    port: 3000,\n  },",
          newText: "  use: {\n    baseURL: 'http://localhost:0',\n    port: 0,\n  },",
        },
      ],
    },
    {
      kind: "tool_update",
      toolCallId: "tc-e2e-1",
      status: "completed",
    },
    {
      kind: "agent",
      text: "Pushed. CI re-ran 3×, no timeouts. If it still flakes we can add `fullyParallel: false` as a follow-up.",
    },
  ],
  "Add a /health endpoint": [
    { kind: "user", text: "Need a /health route for k8s liveness and readiness." },
    {
      kind: "agent",
      text: "Adding `src/routes/health.ts` — returns `200 { status: 'ok' }` for both probes. No auth, no DB call.",
    },
    {
      kind: "tool",
      toolCallId: "tc-health-1",
      toolKind: "write",
      title: "Write src/routes/health.ts",
      status: "in_progress",
      content: [
        {
          type: "diff",
          path: "src/routes/health.ts",
          oldText: "",
          newText:
            "import { Router } from 'express';\n\nconst router = Router();\nrouter.get('/health', (_req, res) => {\n  res.json({ status: 'ok' });\n});\n\nexport default router;\n",
        },
      ],
    },
    {
      kind: "tool_update",
      toolCallId: "tc-health-1",
      status: "completed",
    },
    {
      kind: "agent",
      text: "Mounted at `/health`. The readiness probe is the same as liveness for now — when we add a DB pool I'll split them.",
    },
  ],

  // One of every renderable rich-content block (the RICH_DEMO
  // payload from a prompt-time "rich", replayed as seed history)
  // so every module — mermaid, chart, table, card, ha chip, d3,
  // html — is visible on open, no typing required. The redesign
  // walkthrough and the e2e suite lean on this session.
  "Rich content tour": [
    {
      kind: "user",
      text: "Show me one of everything you can render — every block type, in one reply.",
    },
    {
      kind: "thought",
      text: "The render registry covers mermaid, voir-chart, csv tables, voir-cards, inline ha chips, d3 and html sandboxes. One of each, smallest sensible example of each.",
    },
    {
      kind: "agent",
      text:
        "Every renderable module in one turn — flowchart, chart, table, card, entity chip, bespoke d3 and a sandboxed html app. Resize the window and the plots follow.\n\n" +
        RICH_DEMO,
    },
  ],

  // Variant-a extra (project-a — the little TS app): a card in a
  // natural context — the triage answer, not a demo.
  "Triage the task list": [
    {
      kind: "user",
      text: "Go through TASKS.md and tell me what's actually left before the demo. @TASKS.md",
    },
    {
      kind: "thought",
      text: "Read the task list first, then sort by blocks-the-demo vs nice-to-have.",
    },
    {
      kind: "tool",
      toolCallId: "tc-tasks-1",
      toolKind: "read",
      title: "Read TASKS.md",
      status: "in_progress",
      content: [
        {
          type: "content",
          content: {
            type: "text",
            text:
              "# TASKS\n\n" +
              "- [x] parser: quoted fields with newlines\n" +
              "- [x] auth: requireAuth middleware\n" +
              "- [ ] cli: --json output flag\n" +
              "- [ ] test: edge-case table for the parser\n" +
              "- [ ] docs: README quickstart refresh\n" +
              "- [x] health endpoint\n",
          },
        },
      ],
    },
    {
      kind: "tool_update",
      toolCallId: "tc-tasks-1",
      status: "completed",
    },
    {
      kind: "agent",
      text:
        '```voir-card\n' +
        JSON.stringify({
          title: "Task list before the demo",
          pill: { text: "4 left", tone: "warn" },
          rows: [
            { k: "done", v: "4", spark: [1, 2, 3, 4] },
            { k: "blocking the demo", v: "2", delta: "cli --json, edge-case table" },
            { k: "nice to have", v: "2" },
          ],
          actions: [
            { label: "Start with the CLI flag", kind: "send", value: "Implement the --json output flag in cli.ts." },
          ],
        }) +
        '\n```\n\n' +
        "Two of the four actually block the demo: the `--json` flag (the demo script calls it) and the parser edge-case table (CI is red without it). The README refresh can wait. Say the word and I'll start with the flag.",
    },
  ],

  // Variant-b extras (project-b — the experiments repo). A
  // parse bug with a table of failing cases and an edit diff;
  // a design discussion with a tool-read of the design doc; a
  // two-day-old data audit so the sidebar shows an old session.
  "Parse CSV edge cases": [
    {
      kind: "user",
      text: "Quoted fields with embedded newlines break the row splitter. @src/parse.ts",
    },
    {
      kind: "thought",
      text: "The splitter is a single regex pass — it can't know a newline is inside quotes. Needs a real state machine.",
    },
    {
      kind: "tool",
      toolCallId: "tc-parse-1",
      toolKind: "read",
      title: "Read src/parse.ts",
      status: "in_progress",
      content: [
        {
          type: "content",
          content: {
            type: "text",
            text:
              "export function splitRows(text: string): string[][] {\n" +
              "  return text\n" +
              "    .split(/\\r?\\n/)\n" +
              '    .filter((l) => l.trim() !== "")\n' +
              "    .map((l) => l.match(/…/g) ?? []);\n" +
              "}\n// …",
          },
        },
      ],
    },
    {
      kind: "tool_update",
      toolCallId: "tc-parse-1",
      status: "completed",
    },
    {
      kind: "agent",
      text:
        "Reproduced. `split(\`/\\r?\\n/\`)` cuts inside quoted fields, and the row matcher drops trailing empty columns. A small state machine handles both:\n\n" +
        "```csv\ncase,rows in,rows out,notes\n" +
        "plain,3,3,baseline\n" +
        "quoted newline,1,2,current splits mid-field\n" +
        "escaped quote,2,3,current phantom row\n" +
        "trailing separator,2,2,fixed by both\n" +
        "```\n\n" +
        "After the fix all four round-trip.",
    },
    {
      kind: "tool",
      toolCallId: "tc-parse-2",
      toolKind: "edit",
      title: "Edit src/parse.ts",
      status: "in_progress",
      content: [
        {
          type: "diff",
          path: "src/parse.ts",
          oldText:
            "export function splitRows(text: string): string[][] {\n" +
            "  return text.split(/\\r?\\n/).filter(/* … */);\n}",
          newText:
            "export function splitRows(text: string): string[][] {\n" +
            "  // state machine: track quote state char by char so\n" +
            "  // quoted newlines and escaped quotes stay inside\n" +
            "  // their field.\n" +
            '  const rows: string[][] = [];\n  /* … */\n}',
        },
      ],
    },
    {
      kind: "tool_update",
      toolCallId: "tc-parse-2",
      status: "completed",
    },
    {
      kind: "agent",
      text:
        "Switched `splitRows` to a quote-tracking state machine (24 lines). Quoted newlines, `\"\"` escapes and trailing separators now round-trip; the edge-case table above goes green. Want me to wire it into the CLI too, or leave that for the `--json` task?",
    },
  ],

  "Sandbox escape hatches": [
    {
      kind: "user",
      text: "If the sandbox blocks the network by default, what's the escape hatch for one command that needs it?",
    },
    {
      kind: "thought",
      text: "Design-doc territory — check docs/design.md for what we already decided before opining.",
    },
    {
      kind: "tool",
      toolCallId: "tc-design-1",
      toolKind: "read",
      title: "Read docs/design.md",
      status: "in_progress",
      content: [
        {
          type: "content",
          content: {
            type: "text",
            text:
              "# Design — sandbox\n\n" +
              "- default deny: no network, read-only FS except /tmp\n" +
              "- escape hatch: per-command allowlist in the launcher profile\n" +
              "- never: blanket allow; the hatch is explicit, per command, and logged\n",
          },
        },
      ],
    },
    {
      kind: "tool_update",
      toolCallId: "tc-design-1",
      status: "completed",
    },
    {
      kind: "agent",
      text:
        "Per the design doc: the launcher profile carries a per-command allowlist. The default stays deny — no network, read-only filesystem except `/tmp` — and a command that needs the network declares it explicitly: which command, which hosts. The hatch is logged every time it opens, so grepping the log answers “why did this build phone home”. Blanket allow exists on purpose only as a named profile you have to opt into, never as a flag someone can sprinkle.",
    },
  ],

  "Audit sample data": [
    {
      kind: "user",
      text: "Sanity-check data/sample.json against the schema before we demo it.",
    },
    {
      kind: "tool",
      toolCallId: "tc-audit-1",
      toolKind: "read",
      title: "Read data/sample.json",
      status: "in_progress",
      content: [
        {
          type: "content",
          content: {
            type: "text",
            text:
              '{\n  "rows": 418,\n  "fields": ["id", "ts", "value", "tag"],\n' +
              '  "badRows": [\n    { "line": 1024, "issue": "ts not ISO-8601" },\n    { "line": 2531, "issue": "value: null" }\n  ]\n}\n',
          },
        },
      ],
    },
    {
      kind: "tool_update",
      toolCallId: "tc-audit-1",
      status: "completed",
    },
    {
      kind: "agent",
      text:
        "418 rows, two bad ones. Field coverage:\n\n" +
        "```csv\nfield,filled,missing,invalid\n" +
        "id,418,0,0\n" +
        "ts,416,0,2\n" +
        "value,417,1,0\n" +
        "tag,418,0,0\n" +
        "```\n\n" +
        "Both bad rows are one-off authoring mistakes (line 1024 has a hand-typed timestamp, line 2531 a literal `null`), not a generator bug. I'd patch the two rows and call the sample clean for the demo.",
    },
  ],
  // ── the conductor folder (variant c) ──────────────────────────
  // A conductor chat reads as a briefing log: a human ask, the
  // fan-out to two worker worktrees, and the relayed results
  // arriving back with `voir:s:` session chips — the surface
  // /c exists for (docs/conductor.md).
  "Monday triage": [
    { kind: "user", text: "Morning. What's worth my attention today? I have maybe two hours." },
    {
      kind: "thought",
      text:
        "Two hours and three worktrees. Check the fleet before proposing anything — " +
        "an idle session with a question waiting beats starting something new.",
    },
    {
      kind: "agent",
      text:
        "Two things are actually on fire, and one is a question I'd rather not guess at.\n\n" +
        "Let me look at what the two worktrees are holding before I propose a schedule.",
    },
    {
      kind: "tool",
      toolCallId: "tc-fleet-1",
      toolKind: "think",
      title: "fleet_inventory",
      status: "completed",
      content: [
        {
          type: "content",
          content: {
            type: "text",
            text:
              "Folders:\n- ~/dev-data/worktrees/project-a · agent mock-a · ok\n" +
              "- ~/dev-data/worktrees/project-b · agent mock-b · ok\n\n" +
              "Sessions:\n- Fix flaky E2E tests · project-a · waiting · digest: pinning the fixture seed\n" +
              "- Parse CSV edge cases · project-b · waiting · digest: quote state machine",
          },
        },
      ],
    },
    {
      kind: "agent",
      text:
        "Here's the shape of it:\n\n" +
        "- **project-a** is mid-fix on a flaky suite and is waiting on you: it wants to pin the fixture seed. That's a yes/no, not an hour.\n" +
        "- **project-b** has a parse bug narrowed to one state machine; the fix is a few lines but nobody has asked for it yet.\n\n" +
        "So: answer the fixture question first (30 seconds), then I'll dispatch the parse fix to run while you're reading.\n\n" +
        "`voir:s:seed-a-fix-flaky-e2e-tests`\n" +
        "`voir:s:seed-b-parse-csv-edge-cases`",
    },
    { kind: "user", text: "Yes — pin the seed. And yes, dispatch the parse fix." },
    {
      kind: "tool",
      toolCallId: "tc-dispatch-1",
      toolKind: "think",
      title: "dispatch",
      status: "completed",
      content: [
        {
          type: "content",
          content: {
            type: "text",
            text:
              "Dispatched \"parse: quote state machine\" → ~/dev-data/worktrees/project-b\n" +
              "session: seed-b-parse-csv-edge-cases (existing)\n" +
              "the result will be relayed into this chat when the worker settles\n" +
              "budget left this turn: 2",
          },
        },
      ],
    },
    {
      kind: "agent",
      text:
        "Done — the parse fix is running in project-b and will report back here when it settles. " +
        "You're free to go read; nothing in this chat is waiting on it.",
    },
    { kind: "user", text: "[from: worker parse: quote state machine] state: waiting" },
    {
      kind: "agent",
      text:
        "The parse fix landed clean: the state machine now tracks escaped quotes, and the sample " +
        "CSV round-trips. Two follow-ups it didn't do, both cheap:\n\n" +
        "1. Add a regression test for the escaped-quote row.\n" +
        "2. The same bug shape exists in the TSV reader — worth the same fix.\n\n" +
        "Want both, or just the test?\n\n`voir:s:seed-b-parse-csv-edge-cases`",
    },
  ],
  "Ambient questions": [
    { kind: "user", text: "What's the weather in Manila right now? And while you're at it — is the kitchen warm?" },
    {
      kind: "agent",
      text:
        "Manila is 31°C and humid, thunderstorms later this afternoon.\n\n" +
        "The kitchen sensor reads `ha:sensor.kitchen_temperature` — warm enough that I'd leave " +
        "the heater off.\n\n" +
        "Nothing to dispatch for either — answering in place is cheaper than waking a session. " +
        "If you want the heater schedule changed, say so and I'll route it.",
    },
    { kind: "user", text: "No, that's all. Thanks." },
    {
      kind: "agent",
      text:
        "Then the fleet is quiet: project-a is still waiting on the fixture answer, " +
        "project-b has nothing pending. I'll stay out of the way.",
    },
  ],
};

const REPLIES = [
  "Got it — I'm a mock agent, so I can't actually do anything with the worktree, but the streaming and chat UI are real end-to-end. ✔",
  "Hello from mock-acp! This response is being streamed over SSE, just like a real ACP agent would. The chunked text appears incrementally in the chat.",
  "Things to try:\n  • type `@` to attach a file mention\n  • open the model drawer (chevron above the composer) and pick a different one\n  • start a second chat in the same folder with **+ New chat**",
  "If you stop the `acp-spawn` container, Voir's heartbeat will notice within ~10 seconds and drop this folder from the sidebar.",
];
let replyIndex = 0;
function nextReply() {
  const r = REPLIES[replyIndex % REPLIES.length];
  replyIndex++;
  return r;
}

const STREAM_DELAY_MS = Number(process.env.MOCK_STREAM_DELAY_MS ?? 120);
const sessions = new Map(); // sessionId → { cwd, createdAt, title? }

// Pre-populate the session map with the seeds. The id is
// derived from the title so it's stable across mock restarts
// within a single boot (good enough — the mock is short-
// lived).
function slug(s) {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}
{
  const cwd0 = process.cwd();
  const ageMs = (seed) =>
    (seed.daysAgo ? seed.daysAgo * 86_400_000 : 0) +
    (seed.hoursAgo ? seed.hoursAgo * 3_600_000 : 0) +
    (seed.minutesAgo ?? 0) * 60_000;
  for (let i = 0; i < SEED_SESSIONS.length; i++) {
    const seed = SEED_SESSIONS[i];
    sessions.set(seedId(seed.title), {
      cwd: cwd0,
      createdAt: Date.now() - ageMs(seed),
      title: seed.title,
    });
  }
}

// ── stdout framing ──────────────────────────────────────────────────
function write(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function respond(id, result) {
  write({ jsonrpc: "2.0", id, result });
}

function respondError(id, code, message) {
  write({ jsonrpc: "2.0", id, error: { code, message } });
}

function notify(method, params) {
  write({ jsonrpc: "2.0", method, params });
}

/**
 * The pi-acp idle signal: `session_info_update` carrying
 * `_meta.piAcp.running: false` (+ queue depth 0). Voir treats it
 * as the authoritative "agent loop is idle" event and releases
 * busy state that was only inferred from streamed text — without
 * it, a replayed transcript that ends mid-sentence leaves the
 * chat looking like a turn is still running (STOP/QUEUE buttons,
 * amber composer). Real pi-acp emits this at every turn end, so
 * the mock must too or the dev stack misrepresents the UI.
 */
function notifyIdle(sessionId) {
  notify("session/update", {
    sessionId,
    update: {
      sessionUpdate: "session_info_update",
      _meta: { piAcp: { running: false, queueDepth: 0 } },
    },
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// Replay a seeded session's history as a stream of
// session/update notifications. Each event arrives ~30ms
// after the previous one, so the chat shows the transcript
// assembling in real time rather than all at once. The
// end-of-replay signal (a non-chunk event, normally
// `available_commands_update`) is pushed by the caller
// afterwards so the chat's `loadSession` waiter can resolve.
async function replayHistory(sessionId, title) {
  const script = SEED_HISTORY[title];
  if (!script) return;
  for (const ev of script) {
    if (ev.kind === "user") {
      notify("session/update", {
        sessionId,
        update: {
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text: ev.text },
        },
      });
    } else if (ev.kind === "thought") {
      notify("session/update", {
        sessionId,
        update: {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: ev.text },
        },
      });
    } else if (ev.kind === "agent") {
      notify("session/update", {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: ev.text },
        },
      });
    } else if (ev.kind === "tool") {
      notify("session/update", {
        sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: ev.toolCallId,
          kind: ev.toolKind,
          title: ev.title,
          status: ev.status,
          content: ev.content,
        },
      });
    } else if (ev.kind === "tool_update") {
      notify("session/update", {
        sessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: ev.toolCallId,
          status: ev.status,
        },
      });
    }
    await sleep(30);
  }
}

// ── request handlers ────────────────────────────────────────────────
const handlers = {
  initialize({ protocolVersion }) {
    return {
      protocolVersion: protocolVersion ?? 1,
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: true, audio: false, embeddedContext: false },
        sessionCapabilities: { list: true, resume: true },
      },
      agentInfo: { name: "mock-acp", title: "Mock ACP", version: "0.1.0" },
      authMethods: [],
    };
  },

  "session/new"({ cwd }) {
    const id = randomUUID();
    sessions.set(id, { cwd, createdAt: Date.now(), history: [] });
    return {
      sessionId: id,
      models: { currentModelId: MODELS[0].modelId, availableModels: MODELS },
      modes: { currentModeId: MODES[0].id, availableModes: MODES },
    };
  },

  "session/load"({ sessionId, cwd }) {
    const id = sessionId ?? randomUUID();
    const existing = sessions.get(id);
    sessions.set(id, {
      cwd,
      createdAt: existing?.createdAt ?? Date.now(),
      title: existing?.title,
      // Live-turn history survives loads (replayed below),
      // mirroring pi-acp replaying its persisted session.
      history: existing?.history ?? [],
    });
    return {
      sessionId: id,
      models: { currentModelId: MODELS[0].modelId, availableModels: MODELS },
      modes: { currentModeId: MODES[0].id, availableModes: MODES },
    };
  },

  "session/resume"({ sessionId }) {
    return { sessionId };
  },

  "session/list"({ cwd }) {
    return {
      sessions: Array.from(sessions.entries())
        .filter(([, s]) => !cwd || s.cwd === cwd)
        .map(([sessionId, s]) => ({
          sessionId,
          // Seeded sessions carry their own title; live
          // sessions fall back to a stable placeholder so the
          // sidebar is never empty.
          title: s.title ?? `Mock session ${sessionId.slice(0, 8)}`,
          updatedAt: new Date(s.createdAt).toISOString(),
          cwd: s.cwd,
        })),
    };
  },

  "session/cancel"({ sessionId }) {
    // A cancelled turn still ends the loop: idle is idle.
    if (sessionId) notifyIdle(sessionId);
    return {};
  },

  "session/set_mode"({ sessionId, modeId }) {
    notify("session/update", {
      sessionId,
      update: { sessionUpdate: "current_mode_update", currentModeId: modeId },
    });
    return { modeId };
  },

  "session/set_model"({ sessionId, modelId }) {
    notify("session/update", {
      sessionId,
      update: { sessionUpdate: "current_model_update", currentModelId: modelId },
    });
    return { modelId };
  },

  async "session/prompt"({ sessionId, prompt }) {
    // Echo a short thought, then a streamed reply, then end the turn.
    // The delays make the chat UI's streaming cursor visible.
    //
    // Every emitted update is recorded on the session's history
    // so session/load can replay the transcript later, like
    // pi-acp replays its persisted sessions. The user turn is
    // recorded but NOT notified live: voir adds the user message
    // to the transcript client-side when sending, so emitting it
    // live would duplicate it. Replay includes it — that's how
    // the transcript stays whole across a reconnect+resync.
    const s = sessions.get(sessionId) ?? {};
    s.history ??= [];
    const emit = (update) => {
      s.history.push(update);
      notify("session/update", { sessionId, update });
    };

    const userText = (prompt ?? [])
      .map((c) => (c?.type === "text" ? c.text : ""))
      .filter(Boolean)
      .join(" ")
      .trim();
    // The voir id marker ([voir: <id>], docs/offline.md) rides the
    // prompt for idempotency — durable agent truth — but it is wire
    // plumbing, not human words: the echo quotes without it (the
    // marker still lands in the mock's transcript history).
    const speakText = userText.replace(/\[voir: [0-9A-Za-z_-]{8,64}\] ?/g, "").trim();
    // Image blocks (with their `[Image: <id>]` markers) exercise
    // the whole wire path — see docs/images-and-share.md.
    const imageCount = (prompt ?? []).filter(
      (c) => c?.type === "image" && typeof c?.data === "string",
    ).length;
    const imageNote = imageCount > 0 ? ` (+${imageCount} image${imageCount === 1 ? "" : "s"})` : "";

    if (userText) {
      s.history.push({
        sessionUpdate: "user_message_chunk",
        content: { type: "text", text: userText },
      });
      emit({
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: `You said: "${speakText.slice(0, 80)}"${imageNote}.\n` },
      });
      await sleep(STREAM_DELAY_MS);
    }

    const reply = nextReply();

    // Rich-content demo (docs/rich-content.md): messages containing
    // "rich" (or the /rich command) emit one of each renderable
    // block — mermaid, voir-chart, csv table, voir-card with
    // actions, an inline ha: chip, and html — so the module seam is
    // exercisable end to end against the mock agent.
    if (userText.toLowerCase().includes("rich")) {
      emit({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: RICH_DEMO },
      });
      await sleep(30);
      notifyIdle(sessionId);
      return { stopReason: "end_turn" };
    }

    const chunkSize = 30;
    for (let i = 0; i < reply.length; i += chunkSize) {
      emit({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: reply.slice(i, i + chunkSize) },
      });
      await sleep(STREAM_DELAY_MS);
    }

    if (!userText) {
      emit({
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: "(empty prompt — say something and I'll echo it.)",
        },
      });
    }

    // Turn end: the loop is idle again (see notifyIdle).
    notifyIdle(sessionId);
    return { stopReason: "end_turn" };
  },

  ping() {
    return { ok: true };
  },
};

async function dispatch(req) {
  const { id, method, params } = req;
  const fn = handlers[method];
  if (!fn) {
    respondError(id, -32601, `Method not found: ${method}`);
    return;
  }
  try {
    const result = await fn(params ?? {});
    respond(id, result);
    // After a successful new/load, push the slash-command
    // list and (for seeded sessions) the title as
    // session/update notifications. The chat reads slash
    // commands only from these notifications (not from the
    // response body), and the title for an opened session
    // is what the user sees in the chat header. Doing this
    // here keeps every session's command list consistent
    // without each handler having to remember.
    if (method === "session/new" || method === "session/load") {
      const sessionId = result?.sessionId;
      if (sessionId) {
        // The chat processes the HTTP response and adds the
        // session to its in-memory map in the same microtask
        // it resolves the fetch. The SSE notification races
        // that microtask: if the notification's handler runs
        // first, `findSession` returns undefined and the
        // notification is dropped. Defer the notifications
        // 50ms so the chat's HTTP response has time to settle.
        setTimeout(async () => {
          // For seeded sessions, replay the canned history
          // first. The chat's loadSession waits for the
          // first non-chunk event before returning, so the
          // available_commands_update at the end of the
          // script serves as the "replay complete" signal.
          const seed = sessions.get(sessionId);
          if (seed?.title && SEED_HISTORY[seed.title]) {
            await replayHistory(sessionId, seed.title);
          } else if (seed?.history?.length) {
            // Live session: replay the recorded transcript,
            // like pi-acp replays its persisted session file.
            // Same "replay complete" signal below.
            for (const update of seed.history) {
              notify("session/update", { sessionId, update });
            }
          }
          notify("session/update", {
            sessionId,
            update: { sessionUpdate: "available_commands_update", availableCommands: COMMANDS },
          });
          if (seed?.title) {
            notify("session/update", {
              sessionId,
              update: { sessionUpdate: "session_info_update", title: seed.title },
            });
          }
          // The replay is a completed past: the loop is idle. Sent
          // last so it also serves as a second "replay done"
          // boundary (voir closes replay on either of these).
          notifyIdle(sessionId);
        }, 50);
      }
    }
  } catch (err) {
    respondError(id, -32000, err?.message ?? String(err));
  }
}

// ── stdin framing ───────────────────────────────────────────────────
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf("\n")) !== -1) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      // Skip malformed lines. A real agent would log to stderr;
      // we do the same so acp-spawn's prefix shows up in the
      // launcher's stderr stream.
      process.stderr.write(`mock-acp: ignoring malformed JSON: ${line}\n`);
      continue;
    }
    void dispatch(msg);
  }
});

process.stdin.on("end", () => process.exit(0));
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => process.exit(0));
}
