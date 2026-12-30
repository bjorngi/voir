import type { Route } from "./+types/api.orchestration";
import type { ConductorInfo, FleetRow } from "~/lib/chat-types";
import {
  primaryConductor,
  conductorInfo,
  setConductorState,
  fleetRows,
  unown,
  ownerArchiveCheck,
  ownerNeedsMore,
  lifecycleOverride,
  archiveReadySweep,
} from "~/lib/orchestrator.server";
import { sessionManager } from "~/lib/sessions.server";

/**
 * The conductor's control surface (docs/conductor.md — the /c
 * skin's board).
 *
 *   GET  /api/orchestration
 *        → { conductor: ConductorInfo | null, fleet: FleetRow[] }
 *
 *   POST /api/orchestration   { folder, frozen?, autopilot?, unown? }
 *        → the fresh GET payload.
 *
 * `frozen` halts new dispatches server-side (running work keeps
 * running — freeze never kills); `autopilot` off makes the
 * conductor's dispatch tool propose instead of act; `unown`
 * releases a worker session from the fleet (the board's ✕).
 *
 * Same-origin UI surface (like /api/session-status): no token —
 * the browser is the caller; the write surface for machines is
 * the MCP server (VOIR_ORCHESTRATOR_TOKEN).
 */

function snapshot(): { conductor: ConductorInfo | null; fleet: FleetRow[] } {
  const state = primaryConductor();
  return {
    conductor: state ? conductorInfo(state.path) : null,
    fleet: fleetRows(),
  };
}

export async function loader(_args: Route.LoaderArgs) {
  return Response.json(snapshot());
}

export async function action({ request }: Route.ActionArgs) {
  if (request.method !== "POST") {
    return Response.json({ error: "Method not allowed" }, { status: 405 });
  }
  let body: {
    folder?: unknown;
    frozen?: unknown;
    autopilot?: unknown;
    unown?: unknown;
    sessionId?: unknown;
    check?: unknown;
    needsMore?: unknown;
    reason?: unknown;
    setState?: unknown;
    bulkArchive?: unknown;
  };
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const folder = typeof body.folder === "string" ? body.folder : null;
  if (!folder) {
    return Response.json({ error: "folder is required" }, { status: 400 });
  }

  if (typeof body.unown === "string" && body.unown) {
    // Resolve the worker folder when the caller only knows the
    // session (rows carry it, but stay forgiving).
    const held = sessionManager.lookupAnywhere(body.unown);
    const workerFolder = held?.state.path ?? folder;
    unown(workerFolder, body.unown);
  }

  const patch: { frozen?: boolean; autopilot?: boolean } = {};
  if (typeof body.frozen === "boolean") patch.frozen = body.frozen;
  if (typeof body.autopilot === "boolean") patch.autopilot = body.autopilot;
  if (patch.frozen !== undefined || patch.autopilot !== undefined) {
    setConductorState(folder, patch);
  }

  // The lifecycle taps (docs/conductor.md — worker list). The
  // session may ride folder+sessionId or be resolved anywhere
  // (chips carry ids only).
  const resolveTarget = (
    id: unknown,
  ): { folder: string; sessionId: string } | null => {
    if (typeof id !== "string" || !id) return null;
    const found =
      sessionManager.lookupAnywhere(id) ??
      sessionManager.lookupSession(folder, id);
    return found
      ? { folder: found.state.path, sessionId: found.session.id }
      : null;
  };
  if (body.check !== undefined) {
    const t = resolveTarget(body.check);
    if (!t) {
      return Response.json({ error: "unknown session" }, { status: 404 });
    }
    if (!ownerArchiveCheck(t.folder, t.sessionId)) {
      return Response.json(
        { error: "only a ready session archives" },
        { status: 409 },
      );
    }
  }
  if (body.needsMore !== undefined) {
    const t = resolveTarget(body.needsMore);
    if (!t) {
      return Response.json({ error: "unknown session" }, { status: 404 });
    }
    ownerNeedsMore(
      t.folder,
      t.sessionId,
      typeof body.reason === "string" && body.reason
        ? `owner: ${body.reason.slice(0, 140)}`
        : undefined,
    );
  }
  if (body.setState !== undefined) {
    const t = resolveTarget(body.sessionId ?? body.needsMore ?? body.check);
    if (!t) {
      return Response.json({ error: "unknown session" }, { status: 404 });
    }
    const st = body.setState as string;
    if (!["active", "waiting", "parked", "ready", "archived"].includes(st)) {
      return Response.json({ error: "bad state" }, { status: 400 });
    }
    lifecycleOverride(
      t.folder,
      t.sessionId,
      st as "active" | "waiting" | "parked" | "ready" | "archived",
    );
  }
  if (body.bulkArchive === true) {
    const n = archiveReadySweep(typeof folder === "string" ? folder : undefined);
    return Response.json({ ...snapshot(), archived: n });
  }

  return Response.json(snapshot());
}
