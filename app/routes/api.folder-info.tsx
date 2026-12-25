import type { Route } from "./+types/api.folder-info";
import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";
import {
  folderInfoStore,
  parseInfoEntry,
  KEY_RE,
} from "~/lib/folder-info.server";

/**
 * The folder-info HTTP API (docs/folder-info.md) — the write
 * surface for machines (cron, HA automations, scripts) and the
 * read/poll surface for the Info tab.
 *
 *   GET /api/folder-info?folder=<abs>
 *     → { folder, entries }   the board, freshest first. No
 *       token: same trust as every other GET (the UI reads it).
 *
 *   POST /api/folder-info     (auth: X-Voir-Token: $VOIR_INFO_TOKEN)
 *     { folder, key, kind?, label, value, url?, by? }  → upsert
 *     { folder, clear: true | "<key>" }                 → remove
 *     → { ok: true, count } / { ok: true, entry, count }
 *
 * The AGENT's write path is the MCP server at /mcp (same
 * store, same validation, token from the spawn env) — this
 * route exists so anything that can POST (and knows the
 * master token) can maintain a worktree's board the same way.
 *
 * The folder must be an absolute path that exists on disk — a
 * registered-folder check would couple this route to the ACP
 * bridge and its tests; existence is the honest check for
 * "a worktree this token's operator can see". Boards for
 * unregistered folders are simply unreachable from the UI.
 */

function authError(request: Request): Response | null {
  const token = process.env.VOIR_INFO_TOKEN;
  if (!token) {
    return Response.json(
      { error: "Folder info writes disabled: VOIR_INFO_TOKEN is not set" },
      { status: 503 },
    );
  }
  if (request.headers.get("x-voir-token") !== token) {
    return Response.json({ error: "Invalid token" }, { status: 401 });
  }
  return null;
}

function folderError(folder: unknown): string | null {
  if (typeof folder !== "string" || !folder.trim()) return "folder is required";
  const p = folder.trim();
  if (!isAbsolute(p)) return `folder must be an absolute path, got ${JSON.stringify(p)}`;
  if (!existsSync(p)) return `folder does not exist on this host: ${p}`;
  return null;
}

export async function loader({ request }: Route.LoaderArgs) {
  const url = new URL(request.url);
  const folder = url.searchParams.get("folder");
  const problem = folderError(folder);
  if (problem) return Response.json({ error: problem }, { status: 400 });
  const path = folder!.replace(/\/+$/, "");
  return Response.json({
    folder: path,
    entries: folderInfoStore.getInfo(path),
  });
}

export async function action({ request }: Route.ActionArgs) {
  if (request.method !== "POST") {
    return Response.json({ error: "Method not allowed" }, { status: 405 });
  }
  const denied = authError(request);
  if (denied) return denied;

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const problem = folderError(body.folder);
  if (problem) return Response.json({ error: problem }, { status: 400 });
  const folder = (body.folder as string).trim().replace(/\/+$/, "");

  // Clear: one key, or the whole board.
  if (body.clear !== undefined) {
    if (body.clear === true) {
      const removed = folderInfoStore.clearEntry(folder);
      return Response.json({ ok: true, removed, count: removed });
    }
    if (typeof body.clear === "string" && KEY_RE.test(body.clear)) {
      const removed = folderInfoStore.clearEntry(folder, body.clear);
      return Response.json({ ok: true, removed, count: removed });
    }
    return Response.json(
      { error: 'clear must be true (all) or an entry key' },
      { status: 400 },
    );
  }

  // Upsert.
  const parsed = parseInfoEntry(body);
  if (!parsed.ok) return Response.json({ error: parsed.error }, { status: 400 });
  const entry = folderInfoStore.setEntry(folder, parsed.entry);
  return Response.json({
    ok: true,
    entry,
    count: folderInfoStore.getInfo(folder).length,
  });
}
