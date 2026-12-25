import { useCallback, useEffect, useRef, useState } from "react";

/**
 * Spoken replies (text → speech), with two engines behind one API:
 *
 * - **neural** (default when the server has a TTS key, see
 *   GET /api/tts): sentences are sent to the server-proxied
 *   /api/tts WebSocket and synthesized by a streaming neural voice
 *   (Deepgram Aura). Audio comes back as one MP3 blob per sentence
 *   and is played through a single <audio> element, sentence after
 *   sentence, while the *next* sentence synthesizes in the
 *   background.
 * - **browser**: window.speechSynthesis, the always-available
 *   fallback — noticeably synthetic, but zero setup.
 *
 * Why a media element and not Web Audio: narration is the thing you
 * listen to with the screen off. An AudioContext is suspended the
 * moment the page is backgrounded or the screen locks (iOS suspends
 * it outright; Chrome throttles it), and Chrome shows no media
 * notification for Web Audio output at all — so no lock-screen
 * controls, no headphone play/pause, no media-key routing. A media
 * element keeps playing under a locked screen on both platforms and
 * is what puts Voir on the lock screen as the current audio session.
 *
 * The cost is that a sentence is heard after it is synthesized
 * rather than trickling in; narration.ts hands us sentence-sized
 * chunks, Aura synthesizes far faster than realtime, and the next
 * sentence is already in flight while the current one speaks, so
 * the seam between sentences is a decode start, not a round trip.
 *
 * The enabled state persists in localStorage (this is a phone
 * tool; nobody re-enables narration on every visit). speak() is
 * what the chat narration calls; force lets voice-conversation
 * mode narrate regardless of the global toggle.
 *
 * Mobile note: playback needs one user gesture. `preparePlayback()`
 * must be called from one (voice-mode start, toggle tap, panel tap)
 * so the element is unlocked before the first sentence arrives from
 * the network — a play() from a socket message is blocked otherwise.
 */

const STORAGE_KEY = "voir:tts";

// After the neural→browser fallback, how long to stay on browser
// voices before trying neural again (the next speak, or a return
// to the foreground). A maintenance restart of voir (or a flaky
// proxy leg) must not degrade a long-lived PWA tab's voice for
// the whole page session; a still-broken server just re-trips
// the 3-strike and degrades again after another cooldown.
const NEURAL_RETRY_MS = 2 * 60_000;

// Lock-screen identity. The media session is what turns narration
// into a first-class audio session (notification, headphone
// buttons, the lockscreen transport on iOS and Android).
const MEDIA_TITLE = "Voir";
const MEDIA_ARTIST = "narration";

/** 20ms of silence as a WAV object URL — played inside a gesture to
 *  unlock the element, never heard. Created once per page. */
let silentUrl: string | null = null;
function silentWavUrl(): string {
  if (silentUrl) return silentUrl;
  const rate = 8000;
  const samples = Math.round(rate * 0.02);
  const buf = new ArrayBuffer(44 + samples * 2);
  const v = new DataView(buf);
  const str = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) v.setUint8(offset + i, s.charCodeAt(i));
  };
  str(0, "RIFF");
  v.setUint32(4, 36 + samples * 2, true);
  str(8, "WAVEfmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, 1, true); // mono
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  str(36, "data");
  v.setUint32(40, samples * 2, true);
  silentUrl = URL.createObjectURL(new Blob([buf], { type: "audio/wav" }));
  return silentUrl;
}

/** The media session is also the *input* device for earbud presses:
 *  Android routes a media button to whichever app most recently
 *  played audio. While walk mode is held open nothing is playing, so
 *  without this the play/pause press goes to whatever played last
 *  (usually music) and never reaches us. A one-second, ~-54 dBFS 40 Hz
 *  loop keeps voir as the audio-playing app. Not silence: Chrome
 *  suppresses the media notification for a silent track, and a silent
 *  track isn't "audio playback" for the routing either. Inaudible
 *  through earbuds at any sane volume. */
const MEDIA_WALK = "Walk — press to send";
let quietUrl: string | null = null;
function quietLoopUrl(): string {
  if (quietUrl) return quietUrl;
  const rate = 8000;
  const samples = rate; // 1 s, looped
  const buf = new ArrayBuffer(44 + samples * 2);
  const v = new DataView(buf);
  const str = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) v.setUint8(offset + i, s.charCodeAt(i));
  };
  str(0, "RIFF");
  v.setUint32(4, 36 + samples * 2, true);
  str(8, "WAVEfmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  str(36, "data");
  v.setUint32(40, samples * 2, true);
  for (let i = 0; i < samples; i++) {
    const a = Math.sin((2 * Math.PI * 40 * i) / rate) * 0.0015 * 32767;
    v.setInt16(44 + i * 2, a, true);
  }
  quietUrl = URL.createObjectURL(new Blob([buf], { type: "audio/wav" }));
  return quietUrl;
}

export interface Tts {
  /** Any engine available (neural or browser). */
  supported: boolean;
  /** Which engine is live right now. */
  engine: "neural" | "browser" | null;
  /** Neural voices the server accepts (the settings-drawer picker). */
  voices: Array<{ id: string; label: string }>;
  /** Server-default neural voice id, or null. */
  defaultVoice: string | null;
  enabled: boolean;
  setEnabled: (v: boolean) => void;
  /** Speak text. No-op when disabled unless `force` (voice mode
   *  narrates even with the global toggle off). `voice` overrides
   *  the neural voice, `speed` the speaking rate (0.7–1.5). */
  speak: (text: string, opts?: { force?: boolean; voice?: string; speed?: number }) => void;
  /** Drop the utterance queue, including anything mid-speech. */
  cancel: () => void;
  /** Whether audio is queued, in flight, or scheduled to play. */
  speaking: () => boolean;
  /** Unlock the playback element — must be called from a user
   *  gesture on mobile (programmatic play() is blocked until then). */
  preparePlayback: () => void;
  /** Narration is held mid-utterance (an earbud press, a barge-in,
   *  audio focus loss). The queue and the element's position are
   *  kept, so resume() continues from the same word. */
  paused: boolean;
  /** Hold the current utterance where it is; stop synthesizing ahead. */
  pause: () => void;
  /** Continue from where pause() stopped. */
  resume: () => void;
  /** Where the voice actually is right now — the sentence being
   *  spoken and how far into it. Null when nothing is loaded. This is
   *  what "how much did I hear" is built from. */
  position: () => { text: string; elapsedMs: number; durationMs: number } | null;
  /** Claim the media transport (earbuds, lock screen). The host that
   *  owns the turn loop registers here; null restores the default
   *  narration transport. */
  setCommandHandler: (fn: ((cmd: MediaCommand) => boolean) | null) => void;
  /** Hold an inaudible loop open so the media session stays the
   *  audio-playing app — and therefore receives earbud presses — while
   *  nothing is being said. On for walk mode, off when it ends. */
  setHoldOpen: (on: boolean) => void;
  /** Whether that loop is actually playing (i.e. earbud presses will
   *  reach us). False means the browser blocked play() and the next
   *  gesture has to restart it. */
  holdingOpen: boolean;
}

/** Media-session commands (earbuds, lock screen, headset buttons).
 *  Returns true when the command was claimed; false falls through to
 *  narration's own transport behaviour. */
export type MediaCommand = "play" | "pause" | "next" | "previous";

export interface TtsOptions {
  onCommand?: (cmd: MediaCommand) => boolean;
}
export function useSpeechSynthesis(opts?: TtsOptions): Tts {
  const [enabled, setEnabledState] = useState(false);
  const [browserTts, setBrowserTts] = useState(false);
  const [neuralTts, setNeuralTts] = useState(false);
  const [voices, setVoices] = useState<Array<{ id: string; label: string }>>([]);
  const [defaultVoice, setDefaultVoice] = useState<string | null>(null);

  // Engine discovery post-mount: server config decides neural,
  // window decides the fallback. SSR renders neither.
  useEffect(() => {
    const hasBrowser = "speechSynthesis" in window;
    setBrowserTts(hasBrowser);
    fetch("/api/tts")
      .then((r) => (r.ok ? r.json() : null))
      .then(
        (cfg: {
          provider?: string;
          model?: string;
          voices?: Array<{ id: string; label: string }>;
        } | null) => {
          if (cfg?.provider === "deepgram") {
            setNeuralTts(true);
            setVoices(cfg.voices ?? []);
            setDefaultVoice(cfg.model ?? null);
          }
        },
      )
      .catch(() => {});
  }, []);

  // Post-mount persistence read (SSR/hydration agreement).
  useEffect(() => {
    try {
      if (window.localStorage.getItem(STORAGE_KEY) === "1") {
        setEnabledState(true);
      }
    } catch {
      // Private mode et al. — persistence is best-effort.
    }
  }, []);

  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const neuralRef = useRef(false);
  neuralRef.current = neuralTts;

  // ------------------------------------------------------------------
  // Neural engine state. Two queues and one element:
  //
  //   textQueueRef — sentences awaiting synthesis
  //   playQueueRef — synthesized blobs awaiting playback
  //   chunksRef    — MP3 bytes of the sentence currently synthesizing
  //
  // Synthesis runs one sentence ahead of playback, so the element has
  // its next source ready before the current one ends.
  // ------------------------------------------------------------------
  const wsRef = useRef<WebSocket | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const textQueueRef = useRef<Array<{ text: string; voice?: string; speed?: number }>>([]);
  const playQueueRef = useRef<Array<{ url: string; text: string }>>([]);
  const chunksRef = useRef<BlobPart[]>([]);
  const inFlightRef = useRef(false);
  const playingRef = useRef(false);
  // Consecutive neural-socket failures — after a few, fall back
  // to the browser voices until the retry cooldown passes (see
  // NEURAL_RETRY_MS / retryNeural). Without this a dead endpoint
  // would make the neural engine reconnect forever and never say
  // a word. (The historical trigger — production running
  // react-router-serve with no WebSocket support — is gone:
  // bin/server.ts attaches the /api/tts WS; the remaining triggers
  // are voir restarts and flaky proxy legs.)
  const failCountRef = useRef(0);
  // When the fallback last tripped — the self-heal cooldown clock.
  const degradedAtRef = useRef(0);

  // playNext / pump are mutually recursive with the socket and
  // element callbacks, so both are held in refs and assigned below.
  const playNextRef = useRef<() => void>(() => {});
  const pumpRef = useRef<() => void>(() => {});

  // Media commands route through a ref so a handler whose identity
  // changes every render never re-registers the media session.
  const commandRef = useRef<TtsOptions["onCommand"]>(undefined);
  commandRef.current = opts?.onCommand;

  // Pause: the element keeps its src and currentTime, so resuming is
  // play() — no re-synthesis, no restart from the top of a sentence.
  const pausedRef = useRef(false);
  const [paused, setPaused] = useState(false);
  // The utterance currently loaded in the element, with its text:
  // the text is what lets resume() re-synthesize the same sentence
  // when the URL is gone (app killed, focus reset, tab evicted).
  const currentRef = useRef<{ url: string; text: string } | null>(null);
  // Hold-open: the quiet loop element + whether it should be running.
  const holdRef = useRef<HTMLAudioElement | null>(null);
  const holdOpenRef = useRef(false);
  // Mirrored as state so the panel can show whether the earbud path is
  // actually live — "pressed it and nothing happened" was previously
  // indistinguishable from "wrong app got the key".
  const [holdingOpen, setHoldingOpen] = useState(false);
  // Text of the sentence being synthesized; paired with its blob in
  // finishSentence so the queue carries both.
  const inFlightTextRef = useRef("");

  const releaseUrl = (url: string) => {
    try {
      URL.revokeObjectURL(url);
    } catch {}
  };

  /** Lock-screen / media-key identity: present it while audio is
   *  live, clear it when narration ends so a stale widget doesn't
   *  sit on the lock screen. */
  const setLockScreen = useCallback((on: boolean) => {
    if (!("mediaSession" in navigator)) return;
    // Dropping narration's identity must not drop the walk identity:
    // while held open, the session belongs to the turn loop.
    const title = on ? MEDIA_TITLE : holdOpenRef.current ? MEDIA_WALK : null;
    try {
      navigator.mediaSession.metadata = title
        ? new MediaMetadata({ title, artist: MEDIA_ARTIST, album: "voir" })
        : null;
      navigator.mediaSession.playbackState = title ? "playing" : "none";
    } catch {}
  }, []);

  /** Play the next synthesized sentence, if the element is free. */
  playNextRef.current = () => {
    const el = audioRef.current;
    // Paused means paused: don't advance to the next sentence behind
    // the user's back (the element fires `ended` on its own too).
    if (!el || playingRef.current || pausedRef.current) return;
    const item = playQueueRef.current.shift();
    if (item === undefined) {
      // Drained. Only clear the media session when nothing is left
      // to synthesize either (the pump refills this queue).
      if (!inFlightRef.current && textQueueRef.current.length === 0) {
        setLockScreen(false);
      }
      return;
    }
    playingRef.current = true;
    currentRef.current = item;
    setLockScreen(true);
    el.src = item.url;
    const started = el.play();
    if (started && typeof started.catch === "function") {
      started.catch(() => {
        // Blocked (no gesture yet) or an undecodable blob: drop it
        // and keep the chain moving rather than going silent.
        playingRef.current = false;
        releaseUrl(item.url);
        playNextRef.current();
      });
    }
  };

  const ensureAudio = useCallback((): HTMLAudioElement | null => {
    if (typeof Audio === "undefined") return null;
    const existing = audioRef.current;
    if (existing) return existing;
    const el = new Audio();
    el.preload = "auto";
    el.setAttribute("playsinline", "");
    el.addEventListener("ended", () => {
      const src = el.getAttribute("src");
      playingRef.current = false;
      if (src) {
        el.removeAttribute("src");
        releaseUrl(src);
      }
      playNextRef.current();
    });
    el.addEventListener("error", () => {
      const src = el.getAttribute("src");
      playingRef.current = false;
      if (src) {
        el.removeAttribute("src");
        releaseUrl(src);
      }
      playNextRef.current();
    });
    if ("mediaSession" in navigator) {
      try {
        // Transport controls in the notification / on the lock
        // screen / on the earbuds. Each command is offered to the
        // host first (the walking surface maps next/previous to
        // "skip this reply" / "replay that") and falls through to
        // narration's own transport when unclaimed — so the same
        // three buttons work whether or not a walk is running.
        const claim = (cmd: MediaCommand, fallback: () => void) => () => {
          const fn = commandRef.current;
          if (fn && fn(cmd)) return;
          fallback();
        };
        navigator.mediaSession.setActionHandler(
          "play",
          claim("play", () => {
            void el.play().catch(() => {});
          }),
        );
        navigator.mediaSession.setActionHandler("pause", claim("pause", () => el.pause()));
        navigator.mediaSession.setActionHandler("nexttrack", claim("next", () => {}));
        navigator.mediaSession.setActionHandler("previoustrack", claim("previous", () => {}));
        navigator.mediaSession.setActionHandler("stop", () => {
          el.pause();
          playQueueRef.current.forEach((i) => releaseUrl(i.url));
          playQueueRef.current = [];
          textQueueRef.current = [];
          currentRef.current = null;
          setLockScreen(false);
        });
      } catch {}
    }
    audioRef.current = el;
    return el;
  }, [setLockScreen]);

  const cancel = useCallback(() => {
    textQueueRef.current = [];
    playQueueRef.current.forEach((i) => releaseUrl(i.url));
    playQueueRef.current = [];
    chunksRef.current = [];
    inFlightRef.current = false;
    playingRef.current = false;
    currentRef.current = null;
    pausedRef.current = false;
    setPaused(false);
    const el = audioRef.current;
    if (el) {
      const src = el.getAttribute("src");
      try {
        el.pause();
      } catch {}
      el.removeAttribute("src");
      if (src) releaseUrl(src);
    }
    const ws = wsRef.current;
    wsRef.current = null;
    if (ws && ws.readyState <= WebSocket.OPEN) {
      ws.onclose = null;
      try {
        ws.close();
      } catch {}
    }
    setLockScreen(false);
    if ("speechSynthesis" in window) window.speechSynthesis.cancel();
  }, [setLockScreen]);

  const setEnabled = useCallback(
    (v: boolean) => {
      setEnabledState(v);
      try {
        window.localStorage.setItem(STORAGE_KEY, v ? "1" : "0");
      } catch {}
      if (!v) cancel();
    },
    [cancel],
  );

  /** The socket said "end": this sentence's audio is complete. Queue
   *  the blob, kick playback, and immediately start the next
   *  sentence — synthesis stays one sentence ahead of the voice. */
  const finishSentence = useCallback(() => {
    const parts = chunksRef.current;
    chunksRef.current = [];
    inFlightRef.current = false;
    if (parts.length > 0) {
      const blob = new Blob(parts, { type: "audio/mpeg" });
      // A handful of bytes is a truncated frame or an empty
      // synthesis — playing it would be a click, not a word.
      if (blob.size > 512) {
        playQueueRef.current.push({ url: URL.createObjectURL(blob), text: inFlightTextRef.current });
        playNextRef.current();
      }
    }
    pumpRef.current();
  }, []);

  const ensureSocket = useCallback((): WebSocket | null => {
    const existing = wsRef.current;
    if (existing && existing.readyState <= WebSocket.OPEN) return existing;
    const proto = location.protocol === "https:" ? "wss" : "ws";
    const ws = new WebSocket(`${proto}://${location.host}/api/tts`);
    ws.binaryType = "arraybuffer";
    wsRef.current = ws;
    ws.onmessage = (e) => {
      if (typeof e.data !== "string") {
        chunksRef.current.push(e.data as ArrayBuffer);
        return;
      }
      let msg: { type?: string };
      try {
        msg = JSON.parse(e.data) as { type?: string };
      } catch {
        return;
      }
      if (msg.type === "end") {
        finishSentence();
      } else if (msg.type === "error") {
        chunksRef.current = [];
        inFlightRef.current = false;
        pumpRef.current();
      }
    };
    ws.onopen = () => {
      failCountRef.current = 0;
    };
    ws.onclose = () => {
      if (wsRef.current === ws) wsRef.current = null;
      chunksRef.current = [];
      inFlightRef.current = false;
      // Fall back to browser voices after repeated connection
      // failures — drain the queue through speechSynthesis so the
      // narration still happens, just less beautifully.
      failCountRef.current += 1;
      if (failCountRef.current >= 3) {
        setNeuralTts(false);
        neuralRef.current = false;
        degradedAtRef.current = Date.now();
        const pending = textQueueRef.current;
        textQueueRef.current = [];
        if ("speechSynthesis" in window) {
          for (const { text } of pending) {
            const u = new SpeechSynthesisUtterance(text);
            u.lang = navigator.language;
            window.speechSynthesis.speak(u);
          }
        }
        return;
      }
      pumpRef.current();
    };
    return ws;
  }, [finishSentence]);

  const speakNeural = useCallback((text: string, voice?: string, speed?: number) => {
    textQueueRef.current.push({ text, voice, speed });
    pumpRef.current();
  }, []);

  // One sentence at a time: send the next when the previous one has
  // been synthesized, not when it has been spoken (see finishSentence).
  pumpRef.current = () => {
    if (inFlightRef.current || textQueueRef.current.length === 0) return;
    const next = textQueueRef.current.shift();
    if (next === undefined) return;
    inFlightRef.current = true;
    inFlightTextRef.current = next.text;
    chunksRef.current = [];
    const ws = ensureSocket();
    if (!ws) {
      inFlightRef.current = false;
      return;
    }
    const send = () =>
      ws.send(
        JSON.stringify({
          type: "speak",
          text: next.text,
          // Lock-screen playback needs a container the element can
          // decode; the server passes this through to the provider.
          encoding: "mp3",
          ...(next.voice ? { voice: next.voice } : {}),
          ...(next.speed ? { speed: next.speed } : {}),
        }),
      );
    if (ws.readyState === WebSocket.OPEN) send();
    else ws.onopen = () => send();
  };

  const preparePlayback = useCallback(() => {
    const el = ensureAudio();
    if (el && !playingRef.current && playQueueRef.current.length === 0) {
      // Unlock: both mobile platforms refuse a programmatic play()
      // until the element has played once inside a gesture. Twenty
      // milliseconds of silence is inaudible and enough.
      try {
        el.src = silentWavUrl();
        const started = el.play();
        if (started && typeof started.then === "function") {
          started.then(() => el.pause()).catch(() => {});
        }
      } catch {}
    }
    if ("speechSynthesis" in window) {
      // Warm the browser voices (iOS populates them lazily).
      void window.speechSynthesis.getVoices();
    }
  }, [ensureAudio]);

  /** Self-heal: flip back to the neural engine once the cooldown
   *  has passed. Called from speak() and on foreground return —
   *  the engine only got here by failing three connections in a
   *  row, and "stays degraded until the next reload" was a
   *  maintenance-restart footgun. A still-broken server re-trips
   *  the 3-strike (a fresh window) and degrades again. */
  const retryNeural = useCallback(() => {
    if (neuralRef.current) return;
    if (Date.now() - degradedAtRef.current < NEURAL_RETRY_MS) return;
    degradedAtRef.current = 0;
    failCountRef.current = 0;
    setNeuralTts(true);
    neuralRef.current = true;
  }, []);

  // Foreground return is the natural retry point on a phone: the
  // tab backgrounded through the outage and came back after it.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === "visible") retryNeural();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [retryNeural]);

  const speak = useCallback(
    (text: string, sopts?: { force?: boolean; voice?: string; speed?: number }) => {
      if (!text) return;
      if (!enabledRef.current && !sopts?.force) return;
      if (!neuralRef.current) retryNeural();
      if (neuralRef.current) {
        preparePlayback();
        speakNeural(text, sopts?.voice, sopts?.speed);
        return;
      }
      if ("speechSynthesis" in window) {
        const u = new SpeechSynthesisUtterance(text);
        u.lang = navigator.language;
        if (sopts?.speed && sopts.speed >= 0.5 && sopts.speed <= 2) {
          u.rate = sopts.speed; // browser fallback has 0.1–10, kept sane
        }
        window.speechSynthesis.speak(u);
      }
    },
    [preparePlayback, speakNeural, retryNeural],
  );

  const speaking = useCallback(() => {
    if (neuralRef.current) {
      const el = audioRef.current;
      return (
        textQueueRef.current.length > 0 ||
        playQueueRef.current.length > 0 ||
        inFlightRef.current ||
        (el !== null && !el.paused && !el.ended)
      );
    }
    if ("speechSynthesis" in window) {
      return window.speechSynthesis.speaking || window.speechSynthesis.pending;
    }
    return false;
  }, []);

  /** Hold narration where it is. The element keeps its source and its
   *  position, so resume continues mid-word; synthesis stops so we
   *  don't buy audio nobody is listening to. */
  const pause = useCallback(() => {
    pausedRef.current = true;
    setPaused(true);
    const el = audioRef.current;
    if (el && !el.paused) {
      try {
        el.pause();
      } catch {}
    }
    if ("mediaSession" in navigator) {
      try {
        navigator.mediaSession.playbackState = "paused";
      } catch {}
    }
  }, []);

  /** Continue. Fast path: the element still has the sentence loaded,
   *  so play() continues from the exact word. If the source is gone
   *  (app killed, audio focus reset, tab evicted) re-synthesize that
   *  sentence from its start — a repeated clause reads as intentional,
   *  whereas starting mid-clause reads as a glitch. */
  const resume = useCallback(() => {
    pausedRef.current = false;
    setPaused(false);
    const el = audioRef.current;
    if (!el) return;
    setLockScreen(true);
    if (el.getAttribute("src") && el.currentTime > 0) {
      void el.play().catch(() => {});
      return;
    }
    const current = currentRef.current;
    if (current) {
      currentRef.current = null;
      textQueueRef.current.unshift({ text: current.text });
      pumpRef.current();
      return;
    }
    playNextRef.current();
  }, [setLockScreen]);

  const position = useCallback(() => {
    const el = audioRef.current;
    const current = currentRef.current;
    if (!el || !current) return null;
    return {
      text: current.text,
      elapsedMs: el.currentTime * 1000,
      durationMs: Number.isFinite(el.duration) ? el.duration * 1000 : 0,
    };
  }, []);

  /** Keep the media session alive — and therefore keep owning the
   *  earbud buttons — while walk mode is on. First call has to come
   *  from a gesture (the Voice tap); a blocked play() is not fatal,
   *  it just means the next tap will do it. */
  const setHoldOpen = useCallback(
    (on: boolean) => {
      holdOpenRef.current = on;
      if (on) {
        let el = holdRef.current;
        if (!el) {
          el = new Audio(quietLoopUrl());
          el.loop = true;
          el.preload = "auto";
          el.setAttribute("playsinline", "");
          holdRef.current = el;
        }
        try {
          const started = el.play();
          if (started && typeof started.then === "function") {
            started
              .then(() => setHoldingOpen(true))
              .catch(() => setHoldingOpen(false));
          } else {
            setHoldingOpen(true);
          }
        } catch {
          setHoldingOpen(false);
        }
        if (!playingRef.current) setLockScreen(false); // → walk identity
        return;
      }
      const el = holdRef.current;
      if (el) {
        try {
          el.pause();
        } catch {}
      }
      setHoldingOpen(false);
      if (!playingRef.current) setLockScreen(false); // → cleared
    },
    [setLockScreen],
  );

  const setCommandHandler = useCallback(
    (fn: ((cmd: MediaCommand) => boolean) | null) => {
      commandRef.current = fn ?? undefined;
    },
    [],
  );

  // Leaving the chat must not leave a reply talking over the folder
  // list — nor an inaudible loop running forever.
  useEffect(
    () => () => {
      cancel();
      setHoldOpen(false);
    },
    [cancel, setHoldOpen],
  );

  return {
    supported: neuralTts || browserTts,
    engine: neuralTts ? "neural" : browserTts ? "browser" : null,
    voices,
    defaultVoice,
    enabled,
    setEnabled,
    speak,
    cancel,
    speaking,
    preparePlayback,
    paused,
    pause,
    resume,
    position,
    setCommandHandler,
    setHoldOpen,
    holdingOpen,
  };
}
