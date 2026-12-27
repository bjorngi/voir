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
              className="relative flex items-center gap-2 border-t border-neutral-900 px-3 py-1.5"
            >
              <span
                aria-hidden
                title={row.state}
                className={"h-1.5 w-1.5 shrink-0 rounded-full " + DOT[row.state]}
              />
              <Link
                to={`/f/${row.folder.replace(/^\//, "")}/s/${row.sessionId}`}
                className="min-w-0 flex-1 truncate text-left text-[12px] text-neutral-200"
                title={`${row.topic} — ${row.folder}`}
              >
                <span className="text-neutral-400">{row.topic}</span>
                <span className="text-neutral-600"> · {shortPath(row.folder)}</span>
                {row.title && row.title !== row.topic ? (
                  <span className="text-neutral-500"> · {row.title}</span>
                ) : null}
              </Link>
              <span className="shrink-0 font-mono text-[10px] text-neutral-600">
                {row.state === "working" && row.queued > 0
                  ? `queued ${row.queued}`
                  : relAge(row.lastActivityAt)}
                {row.relays > 0 ? ` · ${row.relays}↩` : ""}
              </span>
              <button
                type="button"
                onClick={() => post({ unown: row.sessionId })}
                aria-label="Release from fleet"
                title="Release from fleet — the worker keeps its chat"
                className="shrink-0 px-1 font-mono text-[11px] text-neutral-600 active:text-neutral-300"
              >
                ✕
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
