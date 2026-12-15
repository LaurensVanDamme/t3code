import { part, plural, useGT } from "gt-react";
import {
  VOICE_CONVERSATION_LISTEN_SECONDS,
  VOICE_CONVERSATION_PAUSE_SECONDS,
  type VoiceConversationSettings,
} from "@t3tools/contracts";
import { updateClientSettings, useClientSettings } from "../../hooks/useSettings";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

export function VoiceConversationSettingsSection() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const numberFormat = new Intl.NumberFormat(useFormattingLocale());
  const settings = useClientSettings((value) => value.voiceConversation);
  const formatSeconds = (count: number) => {
    const seconds = numberFormat.format(count);
    return gt`${plural({ count }, { one: part`${{ seconds }} second`, other: part`${{ seconds }} seconds` })}`;
  };
  const change = (patch: Partial<VoiceConversationSettings>) =>
    void updateClientSettings({ voiceConversation: { ...settings, ...patch } });
  const timingSelect = (
    label: string,
    value: number,
    options: ReadonlyArray<number>,
    onChange: (value: number) => void,
  ) => (
    <Select
      value={String(value)}
      onValueChange={(next) => {
        if (next) onChange(Number(next));
      }}
    >
      <SelectTrigger size="sm" aria-label={label}>
        <SelectValue>{formatSeconds(value)}</SelectValue>
      </SelectTrigger>
      <SelectPopup>
        {options.map((option) => (
          <SelectItem key={option} value={String(option)}>
            {formatSeconds(option)}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );

  const listen = setting("voice-conversation-listen");
  const pause = setting("voice-conversation-pause");

  return (
    <SettingsSection id="voice-conversation" title={gt`Voice conversation`}>
      <SettingsRow
        {...listen}
        description={gt`How long it waits for you to start talking after a reply.`}
        control={timingSelect(
          listen.title,
          settings.listenSeconds,
          VOICE_CONVERSATION_LISTEN_SECONDS,
          (listenSeconds) => change({ listenSeconds }),
        )}
      />
      <SettingsRow
        {...pause}
        description={gt`How long you can pause before what you said is sent.`}
        control={timingSelect(
          pause.title,
          settings.pauseSeconds,
          VOICE_CONVERSATION_PAUSE_SECONDS,
          (pauseSeconds) => change({ pauseSeconds }),
        )}
      />
    </SettingsSection>
  );
}
