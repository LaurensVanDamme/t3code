import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  type ManagedPolicySummary,
  type RuntimeMode,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { describe, expect, it } from "vite-plus/test";

import { resolveDefaultRuntimeMode } from "./chatThreadActions";

const projectId = ProjectId.make("project-a");
const policy = (input: Partial<ManagedPolicySummary> = {}): ManagedPolicySummary => ({
  organization: "Example Corp",
  lockedSettings: [],
  ...input,
});

describe("resolveDefaultRuntimeMode", () => {
  // The environment default is Supervised (policy-clamped by the server); history last used Auto.
  it.each<{
    readonly name: string;
    readonly projectMode?: RuntimeMode;
    readonly managedPolicy?: ManagedPolicySummary;
    readonly expected: RuntimeMode;
  }>([
    { name: "no policy", expected: "auto" },
    { name: "an unlocked policy", managedPolicy: policy(), expected: "auto" },
    {
      name: "a locked default",
      managedPolicy: policy({ lockedSettings: ["defaultRuntimeMode"] }),
      expected: "approval-required",
    },
    {
      name: "a ceiling below the last-used mode",
      managedPolicy: policy({ limits: { maxRuntimeMode: "auto-accept-edits" } }),
      expected: "approval-required",
    },
    {
      name: "a project's own mode",
      projectMode: "auto-accept-edits",
      expected: "auto-accept-edits",
    },
  ])("with $name, starts in $expected", ({ projectMode, managedPolicy, expected }) => {
    const projectSettings = resolveProjectSettings(
      {
        ...DEFAULT_SERVER_SETTINGS,
        defaultRuntimeMode: "approval-required",
        projectSettingsOverrides:
          projectMode === undefined ? {} : { [projectId]: { defaultRuntimeMode: projectMode } },
      },
      projectId,
    );

    expect(resolveDefaultRuntimeMode(projectSettings, "auto", managedPolicy)).toBe(expected);
  });
});
