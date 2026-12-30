/**
 * ask_user tool-input parsing — shared by the client question
 * card (app/components/Message.tsx) and the server-side
 * blocked-on-user derivation (app/lib/orchestrator.server.ts).
 * Isomorphic on purpose: no Node-only imports.
 */

/** Parsed ask_user tool input. The extension's wire shape (see its
 * README): one or more questions, each with optional labeled options;
 * questions without options are free-text. */
export interface AskUserQuestion {
  question: string;
  header?: string;
  options: Array<{ label: string; description?: string }>;
  multiSelect?: boolean;
}

/**
 * Validate-and-cast the raw tool input into questions. Returns null
 * for anything that isn't a plausible ask_user payload (unknown tools,
 * partial/streamed args, foreign schemas) — the caller then renders
 * the generic tool outline instead of a broken card (client) or skips
 * the signal (server).
 */
export function parseAskUserInput(rawInput: unknown): AskUserQuestion[] | null {
  if (!rawInput || typeof rawInput !== "object") return null;
  const questions = (rawInput as { questions?: unknown }).questions;
  if (!Array.isArray(questions) || questions.length === 0) return null;
  const parsed: AskUserQuestion[] = [];
  for (const q of questions) {
    if (!q || typeof q !== "object") continue;
    const { question, header, options, multiSelect } = q as {
      question?: unknown;
      header?: unknown;
      options?: unknown;
      multiSelect?: unknown;
    };
    if (typeof question !== "string" || !question) continue;
    const opts: AskUserQuestion["options"] = [];
    if (Array.isArray(options)) {
      for (const o of options) {
        if (!o || typeof o !== "object") continue;
        const label = (o as { label?: unknown }).label;
        if (typeof label !== "string" || !label) continue;
        const description = (o as { description?: unknown }).description;
        opts.push({
          label,
          description: typeof description === "string" ? description : undefined,
        });
      }
    }
    parsed.push({
      question,
      header: typeof header === "string" ? header : undefined,
      options: opts,
      multiSelect: multiSelect === true,
    });
  }
  return parsed.length > 0 ? parsed : null;
}
