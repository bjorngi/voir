import { useEffect, useState } from "react";
import { Link } from "react-router";
import type { ConductorInfo, FleetRow } from "~/lib/chat-types";
import { usePageVisible } from "~/lib/hooks";
import { shortPath } from "~/lib/format";

/**
 * The fleet board (docs/conductor.md — the /c surface): the
 * strip above the conductor chat listing every session the
 * conductor dispatched to and still owns, with its live state
 * dot, plus the two switches — freeze and autopilot.
 *
 * Polls /api/orchestration on a 2.5s cadence while visible
 * (the useSessionStatus pattern: tiny payload, transitions are
 * minutes apart). Rows deep-link into the worker chat; ✕
 * releases ownership (the registry entry is dropped, the
 * worker keeps its transcript).
 */

const POLL_MS = 2500;

function relAge(at: number): string {
  const s = Math.max(0, Math.round((Date.now() - at) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h`;
  return `${Math.round(h / 24)}d`;
}

const DOT: Record<FleetRow["state"], string> = {
  working: "bg-amber-400 animate-pulse",
  waiting: "bg-blue-400",
  fresh: "bg-neutral-500",
  idle: "bg-neutral-500",
  offline: "bg-rose-500",
};

/** The lifecycle tag a row carries (active is silent — the dot). */
const LIFE_TAG: Record<string, { label: string; cls: string } | undefined> = {
  waiting: { label: "waiting", cls: "text-amber-400" },
  ready: {
    label: "awaiting your check",
    cls: "text-emerald-400",
  },
  parked: { label: "parked", cls: "text-neutral-500" },
  active: undefined,
  archived: undefined,
};

/** The ready lane: the worker's close-out evidence, one line,
 *  plus the two owner actions — check (→ archived) and "needs
 *  more" (→ waiting with the reason). Machine proposes, the
 *  owner confirms (docs/conductor.md — the spot-check rule). */
export function ReadyLane({
  row,
  onAction,
}: {
  row: FleetRow;
  onAction: (op: Record<string, unknown>) => void;
}) {
  const ev = row.lifecycle?.evidence;
  return (
    <div className="border-t border-neutral-900 bg-neutral-900/60 px-3 py-1.5">
      <div className="flex items-center gap-2">
        <span className="font-mono text-[10px] text-emerald-400">
          awaiting your check
        </span>
        <span className="min-w-0 flex-1 truncate text-[11px] text-neutral-400">
          {ev?.delivered
            ? `${ev.delivered}${ev.tests ? ` · ${ev.tests}` : ""}`
            : "no evidence recorded"}
        </span>
        <button
          type="button"
          onClick={() => onAction({ check: row.sessionId })}
          title="Spot-check done → the session archives (transcript + search stay)"
          className="shrink-0 rounded px-2 py-0.5 font-mono text-[10px] text-emerald-300 hover:bg-neutral-800"
        >
          check
        </button>
        <button
          type="button"
          onClick={() =>
            onAction({
              needsMore: row.sessionId,
              reason: window.prompt("What is missing?") ?? undefined,
            })
          }
          title="Back to waiting with your reason"
          className="shrink-0 rounded px-2 py-0.5 font-mono text-[10px] text-neutral-400 hover:bg-neutral-800"
        >
          needs more
        </button>
      </div>
    </div>
  );
}

export function FleetBoard({ seed }: { seed: ConductorInfo & { fleet: FleetRow[] } }) {
  const [info, setInfo] = useState<ConductorInfo>(seed);
  const [fleet, setFleet] = useState<FleetRow[]>(seed.fleet);
  const visible = usePageVisible();

  useEffect(() => {
    setInfo(seed);
    setFleet(seed.fleet);
  }, [seed]);

  useEffect(() => {
    if (!visible) return;
    let cancelled = false;
    const tick = async () => {
      try {
        const res = await fetch("/api/orchestration");
        if (!res.ok) return;
        const data = (await res.json()) as {
          conductor: ConductorInfo | null;
          fleet: FleetRow[];
        };
        if (cancelled || !data.conductor) return;
        setInfo(data.conductor);
        setFleet(data.fleet ?? []);
      } catch {
        // Server restart: the next tick retries.
      }
    };
    void tick();
    const id = setInterval(tick, POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [visible]);

  const post = (body: Record<string, unknown>) => {
    void fetch("/api/orchestration", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ folder: info.folder, ...body }),
    }).catch(() => {});
  };

  const [open, setOpen] = useState(true);

  return (
    <section
      aria-label="Fleet"
      data-testid="fleet-board"
      className="border-b border-neutral-800 bg-neutral-950"
    >
      <div className="flex items-center gap-2 px-3 py-1.5">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          className="flex items-center gap-2 font-mono text-[11px] uppercase tracking-widest text-neutral-400"
        >
          <span className={info.frozen ? "text-rose-400" : "text-emerald-400"}>
            conductor
          </span>
          <span className="text-neutral-600">
            {open ? "▾" : "▸"} {fleet.length} worker{fleet.length === 1 ? "" : "s"}
          </span>
        </button>
        <div className="ml-auto flex items-center gap-2 font-mono text-[10px] uppercase tracking-widest">
          <button
            type="button"
            onClick={() => post({ autopilot: !info.autopilot })}
            className={
              "px-1.5 py-0.5 " +
              (info.autopilot
                ? "text-emerald-400 active:bg-neutral-800"
                : "border border-amber-500/60 text-amber-300 active:bg-neutral-800")
            }
            aria-pressed={!info.autopilot}
            title={
              info.autopilot
                ? "Autopilot: the conductor dispatches directly"
                : "Autopilot off: dispatches propose first, act on confirm"
            }
          >
            {info.autopilot ? "autopilot" : "propose"}
          </button>
          <button
            type="button"
            onClick={() => post({ frozen: !info.frozen })}
            className={
              "px-1.5 py-0.5 " +
              (info.frozen
                ? "border border-rose-500/70 bg-rose-500/10 text-rose-300"
                : "text-neutral-500 active:bg-neutral-800")
            }
            aria-pressed={info.frozen}
            title={
              info.frozen
                ? "Frozen: dispatches halted server-side (running work continues)"
                : "Freeze: halt new dispatches"
            }
          >
            {info.frozen ? "frozen" : "freeze"}
          </button>
        </div>
      </div>
      {open && (
        <ul className="max-h-40 overflow-y-auto scrollbar-hide">
          {fleet.length === 0 && (
            <li className="px-3 py-1.5 font-mono text-[11px] text-neutral-600">
              no dispatched workers — the fleet is empty
            </li>
          )}
          {fleet.map((row) => (
            <li
              key={`${row.folder}:${row.sessionId}`}
              className={
                "flex " +
                (row.lifecycle?.state === "ready" ? "flex-wrap " : "items-center ") +
                "border-t border-neutral-900"
              }
            >
              {/* The whole row is the tap target — the previous
                  link wrapped only the topic text, which read as
                  display-only on a phone (Bjørn's feedback). Tapping
                  anywhere on the row opens the worker chat; only ✕ is
                  excluded. The ↗ states it. */}
              <Link
                to={`/f/${row.folder.replace(/^\//, "")}/s/${row.sessionId}`}
                className="flex min-w-0 flex-1 items-center gap-2 px-3 py-1.5 text-left active:bg-neutral-900"
                title={`Open ${row.topic} — ${row.folder}`}
              >
                <span
                  aria-hidden
                  title={row.state}
                  className={"h-1.5 w-1.5 shrink-0 rounded-full " + DOT[row.state]}
                />
                {row.blockedOnUser && (
                  <span
                    title={`Blocked on you — ${row.blockedOnUser.what}`}
                    className="shrink-0 font-mono text-[11px] text-amber-400"
                  >
                    ◇
                  </span>
                )}
                <span className="min-w-0 flex-1 truncate text-[12px] text-neutral-200">
                  <span className="text-neutral-400">{row.topic}</span>
                  <span className="text-neutral-600"> · {shortPath(row.folder)}</span>
                  {row.title && row.title !== row.topic ? (
                    <span className="text-neutral-500"> · {row.title}</span>
                  ) : null}
                </span>
                <span className="shrink-0 font-mono text-[10px] text-neutral-600">
                  {row.state === "working" && row.queued > 0
                    ? `queued ${row.queued}`
                    : relAge(row.lastActivityAt)}
                  {row.relays > 0 ? ` · ${row.relays}↩` : ""}
                  {LIFE_TAG[row.lifecycle?.state ?? ""] ? (
                    <span
                      className={LIFE_TAG[row.lifecycle!.state!]!.cls}
                      title={row.lifecycle?.reason}
                    >
                      {" · "}{LIFE_TAG[row.lifecycle!.state!]!.label}
                    </span>
                  ) : null}
                </span>
                <span
                  aria-hidden
                  className="shrink-0 font-mono text-[10px] text-neutral-600"
                >
                  ↗
                </span>
              </Link>
              <button
                type="button"
                onClick={() => post({ unown: row.sessionId })}
                aria-label="Release from fleet"
                title="Release from fleet — the worker keeps its chat"
                className="shrink-0 px-3 py-1.5 font-mono text-[11px] text-neutral-600 active:text-neutral-300"
              >
                ✕
              </button>
              {row.lifecycle?.state === "ready" && (
                <ReadyLane row={row} onAction={post} />
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
