import { useCallback, useEffect, useRef, useState } from "react";
import { appendFinal } from "~/lib/dictation";

/**
 * Voice conversation mode — client side.
 *
 * The loop: tap Voice → mic streams 24kHz PCM16 to /api/voice →
 * normalized transcript events stream back. When the recognizer
 * reports an utterance end, the draft gets a short review window
 * (tap to edit, or keep talking to append), then auto-sends.
 * While the agent's turn runs and its reply is narrated, the mic
 * is off (no spoken barge-in — TTS audio through the speaker
 * would bleed back into the mic on a phone; tap to interrupt).
 * When narration finishes, the mic re-opens automatically — the
 * continuous conversation.
 *
 * The transport is ours: unlike the Web Speech API there are no
 * browser recognizer sessions, so there is nothing that can
 * "MIC ENDED" mid-hold. A dropped WebSocket reconnects with
 * backoff; a lost draft never goes silently missing (the review
 * window keeps the last draft visible until it's sent or edited).
 */

export type VoicePhase =
  | "off"
  | "connecting"
  | "listening"
  | "reviewing"
  | "sending"
  | "thinking"
  | "speaking";

export const REVIEW_MS = 2500;

// ---------------------------------------------------------------------
// Earcons — synthesized, no assets. Subtle by design: they confirm
// state changes for hands-free use ("mic live", "sent") without
// competing with the conversation.
// ---------------------------------------------------------------------

/** [frequency, duration] note sequence. */
type Tone = Array<[number, number]>;
const LISTEN_TONE: Tone = [
  [880, 0.09],
  [1318.5, 0.12],
];
const SENT_TONE: Tone = [[659.25, 0.1]];

function playTone(ctx: AudioContext, notes: Tone) {
  if (ctx.state !== "running") return; // suspended context can't play
  let t = ctx.currentTime + 0.01;
  for (const [freq, dur] of notes) {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "sine";
    osc.frequency.value = freq;
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.exponentialRampToValueAtTime(0.06, t + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    osc.connect(gain).connect(ctx.destination);
    osc.start(t);
    osc.stop(t + dur + 0.05);
    t += dur;
  }
}

// Wake Lock sentinel — minimal structural type (lib.dom's is
// version-dependent).
interface WakeLockSentinelLike {
  released: boolean;
  release(): Promise<void>;
  addEventListener(type: "release", cb: () => void): void;
}

export interface VoiceHandle {
  supported: boolean;
  active: boolean;
  phase: VoicePhase;
  /** Settled transcript (finals) of the utterance in progress. */
  draft: string;
  /** Live preview of the words still settling. */
  interim: string;
  /** When the auto-send countdown started (Date.now()), or null. */
  reviewStartedAt: number | null;
  /** Mic muted without leaving voice mode (Pause button). */
  paused: boolean;
  error: string | null;
  start: () => void;
  stop: () => void;
  /** During the review window: hand the draft to the composer. */
  editNow: () => void;
  /** During thinking/speaking: interrupt — stop narration, listen. */
  bargeIn: () => void;
  /** Mute the mic without closing the panel; cancels a pending
   *  auto-send countdown so the draft keeps accumulating. */
  pause: () => void;
  /** Re-open the mic (no-op if not paused). */
  resume: () => void;
  /** Send the draft immediately (manual auto-send mode, or just
   *  “send now” during the review window). */
  sendNow: () => void;
  /** Nudge a suspended audio context back to running (Android). */
  resumeAudio: () => void;
  /** Diagnostics for the debug line: frames sent, transport and
   *  context state, last provider event. */
  getStats: () => {
    frames: number;
    bytes: number;
    lastEvent: string;
    ws: string;
    ctx: string;
  };
}

export function useVoiceMode(opts: {
  /** Auto-send the transcript as a chat message. */
  onSend: (text: string) => Promise<void>;
  /** Agent turn in flight (drives thinking→speaking→listening). */
  busy: boolean;
  /** Narration currently speaking (checked while phase=thinking). */
  ttsSpeaking: () => boolean;
  /** Cancel narration (barge-in / exit). */
  ttsCancel: () => void;
  /** Voice mode exited to edit: hand the transcript to the composer. */
  onExitToEdit: (text: string) => void;
  /** Auto-send review window in ms (0 = manual: stay in the review
   *  phase until the user sends/edits). Read live via the options
   *  ref, so the settings drawer takes effect immediately. */
  autoSendMs?: number;
  /** Mic re-opens after each reply (false = pause between turns,
   *  tap the orb to talk). */
  autoListen?: boolean;
  /** Earcons: subtle tones when the mic opens / on send. */
  sounds?: boolean;
  /** Wake Lock while voice mode is active — keeps a hands-free
   *  conversation alive past the screen timeout. */
  keepAwake?: boolean;
  /** Mic stays live during narration so you can interrupt by
   *  voice. Use headphones — on speaker the narration feeds back
   *  into the mic. */
  bargeIn?: boolean;
  /** Ramble mode (walk-n-talk): silence does not end the turn. The
   *  draft keeps accumulating across pauses until the host calls
   *  sendNow() — in walk mode that is the earbud button. VAD is a
   *  worse end-of-turn detector than a finger. */
  ramble?: boolean;
}): VoiceHandle {
  const optsRef = useRef(opts);
  optsRef.current = opts;

  const [supported, setSupported] = useState(false);
  useEffect(() => {
    setSupported(
      typeof navigator !== "undefined" &&
        !!navigator.mediaDevices?.getUserMedia &&
        typeof WebSocket !== "undefined",
    );
  }, []);

  const [phase, setPhase] = useState<VoicePhase>("off");
  const [paused, setPaused] = useState(false);
  const [draft, setDraft] = useState("");
  const [interim, setInterim] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [reviewStartedAt, setReviewStartedAt] = useState<number | null>(null);
  // Ref mirrors so the WS callbacks (which capture closures once
  // per connection) always see current values.
  const interimRef = useRef("");
  const phaseRef = useRef<VoicePhase>("off");
  useEffect(() => {
    phaseRef.current = phase;
  }, [phase]);

  // Transport + audio pipeline, all cleaned up in teardown().
  const wsRef = useRef<WebSocket | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const ctxRef = useRef<AudioContext | null>(null);
  const nodeRef = useRef<AudioWorkletNode | null>(null);
  const activeRef = useRef(false);
  const draftRef = useRef("");
  const reviewTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const attemptsRef = useRef(0);
  // Diagnostics for the panel's debug line — refs, read via
  // getStats(), so 25 audio frames/s never re-render React.
  const framesRef = useRef(0);
  const bytesRef = useRef(0);
  const lastEventRef = useRef("");

  /** Diagnostics for the panel's debug line. */
  const getStats = useCallback(
    () => ({
      frames: framesRef.current,
      bytes: bytesRef.current,
      lastEvent: lastEventRef.current,
      ws:
        wsRef.current?.readyState === WebSocket.OPEN
          ? "open"
          : wsRef.current?.readyState === WebSocket.CONNECTING
            ? "connecting"
            : "closed",
      ctx: ctxRef.current?.state ?? "-",
    }),
    [],
  );

  // Keep the screen awake while voice mode is on (Wake Lock;
  // settings-gated). Wake Lock auto-releases when the page is
  // hidden — re-request on visibility.
  const wakeLockRef = useRef<WakeLockSentinelLike | null>(null);
  const requestWakeLock = useCallback(async () => {
    if (!optsRef.current.keepAwake) return;
    const nav = navigator as Navigator & {
      wakeLock?: { request(t: "screen"): Promise<WakeLockSentinelLike> };
    };
    if (!nav.wakeLock) return;
    if (wakeLockRef.current && !wakeLockRef.current.released) return;
    try {
      const s = await nav.wakeLock.request("screen");
      wakeLockRef.current = s;
      s.addEventListener("release", () => {
        if (wakeLockRef.current === s) wakeLockRef.current = null;
      });
    } catch {
      // Denied / unsupported — the conversation just risks the
      // screen timeout.
    }
  }, []);
  useEffect(() => {
    if (phase === "off" || !opts.keepAwake) {
      const wl = wakeLockRef.current;
      wakeLockRef.current = null;
      if (wl && !wl.released) void wl.release().catch(() => {});
      return;
    }
    void requestWakeLock();
    const onVis = () => {
      if (!document.hidden) void requestWakeLock();
    };
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, [phase, opts.keepAwake, requestWakeLock]);

  const sendText = useCallback((text: string) => {
    const t = text.trim();
    draftRef.current = "";
    interimRef.current = "";
    setDraft("");
    setInterim("");
    setReviewStartedAt(null);
    clearReviewTimer();
    if (!t) return;
    if (optsRef.current.sounds && ctxRef.current) {
      playTone(ctxRef.current, SENT_TONE);
    }
    setPhase("sending");
    optsRef.current.onSend(t).catch(() => {
      setError("Failed to send the message.");
    });
  }, []);

  const clearReviewTimer = () => {
    if (reviewTimerRef.current !== null) {
      clearTimeout(reviewTimerRef.current);
      reviewTimerRef.current = null;
    }
  };

  /** Enter the reviewing state: countdown to auto-send, or hold
   *  (manual mode) until the user sends/edits. */
  const startReview = useCallback(() => {
    if (!draftRef.current.trim()) return;
    clearReviewTimer();
    setPhase("reviewing");
    setReviewStartedAt(Date.now());
    const ms = optsRef.current.autoSendMs ?? REVIEW_MS;
    if (ms > 0) {
      reviewTimerRef.current = setTimeout(() => {
        reviewTimerRef.current = null;
        sendText(draftRef.current);
      }, ms);
    }
  }, [sendText]);

  const handleEvent = useCallback(
    (ev: { type: string; text?: string; message?: string }) => {
      lastEventRef.current = ev.type;
      // Any new speech cancels a pending auto-send countdown — the
      // user kept talking, so this utterance continues.
      const cancelCountdown = () => {
        if (phaseRef.current === "reviewing") {
          clearReviewTimer();
          setReviewStartedAt(null);
          setPhase("listening");
        }
      };
      switch (ev.type) {
        case "interim":
          cancelCountdown();
          // Barge-in: speech arriving while the agent's reply is
          // narrating silences the narration immediately — your
          // voice shouldn't compete with the phone's speaker.
          if (
            optsRef.current.bargeIn &&
            (phaseRef.current === "thinking" ||
              phaseRef.current === "speaking")
          ) {
            optsRef.current.ttsCancel();
          }
          interimRef.current = ev.text ?? "";
          setInterim(ev.text ?? "");
          break;
        case "final": {
          cancelCountdown();
          if (
            optsRef.current.bargeIn &&
            (phaseRef.current === "thinking" ||
              phaseRef.current === "speaking")
          ) {
            optsRef.current.ttsCancel();
          }
          const t = (ev.text ?? "").trim();
          if (!t) return;
          draftRef.current = appendFinal(draftRef.current, t);
          interimRef.current = "";
          setDraft(draftRef.current);
          setInterim("");
          break;
        }
        case "utterance_end":
          // Ramble mode: a pause is not the end of the turn. The
          // button decides that, so leave the accumulated draft
          // alone (no review countdown, no auto-send).
          if (optsRef.current.ramble) break;
          // Only count the pause when nothing is still streaming
          // (a final arriving mid-review already restarted the
          // flow) — the review countdown must not fire under a
          // half-settled draft.
          if (!interimRef.current) startReview();
          break;
        case "error":
          setError(ev.message ?? "Voice error.");
          break;
      }
    },
    [startReview],
  );

  const teardown = useCallback(() => {
    activeRef.current = false;
    clearReviewTimer();
    if (reconnectTimerRef.current !== null) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
    const wl = wakeLockRef.current;
    wakeLockRef.current = null;
    if (wl && !wl.released) void wl.release().catch(() => {});
    const ws = wsRef.current;
    wsRef.current = null;
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      ws.onclose = null;
      ws.close();
    }
    if (nodeRef.current) {
      try {
        nodeRef.current.port.onmessage = null;
        nodeRef.current.disconnect();
      } catch {}
      nodeRef.current = null;
    }
    for (const t of streamRef.current?.getTracks() ?? []) t.stop();
    streamRef.current = null;
    const ctx = ctxRef.current;
    ctxRef.current = null;
    if (ctx && ctx.state !== "closed") void ctx.close().catch(() => {});
  }, []);

  const openSocket = useCallback((): WebSocket | null => {
    const proto = location.protocol === "https:" ? "wss" : "ws";
    const ws = new WebSocket(`${proto}://${location.host}/api/voice`);
    ws.binaryType = "arraybuffer";
    wsRef.current = ws;
    ws.onopen = () => {
      attemptsRef.current = 0;
      setError(null);
      ws.send(
        JSON.stringify({ type: "start", language: navigator.language }),
      );
      // "listening" only once the transport is really up — a
      // suspended-context or dead-socket "listening" is a lie.
      setPhase((p) => (p === "connecting" ? "listening" : p));
    };
    ws.onmessage = (e) => {
      try {
        handleEvent(JSON.parse(String(e.data)));
      } catch {}
    };
    ws.onclose = () => {
      if (!activeRef.current) return;
      // Our pipeline, our reconnect — transport drops are not the
      // user's problem. Backoff, cap, and keep the draft. Surface
      // it so "nothing happens" is never the symptom.
      setError("Voice connection lost — reconnecting…");
      attemptsRef.current += 1;
      if (attemptsRef.current > 6) {
        setError("Voice connection lost.");
        return;
      }
      reconnectTimerRef.current = setTimeout(() => {
        reconnectTimerRef.current = null;
        if (!activeRef.current) return;
        openSocket();
      }, Math.min(1000 * 2 ** Math.min(attemptsRef.current, 3), 4000));
    };
    return ws;
  }, [handleEvent]);

  const start = useCallback(() => {
    if (activeRef.current) return;
    activeRef.current = true;
    draftRef.current = "";
    interimRef.current = "";
    attemptsRef.current = 0;
    setError(null);
    setPaused(false);
    setDraft("");
    setInterim("");
    setReviewStartedAt(null);
    setPhase("connecting");

    (async () => {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true },
        });
        streamRef.current = stream;
        const ctx = new AudioContext();
        ctxRef.current = ctx;
        // Mobile Chrome creates AudioContexts suspended — the mic
        // track is live (OS indicator on!) but the graph doesn't
        // run, so no frames ever leave the device and the symptom
        // is exactly "mic on, nothing happens". Resume it, and keep
        // a `resume()` escape hatch for taps.
        if (ctx.state === "suspended") {
          await ctx.resume().catch(() => {});
        }
        await ctx.audioWorklet.addModule("/pcm-worklet.js");
        if (!activeRef.current) return teardown();
        const node = new AudioWorkletNode(ctx, "pcm-downsampler");
        nodeRef.current = node;
        // AudioWorkletNodes only process when they reach the
        // destination — sink through a zero-gain node.
        const sink = ctx.createGain();
        sink.gain.value = 0;
        node.connect(sink).connect(ctx.destination);
        const src = ctx.createMediaStreamSource(stream);
        src.connect(node);
        node.port.onmessage = (e) => {
          const ws = wsRef.current;
          const buf = e.data as ArrayBuffer;
          if (buf.byteLength > 0) {
            framesRef.current += 1;
            bytesRef.current += buf.byteLength;
          }
          if (ws && ws.readyState === WebSocket.OPEN) {
            ws.send(buf);
          }
        };
        openSocket();
        // No setPhase("listening") here: the socket's onopen flips
        // the phase once the transport is genuinely up.
      } catch (err) {
        setError(
          (err as Error).name === "NotAllowedError"
            ? "Microphone access was denied — enable it for this site."
            : `Voice mode failed to start: ${(err as Error).message}`,
        );
        teardown();
        setPhase("off");
      }
    })();
  }, [openSocket, teardown]);

  const stop = useCallback(() => {
    teardown();
    optsRef.current.ttsCancel();
    interimRef.current = "";
    setPhase("off");
    setDraft("");
    setInterim("");
    setReviewStartedAt(null);
  }, [teardown]);

  const editNow = useCallback(() => {
    const text = draftRef.current.trim();
    teardown();
    optsRef.current.ttsCancel();
    interimRef.current = "";
    setPhase("off");
    setDraft("");
    setInterim("");
    setReviewStartedAt(null);
    if (text) optsRef.current.onExitToEdit(text);
  }, [teardown]);

  const bargeIn = useCallback(() => {
    optsRef.current.ttsCancel();
    clearReviewTimer();
    // Interrupting is explicit intent to talk — unpause.
    setPaused(false);
    // Only meaningful from thinking/speaking — otherwise a no-op.
    setPhase((p) => (p === "thinking" || p === "speaking" ? "listening" : p));
  }, []);

  /** Mute the mic without leaving voice mode. Cancels a pending
   *  auto-send countdown so the draft keeps accumulating; the
   *  mic stays off (and narration continues) until resumed. */
  const pause = useCallback(() => {
    clearReviewTimer();
    setReviewStartedAt(null);
    setPhase((p) => (p === "reviewing" ? "listening" : p));
    setPaused(true);
  }, []);

  /** Re-open the mic after pause(). */
  const unpause = useCallback(() => {
    setPaused(false);
    resumeAudioRef.current();
  }, []);

  /** Send the draft immediately (manual auto-send, or “send now”
   *  during the review window). */
  const sendNow = useCallback(() => {
    sendText(draftRef.current);
  }, [sendText]);

  /** Nudge a suspended audio context back to running (Android). */
  const resumeAudio = useCallback(() => {
    const ctx = ctxRef.current;
    if (ctx && ctx.state === "suspended") {
      void ctx.resume().catch(() => {});
    }
  }, []);
  const resumeAudioRef = useRef(resumeAudio);

  // Turn lifecycle: after a send, follow busy → narration → listen.
  // The POST resolves immediately (the SSE busy flag arrives a beat
  // later), so thinking starts right away and waits for busy to
  // clear below.
  useEffect(() => {
    if (phase === "sending") setPhase("thinking");
  }, [phase]);

  useEffect(() => {
    if (phase !== "thinking" || opts.busy) return;
    // Turn done. Narration is already queued (the reply text landed
    // before the busy:false event) — let the speaking phase poll
    // it out; the mic re-opens when the voice goes quiet.
    const id = setInterval(() => {
      if (optsRef.current.busy) return; // a queued message restarted a turn
      if (optsRef.current.ttsSpeaking()) {
        setPhase((p) => (p === "thinking" ? "speaking" : p));
      } else {
        clearInterval(id);
        // Turn complete. With auto-listen the conversation
        // continues; without it the mic pauses until the user
        // taps the orb — the state machine reuses `paused`, so
        // every paused affordance (Resume button, orb tap)
        // works unchanged.
        setPhase((p) => (p === "thinking" ? "listening" : p));
        if (!optsRef.current.autoListen) setPaused(true);
      }
    }, 200);
    return () => clearInterval(id);
  }, [phase, opts.busy]);

  useEffect(() => {
    if (phase !== "speaking") return;
    const id = setInterval(() => {
      if (optsRef.current.busy) {
        // A queued voice message started a new turn — narration of
        // the previous reply was already cancelled by the send.
        setPhase("thinking");
        clearInterval(id);
        return;
      }
      if (!optsRef.current.ttsSpeaking()) {
        clearInterval(id);
        // Narration finished — same auto-listen decision as above.
        setPhase("listening");
        if (!optsRef.current.autoListen) setPaused(true);
      }
    }, 200);
    return () => clearInterval(id);
  }, [phase]);

  // Gate the mic by phase: capture while the user can speak —
  // and, when barge-in is on, also through the agent's turn so
  // the user can interrupt the narration by voice. Paused mutes
  // everything. The rising edge of "mic on" plays the listen
  // earcon so hands-free use doesn't need eyes on the screen.
  const trackRef = useRef<MediaStreamTrack | null>(null);
  const micOnRef = useRef(false);
  useEffect(() => {
    const track = streamRef.current?.getTracks()[0] ?? trackRef.current;
    if (track) {
      trackRef.current = track;
      const bargeIn = opts.bargeIn ?? false;
      const sounds = opts.sounds ?? false;
      const micOn =
        !paused &&
        (phase === "listening" ||
          phase === "reviewing" ||
          phase === "connecting" ||
          (bargeIn && (phase === "thinking" || phase === "speaking")));
      track.enabled = micOn;
      if (micOn) {
        resumeAudio();
        if (!micOnRef.current && sounds && ctxRef.current) {
          playTone(ctxRef.current, LISTEN_TONE);
        }
      }
      micOnRef.current = micOn;
    }
  }, [phase, draft, paused, resumeAudio, opts.bargeIn, opts.sounds]);

  // Unmount: never leave a mic light on.
  useEffect(() => teardown, [teardown]);

  return {
    supported,
    active: phase !== "off",
    phase,
    draft,
    interim,
    reviewStartedAt,
    paused,
    error,
    start,
    stop,
    editNow,
    bargeIn,
    pause,
    resume: unpause,
    sendNow,
    resumeAudio,
    getStats,
  };
}