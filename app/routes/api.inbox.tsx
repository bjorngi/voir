import type { Route } from "./+types/api.inbox";
import { sendPush } from "~/lib/push.server";
import { sessionManager } from "~/lib/sessions.server";
import { sessionUrl } from "~/lib/urls";

/**
 * Machine-initiated conversations (docs/two-way.md, Mode 1).
 *
 *   POST /api/inbox        (auth: X-Voir-Token: $VOIR_INBOX_TOKEN)
 *   {
 *     "folder":  "/home/bjorn/code/infra",   // must be a registered folder
 *     "prompt":  "Summarize today's report.", // first user turn
 *     "from":    "cron/backup-check",        // optional origin marker
 *     "title":   "backup check",             // optional session title
 *     "notify":  "on-settle"                  // on-create | on-settle | both | none
 *   }
 *   → 201 { sessionId, folder, url }
 *
 * voir seeds the conversation through the same path every
 * machine lane uses (sessionManager.seedConversation — the
 * inbox, the conductor's dispatches, the relay loop and the
 * digest pipeline share one create-or-target + seed
 * implementation), with a `[from: …]` provenance marker the user
 * and the agent both see.
 *
 * Push policy (docs/conductor.md — push policy):
 *   - "on-create" pushes immediately (watch the turn stream).
 *   - The reply-at-settle push is GENERALIZED (sessions.server:
 *     every un-muted turn pushes its reply when nobody is
 *     watching the stream), so "on-settle"/"both" need no
 *     per-lane watcher here — and every human conversation in
 *     classic voir gets it too.
 *   - "none" marks the input muted: silent lane (the alert
 *     bridge's quiet-hours warnings), no push either way.
 */

const NOTIFY_MODES = ["on-create", "on-settle", "both", "none"] as const;
type NotifyMode = (typeof NOTIFY_MODES)[number];

const EXCERPT_LEN = 140;

export async function action({ request }: Route.ActionArgs) {
  if (request.method !== "POST") {
    return Response.json({ error: "Method not allowed" }, { status: 405 });
  }

  const token = process.env.VOIR_INBOX_TOKEN;
  if (!token) {
    return Response.json(
      { error: "Inbox disabled: VOIR_INBOX_TOKEN is not set" },
      { status: 503 },
    );
  }
  if (request.headers.get("x-voir-token") !== token) {
    return Response.json({ error: "Invalid token" }, { status: 401 });
  }

  let body: {
    folder?: unknown;
    prompt?: unknown;
    title?: unknown;
    from?: unknown;
    notify?: unknown;
    agent?: unknown;
  };
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const folder = typeof body.folder === "string" ? body.folder : null;
  const prompt = typeof body.prompt === "string" ? body.prompt.trim() : null;
  const agent = typeof body.agent === "string" && body.agent.trim() ? body.agent.trim() : undefined;
  if (!folder || !prompt) {
    return Response.json(
      { error: "Both 'folder' and 'prompt' are required" },
      { status: 400 },
    );
  }

  const notify: NotifyMode =
    typeof body.notify === "string" && (NOTIFY_MODES as readonly string[]).includes(body.notify)
      ? (body.notify as NotifyMode)
      : "on-settle";

  // Optional "agent" disambiguates when a path hosts several
  // agents (same worktree, different engines/sandboxes); without
  // it, a unique agent resolves, and an ambiguous path 404s
  // with the registered names listed.
  const state = sessionManager.getFolder(folder, agent);
  if (!state) {
    const agents = sessionManager
      .listFolders()
      .filter((f) => f.path === folder)
      .map((f) => f.agentName ?? "default")
      .join(", ");
    return Response.json(
      {
        error: agents
          ? `Path hosts several agents (${agents}); pass "agent" to pick one`
          : `Unknown folder ${folder}. Register it first (POST /api/folders).`,
      },
      { status: 404 },
    );
  }

  const title = typeof body.title === "string" ? body.title : undefined;
  const from = typeof body.from === "string" && body.from.trim() ? body.from.trim() : null;

  // Seed through the shared machine lane (sessionManager.
  // seedConversation): fresh session (no sessionId passed), the
  // prompt carries the provenance marker, and the origin decides
  // the push policy — `none` mutes the generalized settle push,
  // every other mode leaves it armed.
  const text = from ? `[from: ${from}] ${prompt}` : prompt;
  const session = await sessionManager.seedConversation({
    folder: state.path,
    agent,
    title,
    prompt: text,
    origin: {
      kind: "seed",
      from: from ?? "inbox",
      // The settle push's subject line (pushSubject): the
      // conversation's title, falling back to the generic line.
      topic: title ?? "conversation update",
      mute: notify === "none",
    },
  });

  const url = sessionUrl(state.path, session.id);

  if (notify === "on-create" || notify === "both") {
    void sendPush({
      title: `Voir — ${title ?? "new conversation"}`,
      body: excerpt(text),
      url,
      tag: `voir:${session.id}`,
      folder: state.path,
      sessionId: session.id,
    }).then((r) => logPush("on-create", r.sent, r.disabled));
  }
  // on-settle: armed globally — the settle push in
  // sessions.server fires when the turn lands (suppressed when a
  // viewer watches, muted when notify=none).

  return Response.json({ sessionId: session.id, folder: state.path, url }, { status: 201 });
}

function excerpt(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > EXCERPT_LEN ? flat.slice(0, EXCERPT_LEN - 1) + "…" : flat;
}

function logPush(mode: string, sent: number, disabled: boolean): void {
  if (disabled) {
    console.warn(`[inbox] push ${mode}: skipped (VOIR_VAPID_* not configured)`);
  } else {
    console.log(`[inbox] push ${mode}: delivered to ${sent} device(s)`);
  }
}
