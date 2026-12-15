import { readAloudSpeech, splitReadAloudSpans } from "@t3tools/shared/read-aloud";
import type { SpeechPlayback } from "./readAloud.ts";

/** An assistant reply as it streams; `done` once it stops changing. */
export type VoiceReply = { readonly id: string; readonly text: string; readonly done: boolean };

export type VoiceConversationPhase =
  | "waiting"
  | "speaking"
  | "listening"
  | "capturing"
  | "sending"
  | "following-up";

/** How a capture the conversation started ended. */
export type VoiceCaptureOutcome = "sent" | "empty" | "failed" | "cancelled";

export const VOICE_CONVERSATION_TIMINGS = { listenMs: 5000, followUpMs: 4000, silenceMs: 800 };

// Microphone levels on the worklet's scale (smoothed RMS×4, 0..1), about 20 a second. Tuned against
// the webrtcvad thresholds of the voice mode prototype: speech is 4 loud levels out of the last 6.
const SPEECH_LEVEL = 0.12;
const SPEECH_WINDOW = 6;
const SPEECH_LOUD_LEVELS = 4;
const LEVEL_INTERVAL_MS = 50;
// Talking over speech needs louder, longer speech than listening does, so the speakers' echo left
// after cancellation cannot interrupt it, and waits out the start of each segment's output.
const BARGE_IN_LEVEL = 0.25;
const BARGE_IN_WINDOW = 8;
const BARGE_IN_LOUD_LEVELS = 6;
const BARGE_IN_GRACE_MS = 250;
// What the user says is sent at this length, as in the prototype; a send that never settles gives up.
const MAX_CAPTURE_MS = 180_000;
const SEND_TIMEOUT_MS = 60_000;

type VoiceConversationSnapshot = { readonly phase: VoiceConversationPhase };

// The end of a sentence or of a block. The line after the last newline may still be growing.
const SENTENCE_BOUNDARY = /[.!?؟۔।॥]["'”’)\]]*\s+|[。！？]|\n/gu;
// Cheap precheck on streamed text: a parse can only find a new sentence after one of these.
const BOUNDARY_CHARACTER = /[.!?؟۔।॥。！？\n]/u;
// A boundary at the very end of the text, which needs more text after it to count.
const TRAILING_BOUNDARY = /[.!?؟۔।॥。！？\n]["'”’)\]\s]*$/u;

/**
 * The speech for the complete sentences of `markdown` after markdown offset `consumed`, without
 * code blocks, and the markdown offset spoken through; null when there is nothing new. Markdown
 * offsets, not speech offsets, keep markup that parses differently later from repeating speech.
 */
// Only a whole short utterance counts, so "stop using that library" still reaches the agent.
const STOP_COMMANDS = new Set([
  "stop",
  "voice off",
  "end conversation",
  "end voice conversation",
  "stop voice conversation",
  "stop listening",
]);

/** Whether `transcript` is only a spoken command to end voice conversation. */
export function isVoiceStopCommand(transcript: string): boolean {
  const words = transcript
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .filter(Boolean);
  return STOP_COMMANDS.has(words.join(" "));
}

export function takeSpokenText(
  markdown: string,
  consumed: number,
  done: boolean,
): { text: string; consumed: number } | null {
  const speech = readAloudSpeech(markdown, true);
  const start = speech.sources.findIndex((source) => source >= consumed);
  if (start === -1) return null;
  let end = done ? speech.text.length : -1;
  if (!done) {
    const lastText = speech.text.search(/\S\s*$/u);
    for (const match of speech.text.matchAll(SENTENCE_BOUNDARY)) {
      const after = match.index + match[0].length;
      if (match.index >= start && after <= lastText) end = after;
    }
  }
  if (end <= start) return null;
  let spokenThrough = consumed;
  for (let index = end - 1; index >= start; index--) {
    const source = speech.sources[index] ?? -1;
    if (source >= 0) {
      spokenThrough = source + 1;
      break;
    }
  }
  const text = speech.text.slice(start, end).trim();
  return text ? { text, consumed: spokenThrough } : null;
}

/**
 * A voice conversation in one thread. Reads replies aloud sentence by sentence as they stream,
 * through `prepare`, one segment prepared ahead. Once a turn has ended and everything is spoken, it
 * listens through `capture`, sends after a pause in speech and listens again for a follow-up.
 * Talking over speech stops it and captures what the user says instead.
 */
export function createVoiceConversation(deps: {
  readonly prepare: (text: string, signal: AbortSignal) => Promise<SpeechPlayback>;
  readonly cue: (kind: "listen" | "stop") => void;
  /**
   * Dictation into the thread's composer; `finish` sends what it transcribes. A capture started
   * with `preroll` begins with the audio from just before it, as speech is already under way.
   */
  readonly capture: {
    readonly start: (options?: { readonly preroll: boolean }) => void;
    readonly cancel: () => void;
    readonly finish: () => void;
    /** The capture is still turning speech into text, which can take long on a slow local model. */
    readonly transcribing: () => boolean;
  };
  /** False while the composer holds something voice must not send or answer, or `capture` cannot record. */
  readonly canListen: () => boolean;
  readonly timings: () => { listenMs: number; followUpMs: number; silenceMs: number };
  /** Called when speech starts after a quiet moment, so other speech can stop. */
  readonly onSpeakingStart: () => void;
  /** Speech failed with `error`, or a capture failed (null) where the composer shows why. */
  readonly onError: (error: unknown) => void;
}) {
  let snapshot: VoiceConversationSnapshot = { phase: "waiting" };
  const listeners = new Set<() => void>();
  // Loudness of the latest levels, and the run of quiet ones; both start over with each phase.
  let recentLevels: boolean[] = [];
  let quietLevels = 0;
  const publish = (phase: VoiceConversationPhase) => {
    if (snapshot.phase === phase) return;
    snapshot = { phase };
    recentLevels = [];
    quietLevels = 0;
    for (const listener of listeners) listener();
  };
  // Infinity once a reply is spoken through or skipped.
  const consumed = new Map<string, number>();
  // Each reply's length so far, Infinity once it is done.
  const knownLength = new Map<string, number>();
  // How much of each reply the boundary precheck has looked at.
  const seenLength = new Map<string, number>();
  let started = false;
  // Until a reply is seen or a turn runs, finished replies may be the thread's history loading.
  let historyLoading = false;
  let busy = false;
  // A turn ended and the conversation has not listened since.
  let replyEnded = false;
  // The open capture interrupted speech.
  let interrupted = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let pending = "";
  let playback: SpeechPlayback | null = null;
  let next: Promise<SpeechPlayback> | null = null;
  // One per uninterrupted speaking run, so an environment's catalog is fetched once per run.
  let owner: AbortController | null = null;
  // Levels to ignore while the segment that just started playing gets going.
  let graceLevels = 0;

  const clearTimer = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };

  const after = (ms: number, run: () => void) => {
    clearTimer();
    // oxlint-disable-next-line effecttsgo/global-timers -- The conversation runs outside an Effect runtime.
    timer = setTimeout(() => {
      timer = null;
      run();
    }, ms);
  };

  const captureOpen = () =>
    snapshot.phase === "listening" ||
    snapshot.phase === "capturing" ||
    snapshot.phase === "following-up";

  const take = (signal: AbortSignal) => {
    // Platform voices cap an utterance's length, so a long backlog is read in pieces.
    const [first] = splitReadAloudSpans(pending);
    const text = first?.text ?? "";
    pending = first ? pending.slice(first.start + first.text.length).trim() : "";
    const prepared = deps.prepare(text, signal);
    // A segment prepared ahead may be dropped before anything awaits it.
    prepared.catch(() => {});
    return prepared;
  };

  /** Marks the replies so far as spoken: all of each (`rest`), or only the text streamed so far. */
  const skipReplies = (rest: boolean) => {
    for (const [id, length] of knownLength)
      consumed.set(id, Math.max(consumed.get(id) ?? 0, rest ? Infinity : length));
  };

  const halt = (phase: "waiting" | "capturing" = "waiting") => {
    clearTimer();
    owner?.abort();
    owner = null;
    playback?.stop();
    playback = null;
    void next?.then(
      (dropped) => dropped.stop(),
      () => {},
    );
    next = null;
    pending = "";
    publish(phase);
  };

  // The send settles through `captureSettled`, which clears this. A transcript still being worked
  // on gets more time; a send that was dropped, leaving the microphone recording, is given up.
  const watchSend = () =>
    after(SEND_TIMEOUT_MS, () => {
      if (deps.capture.transcribing()) return watchSend();
      deps.capture.cancel();
      publish("waiting");
      pump();
      maybeListen();
    });

  const send = () => {
    watchSend();
    publish("sending");
    deps.capture.finish();
  };

  const capture = () => {
    publish("capturing");
    after(MAX_CAPTURE_MS, send);
  };

  const bargeIn = () => {
    skipReplies(false);
    halt("capturing");
    interrupted = true;
    after(MAX_CAPTURE_MS, send);
    deps.capture.start({ preroll: true });
  };

  /** Opens a capture window of `ms`; `onTimeout` runs when nobody spoke in it. */
  const openWindow = (phase: "listening" | "following-up", ms: number, onTimeout: () => void) => {
    clearTimer();
    interrupted = false;
    deps.capture.start();
    publish(phase);
    after(ms, () => {
      deps.capture.cancel();
      publish("waiting");
      onTimeout();
      // A turn that ended while the window was open still owes the user a turn to listen.
      maybeListen();
    });
  };

  const listen = () => openWindow("listening", deps.timings().listenMs, () => deps.cue("stop"));

  const maybeListen = () => {
    if (!started || snapshot.phase !== "waiting" || owner || pending) return;
    if (!replyEnded || busy || !deps.canListen()) return;
    replyEnded = false;
    deps.cue("listen");
    listen();
  };

  const speak = async (run: AbortController) => {
    try {
      while (next) {
        const current = await next;
        // An interrupt stops the segment through `next` or `playback`, whichever holds it.
        if (owner !== run) return;
        next = null;
        playback = current;
        await current.play();
        if (owner !== run) return;
        graceLevels = BARGE_IN_GRACE_MS / LEVEL_INTERVAL_MS;
        if (pending && !next) next = take(run.signal);
        await current.finished;
        if (owner !== run) return;
        playback = null;
        current.stop();
        if (pending && !next) next = take(run.signal);
      }
      owner = null;
      publish("waiting");
      maybeListen();
    } catch (error) {
      if (owner !== run) return;
      halt();
      deps.onError(error);
    }
  };

  const pump = () => {
    if (!started || !pending) return;
    // What arrives while the user speaks or their words are sent plays once the send settles.
    if (snapshot.phase === "capturing" || snapshot.phase === "sending") return;
    if (snapshot.phase === "listening" || snapshot.phase === "following-up") {
      // Speech pre-empts the window. A reply's late tail still owes the user a turn to listen.
      if (snapshot.phase === "listening" && !busy) replyEnded = true;
      clearTimer();
      deps.capture.cancel();
    }
    if (owner) {
      if (playback && !next) next = take(owner.signal);
      return;
    }
    const run = new AbortController();
    owner = run;
    deps.onSpeakingStart();
    publish("speaking");
    next = take(run.signal);
    void speak(run);
  };

  /** `loaded` is false while the thread's items have not loaded yet. */
  const update = (latest: ReadonlyArray<VoiceReply>, loaded = true) => {
    if (!started) return;
    // The first replies of a thread that loads after the start are its history.
    const loading = historyLoading;
    if (loaded) historyLoading = false;
    // Replies that show up before ones already known are older history loading, not new replies.
    const lastKnown = latest.findLastIndex((reply) => consumed.has(reply.id));
    for (const [index, reply] of latest.entries()) {
      const history = index < lastKnown || (loading && reply.done);
      const spoken = consumed.get(reply.id) ?? (history ? Infinity : 0);
      consumed.set(reply.id, spoken);
      knownLength.set(reply.id, reply.done ? Infinity : reply.text.length);
      if (spoken === Infinity) continue;
      const seen = seenLength.get(reply.id) ?? 0;
      const trailing = TRAILING_BOUNDARY.exec(reply.text)?.[0].length ?? 0;
      seenLength.set(reply.id, reply.text.length - trailing);
      if (!reply.done && !BOUNDARY_CHARACTER.test(reply.text.slice(seen))) continue;
      const taken = takeSpokenText(reply.text, spoken, reply.done);
      if (taken) pending = pending ? `${pending} ${taken.text}` : taken.text;
      consumed.set(reply.id, reply.done ? Infinity : (taken?.consumed ?? spoken));
    }
    pump();
  };

  return {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    /**
     * Starts with the thread's replies: finished ones are not read, a streaming one is. The same
     * holds for the first replies to arrive when the thread has not `loaded` yet. In an idle thread
     * it listens right away.
     */
    start(latest: ReadonlyArray<VoiceReply>, threadBusy: boolean, loaded = true) {
      started = true;
      historyLoading = true;
      busy = threadBusy;
      replyEnded = !threadBusy;
      update(latest, loaded);
      maybeListen();
    },
    update,
    /** Whether the thread is running a turn; a turn that ends lets the conversation listen. */
    setBusy(threadBusy: boolean) {
      if (busy === threadBusy) return;
      busy = threadBusy;
      replyEnded = !threadBusy;
      maybeListen();
    },
    /** A microphone level, about 20 a second, on the worklet's scale (smoothed RMS×4, 0..1). */
    level(level: number) {
      if (snapshot.phase === "speaking") {
        if (!playback) return;
        if (graceLevels > 0) {
          graceLevels--;
          return;
        }
        recentLevels.push(level >= BARGE_IN_LEVEL);
        if (recentLevels.length > BARGE_IN_WINDOW) recentLevels.shift();
        if (recentLevels.filter(Boolean).length < BARGE_IN_LOUD_LEVELS || !deps.canListen()) return;
        bargeIn();
        return;
      }
      if (snapshot.phase === "capturing") {
        quietLevels = level >= SPEECH_LEVEL ? 0 : quietLevels + 1;
        if (quietLevels * LEVEL_INTERVAL_MS < deps.timings().silenceMs) return;
        send();
        return;
      }
      if (snapshot.phase !== "listening" && snapshot.phase !== "following-up") return;
      // Right after a send, echo or room noise must not add to it, so a follow-up needs barge-in speech.
      const strict = snapshot.phase === "following-up";
      const loudLevels = strict ? BARGE_IN_LOUD_LEVELS : SPEECH_LOUD_LEVELS;
      recentLevels.push(level >= (strict ? BARGE_IN_LEVEL : SPEECH_LEVEL));
      if (recentLevels.length > (strict ? BARGE_IN_WINDOW : SPEECH_WINDOW)) recentLevels.shift();
      if (recentLevels.filter(Boolean).length < loudLevels) return;
      capture();
    },
    /** How the capture the conversation started ended. */
    captureSettled(outcome: VoiceCaptureOutcome) {
      if (!captureOpen() && snapshot.phase !== "sending") return;
      clearTimer();
      if (outcome === "failed") {
        halt();
        deps.onError(null);
        return;
      }
      // The rest of a reply the user talked over answers what came before what they said.
      if (outcome === "sent" && interrupted) {
        skipReplies(true);
        pending = "";
      }
      if (snapshot.phase === "sending" && !pending && deps.canListen()) {
        if (outcome === "sent") {
          openWindow("following-up", deps.timings().followUpMs, () => {});
          return;
        }
        // Nothing was recognized: listen again, without a cue.
        if (outcome === "empty") {
          listen();
          return;
        }
      }
      publish("waiting");
      pump();
      maybeListen();
    },
    /** The user typed in the composer: an open capture stops, so the draft and its send stay theirs. */
    typed() {
      if (!captureOpen()) return;
      const listening = snapshot.phase === "listening";
      clearTimer();
      deps.capture.cancel();
      if (listening) deps.cue("stop");
      publish("waiting");
      pump();
    },
    /**
     * The user sent a message: stop speaking. The replies so far are never read again, even one
     * that goes on streaming, since its rest answers what came before the message. The
     * conversation's own send is not one of these.
     */
    messageSent() {
      if (snapshot.phase === "sending") return;
      // A capture under way is the composer's to finish: the user pressed Send.
      halt();
      replyEnded = false;
      skipReplies(true);
    },
    /** Stops everything; `start` begins again. */
    dispose() {
      if (captureOpen()) deps.capture.cancel();
      halt();
      started = false;
      busy = false;
      replyEnded = false;
      consumed.clear();
      knownLength.clear();
      seenLength.clear();
    },
  };
}
