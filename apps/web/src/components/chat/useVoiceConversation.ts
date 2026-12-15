import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  createVoiceConversation,
  type VoiceReply,
} from "@t3tools/client-runtime/voice-conversation";
import type { OrchestrationV2ProjectedTurnItem, ScopedThreadRef } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { msg, useMessages } from "gt-react";
import { use, useEffect, useState } from "react";

import { getClientSettings } from "~/hooks/useSettings";
import { useStableCallback } from "~/hooks/useStableCallback";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { registerCommands } from "~/shortcuts/dispatcher";
import { createSpeechPlayback, readAloudController } from "~/speech/readAloud";
import {
  endVoiceConversation,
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
 * Voice conversation for one thread's composer: while it is on, reads the thread's replies aloud as
 * they stream. Streamed text reaches the conversation outside React, so the composer does not
 * render per delta. `enabled` is false where the thread cannot have one, such as a draft.
 */
export function useVoiceConversation(input: {
  threadRef: ScopedThreadRef;
  threadKey: string;
  enabled: boolean;
}) {
  const m = useMessages();
  const navigate = useNavigate();
  const hiddenThread = use(HiddenThreadContext);
  const backgroundThread = use(BackgroundThreadContext);
  const view = useOwnerWindow();
  const { threadRef, threadKey, enabled } = input;
  const on = useVoiceConversationOn(threadKey) && enabled;
  const fail = useStableCallback((error: unknown) => {
    toastManager.add({
      type: "error",
      title: m(msg("Could not read aloud")),
      description: thrownErrorMessage(error, m) ?? undefined,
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
  const readThreadRef = useStableCallback(() => threadRef);
  const [conversation] = useState(() =>
    createVoiceConversation({
      prepare: (text, signal) =>
        createSpeechPlayback(
          text,
          { ...getClientSettings().readAloud, skipCodeBlocks: true },
          signal,
        ),
      onSpeakingStart: () => readAloudController.stop(),
      onError: (error) => fail(error),
    }),
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- runs the conversation's audio and follows the thread's streamed text outside React
  useEffect(() => {
    if (!on) return;
    if (getClientSettings().readAloud.provider === "off") {
      offerSettings();
      endVoiceConversation(threadKey);
      return;
    }
    const atom = environmentThreadDetails.visibleTurnItemsAtom(readThreadRef());
    conversation.start(voiceReplies(appAtomRegistry.get(atom)));
    const unsubscribe = appAtomRegistry.subscribe(atom, (rows) =>
      conversation.update(voiceReplies(rows)),
    );
    return () => {
      unsubscribe();
      conversation.dispose();
      // Leaving the thread, or a composer that unmounts, ends its conversation.
      endVoiceConversation(threadKey);
    };
  }, [conversation, offerSettings, on, readThreadRef, threadKey]);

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

  return {
    on,
    toggle: () => toggleVoiceConversation(threadKey),
    messageSent: () => conversation.messageSent(),
  };
}
