import {
  EnvironmentId,
  type ServerSetTelemetryTierInput,
  type ServerTelemetryStatus,
  type TelemetryTier,
} from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import {
  createTelemetryFleet,
  fullTelemetryTargets,
  initialRaiseSelection,
  planTelemetryChange,
  planTelemetrySync,
  type TelemetryChoice,
  telemetryChangeStep,
  type TelemetryHost,
  type TelemetryHostState,
} from "./telemetryFleet.ts";

const MARCH = "2026-03-01T00:00:00.000Z";
const APRIL = "2026-04-01T00:00:00.000Z";
const MAY = "2026-05-01T00:00:00.000Z";

const host = (
  name: string,
  tier: TelemetryTier,
  options: {
    readonly state?: TelemetryHostState;
    readonly updatedAt?: string;
    readonly status?: Partial<ServerTelemetryStatus>;
  } = {},
): TelemetryHost => ({
  environmentId: EnvironmentId.make(name),
  label: name,
  state: options.state ?? "editable",
  choice: { tier, updatedAt: options.updatedAt },
  status: { effectiveTier: tier, configuredTier: tier, ...options.status },
});
const offline: TelemetryHost = {
  environmentId: EnvironmentId.make("laptop"),
  label: "laptop",
  state: "offline",
};
const legacy: TelemetryHost = { ...offline, label: "old", state: "unsupported" };
const locked = host("ci", "off", {
  state: "locked",
  status: { lockedBy: "environment", lockDetail: "DO_NOT_TRACK" },
});
const names = (hosts: ReadonlyArray<{ readonly host: TelemetryHost }>) =>
  hosts.map(({ host: { label } }) => label);

describe("planTelemetryChange", () => {
  it("lowers every editable host and leaves the rest with a reason", () => {
    const plan = planTelemetryChange("off", [
      host("studio", "full"),
      locked,
      host("shared", "minimal", { state: "read_only" }),
      host("quiet", "off"),
      offline,
      legacy,
    ]);
    expect(names(plan.writes)).toEqual(["studio"]);
    expect(plan.unchanged.map(({ host: { label }, reason }) => [label, reason])).toEqual([
      ["ci", "locked"],
      ["shared", "read_only"],
      ["quiet", "same"],
      ["laptop", "offline"],
      ["old", "unsupported"],
    ]);
  });

  it("raises only the hosts the user selected", () => {
    const hosts = [
      host("studio", "minimal"),
      host("mini", "off"),
      host("paused", "minimal", { status: { paused: true } }),
      host("already", "full"),
    ];
    // A paused host is never selected for the user.
    expect(fullTelemetryTargets(hosts).map(({ label }) => label)).toEqual(["studio", "mini"]);
    expect([...initialRaiseSelection("minimal", "off", hosts)]).toEqual(["mini"]);
    // Lowering this device selects no host to send more.
    expect([...initialRaiseSelection("minimal", "full", hosts)]).toEqual([]);
    const plan = planTelemetryChange("full", hosts, new Set([EnvironmentId.make("studio")]));
    expect(plan.writes.map(({ host: { label }, raise }) => [label, raise])).toEqual([
      ["studio", true],
    ]);
    expect(plan.unchanged.map(({ reason }) => reason)).toEqual([
      "not_selected",
      "not_selected",
      "same",
    ]);
  });
});

describe("telemetryChangeStep", () => {
  it("lets a device that is already Off turn off a host that still sends", () => {
    expect(telemetryChangeStep("off", "off", [host("studio", "minimal"), locked])).toBe(
      "confirm_off",
    );
    expect(telemetryChangeStep("off", "off", [host("quiet", "off"), locked, offline])).toBe("none");
  });

  it("applies Full at once, and again while a target still differs", () => {
    expect(telemetryChangeStep("full", "minimal", [])).toBe("apply");
    // A host that came back, or that refused before, can be added to Full.
    expect(telemetryChangeStep("full", "full", [host("studio", "minimal")])).toBe("apply");
    const paused = host("paused", "minimal", { status: { paused: true } });
    expect(telemetryChangeStep("full", "full", [paused, locked, offline])).toBe("none");
  });

  it("reviews a raise to Minimal, also of a host when this device goes down", () => {
    // Lowering this device would raise a host that is Off, so it is reviewed, not applied.
    expect(telemetryChangeStep("minimal", "full", [host("mini", "off")])).toBe("review");
    expect(telemetryChangeStep("minimal", "full", [host("studio", "full"), locked])).toBe("apply");
    expect(telemetryChangeStep("minimal", "minimal", [host("studio", "full")])).toBe("apply");
    expect(telemetryChangeStep("minimal", "minimal", [host("studio", "minimal")])).toBe("none");
    expect(telemetryChangeStep("minimal", "off", [])).toBe("review");
  });
});

describe("planTelemetrySync", () => {
  it("spreads a newer stricter choice to this device and to editable hosts", () => {
    const plan = planTelemetrySync({ tier: "full", updatedAt: MARCH }, [
      host("studio", "off", { updatedAt: MAY }),
      host("mini", "minimal", { updatedAt: MARCH }),
      host("shared", "full", { state: "read_only" }),
      host("ci", "full", { state: "locked" }),
    ]);
    expect(plan.local).toEqual({ tier: "off", updatedAt: MAY });
    expect(plan.writes.map(({ host: { label }, choice }) => [label, choice.tier])).toEqual([
      ["mini", "off"],
    ]);
  });

  it("never raises, and keeps a host's newer choice", () => {
    const plan = planTelemetrySync({ tier: "off", updatedAt: MARCH }, [
      host("studio", "full", { updatedAt: MAY }),
      host("mini", "full", { updatedAt: MARCH }),
      host("fresh", "minimal"),
    ]);
    expect(plan.local).toBeUndefined();
    // A tie and a host that never chose both go to the more private tier.
    expect(names(plan.writes)).toEqual(["mini", "fresh"]);
  });

  it("does not spread a default that nobody chose", () => {
    const plan = planTelemetrySync({ tier: "minimal" }, [
      host("studio", "full", { updatedAt: MAY }),
      host("mini", "off"),
    ]);
    expect(plan).toEqual({ local: undefined, writes: [] });
  });

  it("does not undo a raise when the settings arrive before the status", () => {
    // Host A was Off in March. Another device raised it to Full in May. This client has the new
    // saved choice but still the old status.
    const raised: TelemetryHost = {
      ...host("a", "full", { updatedAt: MAY }),
      status: { effectiveTier: "off", configuredTier: "off" },
    };
    const plan = planTelemetrySync({ tier: "minimal", updatedAt: APRIL }, [
      raised,
      host("b", "minimal", { updatedAt: APRIL }),
    ]);
    expect(plan).toEqual({ local: undefined, writes: [] });
  });
});

/** A fleet over in-memory hosts that records every write and answers with `saved`. */
function fleetOf(initial: { readonly local: TelemetryChoice; readonly hosts: TelemetryHost[] }) {
  const registry = AtomRegistry.make();
  const hostsAtom = Atom.make<ReadonlyArray<TelemetryHost>>(initial.hosts).pipe(Atom.keepAlive);
  let local = initial.local;
  const listeners = new Set<() => void>();
  const writes: Array<readonly [string, ServerSetTelemetryTierInput]> = [];
  const state = {
    saved: (input: ServerSetTelemetryTierInput): TelemetryTier | undefined => input.tier,
    localSaves: true,
    effects: [] as Array<TelemetryTier | null>,
  };
  const fleet = createTelemetryFleet({
    registry,
    hostsAtom,
    writeHost: async (environmentId, input) => {
      writes.push([environmentId, input]);
      return state.saved(input);
    },
    readLocal: () => local,
    subscribeLocal: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    saveLocal: async (choice) => {
      if (!state.localSaves) return false;
      local = choice;
      listeners.forEach((listener) => listener());
      return true;
    },
    applyLocalEffects: (tier) => void state.effects.push(tier),
  });
  const setHosts = (hosts: ReadonlyArray<TelemetryHost>) => registry.set(hostsAtom, hosts);
  const settle = async () => {
    for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
  };
  return { fleet, writes, state, setHosts, settle, local: () => local };
}

describe("createTelemetryFleet", () => {
  const OFF = { tier: "off", updatedAt: MAY } as const;

  it("tries a refused reduction once per connection, and again when the host returns", async () => {
    const studio = host("studio", "full", { updatedAt: MARCH });
    const { fleet, writes, state, setHosts, settle } = fleetOf({ local: OFF, hosts: [studio] });
    state.saved = () => undefined;
    const stop = fleet.start();
    await settle();
    // More pushes from the host while it is connected do not repeat the write.
    setHosts([{ ...studio, label: "Studio" }]);
    setHosts([studio, locked]);
    await settle();
    expect(writes).toHaveLength(1);
    expect(writes[0]).toEqual(["studio", { ...OFF, source: "fleet_sync" }]);

    setHosts([{ ...offline, environmentId: studio.environmentId }, locked]);
    setHosts([studio, locked]);
    await settle();
    expect(writes).toHaveLength(2);
    stop();
  });

  it("reports a host that answers with another tier as not changed", async () => {
    const studio = host("studio", "off");
    const { fleet, state, writes } = fleetOf({ local: { tier: "minimal" }, hosts: [studio] });
    // The host refuses the raise and answers with the tier it kept.
    state.saved = () => "off";
    const result = await fleet.apply("full", {
      selectedRaises: new Set([studio.environmentId]),
    });
    expect(writes[0]?.[1]).toMatchObject({ tier: "full", raise: true });
    expect(names(result.failed.map((failed) => ({ host: failed })))).toEqual(["studio"]);
  });

  it("raises only the targets shown before Full was chosen", async () => {
    const paused = host("paused", "minimal", { status: { paused: true } });
    // "late" became editable after the render, so it was not shown as a target.
    const hosts = [host("studio", "minimal"), host("late", "off"), paused, locked, offline];
    const { fleet, writes } = fleetOf({ local: { tier: "minimal" }, hosts });
    const shown = new Set([EnvironmentId.make("studio"), EnvironmentId.make("paused")]);
    const result = await fleet.apply("full", { selectedRaises: shown });
    expect(writes.map(([id, input]) => [id, input.tier, input.raise])).toEqual([
      ["studio", "full", true],
    ]);
    expect(result.plan.unchanged.map(({ host: { label } }) => label)).toEqual([
      "late",
      "paused",
      "ci",
      "laptop",
    ]);
    // No shown targets means no host is raised.
    writes.length = 0;
    await fleet.apply("full");
    expect(writes).toEqual([]);
  });

  it("writes only the Off choice and its time to each editable host, even from a device already Off", async () => {
    const paused = host("paused", "full", { status: { paused: true } });
    const hosts = [host("studio", "minimal"), host("mini", "full"), paused, locked, offline];
    const { fleet, writes, local } = fleetOf({ local: { tier: "off" }, hosts });
    const result = await fleet.apply("off");
    const choice = { tier: "off", updatedAt: local().updatedAt };
    expect(writes.filter(([, input]) => input.source !== "fleet_sync")).toEqual([
      ["studio", choice],
      ["mini", choice],
      ["paused", choice],
    ]);
    expect(result.failed).toEqual([]);
  });

  it("keeps a failed local reduction in force and reports it", async () => {
    const { fleet, state } = fleetOf({ local: { tier: "full" }, hosts: [] });
    state.localSaves = false;
    const result = await fleet.apply("off");
    expect(result.localSaved).toBe(false);
    expect(fleet.localTier()).toBe("off");
    expect(state.effects.at(-1)).toBe("off");
    // The device shows Off, and Off can be chosen again to retry the save.
    expect(fleet.changeStep("off")).toBe("confirm_off");
    state.localSaves = true;
    expect((await fleet.apply("off")).localSaved).toBe(true);
    expect(fleet.changeStep("off")).toBe("none");
    // A raise that cannot be saved changes nothing, on the device or on a host.
    const raised = fleetOf({ local: { tier: "off" }, hosts: [host("studio", "off")] });
    raised.state.localSaves = false;
    const raise = await raised.fleet.apply("full", {
      selectedRaises: new Set([EnvironmentId.make("studio")]),
    });
    expect([raise.localSaved, raised.writes, raised.fleet.localTier()]).toEqual([false, [], "off"]);
    expect(names(raise.failed.map((failed) => ({ host: failed })))).toEqual(["studio"]);

    // Lowering this device with an Off host checked: the save fails, so the host is not raised,
    // and a host above the new level is still lowered.
    const mixed = fleetOf({
      local: { tier: "full" },
      hosts: [host("quiet", "off"), host("studio", "full")],
    });
    mixed.state.localSaves = false;
    const lowered = await mixed.fleet.apply("minimal", {
      selectedRaises: new Set([EnvironmentId.make("quiet")]),
    });
    expect(mixed.writes.map(([id, input]) => [id, input.tier])).toEqual([["studio", "minimal"]]);
    expect(names(lowered.failed.map((failed) => ({ host: failed })))).toEqual(["quiet"]);
  });
});
