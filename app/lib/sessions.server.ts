import {
  AcpClient,
  HttpJsonRpcTransport,
  type SessionListEntry,
  type SessionUpdate,
} from "./acp-client.server";
import { capture as captureTimeline } from "./timeline.server";
import { withSpan } from "./otel.server";
import { sessionStatusStore } from "./session-status.server";
import { sessionUrl } from "./urls";
import {
  rewriteImageMarkers,
  stripMediumMarker,
} from "./composer-payload";
import { resolveUploads } from "./uploads.server";
import { scheduleSearchIndex } from "./search.server";
import { sendPush } from "./push.server";
import type {
  ActivityRow,
  ActivityState,
  AgentRole,
  AvailableModel,
  AvailableMode,
  ChatMessage,
  ContentBlock,
  ControlUpdate,
  FolderSummary,
  ImageRef,
  InputOrigin,
  SessionSummary,
  SlashCommand,
} from "./chat-types";

/**
 * Server-side session manager.
 *
 * Two-level model:
 *
 *   Folder  (== one running ACP agent, == one sandbox boundary)
 *     └─ Session  (== one conversation thread inside that folder)
 *
 * Voir does NOT spawn agents. An external launcher (see
 * `bin/acp-spawn`) starts the agent in a worktree, exposes it as an
 * HTTP JSON-RPC 2.0 endpoint, and registers it via
 *   POST /api/folders
 * Teardown is `DELETE /api/folders`; Voir also heartbeats the
 * endpoint every 10s.
 *
 * Everything agent → UI is fanned out as `ChatMessage`s over SSE.
 * Everything UI → agent goes through normal session/ methods.
 *
 * Registry model: agents are keyed by path + name (the launcher's
 * `--name`). Several agents can share one path — same worktree,
 * different engines or sandboxes — each with independent
 * sessions, clients, heartbeats and resyncs. Session ids are
 * UUIDs, so a (path, sessionId) pair resolves to its owning
 * agent even when the URL doesn't name it.
 */

const HEARTBEAT_TIMEOUT_MS = 60_000;
const HEARTBEAT_INTERVAL_MS = 10_000;

// Resync retry: a resync whose session/list fails (a still-
// flaky leg) must not leave the folder unreconciled until the
// next outage — retry a bounded number of times, spaced. The
// spacing is env-overridable so tests can shrink it.
const RESYNC_RETRY_ATTEMPTS = 3;
const RESYNC_RETRY_MS_DEFAULT = 30_000;
function resyncRetryMs(): number {
  const n = Number(process.env.VOIR_RESYNC_RETRY_MS);
  return Number.isFinite(n) && n > 0 ? n : RESYNC_RETRY_MS_DEFAULT;
}

/** How long a `session/list` response stays fresh (per agent).
 *
 * The agent-side list is a scan of its whole session store —
 * every session file, head + tail, JSON-parsed (measured:
 * seconds once the store grows to hundreds of sessions). Voir
 * asks every registered agent for its list on every
 * navigation, so the scan must not sit in that path: results
 * are cached per agent and served stale-while-revalidate (see
 * cachedList). The TTL is the background refresh cadence —
 * a terminal-created session appears within one window. 30s
 * default (was 10s): the agent-side list is a full scan of
 * every session file (seconds once the store grows), so a
 * longer cadence trades a little list freshness for much
 * less scan churn. VOIR_LIST_CACHE_TTL_MS still overrides.
 * Sessions voir itself creates are visible immediately via
 * the in-memory merge (listSessions), never hidden by a
 * cached list. Folder register/unregister drops the entry.
 *
 * Overridable (VOIR_LIST_CACHE_TTL_MS) for tests — the
 * default is far too long to wait out in a test. Underscores
 * are accepted for readability, e.g. "10_000". Read lazily
 * (like VOIR_DATA_DIR in session-status.server.ts) so a test
 * file can set it after the static import.
 */
function listCacheTtlMs(): number {
  return Number(
    (process.env.VOIR_LIST_CACHE_TTL_MS ?? "30_000").replace(/_/g, ""),
  );
}

/**
 * One queued input's turn bookkeeping (docs/conductor.md —
 * Turn attribution). Every sendMessage pushes one of these;
 * FIFO turn serialization (pi-acp's turnQueue) pairs each
 * agent turn to the next unconsumed input mechanically.
 *
 *   inputId  the user message's id (the `replyTo` anchor the
 *            UI scrolls to and the settle push quotes)
 *   origin   human / relay / seed — what granted this turn
 *            its dispatch budget, and whether its settle
 *            should push
 *   spent    dispatches charged against this input's budget
 */
export interface TurnInput {
  inputId: string;
  origin: InputOrigin;
  spent: number;
}

/**
 * Cross-module hooks owned by orchestrator.server.ts (the
 * composition root — it registers these at module load for
 * dispatch-registry pruning and the digest lane). sessions
 * dynamically imports orchestrator.server on the first
 * role registration / list prune, so classic voir runs pay
 * nothing until the machinery exists, and every runtime
 * (vite dev, serve, tests) gets the hooks without import
 * cycles (sessions.server never statically imports back).
 */
export interface ServerHooks {
  /** An agent-output update landed (live or replay) — the
   *  digest lane's dirty marker. Cheap: one call per chunk. */
  onAgentOutput?: (
    folder: string | undefined,
    sessionId: string,
    session: SessionState,
  ) => void;
  /** listSessions pruned the status store — prune the dispatch
   *  registry against the same known-id picture. */
  onPrune?: (folder: string, known: Set<string>) => void;
  /** A role-flagged agent registered (conductor / digest). */
  onRole?: (path: string, role: AgentRole) => void;
  /** A folder's agent fully unregistered. */
  onFolderRemoved?: (path: string) => void;
}

let serverHooks: ServerHooks | undefined;
let hooksLoad: Promise<unknown> | null = null;

/** Registered by orchestrator.server.ts at its module load. */
export function setServerHooks(hooks: ServerHooks): void {
  serverHooks = hooks;
}

/**
 * Load orchestrator.server (once per process) so its hooks
 * register. Idempotent, fire-and-forget, never throws: the
 * modules that depend on the hooks (dispatch registry, digest
 * lane) are inert until they land, and orchestrator.server's
 * own init scans existing folders so a registration that raced
 * the import still gets picked up.
 */
function ensureServerHooks(): void {
  if (!hooksLoad) {
    hooksLoad = import("./orchestrator.server").catch((err) => {
      console.error("[sessions] orchestrator load failed:", err);
    });
  }
}

class SessionManager {
  /** Keyed by agentKey(path, name) — one entry per agent. */
  private folders = new Map<string, FolderState>();
  private clients = new Map<string, AcpClient>();
  private listeners = new Map<string, Set<SessionListener>>();
  private turnWaiters = new Map<string, TurnWaiter>();
  private heartbeats = new Map<string, NodeJS.Timeout>();
  /** Folders with a resync currently in flight (guards overlap). */
  private resyncInFlight = new Set<string>();
  /** Cached session/list results, keyed by agentKey (see
   * cachedList / listCacheTtlMs). */
  private listCache = new Map<string, { at: number; list: SessionListEntry[] }>();
  /** In-flight session/list RPCs, keyed by agentKey: concurrent
   * callers (parallel navigations) share one round-trip. */
  private listInFlight = new Map<string, Promise<SessionListEntry[]>>();

  // -----------------------------------------------------------------------
  // Folder lifecycle
  // -----------------------------------------------------------------------

  async registerFolder(opts: {
    path: string;
    agentUrl: string;
    agentName?: string;
    preset?: string;
    presetOptions?: string[];
    supervisor?: { port: number; token?: string };
    role?: AgentRole;
  }): Promise<FolderState> {
    const path = normalizeFolder(opts.path);
    const key = agentKey(path, opts.agentName);
    const existing = this.folders.get(key);

    // Idempotent re-registration. The launcher (bin/acp-spawn)
    // re-registers periodically so a Voir restart self-heals;
    // same agent (path+name), same endpoint → nothing to rebuild,
    // just refresh the liveness bookkeeping and the heartbeat.
    if (existing && existing.agentUrl === opts.agentUrl) {
      if (opts.agentName !== undefined) existing.agentName = opts.agentName;
      // A preset differing from the held one means a fence switch
      // happened (drawer or set-CLI): clear what the old fence
      // cached and resync from the new agent.
      this.sweepPresetChange(existing, opts.preset);
      existing.presetOptions = opts.presetOptions;
      existing.supervisor = opts.supervisor;
      if (opts.role !== undefined) existing.role = opts.role;
      // A successful registration POST is itself proof of life.
      existing.lastSeenAt = Date.now();
      if (existing.status === "degraded") existing.status = "ok";
      this.startHeartbeat(key);
      this.maybeRoleHook(existing);
      return existing;
    }

    // New agent, or the same agent under a new agentUrl (the
    // launcher restarted and picked a new port): build a fresh
    // client. Sessions are kept — the agent persists them on
    // disk and the session ids survive launcher restarts.
    const client = new AcpClient({
      label: opts.agentName ?? path,
      transport: () => new HttpJsonRpcTransport(opts.agentUrl),
    });
    this.attachClientNotifications(key, client);
    const init = await client.start();
    this.invalidateListCache(key);

    if (existing) {
      const old = this.clients.get(key);
      if (old) {
        try {
          await old.stop();
        } catch {}
      }
      this.clients.set(key, client);
      existing.agentUrl = opts.agentUrl;
      // New bridge URL = the agent restarted. Invalidate the
      // live-view guarantee of every session stamped with an
      // older epoch (see SessionState.clientEpoch).
      existing.clientEpoch = (existing.clientEpoch ?? 0) + 1;
      if (opts.agentName !== undefined) existing.agentName = opts.agentName;
      existing.promptCapabilities = init.agentCapabilities?.promptCapabilities;
      this.sweepPresetChange(existing, opts.preset);
      existing.presetOptions = opts.presetOptions;
      existing.supervisor = opts.supervisor;
      if (opts.role !== undefined) existing.role = opts.role;
      // client.start() completed the initialize handshake: the
      // agent answered, so it is alive.
      existing.lastSeenAt = Date.now();
      existing.status = "ok";
      this.startHeartbeat(key);
      this.maybeRoleHook(existing);
      return existing;
    }

    const state: FolderState = {
      path,
      agentUrl: opts.agentUrl,
      agentName: opts.agentName,
      registeredAt: Date.now(),
      status: "ok",
      lastSeenAt: Date.now(),
      sessions: new Map(),
      activeSessionId: null,
      clientEpoch: 0,
      availableCommands: [],
      preset: opts.preset,
      presetOptions: opts.presetOptions,
      supervisor: opts.supervisor,
      availableModels: [],
      availableModes: [],
      currentModeId: null,
      currentModelId: null,
      promptCapabilities: init.agentCapabilities?.promptCapabilities,
      role: opts.role,
    };
    this.folders.set(key, state);
    this.clients.set(key, client);

    this.startHeartbeat(key);
    this.maybeRoleHook(state);
    return state;
  }

  /**
   * A role-flagged agent registered: make sure the
   * orchestrator module (dispatch registry, digest lane, relay
   * loop) is loaded, and tell it about the role. The first
   * registration can race the dynamic import — orchestrator's
   * own init scans listFolders() so it self-heals.
   */
  private maybeRoleHook(state: FolderState): void {
    if (!state.role) return;
    ensureServerHooks();
    serverHooks?.onRole?.(state.path, state.role);
  }

  /**
   * A re-registration arriving with a preset that differs from the
   * held one is a completed fence switch (drawer PATCH or the
   * set-CLI): the desired state was rewritten agent-side and a new
   * child is already running. Everything the old fence cached is
   * now a lie — the session/list TTL cache (the new command may
   * keep its store elsewhere), the model/mode/command
   * advertisements — so clear them and replay the held sessions
   * from agent truth; open tabs get a resync snapshot. Caller
   * updates presetOptions/supervisor afterwards; this owns the
   * preset field itself.
   */
  private sweepPresetChange(
    existing: FolderState,
    incoming: string | undefined,
  ): void {
    if (existing.preset === incoming) return;
    console.log(
      `[sessions] ${existing.path} (${identityOf(existing)}): fence switched` +
        ` ${JSON.stringify(existing.preset ?? null)} → ${JSON.stringify(incoming ?? null)},` +
        ` clearing caches`,
    );
    this.dropAgentCaches(existing);
    existing.preset = incoming;
  }

  /**
   * Drop every cached view of one agent — the session/list TTL
   * cache, the advertised models / modes / commands, and the
   * held transcripts (replayed from agent truth; open tabs get
   * a resync snapshot). This is the clearing body shared by the
   * fence-switch sweep and the manual "Clear cache" affordance
   * (model drawer + PATCH /api/folders): same sweep, no preset
   * change.
   */
  private dropAgentCaches(existing: FolderState): void {
    const key = agentKey(existing.path, existing.agentName);
    this.invalidateListCache(key);
    existing.availableModels = [];
    existing.availableModes = [];
    existing.availableCommands = [];
    existing.currentModelId = null;
    existing.currentModeId = null;
    // Replay held sessions against the (already-started) client:
    // sessions the agent doesn't report are skipped, the rest
    // are reloaded and live viewers resnapshotted. Overlapped
    // resyncs are guarded in resyncFolder.
    void this.resyncFolder(existing);
  }

  /**
   * Manual cache clear for one agent (the model drawer's
   * "Clear cache"). Resolves like the preset switch does: by
   * the chat's session id first, else by agent name, else the
   * path's unique agent. Returns the agent identity that was
   * cleared, or undefined when nothing resolved.
   */
  clearAgentCaches(
    folder: string,
    opts: { sessionId?: string; name?: string } = {},
  ): { agent: string } | undefined {
    const target = opts.sessionId
      ? this.lookupSession(folder, opts.sessionId)?.state
      : this.getFolder(folder, opts.name);
    if (!target) return undefined;
    this.dropAgentCaches(target);
    return { agent: identityOf(target) };
  }

  /**
   * Wire a client's JSON-RPC notifications into the session
   * manager's dispatch. Shared by the new-agent and
   * re-registration paths in registerFolder.
   */
  private attachClientNotifications(key: string, client: AcpClient) {
    client.onNotification((method, params) => {
      const p = params as { sessionId?: string; update?: SessionUpdate } | undefined;
      // All session-scoped notifications from pi-acp arrive
      // wrapped in a `session/update` JSON-RPC notification. The
      // actual update kind is in `params.update.sessionUpdate`.
      // We dispatch on that inner field rather than the outer
      // `method` so we cover `available_commands_update`,
      // `current_mode_update`, `current_model_update`, etc. in
      // the same code path as agent chunks and tool calls.
      if (method === "session/update" && p?.sessionId && p.update) {
        this.handleSessionUpdate(p.sessionId, p.update);
        return;
      }
      // Folder-scoped notifications (no sessionId) are rare in
      // practice; keep the explicit matchers as a defensive
      // fallback in case an agent publishes a top-level
      // notification that doesn't go through session/update.
      // They update THIS agent's state (the key identifies it),
      // not every agent under the path.
      const state = this.folders.get(key);
      if (!state) return;
      if (method === "current_mode_update") {
        const modeId = (params as { currentModeId: string }).currentModeId;
        if (typeof modeId === "string") this.handleModeUpdate(state, modeId);
      } else if (method === "current_model_update") {
        const modelId = (params as { currentModelId: string }).currentModelId;
        if (typeof modelId === "string") this.handleModelUpdate(state, modelId);
      } else if (method === "available_commands_update") {
        const cmds = (params as { availableCommands: SlashCommand[] }).availableCommands;
        if (Array.isArray(cmds)) this.handleCommandsUpdate(state, cmds);
      } else if (method === "session_info_update") {
        const si = params as { sessionId: string; title?: string };
        if (typeof si.sessionId === "string") {
          this.handleInfoUpdate(state, si.sessionId, si.title);
        }
      }
    });
    // Transport reconnects: the SSE leg died and came back, so
    // session/update notifications were missed while it was
    // down. Rebuild this agent's session state from agent truth.
    client.onReconnect(() => {
      const state = this.folders.get(key);
      if (!state) return;
      console.log(
        `[sessions] ${state.path} (${identityOf(state)}): agent stream reconnected, resyncing`,
      );
      void this.resyncFolder(state);
    });
  }

  async unregisterFolder(folder: string, name?: string): Promise<void> {
    const path = normalizeFolder(folder);
    const agents = this.agentsUnder(path);
    if (agents.length === 0) return; // idempotent DELETE

    // Pick the target: named → that agent; unnamed → the unique
    // agent, or the unnamed default; ambiguous paths must name
    // their agent explicitly rather than guess.
    let target: FolderState | undefined;
    if (name !== undefined) {
      target = agents.find((s) => identityOf(s) === name);
    } else if (agents.length === 1) {
      target = agents[0];
    } else {
      target = agents.find((s) => identityOf(s) === DEFAULT_AGENT);
    }
    if (!target) {
      throw new Error(
        `Path ${path} hosts several agents (${agents
          .map((s) => identityOf(s))
          .join(", ")}); DELETE with ?name=<agent> to pick one`,
      );
    }

    const key = agentKey(path, target.agentName);
    const client = this.clients.get(key);
    if (client) {
      await client.stop();
      this.clients.delete(key);
    }
    this.stopHeartbeat(key);
    this.invalidateListCache(key);

    const state = this.folders.get(key);
    if (state) {
      for (const sessionId of state.sessions.keys()) {
        const listeners = this.listeners.get(sessionId);
        if (listeners) {
          for (const l of listeners) {
            try {
              l({
                id: globalThis.crypto.randomUUID(),
                role: "system",
                kind: "error",
                text: "Folder unregistered",
                at: Date.now(),
              });
            } catch {}
          }
        }
        this.listeners.delete(sessionId);
      }
    }
    this.folders.delete(key);
    // The agent is gone entirely: dispatch-registry entries and
    // digest bookkeeping for this path can be dropped (the
    // orchestrator module may not be loaded in classic runs —
    // the hook is simply absent then).
    serverHooks?.onFolderRemoved?.(path);
  }

  listFolders(): FolderState[] {
    return Array.from(this.folders.values()).sort(
      (a, b) => b.registeredAt - a.registeredAt,
    );
  }

  /**
   * All agent states registered under a path, newest first. The
   * common case is exactly one; a worktree can host several.
   */
  private agentsUnder(folder: string): FolderState[] {
    const path = normalizeFolder(folder);
    return this.listFolders().filter((s) => s.path === path);
  }

  /**
   * The agent state that holds this session id, if any. Session
   * ids are UUIDs, so (path, sessionId) resolves to at most one
   * agent even when several share the path.
   */
  private sessionAgent(folder: string, sessionId: string): FolderState | undefined {
    return this.agentsUnder(folder).find((s) => s.sessions.has(sessionId));
  }

  /**
   * Resolve an agent for folder-scoped operations (create, load).
   * Exact name if given; else the unique agent under the path;
   * else the most recently registered — the documented pick for
   * "new chat" on a multi-agent path until the UI grows per-agent
   * buttons.
   */
  private resolveAgent(folder: string, name?: string): FolderState {
    const agents = this.agentsUnder(folder);
    if (agents.length === 0) {
      throw new Error(
        `Unknown folder ${folder}. Register it first (POST /api/folders).`,
      );
    }
    if (name !== undefined) {
      const s = agents.find((a) => identityOf(a) === name);
      if (!s) throw new Error(`Unknown agent ${name} on ${folder}`);
      return s;
    }
    return agents[0];
  }

  /**
   * Resolve a (path, sessionId) pair to its agent and session,
   * loading from the agent when voir doesn't hold it in memory
   * (Voir restart, bookmarked URL). Tries each agent under the
   * path in turn — an agent that doesn't know the session is
   * skipped, not an error. Returns undefined when no agent knows
   * the session.
   */
  async findOrLoadSession(
    folder: string,
    sessionId: string,
    name?: string,
  ): Promise<{ state: FolderState; session: SessionState } | undefined> {
    // 1. In memory: an agent under this path holds the session.
    const holder = this.sessionAgent(folder, sessionId);
    if (holder) {
      const existing = holder.sessions.get(sessionId)!;
      // A session voir created, loaded, or resumed in this
      // client generation is already the live view — updates
      // arrive over the notification stream, and an empty one
      // has nothing to replay. Skipping the load spares every
      // just-created chat the second agent boot that pi-acp
      // charges per session/load (a fresh child process).
      // The clientEpoch guard keeps the heal path intact: if
      // the agent restarted since (new bridge URL → bumped
      // epoch), a created-but-never-prompted session reloads
      // from disk truth exactly like a stub would.
      if (
        existing.messages.length > 0 ||
        existing.replaying ||
        (existing.stub !== true &&
          existing.clientEpoch === holder.clientEpoch)
      ) {
        return { state: holder, session: existing };
      }
      // An empty stub (hydrated from the agent's session/list),
      // or a pre-epoch session: replay the transcript from
      // agent truth.
      return {
        state: holder,
        session: await this.loadSession(holder.path, sessionId, identityOf(holder)),
      };
    }
    // 2. Unknown here. Ask each agent under the path in turn;
    //    `name` (when present) narrows the candidates first.
    const candidates =
      name !== undefined
        ? this.agentsUnder(folder).filter((s) => identityOf(s) === name)
        : this.agentsUnder(folder);
    for (const state of candidates) {
      try {
        const session = await this.loadSession(
          state.path,
          sessionId,
          identityOf(state),
        );
        return { state, session };
      } catch {
        // This agent doesn't know the session. loadSession left
        // an empty stub behind; drop it so the agent's session
        // list doesn't show ghosts, and try the next agent.
        state.sessions.delete(sessionId);
      }
    }
    return undefined;
  }

  /**
   * Look up an agent state. With a name: the exact agent.
   * Without: the unique agent under the path, or undefined when
   * the path is unknown or ambiguous (use listFolders/agentsUnder
   * to enumerate, or findOrLoadSession for session-scoped work).
   */
  getFolder(folder: string, name?: string): FolderState | undefined {
    const path = normalizeFolder(folder);
    if (name !== undefined) return this.folders.get(agentKey(path, name));
    const agents = this.agentsUnder(path);
    return agents.length === 1 ? agents[0] : undefined;
  }

  // -----------------------------------------------------------------------
  // Session lifecycle
  // -----------------------------------------------------------------------

  async createSession(
    folder: string,
    title?: string,
    name?: string,
  ): Promise<SessionState> {
    const state = this.resolveAgent(folder, name);
    const client = this.requireClient(state);
    // The agent returns the sessionId plus the initial
    // models/modes advertisements. The model/mode lists are
    // session-scoped in ACP, but pi-acp advertises the same
    // list per session (it's the global set the agent knows
    // about), and the active model/mode may differ. We mirror
    // everything into the folder state so the chat UI can
    // pre-populate the model/mode picker without a second
    // round-trip.
    const res = await client.newSession(state.path);
    this.applySessionCapabilities(state, res);

    const session: SessionState = {
      id: res.sessionId,
      title: title ?? defaultTitle(),
      createdAt: Date.now(),
      messages: [],
      busy: false,
    };
    // This client generation owns the live view (see
    // SessionState.clientEpoch) — findOrLoadSession will not
    // reload an empty created session.
    session.clientEpoch = state.clientEpoch;
    state.sessions.set(res.sessionId, session);
    state.activeSessionId = res.sessionId;
    // Every new chat is something you're working on
    // (docs/session-status.md): the shortlist maintains
    // itself. This also covers machine-seeded inbox
    // conversations (api.inbox creates then prompts).
    sessionStatusStore.setStatus(state.path, res.sessionId, "active");
    return session;
  }

  async loadSession(
    folder: string,
    sessionId: string,
    name?: string,
  ): Promise<SessionState> {
    const state = this.resolveAgent(folder, name);
    const client = this.requireClient(state);
    const existing = state.sessions.get(sessionId);
    const session: SessionState = existing ?? {
      id: sessionId,
      title: defaultTitle(),
      createdAt: Date.now(),
      messages: [],
      busy: false,
    };
    // Mark replay in progress and arm a resolver. The first non-chunk
    // session/update after the load resolves this so the caller can
    // snapshot the fully-replayed transcript.
    session.messages = [];
    session.replaying = true;
    // The idempotency set is transcript-derived (docs/offline.md);
    // the replayed user messages re-seed it via the replay bridge.
    session.seenClientIds = undefined;
    // The stub (if any) is about to be replaced by the replayed
    // transcript — from here on voir makes live claims again.
    session.stub = false;
    // The load established the live view under this client
    // generation (see SessionState.clientEpoch).
    session.clientEpoch = state.clientEpoch;
    const replayDone = new Promise<void>((resolve) => {
      session.replayDoneResolver = resolve;
    });
    // Insert the session into the folder's map BEFORE issuing the
    // RPC. The agent replays the transcript as session/update
    // notifications while we wait here, and the dispatcher drops
    // updates for session ids it can't find. On the page-load path
    // a listSessions stub is usually already in the map, so this
    // went unnoticed; the SSE stream's rehydration path (no prior
    // listSessions) needs the session registered up front.
    state.sessions.set(sessionId, session);
    state.activeSessionId = sessionId;
    // The replay replaces the transcript from agent truth: any
    // pairing bookkeeping against the old one is void.
    this.clearInputBookkeeping(session);
    const replayStarted = Date.now();
    try {
      const res = await client.loadSession(sessionId, state.path);
      this.applySessionCapabilities(state, res);
    } catch (err) {
      session.replaying = false;
      session.replayDoneResolver = undefined;
      throw err;
    }
    // Wait for the agent to finish replaying. The end-signal events
    // (see the boundary handler) resolve this once they arrive;
    // the grace sleep covers any post-transcript straggler chunks
    // the agent pushes after the response but before those events.
    await Promise.race([
      replayDone,
      sleep(400),
    ]);
    session.replaying = false;
    session.replayDoneResolver = undefined;
    // Belt for the race-timeout path (chunks straddling the flip);
    // the boundary close normally already ran.
    this.closeStreamingMessages(session);
    // The replay replaced the transcript from agent truth: busy
    // claimed by earlier inference is stale evidence — drop it on
    // the same principle resync applies. If the agent genuinely is
    // still mid-turn, live chunks arriving after the boundary
    // re-claim it.
    this.clearInferredBusy(session);
    // How expensive was opening this conversation? Replay size and wall
    // time are the two numbers behind "the chat takes a while to open".
    await withSpan(
      "voir.sessions.load",
      {
        "voir.messages": session.messages.length,
        "voir.ms": Date.now() - replayStarted,
      },
      () => {},
    );
    // The replay is the complete transcript — index it. The
    // standard debounce (not 0): the write reads session.messages
    // LIVE at write time, and the replay race above can return
    // early — 3s lets straddling chunks land in the index without
    // re-scheduling on a quiet session (replay chunks never
    // broadcast, so nothing would re-trigger the write).
    scheduleSearchIndex(state.path, state.agentName, session);
    return session;
  }

  async resumeSession(
    folder: string,
    sessionId: string,
    name?: string,
  ): Promise<SessionState> {
    const state = this.resolveAgent(folder, name);
    const client = this.requireClient(state);
    await client.resumeSession(sessionId, state.path);
    const existing = state.sessions.get(sessionId);
    const session: SessionState = existing ?? {
      id: sessionId,
      title: defaultTitle(),
      createdAt: Date.now(),
      messages: [],
      busy: false,
    };
    session.messages = [];
    // Mirror loadSession's stub handling: the session becomes
    // voir-authoritative from here (see loadSession).
    session.stub = false;
    session.clientEpoch = state.clientEpoch;
    state.sessions.set(sessionId, session);
    state.activeSessionId = sessionId;
    return session;
  }

  /**
   * Hydrate the session list for a path. With a name: that
   * agent's sessions. Without: the union across every agent
   * under the path (the folder view lists them all). The agent
   * filters by cwd on its side (pi-acp's session/list takes a
   * cwd param), but we also filter again here as a
   * belt-and-braces check for agents that ignore it — otherwise
   * a session from another worktree would leak into the list.
   */
  async listSessions(folder: string, name?: string): Promise<SessionState[]> {
    const agents =
      name !== undefined
        ? [this.resolveAgent(folder, name)]
        : this.agentsUnder(folder);
    if (agents.length === 0) {
      throw new Error(
        `Unknown folder ${folder}. Register it first (POST /api/folders).`,
      );
    }
    const listStarted = Date.now();
    const merged = new Map<string, SessionState>();
    // Ids known to exist agent-side, for pruning the status
    // store — the one removal the store trusts (docs/
    // session-status.md: never on DELETE). Sources: the (possibly
    // cached) list, plus every non-stub in-memory session —
    // those are agent truth by construction (created or loaded
    // through this agent), and a cached list can lag a fresh
    // createSession by one background refresh. Stubs never
    // join: a stub is only ever a list observation.
    const known = new Set<string>();
    let answered = 0;
    for (const state of agents) {
      let list: SessionListEntry[];
      try {
        list = await this.cachedList(state);
      } catch (err) {
        // One dead agent must not blank the whole path (the
        // supervisor-restart case: rebooting agents' bridges
        // refuse or 504 after their 30s RPC timeout). Degrade
        // the agent — its in-memory sessions still merge below
        // — and keep going with the rest.
        this.degradeAgent(
          state,
          (err as Error)?.message ?? String(err),
        );
        list = [];
      }
      answered++;
      for (const entry of list) {
        if (!entry.sessionId) continue;
        if (entry.cwd && entry.cwd !== state.path) continue;
        known.add(entry.sessionId);
        const existing = state.sessions.get(entry.sessionId);
        if (!existing) {
          state.sessions.set(entry.sessionId, {
            id: entry.sessionId,
            title: entry.title,
            createdAt: Date.parse(entry.updatedAt ?? "") || Date.now(),
            messages: [],
            busy: false,
            // A stub: known only from the agent's session/list
            // (title, updatedAt). activityOf makes no live
            // claim for stubs until a load clears the flag.
            stub: true,
          });
        }
      }
      for (const session of state.sessions.values()) {
        if (!session.stub) known.add(session.id);
        merged.set(session.id, session);
      }
    }
    // Prune the status store only against a complete picture:
    // every agent under the path answered the list call (an
    // unnamed call iterates exactly agentsUnder(folder), so
    // the equality check also rejects a named call on a
    // multi-agent path, where `known` would be partial).
    if (
      answered === agents.length &&
      agents.length === this.agentsUnder(folder).length
    ) {
      sessionStatusStore.prune(folder, known);
      // Same complete picture for the dispatch registry (docs/
      // conductor.md): entries whose session the agent no
      // longer knows are dropped + their relay watchers
      // unsubscribed. Also the lazy-load trigger for the
      // orchestrator hooks in classic-voir runs (no role folder
      // ever registers there).
      ensureServerHooks();
      serverHooks?.onPrune?.(folder, known);
    }
    const answer = Array.from(merged.values()).sort(
      (a, b) => b.createdAt - a.createdAt,
    );
    // The list is the hot path people feel ("slow with lots of
    // sessions"): record the answer's size next to how long it took, so
    // the Grafana side can tell a big fleet from a stalled agent.
    await withSpan(
      "voir.sessions.list",
      {
        "voir.folders": agents.length,
        "voir.sessions": answer.length,
        "voir.stubs": answer.filter((x) => x.stub).length,
        "voir.ms": Date.now() - listStarted,
        "voir.cache.ttl_ms": listCacheTtlMs(),
      },
      () => {},
    );
    return answer;
  }

  /**
   * Session lists for a path built ONLY from the per-agent TTL cache — no
   * agent RPC, no waiting.
   *
   * The phone menu needs an answer in milliseconds even when an agent is
   * restarting or its session store is slow to scan (measured: a cold
   * `session/list` across ten folders took 64 seconds). A missing cache
   * entry simply yields fewer rows; the refresh is kicked in the background
   * so the next open has them. Anything that must be *right* (the chat
   * itself) keeps using listSessions, which does wait.
   */
  cachedSessionsFor(folder: string): SessionState[] {
    const path = normalizeFolder(folder);
    const out: SessionState[] = [];
    for (const state of this.agentsUnder(path)) {
      const key = agentKey(state.path, state.agentName);
      const hit = this.listCache.get(key);
      if (!hit) {
        this.refreshList(state, key).catch(() => {});
        continue;
      }
      for (const entry of hit.list) {
        if (!entry.sessionId) continue;
        if (entry.cwd && entry.cwd !== state.path) continue;
        out.push(
          state.sessions.get(entry.sessionId) ?? {
            id: entry.sessionId,
            title: entry.title,
            createdAt: Date.parse(entry.updatedAt ?? "") || Date.now(),
            messages: [],
            busy: false,
            stub: true,
          },
        );
      }
    }
    return out;
  }

  getSession(folder: string, sessionId: string): SessionState | undefined {
    return this.sessionAgent(folder, sessionId)?.sessions.get(sessionId);
  }

  /** The agent state that owns a session id (stubs included —
   *  listSessions hydrates stubs into their owning map). Used by
   *  the search index (readSearchIndex keys files by agent) and
   *  the broadcast-side write scheduler. */
  agentOfSession(sessionId: string): FolderState | undefined {
    for (const state of this.folders.values()) {
      if (state.sessions.has(sessionId)) return state;
    }
    return undefined;
  }

  /**
   * Flip every agent under `path` to `degraded`. Called from the
   * navigation path (routes/chat.tsx loader) when an agent RPC
   * fails — the supervisor-restart case: bridges of rebooting
   * agents 504 or refuse connections, and a failing agent must
   * degrade its folder (offline pill, in-memory sessions kept)
   * instead of 500ing the whole page. The heartbeat flips the
   * status back on its next successful ping and resyncs from agent
   * truth (see startHeartbeat), so this is self-healing.
   */
  markDegraded(folder: string, reason: string): void {
    for (const state of this.agentsUnder(folder)) {
      this.degradeAgent(state, reason);
    }
  }

  /** The per-agent flip shared by markDegraded and listSessions. */
  private degradeAgent(state: FolderState, reason: string): void {
    if (state.status !== "degraded") {
      state.status = "degraded";
      console.warn(
        `[sessions] ${state.path} (${identityOf(state)}) degraded: ${reason}`,
      );
    }
  }

  /**
   * `session/list` through the TTL cache (see listCacheTtlMs),
   * stale-while-revalidate:
   *
   *   - cold (no entry)      → await the RPC and cache it
   *   - fresh (inside TTL)   → return the cached entry
   *   - stale (past TTL)     → return the cached entry *and*
   *                            kick a background refresh
   *
   * Callers therefore block only on the very first list after
   * a Voir restart — the agent-side scan (hundreds of ms to
   * seconds, growing with the session store) never sits in a
   * navigation path again. Concurrent callers share one
   * in-flight RPC; failures are never cached (the next caller
   * retries).
   */
  private cachedList(state: FolderState): Promise<SessionListEntry[]> {
    const key = agentKey(state.path, state.agentName);
    const hit = this.listCache.get(key);
    if (hit) {
      if (Date.now() - hit.at < listCacheTtlMs()) {
        return withSpan(
          "voir.sessions.list.cache",
          { "voir.cache": "fresh", "voir.cache.age_ms": Date.now() - hit.at },
          () => hit.list,
        );
      }
      this.refreshList(state, key).catch(() => {});
      return withSpan(
        "voir.sessions.list.cache",
        { "voir.cache": "stale", "voir.cache.age_ms": Date.now() - hit.at },
        () => hit.list,
      );
    }
    return this.refreshList(state, key);
  }

  /** Issue (or join) the in-flight session/list RPC for `key`,
   * caching the result on success. */
  private refreshList(
    state: FolderState,
    key: string,
  ): Promise<SessionListEntry[]> {
    const inflight = this.listInFlight.get(key);
    if (inflight) {
      // Shared round-trip: count it, so a slow list that many requests
      // waited on is visible as such rather than as N slow requests.
      return withSpan(
        "voir.sessions.list.cache",
        { "voir.cache": "shared" },
        () => inflight,
      );
    }
    const started = Date.now();
    const p = this.requireClient(state)
      .listSessions(state.path)
      .then((list) => {
        this.listInFlight.delete(key);
        this.listCache.set(key, { at: Date.now(), list });
        return withSpan(
          "voir.sessions.list.rpc",
          {
            "voir.cache": "cold",
            "voir.rpc": "session/list",
            "voir.sessions": list.length,
            "voir.ms": Date.now() - started,
          },
          () => list,
        );
      })
      .catch((err: unknown) => {
        this.listInFlight.delete(key);
        throw err;
      });
    this.listInFlight.set(key, p);
    return p;
  }

  /** Drop the cached session list for an agent. Called when the
   * agent's registration changes (new client, unregister) — the
   * next listSessions refills it with a fresh RPC. Not called
   * for createSession: the new session joins the in-memory
   * merge immediately and the status-store prune treats
   * non-stub in-memory sessions as known (see listSessions). */
  private invalidateListCache(key: string) {
    this.listCache.delete(key);
  }

  /**
   * Resolve a (path, sessionId) pair to its agent and session
   * in memory — no agent round-trip, no loading. The status
   * snapshot and API use this: store entries that can't be
   * resolved here are skipped (nothing honest to say about a
   * session voir doesn't hold), and POST /api/session-status
   * 404s on them.
   */
  lookupSession(
    folder: string,
    sessionId: string,
  ): { state: FolderState; session: SessionState } | undefined {
    const state = this.sessionAgent(folder, sessionId);
    const session = state?.sessions.get(sessionId);
    return state && session ? { state, session } : undefined;
  }

  subscribe(sessionId: string, listener: SessionListener) {
    let set = this.listeners.get(sessionId);
    if (!set) {
      set = new Set();
      this.listeners.set(sessionId, set);
    }
    set.add(listener);
    return () => set!.delete(listener);
  }

  /**
   * How many listeners (SSE viewers + internal watchers) are
   * attached to this session right now. The inbox push watcher
   * uses this to suppress notifications when a viewer is
   * already watching the turn live: if the count is >1 besides
   * itself, someone has the conversation open.
   */
  listenerCount(sessionId: string): number {
    return this.listeners.get(sessionId)?.size ?? 0;
  }

  // -- Live-viewer tracking (docs/conductor.md — push policy) -------

  /** SSE viewers per session id (api.stream marks on connect,
   *  unmarks on abort). Distinct from listenerCount: internal
   *  watchers (relay subscribers, settle watchers) subscribe but
   *  are not viewers — pushes must fire while only they listen. */
  private viewers = new Map<string, number>();

  markViewer(sessionId: string): () => void {
    this.viewers.set(sessionId, (this.viewers.get(sessionId) ?? 0) + 1);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const n = (this.viewers.get(sessionId) ?? 1) - 1;
      if (n <= 0) this.viewers.delete(sessionId);
      else this.viewers.set(sessionId, n);
    };
  }

  viewerCount(sessionId: string): number {
    return this.viewers.get(sessionId) ?? 0;
  }

  /**
   * Resolve a session id across every registered folder (the
   * `voir:s:<id>` chip and the MCP `send_to_session` tool don't
   * know which worktree a session lives in). In-memory only:
   * stubs hydrated from a cached list count, unknown ids don't.
   */
  lookupAnywhere(sessionId: string): {
    state: FolderState;
    session: SessionState;
  } | undefined {
    for (const state of this.folders.values()) {
      const session = state.sessions.get(sessionId);
      if (session) return { state, session };
    }
    return undefined;
  }

  /**
   * Machine-seeded conversation (docs/two-way.md Mode 1, and
   * conductor mode's dispatch/relay/digest lanes). The ONE
   * create-or-target + seed path: the inbox POST, the
   * conductor's `dispatch`/`send_to_session` tools, the relay
   * loop and the digest batcher all go through here, so
   * provenance markers, turn origins and push policy are
   * consistent everywhere.
   *
   * `prompt` is the final text (callers add their own `[from: …]`
   * provenance marker when they want one); `origin` rides the
   * input queue (dispatch budgets, relay grants, settle-push
   * muting). With `sessionId` the turn continues an existing
   * conversation (loaded if voir doesn't hold it); without it a
   * fresh session is created.
   */
  async seedConversation(opts: {
    folder: string;
    prompt: string;
    title?: string;
    agent?: string;
    sessionId?: string;
    origin: InputOrigin;
  }): Promise<SessionState> {
    const state = this.getFolder(opts.folder, opts.agent);
    if (!state) {
      throw new Error(
        `Unknown folder ${opts.folder}. Register it first (POST /api/folders).`,
      );
    }
    let session: SessionState | undefined;
    if (opts.sessionId) {
      const found = await this.findOrLoadSession(
        opts.folder,
        opts.sessionId,
        opts.agent,
      );
      session = found?.session;
    }
    if (!session) {
      session = await this.createSession(opts.folder, opts.title, opts.agent);
    }
    this.sendMessage(
      opts.folder,
      session.id,
      [{ type: "text", text: opts.prompt }],
      { origin: opts.origin },
    );
    return session;
  }

  async sendMessage(
    folder: string,
    sessionId: string,
    content: ContentBlock[],
    opts?: { origin?: InputOrigin; clientId?: string },
  ): Promise<{ id: string; duplicate: boolean }> {
    const state = this.sessionAgent(folder, sessionId);
    const session = state?.sessions.get(sessionId);
    if (!state || !session) throw new Error("Unknown folder/session");

    // Idempotency (docs/offline.md): a retried send dedupes by its
    // client message id — from the live transcript OR (after a voir
    // restart) from the replayed one, where the replay bridge
    // restores the id from the `[voir: <id>]` marker the first
    // accept persisted into pi's transcript. One mechanism, both
    // worlds — online double-submits included.
    if (opts?.clientId) {
      const seen = this.seenClientIdsOf(session);
      if (seen.has(opts.clientId)) {
        return { id: opts.clientId, duplicate: true };
      }
      seen.add(opts.clientId);
    }
    const clientId = opts?.clientId;
    // The marker rides the prompt so the idempotency id survives
    // any replay pi-acp performs (it persists the turn text
    // as-is; the projection below strips it from the display).
    const sendBlocks: ContentBlock[] = clientId
      ? [{ type: "text", text: voirMarker(clientId) }, ...content]
      : content;

    // Prompting is working on it (docs/session-status.md): the
    // shortlist maintains itself. Prompting an archived session
    // is a deliberate dig-out — this re-activates it.
    sessionStatusStore.setStatus(state.path, session.id, "active");

    // For the visible user message in the transcript, collapse the
    // content blocks into a single string. resource_links show up as
    // "@<name>"; `[Image: <id>]` marker lines (see
    // composer-payload.ts) resolve to thumbnails on the message —
    // resolved marker lines drop out of the display text, unknown
    // ids keep their raw line. The same projection runs on replay,
    // so live and replayed messages are identical.
    const rawText = content
      .map((c) => (c.type === "text" ? c.text ?? "" : c.name ? "@" + c.name : ""))
      .filter(Boolean)
      .join("\n");
    const { text: displayText, images } = projectImageTurn(rawText);
    const userMsg: ChatMessage = {
      id: clientId ?? cryptoRandom(),
      role: "user",
      kind: "text",
      text: displayText,
      images: images.length > 0 ? images : undefined,
      at: Date.now(),
    };
    session.messages.push(userMsg);
    this.broadcast(session, userMsg);

    // Turn attribution (docs/conductor.md): record the input so
    // the turn it starts can be paired back to this message.
    // Human sends carry a full dispatch budget; relay seeds carry
    // their grant; other seeds carry none.
    const origin = opts?.origin ?? { kind: "human" as const };
    const input: TurnInput = { inputId: userMsg.id, origin, spent: 0 };    (session.pendingInputs ??= []).push(input);
    // Pre-bind when the session is idle: the next chunks this
    // agent produces belong to this input. (The busy path binds
    // at chunk time / turn advance — see bindInput.)
    if (!session.busy && !session.turnStampOpen) {
      this.bindInput(session, session.pendingInputs.shift()!);
    }

    // If a turn is already in flight, pi-acp's session.prompt()
    // will queue this new message for delivery between turns
    // and return when the queued turn eventually completes.
    // Awaiting that future turn would block the chat UI's send
    // handler, so we run the prompt in the background and let
    // the busy/turn-end events drive the session state. The
    // user can keep sending more messages; they accumulate in
    // pi-acp's turnQueue and the chat UI's "Queued (n)" badge
    // tracks the depth. We bump an in-flight counter so the
    // session stays "busy" until every queued prompt has run
    // to completion.
    session.inFlightPrompts = (session.inFlightPrompts ?? 0) + 1;
    // Stamp the claim with the session's claim epoch. If a resync
    // abandons it while the RPC is in flight (see
    // abandonStaleClaims), the epoch bumps and this runPrompt's
    // settle paths know to stay silent: the claim is already
    // zeroed, and a late-arriving response must not decrement a
    // newer turn's counters or clobber the busy state that may
    // now belong to someone else.
    const claimEpoch = session.claimEpoch ?? 0;
    if (!session.busy) {
      session.busy = true;
      this.broadcast(session, {
        id: cryptoRandom(),
        role: "system",
        kind: "busy",
        busy: true,
        at: Date.now(),
      });
    }
    void this.runPrompt(state, session, sendBlocks, claimEpoch);
    return { id: userMsg.id, duplicate: false };
  }

  /**
   * Run a `session/prompt` RPC against the agent and update the
   * session state when it settles. For queued messages (a turn
   * was already in flight when the user pressed send), the
   * pi-acp adapter will hold the request until the queued
   * turn completes, so this can run for an arbitrary amount of
   * time. Callers should `void` it; the busy/not-busy broadcasts
   * drive the UI.
   */
  private async runPrompt(
    state: FolderState,
    session: SessionState,
    content: ContentBlock[],
    claimEpoch: number,
  ): Promise<void> {
    const client = this.requireClient(state);
    const turnDone = this.waitForTurnEnd(session.id);
    try {
      // If the agent has forgotten this sessionId (e.g. the bridge
      // restarted since we last used it), session/load it back in
      // and retry once. If that still fails, give up with a clear
      // error in the chat.
      const promptStarted = Date.now();
      let res: { stopReason: string };
      try {
        res = await client.prompt(session.id, content);
      } catch (err) {
        const msg = (err as Error).message;
        if (/unknown session|invalid params|not found/i.test(msg)) {
          try {
            await client.loadSession(session.id, state.path);
            res = await client.prompt(session.id, content);
          } catch (err2) {
            throw err2;
          }
        } else {
          throw err;
        }
      }
      await withSpan(
        "voir.sessions.prompt",
        {
          "voir.blocks": content.length,
          "voir.queue_depth": session.inFlightPrompts ?? 0,
          "voir.ms": Date.now() - promptStarted,
          "voir.stop_reason": res.stopReason,
        },
        () => {},
      );
      const turnEndsHere = claimEpoch === (session.claimEpoch ?? 0);
      if (turnEndsHere) {
        const sysMsg: ChatMessage = {
          id: cryptoRandom(),
          role: "system",
          kind: "info",
          text: `Turn ended: ${res.stopReason}`,
          replyTo: this.stampOf(session),
          at: Date.now(),
        };
        this.closeStreamingMessages(session);
        session.messages.push(sysMsg);
        this.broadcast(session, sysMsg);
        // Attributed settle push + advance the pairing to the
        // next queued input, before the finally — synchronous
        // with the RPC settle so it beats the next queued
        // turn's first chunks (pi-acp dispatches those after
        // this response).
        this.settleTurnStamp(state, session);
      }
    } catch (err) {
      this.closeStreamingMessages(session);
      // An abandoned claim's error is about a turn whose
      // bookkeeping no longer exists — often hours stale by the
      // time a wedged socket finally gives up. Don't scar the
      // (already replayed) transcript with it; the finally below
      // stays quiet for the same reason.
      if (claimEpoch !== (session.claimEpoch ?? 0)) return;
      const errMsg: ChatMessage = {
        id: cryptoRandom(),
        role: "system",
        kind: "error",
        text: `Error: ${(err as Error).message}`,
        replyTo: this.stampOf(session),
        at: Date.now(),
      };
      session.messages.push(errMsg);
      this.broadcast(session, errMsg);
      // The input was consumed by the attempt: settle its push
      // (error variant) and advance the pairing like a normal
      // turn end.
      this.settleTurnStamp(state, session, (err as Error).message);
    } finally {
      await Promise.race([turnDone, sleep(1500)]);
      // The claim was abandoned by a resync while this RPC was
      // in flight (abandonStaleClaims): the agent leg was
      // provably unreachable across an outage, so this
      // response is undeliverable — or if one arrives anyway
      // (the abandon was a false positive), the replay has
      // already rebuilt the transcript and live chunks have
      // re-claimed busy for whatever is genuinely running.
      // Stay silent in both cases: decrementing would eat a
      // newer turn's claim, and a busy:false broadcast would
      // clobber a busy state that may belong to someone else.
      if (claimEpoch !== (session.claimEpoch ?? 0)) {
        this.closeStreamingMessages(session);
        return;
      }
      // Decrement the in-flight counter. If there are still
      // other queued prompts running, the session stays busy.
      // Only the last `runPrompt` to finish clears the busy
      // state and broadcasts `busy:false` to the chat.
      session.inFlightPrompts = Math.max(0, (session.inFlightPrompts ?? 1) - 1);
      if (session.inFlightPrompts === 0) {
        session.busy = false;
        session.inferredBusy = false;
        session.queueDepth = 0;
        this.broadcast(session, {
          id: cryptoRandom(),
          role: "system",
          kind: "busy",
          busy: false,
          at: Date.now(),
        });
        this.broadcast(session, this.controlMessage({ type: "queueDepth", depth: 0 }));
        // Capture the worktree state at the end of this turn.
        // The snapshot is independent of the user's git history
        // and gives the timeline a recoverable checkpoint.
        const folder = this.folderForSession(session);
        if (folder) {
          void captureTimeline(folder.path, {
            reason: "turn-end",
            sessionId: session.id,
            prompt: promptText(content),
            plan: latestPlan(session),
          });
        }
      }
    }
  }

  cancel(folder: string, sessionId: string) {
    const state = this.sessionAgent(folder, sessionId);
    const client = state ? this.requireClient(state) : undefined;
    if (client) client.cancel(sessionId);
  }

  /**
   * Switch the active mode on the given session. The agent
   * confirms the change and broadcasts `current_mode_update`;
   * we track the resolved value so the UI doesn't have to guess.
   */
  async setMode(
    folder: string,
    sessionId: string,
    modeId: string,
  ): Promise<unknown> {
    const state = this.sessionAgent(folder, sessionId);
    if (!state) throw new Error(`Unknown session ${sessionId}`);
    const client = this.requireClient(state);
    const res = await client.setMode(sessionId, modeId);
    // Optimistic: if the agent doesn't push a follow-up
    // current_mode_update, mirror the value locally so the UI
    // updates immediately.
    state.currentModeId = modeId;
    return res;
  }

  /**
   * Switch the active model on the given session. ACP does not
   * have a stable RPC for this yet; pi-acp exposes
   * `unstable_set_session_model` and broadcasts
   * `current_model_update` on success. We treat the response
   * as confirmation and update the cached value so the UI
   * doesn't have to wait for the notification.
   */
  async setModel(
    folder: string,
    sessionId: string,
    modelId: string,
  ): Promise<unknown> {
    const state = this.sessionAgent(folder, sessionId);
    if (!state) throw new Error(`Unknown session ${sessionId}`);
    const client = this.requireClient(state);
    const res = await client.unstableSetSessionModel(sessionId, modelId);
    // Optimistic: see setMode.
    state.currentModelId = modelId;
    return res;
  }

  // -----------------------------------------------------------------------
  // Internals
  // -----------------------------------------------------------------------

  /**
   * Merge the models/modes advertised by the agent in the
   * `session/new` or `session/load` response into the folder
   * state. Called from both createSession and loadSession so the
   * chat UI has the data it needs to render the model/mode
   * picker on the first frame, even before any
   * `current_model_update` notification has had a chance to
   * arrive.
   *
   * The fields on the response are all optional; the agent may
   * legitimately omit `models`/`modes` if, for example, the
   * user is not yet authenticated. We treat `undefined` and
   * `null` as "no change" so we don't blow away an existing
   * cache when reloading a session.
   */
  private applySessionCapabilities(
    state: FolderState,
    res: {
      models?: { currentModelId?: string; availableModels?: AvailableModel[] } | null;
      modes?: { currentModeId?: string; availableModes?: AvailableMode[] } | null;
    },
  ) {
    if (res.models !== undefined && res.models !== null) {
      if (Array.isArray(res.models.availableModels)) {
        state.availableModels = res.models.availableModels;
      }
      if (typeof res.models.currentModelId === "string") {
        state.currentModelId = res.models.currentModelId;
      }
    }
    if (res.modes !== undefined && res.modes !== null) {
      if (Array.isArray(res.modes.availableModes)) {
        state.availableModes = res.modes.availableModes;
      }
      if (typeof res.modes.currentModeId === "string") {
        state.currentModeId = res.modes.currentModeId;
      }
    }
  }

  private requireClient(state: FolderState): AcpClient {
    const client = this.clients.get(agentKey(state.path, state.agentName));
    if (!client) throw new Error(`No ACP client for ${state.path} (${identityOf(state)}).`);
    return client;
  }

  private broadcast(session: SessionState, msg: ChatMessage) {
    // During a session/load replay the transcript is rebuilt
    // wholesale; live tabs must not receive the replayed
    // messages one by one — they'd double-append onto what they
    // already show. They get the authoritative snapshot on their
    // next stream connect instead: api.stream serves
    // session.messages after the replay completes, and a resync
    // control message asks live tabs to reconnect.
    if (session.replaying) return;
    // Search index: any live message landing schedules a
    // debounced persist (search.server.ts) — restarts keep
    // their transcripts findable. Cheap: a map scan (folders,
    // not sessions) + timer reset per message.
    const owner = this.agentOfSession(session.id);
    if (owner) scheduleSearchIndex(owner.path, owner.agentName, session);
    const set = this.listeners.get(session.id);
    if (!set) return;
    for (const l of set) {
      try {
        l(msg);
      } catch (err) {
        console.error("[sessions] listener error", err);
      }
    }
  }

  private waitForTurnEnd(sessionId: string): Promise<ChatMessage> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.turnWaiters.delete(sessionId);
        resolve({
          id: cryptoRandom(),
          role: "system",
          kind: "info",
          text: "Turn ended (timeout)",
          at: Date.now(),
        });
      }, HEARTBEAT_TIMEOUT_MS);
      this.turnWaiters.set(sessionId, { resolve, timer });
    });
  }

  /**
   * Walk back through the session's transcript and clear the
   * streaming flag on the most recent text/thought message. The
   * agent's chunk events leave messages in `streaming: true` state
   * while they're being written; once a turn is done, the cursor
   * should disappear. Called whenever a turn is settled so the
   * snapshot at stream-connect also reflects a clean state.
   *
   * The `streaming` flag is still used to drive the live cursor
   * during a turn, but the rendered cursor no longer appears on
   * finished messages — the chat area border is the only
   * "agent is working" indicator, see ChatView.
   */
  private closeStreamingMessages(session: SessionState) {
    // Close EVERY streaming text/thought, not just the newest: a
    // one-chunk thought followed by streamed text leaves the
    // thought BEHIND the (newer) text message — a backward scan
    // that stops at the first text/thought would strand its flag
    // stuck true forever (stale "thinking" cursors, and the
    // settle gate deference applies to replayed copies).
    for (let i = session.messages.length - 1; i >= 0; i--) {
      const m = session.messages[i];
      if (m.kind === "text" || m.kind === "thought") {
        if (m.streaming) {
          m.streaming = false;
          this.broadcast(session, m);
        }
      }
    }
  }

  private settleTurn(sessionId: string) {
    const waiter = this.turnWaiters.get(sessionId);
    if (!waiter) return;
    clearTimeout(waiter.timer);
    this.turnWaiters.delete(sessionId);
    const session = this.findSession(sessionId);
    if (session) this.closeStreamingMessages(session);
    setTimeout(
      () =>
        waiter.resolve({
          id: cryptoRandom(),
          role: "system",
          kind: "info",
          text: "Turn ended",
          at: Date.now(),
        }),
      50,
    );
  }

  // -- ACP update dispatch ------------------------------------------------

  private handleSessionUpdate(sessionId: string, update: SessionUpdate) {
    const session = this.findSession(sessionId);
    if (process.env.DEBUG) {
      console.log(
        `[acp] update ${update.sessionUpdate} for ${sessionId.slice(0, 8)} known=${!!session} replaying=${session?.replaying}`,
      );
    }
    if (!session) return;
    const id = cryptoRandom();

    // Replay boundary. What may NOT end a replay: tool_call /
    // tool_call_update / plan / metadata — pi-acp interleaves them
    // WITHIN the replayed transcript (a tool call between text
    // blocks); treating "any non-chunk event" as replay-done used
    // to flip replaying off mid-replay, sharding every later
    // chunk into its own streaming-forever message (the refresh
    // regression). End signals are the post-transcript metadata:
    // available_commands_update (both pi-acp and the mock send it
    // after the replay) and the title push.
    if (
      session.replaying &&
      (update.sessionUpdate === "available_commands_update" ||
        update.sessionUpdate === "session_info_update")
    ) {
      session.replaying = false;
      const resolve = session.replayDoneResolver;
      session.replayDoneResolver = undefined;
      resolve?.();
      this.closeStreamingMessages(session);
    }

    // Session-scoped metadata updates from pi-acp: these update
    // the folder's view of the active model/mode/commands but
    // don't go into the transcript. They arrive on the same
    // `session/update` envelope as the message/tool chunks
    // above; the difference is the inner `sessionUpdate` kind.
    const u = update as SessionUpdate & {
      currentModelId?: string;
      currentModeId?: string;
      availableCommands?: SlashCommand[];
      title?: string;
    };
    const folder = this.folderForSession(session);
    if (folder) {
      if (
        update.sessionUpdate === "current_model_update" &&
        typeof u.currentModelId === "string"
      ) {
        this.handleModelUpdate(folder, u.currentModelId);
        return;
      }
      if (
        update.sessionUpdate === "current_mode_update" &&
        typeof u.currentModeId === "string"
      ) {
        this.handleModeUpdate(folder, u.currentModeId);
        return;
      }
      if (
        update.sessionUpdate === "available_commands_update" &&
        Array.isArray(u.availableCommands)
      ) {
        this.handleCommandsUpdate(folder, u.availableCommands);
        return;
      }
      if (update.sessionUpdate === "session_info_update") {
        this.handleInfoUpdate(folder, sessionId, u.title);
        // pi-acp publishes `session_info_update` with
        // `_meta.piAcp.queueDepth` whenever the queue depth
        // changes (a prompt was queued, a queued prompt was
        // dispatched, or the queue was cleared on cancel). The
        // chat UI uses this to show a "Queued (n)" badge in
        // the composer, so the user knows their next message
        // will be delivered between turns rather than run
        // immediately.
        const qDepth = (
          u as { _meta?: { piAcp?: { queueDepth?: number } } }
        )._meta?.piAcp?.queueDepth;
        if (typeof qDepth === "number") {
          this.handleQueueUpdate(folder, sessionId, qDepth);
        }
        // `_meta.piAcp.running: false` = the agent's loop is idle
        // (agent_end settled, queue drained). If busy came only
        // from transcript inference, release it here — for pi-acp
        // this is the authoritative turn-end signal even when no
        // Voir prompt owns the turn.
        const piMeta = (
          u as { _meta?: { piAcp?: { running?: boolean } } }
        )._meta?.piAcp;
        if (piMeta?.running === false) {
          this.clearInferredBusy(session);
        }
        return;
      }
    }

    // agent_message_chunk
    if (
      update.sessionUpdate === "agent_message_chunk" &&
      update.content &&
      !Array.isArray(update.content)
    ) {
      this.maybeBindTurn(session);
      this.fireAgentOutputHook(folder, session);
      this.maybeClaimInferredBusy(session);
      const text = update.content.type === "text" ? update.content.text ?? "" : "";
      this.appendToStream(session, id, "agent", "text", text);
      return;
    }

    // agent_thought_chunk (separate stream from message)
    if (
      update.sessionUpdate === "agent_thought_chunk" &&
      update.content &&
      !Array.isArray(update.content)
    ) {
      this.maybeBindTurn(session);
      this.fireAgentOutputHook(folder, session);
      this.maybeClaimInferredBusy(session);
      const text = update.content.type === "text" ? update.content.text ?? "" : "";
      this.appendToStream(session, id, "agent", "thought", text);
      return;
    }

    // user_message_chunk (replay during session/load)
    if (
      update.sessionUpdate === "user_message_chunk" &&
      update.content &&
      !Array.isArray(update.content)
    ) {
      this.maybeClaimInferredBusy(session);
      const text = update.content.type === "text" ? update.content.text ?? "" : "";
      if (!text) return;
      // Image markers survive the replay as text (pi-acp's load
      // normalizes image content to nothing — uploads.server.ts);
      // re-attach the thumbnails from the store so the
      // replayed transcript matches the live one.
      const { text: display, images } = projectImageTurn(text);
      session.messages.push({
        id,
        role: "user",
        kind: "text",
        text: display,
        images: images.length > 0 ? images : undefined,
        at: Date.now(),
      });
      // Replay bridge (docs/offline.md — idempotency): the marker
      // pi persisted with the turn restores the client message id,
      // so a retried send dedupes against the REPLAYED transcript —
      // not just against a restart-surviving in-memory one. The
      // projection above already stripped the marker from display.
      const replayClientId = voirMarkerId(text);
      if (replayClientId) {
        session.messages[session.messages.length - 1].id = replayClientId;
        this.seenClientIdsOf(session).add(replayClientId);
      }
      this.broadcast(session, session.messages[session.messages.length - 1]);
      return;
    }

    // tool_call
    if (update.sessionUpdate === "tool_call") {
      this.maybeBindTurn(session);
      this.fireAgentOutputHook(folder, session);
      this.maybeClaimInferredBusy(session);
      const msg: ChatMessage = {
        id,
        role: "agent",
        kind: "tool",
        toolCallId: update.toolCallId ?? id,
        title: update.title ?? "Tool call",
        toolKind: update.kind,
        status: (update.status as ChatMessage & { kind: "tool" } extends infer T
          ? T extends { status: infer S }
            ? S
            : never
          : never) ?? "pending",
        content: Array.isArray(update.content) ? update.content : undefined,
        locations: (update as { locations?: Array<{ path: string; line?: number }> })
          .locations,
        rawInput: (update as { rawInput?: unknown }).rawInput,
        replyTo: this.stampOf(session),
        at: Date.now(),
      };
      session.messages.push(msg);
      this.broadcast(session, msg);
      return;
    }

    // tool_call_update
    if (update.sessionUpdate === "tool_call_update") {
      this.maybeClaimInferredBusy(session);
      const toolCallId = update.toolCallId ?? id;
      const rawInput = (update as { rawInput?: unknown }).rawInput;
      for (let i = session.messages.length - 1; i >= 0; i--) {
        const m = session.messages[i];
        if (m.kind === "tool" && m.toolCallId === toolCallId) {
          if (update.status) m.status = update.status as typeof m.status;
          if (Array.isArray(update.content)) m.content = update.content;
          if (update.title) m.title = update.title;
          if (rawInput !== undefined) m.rawInput = rawInput;
          this.broadcast(session, m);
          break;
        }
      }
      if (update.status === "completed" || update.status === "failed") {
        this.settleTurn(sessionId);
      }
      return;
    }

    // plan (replaces wholesale on each update, per ACP spec)
    if (update.sessionUpdate === "plan") {
      this.maybeBindTurn(session);
      this.fireAgentOutputHook(folder, session);
      this.maybeClaimInferredBusy(session);
      const msg: ChatMessage = {
        id,
        role: "agent",
        kind: "plan",
        entries: (update.entries ?? []).map((e) => ({
          content: e.content,
          priority: e.priority as "high" | "medium" | "low" | undefined,
          status: e.status as "pending" | "in_progress" | "completed" | undefined,
        })),
        replyTo: this.stampOf(session),
        at: Date.now(),
      };
      session.messages.push(msg);
      this.broadcast(session, msg);
      return;
    }

    if (process.env.DEBUG) {
      console.log("[acp] unhandled update", update.sessionUpdate, update);
    }
  }

  /**
   * Append a streamed text chunk to the in-progress text/thought message.
   * If a message of the same kind is already streaming, extend it;
   * otherwise create a new one.
   */
  private appendToStream(
    session: SessionState,
    id: string,
    role: "agent",
    kind: "text" | "thought",
    chunk: string,
  ) {
    let last = session.messages[session.messages.length - 1];
    // Contiguity, not the streaming flag, is what makes one message:
    // live chunks coalesce while streaming (the flag drives the
    // cursor); REPLAYED chunks arrive piecewise with streaming
    // already false — if they didn't coalesce, fences and code
    // blocks in replayed transcripts would be shredded across
    // per-chunk messages and no rich module could ever match them
    // (the refresh/resync bug). During replay, contiguous
    // same-kind chunks extend the same message regardless of the
    // flag.
    if (
      !last ||
      last.role !== role ||
      last.kind !== kind ||
      (!last.streaming && !session.replaying)
    ) {
      const msg: ChatMessage = {
        id,
        role,
        kind,
        text: chunk,
        // Replayed messages are not actively streaming — they were
        // already on disk, no live cursor to draw.
        streaming: session.replaying ? false : true,
        replyTo: this.stampOf(session),
        at: Date.now(),
      };
      session.messages.push(msg);
      this.broadcast(session, msg);
      return;
    }
    // Extend in place
    last.text = (last.text ?? "") + chunk;
    last.at = Date.now();
    this.broadcast(session, last);
  }

  private handleModeUpdate(state: FolderState, modeId: string) {
    state.currentModeId = modeId;
    // Broadcast on every session of this agent
    for (const session of state.sessions.values()) {
      this.broadcast(session, this.controlMessage({ type: "currentMode", modeId }));
    }
  }

  private handleModelUpdate(state: FolderState, modelId: string) {
    state.currentModelId = modelId;
    for (const session of state.sessions.values()) {
      this.broadcast(session, this.controlMessage({ type: "currentModel", modelId }));
    }
  }

  private handleCommandsUpdate(state: FolderState, commands: SlashCommand[]) {
    state.availableCommands = commands ?? [];
    // The command list is the same across sessions of this agent
    // (pi-acp advertises the same list for every new session), so
    // broadcasting to all of them is cheap.
    for (const session of state.sessions.values()) {
      this.broadcast(
        session,
        this.controlMessage({
          type: "availableCommands",
          commands: state.availableCommands,
        }),
      );
    }
  }

  /**
   * Transcript-evidence busy inference — the client leg of the
   * long-turn fix.
   *
   * ACP v1 has no client-visible "is a turn running?" signal: the
   * client learns a turn ended only from its own session/prompt
   * response (or from an agent-extension meta like pi-acp's
   * `running: false`). But the inverse is provable from the wire:
   * any *live* (non-replay) agent activity arriving while Voir
   * holds no in-flight prompt means the agent IS mid-turn — which
   * happens exactly when Voir restarted (or the prompt RPC failed)
   * while the agent kept working. Claim busy so the loading bar,
   * the Stop button and the Working-on row reflect reality.
   */
  private maybeClaimInferredBusy(session: SessionState) {
    if (session.busy || session.replaying) return;
    // A turn requires a user turn to exist. Out-of-turn
    // informational chunks — pi-acp's startup banner, pushed as
    // a live agent_message_chunk right after session/new — arrive
    // on sessions that have never been prompted: not evidence of
    // a running turn, and claiming it would stick the fresh chat
    // in busy forever (no `running: false` ever follows an
    // informational chunk). Every genuine recovery passes this
    // gate — Voir restart mid-turn, prompt-leg failure — because
    // the replayed transcript contains the user message that
    // started the interrupted turn.
    const hasUserTurn = session.messages.some(
      (m) => m.role === "user" && m.kind === "text",
    );
    if (!hasUserTurn) return;
    session.busy = true;
    session.inferredBusy = true;
    this.broadcast(session, {
      id: cryptoRandom(),
      role: "system",
      kind: "busy",
      busy: true,
      at: Date.now(),
    });
  }

  /**
   * Release a busy claim that inference set. Never touches busy
   * owned by a real runPrompt — that owner clears it in its own
   * finally, and a `running: false` can precede the prompt RPC
   * response by a hair.
   */
  private clearInferredBusy(session: SessionState) {
    if (!session.inferredBusy) return;
    session.inferredBusy = false;
    if (!session.busy || (session.inFlightPrompts ?? 0) > 0) return;
    session.busy = false;
    session.queueDepth = 0;
    this.broadcast(session, {
      id: cryptoRandom(),
      role: "system",
      kind: "busy",
      busy: false,
      at: Date.now(),
    });
    this.broadcast(
      session,
      this.controlMessage({ type: "queueDepth", depth: 0 }),
    );
  }

  // -- Turn attribution (docs/conductor.md) ---------------------------

  /**
   * Bind one queued input as the live turn's input. Only place
   * that may consume from pendingInputs: FIFO ordering is what
   * makes the pairing mechanical (pi-acp delivers queued
   * prompts strictly in send order). Also maintains the chain
   * counter — consecutive non-human turns on one session are
   * the autonomy brake the conductor's dispatch checks.
   */
  private bindInput(session: SessionState, input: TurnInput): void {
    session.liveInput = input;
    session.turnStampOpen = true;
    if (input.origin.kind === "human") {
      session.chainSinceHuman = 0;
    } else {
      session.chainSinceHuman = (session.chainSinceHuman ?? 0) + 1;
    }
  }

  /** Chunk-time binding: the first agent output of a turn binds
   * the next unconsumed input if no turn is open. Covers the
   * queued case (a turn was already in flight when the input
   * arrived — pre-binding at send time is skipped then) and
   * self-heals any missed settle. With no queued input (e.g.
   * a resumed agent's orphan chunks) nothing binds and the
   * messages carry no stamps — the honest answer.
   */
  private maybeBindTurn(session: SessionState): void {
    if (session.replaying || session.turnStampOpen) return;
    const next = session.pendingInputs?.shift();
    if (!next) return;
    this.bindInput(session, next);
  }

  /** The digest lane's dirty marker (docs/conductor.md — digest
   *  pipeline): fires on every agent-output chunk, live or
   *  replayed, and is a no-op until the orchestrator module
   *  registers the hook. Cheap by contract — one call. */
  private fireAgentOutputHook(
    folder: FolderState | undefined,
    session: SessionState,
  ): void {
    serverHooks?.onAgentOutput?.(folder?.path, session.id, session);
  }

  /**
   * The `replyTo` stamp for a message created by the turn that
   * is currently open. Undefined during replays (stamps are
   * live-only) and for orphan chunks (no bound input).
   */
  private stampOf(session: SessionState): string | undefined {
    if (session.replaying) return undefined;
    return session.liveInput?.inputId;
  }

  /**
   * A turn settled (its prompt RPC resolved or errored): fire
   * the attributed settle push, then advance the pairing to the
   * next queued input. Runs synchronously in the RPC settle
   * path, so it wins the race against the next queued turn's
   * first chunks (pi-acp dispatches those only after this RPC
   * response). No queued input → the pairing closes until a
   * new send opens one.
   */
  private settleTurnStamp(
    state: FolderState,
    session: SessionState,
    errorText?: string,
  ): void {
    this.notifyTurnSettled(state, session, errorText);
    session.turnStampOpen = false;
    const next = session.pendingInputs?.shift();
    if (next) this.bindInput(session, next);
    else session.liveInput = undefined;
  }

  /** Drop all pairing bookkeeping — the transcript it referred
   *  to is being rebuilt or the claims were abandoned. */
  private clearInputBookkeeping(session: SessionState): void {
    session.pendingInputs = [];
    session.liveInput = undefined;
    session.turnStampOpen = false;
    session.chainSinceHuman = 0;
  }

  /**
   * The idempotency set (docs/offline.md), lazily seeded from the
   * in-memory transcript's user-message ids. One O(n) scan per
   * session per boot; maintained on push and replay afterwards.
   */
  private seenClientIdsOf(session: SessionState): Set<string> {
    if (!session.seenClientIds) {
      session.seenClientIds = new Set();
      for (const m of session.messages) {
        if (m.role === "user") session.seenClientIds.add(m.id);
      }
    }
    return session.seenClientIds;
  }
  /**
   * The attributed turn-completion push (docs/conductor.md —
   * Push policy). One push per settled turn when nobody is
   * watching the stream: the subject says WHICH message the
   * reply answers — the dispatched topic for machine seeds,
   * `re: <excerpt>` for human turns. Seeded inputs marked mute
   * (quiet lanes, and workers whose result is relayed to the
   * conductor instead) never buzz.
   */
  private notifyTurnSettled(
    state: FolderState,
    session: SessionState,
    errorText?: string,
  ): void {
    const input = session.liveInput;
    if (!input) return;
    if (input.origin.kind === "seed" && input.origin.mute) return;
    // A live SSE viewer is watching the turn stream — a push
    // would be noise. Viewers are counted separately from
    // internal watchers (relay subscribers).
    if (this.viewerCount(session.id) > 0) return;
    const subject = pushSubject(session, input);
    const body = errorText
      ? `Turn failed: ${excerptOf(errorText)}`
      : excerptOf(lastAgentText(session.messages) ?? "The agent has replied.");
    void sendPush({
      title: `Voir — ${subject}`,
      body,
      url: sessionUrl(state.path, session.id),
      tag: `voir:${session.id}`,
      folder: state.path,
      sessionId: session.id,
    }).then((r) => {
      if (r.disabled) {
        if (process.env.DEBUG)
          console.log(
            `[push] settle push skipped (VOIR_VAPID_* not configured)`,
          );
      } else {
        console.log(
          `[push] settle push → ${r.sent} device(s) (${subject})`,
        );
      }
    });
  }

  private handleInfoUpdate(
    state: FolderState,
    sessionId: string,
    title: string | undefined,
  ) {
    const session = state.sessions.get(sessionId);
    if (session && title) {
      session.title = title;
    }
  }

  /**
   * Update the cached queue depth for a session and broadcast
   * it to the chat as a control message. The Composer reads
   * these and renders a "Queued (n)" badge so the user knows
   * how many messages are waiting to be delivered between turns.
   */
  private handleQueueUpdate(
    state: FolderState,
    sessionId: string,
    depth: number,
  ) {
    const session = state.sessions.get(sessionId);
    if (!session) return;
    if (session.queueDepth === depth) return;
    session.queueDepth = depth;
    this.broadcast(
      session,
      this.controlMessage({ type: "queueDepth", depth }),
    );
  }

  private controlMessage(control: ControlUpdate): ChatMessage {
    return {
      id: cryptoRandom(),
      role: "system",
      kind: "control",
      control,
      at: Date.now(),
    };
  }

  private isChunkUpdate(kind: string | undefined): boolean {
    return (
      kind === "agent_message_chunk" ||
      kind === "agent_thought_chunk" ||
      kind === "user_message_chunk"
    );
  }

  private findSession(sessionId: string): SessionState | undefined {
    for (const folder of this.folders.values()) {
      const s = folder.sessions.get(sessionId);
      if (s) return s;
    }
    // Unknown sessionId. Don't fabricate a placeholder — that would
    // let the agent push updates for an ID we never asked for, and
    // those messages would never reach the user. Drop them instead.
    return undefined;
  }

  /**
   * Reverse of `findSession`: given a session state, return the
   * folder it belongs to. Used by the session/update dispatcher
   * to route folder-scoped metadata updates (model/mode/
   * commands) back to the right folder, since pi-acp's updates
   * only carry the sessionId, not the folder path.
   */
  private folderForSession(session: SessionState): FolderState | undefined {
    for (const folder of this.folders.values()) {
      if (folder.sessions.get(session.id) === session) return folder;
    }
    return undefined;
  }

  // -- Resync -----------------------------------------------------------

  /**
   * Drop busy claims that can no longer be told the truth, at
   * the moment an agent leg heals.
   *
   * `session/prompt` never times out (see NEVER_TIMING_OUT_METHODS
   * in acp-client) — turns legitimately run for minutes. But a
   * prompt POST held across an unreachable window (devbox
   * suspend, network partition, bridge restart — anything that
   * flipped the heartbeat to degraded or dropped the SSE stream)
   * can never deliver its response afterwards: the connection is
   * half-open forever, or the bridge process that held it is
   * gone. runPrompt's finally then never runs, `inFlightPrompts`
   * never drains, and the session reads "working" forever — the
   * stuck-active-state bug this guards against. A resync is
   * exactly the proof that such a window happened: it only runs
   * after a leg was provably unreachable (heartbeat recovery,
   * stream reconnect, fence switch). Every prompt in flight
   * against this folder at that moment is a zombie: zero the
   * claims and orphan the RPCs by bumping claimEpoch, so their
   * late finallys stay silent.
   *
   * Inferred busy (maybeClaimInferredBusy) has the same exposure
   * one step later: its release signal (`_meta.piAcp.running:
   * false`) was lost in the outage, so the claim can outlive the
   * turn by hours. Release it too — if the agent is genuinely
   * still mid-turn, live chunks arriving after the resync's
   * replay re-claim it (see loadSession), so a false release
   * self-heals.
   *
   * Runs BEFORE the session/list in resyncFolder, deliberately:
   * even when that list call fails (a still-wedged bridge), the
   * "working" lie is already gone from every snapshot and UI.
   */
  private abandonStaleClaims(state: FolderState) {
    for (const session of state.sessions.values()) {
      if ((session.inFlightPrompts ?? 0) > 0) {
        session.claimEpoch = (session.claimEpoch ?? 0) + 1;
        session.inFlightPrompts = 0;
        session.inferredBusy = false;
        session.busy = false;
        session.queueDepth = 0;
        // Their pairing bookkeeping is void too — the inputs the
        // zombie turns would have answered are gone with them,
        // and no settle will advance the queue.
        this.clearInputBookkeeping(session);
        this.broadcast(session, {
          id: cryptoRandom(),
          role: "system",
          kind: "busy",
          busy: false,
          at: Date.now(),
        });
        this.broadcast(
          session,
          this.controlMessage({ type: "queueDepth", depth: 0 }),
        );
      } else {
        this.clearInferredBusy(session);
      }
    }
  }

  /**
   * Reconcile a folder's in-memory session state with agent
   * truth after a healing event: the SSE stream reconnected
   * after a drop, or the heartbeat recovered from `degraded`.
   * Every session/update pushed while the leg was down was lost,
   * so each session we hold is replayed via session/load (the
   * agent replays the full transcript). Replay broadcasts are
   * suppressed (see broadcast); each session's live viewers are
   * asked to reconnect and re-snapshot via a `resync` control
   * message.
   *
   * Replays every held session, not just busy ones: a turn that
   * ran during the outage settles its prompt RPC either through
   * the error path (POST failed too) — leaving busy=false on a
   * transcript now missing the agent's reply — or not at all,
   * when the POST went half-open across the outage and will
   * never settle (see abandonStaleClaims, which zeroes those
   * claims on entry). Stale state must never be served to a
   * reconnecting viewer as a snapshot, and "not busy" is not
   * proof of "unchanged".
   */
  private async resyncFolder(state: FolderState, attempt = 0) {
    const key = agentKey(state.path, state.agentName);
    const client = this.clients.get(key);
    if (!client) return;
    if (this.resyncInFlight.has(key)) return;
    this.resyncInFlight.add(key);
    // The leg was provably unreachable — that is what triggers a
    // resync — so busy claims held for this folder predate the
    // outage and can no longer be settled or released by their
    // owners. Drop them before anything below can fail.
    this.abandonStaleClaims(state);
    if (process.env.DEBUG)
      console.log(`[resync] ${state.path} (${identityOf(state)}): start`);
    try {
      // Which sessions does the agent still know about?
      let known: Set<string> | null = null;
      try {
        const list = await client.listSessions(state.path);
        known = new Set(
          list
            .filter((e) => !e.cwd || e.cwd === state.path)
            .map((e) => e.sessionId),
        );
      } catch (err) {
        console.warn(
          `[resync] ${state.path}: session/list failed: ${(err as Error).message}`,
        );
        // A failed resync used to leave the folder unreconciled
        // until the NEXT outage — a flaky leg after the Dec 17
        // devbox suspend left stale transcripts behind exactly
        // this way. Retry with spacing while the leg stays
        // healthy; a fresh outage re-triggers a full resync on
        // its own, so a bounded number of attempts is enough.
        if (attempt < RESYNC_RETRY_ATTEMPTS) {
          const t = setTimeout(() => {
            if (this.folders.get(key)?.status === "ok") {
              void this.resyncFolder(state, attempt + 1);
            }
          }, resyncRetryMs());
          t.unref();
        }
        return;
      }
      // loadSession has an activeSessionId side effect; keep the
      // agent's notion of the active session stable across resync.
      const prevActive = state.activeSessionId;
      for (const session of Array.from(state.sessions.values())) {
        // Someone else is already replaying this session (page
        // load, prompt retry). Its state is being rebuilt; the
        // viewer will snapshot after it completes.
        if (session.replaying) continue;
        // The agent lost this session (fresh agent process,
        // cleared sessions dir). A pending prompt RPC, if any,
        // will surface the error; don't replay what isn't there.
        if (known && !known.has(session.id)) continue;
        try {
          if (process.env.DEBUG)
            console.log(
              `[resync] replay ${session.id.slice(0, 8)} (known=${known?.has(session.id)}) msgs-before=${session.messages.length}`,
            );
          await this.loadSession(state.path, session.id, identityOf(state));
          // Replay replaced the transcript from agent truth: busy
          // claimed by pre-outage inference is stale evidence. If
          // the agent really is still mid-turn, live chunks start
          // arriving after the replay boundary and re-claim it.
          this.clearInferredBusy(session);
          if (process.env.DEBUG)
            console.log(
              `[resync] replay done msgs-after=${session.messages.length} replaying=${session.replaying}`,
            );
          this.broadcast(session, this.controlMessage({ type: "resync" }));
        } catch (err) {
          console.warn(
            `[resync] ${state.path}/${session.id}: replay failed: ${(err as Error).message}`,
          );
        }
      }
      state.activeSessionId = prevActive;
    } finally {
      this.resyncInFlight.delete(key);
      if (process.env.DEBUG)
        console.log(`[resync] ${state.path} (${identityOf(state)}): done`);
    }
  }

  // -- Heartbeat ---------------------------------------------------------

  /**
   * Liveness probe of the agent leg. A failing ping does NOT
   * unregister the folder: it flips the folder to `degraded`
   * (kept in the UI, sessions and clients preserved) and keeps
   * pinging forever. The launcher's periodic re-registration
   * or a network recovery brings the endpoint back, and the
   * recovery resyncs. The old three-strike unregister destroyed
   * perfectly recoverable state over a 30-second blip.
   */
  private startHeartbeat(key: string) {
    // Idempotent: safe to call from every registration path.
    this.stopHeartbeat(key);
    const tick = async () => {
      const state = this.folders.get(key);
      const client = this.clients.get(key);
      if (!state || !client) return;
      try {
        // Cap the ping so a hung bridge can't pile up concurrent
        // ticks. Anything that slow counts as a failure.
        const ok = await Promise.race([
          client.ping(),
          sleep(HEARTBEAT_INTERVAL_MS).then(() => false),
        ]);
        if (!ok) throw new Error("ping failed");
        state.lastSeenAt = Date.now();
        if (state.status === "degraded") {
          state.status = "ok";
          console.log(`[heartbeat] ${state.path} (${identityOf(state)}) recovered`);
          // The endpoint was unreachable: notifications were
          // missed. Rebuild every session from agent truth.
          void this.resyncFolder(state);
        }
      } catch (err) {
        if (state.status !== "degraded") {
          state.status = "degraded";
          console.warn(
            `[heartbeat] ${state.path} (${identityOf(state)}) degraded: ${(err as Error).message}`,
          );
        }
      }
    };
    this.heartbeats.set(
      key,
      setInterval(() => void tick(), HEARTBEAT_INTERVAL_MS),
    );
    void tick(); // probe immediately on registration
  }

  private stopHeartbeat(key: string) {
    const t = this.heartbeats.get(key);
    if (t) clearInterval(t);
    this.heartbeats.delete(key);
  }
}

// -----------------------------------------------------------------------
// Types & singletons
// -----------------------------------------------------------------------

export interface SessionState {
  id: string;
  title?: string;
  createdAt: number;
  messages: ChatMessage[];
  busy: boolean;
  /**
   * Number of in-flight prompt RPCs against the agent. The
   * session is "busy" while this is > 0. Multiple prompts can
   * be in flight at once: the first one runs immediately, and
   * any prompts sent while the first is running are queued by
   * pi-acp and delivered between turns. Each queued prompt
   * corresponds to one awaiting `client.prompt()` call, all of
   * which eventually resolve as pi-acp drains its turnQueue.
   * The chat UI shows a "Queued (n)" badge sourced from
   * `queueDepth` (mirrored from the agent's session_info_update
   * metadata), not from this counter.
   */
  inFlightPrompts?: number;
  /**
   * Monotonic counter, bumped by abandonStaleClaims every time
   * a resync zeroed this session's in-flight prompt claims (the
   * agent leg was unreachable across an outage, so those RPCs
   * can never settle). A runPrompt whose settle path sees a
   * different epoch than the one it captured at send time knows
   * its claim was abandoned and stays silent — no decrement,
   * no busy:false broadcast — so a late-settling zombie can't
   * eat a newer turn's claim.
   */
  claimEpoch?: number;
  /**
   * The idempotency set (docs/offline.md): client message ids this
   * session has accepted. Lazily seeded from the in-memory
   * transcript; the replay bridge adds ids restored from markers;
   * cleared by loadSession when the transcript is replaced (the
   * replayed transcript re-seeds it). Not durable state — the
   * durable truth is the marker in the agent transcript.
   */
  seenClientIds?: Set<string>;
  /**
   * True when `busy` was claimed from transcript evidence rather
   * than owned by a runPrompt call: live (non-replay) agent
   * activity arrived while no prompt RPC was in flight, which
   * proves the agent is mid-turn — the Voir-restart / prompt-leg-
   * failure cases where no runPrompt exists to own `busy`. Never
   * cleared directly: released on the agent's own idle signal
   * (pi-acp publishes `_meta.piAcp.running: false` on agent_end)
   * or by the next real turn cycle; every path that broadcasts
   * busy:false resets it.
   */
  inferredBusy?: boolean;
  /**
   * True while session/load is replaying history into the in-memory
   * transcript. Replayed chunks should not be marked as streaming
   * (no live cursor) and the loader should wait for it to clear
   * before snapshotting the transcript for the client.
   */
  replaying?: boolean;
  /**
   * Resolved by the notification handler when the replay is
   * complete (first non-chunk session/update). The loadSession
   * awaiter uses this to know when it's safe to return.
   */
  replayDoneResolver?: () => void;
  /**
   * Number of prompts pi has queued for delivery between turns.
   * Mirrored from `session_info_update._meta.piAcp.queueDepth`.
   * A value of 0 means the agent is idle; >0 means a turn is
   * running and additional prompts have been queued. The chat
   * UI shows a "Queued (n)" badge in the composer.
   */
  queueDepth?: number;
  /**
   * True while this session is a stub hydrated from the
   * agent's `session/list` (title + updatedAt only, never
   * loaded). `activityOf` reports `idle` for stubs — voir
   * makes no live claim about them. Cleared by loadSession
   * and resumeSession (which reuse the stub object); never
   * set by createSession — a created session is genuinely
   * empty, not unknown (docs/session-status.md).
   */
  stub?: boolean;
  /**
   * The owning FolderState's clientEpoch when voir last
   * established this session live (created, loaded, or
   * resumed). Equal epochs mean the same agent client, so an
   * empty live session needs no session/load replay on
   * navigation — findOrLoadSession trusts the in-memory view.
   * A mismatch (agent restarted → epoch bumped) or an
   * undefined stamp (sessions from before this field) falls
   * back to loading, preserving the restart heal path.
   */
  clientEpoch?: number;
  /**
   * Turn-attribution bookkeeping (docs/conductor.md). Every
   * sendMessage pushes a TurnInput; the turn it starts consumes
   * it FIFO. Live-only, cleared on replay/claim-abandon.
   */
  pendingInputs?: TurnInput[];
  /** The input whose turn is currently producing messages. */
  liveInput?: TurnInput;
  /** True while a turn's chunks are being paired to `liveInput`. */
  turnStampOpen?: boolean;
  /**
   * Consecutive non-human turns since the last human message —
   * the autonomy brake (`VOIR_CONDUCTOR_CHAIN_MAX`). Relay seeds
   * and other machine seeds increment it; a human turn resets
   * it to 0.
   */
  chainSinceHuman?: number;
}

export interface FolderState {
  path: string;
  agentUrl: string;
  agentName?: string;
  registeredAt: number;
  /**
   * Bumped every time the agent client behind this state is
   * rebuilt (a re-registration with a new bridge URL — the
   * launcher-restart signature). Sessions stamped with an
   * older epoch reload from agent truth instead of trusting
   * their in-memory view (see SessionState.clientEpoch).
   */
  clientEpoch: number;
  /**
   * Liveness of the agent leg. `degraded` = heartbeat pings are
   * failing; the folder is kept (sessions, clients, heartbeats)
   * and keeps being probed — the launcher's periodic
   * re-registration or a network recovery flips it back to ok,
   * which triggers a resync. Never auto-removed; DELETE
   * /api/folders is the only removal.
   */
  status: "ok" | "degraded";
  /** Last time the agent answered a heartbeat ping (epoch ms). */
  lastSeenAt: number;
  sessions: Map<string, SessionState>;
  activeSessionId: string | null;
  /**
   * Slash commands the agent advertises via
   * `available_commands_update`. Refreshed per session; the
   * agent may re-advertise the same list on every new session.
   */
  availableCommands: SlashCommand[];
  /**
   * Models the agent advertises for the active session. Populated
   * from the `session/new` or `session/load` response. The list
   * is session-scoped in ACP, but pi-acp publishes the same
   * global list per session, so we cache the latest seen set on
   * the folder.
   */
  availableModels: AvailableModel[];
  /**
   * Modes (thinking levels) the agent advertises for the
   * active session. Same shape as `availableModels`.
   */
  availableModes: AvailableMode[];
  /** Currently active mode id, mirrored from current_mode_update. */
  currentModeId: string | null;
  /** Currently active model id, mirrored from current_model_update. */
  currentModelId: string | null;
  /**
   * What the agent can accept in `session/prompt` content blocks
   * (ACP `promptCapabilities`, advertised at initialize). The
   * composer's paperclip is gated on `image` — agents that never
   * advertise it never offer the affordance (agent-agnostic
   * gating, no per-agent special cases).
   */
  promptCapabilities?: {
    image?: boolean;
    audio?: boolean;
    embeddedContext?: boolean;
  };
  /**
   * Supervisor awareness (absent for one-shot `acp-spawn`
   * agents — they have no preset to switch). Carried by the
   * registration POST:
   *
   *   `preset`        which preset in the supervisor's config
   *                   catalog launched this agent (its fenced
   *                   command lives supervisor-side, raw
   *                   commands never cross the API)
   *   `presetOptions` the catalog's preset names — the fence
   *                   picker's options
   *   `supervisor`    the supervisor daemon's loopback API
   *                   coordinates ({ port, token? }) so Voir can
   *                   proxy preset switches. `token` must never
   *                   reach the browser; folderSummary
   *                   deliberately omits the whole field.
   */
  preset?: string;
  presetOptions?: string[];
  supervisor?: { port: number; token?: string };
  /**
   * Role flag from the launcher (acp-spawn --conductor /
   * --digest, supervisor state entries). Absent for classic
   * agents. Gates the orchestration toolset (conductor gets
   * dispatch/send_to_session; digest agents get set_digests)
   * and the /c surface.
   */
  role?: AgentRole;
}

type SessionListener = (msg: ChatMessage) => void;
type TurnWaiter = {
  resolve: (msg: ChatMessage) => void;
  timer: NodeJS.Timeout;
};

function cryptoRandom() {
  return globalThis.crypto.randomUUID();
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

function normalizeFolder(folder: string): string {
  return folder.replace(/\/+$/, "");
}

/** Identity of an agent within a path (the launcher's --name). */
const DEFAULT_AGENT = "default";

/**
 * Composite registry key: path + agent name. Several agents can
 * share one path (same worktree, different engines or
 * sandboxes); the pair is the unique identity. `\u0000` cannot
 * appear in either half from the shell.
 */
function agentKey(path: string, name?: string): string {
  return `${normalizeFolder(path)}\u0000${name ?? DEFAULT_AGENT}`;
}

/** The identity name of a registered agent state. */
function identityOf(state: FolderState): string {
  return state.agentName ?? DEFAULT_AGENT;
}

function defaultTitle(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `Session ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function promptText(content: ContentBlock[]): string {
  return content
    .map((c) => (c.type === "text" ? c.text ?? "" : c.name ? "@" + c.name : ""))
    .filter(Boolean)
    .join("\n");
}

/**
 * Project a user turn's wire text into the display form:
 * `[Image: <id>]` markers resolve against the upload store,
 * drop out of the text, and become the message's `images`
 * array (thumbnails). Shared by the live send path and the
 * replay path so both transcripts render identically. See
 * composer-payload.ts / uploads.server.ts for the convention.
 */
function projectImageTurn(text: string): {
  text: string;
  images: ImageRef[];
} {
  // The medium directive (composer-payload.ts) rides the wire text so
  // the agent reads it; stripping it here means neither the live
  // message nor a replayed one ever shows it to a human. Both call
  // sites (sendMessage and the session/load replay) go through this
  // function, so there is one place to keep correct. The voir id
  // marker (docs/offline.md) rides the same way for the same reason:
  // durable agent truth, invisible to humans.
  return rewriteImageMarkers(stripVoirMarker(stripMediumMarker(text)), (id) => resolveUploads([id])[0]);
}

// ── Voir id marker (docs/offline.md — idempotency) ─────────────────────

/**
 * The wire marker that carries a client message id through the
 * agent's transcript: `[voir: <id>]`. Same convention as the image
 * markers (`[Image: <id>]`, composer-payload.ts) — a bracket token
 * matchable anywhere in a line, durable in the persisted turn text
 * (pi persists the prompt as-is), invisible after projection.
 */
export function voirMarker(clientId: string): string {
  return `[voir: ${clientId}]`;
}

export const VOIR_ID_MARKER_RE = /\[voir: ([0-9A-Za-z_-]{8,64})\]/g;

/**
 * Extract the client message id a user-turn text carries (null when
 * none). Used by the replay bridge to restore message identity from
 * a `session/load` transcript.
 */
export function voirMarkerId(text: string): string | null {
  VOIR_ID_MARKER_RE.lastIndex = 0;
  const m = VOIR_ID_MARKER_RE.exec(text);
  return m ? m[1] : null;
}

/**
 * Drop the marker token from display text. One-pass realities:
 * a marker-only line (the live-send shape — the marker rides its
 * own content block) vanishes with its newline; an inline marker
 * (replay paths that join the turn's text blocks with spaces)
 * leaves the surrounding text intact.
 * Exported for unit tests.
 */
export function stripVoirMarker(text: string): string {
  return text
    .replace(/^[ \t]*\[voir: [0-9A-Za-z_-]{8,64}\][ \t]*\n?/gm, "")
    .replace(
      / ?\[voir: [0-9A-Za-z_-]{8,64}\][ \t]*/g,
      (m) => (m.startsWith(" ") ? " " : ""),
    );
}

function latestPlan(session: SessionState): string[] {
  for (let i = session.messages.length - 1; i >= 0; i--) {
    const m = session.messages[i];
    if (m.kind === "plan") {
      return m.entries.map((e) => e.content);
    }
  }
  return [];
}

// -----------------------------------------------------------------------
// Attributed settle-push helpers (docs/conductor.md — push policy)
// -----------------------------------------------------------------------

/** The last agent text of a transcript, for the push body. */
function lastAgentText(messages: ChatMessage[]): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "agent" && m.kind === "text" && m.text) return m.text;
  }
  return null;
}

/** Single-line excerpt, push-payload sized. */
function excerptOf(text: string, len = 140): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > len ? flat.slice(0, len - 1) + "…" : flat;
}

/**
 * The push's subject line — WHICH message this reply answers.
 * Relay/dispatch turns carry their topic; human turns quote
 * the message they answered (the attribution made visible
 * outside the app). Exported for unit tests.
 */
export function pushSubject(session: SessionState, input: TurnInput): string {
  if (input.origin.kind !== "human") {
    const topic = input.origin.topic;
    return topic ? excerptOf(topic, 60) : "conversation update";
  }
  for (let i = session.messages.length - 1; i >= 0; i--) {
    const m = session.messages[i];
    if (m.id === input.inputId && m.kind === "text") {
      return `re: ${excerptOf(m.text ?? "", 44)}`;
    }
  }
  return "reply";
}

declare global {
  // eslint-disable-next-line no-var
  // Deliberately NOT derived from BRAND_SLUG: this is the globalThis
  // HMR cache key. Renaming it would orphan any process mid-reload
  // (old bundle's value still pinned on globalThis, new bundle would
  // build a fresh SessionManager and double the folders). Only touch
  // this when the app is changing in a way that already invalidates
  // every running server.
  var __radharc_sessions: SessionManager | undefined;
}

export const sessionManager: SessionManager =
  globalThis.__radharc_sessions ??
  (globalThis.__radharc_sessions = new SessionManager());

/** Helper for the API layer to project FolderState → wire shape. */
export function folderSummary(state: FolderState): FolderSummary {
  return {
    path: state.path,
    agentName: state.agentName,
    agentUrl: state.agentUrl,
    registeredAt: state.registeredAt,
    // Preset names only — the raw supervisor commands and the
    // proxy bearer token stay server-side (FolderState holds
    // them under `supervisor`, which is deliberately NOT here).
    preset: state.preset,
    presetOptions: state.presetOptions,
    status: state.status,
    role: state.role,
    lastSeenAt: state.lastSeenAt,
    image: state.promptCapabilities?.image === true,
    sessions: Array.from(state.sessions.values())
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((s) => ({
        ...sessionSummary(s),
        // The status overlay: voir-local, never agent truth.
        // `undefined` (the pile) drops out of JSON payloads.
        status: sessionStatusStore.getStatus(state.path, s.id),
      })),
  };
}

export function sessionSummary(s: SessionState): SessionSummary {
  return {
    id: s.id,
    title: s.title,
    createdAt: s.createdAt,
    messageCount: s.messages.length,
  };
}

// -----------------------------------------------------------------------
// Live state ("where is the ball") — docs/session-status.md
// -----------------------------------------------------------------------

/** Sort order for the snapshot: liveness first, recency within. */
const ACTIVITY_ORDER: Record<ActivityState, number> = {
  working: 0,
  waiting: 1,
  fresh: 2,
  idle: 3,
  offline: 4,
};

/**
 * Derive a session's live state from voir's in-memory truth.
 * Pure (plain objects in, state out), unit-tested in
 * test/session-status.test.ts. Priority order:
 *
 *   offline  the agent leg is degraded — busy isn't trustworthy
 *            on a dead leg, so this overrides everything
 *   idle     a stub: voir knows only agent truth, makes no live
 *            claim (queue depth unknown → 0)
 *   working  busy — a turn is in flight
 *   waiting  held, has messages — turn done, ball with you
 *   fresh    held, no messages — created, never prompted
 *
 * `lastActivityAt` is the `at` of the last message (streaming
 * chunks bump it, so working rows stay fresh), else
 * `createdAt` — which for stubs is the agent-side updatedAt.
 */
export function activityOf(
  state: FolderState,
  session: SessionState,
): { state: ActivityState; queued: number; lastActivityAt: number } {
  const lastActivityAt =
    session.messages.length > 0
      ? session.messages[session.messages.length - 1].at
      : session.createdAt;
  if (state.status === "degraded") {
    return { state: "offline", queued: session.queueDepth ?? 0, lastActivityAt };
  }
  if (session.stub) {
    return { state: "idle", queued: 0, lastActivityAt };
  }
  if (session.busy) {
    return { state: "working", queued: session.queueDepth ?? 0, lastActivityAt };
  }
  return {
    state: session.messages.length > 0 ? "waiting" : "fresh",
    queued: session.queueDepth ?? 0,
    lastActivityAt,
  };
}

/** Best-effort hydration bound: a store entry can outlive
 *  voir's memory (restart) or be created by another actor
 *  (the inbox seeds a conversation while a dashboard is
 *  open). listSessions is an agent round-trip, so attempts
 *  are bounded per folder. */
const HYDRATE_BACKOFF_MS = 15_000;
const hydrateAttempts = new Map<string, number>();

function activityRowOf(state: FolderState, session: SessionState): ActivityRow {
  const a = activityOf(state, session);
  return {
    folder: state.path,
    agentName: state.agentName,
    sessionId: session.id,
    title: session.title,
    state: a.state,
    queued: a.queued,
    lastActivityAt: a.lastActivityAt,
  };
}

function activitySort(a: ActivityRow, b: ActivityRow): number {
  const byState = ACTIVITY_ORDER[a.state] - ACTIVITY_ORDER[b.state];
  if (byState !== 0) return byState;
  return b.lastActivityAt - a.lastActivityAt;
}

/**
 * The "Working on" snapshot: every active store entry that
 * resolves to a held session, with its derived live state —
 * GET /api/session-status and the root loader's seed both
 * serve this. Entries that can't be resolved in memory are
 * first given a bounded hydration chance (listSessions stubs
 * them); whatever still doesn't resolve (folder unregistered,
 * agent degraded, session gone) is skipped — there is nothing
 * honest to say about it, and the store keeps the entry until
 * pruned by a later successful list call.
 */
export async function activeSnapshot(): Promise<ActivityRow[]> {
  const entries = sessionStatusStore.listActive();
  const rows: ActivityRow[] = [];
  const resolved = new Set<string>();
  const unresolvedFolders = new Set<string>();
  for (const e of entries) {
    const found = sessionManager.lookupSession(e.folder, e.sessionId);
    if (found) {
      resolved.add(`${e.folder}\u0000${e.sessionId}`);
      rows.push(activityRowOf(found.state, found.session));
    } else {
      unresolvedFolders.add(e.folder);
    }
  }
  const now = Date.now();
  for (const folder of unresolvedFolders) {
    if (now - (hydrateAttempts.get(folder) ?? 0) < HYDRATE_BACKOFF_MS) continue;
    hydrateAttempts.set(folder, now);
    try {
      await sessionManager.listSessions(folder);
    } catch {
      // Unregistered or degraded: rows stay skipped this pass.
    }
  }
  for (const e of entries) {
    if (resolved.has(`${e.folder}\u0000${e.sessionId}`)) continue;
    const found = sessionManager.lookupSession(e.folder, e.sessionId);
    if (found) rows.push(activityRowOf(found.state, found.session));
  }
  rows.sort(activitySort);
  return rows;
}
