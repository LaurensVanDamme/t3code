import { resolveProjectLastUsedSettings } from "@t3tools/client-runtime/state/project-last-used-settings";
import { DEFAULT_SERVER_SETTINGS, type ScopedProjectRef } from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";

import { type DraftId, useComposerDraftStore } from "../composerDraftStore";
import { readProject, readThreadShells } from "../state/entities";
import { readEnvironment, readEnvironmentProviders } from "../state/environments";
import { hasExplicitComposerModelSelection, resolveNewThreadDefaults } from "./chatThreadActions";

/** Gives a draft that moved project or machine the model a new thread there would start with. */
export function seedDraftModelSelection(draftId: DraftId, projectRef: ScopedProjectRef): void {
  const store = useComposerDraftStore.getState();
  if (hasExplicitComposerModelSelection(store.getComposerDraft(draftId))) return;
  store.applyStickyState(draftId);
  const project = readProject(projectRef);
  const serverConfig = readEnvironment(projectRef.environmentId)?.serverConfig;
  const settings = serverConfig?.settings;
  const { modelSelection } = resolveNewThreadDefaults({
    projectId: projectRef.projectId,
    projectSettings: resolveProjectSettings(
      settings ?? DEFAULT_SERVER_SETTINGS,
      projectRef.projectId,
      project ?? undefined,
    ),
    lastUsed: resolveProjectLastUsedSettings(readThreadShells(), projectRef),
    serverSettings: settings,
    managedPolicy: serverConfig?.managedPolicy,
    providers: readEnvironmentProviders(projectRef.environmentId) ?? [],
    hasStickyProvider: store.stickyActiveProvider !== null,
    now: Date.now(),
  });
  if (modelSelection) store.setModelSelection(draftId, modelSelection, { replaceOptions: true });
}
