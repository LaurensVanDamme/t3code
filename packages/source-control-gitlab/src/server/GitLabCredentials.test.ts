import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";

import * as HostProcess from "@t3tools/shared/HostProcess";
import type * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as GitLabCredentials from "./GitLabCredentials.ts";

/**
 * A scripted glab: `config get <key> --host <host>` reads `config`, `api` refreshes, and
 * `auth status` prints `status`, by default a login for every host in `config`.
 */
function harness(
  config: Record<string, Record<string, string>>,
  refreshed?: string,
  status = Object.keys(config)
    .map((host) => `${host}\n  ✓ Logged in to ${host} as user\n`)
    .join(""),
  environment: NodeJS.ProcessEnv = {},
) {
  const runs: Array<SourceControlHost.SourceControlProcessInput> = [];
  const run: SourceControlHost.SourceControlHost["Service"]["process"]["run"] = (input) =>
    Effect.sync(() => {
      runs.push(input);
      const host = input.args[input.args.indexOf("--host") + 1] ?? "";
      if (input.args[0] === "auth")
        return TestSourceControlHost.processOutput("", { stderr: status });
      if (input.args[0] === "api") {
        if (refreshed !== undefined) config[input.args[2]!]!.token = refreshed;
        return TestSourceControlHost.processOutput("{}");
      }
      return TestSourceControlHost.processOutput(`${config[host]?.[input.args[2]!] ?? ""}\n`);
    });
  const layer = GitLabCredentials.layer.pipe(
    Layer.provide(TestSourceControlHost.layer({ process: { run } })),
    Layer.provide(Layer.succeed(HostProcess.Environment, environment)),
  );
  return { layer, runs };
}

const token = (host: string) =>
  GitLabCredentials.GitLabCredentials.pipe(
    Effect.flatMap((credentials) => credentials.get(host)),
    Effect.map(Option.map(Redacted.value)),
  );

describe("GitLabCredentials", () => {
  it.effect("reads only the token glab stores for the host", () => {
    const { layer, runs } = harness({ "gitlab.example.com": { token: "stored" } });
    return Effect.gen(function* () {
      expect(yield* token("GitLab.Example.com")).toEqual(Option.some("stored"));
      expect(runs.map((input) => input.args)).toEqual([
        ["auth", "status", "--all"],
        ["config", "get", "token", "--host", "gitlab.example.com"],
        ["config", "get", "is_oauth2", "--host", "gitlab.example.com"],
        ["config", "get", "token", "--host", "gitlab.example.com"],
      ]);
      // glab would otherwise answer every host with an ambient token.
      for (const input of runs) {
        expect(input.env).toMatchObject({ GITLAB_TOKEN: "", OAUTH_TOKEN: "", CI_JOB_TOKEN: "" });
      }
      // Cached: a second read asks glab nothing.
      yield* token("gitlab.example.com");
      expect(runs).toHaveLength(4);
    }).pipe(Effect.provide(layer));
  });

  it.effect("reads the login whose api_host is the host, and nothing for other hosts", () => {
    const { layer, runs } = harness(
      { "gitlab-ssh.example.com": { token: "aliased" } },
      undefined,
      "gitlab-ssh.example.com\n  ✓ REST API Endpoint: https://gitlab.example.com/api/v4/\n",
    );
    return Effect.gen(function* () {
      expect(yield* token("gitlab.example.com")).toEqual(Option.some("aliased"));
      // A host from a merge request body that glab has no login for asks glab nothing.
      const spawned = runs.length;
      for (const host of ["attacker.example", "other.attacker.example"]) {
        expect(yield* token(host)).toEqual(Option.none());
      }
      expect(runs).toHaveLength(spawned);
    }).pipe(Effect.provide(layer));
  });

  it.effect("answers only glab's default host with the environment token", () => {
    const { layer, runs } = harness({ "gitlab.com": { token: "stored" } }, undefined, undefined, {
      GITLAB_TOKEN: "from-env",
      GITLAB_HOST: "https://gitlab.example.com",
    });
    return Effect.gen(function* () {
      expect(yield* token("gitlab.example.com")).toEqual(Option.some("from-env"));
      expect(runs).toEqual([]);
      expect(yield* token("gitlab.com")).toEqual(Option.some("stored"));
      expect(yield* token("attacker.example")).toEqual(Option.none());
    }).pipe(Effect.provide(layer));
  });

  it.effect("refreshes an OAuth login through an API call before reading it", () => {
    const { layer, runs } = harness(
      { "gitlab.com": { token: "expired", is_oauth2: "true" } },
      "refreshed",
    );
    return Effect.gen(function* () {
      expect(yield* token("gitlab.com")).toEqual(Option.some("refreshed"));
      expect(runs.map((input) => input.args)).toContainEqual([
        "api",
        "--hostname",
        "gitlab.com",
        "user",
      ]);
    }).pipe(Effect.provide(layer));
  });
});
