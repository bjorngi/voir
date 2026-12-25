import type { Route } from "./+types/api.mcp";
import { mcpGet, mcpPost } from "~/lib/folder-info-mcp.server";

/**
 * voir as an MCP server (docs/folder-info.md) — the agent-facing
 * half of the folder-info surface. The attached agent connects
 * here (streamable HTTP, `pi.registerMcpServer` in the
 * extensions/voir-info extension, env-gated on VOIR=1) and pins
 * quick information — test env links, test state, notes — to the
 * worktree's Info board, where the user reads it on the Info tab.
 *
 *   POST /mcp?folder=<abs worktree>   (auth: X-Voir-Token: $VOIR_INFO_TOKEN)
 *     → MCP streamable HTTP, stateless: initialize / tools/list /
 *       tools/call. No Mcp-Session-Id is issued, no server state
 *       exists between requests; every call re-authenticates and
 *       re-binds the folder from the URL.
 *
 *   GET    /mcp → 405 (no server-initiated SSE stream)
 *   DELETE /mcp → 405 (no session to terminate)
 *
 * Folder binding by URL rather than a tool argument: the
 * extension embeds $ACP_FOLDER in the URL it registers, so the
 * model can't aim writes at another worktree, and the tools
 * stay argument-light. The master token (VOIR_INFO_TOKEN, same
 * class as VOIR_INBOX_TOKEN) is the auth; machines use the
 * plain HTTP twin (POST /api/folder-info) instead.
 *
 * The protocol core (JSON-RPC plumbing, the tool catalog, the
 * dispatch) lives in ~/lib/folder-info-mcp.server.ts — ALL of it
 * is server code. This route stays a thin wrapper on purpose:
 * react-router's build strips loader/action bodies from the
 * client bundle, but module-level helpers HERE would count as
 * "other route exports" dragging the store import (node:fs)
 * into the client, failing the dot-server build check. The same
 * constraint is why api.session-status.tsx references its store
 * inline.
 */

export async function loader() {
  return mcpGet();
}

export async function action({ request }: Route.ActionArgs) {
  return await mcpPost(request);
}
