import Constants from "expo-constants";
import { Observe } from "expo-observe";

// Importing expo-observe installs its global JS error handler; reports leave only through the relay.
// Our expo-observe patch sends an error as its type and stack locations, without its message, and
// sends a launch's records only after a `configure` with sending on in that same launch. So
// nothing leaves until `mobileTelemetry.ts` applies the saved telemetry level.
const relayUrl: unknown = Constants.expoConfig?.extra?.relay?.url;
const appVariant: unknown = Constants.expoConfig?.extra?.appVariant;

export const crashReportingAvailable = typeof relayUrl === "string" && relayUrl.trim() !== "";

let sending: boolean | undefined;

/** Records a caught error for crash reporting, unless crash reports are off. */
export function reportError(error: unknown) {
  if (sending !== false) Observe.reportError(error);
}

interface PromiseRejectionTracker {
  readonly enablePromiseRejectionTracker?: (options: {
    readonly allRejections: boolean;
    readonly onUnhandled: (id: number, rejection: unknown) => void;
  }) => void;
}

// React Native tracks unhandled rejections only in development, for LogBox; Observe has no hook.
if (!__DEV__) {
  const hermes: PromiseRejectionTracker | undefined = Reflect.get(globalThis, "HermesInternal");
  hermes?.enablePromiseRejectionTracker?.({
    allRejections: true,
    onUnhandled: (_id, rejection) => reportError(rejection),
  });
}

/**
 * Turns crash reports on or off. Off drops every unsent report, and nothing recorded in this
 * launch is sent even when reports are turned on again before the next launch.
 */
export function setCrashReportsEnabled(enabled: boolean) {
  const next = crashReportingAvailable && enabled;
  if (next === sending) return;
  sending = next;
  Observe.configure({
    dispatchingEnabled: next,
    errorHandlingEnabled: next,
    ...(typeof appVariant === "string" ? { environment: appVariant } : {}),
  });
}

if (!crashReportingAvailable) setCrashReportsEnabled(false);
