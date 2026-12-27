import type { ConductorLink } from "~/lib/chat-types";

/**
 * The conductor entry (docs/conductor.md) — one row, three places:
 * the ☰ menu (from every view), the home view above "Working on",
 * and the top of each folder's session list. A phone has no address
 * bar, so /c has to be reachable by tapping.
 *
 * Always rendered, in one of two states:
 *
 *   running   an emerald `conductor` tag, the agent's name — the
 *             chat exists and is one tap away
 *   absent    dimmed, "not set up" — the tap lands on /c's setup
 *             card, which is where you'd go if you *wanted* one
 *
 * (Hiding it until an agent registers made the feature invisible to
 * exactly the people who had not set it up yet.)
 */
export function ConductorRow({
  info,
  onPick,
  variant = "row",
}: {
  info: ConductorLink;
  onPick?: () => void;
  /** "row" = full-width list row (home, sessions list);
   *  "menu" = the ☰ panel's slightly denser variant. */
  variant?: "row" | "menu";
}) {
  const running = info.running;
  return (
    <a
      href="/c"
      onClick={onPick}
      data-testid={variant === "menu" ? "menu-conductor" : "conductor-link"}
      data-running={running ? "1" : "0"}
      className={
        (variant === "menu" ? "px-4 py-3" : "px-4 py-3") +
        " flex items-baseline gap-2 active:bg-neutral-900"
      }
      title={
        running
          ? "The conductor chat — everything, in one place"
          : "No conductor agent registered yet — tap for the setup recipe"
      }
    >
      <span
        className={
          "shrink-0 font-mono text-[11px] uppercase tracking-widest " +
          (running ? "text-emerald-400" : "text-neutral-500")
        }
      >
        conductor
      </span>
      <span
        className={
          "min-w-0 flex-1 truncate text-sm " +
          (running ? "text-neutral-100" : "text-neutral-500")
        }
      >
        {running ? "Everything, in one chat" : "Not set up yet"}
      </span>
      <span className="shrink-0 font-mono text-[10px] text-neutral-600">
        {running ? (info.agent ?? "default") : "set up"}
      </span>
    </a>
  );
}
