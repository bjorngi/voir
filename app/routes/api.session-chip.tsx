import type { Route } from "./+types/api.session-chip";
import { sessionManager, activityOf } from "~/lib/sessions.server";
import { sessionUrl } from "~/lib/urls";
import { lifecycleStore } from "~/lib/digests.server";

/**
 * The `voir:s:<sessionId>` chip resolver (docs/conductor.md —
 * the reference chips agents emit in prose, the same seam as
 * `ha:` entity chips):
 *
 *   GET /api/session-chip/:id
 *     → 200 { sessionId, folder, title, state, url }
 *     → 404 { error }   (not held — offline agent, dead session)
 *
 * Read-only single lookup; the chip renders title + live-state
 * dot and deep-links into the session. Session ids are globally
 * unique (UUIDs), so the folder isn't part of the token.
 */
export async function loader({ params }: Route.LoaderArgs) {
  const id = params.id?.trim();
  if (!id) {
    return Response.json({ error: "missing session id" }, { status: 400 });
  }
  const found = sessionManager.lookupAnywhere(id);
  if (!found) {
    return Response.json(
      { error: "session not currently registered with voir" },
      { status: 404 },
    );
  }
  const { state, session } = found;
  const a = activityOf(state, session);
  const life = lifecycleStore.get(state.path, session.id);
  return Response.json({
    sessionId: session.id,
    folder: state.path,
    title: session.title,
    state: a.state,
    queued: a.queued,
    lastActivityAt: a.lastActivityAt,
    lifecycle: life?.state,
    url: sessionUrl(state.path, session.id),
  });
}
