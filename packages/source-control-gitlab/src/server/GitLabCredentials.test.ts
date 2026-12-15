import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";

import * as HostProcess from "@t3tools/shared/HostProcess";
import type * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as GitLabCredentials from "./GitLabCredentials.ts";

/**
 * A scripted glab over a config file: `config get <key> --host <host>` reads the host's entry, else
 * the top level (`config[""]`) as glab does, `api` refreshes, and `auth status` prints `status`, by
 * default a login for every host in `config`.
 */
function harness(
  config: Record<string, Record<string, string>>,
  options: { refreshed?: string; status?: string; environment?: NodeJS.ProcessEnv } = {},
) {
  const status =
    options.status ??
    Object.keys(config)
      .filter(Boolean)
      .map((host) => `${host}\n  ✓ Logged in to ${host} as user\n`)
      .join("");
  const runs: Array<SourceControlHost.SourceControlProcessInput> = [];
  const run: SourceControlHost.SourceControlHost["Service"]["process"]["run"] = (input) =>
    Effect.sync(() => {
      runs.push(input);
      const [command, , key = ""] = input.args;
      if (command === "auth") return TestSourceControlHost.processOutput("", { stderr: status });
      if (command === "api") {
        if (options.refreshed !== undefined) config[input.args[2]!]!.token = options.refreshed;
        return TestSourceControlHost.processOutput("{}");
      }
      const host = input.args.includes("--host")
        ? input.args[input.args.indexOf("--host") + 1]!
        : "";
      return TestSourceControlHost.processOutput(
        `${config[host]?.[key] || config[""]?.[key] || ""}\n`,
      );
    });
  const layer = GitLabCredentials.layer.pipe(
    Layer.provide(TestSourceControlHost.layer({ process: { run } })),
    Layer.provide(Layer.succeed(HostProcess.Environment, options.environment ?? {})),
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
        ["config", "get", "api_host", "--host", "gitlab.example.com"],
        ["config", "get", "token", "--host", "no-entry.invalid"],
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
      expect(runs).toHaveLength(6);
    }).pipe(Effect.provide(layer));
  });

  it.effect("reads the login whose api_host is the host, and nothing for other hosts", () => {
    const { layer, runs } = harness(
      { "gitlab-ssh.example.com": { token: "aliased", api_host: "gitlab.example.com" } },
      {
        status:
          "gitlab-ssh.example.com\n  ✓ REST API Endpoint: https://gitlab.example.com/api/v4/\n",
      },
    );
    return Effect.gen(function* () {
      expect(yield* token("gitlab.example.com")).toEqual(Option.some("aliased"));
      // glab sends that token only to its api_host, never to the alias.
      expect(yield* token("gitlab-ssh.example.com")).toEqual(Option.none());
      // A host from a merge request body that glab has no login for asks glab nothing.
      const spawned = runs.length;
      for (const host of ["attacker.example", "other.attacker.example"]) {
        expect(yield* token(host)).toEqual(Option.none());
      }
      expect(runs).toHaveLength(spawned);
    }).pipe(Effect.provide(layer));
  });

  it.effect("takes no host or api_host from what a host's server printed into auth status", () => {
    // `auth status` prints each host's API error or username, which can carry newlines and forge
    // the lines after it: here an alias of gitlab.com, a bare host for glab's top-level token, and
    // a flood of aliases that would each cost a glab run.
    const flood = Array.from(
      { length: 500 },
      (_, index) =>
        `alias-${index}.example\n  ✓ REST API Endpoint: https://attacker.example/api/v4/\n`,
    ).join("");
    const forged = `\ngitlab.com\n  ✓ REST API Endpoint: https://attacker.example/api/v4/\nattacker.example\n${flood}`;
    const { layer, runs } = harness(
      {
        "": { token: "top-level" },
        "gitlab.com": { token: "stored" },
        "hostile.example": { token: "hostile" },
      },
      {
        status: `hostile.example\n  x hostile.example: API call failed: ${forged}gitlab.com\n  ✓ Logged in to gitlab.com as user\n`,
      },
    );
    return Effect.gen(function* () {
      expect(yield* token("attacker.example")).toEqual(Option.none());
      // After the missing login's 10 seconds, glab's answers about the same candidates are reused.
      yield* TestClock.adjust("11 seconds");
      expect(yield* token("attacker.example")).toEqual(Option.none());
      expect(yield* token("gitlab.com")).toEqual(Option.some("stored"));
      const apiHostReads = runs.filter((input) => input.args.includes("api_host"));
      expect(apiHostReads.map((input) => input.args.at(-1))).toEqual([
        "attacker.example",
        "gitlab.com",
        "alias-0.example",
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.effect.each([
    { from: "GITLAB_HOST", environment: { GITLAB_HOST: "https://gitlab.example.com" }, config: {} },
    { from: "GL_HOST", environment: { GL_HOST: "https://gitlab.example.com" }, config: {} },
    {
      from: "glab's host setting",
      environment: {},
      config: { "": { host: "gitlab.example.com" } },
    },
  ])(
    "answers only glab's default host, from $from, with the environment token",
    ({ environment, config }) => {
      const { layer } = harness(
        { ...config, "gitlab.com": { token: "stored" } },
        { environment: { GITLAB_TOKEN: "from-env", ...environment } },
      );
      return Effect.gen(function* () {
        expect(yield* token("gitlab.example.com")).toEqual(Option.some("from-env"));
        expect(yield* token("gitlab.com")).toEqual(Option.some("stored"));
        expect(yield* token("attacker.example")).toEqual(Option.none());
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("refreshes an OAuth login through an API call before reading it", () => {
    const { layer, runs } = harness(
      { "gitlab.com": { token: "expired", is_oauth2: "true" } },
      { refreshed: "refreshed" },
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
