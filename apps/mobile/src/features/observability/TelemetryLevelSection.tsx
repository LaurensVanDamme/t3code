import { useAtomValue } from "@effect/atom-react";
import {
  EXAMPLE_LABELS,
  fullTelemetryTargets,
  hostsRaisedBy,
  initialRaiseSelection,
  planTelemetryChange,
  SENDING_TIERS,
  TELEMETRY_EXAMPLES,
  TELEMETRY_EXPORT_URL,
  TIER_DESCRIPTIONS,
  TIER_LABELS,
  TIERS,
  type TelemetryChangeResult,
  type TelemetryHost,
} from "@t3tools/client-runtime/state/telemetry-fleet";
import type { TelemetryTier } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { msg, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { mobilePreferencesAtom } from "../../state/preferences";
import { SettingsSection } from "../settings/components/SettingsSection";
import { SettingsSwitchRow } from "../settings/components/SettingsSwitchRow";
import { telemetryFleet } from "./mobileTelemetry";
import { mobileTelemetryChoice } from "./telemetryChoice";

const TELEMETRY_GUIDE_URL = "https://github.com/pingdotgg/t3code/blob/main/docs/user/telemetry.md";
const PHONE_NOTE = msg("This phone also sends crash reports.");

/** Why a host keeps its level, in a few words. */
function useHostNote() {
  const gt = useGT();
  return (host: TelemetryHost): string | undefined => {
    switch (host.state) {
      case "locked":
        return host.status?.lockDetail === undefined
          ? gt`Locked`
          : gt`Locked by ${{ source: host.status.lockDetail }}`;
      case "read_only":
        return gt`Read-only`;
      case "offline":
        return gt`Offline`;
      case "unsupported":
        return gt`Older version`;
      case "editable":
        return host.status?.paused ? gt`Paused until its login shell answers` : undefined;
    }
  };
}

/** The names a change did not reach, for the message under the control. */
function useFailedNames() {
  const gt = useGT();
  return (result: TelemetryChangeResult) => [
    ...(result.localSaved ? [] : [gt`this phone`]),
    ...result.failed.map((host) => host.label),
  ];
}

function useLocalTier() {
  const preferences = useAtomValue(mobilePreferencesAtom);
  return AsyncResult.isSuccess(preferences) ? mobileTelemetryChoice(preferences.value).tier : null;
}

/**
 * Confirms Off, or a Minimal that sends more, with the computers it changes. Full has no review. Only the computers
 * checked here are raised. Mount it while the review is open: the checked computers are the ones
 * listed when it opened.
 */
function TelemetryChangeReview({
  tier,
  onClose,
}: {
  readonly tier: TelemetryTier;
  /** Receives the names the change did not reach, or none when it was cancelled. */
  readonly onClose: (failed: ReadonlyArray<string>) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const note = useHostNote();
  const failedNames = useFailedNames();
  const local = useLocalTier();
  const hosts = useAtomValue(telemetryFleet.hostsAtom);
  const [selected, setSelected] = useState(() => initialRaiseSelection(tier, local, hosts));
  const [busy, setBusy] = useState(false);

  const plan = planTelemetryChange(tier, hosts, selected);
  const raised = hostsRaisedBy(tier, hosts);
  const applied = [
    ...(tier === local ? [] : [gt`this phone`]),
    ...plan.writes.map(({ host }) => host.label),
  ].join(", ");
  const unchanged = plan.unchanged
    .filter(({ host, reason }) => reason !== "same" && !raised.includes(host))
    .map(({ host }) => `${host.label} (${note(host) ?? gt`not changed`})`)
    .join(", ");
  const confirm = () => {
    setBusy(true);
    void telemetryFleet
      .apply(tier, { selectedRaises: selected })
      .then((result) => onClose(failedNames(result)))
      .finally(() => setBusy(false));
  };

  return (
    <SettingsSection
      title={
        tier === "off"
          ? gt`Turn telemetry off?`
          : gt`Use ${{ level: m(TIER_LABELS[tier]) }} telemetry?`
      }
      footer={[
        tier === "off" ? m(TIER_DESCRIPTIONS.off) : null,
        applied === "" ? null : gt`Applies to: ${{ names: applied }}.`,
        unchanged === "" ? null : gt`Not changed: ${{ names: unchanged }}.`,
      ]
        .filter((line) => line !== null)
        .join("\n\n")}
    >
      {raised.map((host) => (
        <SettingsSwitchRow
          key={host.environmentId}
          icon="desktopcomputer"
          label={gt`Also send more from ${{ computer: host.label }}`}
          subtitle={note(host)}
          disabled={busy}
          value={selected.has(host.environmentId)}
          onValueChange={(on) => {
            const next = new Set(selected);
            if (on) next.add(host.environmentId);
            else next.delete(host.environmentId);
            setSelected(next);
          }}
        />
      ))}
      {tier === "off" ? (
        <ListActionRow
          icon="arrow.up.right"
          label={gt`Theo’s public export`}
          onPress={() => void tryOpenExternalUrl(TELEMETRY_EXPORT_URL)}
        />
      ) : null}
      <ListActionRow
        icon="checkmark"
        label={tier === "off" ? gt`Turn off` : gt`Use ${{ level: m(TIER_LABELS[tier]) }}`}
        loading={busy}
        onPress={confirm}
      />
      <ListActionRow icon="xmark" label={gt`Cancel`} disabled={busy} onPress={() => onClose([])} />
    </SettingsSection>
  );
}

/**
 * Chooses a level from one control. Off, or a Minimal that sends more, opens the review; Full
 * and a plain reduction apply at once. Settings and onboarding share it, so both ask the same way.
 */
function useTelemetryChoice() {
  const failedNames = useFailedNames();
  const hosts = useAtomValue(telemetryFleet.hostsAtom);
  const [pending, setPending] = useState<TelemetryTier | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<ReadonlyArray<string>>([]);
  // The current level can be chosen again: a computer can still differ from this phone.
  const choose = (next: TelemetryTier) => {
    if (busy) return;
    setFailed([]);
    const step = telemetryFleet.changeStep(next);
    setPending(step === "confirm_off" || step === "review" ? next : null);
    if (step !== "apply") return;
    setBusy(true);
    void telemetryFleet
      .apply(next, {
        // Full raises only the targets this render shows.
        selectedRaises: new Set(fullTelemetryTargets(hosts).map((host) => host.environmentId)),
      })
      .then((result) => setFailed(failedNames(result)))
      .finally(() => setBusy(false));
  };
  const review =
    pending === null ? null : (
      <TelemetryChangeReview
        key={pending}
        tier={pending}
        onClose={(names) => {
          setFailed(names);
          setPending(null);
        }}
      />
    );
  return { pending, busy, failed, choose, review };
}

/** The telemetry level of this phone and the computers it reaches. */
export function TelemetryLevelSection() {
  const gt = useGT();
  const m = useMessages();
  const note = useHostNote();
  const tier = useLocalTier();
  const hosts = useAtomValue(telemetryFleet.hostsAtom);
  const { pending, failed, choose, review } = useTelemetryChoice();
  const [example, setExample] = useState<keyof typeof TELEMETRY_EXAMPLES | null>(null);
  const shown = pending ?? tier;
  // Full applies on the tap, so what it reaches is named before the tap.
  const fullNames = [
    ...(tier === "full" ? [] : [gt`this phone`]),
    ...fullTelemetryTargets(hosts).map((host) =>
      host.choice?.tier === "off"
        ? `${host.label} (${m(TIER_LABELS.off)} → ${m(TIER_LABELS.full)})`
        : host.label,
    ),
  ].join(", ");
  const fullLine =
    fullNames === ""
      ? []
      : [
          ...(tier === "full" ? [] : [m(TIER_DESCRIPTIONS.full)]),
          gt`Full takes effect immediately on ${{ names: fullNames }}.`,
        ];

  return (
    <View className="gap-6">
      <SettingsSection
        title={gt`Telemetry`}
        footer={
          shown === null
            ? undefined
            : [
                failed.length > 0
                  ? gt`Not changed: ${{ names: failed.join(", ") }}.`
                  : shown === "off"
                    ? m(TIER_DESCRIPTIONS.off)
                    : [m(TIER_DESCRIPTIONS[shown]), m(PHONE_NOTE)].join(" "),
                ...fullLine,
              ].join("\n\n")
        }
      >
        <View className="bg-grouped-card p-3">
          <SegmentedControl
            variant="card"
            // Full applies on the tap, so it waits until its scope can be shown.
            options={TIERS.filter((value) => tier !== null || value !== "full").map((value) => ({
              value,
              label: m(TIER_LABELS[value]),
            }))}
            selected={shown ?? "minimal"}
            onSelect={choose}
          />
        </View>
        {hosts.map((host) => (
          <ListRowLayout
            key={host.environmentId}
            icon="desktopcomputer"
            label={host.label}
            description={note(host)}
            {...(host.status === undefined
              ? {}
              : { detail: m(TIER_LABELS[host.status.effectiveTier]) })}
          />
        ))}
      </SettingsSection>

      {review}

      <SettingsSection title={gt`What is sent`}>
        {SENDING_TIERS.map((value) => (
          <View key={value}>
            <ListActionRow
              icon={example === value ? "chevron.down" : "chevron.right"}
              label={m(EXAMPLE_LABELS[value])}
              onPress={() => setExample(example === value ? null : value)}
            />
            {example === value ? (
              <Text selectable className="bg-grouped-card px-4 pb-3 font-mono text-xs leading-snug">
                {JSON.stringify(TELEMETRY_EXAMPLES[value], null, 2)}
              </Text>
            ) : null}
          </View>
        ))}
        <ListActionRow
          icon="doc.text"
          label={gt`What each level sends`}
          onPress={() => void tryOpenExternalUrl(TELEMETRY_GUIDE_URL)}
        />
        <ListActionRow
          icon="arrow.up.right"
          label={gt`Theo’s public export`}
          onPress={() => void tryOpenExternalUrl(TELEMETRY_EXPORT_URL)}
        />
      </SettingsSection>
    </View>
  );
}

/**
 * One switch for onboarding: telemetry at Minimal, or Off. A change that needs a confirmation
 * shows the same review as Settings under the switch. Settings has the three levels.
 */
export function TelemetryOnboardingSwitch() {
  const gt = useGT();
  const tier = useLocalTier();
  const { pending, busy, failed, choose, review } = useTelemetryChoice();
  const shown = pending ?? tier;
  return (
    <View className="gap-4">
      <View collapsable={false} className="overflow-hidden rounded-[24px] bg-grouped-card">
        <SettingsSwitchRow
          icon="tray.and.arrow.up"
          label={gt`Send usage data and diagnostics`}
          {...(failed.length > 0
            ? { subtitle: gt`Not changed: ${{ names: failed.join(", ") }}.` }
            : {})}
          disabled={tier === null || busy}
          value={shown !== null && shown !== "off"}
          onValueChange={(on) => choose(on ? "minimal" : "off")}
        />
      </View>
      {review}
    </View>
  );
}
