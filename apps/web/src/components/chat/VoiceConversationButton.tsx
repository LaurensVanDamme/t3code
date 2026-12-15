import { useGT } from "gt-react";
import { AudioLinesIcon } from "lucide-react";
import type { PointerEvent } from "react";

import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const keepFocus = (event: PointerEvent) => event.preventDefault();

/** Turns voice conversation on or off for the composer's thread; sits beside the mic. */
export function VoiceConversationButton(props: {
  on: boolean;
  shortcutLabel: string | null;
  onToggle(): void;
}) {
  const gt = useGT();
  const label = props.on ? gt`End voice conversation` : gt`Start voice conversation`;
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
