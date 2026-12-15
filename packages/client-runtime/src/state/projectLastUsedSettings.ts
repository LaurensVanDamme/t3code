import {
  isListedThreadLineage,
  type EnvironmentId,
  type ModelSelection,
  type ProjectId,
  type RuntimeMode,
} from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "./models.ts";

export type ProjectLastUsedSettingsThread = Pick<
  EnvironmentThreadShell,
  "environmentId" | "projectId" | "modelSelection" | "runtimeMode" | "updatedAt"
> & {
  readonly latestUserAuthoredMessageAt?: string | null;
  readonly lineage?: EnvironmentThreadShell["lineage"];
};

export interface ProjectLastUsedSettings {
  readonly modelSelection: ModelSelection;
  readonly runtimeMode: RuntimeMode;
}

/**
 * Settings of the project thread the user last wrote in. Threads kept out of thread lists
 * (subagents, side chats, workflow steps) and a null latestUserAuthoredMessageAt (automation
 * only) say nothing about the user's choice for a new thread.
 * Older servers omit the field; those threads rank by updatedAt, below any that carry it.
 */
export function resolveProjectLastUsedSettings(
  threads: ReadonlyArray<ProjectLastUsedSettingsThread>,
  project: { readonly environmentId: EnvironmentId; readonly projectId: ProjectId },
): ProjectLastUsedSettings | null {
  let authored: ProjectLastUsedSettingsThread | null = null;
  let authoredAt = "";
  let legacy: ProjectLastUsedSettingsThread | null = null;
  let legacyAt = "";
  for (const thread of threads) {
    if (
      thread.environmentId !== project.environmentId ||
      thread.projectId !== project.projectId ||
      (thread.lineage !== undefined && !isListedThreadLineage(thread.lineage)) ||
      thread.latestUserAuthoredMessageAt === null
    ) {
      continue;
    }
    if (thread.latestUserAuthoredMessageAt === undefined) {
      if (legacy === null || thread.updatedAt > legacyAt) {
        legacy = thread;
        legacyAt = thread.updatedAt;
      }
    } else if (authored === null || thread.latestUserAuthoredMessageAt > authoredAt) {
      authored = thread;
      authoredAt = thread.latestUserAuthoredMessageAt;
    }
  }
  const latest = authored ?? legacy;
  return latest === null
    ? null
    : {
        modelSelection: latest.modelSelection,
        runtimeMode: latest.runtimeMode,
      };
}
