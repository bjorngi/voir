/**
 * session-ref (docs/conductor.md — references): `voir:s:<sessionId>`
 * inline spans → live session chips inside prose. The conductor
 * emits them when it dispatches or mentions a worker session;
 * classic agents may emit them too (any session id resolves).
 *
 * Live state via GET /api/session-chip/:id (title + "where is
 * the ball" dot + deep link), refreshed on a slow cadence while
 * visible — the ha-entity chip pattern. 404 (agent offline,
 * session gone) renders the raw span, honest rather than fake.
 */
import { useEffect, useState } from "react";
import { Link } from "react-router";

interface ChipState {
  kind: "loading";
}
interface ChipData {
  kind: "ok" | "gone";
  title?: string;
  state?: string;
  lifecycle?: string;
  url?: string;
}

const STATE_DOT: Record<string, string> = {
  working: "bg-amber-400",
  waiting: "bg-blue-400",
  fresh: "bg-neutral-500",
  idle: "bg-neutral-500",
  offline: "bg-rose-500",
};

const STATE_LABEL: Record<string, string> = {
  working: "working",
  waiting: "waiting",
  fresh: "new",
  idle: "idle",
  offline: "offline",
};

/** The lifecycle tag next to the live state (active is silent).
 *  Ready is the loud one: the machine proposes, the owner checks. */
const LIFE_LABEL: Record<string, string> = {
  ready: "· ready (awaiting your check)",
  parked: "· parked",
  waiting: "· needs you",
  archived: "· archived",
};

export default function SessionRef({ ref_, token }: { ref_: string; token: string }) {
  const [data, setData] = useState<ChipData | ChipState>({ kind: "loading" });

  useEffect(() => {
    let cancelled = false;
    const fetchState = async () => {
      try {
        const res = await fetch(
          `/api/session-chip/${encodeURIComponent(ref_)}`,
        );
        if (res.status === 404) {
          if (!cancelled) setData({ kind: "gone" });
          return;
        }
        if (!res.ok) {
          if (!cancelled) setData({ kind: "gone" });
          return;
        }
        const d = await res.json();
        if (!cancelled) {
          setData({
            kind: "ok",
            title: typeof d.title === "string" ? d.title : undefined,
            state: typeof d.state === "string" ? d.state : undefined,
            url: typeof d.url === "string" ? d.url : undefined,
          });
        }
      } catch {
        if (!cancelled) setData({ kind: "gone" });
      }
    };
    void fetchState();
    // Slow refresh while the chat is visible — a dispatched
    // worker's dot flipping working → waiting is the chip's
    // whole point.
    const timer = setInterval(fetchState, 30_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [ref_]);

  if (data.kind === "loading") {
    return <Raw token={token} />;
  }
  if (data.kind === "gone") {
    return <Raw token={token} />;
  }
  const label = data.title || token.slice(0, 8);
  return (
    <Link
      to={data.url ?? "/"}
      data-testid="session-chip"
      title={data.title ?? token}
      className="inline-flex max-w-[16rem] items-center gap-1.5 whitespace-nowrap border border-neutral-700 bg-neutral-900 px-1.5 py-0 align-middle active:border-neutral-500"
    >
      <span
        aria-hidden
        className={
          "inline-block h-1.5 w-1.5 shrink-0 rounded-full " +
          (STATE_DOT[data.state ?? ""] ?? "bg-neutral-500")
        }
      />
      <span className="truncate text-[12px] text-neutral-200">{label}</span>
      <span className="shrink-0 font-mono text-[10px] text-neutral-500">
        {STATE_LABEL[data.state ?? ""] ?? ""}
        {"\u2009"}
        {LIFE_LABEL[data.lifecycle ?? ""] ?? ""}
      </span>
    </Link>
  );
}

/** The honest fallback: the raw span, never a fake chip. */
function Raw({ token }: { token: string }) {
  return (
    <code className="rounded-none bg-neutral-800/80 px-1 py-0.5 font-mono text-[13px] text-neutral-200">
      {token}
    </code>
  );
}
