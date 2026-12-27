import type { Route } from "./+types/conductor";
import type { ConductorInfo, FleetRow, FolderSummary } from "~/lib/chat-types";
import {
  sessionManager,
  folderSummary,
} from "~/lib/sessions.server";
import { sessionStatusStore } from "~/lib/session-status.server";
import { folderInfoStore } from "~/lib/folder-info.server";
import { diffSummary } from "~/lib/diff.server";
import { getShare, type ShareManifest } from "~/lib/share.server";
import {
  primaryConductor,
  conductorInfo,
  fleetRows,
} from "~/lib/orchestrator.server";
import { ChatApp, ConductorEmpty } from "~/components/chat/ChatApp";

/**
 * The conductor surface (docs/conductor.md): `/c` is a SKIN over
 * a normally-registered, role-flagged folder — the same chat
 * machinery, same session store, same deep links — plus the
 * fleet board. No parallel app.
 *
 * Resolution: the most recently registered `role: "conductor"`
 * agent is THE conductor (the launch flag is the only way to
 * become one). The chat it opens is the folder's current
 * session — the conductor chat is long-lived; the loader picks
 * the active session, else the newest, else creates one.
 *
 * The payload is exactly the chat route's chat-variant shape
 * (ChatApp renders it with the same ChatView — composer, model
 * drawer, voice mode all work) plus a `conductor` field that
 * mounts the FleetBoard strip. No conductor registered → a
 * `conductor-empty` state with the recipe.
 *
 * No action needed: the composer posts to the session's own
 * `/f/…/s/<id>` URL (routes/chat.tsx handles it), so sending
 * from /c exercises the exact same path as classic voir.
 */

export type ConductorLoaderData = Extract<
  Awaited<ReturnType<typeof loader>>,
  { k: string }
>;

export async function loader({ request }: Route.LoaderArgs) {
  const url = new URL(request.url);
  const states = sessionManager.listFolders();
  const conductor = primaryConductor();

  // Group the tree the way chat.tsx does (ShareSheet, the one
  // consumer of `folders`, wants per-path rows).
  const byPath = new Map<string, FolderSummary>();
  for (const s of states) {
    const f = { ...folderSummary(s) };
    const existing = byPath.get(f.path);
    if (!existing) {
      byPath.set(f.path, f);
      continue;
    }
    existing.sessions = [...existing.sessions, ...f.sessions].sort(
      (a, b) => b.createdAt - a.createdAt,
    );
    const names = [
      ...new Set([existing.agentName, f.agentName].filter(Boolean) as string[]),
    ];
    existing.agentName = names.length > 0 ? names.join(" · ") : undefined;
  }
  const grouped = Array.from(byPath.values());

  if (!conductor) {
    return {
      k: "conductor-empty" as const,
      folders: grouped,
    };
  }
  const path = conductor.path;

  // Resolve the conductor chat: the folder's active session,
  // else the newest known one (a light list so a fresh voir
  // finds the existing chat), else a new one.
  let targetId = conductor.activeSessionId ?? null;
  if (!targetId) {
    try {
      const sessions = await sessionManager.listSessions(path);
      const best = sessions.find(
        (s) =>
          !s.stub &&
          sessionStatusStore.getStatus(path, s.id) !== "archived",
      );
      targetId = (best ?? sessions[0])?.id ?? null;
    } catch {
      // Agent booting/degraded: fall through to an in-memory or
      // fresh session — the SSE stream keeps retrying either way.
    }
  }
  let found: Awaited<
    ReturnType<typeof sessionManager.findOrLoadSession>
  > = undefined;
  if (targetId) {
    try {
      found = await sessionManager.findOrLoadSession(path, targetId);
    } catch {
      sessionManager.markDegraded(path, "conductor chat load failed");
    }
  }
  let state = found?.state;
  let session = found?.session;
  if (!state || !session) {
    // No resolvable chat (fresh store, agent forgot it): start
    // a new one — /c always has a composer to talk to.
    session = await sessionManager.createSession(path, "Conductor");
    state =
      sessionManager.lookupSession(path, session.id)?.state ?? conductor;
  }

  const sharedId = url.searchParams.get("shared");
  const shared: ShareManifest | undefined = sharedId
    ? getShare(sharedId)
    : undefined;

  const info: ConductorInfo = conductorInfo(path);
  const fleet: FleetRow[] = fleetRows();

  return {
    k: "chat" as const,
    // The ShareSheet's folder list.
    folders: grouped,
    // The conductor folder as the chat's folder (tabs, star,
    // fence picker, voice).
    folder: {
      ...folderSummary(state),
      diffSummary: (await diffSummary(path)) ?? undefined,
    },
    session: {
      id: session.id,
      title: session.title,
      busy: session.busy,
      messages: session.messages,
      queueDepth: session.queueDepth ?? 0,
      status: sessionStatusStore.getStatus(path, session.id),
    },
    hasInfo: folderInfoStore.getInfo(path).length > 0,
    attach: url.searchParams.get("attach") ?? undefined,
    shared,
    imageSupported: state.promptCapabilities?.image === true,
    availableModels: state.availableModels,
    availableModes: state.availableModes,
    currentModelId: state.currentModelId,
    currentModeId: state.currentModeId,
    availableCommands: state.availableCommands,
    preset: state.preset ?? undefined,
    presetOptions: state.presetOptions ?? undefined,
    // The fleet board's seed (docs/conductor.md): ChatApp mounts
    // FleetBoard above the chat when this is present. Kept beside
    // the chat payload (not inside it) so the classic chat shape
    // stays byte-identical.
    board: { ...info, fleet },
  };
}

export default function ConductorPage({
  loaderData,
}: Route.ComponentProps) {
  if (loaderData.k === "conductor-empty") return <ConductorEmpty />;
  const { board, ...data } = loaderData;
  return <ChatApp data={data} conductor={board} />;
}
