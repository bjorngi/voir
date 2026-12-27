import { type RouteConfig, index, route } from "@react-router/dev/routes";

export default [
  // The / index shows the list of folders.
  index("routes/index.tsx"),
  // /f/<path>  and  /f/<path>/s/<id>  — same component, different states.
  route("f/*", "routes/chat.tsx"),
  // /c — the conductor surface (docs/conductor.md): a skin over
  // the role-flagged folder (chat + fleet board), not a parallel
  // app. Unknown folder falls through to the root view inside.
  route("c", "routes/conductor.tsx"),
  // The orchestration MCP server (docs/conductor.md — the
  // orchestration toolset): fleet inventory, digests, search,
  // dispatch. Token-gated, role-gated.
  route("orchestrator/mcp", "routes/api.mcp-orchestrator.tsx"),
  // Static API routes
  route("api/sessions/:sessionId/stream", "routes/api.stream.tsx"),
  route("api/sessions/:sessionId/meta", "routes/api.session-meta.tsx"),
  route("api/sessions/:sessionId/action", "routes/api.session-action.tsx"),
  route("api/folder-files", "routes/api.folder-files.tsx"),
  route("api/folder-file", "routes/api.folder-file.tsx"),
  route("api/tts", "routes/api.tts.tsx"),
  route("api/folder-diff", "routes/api.folder-diff.tsx"),
  route("api/folders", "routes/api.folders.tsx"),
  // Voir-local session status overlay (docs/session-status.md):
  // the "Working on" snapshot (GET) and status transitions (POST).
  route("api/session-status", "routes/api.session-status.tsx"),
  // Folder Info boards (docs/folder-info.md): agent- and machine-
  // pinned quick info per worktree. Plain HTTP for machines +
  // the UI; /mcp is the agent's MCP server over the same store.
  route("api/folder-info", "routes/api.folder-info.tsx"),
  route("mcp", "routes/api.mcp.tsx"),
  // Cross-session search (docs/search.md) — the picker's search box.
  route("api/search", "routes/api.search.tsx"),
  // Navigation index for the phone menu (folders + sessions, fetched when
  // the sheet opens instead of on every chat page load).
  route("api/nav", "routes/api.nav.tsx"),
  route("api/timeline-restore", "routes/api.timeline-restore.tsx"),
  route("api/timeline-diff", "routes/api.timeline-diff.tsx"),
  route("api/commit", "routes/api.commit.tsx"),
  route("api/push", "routes/api.push.tsx"),
  route("api/commits", "routes/api.commits.tsx"),
  // Web Push (see docs/two-way.md). Named /api/notify because
  // /api/push is the git-push endpoint. One file, four paths —
  // distinct ids are required when a file backs several routes.
  route("api/notify/config", "routes/api.notify.tsx", {
    id: "api-notify-config",
  }),
  route("api/notify/subscribe", "routes/api.notify.tsx", {
    id: "api-notify-subscribe",
  }),
  route("api/notify/unsubscribe", "routes/api.notify.tsx", {
    id: "api-notify-unsubscribe",
  }),
  route("api/notify/test", "routes/api.notify.tsx", {
    id: "api-notify-test",
  }),
  // Machine-initiated conversations (docs/two-way.md Mode 1).
  route("api/inbox", "routes/api.inbox.tsx"),
  // Image uploads (composer attach, paste/drop — see
  // uploads.server.ts) and the share-target staging store
  // (PWA share target — see share.server.ts).
  route("api/uploads", "routes/api.uploads.tsx"),
  route("api/uploads/:id", "routes/api.uploads.tsx", {
    id: "api-uploads-id",
  }),
  route("api/share", "routes/api.share.tsx"),
  route("api/share/:id", "routes/api.share.tsx", {
    id: "api-share-id",
  }),
  // HA state proxy for inline `ha:` chips (docs/rich-content.md).
  route("api/ha/state/:entity", "routes/api.ha.state.tsx"),
  // Conductor mode (docs/conductor.md): the fleet board's poll
  // + freeze/autopilot toggles, and the `voir:s:<id>` chip
  // resolver.
  route("api/orchestration", "routes/api.orchestration.tsx"),
  route("api/session-chip/:id", "routes/api.session-chip.tsx"),
] satisfies RouteConfig;
