/**
 * voir-info — register voir's MCP server in voir-launched agents
 * (docs/folder-info.md — the agent-facing half of the Info board).
 *
 * Voir ships as a pi package (this repo IS the package: the `pi`
 * manifest in package.json lists extensions/ + skills/), so this
 * extension loads in every pi session — but it only ACTS under
 * voir, the same gate extensions/voir-rich uses: acp-lib.mjs sets
 * `VOIR=1` next to `ACP_FOLDER` in every voir-launched agent's
 * spawn env, and terminal pi, print-mode scripts and other hosts
 * stay silent.
 *
 * What it registers: voir's MCP server (`<VOIR_UI_URL>/mcp`) with
 * the folder-info write token (`VOIR_INFO_TOKEN`, loaded from the
 * voir repo's .env by the launchers) and the worktree path bound
 * into the URL (`?folder=$ACP_FOLDER`). The tools it serves —
 * set_info / clear_info / get_info — maintain the worktree's
 * Info board: quick information (test env links, test state,
 * notes) the user reads on the Info tab, persistent across
 * sessions. Registered at load time, the servers connect when
 * the session starts (pi docs: MCP Servers).
 *
 * Missing env (older voir, token not configured, a foreign
 * host): the extension is inert — no server, no tools. Voir
 * likewise 503s the endpoint when VOIR_INFO_TOKEN is unset, so
 * a stale token fails closed, not open.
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
  const token = process.env.VOIR_INFO_TOKEN;
  const folder = process.env.ACP_FOLDER;
  if (!ui || !token || !folder) return;

  const url = new URL(`${ui.replace(/\/+$/, "")}/mcp`);
  url.searchParams.set("folder", folder);

  pi.registerMcpServer("voir", {
    url: url.href,
    headers: { "X-Voir-Token": token },
    description:
      "voir host tools — the Info board for this worktree: pin " +
      "persistent quick info (links, state, notes) that survives " +
      "sessions, via set_info / clear_info / get_info.",
  });
}
