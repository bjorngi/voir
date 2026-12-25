/**
 * The folder's Info board (docs/folder-info.md) — the "Info" tab
 * next to Chat, Files and Changes.
 *
 * Quick information the worktree's agent pinned via voir's MCP
 * server (tools set_info/clear_info) or machines pinned via POST
 * /api/folder-info: links to test/preview environments,
 * dashboards and PRs, current test/deploy state, working notes.
 *
 * Folder-scoped on purpose — the board is worktree truth, shared
 * by every session in the folder and persistent across them; that
 * is the whole point of the surface. The reader is the user; the
 * writers are the agent (when it sees fit) and machine lanes.
 * Rows carry provenance (by · timeAgo) because several sessions
 * share one board.
 *
 * Read-only here: no add/edit/clear affordances in v1 — the agent
 * owns the board, and a hand-edited row would just be stale the
 * next time the agent upserts the same key.
 */
import { useEffect, useState } from "react";
import type { ReactElement } from "react";
import { shortPath, timeAgo } from "~/lib/format";
import { useFolderInfo } from "~/lib/hooks";
import type { FolderInfoEntry, FolderInfoKind } from "~/lib/chat-types";
import type { ChatLoaderData } from "~/routes/chat";

type InfoData = Extract<ChatLoaderData, { k: "info" }>;

const KIND_ICON: Record<FolderInfoKind, ReactElement> = {
  link: (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
      <polyline points="15 3 21 3 21 9" />
      <line x1="10" y1="14" x2="21" y2="3" />
    </svg>
  ),
  state: (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <polyline points="22 12 18 12 15 21 9 3 6 12 2 12" />
    </svg>
  ),
  note: (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <line x1="4" y1="21" x2="4" y2="14" />
      <line x1="4" y1="10" x2="4" y2="3" />
      <line x1="12" y1="21" x2="12" y2="12" />
      <line x1="12" y1="8" x2="12" y2="3" />
      <line x1="20" y1="21" x2="20" y2="16" />
      <line x1="20" y1="12" x2="20" y2="3" />
      <line x1="1" y1="14" x2="7" y2="14" />
      <line x1="9" y1="8" x2="15" y2="8" />
      <line x1="17" y1="16" x2="23" y2="16" />
    </svg>
  ),
};

function EntryRow({ entry }: { entry: FolderInfoEntry }) {
  const where = [entry.by, timeAgo(entry.at)].filter(Boolean).join(" · ");
  return (
    <li className="px-4 py-3 active:bg-neutral-900">
      <div className="flex items-start gap-3">
        <span
          aria-hidden
          title={entry.kind}
          className="mt-0.5 shrink-0 text-neutral-500"
        >
          {KIND_ICON[entry.kind]}
        </span>
        <div className="min-w-0 flex-1">
          <div className="text-[13px] text-neutral-200">{entry.label}</div>
          {entry.kind === "link" && (entry.url ?? entry.value).startsWith("http") ? (
            <a
              href={entry.url ?? entry.value}
              target="_blank"
              rel="noreferrer"
              className="mt-0.5 block truncate font-mono text-[11px] text-blue-400 active:text-blue-300"
            >
              {entry.value}
            </a>
          ) : (
            <div
              className={
                "mt-0.5 " +
                (entry.kind === "state"
                  ? "font-mono text-[12px] text-amber-300"
                  : "text-[12px] text-neutral-400")
              }
            >
              {entry.value}
            </div>
          )}
          {where && (
            <div className="mt-1 font-mono text-[10px] text-neutral-600">
              {where}
            </div>
          )}
        </div>
      </div>
    </li>
  );
}

export function InfoView({ data }: { data: InfoData }) {
  const folder = data.folder.path;
  // Seeded by the loader (server-rendered first paint), then
  // polled while the tab is open and visible — the agent pins
  // "when it sees fit", often mid-turn while the user watches.
  const entries = useFolderInfo(folder, data.entries);

  return (
    <div className="scrollbar-hide h-full overflow-y-auto">
      <div className="px-4 pb-1 pt-3 font-mono text-[10px] uppercase tracking-wide text-neutral-600">
        Info board · {shortPath(folder)} · survives sessions
      </div>
      {entries.length === 0 ? (
        <div className="px-4 py-8 text-center text-[13px] text-neutral-500">
          Nothing pinned yet. Links, state and notes the agent pins to
          this worktree — test envs, deploy state — appear here and
          stay across sessions.
        </div>
      ) : (
        <ul>
          {entries.map((e) => (
            <EntryRow key={e.key} entry={e} />
          ))}
        </ul>
      )}
    </div>
  );
}
