// Which devices and hosts a telemetry choice applies to. Pure planning first, then the runner
// that web and mobile share. The rules: a choice lowers every connected host the user can change,
// raises only the hosts the user selected, and a background sync never raises anything.

import {
  AuthSettingsWriteScope,
  type AuthSessionState,
  type EnvironmentId,
  isTelemetryTierBelow,
  lowerTelemetryTier,
  type ServerConfig,
  type ServerSetTelemetryTierInput,
  type ServerTelemetryStatus,
  sessionGrantsScope,
  type TelemetryTier,
} from "@t3tools/contracts";
import { msg } from "gt-i18n";
import * as DateTime from "effect/DateTime";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";

import type { EnvironmentPresentation } from "../connection/presentation.ts";
import { type AtomCommand, runAtomCommand } from "./runtime.ts";

export const SENDING_TIERS = ["minimal", "full"] as const;
export const TIERS = ["off", ...SENDING_TIERS] as const satisfies ReadonlyArray<TelemetryTier>;

export const TIER_LABELS = {
  off: msg({ context: "telemetry level" })`Off`,
  minimal: msg({ context: "telemetry level" })`Minimal`,
  full: msg({ context: "telemetry level" })`Full`,
};

export const TIER_DESCRIPTIONS = {
  off: msg(
    "Stops usage events, error and crash reports, connection diagnostics and agent feedback. Queued telemetry is dropped.",
  ),
  minimal: msg(
    "Sends usage events with hashed IDs, providers, catalog models and token counts, plus connection diagnostics. Hides repository and custom model names.",
  ),
  full: msg(
    "Full adds custom model names, error and performance reports, and Git remote names like github.com/acme/app, even for private repositories.",
  ),
} satisfies Record<TelemetryTier, string>;

export const EXAMPLE_LABELS = {
  minimal: msg("Example request at Minimal"),
  full: msg("Example request at Full"),
} satisfies Record<Exclude<TelemetryTier, "off">, string>;

/** Where Theo shares the exported usage data in public. */
export const TELEMETRY_EXPORT_URL = "https://x.com/theo/status/2125332535358222808";

/**
 * What a request to ingest looks like at each level, for the in-app examples. Keep these in step
 * with `eventProjection.ts` on the server.
 */
export const TELEMETRY_EXAMPLES = {
  minimal: {
    schemaVersion: 2,
    tier: "minimal",
    installId: "6f6b6694cd7be32445577c365a96e391d15580b674df1eb33d2180075f84751e",
    context: {
      appVersion: "1.42.0",
      channel: "stable",
      platform: "darwin",
      os: "macOS",
      arch: "arm64",
      serverMode: "desktop",
      clientType: "desktop-app",
    },
    events: [
      {
        uuid: "01a2569b-f67a-7fbf-821f-49ba8cc37102",
        event: "provider.turn.completed",
        timestamp: "2026-12-08T17:03:11.482Z",
        properties: {
          provider: "codex",
          model: "custom:codex",
          effort: "high",
          runtimeMode: "full-access",
          terminalStatus: "completed",
          durationMs: 48211,
          inputTokens: 18233,
          outputTokens: 912,
        },
      },
    ],
  },
  full: {
    schemaVersion: 2,
    tier: "full",
    installId: "6f6b6694cd7be32445577c365a96e391d15580b674df1eb33d2180075f84751e",
    context: {
      appVersion: "1.42.0",
      channel: "stable",
      platform: "darwin",
      os: "macOS",
      arch: "arm64",
      serverMode: "desktop",
      clientType: "desktop-app",
    },
    events: [
      {
        uuid: "01a2569b-f67a-7fbf-821f-49ba8cc37102",
        event: "provider.turn.completed",
        timestamp: "2026-12-08T17:03:11.482Z",
        properties: {
          provider: "codex",
          model: "custom:codex",
          rawModel: "acme-proxy/gpt-internal",
          repo: "github.com/acme/payroll-service",
          repoHostKind: "github",
          providerAuthKind: "apiKey",
          ttftMs: 1840,
          effort: "high",
          runtimeMode: "full-access",
          terminalStatus: "completed",
          durationMs: 48211,
          inputTokens: 18233,
          outputTokens: 912,
        },
      },
      {
        uuid: "01a2569c-bc45-7a60-8c35-80e8f2545b0f",
        event: "error.reported",
        timestamp: "2026-12-08T17:04:02.117Z",
        properties: {
          runtime: "server",
          source: "defect",
          errorTag: "TypeError",
          fingerprint: "5d41402abc4b2a76",
          appFrames: ["apps/server/src/ws.ts:2104"],
        },
      },
    ],
  },
} as const satisfies Record<Exclude<TelemetryTier, "off">, unknown>;

/** A telemetry choice and when the user made it. A default nobody chose has no time. */
export interface TelemetryChoice {
  readonly tier: TelemetryTier;
  readonly updatedAt?: string | undefined;
}

/** This device's saved choice. `null` while it is unknown: not loaded yet, or unreadable. */
export type LocalTelemetryChoice = TelemetryChoice | null;

/**
 * Why a choice can or cannot reach a host. `locked`: a policy or the environment decides its
 * tier. `read_only`: this session cannot change its settings. `offline`: its level is unknown.
 * `unsupported`: a build from before the three tiers, which ignores a saved choice.
 */
export type TelemetryHostState = "editable" | "locked" | "read_only" | "offline" | "unsupported";

export interface TelemetryHost {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly state: TelemetryHostState;
  /**
   * The host's saved choice. Its tier and time come from one settings value, so a push that
   * carries only one of them can never pair a new time with an old tier.
   */
  readonly choice?: TelemetryChoice | undefined;
  /** What the host runs at, with any lock or pause. A push can bring it after `choice`. */
  readonly status?: ServerTelemetryStatus | undefined;
}

function describeTelemetryHost(input: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly connected: boolean;
  readonly writable: boolean;
  readonly serverConfig: Pick<ServerConfig, "environment" | "observability" | "settings"> | null;
}): TelemetryHost {
  const { environmentId, label, serverConfig } = input;
  if (!input.connected || serverConfig === null) return { environmentId, label, state: "offline" };
  const status = serverConfig.observability.telemetry;
  if (status === undefined || serverConfig.environment.capabilities.telemetryTiers !== true) {
    return { environmentId, label, state: "unsupported" };
  }
  const { telemetryTier, telemetryTierUpdatedAt } = serverConfig.settings;
  return {
    environmentId,
    label,
    state: status.lockedBy !== undefined ? "locked" : input.writable ? "editable" : "read_only",
    choice: { tier: telemetryTier, updatedAt: telemetryTierUpdatedAt },
    status,
  };
}

/** The hosts of a client, from its connections and what each session may change. */
export const telemetryHostsAtom = (input: {
  readonly presentationsAtom: Atom.Atom<ReadonlyMap<EnvironmentId, EnvironmentPresentation>>;
  readonly sessionStateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<AuthSessionState, unknown>>;
}) =>
  Atom.make((get): ReadonlyArray<TelemetryHost> =>
    [...get(input.presentationsAtom)].map(([environmentId, presentation]) => {
      const session = AsyncResult.getOrElse(get(input.sessionStateAtom(environmentId)), () => null);
      return describeTelemetryHost({
        environmentId,
        label: presentation.entry.target.label,
        connected: presentation.connection.phase === "connected",
        writable: session !== null && sessionGrantsScope(session, AuthSettingsWriteScope),
        serverConfig: presentation.serverConfig,
      });
    }),
  );

/** Writes a tier to a host and answers the tier the host then has saved, or undefined on failure. */
export const telemetryHostWriter =
  (
    registry: AtomRegistry.AtomRegistry,
    command: AtomCommand<
      { readonly environmentId: EnvironmentId; readonly input: ServerSetTelemetryTierInput },
      ServerTelemetryStatus,
      unknown
    >,
  ) =>
  (environmentId: EnvironmentId, input: ServerSetTelemetryTierInput) =>
    runAtomCommand(registry, command, { environmentId, input }, { reportFailure: false }).then(
      (result) => (AsyncResult.isSuccess(result) ? result.value.configuredTier : undefined),
      () => undefined,
    );

/** Editable hosts where `tier` collects more than their saved choice. Each needs the user's yes. */
export function hostsRaisedBy(
  tier: TelemetryTier,
  hosts: ReadonlyArray<TelemetryHost>,
): ReadonlyArray<TelemetryHost> {
  return hosts.filter(
    (host) =>
      host.state === "editable" &&
      host.choice !== undefined &&
      isTelemetryTierBelow(host.choice.tier, tier),
  );
}

/**
 * The hosts that choosing Full raises with this device. Full has no review: the choice is the
 * opt-in, so the UI names these hosts before the click. A paused host is never one: its login
 * shell can still opt it out.
 */
export const fullTelemetryTargets = (hosts: ReadonlyArray<TelemetryHost>) =>
  hostsRaisedBy("full", hosts).filter((host) => host.status?.paused !== true);

/**
 * The raised hosts a review selects at first. None when the user lowers this device, because a
 * reduction must not raise anything by default. A paused host is never selected: its login shell
 * can still opt it out, so the user must name it.
 */
export function initialRaiseSelection(
  tier: TelemetryTier,
  local: TelemetryTier | null,
  hosts: ReadonlyArray<TelemetryHost>,
): ReadonlySet<EnvironmentId> {
  if (local !== null && isTelemetryTierBelow(tier, local)) return new Set();
  return new Set(
    hostsRaisedBy(tier, hosts)
      .filter((host) => host.status?.paused !== true)
      .map((host) => host.environmentId),
  );
}

export type TelemetryUnchangedReason =
  | Exclude<TelemetryHostState, "editable">
  /** Already at the chosen level. */
  | "same"
  /** The change would raise it and the user did not select it. */
  | "not_selected";

export interface TelemetryChangePlan {
  readonly tier: TelemetryTier;
  readonly writes: ReadonlyArray<{
    readonly host: TelemetryHost;
    /** The user selected this host to send more. The server refuses any other raise. */
    readonly raise: boolean;
  }>;
  readonly unchanged: ReadonlyArray<{
    readonly host: TelemetryHost;
    readonly reason: TelemetryUnchangedReason;
  }>;
}

/**
 * Plans an explicit choice. Every editable host follows it, except that a host it would raise is
 * written only when the user selected it.
 */
export function planTelemetryChange(
  tier: TelemetryTier,
  hosts: ReadonlyArray<TelemetryHost>,
  selectedRaises: ReadonlySet<EnvironmentId> = new Set(),
): TelemetryChangePlan {
  const writes: Array<TelemetryChangePlan["writes"][number]> = [];
  const unchanged: Array<TelemetryChangePlan["unchanged"][number]> = [];
  for (const host of hosts) {
    if (host.state !== "editable" || host.choice === undefined) {
      unchanged.push({ host, reason: host.state === "editable" ? "unsupported" : host.state });
      continue;
    }
    if (host.choice.tier === tier) {
      unchanged.push({ host, reason: "same" });
      continue;
    }
    const raise = isTelemetryTierBelow(host.choice.tier, tier);
    if (raise && !selectedRaises.has(host.environmentId)) {
      unchanged.push({ host, reason: "not_selected" });
      continue;
    }
    writes.push({ host, raise });
  }
  return { tier, writes, unchanged };
}

/**
 * What choosing `tier` needs, also when this device already has it: a host can still differ.
 * Off asks once when it stops anything. Full applies at once to this device and its targets.
 * Minimal asks with the hosts listed when it sends more from this device or from any host. A
 * plain reduction applies at once.
 */
export function telemetryChangeStep(
  tier: TelemetryTier,
  local: TelemetryTier | null,
  hosts: ReadonlyArray<TelemetryHost>,
  /** This device runs at `local` but could not save it, so choosing it again saves it. */
  unsaved = false,
): "none" | "confirm_off" | "review" | "apply" {
  const lowersHosts = planTelemetryChange(tier, hosts).writes.length > 0;
  const changes = local !== tier || lowersHosts || unsaved;
  if (tier === "off") return changes ? "confirm_off" : "none";
  if (tier === "full") {
    return changes || fullTelemetryTargets(hosts).length > 0 ? "apply" : "none";
  }
  const raisesLocal = local === null || isTelemetryTierBelow(local, tier);
  if (raisesLocal || hostsRaisedBy(tier, hosts).length > 0) return "review";
  return changes ? "apply" : "none";
}

/** A choice the user made, as opposed to a default. */
type TimedTelemetryChoice = Required<TelemetryChoice> & { readonly updatedAt: string };

const madeAt = (choice: TelemetryChoice) => Date.parse(choice.updatedAt ?? "");
const isTimed = (choice: TelemetryChoice): choice is TimedTelemetryChoice =>
  Number.isFinite(madeAt(choice));

/**
 * What a background sync lowers. A stricter choice the user made spreads to this device and to
 * editable hosts, unless the target has a newer choice. A default nobody chose spreads nothing.
 * Device clocks differ, so a tie goes to the more private tier. Servers apply the same rule.
 */
export function planTelemetrySync(
  local: TelemetryChoice,
  hosts: ReadonlyArray<TelemetryHost>,
): {
  readonly local: TimedTelemetryChoice | undefined;
  readonly writes: ReadonlyArray<{
    readonly host: TelemetryHost;
    readonly choice: TimedTelemetryChoice;
  }>;
} {
  const editable = hosts.flatMap((host) =>
    host.state === "editable" && host.choice !== undefined ? [{ host, choice: host.choice }] : [],
  );
  const sources = [local, ...editable.map(({ choice }) => choice)].filter(isTimed);
  const lowerFor = (target: TelemetryChoice): TimedTelemetryChoice | undefined =>
    sources
      .filter(
        (source) =>
          isTelemetryTierBelow(source.tier, target.tier) && !(madeAt(source) < madeAt(target)),
      )
      .reduce<TimedTelemetryChoice | undefined>(
        (strictest, source) =>
          strictest === undefined || isTelemetryTierBelow(source.tier, strictest.tier)
            ? source
            : strictest,
        undefined,
      );
  return {
    local: lowerFor(local),
    writes: editable.flatMap(({ host, choice }) => {
      const lower = lowerFor(choice);
      return lower === undefined ? [] : [{ host, choice: lower }];
    }),
  };
}

export interface TelemetryChangeResult {
  readonly plan: TelemetryChangePlan;
  /** False when this device could not save the choice. No host is raised then. */
  readonly localSaved: boolean;
  /** Hosts that did not take the change: the write failed, or the host kept another tier. */
  readonly failed: ReadonlyArray<TelemetryHost>;
}

/** What a client supplies to keep its telemetry choice in step with its hosts. */
export interface TelemetryFleetPlatform {
  readonly registry: AtomRegistry.AtomRegistry;
  /** See `telemetryHostsAtom`. */
  readonly hostsAtom: Atom.Atom<ReadonlyArray<TelemetryHost>>;
  /** See `telemetryHostWriter`. */
  readonly writeHost: (
    environmentId: EnvironmentId,
    input: ServerSetTelemetryTierInput,
  ) => Promise<TelemetryTier | undefined>;
  readonly readLocal: () => LocalTelemetryChoice;
  readonly subscribeLocal: (listener: () => void) => () => void;
  /** Resolves true once the choice is saved on this device. */
  readonly saveLocal: (choice: TimedTelemetryChoice) => Promise<boolean>;
  /**
   * Sets what this device itself sends, such as its relay traces. `null` while the choice is
   * unknown: nothing is sent, and nothing is recorded as a choice.
   */
  readonly applyLocalEffects: (tier: TelemetryTier | null) => void;
}

/**
 * One client's telemetry fleet. `start` keeps this device's own sends at its choice and lowers
 * hosts that reconnect with a less private one. `apply` runs an explicit choice.
 */
export function createTelemetryFleet(platform: TelemetryFleetPlatform) {
  const { registry, hostsAtom } = platform;

  // A lower tier this session chose or synced but could not save. Sends stay at or below it until
  // a choice saves, so a failed save never turns sending back on.
  let ceiling: TelemetryTier | undefined;
  const capped = (tier: TelemetryTier) =>
    ceiling === undefined ? tier : lowerTelemetryTier(tier, ceiling);

  const writeHost = (host: TelemetryHost, input: ServerSetTelemetryTierInput) =>
    platform.writeHost(host.environmentId, input).then(
      (saved) => saved === input.tier,
      () => false,
    );

  let applying = 0;
  // The last background write tried on each connected host. One try per connection: a host that
  // refuses is not asked in a loop, and it is asked again after it reconnects.
  const attempts = new Map<EnvironmentId, string>();
  let savingLocal: string | undefined;

  const sync = () => {
    // An explicit change decides everything itself.
    if (applying > 0) return;
    const hosts = registry.get(hostsAtom);
    const connected = new Set(
      hosts.filter((host) => host.state !== "offline").map((host) => host.environmentId),
    );
    for (const environmentId of attempts.keys()) {
      if (!connected.has(environmentId)) attempts.delete(environmentId);
    }
    const local = platform.readLocal();
    if (local === null) {
      platform.applyLocalEffects(ceiling === "off" ? "off" : null);
      return;
    }
    const plan = planTelemetrySync(local, hosts);
    if (plan.local !== undefined) {
      const { tier, updatedAt } = plan.local;
      ceiling = capped(tier);
      const key = `${tier}:${updatedAt}`;
      if (savingLocal !== key) {
        savingLocal = key;
        void platform
          .saveLocal({ tier, updatedAt })
          .then(
            (saved) => {
              if (saved && ceiling === tier) ceiling = undefined;
            },
            () => {},
          )
          .finally(() => {
            if (savingLocal === key) savingLocal = undefined;
          });
      }
    }
    platform.applyLocalEffects(capped(local.tier));
    for (const { host, choice } of plan.writes) {
      const key = `${choice.tier}:${choice.updatedAt}`;
      if (attempts.get(host.environmentId) === key) continue;
      attempts.set(host.environmentId, key);
      void writeHost(host, { ...choice, source: "fleet_sync" });
    }
  };

  const localTier = (): TelemetryTier | null => {
    const local = platform.readLocal();
    return local === null ? null : capped(local.tier);
  };
  const hasUnsavedReduction = (): boolean => {
    const local = platform.readLocal();
    return ceiling !== undefined && (local === null || isTelemetryTierBelow(ceiling, local.tier));
  };

  return {
    hostsAtom,
    /**
     * Applies an explicit choice to this device, then to the hosts it covers. A choice that does
     * not raise this device applies here before it is saved, so Off stops sends even when the
     * save fails. A raise saves first and changes nothing when that fails.
     */
    async apply(
      tier: TelemetryTier,
      options: {
        /**
         * The hosts the user checked in the review, or for Full the targets the UI showed
         * before the click. No other host is raised.
         */
        readonly selectedRaises?: ReadonlySet<EnvironmentId>;
      } = {},
    ): Promise<TelemetryChangeResult> {
      applying += 1;
      try {
        const hosts = registry.get(hostsAtom);
        // Full has no review. It raises a host only when the UI showed it as a target and it
        // still is one: a host that came back or left its pause after the render is not raised.
        const selected =
          tier === "full"
            ? new Set(
                fullTelemetryTargets(hosts)
                  .map((host) => host.environmentId)
                  .filter((id) => options.selectedRaises?.has(id)),
              )
            : options.selectedRaises;
        const plan = planTelemetryChange(tier, hosts, selected);
        const local = platform.readLocal();
        // A choice made before this device's level is known counts as a raise, so it sends
        // nothing until it is saved.
        const raisesLocal =
          local === null ? tier !== "off" : isTelemetryTierBelow(capped(local.tier), tier);
        if (!raisesLocal) {
          ceiling = capped(tier);
          platform.applyLocalEffects(ceiling);
        }
        const updatedAt = DateTime.formatIso(DateTime.nowUnsafe());
        const localSaved = await platform.saveLocal({ tier, updatedAt }).catch(() => false);
        if (localSaved) ceiling = undefined;

        // Reductions go out even when this device could not save. No host is raised then, and
        // each one is reported as not changed.
        const written = await Promise.all(
          plan.writes.map(({ host, raise }) =>
            raise && !localSaved
              ? false
              : writeHost(host, {
                  tier,
                  updatedAt,
                  ...(raise ? { raise } : {}),
                }),
          ),
        );
        return {
          plan,
          localSaved,
          failed: plan.writes.flatMap(({ host }, index) => (written[index] ? [] : [host])),
        };
      } finally {
        applying -= 1;
        sync();
      }
    },
    /** The level this device sends at now: its saved choice, capped by an unsaved lower one. */
    localTier,
    /** True while this device runs below its saved choice because a reduction did not save. */
    hasUnsavedReduction,
    /**
     * What choosing `tier` needs now: see `telemetryChangeStep`. A reduction that did not save
     * can be chosen again, so the user can retry it.
     */
    changeStep: (tier: TelemetryTier) =>
      telemetryChangeStep(tier, localTier(), registry.get(hostsAtom), hasUnsavedReduction()),
    start(): () => void {
      const stops = [
        registry.subscribe(hostsAtom, sync, { immediate: true }),
        platform.subscribeLocal(sync),
      ];
      return () => stops.forEach((stop) => stop());
    },
  };
}

export type TelemetryFleet = ReturnType<typeof createTelemetryFleet>;
