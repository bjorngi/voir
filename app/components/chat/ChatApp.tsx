/**
 * The app shell: header + (optional) tab bar + main view + picker overlay.
 * Renders one of five sub-views based on the loader data:
 * folders tree, sessions list, chat, changes, files, or the
 * folder's Info board.
 */
import { useEffect, useState } from "react";
import type { ChatLoaderData } from "~/routes/chat";
import { folderUrl, sessionUrl } from "~/lib/urls";
import { shortPath } from "~/lib/format";
import { postSessionStatus, useSessionStatus } from "~/lib/hooks";
import type {
  ActivityRow,
  ConductorInfo,
  FleetRow,
  FolderSummary,
  SessionStatus,
  SessionSummary,
} from "~/lib/chat-types";
import { useSpeechSynthesis } from "~/lib/use-tts";
import { usePush } from "~/lib/use-push";
import { WorkingOnSection } from "~/components/ActiveSessions";
import { FolderTree } from "~/components/FolderTree";
import { Picker } from "~/components/Picker";
import { ShareSheet } from "~/components/ShareSheet";
import { SessionDebugButton } from "~/components/SessionDebugButton";
import { ChangesView } from "~/components/ChangesView";
import { FileExplorer } from "~/components/FileExplorer";
import { InfoView } from "~/components/InfoView";
import { ChatView } from "./ChatView";
import { FleetBoard } from "./FleetBoard";
import { ShowBarButton, TopBar, type ChangesBadge } from "./TopBar";
import type { ConnState } from "./ChatView";

export function ChatApp({
  data,
  conductor,
}: {
  data: ChatLoaderData;
  /** The /c surface's fleet board payload (docs/conductor.md).
   *  Present only when the conductor route rendered this shell —
   *  a prop, not a field sniffed off the loader union, so the
   *  classic chat payload stays exactly what it was. */
  conductor?: ConductorInfo & { fleet: FleetRow[] };
}) {
  const [pickerOpen, setPickerOpen] = useState(false);
  // Voice conversation mode: the mode flag lives here (the Header
  // renders the toggle), the actual machine lives in ChatView.
  const [voiceActive, setVoiceActive] = useState(false);
  // Mic capability — post-mount like the tts/mic detection, so SSR
  // and hydration agree (the Voice button appears when capable).
  const [voiceSupported, setVoiceSupported] = useState(false);
  useEffect(() => {
    setVoiceSupported(
      !!navigator.mediaDevices?.getUserMedia &&
        typeof WebSocket !== "undefined",
    );
  }, []);

  // Chrome can be collapsed entirely: on a phone in landscape the bar
  // is 40px out of ~400, and sometimes the conversation is what matters.
  // Persisted so the choice survives a reload (the PWA is reloaded
  // often); read post-mount so SSR and hydration agree.
  // Agent-stream state, reported up by ChatView so the bar's status dot
  // can carry it (it used to be a full-width banner over the transcript).
  const [conn, setConn] = useState<ConnState | null>(null);
  // Model sheet is owned here: its trigger is the top bar's model chip.
  const [sheetOpen, setSheetOpen] = useState(false);
  const [modelLabel, setModelLabel] = useState<string | null>(null);

  // Leaving the conversation closes its sheet: a modal that outlives the
  // session it belongs to is a trap.
  useEffect(() => {
    setSheetOpen(false);
  }, [data.k]);

  const [barHidden, setBarHidden] = useState(false);
  useEffect(() => {
    try {
      setBarHidden(localStorage.getItem("voir:topbar-hidden") === "1");
    } catch {}
  }, []);
  // The on-screen keyboard is the tightest space this app ever has: it
  // can take half the short axis. While it is up, the bar steps aside
  // (unless the user already hid it), and comes back on blur. Heuristic:
  // the visual viewport losing >150px to the layout viewport means a
  // keyboard, not a URL-bar collapse.
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const check = () => {
      setKeyboardOpen(window.innerHeight - vv.height > 150);
    };
    check();
    vv.addEventListener("resize", check);
    return () => vv.removeEventListener("resize", check);
  }, []);

  const setBar = (hidden: boolean) => {
    setBarHidden(hidden);
    try {
      localStorage.setItem("voir:topbar-hidden", hidden ? "1" : "0");
    } catch {}
  };

  // Spoken replies: voice mode narrates via the ChatView — the
  // engine (one hook instance) lives here, the speaking lives in
  // the chat view. The header shows no toggle; narration is a
  // voice-mode concern.
  const tts = useSpeechSynthesis();
  // Push notifications: app-level like tts. The bell shows on every
  // view once the probe settles (capable + VAPID configured).
  const push = usePush();
  // The "Working on" shortlist (docs/session-status.md): seeded
  // by the root loader so the dashboard's first paint is
  // server-rendered, then polled live. Both the root view and
  // the picker consume it — the picker is the fast-switch
  // surface, available from every view.
  const { rows: activeRows, unstar } = useSessionStatus(
    data.k === "folders" ? data.active : undefined,
  );

  // Share-target landing (see share.server.ts): the service
  // worker redirects an OS share to /?shared=<id>; while the
  // param is present, the ShareSheet overlay offers the pick
  // of target chats. Dismissing strips the param — the staged
  // share stays server-side, picking navigates to the chat
  // which consumes it once.
  const [sharedId, setSharedId] = useState<string | null>(null);
  useEffect(() => {
    try {
      setSharedId(new URL(window.location.href).searchParams.get("shared"));
    } catch {}
  }, []);
  const dismissShare = () => {
    setSharedId(null);
    try {
      const url = new URL(window.location.href);
      if (url.searchParams.has("shared")) {
        url.searchParams.delete("shared");
        history.replaceState(history.state, "", url);
      }
    } catch {}
  };

  // The tab bar lives between the header and the body for
  // chat, files, changes and info. Sessions-list and root views don't
  // have one — a tab bar on the root would be misleading (the
  // tabs are per-folder).
  const showTabs =
    data.k === "chat" || data.k === "changes" || data.k === "files" || data.k === "info";
  // One bar carries the context: which conversation you are in, and on
  // wide screens the folder it lives in. List views fall back to the
  // folder's short path.
  const label =
    data.k === "folders"
      ? "Folders"
      : data.k === "chat"
          ? (data.session.title ?? "Chat")
          : shortPath(data.folder.path);
  const contextTitle =
    data.k === "folders" ? undefined : shortPath(data.folder.path);
  const busy = data.k === "chat" ? data.session.busy : undefined;

  const changesBadge: ChangesBadge | undefined =
    data.k === "chat" || data.k === "files" || data.k === "info"
      ? data.folder.diffSummary
        ? {
            additions: data.folder.diffSummary.additions,
            deletions: data.folder.diffSummary.deletions,
            files: data.folder.diffSummary.files,
          }
        : undefined
      : data.k === "changes"
        ? data.diff.ok
          ? {
              additions: data.diff.summary.additions,
              deletions: data.diff.summary.deletions,
              files: data.diff.summary.files,
            }
          : undefined
        : undefined;

  // Whether the folder's Info board carries entries (the Info
  // tab's blue dot). Known on the info view (its loader read the
  // board) and on chat (stamped alongside the session data) —
  // refreshed per navigation; the Info view itself polls live.
  const hasInfo =
    data.k === "info"
      ? data.entries.length > 0
      : data.k === "chat"
        ? data.hasInfo
        : undefined;

  return (
    <div className="relative flex h-full flex-col bg-neutral-950">
      {barHidden || keyboardOpen ? (
        <ShowBarButton onClick={() => setBar(false)} busy={busy} />
      ) : (
      <TopBar
        label={label}
        title={contextTitle}
        busy={busy}
        conn={conn}
        home={data.k !== "folders"}
        menuOpen={pickerOpen}
        onMenu={() => setPickerOpen((v) => !v)}
        onHide={() => setBar(true)}
        agent={data.k === "folders" ? undefined : data.folder.agentName}
        model={
          data.k === "chat" && modelLabel
            ? { label: modelLabel, onOpen: () => setSheetOpen(true) }
            : undefined
        }
        star={
          data.k === "chat"
            ? {
                status: data.session.status,
                folder: data.folder.path,
                sessionId: data.session.id,
              }
            : undefined
        }
        voice={
          data.k === "chat"
            ? {
                active: voiceActive,
                enabled: voiceSupported,
                onToggle: () => setVoiceActive((v) => !v),
              }
            : undefined
        }
        push={{ state: push.state, onToggle: push.toggle }}
        tabs={
          showTabs
            ? {
                folder: data.folder.path,
                activeSessionId:
                  data.k === "chat" ? data.session.id : data.fromSessionId,
                active:
                  data.k === "chat"
                    ? "chat"
                    : data.k === "files"
                      ? "files"
                      : data.k === "info"
                        ? "info"
                        : "changes",
                changesBadge,
                hasInfo,
              }
            : undefined
        }
      />
      )}
      <main className="relative min-h-0 flex-1">
        {data.k === "folders" && (
          <FoldersView
            data={data}
            activeRows={activeRows}
            onUnstar={unstar}
            onPick={() => setPickerOpen(false)}
          />
        )}
        {data.k === "sessions" && (
          <SessionsView
            data={data}
            conductor={data.conductor}
            onPick={() => setPickerOpen(false)}
          />
        )}
        {data.k === "chat" && conductor && (
          // /c (docs/conductor.md): the fleet board rides above the
          // same ChatView the classic route renders.
          <div className="flex h-full min-h-0 flex-col">
            <FleetBoard seed={conductor} />
            <div className="min-h-0 flex-1">
              <ChatView
                data={data}
                onConnection={setConn}
                sheetOpen={sheetOpen}
                onSheetOpenChange={setSheetOpen}
                onModelLabel={setModelLabel}
                tts={tts}
                voiceActive={voiceActive}
                onVoiceActiveChange={setVoiceActive}
              />
            </div>
          </div>
        )}
        {data.k === "chat" && !conductor && (
          <ChatView
            data={data}
            onConnection={setConn}
            sheetOpen={sheetOpen}
            onSheetOpenChange={setSheetOpen}
            onModelLabel={setModelLabel}
            tts={tts}
            voiceActive={voiceActive}
            onVoiceActiveChange={setVoiceActive}
          />
        )}
        {data.k === "changes" && (
          <ChangesView
            folder={data.folder.path}
            diff={data.diff}
            snapshots={data.snapshots}
          />
        )}
        {data.k === "files" && <FileExplorer data={data} />}
        {data.k === "info" && <InfoView data={data} />}

        {pickerOpen && (
          <Picker active={activeRows} onClose={() => setPickerOpen(false)} />
        )}

        {sharedId && (
          <ShareSheet
            id={sharedId}
            activeRows={activeRows}
            folders={data.folders ?? []}
            onClose={dismissShare}
          />
        )}
      </main>
    </div>
  );
}

// -----------------------------------------------------------------------
// Sub-views
// -----------------------------------------------------------------------

/** How much the view had to render — the x-axis that makes a timing
 *  series readable ("open home" is slow at 40 folders, fine at 4). */
function viewSize(data: ChatLoaderData): number {
  if (data.k === "folders") return data.tree.length;
  if (data.k === "sessions") return data.sessions.length;
  return 0;
}

function FoldersView({
  data,
  activeRows,
  onUnstar,
  onPick,
}: {
  data: Extract<ChatLoaderData, { k: "folders" }>;
  activeRows: ActivityRow[];
  onUnstar: (row: ActivityRow) => void;
  onPick: () => void;
}) {
  // The dashboard (docs/session-status.md): the curated
  // shortlist leads, the pile follows. Rows carry a ✕ (unstar,
  // the only manual cleanup act); the live state pill is the
  // "where is the ball" answer.
  return (
    <div className="scrollbar-hide h-full overflow-y-auto">
      {data.conductor && <ConductorRow info={data.conductor} onPick={onPick} />}
      <WorkingOnSection
        rows={activeRows}
        onUnstar={onUnstar}
        empty="Nothing active — star a chat to track it here, or start a new one."
      />
      <ul>
        {data.tree.map(({ folder, sessions }) => (
          <FolderTree
            key={folder.path}
            folder={folder}
            sessions={sessions}
            onPick={onPick}
          />
        ))}
      </ul>
    </div>
  );
}

/**
 * The conductor entry (docs/conductor.md): one row above the
 * shortlist when a role-flagged agent is registered. The conductor
 * is a single long-lived chat, so it is not a "Working on" row —
 * it is a destination.
 */
function ConductorRow({
  info,
  onPick,
}: {
  info: { folder: string; agentName?: string };
  onPick: () => void;
}) {
  return (
    <section aria-label="Conductor" className="border-b border-neutral-800">
      <a
        href="/c"
        onClick={onPick}
        data-testid="conductor-link"
        className="flex items-baseline gap-2 px-4 py-3 active:bg-neutral-900"
      >
        <span className="font-mono text-[11px] uppercase tracking-widest text-emerald-400">
          conductor
        </span>
        <span className="min-w-0 flex-1 truncate text-sm text-neutral-100">
          Everything, in one chat
        </span>
        <span className="shrink-0 font-mono text-[10px] text-neutral-600">
          {info.agentName ?? "default"}
        </span>
      </a>
    </section>
  );
}

function SessionsView({
  data,
  conductor,
  onPick,
}: {
  data: Extract<ChatLoaderData, { k: "sessions" }>;
  /** The /c destination, pinned above the list (docs/conductor.md). */
  conductor: { folder: string; agentName?: string } | null;
  onPick: () => void;
}) {
  // Status overrides from the archive buttons: applied over the
  // loader data so toggles are instant (no reload); the POST
  // updates the store, and the next navigation re-stamps from
  // it. Same optimistic spirit as the star and the ✕.
  const [overrides, setOverrides] = useState<
    Record<string, SessionStatus | "none">
  >({});
  // Perceived load time per view, measured from navigation start to the
  // first paint after the view's data rendered. `view` is the loader's
  // discriminator (folders | sessions | chat | files | changes).
  const view = data.k;
  useEffect(() => {
    const id = requestAnimationFrame(() => {
      void import("~/faro").then(({ measureView }) =>
        // Sizes are what make the timing interpretable: the same
        // milliseconds mean different things at 5 folders and 500.
        measureView(view, { size: String(viewSize(data)) }),
      );
    });
    return () => cancelAnimationFrame(id);
  }, [view, data]);

  // "Show archived" is per-view ephemeral state (docs/
  // session-status.md): hidden must be the honest default on
  // every visit, so it is component state, not a query param.
  const [showArchived, setShowArchived] = useState(false);

  const statusOf = (s: SessionSummary): SessionStatus | undefined => {
    const o = overrides[s.id];
    if (o !== undefined) return o === "none" ? undefined : o;
    return s.status;
  };
  const archivedCount = data.sessions.filter(
    (s) => statusOf(s) === "archived",
  ).length;
  const rows = data.sessions
    .map((s) => ({ s, status: statusOf(s) }))
    .filter((r) => showArchived || r.status !== "archived");

  const toggleArchive = (s: SessionSummary) => {
    const next = statusOf(s) === "archived" ? "none" : "archived";
    setOverrides((o) => ({ ...o, [s.id]: next }));
    postSessionStatus(data.folder.path, s.id, next);
  };

  return (
    <ul className="scrollbar-hide h-full overflow-y-auto">
      {conductor && (
        <li>
          <ConductorRow info={conductor} onPick={onPick} />
        </li>
      )}
      <li>
        <NewSessionAction folder={data.folder.path} />
      </li>
      {archivedCount > 0 && (
        <li>
          <button
            type="button"
            onClick={() => setShowArchived((v) => !v)}
            className="block w-full px-4 py-2 text-left text-xs text-neutral-500 active:bg-neutral-900"
          >
            {showArchived
              ? "Hide archived"
              : `Show archived (${archivedCount})`}
          </button>
        </li>
      )}
      {rows.map(({ s, status }) => (
        <li key={s.id} className="relative">
          <a
            href={sessionUrl(data.folder.path, s.id)}
            onClick={onPick}
            className={
              "block px-4 py-3 pr-20 text-sm active:bg-neutral-900 " +
              (status === "archived" ? "text-neutral-500" : "text-neutral-200")
            }
          >
            {status === "active" && (
              <span
                title="Active — in Working on"
                className="mr-1.5 inline-block h-1.5 w-1.5 rounded-full bg-blue-400 align-middle"
              />
            )}
            {status === "archived" && (
              <span className="mr-1.5 rounded border border-neutral-800 px-1 py-0.5 align-middle font-mono text-[10px] text-neutral-600">
                archived
              </span>
            )}
            {s.title ?? s.id.slice(0, 8)}
          </a>
          <SessionArchiveButton
            archived={status === "archived"}
            onToggle={() => toggleArchive(s)}
          />
          <SessionDebugButton session={s} folder={data.folder} />
        </li>
      ))}
    </ul>
  );
}

/**
 * The archive/unarchive row action (docs/session-status.md):
 * putting a session away is a list-scanning act, so it lives
 * on the row, next to the SessionDebugButton it mirrors
 * (absolute overlay; the row reserves pr-20 for the two).
 */
function SessionArchiveButton({
  archived,
  onToggle,
}: {
  archived: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onToggle();
      }}
      aria-label={archived ? "Unarchive" : "Archive"}
      title={
        archived
          ? "Unarchive — back to the list"
          : "Archive — hide from lists"
      }
      className={
        "absolute right-9 top-1/2 z-10 inline-flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded active:bg-neutral-800 " +
        (archived ? "text-neutral-400" : "text-neutral-600")
      }
    >
      <svg
        width="14"
        height="14"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <polyline points="21 8 21 21 3 21 3 8" />
        <rect x="1" y="3" width="22" height="5" rx="1" />
        <line x1="10" y1="12" x2="14" y2="12" />
      </svg>
    </button>
  );
}

function NewSessionAction({ folder }: { folder: string }) {
  return (
    <form method="post" action={folderUrl(folder)}>
      <input type="hidden" name="intent" value="new" />
      <button
        type="submit"
        className="block w-full px-4 py-3 text-left text-sm font-medium text-blue-400 active:bg-neutral-900"
      >
        + New chat
      </button>
    </form>
  );
}


/**
 * /c with no role-flagged agent registered (docs/conductor.md): the
 * recipe instead of a dead end — how to launch a conductor. Rendered
 * by the conductor route itself, so the classic shell never carries
 * this state.
 */
export function ConductorEmpty() {
  return (
    <div className="scrollbar-hide h-full overflow-y-auto">
      <div
        className="mx-auto max-w-2xl px-6 py-10"
        data-testid="conductor-empty"
      >
        <h1 className="text-lg font-semibold text-neutral-100">Conductor</h1>
        <p className="mt-2 text-[14px] leading-relaxed text-neutral-400">
          One chat that orchestrates the others — dispatch work to sessions,
          get results relayed back, never wait. To enable it, register an agent
          with the conductor role:
        </p>
        <pre className="mt-3 overflow-x-auto border border-neutral-800 bg-neutral-900 p-3 font-mono text-[12px] text-neutral-300">
          {"cd /path/to/conductor-worktree\nacp-spawn --agent pi-acp --name conductor --ui <UI_URL> --conductor"}
        </pre>
        <p className="mt-2 text-[12px] text-neutral-600">
          {
            "(or: voir-supervisor add <dir> --preset <p> --role conductor). Set VOIR_ORCHESTRATOR_TOKEN in the repo .env, then reload this page."
          }
        </p>
        <p className="mt-6 text-[13px] text-neutral-500">
          <a href="/" className="text-blue-400 underline underline-offset-2">
            ← back to your folders
          </a>
        </p>
      </div>
    </div>
  );
}
