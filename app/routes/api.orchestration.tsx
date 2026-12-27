import type { Route } from "./+types/api.orchestration";
import type { ConductorInfo, FleetRow } from "~/lib/chat-types";
import {
  primaryConductor,
  conductorInfo,
  setConductorState,
  fleetRows,
  unown,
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

  return Response.json(snapshot());
}
