/**
 * voir-info — register voir's MCP servers in voir-launched agents.
 *
 * Two servers, two seams:
 *
 *  1. The folder-info server (docs/folder-info.md — the
 *     agent-facing half of the Info board) — every voir-launched
 *     agent gets this one, gated on VOIR=1 + VOIR_UI_URL +
 *     VOIR_INFO_TOKEN (acp-lib.mjs sets VOIR=1 next to ACP_FOLDER
 *     in every voir-launched agent's spawn env; terminal pi,
 *     print-mode scripts and other hosts stay silent).
 *
 *  2. The orchestration server (docs/conductor.md — the
 *     orchestration toolset) — only ROLE-FLAGGED agents:
 *     VOIR_ORCHESTRATOR=1 (the conductor agent: dispatch,
 *     send_to_session + the fleet read tools) or VOIR_DIGEST=1
 *     (the digest agent: set_digests + the read tools), plus
 *     VOIR_ORCHESTRATOR_TOKEN (loadRepoEnv whitelists it into
 *     the launchers' spawn env). The bind carries ?agent=
 *     VOIR_AGENT_NAME so multi-agent worktrees resolve.
 *
 * Missing env (older voir, tokens not configured, a foreign
 * host): the registration is inert — no server, no tools. Voir
 * likewise 503s the endpoints when the tokens are unset, so a
 * stale token fails closed, not open.
 */

interface McpServerConfig {
  /** Streamable HTTP endpoint. */
  url: string;
  headers?: Record<string, string>;
  /** Human description shown in the /mcp server list. */
  description?: string;
}

interface VoirInfoExtensionAPI {
  /**
   * Register an MCP server for the current session. Structural
   * type — the real contract is pi's `pi.registerMcpServer(name,
   * config)` (see pi docs: MCP Servers). Avoids importing the
   * host's ExtensionAPI type: tsc (voir's own typecheck) can't
   * resolve `@earendil-works/*` at compile time.
   */
  registerMcpServer(name: string, config: McpServerConfig): void;
}

export default function voirInfoExtension(pi: VoirInfoExtensionAPI) {
  if (process.env.VOIR !== "1") return;
  const ui = process.env.VOIR_UI_URL;
  const infoToken = process.env.VOIR_INFO_TOKEN;
  const folder = process.env.ACP_FOLDER;
  if (!ui || !infoToken || !folder) return;

  const url = new URL(`${ui.replace(/\/+$/, "")}/mcp`);
  url.searchParams.set("folder", folder);

  pi.registerMcpServer("voir", {
    url: url.href,
    headers: { "X-Voir-Token": infoToken },
    description:
      "voir host tools — the Info board for this worktree: pin " +
      "persistent quick info (links, state, notes) that survives " +
      "sessions, via set_info / clear_info / get_info.",
  });

  // The orchestration toolset: role-flagged agents only.
  const orchToken = process.env.VOIR_ORCHESTRATOR_TOKEN;
  const isConductor = process.env.VOIR_ORCHESTRATOR === "1";
  const isDigest = process.env.VOIR_DIGEST === "1";
  if (!orchToken || (!isConductor && !isDigest)) return;

  const orchUrl = new URL(`${ui.replace(/\/+$/, "")}/orchestrator/mcp`);
  orchUrl.searchParams.set("folder", folder);
  const agent = process.env.VOIR_AGENT_NAME;
  if (agent) orchUrl.searchParams.set("agent", agent);

  pi.registerMcpServer("voir-orchestrator", {
    url: orchUrl.href,
    headers: { "X-Voir-Token": orchToken },
    description: isConductor
      ? "voir orchestration — the conductor toolset. fleet_inventory " +
        "(the sessions you can route into, with digests), " +
        "session_digest, search_transcripts, and dispatch / " +
        "send_to_session (start or continue work in other " +
        "sessions; results are relayed back into this chat when " +
        "they settle, so you are never blocked waiting). Budgets " +
        "are enforced server-side; refusals return JSON."
      : "voir orchestration — the digest toolset. fleet_inventory / " +
        "session_digest / search_transcripts to read the fleet, " +
        "and set_digests to store the one-line session summaries " +
        "the batches ask for.",
  });
}
