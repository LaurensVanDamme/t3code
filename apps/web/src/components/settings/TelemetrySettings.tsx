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
import { T, useGT, useMessages } from "gt-react";
import { ChevronRightIcon } from "lucide-react";
import { useState, useSyncExternalStore } from "react";

import { subscribeLocalTelemetryChoice, telemetryFleet } from "~/lib/telemetryFleet";
import { PRIVACY_POLICY_URL } from "../../legalLinks";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const TELEMETRY_GUIDE_URL = "https://github.com/pingdotgg/t3code/blob/main/docs/user/telemetry.md";

/** This browser's level, or null until its settings load. */
export function useLocalTelemetryTier(): TelemetryTier | null {
  return useSyncExternalStore(subscribeLocalTelemetryChoice, telemetryFleet.localTier, () => null);
}

/** Why a host keeps its level, in a few words. */
function useHostNote() {
  const gt = useGT();
  return (host: TelemetryHost): string | null => {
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
        return host.status?.paused ? gt`Paused until its login shell answers` : null;
    }
  };
}

function HostList({ hosts }: { readonly hosts: ReadonlyArray<TelemetryHost> }) {
  const m = useMessages();
  const note = useHostNote();
  return (
    <ul className="text-xs">
      {hosts.map((host) => (
        <li key={host.environmentId} className="flex items-baseline gap-3 py-0.5">
          <span className="min-w-0 flex-1 truncate text-foreground">{host.label}</span>
          <span className="shrink-0 text-muted-foreground">{note(host)}</span>
          <span className="w-14 shrink-0 text-end text-foreground">
            {host.status === undefined ? null : m(TIER_LABELS[host.status.effectiveTier])}
          </span>
        </li>
      ))}
    </ul>
  );
}

function Example({ tier }: { readonly tier: keyof typeof TELEMETRY_EXAMPLES }) {
  const m = useMessages();
  return (
    <Collapsible className="w-full">
      <CollapsibleTrigger className="group flex items-center gap-1 py-0.5 text-xs text-muted-foreground hover:text-foreground">
        <ChevronRightIcon aria-hidden className="size-3 group-data-panel-open:rotate-90" />
        {m(EXAMPLE_LABELS[tier])}
      </CollapsibleTrigger>
      <CollapsiblePanel animate={false}>
        <pre className="mt-1 mb-2 max-h-72 overflow-auto rounded-md bg-muted/50 p-3 font-mono text-2xs leading-relaxed break-all whitespace-pre-wrap text-foreground">
          {JSON.stringify(TELEMETRY_EXAMPLES[tier], null, 2)}
        </pre>
      </CollapsiblePanel>
    </Collapsible>
  );
}

/** The device and host names a change did not reach, for the message under the control. */
function useFailedNames() {
  const gt = useGT();
  return (result: TelemetryChangeResult) => [
    ...(result.localSaved ? [] : [gt`this device`]),
    ...result.failed.map((host) => host.label),
  ];
}

/**
 * Confirms a change before it applies: turning telemetry off, or a Minimal that sends more. A
 * host that the change would raise is listed with a checkbox, and only the checked ones follow
 * it. Full has no dialog. Mount it while it is open: the checked hosts are listed when it opened.
 */
export function TelemetryChangeDialog({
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
  const local = useLocalTelemetryTier();
  const hosts = useAtomValue(telemetryFleet.hostsAtom);
  const [selected, setSelected] = useState(() => initialRaiseSelection(tier, local, hosts));
  const [saving, setSaving] = useState(false);

  const raised = hostsRaisedBy(tier, hosts);
  const plan = planTelemetryChange(tier, hosts, selected);
  const applied = [
    ...(local === tier && !telemetryFleet.hasUnsavedReduction() ? [] : [gt`this device`]),
    ...plan.writes.map(({ host }) => host.label),
  ].join(", ");
  const unchanged = plan.unchanged
    .filter(({ host, reason }) => reason !== "same" && !raised.includes(host))
    .map(({ host }) => {
      const why = note(host);
      return why === null ? host.label : `${host.label} (${why})`;
    })
    .join(", ");
  const confirm = () => {
    setSaving(true);
    void telemetryFleet
      .apply(tier, { selectedRaises: selected })
      .then((result) => onClose(failedNames(result)))
      .finally(() => setSaving(false));
  };

  return (
    <AlertDialog open onOpenChange={(open) => (open || saving ? undefined : onClose([]))}>
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {tier === "off"
              ? gt`Turn telemetry off?`
              : gt`Use ${{ level: m(TIER_LABELS[tier]) }} telemetry?`}
          </AlertDialogTitle>
          <AlertDialogDescription>{m(TIER_DESCRIPTIONS[tier])}</AlertDialogDescription>
        </AlertDialogHeader>
        <div className="flex flex-col gap-3 px-6 pb-4 text-sm">
          {raised.length > 0 ? (
            <fieldset>
              <legend className="pb-1 text-xs text-muted-foreground">
                <T>Also send more from</T>
              </legend>
              {raised.map((host) => (
                <label
                  key={host.environmentId}
                  className="flex cursor-pointer items-center gap-2.5 py-1"
                >
                  <Checkbox
                    checked={selected.has(host.environmentId)}
                    disabled={saving}
                    onCheckedChange={(checked) => {
                      const next = new Set(selected);
                      if (checked) next.add(host.environmentId);
                      else next.delete(host.environmentId);
                      setSelected(next);
                    }}
                  />
                  <span className="min-w-0 flex-1 truncate">{host.label}</span>
                  <span className="shrink-0 text-xs text-muted-foreground">{note(host)}</span>
                </label>
              ))}
            </fieldset>
          ) : null}
          <p className="text-xs text-muted-foreground">
            {applied === "" ? null : gt`Applies to: ${{ names: applied }}.`}
            {unchanged === "" ? null : <> {gt`Not changed: ${{ names: unchanged }}.`}</>}
          </p>
          {tier === "off" ? (
            <div className="flex flex-col items-start gap-1 text-xs text-muted-foreground">
              {local === null || local === "off" ? null : <Example tier={local} />}
              <a
                className="underline underline-offset-2 hover:text-foreground"
                href={TELEMETRY_EXPORT_URL}
                target="_blank"
                rel="noreferrer noopener"
              >
                <T>Theo’s public export</T>
              </a>
            </div>
          ) : null}
        </div>
        <AlertDialogFooter>
          <AlertDialogClose disabled={saving} render={<Button variant="outline" />}>
            <T>Cancel</T>
          </AlertDialogClose>
          <Button disabled={saving} onClick={confirm}>
            {tier === "off" ? gt`Turn off` : gt`Use ${{ level: m(TIER_LABELS[tier]) }}`}
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}

/** The telemetry level of this device and the hosts it reaches. */
export function TelemetrySettings() {
  const gt = useGT();
  const m = useMessages();
  const setting = useSearchableSetting();
  const failedNames = useFailedNames();
  const tier = useLocalTelemetryTier();
  const hosts = useAtomValue(telemetryFleet.hostsAtom);
  const [confirming, setConfirming] = useState<TelemetryTier | null>(null);
  const [failed, setFailed] = useState<ReadonlyArray<string>>([]);

  // Full applies on the click, so what it reaches is named before the click.
  const fullTargets = fullTelemetryTargets(hosts);
  const fullNames = [
    ...(tier === "full" ? [] : [gt`this device`]),
    ...fullTargets.map((host) =>
      host.choice?.tier === "off"
        ? `${host.label} (${m(TIER_LABELS.off)} → ${m(TIER_LABELS.full)})`
        : host.label,
    ),
  ].join(", ");

  // The current level can be chosen again: a host can still differ from this device.
  const choose = (next: TelemetryTier) => {
    setFailed([]);
    const step = telemetryFleet.changeStep(next);
    if (step === "confirm_off" || step === "review") setConfirming(next);
    else if (step === "apply") {
      void telemetryFleet
        .apply(next, {
          selectedRaises: new Set(fullTargets.map((host) => host.environmentId)),
        })
        .then((result) => setFailed(failedNames(result)));
    }
  };

  return (
    <SettingsRow
      {...setting("telemetry")}
      description={tier === null ? gt`Loading…` : m(TIER_DESCRIPTIONS[tier])}
      control={
        <ToggleGroup
          aria-label={gt`Telemetry level`}
          variant="segmented"
          disabled={tier === null}
          value={tier === null ? [] : [tier]}
          onValueChange={([next]) => {
            // Pressing the selected level reports no value.
            const chosen = TIERS.find((candidate) => candidate === next) ?? tier;
            if (chosen !== null) choose(chosen);
          }}
        >
          {TIERS.map((candidate) => (
            <Toggle key={candidate} value={candidate}>
              {m(TIER_LABELS[candidate])}
            </Toggle>
          ))}
        </ToggleGroup>
      }
    >
      <div className="flex flex-col gap-2 pb-2">
        {failed.length > 0 ? (
          <p role="alert" className="text-xs text-destructive">
            {gt`Not changed: ${{ names: failed.join(", ") }}.`}
          </p>
        ) : null}
        {hosts.length > 0 ? <HostList hosts={hosts} /> : null}
        {tier === null || fullNames === "" ? null : (
          <p className="text-xs text-muted-foreground">
            {tier === "full" ? null : `${m(TIER_DESCRIPTIONS.full)} `}
            {gt`Full takes effect immediately on ${{ names: fullNames }}.`}
          </p>
        )}
        <div>
          {SENDING_TIERS.map((example) => (
            <Example key={example} tier={example} />
          ))}
        </div>
        <p className="text-xs text-muted-foreground">
          <T>
            <a
              className="underline underline-offset-2 hover:text-foreground"
              href={TELEMETRY_GUIDE_URL}
              target="_blank"
              rel="noreferrer noopener"
            >
              What each level sends
            </a>
            {" · "}
            <a
              className="underline underline-offset-2 hover:text-foreground"
              href={TELEMETRY_EXPORT_URL}
              target="_blank"
              rel="noreferrer noopener"
            >
              Theo’s public export
            </a>
            {" · "}
            <a
              className="underline underline-offset-2 hover:text-foreground"
              href={PRIVACY_POLICY_URL}
              target="_blank"
              rel="noreferrer noopener"
            >
              Privacy policy
            </a>
          </T>
        </p>
      </div>
      {confirming === null ? null : (
        <TelemetryChangeDialog
          tier={confirming}
          onClose={(names) => {
            setConfirming(null);
            setFailed(names);
          }}
        />
      )}
    </SettingsRow>
  );
}
