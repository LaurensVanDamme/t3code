import type { VoiceConversationPhase } from "@t3tools/client-runtime/voice-conversation";
import { useGT } from "gt-react";
import { AudioLinesIcon } from "lucide-react";
import { type PointerEvent, useSyncExternalStore } from "react";

import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const keepFocus = (event: PointerEvent) => event.preventDefault();

/** Turns voice conversation on or off for the composer's thread; sits beside the mic. */
export function VoiceConversationButton(props: {
  on: boolean;
  /** The thread is running a turn. */
  busy: boolean;
  phaseStore: {
    subscribe(listener: () => void): () => void;
    getSnapshot(): { readonly phase: VoiceConversationPhase };
  };
  shortcutLabel: string | null;
  onToggle(): void;
}) {
  const gt = useGT();
  const { phase } = useSyncExternalStore(props.phaseStore.subscribe, props.phaseStore.getSnapshot);
  let label = gt`Start voice conversation`;
  if (props.on) {
    if (phase === "speaking") label = gt`Speaking. End voice conversation`;
    else if (phase === "listening" || phase === "capturing" || phase === "following-up")
      label = gt`Listening. End voice conversation`;
    else if (phase === "sending" || props.busy)
      label = gt`Waiting for the agent. End voice conversation`;
    else label = gt`End voice conversation`;
  }
  return (
    <SharedTooltipTrigger
      render={
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          aria-label={label}
          aria-pressed={props.on}
          data-pressed={props.on ? "" : undefined}
          onPointerDown={keepFocus}
          onClick={props.onToggle}
          className="shrink-0"
        />
      }
      label={props.shortcutLabel ? `${label} (${props.shortcutLabel})` : label}
    >
      <AudioLinesIcon className={props.on ? "text-primary" : undefined} />
    </SharedTooltipTrigger>
  );
}
