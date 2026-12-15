import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { ProjectLastUsedSettings } from "@t3tools/client-runtime/state/project-last-used-settings";
import {
  isManagedSettingPath,
  managedRuntimeModeDenial,
  resolveProjectProviderInstanceEnabled,
  type ManagedPolicySummary,
  type EnvironmentId,
  type ModelSelection,
  type ProjectId,
  type RuntimeMode,
  type ScopedProjectRef,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import type { ResolvedProjectSettings } from "@t3tools/shared/projectSettings";
import type { ComposerThreadDraftState, DraftThreadEnvMode } from "../composerDraftStore";
import { resolveProjectDefaultProviderModelSelection } from "../providerInstances";

type ComposerModelSelectionState = Pick<
  ComposerThreadDraftState,
  "activeProvider" | "modelSelectionByProvider" | "modelSelectionExplicit"
>;

interface ThreadContextLike {
  environmentId: EnvironmentId;
  projectId: ProjectId;
}

interface NewThreadHandler {
  (
    projectRef: ScopedProjectRef,
    options?: {
      branch?: string | null;
      worktreePath?: string | null;
      envMode?: DraftThreadEnvMode;
      startFromOrigin?: boolean;
    },
  ): Promise<unknown>;
}

export interface ChatThreadActionContext {
  readonly activeDraftThread: ThreadContextLike | null;
  readonly activeThread: ThreadContextLike | undefined;
  readonly defaultProjectRef: ScopedProjectRef | null;
  readonly handleNewThread: NewThreadHandler;
}

export function resolveNewDraftStartFromOrigin(input: {
  envMode: DraftThreadEnvMode;
  newWorktreesStartFromOrigin: boolean;
}): boolean {
  return input.envMode === "worktree" && input.newWorktreesStartFromOrigin;
}

/**
 * A runtime mode configured on the project or locked by policy wins over the project's
 * last-used one, which yields to the server's policy-clamped default when the policy denies it.
 */
export function resolveDefaultRuntimeMode(
  projectSettings: ResolvedProjectSettings,
  lastUsedRuntimeMode: RuntimeMode | null,
  managedPolicy: ManagedPolicySummary | undefined,
): RuntimeMode {
  const inherited =
    projectSettings.sources.defaultRuntimeMode === "environment" &&
    !isManagedSettingPath(managedPolicy, "defaultRuntimeMode")
      ? lastUsedRuntimeMode
      : null;
  return inherited !== null && managedRuntimeModeDenial(managedPolicy, inherited) === undefined
    ? inherited
    : projectSettings.settings.defaultRuntimeMode;
}

/** Whether the provider instance a selection names is still on for the project. */
function isSelectionInstanceEnabled(
  selection: ModelSelection,
  providers: ReadonlyArray<ServerProvider>,
  serverSettings: ServerSettings | undefined,
  projectId: ProjectId,
): boolean {
  const provider = providers.find((entry) => entry.instanceId === selection.instanceId);
  return (
    provider?.enabled === true &&
    (serverSettings === undefined ||
      resolveProjectProviderInstanceEnabled(serverSettings, projectId, provider.instanceId))
  );
}

/**
 * What a new thread in a project starts with when the draft has no pick of its own: a setting
 * on the project or locked by policy, then the project's last user-used settings (while that
 * provider is on), then environment defaults. Only defaults yield to the usage-limit fallback.
 */
export function resolveNewThreadDefaults(input: {
  readonly projectId: ProjectId;
  readonly projectSettings: ResolvedProjectSettings;
  readonly lastUsed: ProjectLastUsedSettings | null;
  readonly serverSettings: ServerSettings | undefined;
  readonly managedPolicy: ManagedPolicySummary | undefined;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly hasStickyProvider: boolean;
  readonly now: number;
}): {
  readonly modelSelection: ModelSelection | null;
  readonly runtimeMode: RuntimeMode;
} {
  const { settings, sources } = input.projectSettings;
  const runtimeMode = resolveDefaultRuntimeMode(
    input.projectSettings,
    input.lastUsed?.runtimeMode ?? null,
    input.managedPolicy,
  );
  const projectSelection =
    sources.defaultModelSelection === "environment" ? null : settings.defaultModelSelection;
  if (
    !projectSelection &&
    input.lastUsed &&
    !isManagedSettingPath(input.managedPolicy, "defaultModelSelection") &&
    isSelectionInstanceEnabled(
      input.lastUsed.modelSelection,
      input.providers,
      input.serverSettings,
      input.projectId,
    )
  ) {
    return { modelSelection: input.lastUsed.modelSelection, runtimeMode };
  }
  const defaultSelection = settings.defaultModelSelection ?? null;
  const resolution = resolveNewThreadModelSelection({
    defaultSelection:
      defaultSelection ??
      (input.hasStickyProvider || !input.serverSettings
        ? null
        : resolveProjectDefaultProviderModelSelection(
            input.providers,
            input.serverSettings,
            input.projectId,
          )),
    fallbackSelection: input.serverSettings?.fallbackModelSelection ?? null,
    providers: input.providers,
    ...(input.serverSettings ? { settings: input.serverSettings } : {}),
    projectId: input.projectId,
    now: input.now,
  });
  return {
    modelSelection: resolution.fallback ? resolution.selection : defaultSelection,
    runtimeMode,
  };
}

export function hasExplicitComposerModelSelection(
  draft: ComposerModelSelectionState | null | undefined,
): boolean {
  const activeProvider = draft?.activeProvider;
  return (
    draft?.modelSelectionExplicit === true &&
    activeProvider !== null &&
    activeProvider !== undefined &&
    draft.modelSelectionByProvider[activeProvider] !== undefined
  );
}

export function threadHasStarted(
  thread: Pick<EnvironmentThreadShell, "latestRun" | "itemCount" | "runtime"> | null | undefined,
): boolean {
  return Boolean(thread && (thread.latestRun !== null || thread.itemCount > 0 || thread.runtime));
}

/**
 * A draft is seeded from sticky state, project defaults, prompt links, or a carried selection.
 * That seed is what an unstarted thread sends; once the thread has started, its own selection
 * wins unless the user picked a model or traits for it.
 */
export function draftModelSelectionApplies(
  draft: Pick<ComposerThreadDraftState, "modelSelectionExplicit"> | null | undefined,
  threadStarted: boolean,
): boolean {
  return !threadStarted || draft?.modelSelectionExplicit === true;
}

export function resolveThreadActionProjectRef(
  context: ChatThreadActionContext,
): ScopedProjectRef | null {
  if (context.activeThread) {
    return scopeProjectRef(context.activeThread.environmentId, context.activeThread.projectId);
  }
  if (context.activeDraftThread) {
    return scopeProjectRef(
      context.activeDraftThread.environmentId,
      context.activeDraftThread.projectId,
    );
  }
  return context.defaultProjectRef;
}

export async function startNewThreadFromContext(
  context: ChatThreadActionContext,
): Promise<boolean> {
  const projectRef = resolveThreadActionProjectRef(context);
  if (!projectRef) {
    return false;
  }

  await context.handleNewThread(projectRef);
  return true;
}
