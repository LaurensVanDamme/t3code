import { readAloudSpeech, splitReadAloudSpans } from "@t3tools/shared/read-aloud";
import type { SpeechPlayback } from "./readAloud.ts";

/** An assistant reply as it streams; `done` once it stops changing. */
export type VoiceReply = { readonly id: string; readonly text: string; readonly done: boolean };

export type VoiceConversationPhase = "waiting" | "speaking";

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
 * Reads a thread's replies aloud sentence by sentence as they stream, through `prepare`, with at
 * most one segment prepared ahead of the one playing.
 */
export function createVoiceConversation(deps: {
  readonly prepare: (text: string, signal: AbortSignal) => Promise<SpeechPlayback>;
  /** Called when speech starts after a quiet moment, so other speech can stop. */
  readonly onSpeakingStart: () => void;
  readonly onError: (error: unknown) => void;
}) {
  let snapshot: VoiceConversationSnapshot = { phase: "waiting" };
  const listeners = new Set<() => void>();
  const publish = (phase: VoiceConversationPhase) => {
    if (snapshot.phase === phase) return;
    snapshot = { phase };
    for (const listener of listeners) listener();
  };
  // Infinity once a reply is spoken through or skipped.
  const consumed = new Map<string, number>();
  // How much of each reply the boundary precheck has looked at.
  const seenLength = new Map<string, number>();
  let started = false;
  let pending = "";
  let playback: SpeechPlayback | null = null;
  let next: Promise<SpeechPlayback> | null = null;
  // One per uninterrupted speaking run, so an environment's catalog is fetched once per run.
  let owner: AbortController | null = null;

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

  const halt = () => {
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
    publish("waiting");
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
        if (pending && !next) next = take(run.signal);
        await current.finished;
        if (owner !== run) return;
        playback = null;
        current.stop();
        if (pending && !next) next = take(run.signal);
      }
      owner = null;
      publish("waiting");
    } catch (error) {
      if (owner !== run) return;
      halt();
      deps.onError(error);
    }
  };

  const pump = () => {
    if (!started || !pending) return;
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

  const update = (latest: ReadonlyArray<VoiceReply>) => {
    if (!started) return;
    // Replies that show up before ones already known are older history loading, not new replies.
    const lastKnown = latest.findLastIndex((reply) => consumed.has(reply.id));
    for (const [index, reply] of latest.entries()) {
      const spoken = consumed.get(reply.id) ?? (index < lastKnown ? Infinity : 0);
      consumed.set(reply.id, spoken);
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
    /** Starts with the thread's replies: finished ones are not read, a streaming one is. */
    start(latest: ReadonlyArray<VoiceReply>) {
      started = true;
      for (const reply of latest) if (reply.done) consumed.set(reply.id, Infinity);
      update(latest);
    },
    update,
    /**
     * The user sent a message: stop speaking. The replies so far are never read again, even one
     * that goes on streaming, since its rest answers what came before the message.
     */
    messageSent() {
      halt();
      for (const id of consumed.keys()) consumed.set(id, Infinity);
    },
    /** Stops everything; `start` begins again. */
    dispose() {
      halt();
      started = false;
      consumed.clear();
      seenLength.clear();
    },
  };
}
