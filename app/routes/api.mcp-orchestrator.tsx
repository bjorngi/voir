import type { Route } from "./+types/api.mcp-orchestrator";
import { orchMcpGet, orchMcpPost } from "~/lib/orchestrator-mcp.server";

/**
 * The orchestration MCP server over streamable HTTP
 * (docs/conductor.md — the orchestration toolset).
 *
 *   GET/DELETE /orchestrator/mcp  → 405 (stateless, no SSE leg)
 *   POST   /orchestrator/mcp?folder=<abs>&agent=<name>
 *          auth: X-Voir-Token: $VOIR_ORCHESTRATOR_TOKEN
 *
 * A deliberately thin wrapper (the dot-server build check: the
 * route file must not drag Node imports into the client bundle —
 * same shape as api.mcp.tsx for folder-info-mcp).
 */

export async function loader(_args: Route.LoaderArgs): Promise<Response> {
  return orchMcpGet();
}

export async function action({ request }: Route.ActionArgs): Promise<Response> {
  return orchMcpPost(request);
}
