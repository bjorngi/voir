import type { ChatMessage } from "~/lib/chat-types";

import type { ImageRef } from "~/lib/chat-types";
import type { ComposerResource, Medium } from "~/lib/composer-payload";

export type OutboxState = "queued" | "sending" | "failed";

/** A staged send (docs/offline.md — the outbox). */
export interface OutboxEntry {
  /** The client message id — the idempotency key for flush retries. */
  id: string;
  folder: string;
  sessionId: string;
  at: number;
  payload: {
    text: string;
    resources: ComposerResource[];
    images: ImageRef[];
    medium?: Medium;
  };
  state: OutboxState;
  /** Set by the service worker's inline-reply stager. */
  by?: "notification-reply";
  attempts: number;
  lastError?: string;
}

/** The last-known-good transcript of a session pane (cache-on-visit). */
export interface PaneEntry {
  key: string;
  folder: string;
  sessionId: string;
  capturedAt: number;
  visitedAt: number;
  schema: number;
  title?: string;
  messages: ChatMessage[];
  /** The /c mapping: this pane is where the conductor chat lives. */
  isConductorHome?: boolean;
}

/** A cached nav payload (/api/nav), so the ☰ menu works offline. */
export interface NavEntry {
  path: string;
  name: string;
  sessions: Array<{ id: string; title: string }>;
}
