import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { FolderInfoEntry } from "./chat-types";
import {
  folderInfoStore,
  parseInfoEntry,
} from "./folder-info.server";

/**
 * The MCP-over-streamable-HTTP core behind /mcp (docs/folder-info.md):
 * JSON-RPC plumbing, the three board tools, folder binding + auth.
 *
 * Lives in a `.server` module because ALL of it is server code —
 * and the route file (api.mcp.tsx) is a deliberately thin wrapper:
 * react-router's build strips `loader`/`action` bodies from the
 * client bundle, but module-level helpers in the ROUTE file would
 * count as "other route exports" dragging the store import
 * (node:fs) into the client — the dot-server build check fails on
 * exactly that shape. Here the route's loader/action call
 * mcpGet()/mcpPost() directly, the same inline-reference shape
 * api.session-status.tsx uses for its store.
 */

// ---------------------------------------------------------------------
// JSON-RPC plumbing
// ---------------------------------------------------------------------

interface RpcMessage {
  jsonrpc?: string;
  id?: unknown;
  method?: string;
  params?: unknown;
}

const ERR_PARSE = -32700;
const ERR_INVALID_REQUEST = -32600;
const ERR_METHOD_NOT_FOUND = -32601;
const ERR_INVALID_PARAMS = -32602;

function rpcResult(id: unknown, result: unknown) {
  return { jsonrpc: "2.0" as const, id, result };
}

function rpcError(id: unknown, code: number, message: string) {
  return { jsonrpc: "2.0" as const, id, error: { code, message } };
}

/** A request carries a string/number id; notifications don't. */
function isRequest(msg: RpcMessage): boolean {
  return (
    typeof msg.method === "string" &&
    (typeof msg.id === "string" || typeof msg.id === "number")
  );
}

/** Text content block — the only kind these tools return. */
function textResult(id: unknown, text: string) {
  return rpcResult(id, { content: [{ type: "text", text }] });
}

/** Tool-execution failure the model can read and recover from. */
function toolError(id: unknown, message: string) {
  return rpcResult(id, {
    content: [{ type: "text", text: message }],
    isError: true,
  });
}

// ---------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------

const SCHEMA_SET_INFO = {
  type: "object",
  required: ["key", "label", "value"],
  properties: {
    key: {
      type: "string",
      description:
        "Stable slug identity for the entry — upserting the same key replaces it " +
        "(e.g. 'test-env', 'deploy-state'). Prefer updating an existing key over pinning near-duplicates.",
    },
    kind: {
      type: "string",
      enum: ["link", "state", "note"],
      description:
        "link = a tappable URL (test env, dashboard, PR), state = a current status word " +
        "(test result, deploy state), note = anything else. Default note.",
    },
    label: {
      type: "string",
      description: "Row title, e.g. 'Test env' or 'Unit tests' (≤80 chars).",
    },
    value: {
      type: "string",
      description:
        "The content: the URL or short text for links, the state word(s), the note body (≤500 chars).",
    },
    url: {
      type: "string",
      description:
        "Absolute http(s) URL to make tappable when value itself isn't the href " +
        "(optional; for kind=link, value is linked when url is omitted).",
    },
    by: {
      type: "string",
      description:
        "Optional provenance shown under the row, e.g. 'pi · auth refactor' (≤120 chars).",
    },
  },
} as const;

const SCHEMA_CLEAR_INFO = {
  type: "object",
  properties: {
    key: {
      type: "string",
      description:
        "The entry key to remove. Omit to clear the whole board.",
    },
  },
} as const;

const TOOLS = [
  {
    name: "set_info",
    description:
      "Pin or update one entry on this worktree's Info board in voir (the chat host). " +
      "For durable quick facts the user should see at a glance — links to test or preview " +
      "environments, dashboards, PRs; current test/deploy state; working notes. " +
      "The board is per-worktree, shared by every session in it, and survives restarts; " +
      "the user reads it on the Info tab. Update it whenever the fact changes.",
    inputSchema: SCHEMA_SET_INFO,
  },
  {
    name: "clear_info",
    description:
      "Remove one entry from this worktree's Info board by key, or the whole board when key is omitted.",
    inputSchema: SCHEMA_CLEAR_INFO,
  },
  {
    name: "get_info",
    description:
      "List this worktree's current Info board (everything pinned via set_info) — " +
      "read it back before deciding what to update, e.g. when resuming work.",
    inputSchema: { type: "object", properties: {} } as const,
  },
] as const;

function renderBoard(entries: FolderInfoEntry[]): string {
  if (entries.length === 0) return "The Info board for this worktree is empty.";
  const lines = entries.map((e) => {
    const where = [e.by, new Date(e.at).toISOString().slice(0, 16)].filter(Boolean).join(" · ");
    return `- [${e.kind}] ${e.label}: ${e.value}${e.url && e.url !== e.value ? ` (${e.url})` : ""}${where ? ` — ${where}` : ""}`;
  });
  return `Info board (${entries.length}):\n${lines.join("\n")}`;
}

/**
 * Dispatch one tools/call. Returns a JSON-RPC reply object —
 * unknown tools are protocol errors, argument problems are
 * isError text results so the model can read and retry.
 */
function callTool(id: unknown, name: unknown, args: unknown, folder: string) {
  if (name !== "set_info" && name !== "clear_info" && name !== "get_info") {
    return rpcError(id, ERR_INVALID_PARAMS, `Unknown tool: ${String(name)}`);
  }
  const a = (args ?? {}) as Record<string, unknown>;
  if (name === "get_info") {
    return textResult(id, renderBoard(folderInfoStore.getInfo(folder)));
  }
  if (name === "clear_info") {
    if (a.key !== undefined && typeof a.key !== "string") {
      return toolError(id, "key must be a string (the entry key), or omitted to clear all.");
    }
    const removed = a.key === undefined
      ? folderInfoStore.clearEntry(folder)
      : folderInfoStore.clearEntry(folder, a.key as string);
    return textResult(
      id,
      removed === 0
        ? `Nothing to remove${a.key !== undefined ? ` (no entry "${a.key}")` : " — the board is already empty"}.`
        : `Cleared ${removed} ${removed === 1 ? "entry" : "entries"} from the Info board.`,
    );
  }
  // set_info
  const parsed = parseInfoEntry(a);
  if (!parsed.ok) return toolError(id, parsed.error);
  const entry = folderInfoStore.setEntry(folder, parsed.entry);
  const count = folderInfoStore.getInfo(folder).length;
  return textResult(
    id,
    `Pinned [${entry.kind}] "${entry.label}" to the Info board of ${folder} (${count} ${count === 1 ? "entry" : "entries"} now). The user sees it on the Info tab.`,
  );
}

// ---------------------------------------------------------------------
// Binding + protocol
// ---------------------------------------------------------------------

function bind(request: Request): { folder: string } | { error: Response } {
  const token = process.env.VOIR_INFO_TOKEN;
  if (!token) {
    return {
      error: Response.json(
        { error: "MCP server disabled: VOIR_INFO_TOKEN is not set" },
        { status: 503 },
      ),
    };
  }
  if (request.headers.get("x-voir-token") !== token) {
    return { error: Response.json({ error: "Invalid token" }, { status: 401 }) };
  }
  const folder = new URL(request.url).searchParams.get("folder");
  if (typeof folder !== "string" || !folder.trim() || !isAbsolute(folder)) {
    return {
      error: Response.json(
        { error: "Missing ?folder=<absolute worktree path> in the MCP URL" },
        { status: 400 },
      ),
    };
  }
  const path = folder.replace(/\/+$/, "");
  if (!existsSync(path)) {
    return {
      error: Response.json(
        { error: `folder does not exist on this host: ${path}` },
        { status: 400 },
      ),
    };
  }
  return { folder: path };
}

/** Handle one JSON-RPC request (has an id). Returns its reply object. */
function handleRpc(msg: RpcMessage, folder: string) {
  switch (msg.method) {
    case "initialize": {
      const params = (msg.params ?? {}) as { protocolVersion?: unknown };
      // Echo the client's version when given (we are compatible
      // for these basics across revisions); else the revision the
      // tools/list shape comes from.
      const protocolVersion =
        typeof params.protocolVersion === "string"
          ? params.protocolVersion
          : "2025-03-26";
      return rpcResult(msg.id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "voir", version: "1.0.0" },
      });
    }
    case "ping":
      return rpcResult(msg.id, {});
    case "tools/list":
      return rpcResult(msg.id, { tools: TOOLS });
    case "tools/call": {
      const params = (msg.params ?? {}) as {
        name?: unknown;
        arguments?: unknown;
      };
      return callTool(msg.id, params.name, params.arguments, folder);
    }
    default:
      return rpcError(
        msg.id,
        ERR_METHOD_NOT_FOUND,
        `Method not found: ${String(msg.method)}`,
      );
  }
}

/** GET /mcp → 405: no server-initiated stream (the spec's "this
 *  endpoint does not offer GET/SSE" answer, which clients tolerate). */
export function mcpGet(): Response {
  return new Response("Method not allowed", { status: 405 });
}

/** POST/DELETE /mcp — the whole streamable-HTTP protocol. */
export async function mcpPost(request: Request): Promise<Response> {
  if (request.method === "DELETE") {
    // Stateless server: no sessions exist to terminate.
    return new Response("Method not allowed", { status: 405 });
  }
  if (request.method !== "POST") {
    return Response.json({ error: "Method not allowed" }, { status: 405 });
  }
  const bound = bind(request);
  if ("error" in bound) return bound.error;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    // Malformed envelope: HTTP 400 + the JSON-RPC parse error in
    // the body (the streamable-HTTP shape clients expect).
    return Response.json(
      rpcError(null, ERR_PARSE, "Parse error: body is not JSON"),
      { status: 400 },
    );
  }

  // Batch support: an array of messages → an array of replies for
  // the requests it contains (notifications get none).
  if (Array.isArray(body)) {
    const replies = body
      .filter(
        (item): item is RpcMessage =>
          !!item && typeof item === "object" && isRequest(item as RpcMessage),
      )
      .map((msg) => handleRpc(msg, bound.folder));
    // All notifications → nothing to answer.
    if (replies.length === 0) return new Response(null, { status: 202 });
    return Response.json(replies);
  }

  if (!body || typeof body !== "object" || typeof (body as RpcMessage).method !== "string") {
    return Response.json(
      rpcError((body as RpcMessage)?.id ?? null, ERR_INVALID_REQUEST, "Invalid Request"),
      { status: 400 },
    );
  }
  const msg = body as RpcMessage;
  if (!isRequest(msg)) {
    // Notification (e.g. notifications/initialized): accepted.
    return new Response(null, { status: 202 });
  }
  return Response.json(handleRpc(msg, bound.folder));
}
