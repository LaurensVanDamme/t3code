import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import * as Option from "effect/Option";
import {
  createVoiceConversation,
  VOICE_CONVERSATION_TIMINGS,
  type VoiceReply,
} from "@t3tools/client-runtime/voice-conversation";
import {
  MICROPHONE_PERMISSION_ERROR,
  type VoiceInputPhase,
  type VoiceInputState,
} from "@t3tools/client-runtime/voice-input";
import type { OrchestrationV2ProjectedTurnItem, ScopedThreadRef } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { msg, useMessages } from "gt-react";
import { use, useEffect, useState, useSyncExternalStore } from "react";

import { getClientSettings } from "~/hooks/useSettings";
import { useStableCallback } from "~/hooks/useStableCallback";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { registerCommands } from "~/shortcuts/dispatcher";
import type { PcmPreroll } from "~/speech/browserPcmCapture";
import { createMicrophonePreroll, openMicrophoneMeter } from "~/speech/microphoneMeter";
import { createSpeechPlayback, readAloudController } from "~/speech/readAloud";
import { playVoiceCue } from "~/speech/voiceCue";
import {
  endVoiceConversation,
  markVoiceConversationAvailable,
  toggleVoiceConversation,
  useVoiceConversationOn,
} from "~/speech/voiceConversation";
import { environmentThreadDetails } from "~/state/threads";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "~/terminalUiStateStore";
import { toastManager } from "../ui/toast";
import { BackgroundThreadContext, HiddenThreadContext } from "./backgroundThread";
import { isSideChatShortcutTarget } from "./useChatShortcuts";

function voiceReplies(rows: ReadonlyArray<OrchestrationV2ProjectedTurnItem>): VoiceReply[] {
  const replies: VoiceReply[] = [];
  for (const { item } of rows)
    if (item.type === "assistant_message")
      replies.push({ id: item.id, text: item.text, done: !item.streaming });
  return replies;
}

/**
 * The dictation a conversation asked for. `observe` reads how it ended from the dictation's phase,
 * once it has started; a start that leaves the dictation idle reports `notStarted`.
 */
function createVoiceCapture(speech: {
  /** `preroll` starts the recording with the microphone meter's latest audio. */
  readonly start: (preroll: boolean) => Promise<void>;
  readonly cancel: () => void;
  readonly phase: () => VoiceInputPhase;
  /** The dictation's phase now, which the rendered `phase` can trail. */
  readonly livePhase: () => VoiceInputPhase;
  readonly send: () => void;
  readonly notStarted: () => void;
}) {
  let armed = false;
  let active = false;
  let starts = 0;
  return {
    start: (options?: { readonly preroll: boolean }) => {
      armed = true;
      active = false;
      const attempt = ++starts;
      void speech.start(options?.preroll === true).finally(() => {
        if (attempt !== starts || !armed || active || speech.livePhase() !== "idle") return;
        armed = false;
        speech.notStarted();
      });
    },
    cancel: () => {
      armed = false;
      speech.cancel();
    },
    // A capture still preparing sends once it records, in `observe`.
    finish: () => {
      if (speech.phase() === "recording") speech.send();
    },
    transcribing: () => {
      const phase = speech.livePhase();
      return phase === "transcribing" || phase === "post-processing";
    },
    observe(
      phase: VoiceInputPhase,
      errorCode: VoiceInputState["errorCode"],
      conversation: ReturnType<typeof createVoiceConversation>,
    ) {
      if (!armed) return;
      const sending = conversation.getSnapshot().phase === "sending";
      if (phase === "idle") {
        if (!active) return;
        armed = false;
        conversation.captureSettled(sending ? "sent" : "cancelled");
        return;
      }
      if (phase === "error") {
        armed = false;
        if (errorCode !== "no-speech") {
          conversation.captureSettled("failed");
          return;
        }
        speech.cancel();
        conversation.captureSettled("empty");
        return;
      }
      active = true;
      if (phase === "recording" && sending) speech.send();
    },
  };
}

/**
 * Voice conversation for one thread's composer: while it is on, reads the thread's replies aloud as
 * they stream, then listens through the composer's dictation and sends what the user says. Streamed
 * text and microphone levels reach the conversation outside React, so the composer does not render
 * per delta or level. `enabled` is false where the thread cannot have one, such as a draft.
 */
export function useVoiceConversation(input: {
  threadRef: ScopedThreadRef;
  threadKey: string;
  enabled: boolean;
  /** The composer can run the conversation: it has a read-aloud voice and dictation. */
  available: boolean;
  /** The thread is running a turn. */
  busy: boolean;
  speech: {
    start(options?: { readonly takePreroll?: PcmPreroll }): Promise<void>;
    cancel(): void;
    readonly state: VoiceInputState;
    readPhase(): VoiceInputPhase;
    /** Dictation can record right away, without setup, consent or a download first. */
    readonly canRecordNow: boolean;
  };
  /** Sends the composer once the dictation under way lands. */
  sendByVoice(): void;
  /** False while the composer holds a draft, attachments or a pending request, or dictation cannot record. */
  canListen(): boolean;
}) {
  const m = useMessages();
  const navigate = useNavigate();
  const hiddenThread = use(HiddenThreadContext);
  const backgroundThread = use(BackgroundThreadContext);
  const view = useOwnerWindow();
  const { threadRef, threadKey, enabled, available, speech } = input;
  const on = useVoiceConversationOn(threadKey) && enabled;
  const fail = useStableCallback((error: unknown) => {
    // A failed capture leaves its error in the composer.
    if (error !== null)
      toastManager.add({
        type: "error",
        title: m(msg("Could not read aloud")),
        description: thrownErrorMessage(error, m) ?? undefined,
      });
    endVoiceConversation(threadKey);
  });
  const failMicrophone = useStableCallback((error: unknown) => {
    const name = typeof error === "object" && error !== null && "name" in error && error.name;
    toastManager.add({
      type: "error",
      title: m(msg("Could not access the microphone.")),
      description:
        name === "NotAllowedError"
          ? m(MICROPHONE_PERMISSION_ERROR)
          : (thrownErrorMessage(error, m) ?? undefined),
    });
    endVoiceConversation(threadKey);
  });
  const offerSettings = useStableCallback(() => {
    toastManager.add({
      type: "info",
      title: m(msg("Choose a read-aloud voice to start a voice conversation.")),
      timeout: 8000,
      actionProps: {
        children: m(msg("Voice settings")),
        onClick: () => void navigate({ to: "/settings/voice", hash: "read-aloud-section" }),
      },
    });
  });
  // Without it the conversation reads aloud but never listens, so the user hears why once.
  const offerSetup = useStableCallback(() => {
    if (speech.canRecordNow) return;
    toastManager.add({
      type: "info",
      title: m(
        msg(
          "Voice conversation can't listen yet. Press the mic once to finish setting up voice input.",
        ),
      ),
      timeout: 8000,
      actionProps: {
        children: m(msg("Voice settings")),
        onClick: () => void navigate({ to: "/settings/voice" }),
      },
    });
  });
  const readThreadRef = useStableCallback(() => threadRef);
  const readBusy = useStableCallback(() => input.busy);
  const [preroll] = useState(createMicrophonePreroll);
  const startSpeech = useStableCallback((withPreroll: boolean) => {
    if (!withPreroll) return speech.start();
    preroll.hold();
    return speech.start({ takePreroll: preroll.take });
  });
  const cancelSpeech = useStableCallback(() => {
    preroll.release();
    speech.cancel();
  });
  const readSpeechPhase = useStableCallback(() => speech.state.phase);
  const readLiveSpeechPhase = useStableCallback(() => speech.readPhase());
  const sendByVoice = useStableCallback(() => input.sendByVoice());
  const canListen = useStableCallback(() => input.canListen());
  const [{ conversation, capture }] = useState(() => {
    const capture = createVoiceCapture({
      start: startSpeech,
      cancel: cancelSpeech,
      phase: readSpeechPhase,
      livePhase: readLiveSpeechPhase,
      send: sendByVoice,
      // Nothing to record: the conversation waits instead.
      notStarted: () => {
        preroll.release();
        conversation.captureSettled("cancelled");
      },
    });
    const conversation = createVoiceConversation({
      prepare: (text, signal) =>
        createSpeechPlayback(
          text,
          { ...getClientSettings().readAloud, skipCodeBlocks: true },
          signal,
        ),
      cue: playVoiceCue,
      capture,
      canListen,
      timings: () => {
        const { listenSeconds, pauseSeconds } = getClientSettings().voiceConversation;
        return {
          listenMs: listenSeconds * 1000,
          silenceMs: pauseSeconds * 1000,
          followUpMs: VOICE_CONVERSATION_TIMINGS.followUpMs,
        };
      },
      onSpeakingStart: () => readAloudController.stop(),
      onError: (error) => fail(error),
    });
    return { conversation, capture };
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- runs the conversation's audio and follows the thread's streamed text outside React
  useEffect(() => {
    if (!on) return;
    if (getClientSettings().readAloud.provider === "off") {
      offerSettings();
      endVoiceConversation(threadKey);
      return;
    }
    const ref = readThreadRef();
    const atom = environmentThreadDetails.visibleTurnItemsAtom(ref);
    const stateAtom = environmentThreadDetails.stateAtom(ref);
    const loaded = () => Option.isSome(appAtomRegistry.get(stateAtom).data);
    conversation.start(voiceReplies(appAtomRegistry.get(atom)), readBusy(), loaded());
    offerSetup();
    const unsubscribe = appAtomRegistry.subscribe(atom, (rows) =>
      conversation.update(voiceReplies(rows), loaded()),
    );
    // A thread that loads without replies leaves the items unchanged, so its load is reported here,
    // once: the thread's state also changes on every streamed delta.
    let unsubscribeLoad = () => {};
    if (!loaded()) {
      unsubscribeLoad = appAtomRegistry.subscribe(stateAtom, () => {
        if (!loaded()) return;
        unsubscribeLoad();
        unsubscribeLoad = () => {};
        conversation.update(voiceReplies(appAtomRegistry.get(atom)), true);
      });
    }
    // Opening the meter asks for microphone permission as the conversation starts.
    const meter = new AbortController();
    let closeMeter: (() => void) | null = null;
    openMicrophoneMeter(conversation.level, preroll.push, meter.signal).then(
      (close) => {
        if (meter.signal.aborted) close();
        else closeMeter = close;
      },
      (error: unknown) => {
        if (!meter.signal.aborted) failMicrophone(error);
      },
    );
    return () => {
      meter.abort();
      closeMeter?.();
      unsubscribe();
      unsubscribeLoad();
      conversation.dispose();
      // Leaving the thread, or a composer that unmounts, ends its conversation.
      endVoiceConversation(threadKey);
    };
  }, [
    conversation,
    failMicrophone,
    offerSettings,
    offerSetup,
    on,
    preroll,
    readBusy,
    readThreadRef,
    threadKey,
  ]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the conversation outside React when the thread's turn ends
  useEffect(() => {
    if (on) conversation.setBusy(input.busy);
  }, [conversation, input.busy, on]);

  const { phase: speechPhase, errorCode: speechErrorCode } = speech.state;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reports how the dictation the conversation started ended
  useEffect(() => {
    if (on) capture.observe(speechPhase, speechErrorCode, conversation);
  }, [capture, conversation, on, speechErrorCode, speechPhase]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the command palette that this thread's composer can run a conversation
  useEffect(() => {
    if (hiddenThread || !available) return;
    return markVoiceConversationAvailable(threadKey);
  }, [available, hiddenThread, threadKey]);

  const toggleShortcut = useStableCallback((event: KeyboardEvent) => {
    event.preventDefault();
    if (!event.repeat) toggleVoiceConversation(threadKey);
  });
  const readShortcutContext = useStableCallback(() => ({
    terminalOpen: Boolean(
      selectThreadTerminalUiState(
        useTerminalUiStateStore.getState().terminalUiStateByThreadKey,
        threadRef,
      ).terminalOpen,
    ),
  }));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers the voice conversation shortcut with the command registry while the composer is shown
  useEffect(() => {
    if (hiddenThread || !enabled) return;
    return registerCommands(
      { "composer.voiceConversation": toggleShortcut },
      {
        capture: true,
        view,
        context: readShortcutContext,
        // A side chat's composer claims the keys pressed in its pane or its popups; the main one takes the rest.
        when: (event) => isSideChatShortcutTarget(event.target) === backgroundThread,
      },
    );
  }, [backgroundThread, enabled, hiddenThread, readShortcutContext, toggleShortcut, view]);

  const phase = useSyncExternalStore(
    conversation.subscribe,
    () => conversation.getSnapshot().phase,
  );

  return {
    on,
    /** Where the conversation is, for its button to show; it changes outside React. */
    phaseStore: conversation,
    /** The conversation's own microphone is open, so typing must stay possible to take over from it. */
    captureOpen: on && (phase === "listening" || phase === "capturing" || phase === "following-up"),
    /** Speech can be interrupted by talking, which the composer tells the user. */
    speaking: on && phase === "speaking",
    toggle: () => toggleVoiceConversation(threadKey),
    /** Ends the conversation from a spoken stop command, with the stop cue as confirmation. */
    stop: () => {
      playVoiceCue("stop");
      endVoiceConversation(threadKey);
    },
    messageSent: () => conversation.messageSent(),
    typed: () => conversation.typed(),
  };
}
