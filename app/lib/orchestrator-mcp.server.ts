import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { FolderState, SessionState } from "./sessions.server";
import { sessionManager } from "./sessions.server";
import { searchAll, searchTerms } from "./search.server";
import { dispatchTo, sendToSession, entryFor } from "./orchestrator.server";
import {
  digestStore,
  digestFresh,
  buildDigestMaterial,
  renderDigestMaterial,
} from "./digests.server";
import { workerCloseOut } from "./orchestrator.server";

/**
 * The MCP-over-streamable-HTTP core behind /orchestrator/mcp
 * (docs/conductor.md — the orchestration toolset). Same JSON-RPC
 * plumbing as folder-info-mcp.server.ts; the differences:
 *
 *   - auth is VOIR_ORCHESTRATOR_TOKEN (fail closed: 503 when
 *     unset — the write surface dispatches real work)
 *   - binding is ?folder=<path>&agent=<name> and the caller's
 *     role (FolderState.role, set by the launcher) gates the
 *     write tools:
 *
 *       every agent      fleet_inventory, session_digest,
 *                        search_transcripts (read tools)
 *       conductor only   dispatch, send_to_session
 *       digest agent only set_digests
 *
 * Lives in a `.server` module; the route file is a thin wrapper
 * (see the dot-server build check note in folder-info-mcp).
 */

// ---------------------------------------------------------------------
// JSON-RPC plumbing (mirror of folder-info-mcp.server.ts)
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

function isRequest(msg: RpcMessage): boolean {
  return (
    typeof msg.method === "string" &&
    (typeof msg.id === "string" || typeof msg.id === "number")
  );
}

function textResult(id: unknown, text: string) {
  return rpcResult(id, { content: [{ type: "text", text }] });
}

function toolError(id: unknown, message: string) {
  return rpcResult(id, {
    content: [{ type: "text", text: message }],
    isError: true,
  });
}

// ---------------------------------------------------------------------
// Tool schemas
// ---------------------------------------------------------------------

const SCHEMA_FLEET_INVENTORY = {
  type: "object",
  properties: {},
} as const;

const SCHEMA_SESSION_DIGEST = {
  type: "object",
  required: ["folder", "sessionId"],
  properties: {
    folder: {
      type: "string",
      description: "Absolute worktree path the session lives in.",
    },
    sessionId: { type: "string", description: "The session id." },
  },
} as const;

const SCHEMA_SEARCH = {
  type: "object",
  required: ["query"],
  properties: {
    query: {
      type: "string",
      description:
        "Free text. All words must match a message (AND). Titles count.",
    },
  },
} as const;

const SCHEMA_DISPATCH = {
  type: "object",
  required: ["folder", "topic", "brief"],
  properties: {
    folder: {
      type: "string",
      description:
        "Absolute worktree path to dispatch into (a registered folder).",
    },
    topic: {
      type: "string",
      description:
        "Short handle for this dispatch (≤80 chars) — the relay seeds and the fleet board quote it. Stable across follow-ups when it names the subject.",
    },
    brief: {
      type: "string",
      description:
        "The full instruction for the worker session. Self-contained: the worker sees nothing of this conversation.",
    },
    title: {
      type: "string",
      description:
        "Session title when creating a new chat (omit when dispatching to an existing sessionId).",
    },
    sessionId: {
      type: "string",
      description:
        "EXISTING session to continue (reuse-first routing). Omit to create a new chat in the folder.",
    },
    report: {
      type: "boolean",
      description:
        "Relay the worker's result back into this chat when it settles (default true).",
    },
    confirm: {
      type: "boolean",
      description:
        "True on the re-call after the user approved a proposal (autopilot off).",
    },
  },
} as const;

const SCHEMA_SEND_TO_SESSION = {
  type: "object",
  required: ["sessionId", "brief"],
  properties: {
    sessionId: { type: "string", description: "The worker session id." },
    brief: {
      type: "string",
      description: "The follow-up instruction for that session.",
    },
    topic: {
      type: "string",
      description: "New topic handle when this starts a different subject.",
    },
    report: { type: "boolean", description: "Relay settles back (default: keep the session's current setting)." },
    confirm: { type: "boolean", description: "See dispatch.confirm." },
  },
} as const;

const SCHEMA_SET_DIGESTS = {
  type: "object",
  required: ["digests"],
  properties: {
    digests: {
      type: "array",
      description: "One entry per session in the batch.",
      items: {
        type: "object",
        required: ["folder", "sessionId"],
        properties: {
          folder: { type: "string", description: "Absolute worktree path." },
          sessionId: { type: "string" },
          text: {
            type: "string",
            description:
              "≤200 chars plain prose: what the session is about and where it stands.",
          },
          closeOut: {
            type: "object",
            description:
              "Self-close-out (docs/conductor.md — the worker list). A session " +
              "whose work is fully done replies with this instead of nothing: " +
              "the machine proposes (ready — awaiting your check), the owner " +
              "confirms (check → archived). Requires evidence; a session without " +
              "it is ready for nothing. Cited only for the session's OWN folder.",
            properties: {
              tests: {
                type: "string",
                description: "Last e2e/test/verify state, one line.",
              },
              verified: {
                type: "string",
                description: "What was actually verified (never “everything”).",
              },
              delivered: {
                type: "string",
                description: "What was delivered, in one line.",
              },
            },
            required: ["tests", "verified", "delivered"],
          },
        },
      },
    },
  },
} as const;

const TOOLS = [
  {
    name: "fleet_inventory",
    description:
      "Every registered folder (agent, role, fence, liveness) and every " +
      "session in the fleet with its live state, one-line digest when fresh, " +
      "and whether you own it. THE first call when routing a request: " +
      "prefer continuing an existing session over creating one.",
    inputSchema: SCHEMA_FLEET_INVENTORY,
  },
  {
    name: "session_digest",
    description:
      "Material for one session — title, size, first user turn, latest " +
      "exchange — plus its stored digest when fresh. Cheaper than replaying; " +
      "use it to decide whether a session matches a request.",
    inputSchema: SCHEMA_SESSION_DIGEST,
  },
  {
    name: "search_transcripts",
    description:
      "Cross-session content search (all folders). Returns matching " +
      "sessions with snippets — the way to find the session that knows " +
      "about a subject.",
    inputSchema: SCHEMA_SEARCH,
  },
  {
    name: "dispatch",
    description:
      "Start or continue work in another session: seeds the brief as a " +
      "turn in the target chat (new or existing) and registers it on the " +
      "fleet board. When report=true (default) its result is relayed back " +
      "here when it settles — you are never blocked waiting. Budgets are " +
      "enforced server-side; a refusal returns JSON you can read aloud.",
    inputSchema: SCHEMA_DISPATCH,
  },
  {
    name: "send_to_session",
    description:
      "Push a follow-up into a session you (or a previous turn) own — " +
      "same guards and budget accounting as dispatch.",
    inputSchema: SCHEMA_SEND_TO_SESSION,
  },
  {
    name: "set_digests",
    description:
      "Digest-agent write-back: store the one-line summaries produced from " +
      "a digest batch. Only the designated digest agent may call this.",
    inputSchema: SCHEMA_SET_DIGESTS,
  },
] as const;

// ---------------------------------------------------------------------
// Tool implementations
// ---------------------------------------------------------------------

function relativeAge(at: number): string {
  const s = Math.max(0, Math.round((Date.now() - at) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h`;
  return `${Math.round(h / 24)}d`;
}

function fleetInventoryText(): string {
  const states = sessionManager.listFolders();
  const lines: string[] = ["Folders:"];
  for (const s of states) {
    lines.push(
      `- ${s.path} · agent ${s.agentName ?? "default"}` +
        (s.role ? ` · role ${s.role}` : "") +
        (s.preset ? ` · fence ${s.preset}` : "") +
        ` · ${s.status}`,
    );
  }
  lines.push("", "Sessions:");
  let n = 0;
  for (const s of states) {
    // The digest agent's own batches are plumbing, not fleet.
    if (s.role === "digest") continue;
    for (const session of sessionManager.cachedSessionsFor(s.path)) {
      n++;
      const a = activityRow(s, session);
      const owned = entryFor(s.path, session.id);
      const digest = digestFresh(s.path, session.id);
      lines.push(
        `- ${session.title ?? "(untitled)"} · id ${session.id}` +
          ` · ${s.path}` +
          ` · ${a}` +
          (owned ? ` · owned by you (topic: ${owned.topic})` : "") +
          (digest ? ` · digest: ${digest.text}` : ""),
      );
    }
  }
  if (n === 0) lines.push("(none — the fleet is empty or agents are degraded)");
  return lines.join("\n");
}

function activityRow(state: FolderState, session: SessionState): string {
  if (state.status === "degraded") return "offline";
  if (session.stub) return "idle (not open)";
  if (session.busy) {
    return `working${session.queueDepth ? ` · queued ${session.queueDepth}` : ""}`;
  }
  const last =
    session.messages.length > 0
      ? session.messages[session.messages.length - 1]
      : null;
  const at = last ? last.at : session.createdAt;
  return `waiting · last activity ${relativeAge(at)} ago`;
}

function sessionDigestText(folder: string, sessionId: string): string {
  const found = sessionManager.lookupSession(folder, sessionId);
  if (!found) {
    const stale = digestStore.get(folder, sessionId);
    return stale
      ? `Session not currently held by voir. Last digest (${relativeAge(stale.at)} ago): ${stale.text}`
      : `Unknown session ${sessionId} in ${folder}.`;
  }
  const m = buildDigestMaterial(folder, found.session);
  const fresh = digestFresh(folder, sessionId);
  return [
    ...(fresh ? [`Stored digest: ${fresh.text}`] : []),
    renderDigestMaterial(m),
  ].join("\n");
}

async function searchText(query: string): Promise<string> {
  const terms = searchTerms(query);
  if (terms.length === 0) return "Empty query.";
  const results = await searchAll(query, sessionManager);
  if (results.length === 0) return `No sessions match "${query}".`;
  const lines = results.slice(0, 12).map((r) => {
    const snips = r.hits
      .slice(0, 2)
      .map((h) =>
        h.segments.map((s) => (s.hit ? `«${s.t}»` : s.t)).join(""),
      )
      .join(" / ");
    return (
      `- ${r.title ?? "(untitled)"} · id ${r.sessionId} · ${r.folder} · ` +
      `${relativeAge(r.at)} ago${snips ? `\n  ${snips}` : ""}`
    );
  });
  return `Search "${query}" — ${results.length} session(s):\n${lines.join("\n")}`;
}

function renderRefusal(r: Record<string, unknown>): string {
  return JSON.stringify(r);
}

/**
 * Which of this conductor's chats is running a turn right now —
 * the one whose dispatch budget a tool call spends. The bind's
 * `activeSessionId` is the usual answer (voir sets it on load /
 * create); fall back to scanning for a bound live input, so a
 * tool call after a voir restart still finds the turn it is in.
 */
function liveConductorSession(state: FolderState): string {
  if (state.activeSessionId) {
    const active = state.sessions.get(state.activeSessionId);
    if (active && (active.busy || active.liveInput)) return active.id;
  }
  for (const session of state.sessions.values()) {
    if (session.liveInput) return session.id;
  }
  return state.activeSessionId ?? "";
}

// ---------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------

function callDispatch(
  id: unknown,
  args: Record<string, unknown>,
  state: FolderState,
): ReturnType<typeof dispatchTo> {
  return dispatchTo({
    conductorFolder: state.path,
    conductorSessionId: liveConductorSession(state),
    folder: String(args.folder ?? ""),
    topic: String(args.topic ?? "").slice(0, 80),
    brief: String(args.brief ?? ""),
    title: typeof args.title === "string" ? args.title : undefined,
    sessionId: typeof args.sessionId === "string" ? args.sessionId : undefined,
    report: args.report === undefined ? undefined : args.report === true,
    confirm: args.confirm === true,
  });
}

/** The refusal every role-gated tool gives before registration lands:
 *  fail closed, but name the retry so the model can just try again. */
function notRegistered(id: unknown): ReturnType<typeof toolError> {
  return toolError(
    id,
    "This folder is registered with voir but its agent hasn't finished " +
      "registering yet (a second or two at boot). Retry this call shortly.",
  );
}

async function callTool(
  id: unknown,
  name: string,
  args: Record<string, unknown>,
  bound: { folder: string; state: FolderState | undefined },
) {
  const state = bound.state;
  switch (name) {
    case "fleet_inventory":
      return textResult(id, fleetInventoryText());
    case "session_digest": {
      const folder = String(args.folder ?? "");
      const sessionId = String(args.sessionId ?? "");
      if (!isAbsolute(folder) || !sessionId) {
        return toolError(id, "folder (absolute path) and sessionId are required.");
      }
      return textResult(id, sessionDigestText(folder, sessionId));
    }
    case "search_transcripts":
      return textResult(id, await searchText(String(args.query ?? "")));
    case "dispatch": {
      if (!state) return notRegistered(id);
      if (state.role !== "conductor") {
        return toolError(id, "dispatch is a conductor-only tool.");
      }
      for (const k of ["folder", "topic", "brief"] as const) {
        if (typeof args[k] !== "string" || !args[k]) {
          return toolError(id, `${k} is required.`);
        }
      }
      const res = await callDispatch(id, args, state);
      if ("ok" in res) {
        return textResult(
          id,
          [
            `Dispatched "${res.topic}" → ${res.folder}`,
            `session: ${res.sessionId} (${res.created ? "new" : "existing"})`,
            `reference it as voir:s:${res.sessionId} in prose`,
            res.relays
              ? "the result will be relayed into this chat when the worker settles"
              : "no relay armed — check the session yourself",
            res.budgetLeft > 0
              ? `budget left this turn: ${res.budgetLeft}`
              : "budget now exhausted for this turn",
          ].join("\n"),
        );
      }
      // Refusals are structured data the model can read and act
      // on (surface to the user, wait, propose) — not errors.
      return textResult(id, renderRefusal(res as unknown as Record<string, unknown>));
    }
    case "send_to_session": {
      if (!state) return notRegistered(id);
      if (state.role !== "conductor") {
        return toolError(id, "send_to_session is a conductor-only tool.");
      }
      const sessionId = String(args.sessionId ?? "");
      const brief = String(args.brief ?? "");
      if (!sessionId || !brief) {
        return toolError(id, "sessionId and brief are required.");
      }
      const res = await sendToSession({
        conductorFolder: state.path,
        conductorSessionId: liveConductorSession(state),
        sessionId,
        brief,
        topic: typeof args.topic === "string" ? args.topic : undefined,
        report: args.report === undefined ? undefined : args.report === true,
        confirm: args.confirm === true,
      });
      if ("ok" in res) {
        return textResult(
          id,
          `Sent to ${res.sessionId} (${res.topic}). voir:s:${res.sessionId}` +
            (res.relays ? " — settle will be relayed here." : ". No relay."),
        );
      }
      return textResult(id, renderRefusal(res as unknown as Record<string, unknown>));
    }
    case "set_digests": {
      if (!state) return notRegistered(id);
      const digests = args.digests;
      if (!Array.isArray(digests)) {
        return toolError(id, "set_digests must carry a digests array.");
      }
      const isDigestAgent = state.role === "digest";
      let n = 0;
      let closed = 0;
      for (const d of digests) {
        if (!d || typeof d !== "object") continue;
        const { folder, sessionId, text, closeOut } = d as {
          folder?: unknown;
          sessionId?: unknown;
          text?: unknown;
          closeOut?: unknown;
        };
        if (typeof folder !== "string" || typeof sessionId !== "string") {
          continue;
        }
        if (closeOut && typeof closeOut === "object") {
          // The self-close-out lane (docs/conductor.md — worker list):
          // ANY registered agent may close out its OWN session with
          // evidence — the machine proposals the owner then checks
          // off. The digest agent still may not close out other
          // sessions' work (its lane is summaries, not verdicts).
          if (folder !== state.path) {
            return toolError(
              id,
              "closeOut only applies to your own folder's sessions.",
            );
          }
          const ev = closeOut as Record<string, unknown>;
          if (
            typeof ev.tests !== "string" ||
            typeof ev.verified !== "string" ||
            typeof ev.delivered !== "string"
          ) {
            return toolError(
              id,
              "closeOut needs evidence: tests, verified, delivered - a close-out without evidence is an unfinished session.",
            );
          }
          const res = workerCloseOut(folder, sessionId, {
            tests: ev.tests.slice(0, 240),
            verified: ev.verified.slice(0, 240),
            delivered: ev.delivered.slice(0, 240),
          });
          closed += res.state === "ready" ? 1 : 0;
          n++;
          continue;
        }
        if (!isDigestAgent) {
          return toolError(
            id,
            "set_digests summaries are a digest-agent-only write; workers call it only with closeOut.",
          );
        }
        if (typeof text !== "string" || !text) continue;
        digestStore.set(folder, sessionId, {
          text: text.slice(0, 500),
          at: Date.now(),
          msgCount: 0,
          by: "digest",
        });
        n++;
      }
      const parts: string[] = [];
      if (n > closed)
        parts.push(
          "Stored " + (n - closed) + " digest" + (n - closed === 1 ? "" : "s") + ".",
        );
      if (closed > 0)
        parts.push(
          closed + " session" + (closed === 1 ? "" : "s") + " proposed ready (awaiting the owner's check).",
        );
      return textResult(id, parts.join(" ") || "Nothing stored.");
    }
    default:
      return rpcError(id, ERR_INVALID_PARAMS, `Unknown tool: ${name}`);
  }
}

// ---------------------------------------------------------------------
// Binding + protocol
// ---------------------------------------------------------------------

/**
 * Resolve the caller's agent, WITHOUT failing when it isn't registered
 * yet.
 *
 * This is the fix for a startup race that made the whole toolset
 * invisible: voir's extension registers the server at agent boot, the
 * MCP client probes it (initialize + tools/list) a second later, and
 * the launcher's own `POST /api/folders` lands a moment after that.
 * A 404 on the probe left the client in a failed/backoff state — the
 * conductor then reported "zero tools registered" for its whole life,
 * while the same server answered tools/list fine from curl.
 *
 * Discovery is therefore registration-independent: `initialize`,
 * `tools/list`, the read tools and every tool's argument validation
 * need only the folder path (already in the URL). The ROLE is what
 * needs the registration, and role is checked at CALL time — where a
 * not-yet-registered folder stays fail-closed, one retry away.
 */
function bind(
  request: Request,
): { folder: string; state: FolderState | undefined } | { error: Response } {
  const token = process.env.VOIR_ORCHESTRATOR_TOKEN;
  if (!token) {
    return {
      error: Response.json(
        { error: "Orchestration MCP disabled: VOIR_ORCHESTRATOR_TOKEN is not set" },
        { status: 503 },
      ),
    };
  }
  if (request.headers.get("x-voir-token") !== token) {
    return { error: Response.json({ error: "Invalid token" }, { status: 401 }) };
  }
  const url = new URL(request.url);
  const folder = url.searchParams.get("folder");
  const agent = url.searchParams.get("agent") ?? undefined;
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
  // Undefined while the launcher's registration is still in flight;
  // role-gated tools refuse at call time instead of hiding the server.
  return { folder: path, state: sessionManager.getFolder(path, agent) };
}

/** Handle one JSON-RPC request (has an id). Async: dispatch-class
 *  tools create/seed sessions before answering. */
async function handleRpc(
  msg: RpcMessage,
  bound: { folder: string; state: FolderState | undefined },
): Promise<ReturnType<typeof rpcResult> | ReturnType<typeof rpcError>> {
  switch (msg.method) {
    case "initialize": {
      const params = (msg.params ?? {}) as { protocolVersion?: unknown };
      const protocolVersion =
        typeof params.protocolVersion === "string"
          ? params.protocolVersion
          : "2025-03-26";
      return rpcResult(msg.id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "voir-orchestrator", version: "1.0.0" },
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
      const name = String(params.name ?? "");
      const args = (params.arguments ?? {}) as Record<string, unknown>;
      return callTool(msg.id, name, args, bound);
    }
    default:
      return rpcError(
        msg.id,
        ERR_METHOD_NOT_FOUND,
        `Method not found: ${String(msg.method)}`,
      );
  }
}

/** GET → 405 (no server-initiated stream). */
export function orchMcpGet(): Response {
  return new Response("Method not allowed", { status: 405 });
}

/** POST/DELETE /orchestrator/mcp — the whole streamable-HTTP protocol. */
export async function orchMcpPost(request: Request): Promise<Response> {
  if (request.method === "DELETE" || request.method === "GET") {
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
    return Response.json(
      rpcError(null, ERR_PARSE, "Parse error: body is not JSON"),
      { status: 400 },
    );
  }

  if (Array.isArray(body)) {
    const replies = body
      .filter(
        (item): item is RpcMessage =>
          !!item && typeof item === "object" && isRequest(item as RpcMessage),
      )
      .map((msg) => handleRpc(msg, bound));
    if (replies.length === 0) return new Response(null, { status: 202 });
    return Response.json(await Promise.all(replies));
  }

  if (!body || typeof body !== "object" || typeof (body as RpcMessage).method !== "string") {
    return Response.json(
      rpcError((body as RpcMessage)?.id ?? null, ERR_INVALID_REQUEST, "Invalid Request"),
      { status: 400 },
    );
  }
  const msg = body as RpcMessage;
  if (!isRequest(msg)) {
    return new Response(null, { status: 202 });
  }
  const reply = await handleRpc(msg, bound);
  return Response.json(reply);
}
