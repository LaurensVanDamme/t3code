import {
  createTelemetryFleet,
  type LocalTelemetryChoice,
  telemetryHostsAtom,
  telemetryHostWriter,
} from "@t3tools/client-runtime/state/telemetry-fleet";

import { CLIENT_LABS_SETTING_KEYS } from "@t3tools/contracts/settings";

import { setClientLabsReader, setClientTelemetryTier } from "~/cloud/publicConfig";
import {
  getClientSettings,
  getClientSettingsHydratedSnapshot,
  persistClientSettingsUpdate,
  subscribeClientSettings,
  subscribeClientSettingsHydration,
} from "~/hooks/useSettings";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentPresentations } from "~/state/presentation";
import { serverEnvironment } from "~/state/server";
import { environmentSession } from "~/state/session";

/** This browser's saved choice. `null` until the settings load, and while they cannot be read. */
function readLocalTelemetryChoice(): LocalTelemetryChoice {
  if (!getClientSettingsHydratedSnapshot()) return null;
  const { telemetryTier, telemetryTierUpdatedAt } = getClientSettings();
  return { tier: telemetryTier, updatedAt: telemetryTierUpdatedAt };
}

export function subscribeLocalTelemetryChoice(listener: () => void): () => void {
  const stops = [subscribeClientSettings(listener), subscribeClientSettingsHydration(listener)];
  return () => stops.forEach((stop) => stop());
}

setClientLabsReader(() => {
  const settings = getClientSettings();
  return CLIENT_LABS_SETTING_KEYS.filter((key) => settings[key]);
});

export const telemetryFleet = createTelemetryFleet({
  registry: appAtomRegistry,
  hostsAtom: telemetryHostsAtom({
    presentationsAtom: environmentPresentations.presentationsAtom,
    sessionStateAtom: environmentSession.sessionStateAtom,
  }),
  writeHost: telemetryHostWriter(appAtomRegistry, serverEnvironment.setTelemetryTier),
  readLocal: readLocalTelemetryChoice,
  subscribeLocal: subscribeLocalTelemetryChoice,
  saveLocal: ({ tier, updatedAt }) =>
    persistClientSettingsUpdate((current) => ({
      ...current,
      telemetryTier: tier,
      telemetryTierUpdatedAt: updatedAt,
    })).then(() => true),
  applyLocalEffects: setClientTelemetryTier,
});
