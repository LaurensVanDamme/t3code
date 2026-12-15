import { expect, it, vi } from "vite-plus/test";
import type { SpeechPlayback } from "./readAloud.ts";
import {
  isVoiceStopCommand,
  createVoiceConversation,
  takeSpokenText,
  VOICE_CONVERSATION_TIMINGS,
} from "./voiceConversation.ts";

function deferred<A>() {
  let resolve: (value: A) => void = () => {};
  const promise = new Promise<A>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const FENCE_OPEN = "Intro text.\n\n```ts\nconst a = 1. b = 2.\n";

it.each([
  {
    name: "holds back a partial last sentence while streaming",
    steps: [["First sentence. Second sen", false]],
    spoken: ["First sentence."],
  },
  {
    name: "speaks only what was added since the last call, across re-parsed markup",
    steps: [
      ["One. Two. Thr", false],
      ["One. Two. Three is **here**. Fo", false],
    ],
    spoken: ["One. Two.", "Three is here."],
  },
  {
    name: "never speaks a fenced code block, open or closed",
    steps: [
      [FENCE_OPEN, false],
      [`${FENCE_OPEN}\`\`\`\n\nAfter it. More`, false],
    ],
    spoken: ["Intro text.\nAfter it."],
  },
  {
    name: "flushes the tail once the reply is done",
    steps: [
      ["Last words", false],
      ["Last words without a stop", true],
    ],
    spoken: ["Last words without a stop."],
  },
] satisfies ReadonlyArray<{
  name: string;
  steps: ReadonlyArray<readonly [string, boolean]>;
  spoken: ReadonlyArray<string>;
}>)("takeSpokenText $name", ({ steps, spoken }) => {
  let consumed = 0;
  const said: string[] = [];
  for (const [markdown, done] of steps) {
    const taken = takeSpokenText(markdown, consumed, done);
    if (!taken) continue;
    said.push(taken.text);
    consumed = taken.consumed;
  }
  expect(said).toEqual(spoken);
});

it("reads only the reply streaming when it starts, and stops for good when a message is sent", async () => {
  const started = deferred<void>();
  const stop = vi.fn();
  const prepare = vi.fn(async (): Promise<SpeechPlayback> => ({
    play: async () => started.resolve(),
    pause: () => {},
    stop,
    finished: new Promise<void>(() => {}),
  }));
  const conversation = createVoiceConversation({
    prepare,
    cue: () => {},
    capture: { start: () => {}, cancel: () => {}, finish: () => {}, transcribing: () => false },
    canListen: () => true,
    timings: () => VOICE_CONVERSATION_TIMINGS,
    onSpeakingStart: () => {},
    onError: () => {},
  });
  const finished = { id: "finished", text: "Already answered.", done: true };
  const reply = { id: "reply", text: "One. Two. Thr", done: false };
  // It can start before the thread's items have loaded.
  conversation.start([], true, false);
  conversation.update([], false);
  conversation.update([finished, reply]);
  await started.promise;
  expect(prepare).toHaveBeenCalledWith("One. Two.", expect.any(AbortSignal));

  // Older history loading in ahead of known replies is not read either.
  conversation.update([{ id: "older", text: "Older answer.", done: true }, finished, reply]);
  expect(prepare).toHaveBeenCalledTimes(1);

  conversation.messageSent();
  expect(stop).toHaveBeenCalled();
  expect(conversation.getSnapshot().phase).toBe("waiting");

  conversation.update([{ id: "reply", text: "One. Two. Three. Four.", done: true }]);
  expect(prepare).toHaveBeenCalledTimes(1);

  // The answer to the sent message is read.
  conversation.update([
    { id: "reply", text: "One. Two. Three. Four.", done: true },
    { id: "answer", text: "New answer.", done: true },
  ]);
  expect(prepare).toHaveBeenLastCalledWith("New answer.", expect.any(AbortSignal));
});

it("treats only a whole short stop phrase as a stop command", () => {
  expect(isVoiceStopCommand("Stop.")).toBe(true);
  expect(isVoiceStopCommand(" Voice off! ")).toBe(true);
  expect(isVoiceStopCommand("End conversation")).toBe(true);
  expect(isVoiceStopCommand("Stop using that library.")).toBe(false);
  expect(isVoiceStopCommand("Can we stop here?")).toBe(false);
  expect(isVoiceStopCommand("")).toBe(false);
});

it("reads the first reply of a loaded thread without replies when it arrives finished", () => {
  const prepare = vi.fn(async (): Promise<SpeechPlayback> => ({
    play: async () => {},
    pause: () => {},
    stop: () => {},
    finished: new Promise<void>(() => {}),
  }));
  const conversation = createVoiceConversation({
    prepare,
    cue: () => {},
    capture: { start: () => {}, cancel: () => {}, finish: () => {}, transcribing: () => false },
    canListen: () => true,
    timings: () => VOICE_CONVERSATION_TIMINGS,
    onSpeakingStart: () => {},
    onError: () => {},
  });
  // The turn is already running, so no busy change marks the reply as new.
  conversation.start([], true);
  conversation.update([{ id: "answer", text: "Hello there.", done: true }]);
  expect(prepare).toHaveBeenCalledWith("Hello there.", expect.any(AbortSignal));
  conversation.dispose();
});

it("listens after a turn, gives up on silence, sends after a pause and follows up", () => {
  vi.useFakeTimers();
  try {
    const cue = vi.fn();
    const capture = {
      start: vi.fn(),
      cancel: vi.fn(),
      finish: vi.fn(),
      transcribing: vi.fn(() => false),
    };
    const conversation = createVoiceConversation({
      prepare: vi.fn(),
      cue,
      capture,
      canListen: () => true,
      timings: () => VOICE_CONVERSATION_TIMINGS,
      onSpeakingStart: () => {},
      onError: () => {},
    });
    const { listenMs, followUpMs, silenceMs } = VOICE_CONVERSATION_TIMINGS;
    const levels = (level: number, count: number) => {
      for (let index = 0; index < count; index++) conversation.level(level);
    };
    const turn = () => {
      conversation.setBusy(true);
      conversation.setBusy(false);
    };
    const phase = () => conversation.getSnapshot().phase;

    conversation.start([], true);
    conversation.setBusy(false);
    expect(cue).toHaveBeenLastCalledWith("listen");
    expect(capture.start).toHaveBeenCalledTimes(1);
    expect(phase()).toBe("listening");

    levels(0.01, 20);
    vi.advanceTimersByTime(listenMs);
    expect(capture.cancel).toHaveBeenCalledTimes(1);
    expect(cue).toHaveBeenLastCalledWith("stop");
    expect(phase()).toBe("waiting");

    turn();
    levels(0.5, 3);
    expect(phase()).toBe("listening");
    levels(0.5, 1);
    expect(phase()).toBe("capturing");
    // The window ends once speech starts.
    vi.advanceTimersByTime(listenMs);
    expect(phase()).toBe("capturing");
    levels(0.01, silenceMs / 50 - 1);
    expect(capture.finish).not.toHaveBeenCalled();
    levels(0.01, 1);
    expect(capture.finish).toHaveBeenCalledTimes(1);
    expect(phase()).toBe("sending");

    // The composer reports the conversation's own send.
    conversation.messageSent();
    expect(phase()).toBe("sending");

    conversation.captureSettled("sent");
    expect(phase()).toBe("following-up");
    expect(capture.start).toHaveBeenCalledTimes(3);
    // Echo right after a send is not a follow-up: that needs speech loud enough to talk over a reply.
    levels(0.2, 8);
    expect(phase()).toBe("following-up");
    // A turn that ends without anything to speak while the window is open is listened to after it.
    turn();
    vi.advanceTimersByTime(followUpMs);
    expect(capture.cancel).toHaveBeenCalledTimes(2);
    expect(cue).toHaveBeenCalledTimes(4);
    expect(cue).toHaveBeenLastCalledWith("listen");
    expect(phase()).toBe("listening");

    levels(0.5, 4);
    levels(0.01, silenceMs / 50);
    expect(phase()).toBe("sending");
    conversation.captureSettled("empty");
    expect(phase()).toBe("listening");
    expect(capture.start).toHaveBeenCalledTimes(5);
    expect(cue).toHaveBeenCalledTimes(4);

    // A send still being transcribed gets more time; one that never settles gives up instead of
    // leaving the conversation stuck.
    levels(0.5, 4);
    levels(0.01, silenceMs / 50);
    expect(phase()).toBe("sending");
    capture.transcribing.mockReturnValueOnce(true);
    vi.runOnlyPendingTimers();
    expect(capture.cancel).toHaveBeenCalledTimes(2);
    expect(phase()).toBe("sending");
    vi.runOnlyPendingTimers();
    expect(capture.cancel).toHaveBeenCalledTimes(3);
    expect(phase()).toBe("waiting");

    // Typing takes over, even once speech was heard: the capture stops and nothing is sent.
    turn();
    levels(0.5, 4);
    conversation.typed();
    levels(0.01, silenceMs / 50);
    expect(capture.cancel).toHaveBeenCalledTimes(4);
    expect(capture.finish).toHaveBeenCalledTimes(3);
    expect(phase()).toBe("waiting");

    // Typing while it listens closes the window for good, with the cue that it stopped.
    turn();
    conversation.typed();
    expect(capture.cancel).toHaveBeenCalledTimes(5);
    expect(cue).toHaveBeenLastCalledWith("stop");
    vi.advanceTimersByTime(listenMs);
    expect(capture.cancel).toHaveBeenCalledTimes(5);
    expect(phase()).toBe("waiting");

    turn();
    expect(phase()).toBe("listening");
    conversation.dispose();
    expect(capture.cancel).toHaveBeenCalledTimes(6);
  } finally {
    vi.useRealTimers();
  }
});

it("stops speaking when the user talks over it and drops the rest of that reply", async () => {
  let started = deferred<void>();
  const stop = vi.fn();
  const prepare = vi.fn(async (): Promise<SpeechPlayback> => ({
    play: async () => started.resolve(),
    pause: () => {},
    stop,
    finished: new Promise<void>(() => {}),
  }));
  const cue = vi.fn();
  const capture = {
    start: vi.fn(),
    cancel: vi.fn(),
    finish: vi.fn(),
    transcribing: vi.fn(() => false),
  };
  const conversation = createVoiceConversation({
    prepare,
    cue,
    capture,
    canListen: () => true,
    timings: () => VOICE_CONVERSATION_TIMINGS,
    onSpeakingStart: () => {},
    onError: () => {},
  });
  const levels = (level: number, count: number) => {
    for (let index = 0; index < count; index++) conversation.level(level);
  };
  const phase = () => conversation.getSnapshot().phase;

  conversation.start([{ id: "reply", text: "One. Two. Thr", done: false }], true);
  await started.promise;
  // Lets the conversation see the segment playing.
  await Promise.resolve();
  conversation.update([{ id: "reply", text: "One. Two. Three. Four.\n\n", done: false }]);
  expect(prepare).toHaveBeenLastCalledWith("Three.", expect.any(AbortSignal));

  // The start of each segment's output is ignored.
  levels(0.5, 10);
  expect(phase()).toBe("speaking");
  expect(stop).not.toHaveBeenCalled();
  levels(0.5, 1);
  expect(phase()).toBe("capturing");
  expect(stop).toHaveBeenCalled();
  expect(capture.start).toHaveBeenCalledTimes(1);
  expect(capture.start).toHaveBeenCalledWith({ preroll: true });
  expect(cue).not.toHaveBeenCalled();

  conversation.update([{ id: "reply", text: "One. Two. Three. Four.\n\nFive. Six", done: false }]);
  levels(0.01, VOICE_CONVERSATION_TIMINGS.silenceMs / 50);
  expect(capture.finish).toHaveBeenCalledTimes(1);
  expect(prepare).toHaveBeenCalledTimes(2);
  // Nothing was said, so the reply goes on with what streamed meanwhile.
  started = deferred<void>();
  conversation.captureSettled("empty");
  expect(prepare).toHaveBeenCalledTimes(3);
  expect(prepare).toHaveBeenLastCalledWith("Five.", expect.any(AbortSignal));
  await started.promise;
  await Promise.resolve();

  levels(0.5, 11);
  expect(phase()).toBe("capturing");
  conversation.update([
    { id: "reply", text: "One. Two. Three. Four.\n\nFive. Six. Seven. Eight", done: false },
  ]);
  levels(0.01, VOICE_CONVERSATION_TIMINGS.silenceMs / 50);
  conversation.captureSettled("sent");
  expect(phase()).toBe("following-up");
  conversation.update([
    { id: "reply", text: "One. Two. Three. Four.\n\nFive. Six. Seven. Eight.", done: true },
    { id: "answer", text: "Stopped.", done: true },
  ]);
  expect(prepare).toHaveBeenCalledTimes(4);
  expect(prepare).toHaveBeenLastCalledWith("Stopped.", expect.any(AbortSignal));
  conversation.dispose();
});
