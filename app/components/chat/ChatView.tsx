/**
 * The chat view: the message list, the model/mode drawer, and
 * the composer. Connects to the SSE stream to receive live
 * updates from the agent and to dispatch user actions
 * (send / cancel / set_model / set_mode).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ChatLoaderData } from "~/routes/chat";
import type {
  AvailableModel,
  AvailableMode,
  ChatMessage,
} from "~/lib/chat-types";
import { streamUrl, sessionUrl, msgDomId } from "~/lib/urls";
import { nextNarrationChunk, narrationChunks } from "~/lib/narration";
import { useAutoScroll, usePageVisible } from "~/lib/hooks";
import type { Tts } from "~/lib/use-tts";
import { useVoiceMode } from "~/lib/use-voice";
import { useVoicePrefs, AUTO_SEND_MS } from "~/lib/voice-settings";
import { MessageBubble } from "~/components/Message";
import {
  discardEntry,
  retryFailedEntry,
  sendOrStage,
  useOfflineFlag,
  useOutboxList,
  outboxMessages,
} from "~/lib/offline/outbox";
import {
  stampPane,
  putPane,
  getPane,
  PANE_SCHEMA,
} from "~/lib/offline/pane-cache";
import { Composer } from "~/components/Composer";
import { ModelSheet, usePendingSet } from "./ModelSheet";
import { VoicePanel } from "./VoicePanel";
import { PlaybackPanel } from "./PlaybackPanel";
import { modelVision } from "~/lib/chat-types";
import { MessageRail } from "./MessageRail";
import { RichContext } from "~/lib/render/rich-context";

type ChatData = Extract<ChatLoaderData, { k: "chat" }>;

export type ConnState = {
  state: "live" | "connecting" | "lost";
  /** Why the stream is down, when the server said (fatal event). */
  reason: string | null;
};

export function ChatView({
  data,
  tts,
  voiceActive,
  onVoiceActiveChange,
  onConnection,
  sheetOpen,
  onSheetOpenChange,
  onModelLabel,
}: {
  data: ChatData;
  tts: Tts;
  voiceActive: boolean;
  onVoiceActiveChange: (v: boolean) => void;
  /** Reports the agent-stream state to the shell, whose status dot
   *  shows it — this replaces the full-width "Connected — live" banner
   *  that used to blanket the first line of the transcript. */
  onConnection?: (state: ConnState) => void;
  /** The model/mode sheet is owned by the shell now: its trigger lives in
   *  the top bar (the bottom edge belongs to Android's swipe-up gesture). */
  sheetOpen: boolean;
  onSheetOpenChange: (open: boolean) => void;
  /** Reports the live model so the bar's chip can name it. */
  onModelLabel?: (label: string | null) => void;
}) {
  const { folder, session: initial } = data;
  const [messages, setMessages] = useState<ChatMessage[]>(initial.messages);
  const [busy, setBusy] = useState(initial.busy);
  // Number of prompts pi has queued for delivery between turns.
  // 0 means idle; >0 means a turn is in flight and additional
  // messages will be queued. The Composer uses this to render
  // a "Queued (n)" badge so the user knows their next message
  // won't be picked up immediately.
  const [queueDepth, setQueueDepth] = useState<number>(
    initial.queueDepth ?? 0,
  );
  // Tracks which model/mode values are mid-flight. The drawer
  // shows its controls in a pending state while a request is
  // outstanding, so the user can't fire a second change
  // before the first one lands.
  const pending = usePendingSet();
  // Drawer open state lives at the chat level (not in the
  // Composer) so the toggle button is rendered alongside the
  // model/mode controls. The CSS grid animation runs between
  // 0fr (closed) and 1fr (open) — see app.css for the
  // mechanism. The drawer is always mounted when there's
  // something to show, so the chevron affordance is never
  // hidden behind a tap.
  // The model/mode pickers and slash-command palette all read
  // from the loader snapshot at first render. The agent
  // re-advertises the same data via notifications
  // (available_commands_update, current_model_update,
  // current_mode_update), but those arrive asynchronously — by
  // seeding the chat UI with the initial values we avoid a
  // flash of an empty picker.
  const [availableModels, setAvailableModels] = useState<AvailableModel[]>(
    data.availableModels ?? [],
  );
  const [availableModes, setAvailableModes] = useState<AvailableMode[]>(
    data.availableModes ?? [],
  );
  const [currentModelId, setCurrentModelId] = useState<string | null>(
    data.currentModelId ?? null,
  );
  const [currentModeId, setCurrentModeId] = useState<string | null>(
    data.currentModeId ?? null,
  );
  // The grip's status line: which model and mode are live, in short form.
  // The old ▴ showed nothing; this answers "what am I talking to" at a
  // glance and makes the strip read as a control rather than decoration.

  const sheetLabel = currentModelId?.split("/").pop() ?? "model";

  // The supervisor preset (fence command) the agent hosting this
  // chat runs under, and the catalog's other preset names. Both
  // absent for one-shot acp-spawn agents — the drawer omits the
  // fence picker then. Switching restarts the agent (the
  // supervisor PATCHes its desired state, stops the child, and
  // reconciles it back up under the new command); the SSE stream
  // survives the restart (Voir keeps the folder registered) and
  // the banner self-heals when the new child re-registers.
  const [currentPreset, setCurrentPreset] = useState<string | null>(
    data.preset ?? null,
  );
  const [presetPending, setPresetPending] = useState(false);
  const presetOptions = data.presetOptions ?? [];
  // Manual cache clear (drawer's bottom row): drops the agent's
  // cached session list, ads and held transcripts — replayed
  // from agent truth. The open stream reconnects on the resync
  // control, so the transcript refreshes itself.
  const [cacheClearing, setCacheClearing] = useState(false);
  const clearAgentCache = useCallback(async () => {
    setCacheClearing(true);
    try {
      const res = await fetch("/api/folders", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          path: folder.path,
          sessionId: initial.id,
          cache: "clear",
        }),
      });
      if (!res.ok) throw new Error(`cache clear failed: ${res.status}`);
    } finally {
      setCacheClearing(false);
    }
  }, [folder.path, initial.id]);
  const [commands, setCommands] = useState(data.availableCommands ?? []);
  // Connection health of the SSE stream. `connected` is true once
  // the server has sent `ready` for the current connection;
  // `connReason` carries the last `fatal` message from the server
  // ("Agent offline…") while we keep retrying. The banner above the
  // composer renders from these.
  const [connected, setConnected] = useState(false);
  const [connReason, setConnReason] = useState<string | null>(null);
  // The green "Connected — live" flash: fires when the stream
  // transitions to connected (initial connect and every heal —
  // a fence switch, a clear-cache resync, a network recovery),
  // then unmounts. The transition detection is edge-based so
  // re-renders don't re-flash a settled stream.
  const [justConnected, setJustConnected] = useState(false);

  // Mirror the stream state up to the shell. `everConnected` is read
  // through the ref so the first-connect banner's "connecting" wording
  // is not part of this contract: the dot only needs live/lost.
  useEffect(() => {
    onConnection?.({
      state: connected ? "live" : everConnected.current ? "lost" : "connecting",
      reason: connReason,
    });
  }, [connected, connReason, onConnection]);
  const prevConnected = useRef(false);
  useEffect(() => {
    if (connected === prevConnected.current) return;
    const wasConnected = prevConnected.current;
    prevConnected.current = connected;
    if (!connected || wasConnected) return;
    setJustConnected(true);
    const t = setTimeout(() => setJustConnected(false), 1_600);
    return () => clearTimeout(t);
  }, [connected]);
  const visible = usePageVisible();
  const scrollRef = useAutoScroll<HTMLDivElement>([messages, visible]);

  // ── the outbox (docs/offline.md): entries for THIS session, the
  // offline verdict, and the flush triggers' nudge on wake. ──
  const outbox = useOutboxList();
  const offline = useOfflineFlag();
  const sessionOutbox = outbox.filter((e) => e.sessionId === initial.id);
  const queuedSession = sessionOutbox.filter((e) => e.state !== "failed");
  const failedSession = sessionOutbox.filter((e) => e.state === "failed");

  // Cache-on-visit (docs/offline.md): the wire-capped transcript the
  // page holds IS the cache; one debounced write per change, only
  // while the page lives. The document half is cached by the
  // OfflineLayer (one GET per visit).
  const messagesForCache = useMemo(() => messages, [messages]);
  useEffect(() => {
    if (offline) return;
    const t = setTimeout(() => {
      void putPane(
        stampPane(folder.path, initial.id, {
          title: initial.title,
          messages: messagesForCache,
        }),
      ).catch(() => {
        // Quota pressure evicts panes elsewhere; losing one cache
        // write is never a loss of data.
      });
    }, 1000);
    return () => clearTimeout(t);
  }, [messagesForCache, offline, folder.path, initial.id, initial.title]);

  // Offline recovery (docs/offline.md): an offline cold boot's SSR
  // document holds the loader snapshot from when the page was last
  // ONLINE; the IDB pane is the fresher capture. If it has more
  // messages than the document carried, upgrade — one wholesale
  // replace, the same shape the reconnect snapshot uses.
  const [recovered, setRecovered] = useState(false);
  useEffect(() => {
    if (!offline || recovered) return;
    void getPane(folder.path, initial.id).then((entry) => {
      if (!entry || entry.schema !== PANE_SCHEMA) return;
      setRecovered(true);
      if (entry.messages.length > messages.length) {
        setMessages(entry.messages);
      }
    });
  }, [offline, recovered, folder.path, initial.id, messages.length]);

  // ---------------------------------------------------------------------
  // Search deep links: ?focus=<message id> (the picker's search
  // results) scrolls that message into view once and flashes it.
  // rAF so the mount-time auto-scroll (bottom) lands first and
  // this scroll wins. A focus id the transcript no longer has
  // (compacted or trimmed agent truth) degrades to a plain chat
  // open — the row simply isn't there to find.
  const focusRan = useRef(false);
  useEffect(() => {
    if (focusRan.current) return;
    focusRan.current = true;
    const focus = new URLSearchParams(window.location.search).get("focus");
    if (!focus) return;
    const raf = requestAnimationFrame(() => {
      const el = document.getElementById(msgDomId(focus));
      if (!el) return;
      el.scrollIntoView({ block: "center" });
      el.classList.add("msg-flash");
      setTimeout(() => el.classList.remove("msg-flash"), 2200);
    });
    return () => cancelAnimationFrame(raf);
  }, []);

  // Which ask_user tool calls have been answered: any user
  // message later in the transcript answers the card (see the
  // answered prop in MessageBubble). One backward pass — the
  // forward version did slice+some per message, which is
  // O(n²) on every render of a long transcript.
  const answeredIds = useMemo(() => {
    const ids = new Set<string>();
    let seenUser = false;
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (m.role === "user") seenUser = true;
      else if (m.role === "agent" && m.kind === "tool" && seenUser)
        ids.add(m.id);
    }
    return ids;
  }, [messages]);

  // Adjacent thoughts collapse into one row: an agent that thinks twice
  // in a row would otherwise spend two full rows on two one-line
  // summaries. Purely presentational — `messages` stays the source of
  // truth for ids, deep links and the answered-question pass.
  // The optimistic copies of the session's outbox entries ride the
  // same list (staged ≠ sent — pending pills, never fake sent);
  // entries whose id the transcript already holds (the ack + SSE
  // message with the same clientId) are filtered out — transcript
  // outranks outbox by id, so the swap converges exactly once.
  const rendered = useMemo(
    () => mergeThoughts(messages).concat(outboxMessages(outbox, messages, initial.id)),
    [messages, outbox, initial.id],
  );

  // Turn attribution (docs/conductor.md): map every message that
  // HEADS an answer group (its replyTo differs from the previous
  // message's) to the input it answers — the thin "↳ re: …" line.
  // Only agent messages anchor; inputs not in the transcript
  // (compacted away) get no dead anchor. One pass, memoized.
  const anchors = useMemo(() => {
    const inputs = new Map<string, string>();
    for (const m of messages) {
      if (m.role === "user" && m.kind === "text") inputs.set(m.id, m.text ?? "");
    }
    const out = new Map<string, { inputId: string; text: string }>();
    let prev: string | undefined;
    for (const m of rendered) {
      const replyTo =
        m.role === "agent" && "replyTo" in m ? (m as { replyTo?: string }).replyTo : undefined;
      if (replyTo && replyTo !== prev && inputs.has(replyTo)) {
        out.set(m.id, { inputId: replyTo, text: inputs.get(replyTo)! });
      }
      prev = replyTo;
    }
    return out;
  }, [messages, rendered]);

  // Live-update stream. The server replays the current transcript
  // as `snapshot` events, then `ready`, then live `message` events —
  // the snapshot wholesale-replaces our state, so reconnecting at
  // any time is safe. That matters because mobile browsers kill
  // SSE sockets constantly (backgrounding, WiFi↔cellular handoff,
  // NAT timeouts) and the connection must survive all of it:
  //
  //   - on error we close and retry with exponential backoff
  //     (1s → 15s cap, with jitter), forever — the agent may be
  //     gone now and come back when its launcher re-registers;
  //   - on visibilitychange/online we retry immediately, because
  //     a backgrounded tab on iOS can lose the socket without an
  //     `error` event ever firing;
  //   - a watchdog force-reconnects if nothing (not even a
  //     keep-alive `ping`) has arrived for 45s, which catches
  //     half-open sockets the browser hasn't noticed are dead;
  //   - a `fatal` event from the server is informational (it says
  //     *why* the stream can't be served); we keep retrying.
  const everConnected = useRef(false);
  useEffect(() => {
    let es: EventSource | null = null;
    let cancelled = false;
    let attempts = 0;
    let connecting = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let lastActivity = Date.now();

    const clearTimer = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };

    const markAlive = () => {
      lastActivity = Date.now();
    };

    const scheduleReconnect = () => {
      if (cancelled || connecting || timer !== null) return;
      const backoff = Math.min(15_000, 1000 * 2 ** Math.min(attempts, 4));
      attempts += 1;
      timer = setTimeout(() => {
        timer = null;
        connect();
      }, backoff + Math.random() * 300);
    };

    const connect = () => {
      if (cancelled || connecting) return;
      connecting = true;
      clearTimer();
      es?.close();
      es = null;
      setConnected(false);
      setConnReason(null);
      markAlive();

      const sock = new EventSource(streamUrl(folder.path, initial.id));
      es = sock;

      // The server replays the current transcript as `snapshot`
      // events, then a `ready` event, then live updates as
      // `message` events. We accumulate snapshots and only
      // replace our state on `ready`, so the SSR transcript is
      // not double-counted. Live updates that arrive between
      // connect and `ready` are buffered and applied after.
      let snapshot: ChatMessage[] = [];
      let live: ChatMessage[] = [];
      let isLive = false;

      sock.addEventListener("snapshot", (e) => {
        markAlive();
        try {
          const msg = JSON.parse((e as MessageEvent).data) as ChatMessage;
          snapshot.push(msg);
        } catch {}
      });

      sock.addEventListener("ready", (e) => {
        markAlive();
        connecting = false;
        everConnected.current = true;
        attempts = 0;
        setConnected(true);
        setConnReason(null);
        try {
          const d = JSON.parse((e as MessageEvent).data) as {
            busy: boolean;
          };
          setBusy(d.busy);
        } catch {}
        // Authoritative state from the server replaces whatever
        // we had (SSR'd or stale). Then drain any live events
        // that arrived while we were still collecting the
        // snapshot.
        const drained = live;
        live = [];
        isLive = true;
        setMessages([...snapshot, ...drained]);
        snapshot = [];
      });

      sock.addEventListener("message", (e) => {
        markAlive();
        try {
          const msg = JSON.parse((e as MessageEvent).data) as ChatMessage;
          // Out-of-band control messages from the server (typed
          // payloads, not parsed text). The agent advertises
          // model/mode/command changes and queue depth via
          // these; they don't belong in the transcript — we
          // apply them to local state and drop them.
          if (msg.role === "system" && msg.kind === "control") {
            const c = msg.control;
            switch (c.type) {
              case "currentMode":
                setCurrentModeId(c.modeId);
                return;
              case "currentModel":
                setCurrentModelId(c.modelId);
                return;
              case "availableCommands":
                setCommands(c.commands);
                return;
              case "availableModels":
                setAvailableModels(c.models);
                return;
              case "availableModes":
                setAvailableModes(c.modes);
                return;
              case "queueDepth":
                setQueueDepth(c.depth);
                return;
              case "resync":
                // The server rebuilt this session's transcript
                // from agent truth (the agent leg dropped and
                // healed). Reconnect immediately — the fresh
                // snapshot replaces our now-stale messages. No
                // backoff: the server asked for it.
                if (es === sock) {
                  connecting = false;
                  attempts = 0;
                  connect();
                }
                return;
            }
          }
          if (!isLive) {
            live.push(msg);
            return;
          }
          setMessages((prev) => apply(prev, msg, setBusy));
        } catch {}
      });

      // Server keep-alive: just liveness evidence for the
      // watchdog below (and it confirms the connection is
      // really open, not silently half-dead).
      sock.addEventListener("ping", markAlive);

      // The server couldn't serve this stream (folder not
      // registered, session unknown to the agent). Informational
      // only: the server ends the stream right after, the error
      // handler schedules the retry, and whatever went wrong may
      // fix itself (launcher re-registers, Voir restarts, the
      // agent comes back).
      sock.addEventListener("fatal", (e) => {
        markAlive();
        try {
          const d = JSON.parse((e as MessageEvent).data) as {
            message?: string;
          };
          setConnReason(d.message ?? "Disconnected — retrying…");
        } catch {
          setConnReason("Disconnected — retrying…");
        }
      });

      sock.addEventListener("error", () => {
        if (cancelled || es !== sock) return;
        connecting = false;
        sock.close();
        es = null;
        setConnected(false);
        scheduleReconnect();
      });
    };

    // Half-open-socket watchdog: mobile NATs can reap the TCP
    // connection without the browser ever firing `error`. If
    // nothing at all has arrived for 45s (the server pings every
    // 15s), the connection is dead from our side — force a
    // reconnect. Only relevant while we believe we're connected;
    // the retry path has its own timer.
    const watchdog = setInterval(() => {
      if (cancelled || es === null) return;
      if (Date.now() - lastActivity > 45_000) {
        connecting = false;
        es.close();
        es = null;
        setConnected(false);
        scheduleReconnect();
      }
    }, 10_000);

    // Coming back to the foreground (or regaining network): the
    // socket may have died while hidden without an error event —
    // iOS suspends the page and reaps its connections. If we're
    // not connected, reconnect right away instead of waiting out
    // the backoff timer (which was likely suspended mid-count).
    const onWake = () => {
      if (cancelled || document.hidden) return;
      if (!es) {
        // Forgive most of the backoff after a long absence; the
        // endpoint is probably fine and the phone just slept.
        attempts = Math.min(attempts, 2);
        connect();
      }
    };
    const onOnline = () => {
      if (cancelled || document.hidden) return;
      attempts = 0;
      if (!es) connect();
    };
    document.addEventListener("visibilitychange", onWake);
    window.addEventListener("online", onOnline);

    connect();
    return () => {
      cancelled = true;
      clearTimer();
      clearInterval(watchdog);
      document.removeEventListener("visibilitychange", onWake);
      window.removeEventListener("online", onOnline);
      es?.close();
    };
  }, [folder.path, initial.id]);

  // ---------------------------------------------------------------------
  // Voice conversation mode: hands-free talk → transcribe →
  // auto-send → spoken reply → listen again. The header toggle
  // (ChatApp) flips `voiceActive`; the hook owns the mic capture,
  // the /api/voice streaming transport, and the phase machine.
  // When the hook exits on its own (edit tap, Esc, fatal error) it
  // syncs the flag back down.
  const [voiceDraft, setVoiceDraft] = useState<{
    text: string;
    seq: number;
  } | null>(null);
  // Voice panel settings (voice picker, narrate, auto-send),
  // persisted in localStorage.
  const {
    prefs: voicePrefs,
    setTtsVoice: setVoiceTtsVoice,
    setTtsSpeed: setVoiceTtsSpeed,
    setNarrate: setVoiceNarrate,
    setAutoSend: setVoiceAutoSend,
    setAutoListen: setVoiceAutoListen,
    setBargeIn: setVoiceBargeIn,
    setSounds: setVoiceSounds,
    setKeepAwake: setVoiceKeepAwake,
    setMode: setVoiceMode,
  } = useVoicePrefs();
  // Latest-value ref: playMessage reads the voice prefs at call
  // time without depending on them — a dep would churn its
  // identity on every settings edit and re-render (markdown
  // re-parse, selection loss) the whole transcript.
  const voicePrefsRef = useRef(voicePrefs);
  voicePrefsRef.current = voicePrefs;
  // Walk-n-talk (`?walk=1`): ramble dictation instead of VAD-ended
  // turns, and the earbud buttons own the transport. Read after mount
  // so SSR and hydration agree — the server sees no search string.
  const [walk, setWalk] = useState(false);
  useEffect(() => {
    setWalk(new URLSearchParams(window.location.search).get("walk") === "1");
  }, []);
  const voice = useVoiceMode({
    busy,
    ttsSpeaking: () => tts.speaking(),
    ttsCancel: () => tts.cancel(),
    autoSendMs: AUTO_SEND_MS[voicePrefs.autoSend],
    autoListen: voicePrefs.autoListen,
    sounds: voicePrefs.sounds,
    keepAwake: voicePrefs.keepAwake,
    bargeIn: voicePrefs.bargeIn,
    ramble: voicePrefs.mode === "ramble" || walk,
    onSend: async (text) => {
      // The one send seam, voice branch (docs/offline.md): a staged
      // walk-n-talk turn re-enters the loop at flush time, exactly
      // like a typed one.
      const out = await sendOrStage(folder.path, initial.id, {
        text,
        resources: [],
        images: [],
        medium: "voice",
      });
      if ("error" in out) throw new Error(out.error);
    },
    onExitToEdit: (text) => setVoiceDraft({ text, seq: Date.now() }),
  });
  // The header toggle (ChatApp) owns the wanted-flag, the hook owns
  // reality. Both directions must be EDGE-triggered: level-triggered
  // logic made the two effects fight in the same commit — the
  // sync-down saw "!active && wanted" before the phase state from
  // start() landed, flipped the flag back off, and the next commit
  // tore the whole session down. Symptom: mic flash, no panel, a
  // dead-looking button. Edges fix it: start on the flag's rising
  // edge only, sync down only on the hook's active falling edge.
  const prevWantedRef = useRef(voiceActive);
  useEffect(() => {
    if (voiceActive && !prevWantedRef.current) {
      voice.start();
      // The Voice tap is the gesture that unlocks neural playback
      // — narration later in the turn needs the AudioContext
      // running by then (mobile suspends it without a gesture).
      tts.preparePlayback();
    }
    if (!voiceActive && prevWantedRef.current) voice.stop();
    prevWantedRef.current = voiceActive;
  }, [voiceActive, voice.start, voice.stop, tts.preparePlayback]);
  const prevActiveRef = useRef(voice.active);
  useEffect(() => {
    if (prevActiveRef.current && !voice.active && voiceActive) {
      onVoiceActiveChange(false); // the hook exited on its own
    }
    prevActiveRef.current = voice.active;
  }, [voice.active, voiceActive, onVoiceActiveChange]);

  // The turn loop owns the earbud buttons (and the lock-screen
  // transport) while it is running: one button, always "stop what is
  // happening". Unclaimed commands fall through to narration's own
  // transport, so the same hardware works with walk mode off.
  useEffect(() => {
    tts.setCommandHandler((cmd) => {
      if (cmd === "play" || cmd === "pause") {
        if (tts.paused) {
          tts.resume();
          return true;
        }
        if (tts.speaking()) {
          tts.pause();
          return true;
        }
        // Nothing playing and a ramble in progress → send it.
        if (voice.active && voice.draft.trim()) {
          voice.sendNow();
          return true;
        }
        return false;
      }
      if (cmd === "next") {
        // Abandon the rest of this reply. (The heard cursor is
        // reported from here once the /heard endpoint lands.)
        if (tts.speaking() || tts.paused) {
          tts.cancel();
          return true;
        }
        return false;
      }
      return false;
    });
    return () => tts.setCommandHandler(null);
  }, [tts, tts.paused, voice.active, voice.draft, voice.sendNow]);

  // Walk mode holds a (near-inaudible) loop open for the whole session:
  // media buttons go to the app that last played audio, so without it
  // the earbud press never reaches us between replies. Depends on
  // voice.active so the first start lands on the Voice tap (a gesture —
  // play() is blocked without one).
  const walkLoop = voicePrefs.mode === "ramble" || walk;
  useEffect(() => {
    tts.setHoldOpen(walkLoop && voice.active);
    return () => tts.setHoldOpen(false);
  }, [tts, walkLoop, voice.active]);

  // ---------------------------------------------------------------------
  // Spoken replies (TTS): narrate agent text messages as they
  // stream — sentence by sentence so the voice tracks the text
  // instead of waiting for the whole turn. Per-message progress is
  // kept in a ref keyed by message id, so reconnect snapshot
  // replacements and idempotent re-renders don't re-speak content.
  // The `tts` hook owns the utterance queue; cancelling on user
  // messages keeps turns from stacking audio on top of each
  // other. Voice conversation mode forces narration on — a spoken
  // conversation without spoken replies isn't one.
  const spokenChars = useRef(new Map<string, number>());
  const ttsSeeded = useRef(false);
  const prevUserCount = useRef(0);
  useEffect(() => {
    if (!tts.enabled && !voice.active) return;
    // Seed on first run (or on first run after enabling): mark
    // everything currently on screen as already spoken so we
    // never narrate history — only content that arrives from here
    // on (including the tail of a turn that was streaming when
    // the toggle flipped).
    if (!ttsSeeded.current) {
      for (const m of messages) {
        if (m.role === "agent" && m.kind === "text") {
          spokenChars.current.set(m.id, (m.text ?? "").length);
        }
      }
      ttsSeeded.current = true;
      return;
    }
    // A new user message means a new turn — drop any still-queued
    // audio from the old one so replies can't overlap.
    const userCount = messages.reduce(
      (n, m) => n + (m.role === "user" ? 1 : 0),
      0,
    );
    if (userCount > prevUserCount.current) tts.cancel();
    prevUserCount.current = userCount;

    for (const m of messages) {
      if (m.role !== "agent" || m.kind !== "text") continue;
      const text = m.text ?? "";
      // Markdown-aware extraction (app/lib/narration.ts): fenced
      // code blocks are skipped outright — reading "backtick
      // backtick backtick" and code bytes aloud was the complaint —
      // and prose chunks arrive stripped of formatting (headings,
      // bullets, bold, link URLs, inline-code backticks…). Empty
      // chunks mean "only skipped code" — keep draining.
      let spoken = spokenChars.current.get(m.id) ?? 0;
      while (spoken < text.length) {
        const chunk = nextNarrationChunk(text, spoken, {
          final: !m.streaming,
        });
        if (!chunk) break;
        spoken = chunk.spoken;
        spokenChars.current.set(m.id, spoken);
        if (chunk.text) {
          tts.speak(chunk.text, {
            // Voice mode narrates per the panel's Narrate setting
            // and with the picker's voice; Read aloud uses the
            // default voice and the global toggle.
            force: voice.active && voicePrefs.narrate,
            voice: voicePrefs.ttsVoice ?? undefined,
            speed: voicePrefs.ttsSpeed,
          });
        }
      }
    }
  }, [messages, tts, voice.active, voicePrefs.narrate, voicePrefs.ttsVoice, voicePrefs.ttsSpeed]);

  // ---------------------------------------------------------------------
  // Retro playback: the ▶ on each settled text message re-narrates
  // it on demand — the same markdown-aware chunker as live
  // narration, forced past the global toggle (the tap IS the
  // intent). One play at a time; the badge clears when the queue
  // drains.
  //
  // Identity discipline: the tts hook returns a fresh object every
  // render, and MessageBubble is memoized — so `onPlay` must stay
  // identity-stable or every session-status poll re-renders (and
  // re-parses markdown in) the whole transcript, flickering the UI
  // and clearing any text selection. Only the hook's stable
  // useCallbacks and primitives are closed over, and the is-playing
  // toggle rides the call args instead of reading `playingId` state
  // (which would change the callback identity on every play).
  const [playingId, setPlayingId] = useState<string | null>(null);
  const { speak, cancel: cancelTts, speaking, preparePlayback } = tts;
  const playMessage = useCallback(
    (m: ChatMessage, isPlaying: boolean, opts?: { voice?: string | null; speed?: number }) => {
      if (m.kind !== "text" || m.streaming || !m.text) return;
      preparePlayback(); // the tap is the gesture that unlocks audio
      cancelTts();
      if (isPlaying) {
        setPlayingId(null); // tap-to-stop
        return;
      }
      setPlayingId(m.id);
      // The playback panel re-plays with a fresh pick via `opts`
      // (the pref state won't have committed yet); ordinary plays
      // read the panel prefs through the ref.
      const p = voicePrefsRef.current;
      const voice = opts && "voice" in opts ? opts.voice : p.ttsVoice;
      const speed = opts?.speed ?? p.ttsSpeed;
      for (const text of narrationChunks(m.text, { final: true })) {
        speak(text, {
          force: true,
          // The voice panel's picks apply here too — replay should
          // sound like voice mode, not swap voices on the user.
          voice: voice ?? undefined,
          speed,
        });
      }
    },
    [speak, cancelTts, preparePlayback],
  );
  // Stop from the playback panel (and Esc) — same as the ■ on
  // the message, without a message lookup.
  const stopPlaying = useCallback(() => {
    cancelTts();
    setPlayingId(null);
  }, [cancelTts]);
  // speaking() is a probe, not reactive state — poll while a
  // retro play runs so the ■ flips back to ▶ when audio drains.
  useEffect(() => {
    if (!playingId) return;
    const t = setInterval(() => {
      if (!speaking()) setPlayingId(null);
    }, 400);
    return () => clearInterval(t);
  }, [playingId, speaking]);
  // A new user message ends a retro play — never talk over the
  // next turn. Ungated: retro playback works with the Read-aloud
  // toggle off, where the narration effect above never runs.
  const prevUsersRef = useRef<number | null>(null);
  useEffect(() => {
    const users = messages.reduce(
      (n, m) => n + (m.role === "user" ? 1 : 0),
      0,
    );
    if (prevUsersRef.current === null) {
      prevUsersRef.current = users;
      return;
    }
    if (users > prevUsersRef.current && playingId) {
      cancelTts();
      setPlayingId(null);
    }
    prevUsersRef.current = users;
  }, [messages, playingId, cancelTts]);

  // ---------------------------------------------------------------------
  // ask_user question cards send answers through the normal chat
  // action — same contract as the composer and voice mode
  // (intent=send, payload {text, resources}) — so the answer is a
  // plain user message: it lands in the transcript, replays with the
  // session, and the model's prompt guidelines handle reading it as
  // the answer.
  const sendAnswer = useCallback(
    async (text: string) => {
      // The one send seam (docs/offline.md): a network failure stages
      // the answer to the outbox; the card's local "sent" state stays
      // either way — the pending pill (not the card) carries the
      // staged-but-not-acked truth now.
      await sendOrStage(folder.path, initial.id, {
        text,
        resources: [],
        images: [],
        medium: "text",
      });
    },
    [folder.path, initial.id],
  );
  // Rich-card "prefill" actions reuse the voice tap-to-edit seam
  // (injectText): a draft landing in the composer for review — the
  // user edits and sends, never auto-sent.
  const prefillDraft = useCallback((text: string) => {
    setVoiceDraft({ text, seq: Date.now() });
  }, []);

  // Retro playback panel inputs: the playing message (for a
  // restart-on-settings-change) and a one-line excerpt.
  const playingMessage =
    playingId !== null ? messages.find((m) => m.id === playingId) : undefined;
  const playingExcerpt =
    playingMessage?.kind === "text"
      ? (playingMessage.text ?? "").replace(/\s+/g, " ").slice(0, 64)
      : "";

  // The bar's model chip names the live model; it is owned there so the
  // trigger sits in a corner that is easy to hit on every device.
  useEffect(() => {
    onModelLabel?.(currentModelId ? currentModelId.split("/").pop()! : null);
  }, [currentModelId, onModelLabel]);

  // What the tiny line above the field says. Priority: something is wrong
  // (stream down) → something is running (turn, queue) → the standing
  // configuration (mode, fence). Nothing to say → no line.
  // Offline honesty (docs/offline.md): a dropped connection with a
  // last-known busy state is NOT a live working state — it says so.
  const statusLine = [
    !connected && offline
      ? "offline — status unknown; replies when back online"
      : connected ? null : everConnected.current ? "reconnecting…" : "connecting…",
    busy
      ? `working${queueDepth > 0 ? ` · queued ${queueDepth}` : "…"}`
      : null,
    availableModes.find((m) => m.id === currentModeId)?.name
      ? `mode ${availableModes.find((m) => m.id === currentModeId)!.name!.toLowerCase()}`
      : null,
    currentPreset ? `fence: ${currentPreset}` : null,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <RichContext.Provider value={{ folder: folder.path }}>
    <div className="flex h-full min-h-0 flex-col">
      <div className="relative min-h-0 flex-1">
        <div
          ref={scrollRef}
          /* pr-5 reserves the message rail's gutter so text never runs
             under it (the rail is 12px, the padding was 12–16px). */
          className="scrollbar-hide absolute inset-0 overflow-y-auto px-3 py-3 pr-5 sm:px-4 sm:pr-5"
        >
          {/* Reading measure: full width up to 68rem, then a 1024px column.
              The fold's inner pane in landscape is ~820–1090 CSS px wide
              (it depends on the panel's device pixel ratio), and capping it
              at 768px left black bands on both sides — the panes below the
              cap are slabs and tablets, where the full width IS the right
              measure. Laptops and desktops get the column: past ~1024px of
              text the eye loses the line. */}
          <div className="mx-auto flex w-full max-w-[68rem] flex-col gap-2 pr-2 sm:gap-3 sm:pr-3 min-[1280px]:max-w-5xl">
            {rendered.map((m) => (
              <MessageBubble
                key={m.id}
                msg={m}
                // A question card is "answered" once any user message
                // follows it in the transcript — the answer is a normal
                // message, so that's exactly the signal. Collapses the
                // card (live and on replay) so old questions can't be
                // answered twice. Memoized: only the card being answered
                // flips its flag, the rest of the transcript skips
                // re-rendering on every streamed chunk.
                answered={answeredIds.has(m.id)}
                onSendAnswer={sendAnswer}
                onPrefill={prefillDraft}
                onPlay={playMessage}
                // Per-message, not the id: a play starting/stopping
                // re-renders only the bubbles whose flag actually
                // flipped — the rest keep their memo. (And identity
                // stability of the callbacks above is what keeps
                // session-status polls off this tree entirely.)
                playing={playingId === m.id}
                speakable={tts.supported}
                anchor={anchors.get(m.id)}
              />
            ))}
          </div>
        </div>
        {/* Minimap rail: scrollbar, overview and jump target in one. */}
        <MessageRail scrollRef={scrollRef} messages={rendered} />
        {busy && <WorkingBorder />}
        {/* The stream state is shown by the shell's status dot (see
            TopBar) instead of a banner here: on a fold the banner sat
            over the first line of the transcript, and the information
            is one bit — connected or not. */}
      </div>
      {/* Retro playback strip: while a ▶ narration runs, the voice
          settings (engine, voice, speed) sit above the composer —
          the composer stays mounted (a draft mid-typing must not
          churn). Never in voice mode: the VoicePanel has the same
          settings already. */}
      {!voice.active && playingId && (
        <PlaybackPanel
          tts={tts}
          prefs={voicePrefs}
          excerpt={playingExcerpt}
          onVoiceChange={(v) => {
            setVoiceTtsVoice(v);
            if (playingMessage) playMessage(playingMessage, false, { voice: v });
          }}
          onSpeedChange={(v) => {
            setVoiceTtsSpeed(v);
            if (playingMessage) playMessage(playingMessage, false, { speed: v });
          }}
          onStop={stopPlaying}
        />
      )}
      <div className="mx-auto w-full max-w-[68rem] min-[1280px]:max-w-5xl">
      {voice.active ? (
        /* Voice conversation mode owns the input area: the composer
           is replaced by the voice panel (mic orb, live transcript,
           contextual tap). The message list above stays live. */
        <VoicePanel
          voice={voice}
          tts={tts}
          prefs={voicePrefs}
          setMode={setVoiceMode}
          setTtsVoice={setVoiceTtsVoice}
          setTtsSpeed={setVoiceTtsSpeed}
          setNarrate={setVoiceNarrate}
          setAutoSend={setVoiceAutoSend}
          setAutoListen={setVoiceAutoListen}
          setBargeIn={setVoiceBargeIn}
          setSounds={setVoiceSounds}
          setKeepAwake={setVoiceKeepAwake}
        />
      ) : (
        <>
          {/* A voice-mode failure that ended the mode (mic denied,
              connection lost) is only visible while the panel is up —
              repeat the error above the composer so a dead-seeming
              button is never unexplained. Cleared on the next Voice
              tap (the hook clears on start). */}
          {!voice.active && voice.error && (
            <div className="px-3 pb-1 font-mono text-[11px] text-rose-400">
              voice: {voice.error}
            </div>
          )}
          {/*
            The model/mode drawer is always mounted (when the
            agent has advertised at least one of model or mode)
            so the user has a visible chevron affordance to open
            it. The actual panel below the chevron animates in
            and out via CSS `grid-template-rows`; the chevron
            itself stays put.
          */}
          {(availableModels.length > 0 ||
            availableModes.length > 0 ||
            presetOptions.length > 0) && (
            <ModelSheet
              open={sheetOpen}
              onClose={() => onSheetOpenChange(false)}
              models={availableModels}
              modes={availableModes}
              presets={presetOptions}
              currentModelId={currentModelId}
              currentModeId={currentModeId}
              currentPreset={currentPreset}
              presetPending={presetPending}
              pending={pending.pending}
              onPicked={async (kind, v) => {
                const action = kind === "model" ? "set_model" : "set_mode";
                await sendAction(initial.id, folder.path, action, v);
                if (kind === "model") setCurrentModelId(v);
                else setCurrentModeId(v);
                onSheetOpenChange(false);
              }}
              onPickPreset={async (p) => {
                setPresetPending(true);
                try {
                  const res = await fetch("/api/folders", {
                    method: "PATCH",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                      path: folder.path,
                      sessionId: initial.id,
                      preset: p,
                    }),
                  });
                  if (!res.ok) throw new Error(`PATCH ${res.status}`);
                  setCurrentPreset(p);
                  onSheetOpenChange(false);
                } catch {
                  console.warn("fence switch failed");
                } finally {
                  setPresetPending(false);
                }
              }}
              onClearCache={clearAgentCache}
              cacheClearing={cacheClearing}
            />

          )}
          {failedSession.length > 0 && (
            <div className="outbox-strip outbox-strip-failed">
              {failedSession.slice(0, 3).map((e) => (
                <div key={e.id} className="outbox-strip-row">
                  <span className="outbox-what">
                    couldn't send “{(e.payload.text || "(voice turn)").slice(0, 42)}” — {e.lastError}
                  </span>
                  <button type="button" onClick={() => void retryFailedEntry(e.id)}>
                    retry
                  </button>
                  <button type="button" onClick={() => void discardEntry(e.id)}>
                    discard
                  </button>
                </div>
              ))}
            </div>
          )}
          {queuedSession.length > 0 && (
            <div className="outbox-strip outbox-strip-queued" role="status">
              {queuedSession.length}{" "}
              {queuedSession.length === 1 ? "message" : "messages"} queued —
              sending when you're back online
            </div>
          )}
          <Composer
            folder={folder.path}
            sessionId={initial.id}
            status={statusLine}
            initialAttach={data.attach}
            imageSupported={data.imageSupported}
            currentModelVision={
              currentModelId
                ? modelVision(
                    availableModels.find((m) => m.modelId === currentModelId) ?? {
                      modelId: currentModelId,
                    },
                  )
                : undefined
            }
            initialShared={data.shared
              ? {
                  title: data.shared.title,
                  text: data.shared.text,
                  images: data.shared.images,
                }
              : undefined}
            busy={busy}
            queueDepth={queueDepth}
            commands={commands}
            // Voice mode's tap-to-edit hands the transcript back
            // to the composer as a draft (seq makes it re-fire).
            injectText={voiceDraft ?? undefined}
            // Don't flip busy=true here — the server is the
            // source of truth. It will broadcast a `busy:true`
            // event when the prompt RPC actually starts the turn
            // (or queues for the next one), and a `busy:false`
            // when the turn ends. The send handler returns
            // immediately.
            onSent={() => {}}
            onCancel={() => {
              // Use the dedicated action endpoint rather than the
              // chat action (intent=cancel) so the contract for
              // "cancel a running turn" is a single well-known
              // URL.
              sendAction(initial.id, folder.path, "cancel").catch(() => {});
            }}
          />
        </>
      )}
      </div>
    </div>
    </RichContext.Provider>
  );
}


/**
 * Dispatch a session-scoped action via the dedicated
 * `session/action` endpoint. Returns when the server has
 * acknowledged the action; we don't wait for the agent's
 * confirmation notification (the drawer is closed
 * optimistically, and the local state is updated by the
 * caller's setter).
 */
function sendAction(
  sessionId: string,
  folder: string,
  kind: "set_model" | "set_mode" | "cancel",
  value?: string,
): Promise<unknown> {
  return fetch(`/api/sessions/${sessionId}/action`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ folder, kind, ...(value ? { value } : {}) }),
  }).then((r) => {
    if (!r.ok) throw new Error(`action ${kind} failed: ${r.status}`);
    return r.json();
  });
}

/**
 * Apply a single live update to the local message list. Text
 * and thought messages are matched by id (the server reuses
 * the streaming message's id for the whole turn), tool
 * messages by toolCallId. System busy events toggle the busy
 * flag and do not contribute to the transcript.
 */
function apply(
  prev: ChatMessage[],
  data: ChatMessage,
  setBusy: (b: boolean) => void,
): ChatMessage[] {
  if (data.role === "system" && data.kind === "busy") {
    setBusy(data.busy);
    return prev;
  }
  if (data.role === "system") return prev;
  if (data.kind === "text" || data.kind === "thought") {
    // Scanned from the end: the streaming message is virtually
    // always the newest one, so a long transcript costs O(1)
    // per chunk instead of O(n).
    const i = findLastIndexById(prev, data.id);
    if (i !== -1) {
      const next = prev.slice();
      next[i] = data;
      return next;
    }
    return [...prev, data];
  }
  if (data.kind === "tool") {
    const i = findLastIndex(prev, (m) => m.kind === "tool" && m.toolCallId === data.toolCallId);
    if (i !== -1) {
      const c = prev.slice();
      c[i] = data;
      return c;
    }
  }
  return [...prev, data];
}

/** Last index whose id matches, or -1. Reverse scan (see apply). */
function findLastIndexById(prev: ChatMessage[], id: string): number {
  for (let i = prev.length - 1; i >= 0; i--) {
    if (prev[i].id === id) return i;
  }
  return -1;
}

/** Last index matching pred, or -1. Reverse scan (see apply). */
function findLastIndex(prev: ChatMessage[], pred: (m: ChatMessage) => boolean): number {
  for (let i = prev.length - 1; i >= 0; i--) {
    if (pred(prev[i])) return i;
  }
  return -1;
}

// -----------------------------------------------------------------------
/**
 * Collapse runs of adjacent `thought` messages into one, keeping the
 * newest id (deep links and the "playing" highlight target the last one)
 * and joining the texts. Everything else passes through untouched.
 */
function mergeThoughts(messages: ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const m of messages) {
    const prev = out[out.length - 1];
    if (m.kind === "thought" && prev?.kind === "thought") {
      out[out.length - 1] = {
        ...m,
        text: [prev.text, m.text].filter(Boolean).join("\n\n"),
      };
      continue;
    }
    out.push(m);
  }
  return out;
}

// WorkingBorder — a 2px amber bar pinned to the bottom edge
// of the messages area that sweeps left-to-right while the
// agent is producing a turn. Single source of truth for
// "agent is working"; we used to render a pulsing cursor
// inside each streaming message but that left stale cursors
// on every rehydrated transcript.
// -----------------------------------------------------------------------

function WorkingBorder() {
  // A single 2px-tall amber bar pinned to the bottom edge of
  // the messages area. The background is a narrow horizontal
  // gradient (transparent → amber → transparent) sized to
  // 25% of the bar width, and `border-slide` animates
  // background-position from -25% to 125%, so the highlight
  // enters from the left, sweeps across, and exits on the
  // right.
  return (
    <div
      aria-hidden
      className="pointer-events-none absolute inset-x-0 bottom-0 h-[2px] animate-border-slide"
      style={{
        background:
          "linear-gradient(90deg, transparent 0%, rgba(251, 191, 36, 0.95) 50%, transparent 100%)",
        backgroundSize: "25% 100%",
        backgroundRepeat: "no-repeat",
      }}
    />
  );
}
