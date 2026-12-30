// Shared message / update types. Isomorphic (no Node-only imports) so
// both the server (sessions.server.ts) and the client (components/) can
// import them.

/**
 * One piece of a prompt to the agent. `text` and `resource_link`
 * are the ones Voir actually emits; the other variants are
 * accepted so a future caller can pass through what the agent
 * sent us.
 *
 * Kept as a single interface rather than a discriminated union
 * so the existing `c.type === "text" ? c.text : c.name` patterns
 * in the server continue to type-check without a switch. The
 * agent only ever sends us a `type` tag plus a small number of
 * fields, and we forward those along unchanged.
 */
export interface ContentBlock {
  type: "text" | "image" | "audio" | "resource" | "resource_link";
  text?: string;
  mimeType?: string;
  data?: string;
  uri?: string;
  name?: string;
  resource?: {
    uri: string;
    mimeType?: string;
    text?: string;
    blob?: string;
  };
}

/** Body of a tool-call message. Diff pairs are how the agent reports edits. */
export interface ToolCallContentBlock {
  type: "content" | "diff";
  content?: ContentBlock;
  path?: string;
  oldText?: string;
  newText?: string;
}

/**
 * An image attached to a user message (see uploads.server.ts
 * and composer-payload.ts for the store/marker machinery).
 *
 * The `id` references the upload store and is the URL handle
 * (`/api/uploads/<id>`); name/mimeType are display hints.
 */
export interface ImageRef {
  id: string;
  name?: string;
  mimeType?: string;
}

/**
 * A model advertised by the agent. The id is the stable handle
 * the client uses to select a model; name/description are UI
 * hints. Mirrors the ACP `ModelInfo` shape as exposed by
 * pi-acp.
 *
 * `_meta` is the ACP extension point, passed through verbatim:
 * pi-acp (voir patch, docs/images-and-share.md) puts pi's
 * per-model input modalities there (`_meta.piAcp.input:
 * ["text", "image"]`); agents without the patch omit it and
 * modelVision() reports `undefined` (unknown, not text-only).
 */
export interface AvailableModel {
  modelId: string;
  name?: string;
  description?: string;
  _meta?: { piAcp?: { input?: string[] } };
}

/**
 * Whether this model accepts image content blocks — tri-state:
 * `true` = vision, `false` = text-only (the agent will show an
 * omitted-image placeholder), `undefined` = the agent didn't
 * advertise input modalities (no patch / non-pi agent).
 */
export function modelVision(m: AvailableModel): boolean | undefined {
  const input = m?._meta?.piAcp?.input;
  if (!Array.isArray(input)) return undefined;
  return input.includes("image");
}

/**
 * A thinking-level / mode advertised by the agent. pi-acp
 * uses the same id space for modes as for thinking levels
 * (off, minimal, low, medium, high, xhigh).
 */
export interface AvailableMode {
  id: string;
  name?: string;
  description?: string;
}

/**
 * Provenance of one input (a user turn), see docs/conductor.md.
 *
 *   human  typed/spoken by the user — the only origin that
 *          carries a full dispatch budget
 *   relay  seeded by voir when a dispatched worker settled;
 *          carries the grant the conductor may spend on
 *          follow-up dispatches this turn
 *   seed   any other machine-seeded first turn (the inbox,
 *          the digest pipeline, the conductor's dispatches).
 *          `mute` suppresses the settle push (quiet lanes and
 *          workers whose result is relayed to the conductor
 *          instead of buzzed).
 *
 * Server-side bookkeeping (SessionState input queue), but
 * isomorphic so the orchestration MCP layer can construct
 * origins without importing Node-only modules.
 */
export type InputOrigin =
  | { kind: "human" }
  | { kind: "relay"; topic: string; grant: number }
  | { kind: "seed"; from: string; topic?: string; mute?: boolean };

/** A role-flagged agent (acp-spawn --conductor / --digest). */
export type AgentRole = "conductor" | "digest";

/** A turn-scoped piece of state streamed from the server to the browser.
 *
 *   text:    a chunk of an agent's reply (or thought) being assembled
 *   tool:    a tool call and its live status / content
 *   plan:    the agent's current plan (replaced wholesale on each update)
 *   system:  developer-facing message; rarely rendered to the user
 *   info/error: protocol-level noise; not for the chat transcript
 *   busy:    internal — toggles the "Agent is working…" indicator
 */
export type ChatMessage =
  | {
      id: string;
      role: "user" | "agent";
      kind: "text";
      text: string;
      /** True for the currently-streaming text message of a turn. */
      streaming?: boolean;
      /**
       * Answer pairing (docs/conductor.md — Turn attribution): id
       * of the user message that started the turn this message
       * answers. Stamped on live turns only — replayed transcripts
       * rebuild from agent truth and carry no stamps. User messages
       * never carry it.
       */
      replyTo?: string;
      /**
       * Images attached to this user message, resolved from the
       * upload store by the `[Image: <id>]` markers in `text`.
       * Rendered as thumbnails by Message; live sends attach
       * them directly, replays re-attach them from the markers
       * (see composer-payload.ts / uploads.server.ts).
       */
      images?: ImageRef[];
      /**
       * Staged-but-not-acked (docs/offline.md — the outbox):
       * true on the client's optimistic copy of an outbox entry
       * while it awaits a verified server ack. Server-truth
       * messages never carry it (the ack + the SSE message with
       * the same id converge the optimistic copy away).
       */
      pending?: boolean;
      at: number;
    }
  | {
      id: string;
      role: "agent";
      kind: "thought";
      text: string;
      streaming?: boolean;
      /** Answer-pairing anchor (see kind:"text" replyTo). */
      replyTo?: string;
      at: number;
    }
  | {
      id: string;
      role: "agent";
      kind: "tool";
      toolCallId: string;
      title: string;
      toolKind?: string;
      status: "pending" | "in_progress" | "completed" | "failed";
      content?: ToolCallContentBlock[];
      locations?: Array<{ path: string; line?: number }>;
      /**
       * Raw tool input as the model sent it (ACP `rawInput`).
       * The ask_user question card renders its questions from
       * this; every other tool message ignores it. Unparsed
       * (`unknown`) on purpose — consumers validate the shape.
       */
      rawInput?: unknown;
      /**
       * Wire hygiene (app/lib/wire-truncate.server.ts): true when the
       * serialized copy of this message capped over-size tool output —
       * the persisted/in-memory transcript is never touched. The Tool
       * card offers "show full output", which fetches the untruncated
       * message from /api/sessions/:id/message. Absent = full copy.
       */
      outputTruncated?: boolean;
      /** Bytes dropped by the wire cap (informational, for the
       * affordance's "(N KB)" label). Only present with
       * outputTruncated. */
      truncatedBytes?: number;
      /** Answer-pairing anchor (see kind:"text" replyTo). */
      replyTo?: string;
      at: number;
    }
  | {
      id: string;
      role: "agent";
      kind: "plan";
      entries: Array<{
        content: string;
        priority?: "high" | "medium" | "low";
        status?: "pending" | "in_progress" | "completed";
      }>;
      /** Answer-pairing anchor (see kind:"text" replyTo). */
      replyTo?: string;
      at: number;
    }
  | {
      id: string;
      role: "system";
      kind: "info" | "error";
      text: string;
      /** Answer-pairing anchor (see kind:"text" replyTo). */
      replyTo?: string;
      at: number;
    }
  | {
      // Internal control message. The handler in chat.tsx updates state
      // but never renders this to the user.
      id: string;
      role: "system";
      kind: "busy";
      busy: boolean;
      at: number;
    }
  | {
      // Out-of-band update from the agent that isn't part of the
      // transcript. The server emits these when the agent advertises
      // a new model/mode/command list, switches the active model or
      // mode, or reports a change in the prompt-queue depth. The
      // chat intercepts them to keep its local state in sync without
      // round-tripping through the loader.
      id: string;
      role: "system";
      kind: "control";
      control: ControlUpdate;
      at: number;
    };

/** Discriminated payload of a `kind: "control"` system message. */
export type ControlUpdate =
  | { type: "currentMode"; modeId: string }
  | { type: "currentModel"; modelId: string }
  | { type: "availableCommands"; commands: SlashCommand[] }
  | { type: "availableModels"; models: AvailableModel[] }
  | { type: "availableModes"; modes: AvailableMode[] }
  | { type: "queueDepth"; depth: number }
  /**
   * The server rebuilt this session's transcript from agent
   * truth (agent leg dropped and healed). Live tabs should
   * reconnect their stream and re-snapshot — no payload.
   */
  | { type: "resync" };

/** A folder in the sidebar. */
export interface FolderSummary {
  path: string;
  agentName?: string;
  agentUrl: string;
  registeredAt: number;
  /**
   * The supervisor preset this agent's command comes from
   * (undefined for one-shot `acp-spawn` agents — no preset, no
   * switch). Names only: the raw commands and the supervisor
   * proxy token stay server-side in the session manager.
   */
  preset?: string;
  /** The supervisor catalog's other preset names — fence-picker options. */
  presetOptions?: string[];
  /** Agent-leg liveness: `degraded` while heartbeats are failing. */
  status: "ok" | "degraded";
  /** Role flag (conductor / digest agents — most folders carry none). */
  role?: AgentRole;
  /** Epoch ms of the last successful heartbeat ping. */
  lastSeenAt: number;
  /**
   * Whether this agent accepts image content blocks in
   * `session/prompt` (ACP `promptCapabilities.image`, advertised
   * at initialize). Gates the composer's paperclip and the share
   * sheet's per-folder affordance — agents that can't take
   * images never show the option.
   */
  image: boolean;
  sessions: SessionSummary[];
  /**
   * Cheap diff summary for the worktree: how many files
   * changed vs the auto-detected base branch, plus the
   * insertion / deletion totals. `undefined` when the folder
   * isn't a git repo, or no obvious base branch (main /
   * master / develop / trunk) could be located. The root
   * view renders a `+N -M` pill from this; the diff tab uses
   * the heavier `/api/folder-diff` payload instead.
   */
  diffSummary?: DiffSummary;
}

/**
 * A line of a diff. Mirrors the shape the `Message` component
 * already uses for inline edit previews, so we can share the
 * renderer between the chat and the diff tab.
 */
export interface DiffLine {
  kind: "add" | "del" | "ctx";
  text: string;
}

/** A `@@` hunk header plus its body lines. */
export interface DiffHunk {
  header: string;
  lines: DiffLine[];
}

/**
 * One file in the diff. `oldPath` is set for renames; for
 * every other status it's omitted. `truncated: true` means
 * the body was clipped because it exceeded the diff size
 * cap — the file list is still accurate.
 */
export interface DiffFile {
  path: string;
  oldPath?: string;
  status:
    | "added"
    | "modified"
    | "deleted"
    | "renamed"
    | "copied"
    | "typechange"
    | "untracked";
  truncated?: boolean;
  additions: number;
  deletions: number;
  hunks: DiffHunk[];
}

/**
 * Cheap counts used in the folder list and folder header. The
 * diff tab uses the heavier `DiffResult` payload instead.
 */
export interface DiffSummary {
  /** The resolved base ref, e.g. "main" or "origin/main". */
  base: string;
  /** True when the base is a local branch; false for a remote ref. */
  baseLocal: boolean;
  files: number;
  additions: number;
  deletions: number;
  /**
   * Number of untracked files. They're already included in
   * `files`; this is broken out so the UI can render a
   * "+3 untracked" suffix.
   */
  untracked: number;
}

/**
 * One pinned entry on a folder's Info board (docs/folder-info.md).
 * Written by the worktree's agent over the voir MCP server
 * (tools `set_info`/`clear_info`) or by machines over POST
 * /api/folder-info — read by the Info tab and GET /api/folder-info.
 * Folder-scoped on purpose: test envs and work state are
 * worktree truth, so the board outlives every session in
 * the folder. `key` is the upsert identity; `at`/`by` carry
 * provenance (several sessions share one board).
 */
export type FolderInfoKind = "link" | "state" | "note";

export interface FolderInfoEntry {
  /** Upsert identity — a short slug, e.g. "test-env". */
  key: string;
  kind: FolderInfoKind;
  /** Row title, e.g. "Test env". */
  label: string;
  /** Row body: the URL, the state word, or the note text. */
  value: string;
  /** Tappable href for links (kind="link" renders it when set). */
  url?: string;
  /** Epoch ms of the last write to this key. */
  at: number;
  /** Free-text provenance — who/what pinned it ("pi · auth bugfix"). */
  by?: string;
}

/**
 * Voir's own label for a session (docs/session-status.md).
 * Agent truth (`session/list`) carries nothing of the sort,
 * so this lives in voir's overlay store
 * (`session-status.server.ts`) and never travels to the
 * agent. `undefined` = the pile — the default, never written.
 * `active` and `archived` are exclusive by construction
 * (setting either clears the other).
 */
export type SessionStatus = "active" | "archived";

/**
 * Live, derived state of a session — "where is the ball"
 * (see `activityOf` in sessions.server.ts). Never persisted;
 * best-effort from SessionManager's in-memory truth:
 *
 *   working   a turn is in flight
 *   waiting   turn done, the agent waits for you
 *   fresh     created, never prompted
 *   idle      a stub — voir knows only agent truth (title,
 *             updatedAt); no live claim is made
 *   offline   the agent leg is degraded (heartbeat failing)
 */
export type ActivityState =
  | "working"
  | "waiting"
  | "fresh"
  | "idle"
  | "offline";

/**
 * One row of the "Working on" snapshot — GET /api/session-status
 * and the root loader's `active` seed. Sorted by `state`
 * (working → waiting → fresh → idle → offline), then recency.
 */
export interface ActivityRow {
  folder: string;
  agentName?: string;
  sessionId: string;
  title?: string;
  state: ActivityState;
  /** Prompts pi has queued for delivery between turns (>0 only while working). */
  queued: number;
  /** `at` of the last message, else the agent-side updatedAt proxy. */
  lastActivityAt: number;
}

export interface SessionSummary {
  id: string;
  title?: string;
  createdAt: number;
  messageCount: number;
  /** Voir's overlay label; `undefined` = the pile. */
  status?: SessionStatus;
}

export interface SlashCommand {
  name: string;
  description: string;
  /** Hint shown as a placeholder in the composer. */
  inputHint?: string;
}

// -----------------------------------------------------------------------
// Conductor mode (docs/conductor.md)
// -----------------------------------------------------------------------

/**
 * One row of the conductor's fleet board — a session the
 * conductor dispatched to and still owns (waiting for its
 * result, or watching its follow-up work). Served by
 * GET /api/orchestration; live state derived voir-side.
 */
export interface FleetRow {
  sessionId: string;
  /** Absolute worktree path of the worker session. */
  folder: string;
  title?: string;
  /** The topic the conductor dispatched under (its handle). */
  topic: string;
  /** Derived live state — same vocabulary as "Working on". */
  state: ActivityState;
  queued: number;
  lastActivityAt: number;
  /** How many relay seeds this worker has produced so far. */
  relays: number;
  /**
   * Blocked on the user (docs/conductor.md — the distinct state
   * `waiting` deliberately doesn't encode): a pending ask_user with
   * no human answer yet, or the worker's final message explicitly
   * naming Bjørn as what it's waiting for. Purely derived from the
   * session transcript on every fleet poll — a human turn on the
   * worker session clears it; nothing is stored.
   */
  blockedOnUser?: { what: string; at: number };
  /**
   * The session lifecycle (docs/conductor.md — worker list): what
   * the list sorts and folds by, with the ready lane's evidence.
   * Absent = active-by-default (never dispatched, or dispatch
   * stamped before the lifecycle landed).
   */
  lifecycle?: LifecycleInfo;
}

export interface LifecycleInfo {
  state: "active" | "waiting" | "parked" | "ready" | "archived";
  at: number;
  reason?: string;
  evidence?: {
    tests?: string;
    verified?: string;
    delivered?: string;
  };
}

/**
 * The conductor's entry-point state (docs/conductor.md) — what the
 * ☰ menu, the home view and the session lists render so /c is one
 * tap from anywhere. `running: false` means no role-flagged agent
 * is registered: the row stays (dimmed) and leads to the setup
 * card, because hiding it made the feature invisible to anyone
 * who had not set it up yet.
 */
export type ConductorLink =
  | { running: false }
  | { running: true; path: string; agent?: string };

/**
 * The conductor agent's orchestration state for one flagged
 * folder. `frozen` halts new dispatches server-side; `autopilot`
 * off makes dispatch propose instead of act.
 */
export interface ConductorInfo {
  folder: string;
  agentName?: string;
  frozen: boolean;
  autopilot: boolean;
}
