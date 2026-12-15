import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";

import * as GitLabCli from "./GitLabCli.ts";
import { type GitLabAuthStatusHost, parseGitLabAuthStatusHosts } from "./gitLabAuthStatus.ts";

/** How long a token, or the list of hosts glab has config for, is reused. */
const TOKEN_TTL = Duration.minutes(5);
/** A missing login is asked again soon, so a fresh `glab auth login` applies. */
const MISSING_TTL = Duration.seconds(10);
/** A host no glab config has an entry for (`.invalid` is reserved). */
const NO_ENTRY_HOST = "no-entry.invalid";

/**
 * glab hands an environment token to whichever host it is asked about. The host here comes from a
 * URL someone wrote into a merge request, so only the token stored for that host may answer.
 */
const STORED_ONLY_ENV = {
  GITLAB_TOKEN: "",
  GITLAB_ACCESS_TOKEN: "",
  OAUTH_TOKEN: "",
  CI_JOB_TOKEN: "",
  GLAB_ENABLE_CI_AUTOLOGIN: "false",
};

/** The token `glab` stores for a GitLab host, used to read what that host serves to the user. */
export class GitLabCredentials extends Context.Service<
  GitLabCredentials,
  {
    /** None when `glab` holds no login for the host. */
    readonly get: (host: string) => Effect.Effect<Option.Option<Redacted.Redacted<string>>>;
    /** Drops the held token after GitLab refused it, so the next read asks `glab` again. */
    readonly invalidate: (host: string) => Effect.Effect<void>;
  }
>()("@t3tools/source-control-gitlab/server/GitLabCredentials") {}

/** @public */
export const make = Effect.gen(function* () {
  const { process } = yield* SourceControlHost.SourceControlHost;
  const workingDirectory = yield* HostProcess.WorkingDirectory;
  const environment = yield* HostProcess.Environment;
  const environmentToken = GitLabCli.environmentToken(environment);

  const run = (
    args: ReadonlyArray<string>,
    { timeoutMs = 10_000, allowNonZeroExit = false } = {},
  ) =>
    process.run({
      operation: "GitLabCredentials.get",
      command: "glab",
      args,
      cwd: workingDirectory,
      env: STORED_ONLY_ENV,
      allowNonZeroExit,
      timeoutMs,
      maxOutputBytes: 64 * 1024,
    });
  // glab exits 0 with no output for an unset key, so any other exit is a failed read, not unset.
  const glab = (args: ReadonlyArray<string>) =>
    run(args).pipe(Effect.map((output) => output.stdout.trim()));

  const storedToken = (host: string) => glab(["config", "get", "token", "--host", host]);

  const lastHostTable = yield* Ref.make<ReadonlyArray<GitLabAuthStatusHost>>([]);
  const authStatus = (args: ReadonlyArray<string>) =>
    // `auth status` exits non-zero when any host fails its check.
    run(args, { timeoutMs: 30_000, allowNonZeroExit: true }).pipe(
      Effect.map((output) => parseGitLabAuthStatusHosts(`${output.stdout}\n${output.stderr}`)),
      Effect.option,
    );
  /**
   * The hosts glab has config for, as candidates only: `auth status` also prints what each host's
   * server answered, which can forge lines. A host missing here spawns nothing and gets no token.
   * One host out of reach (VPN off) times `auth status` out; then this is None and the list stays.
   */
  const readHostTable = Effect.fn("GitLabCredentials.readHostTable")(function* () {
    // glab 1.79+ lists every host only with `--all`; older glab rejects the flag.
    const all = yield* authStatus(["auth", "status", "--all"]);
    if (Option.isSome(all) && all.value.length > 0) return all;
    const current = yield* authStatus(["auth", "status"]);
    if (Option.isSome(all) || Option.isNone(current)) return current;
    // Without `--all`, glab 1.79+ lists only its current host, so that adds to the last list.
    yield* Ref.update(lastHostTable, (last) => [
      ...current.value,
      ...last.filter((known) => !current.value.some((entry) => entry.host === known.host)),
    ]);
    return Option.none();
  });
  const hostTable = yield* Cache.makeWith((_: "hosts") => readHostTable(), {
    capacity: 1,
    // A read without a full answer waits as long as a good one before the next try.
    timeToLive: (exit) =>
      Exit.isSuccess(exit) && Option.isSome(exit.value) && exit.value.value.length === 0
        ? MISSING_TTL
        : TOKEN_TTL,
  });
  const knownHosts = Cache.get(hostTable, "hosts").pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Ref.get(lastHostTable),
        onSome: (hosts) => Ref.set(lastHostTable, hosts).pipe(Effect.as(hosts)),
      }),
    ),
  );

  const login = Effect.fn("GitLabCredentials.login")(function* (host: string) {
    // glab answers a host it has no entry for with a top-level `token`, if one is set.
    const fallback = yield* storedToken(NO_ENTRY_HOST);
    const isStored = (token: string) => token !== "" && token !== fallback;
    if (!isStored(yield* storedToken(host))) return Option.none();
    // An OAuth login expires within hours and glab refreshes it only on an API call.
    if ((yield* glab(["config", "get", "is_oauth2", "--host", host])) === "true") {
      yield* glab(["api", "--hostname", host, "user"]).pipe(Effect.ignore);
    }
    const token = yield* storedToken(host);
    return isStored(token) ? Option.some(Redacted.make(token)) : Option.none();
  });

  /** glab sends a login's token to its `api_host`, else to the host it is stored under. */
  const apiHosts = yield* Cache.makeWith(
    (candidate: string) =>
      glab(["config", "get", "api_host", "--host", candidate]).pipe(
        Effect.map((apiHost) => GitLabCli.hostOf(apiHost) || candidate),
      ),
    {
      capacity: 64,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? TOKEN_TTL : Duration.zero),
    },
  );

  const lookup = Effect.fn("GitLabCredentials.lookup")(function* (host: string) {
    const hosts = yield* knownHosts;
    // The login stored under the host itself, else one stored under an SSH alias whose `api_host`
    // is the host. Forged `auth status` lines can name any number of aliases, so try only 2.
    const aliases = new Set(
      hosts
        .filter((known) => known.apiHost === host && known.host !== host)
        .map((known) => known.host),
    );
    const candidates = [
      ...(hosts.some((known) => known.host === host) ? [host] : []),
      ...[...aliases].slice(0, 2),
    ];
    for (const candidate of candidates) {
      if ((yield* Cache.get(apiHosts, candidate)) !== host) continue;
      const token = yield* login(candidate);
      if (Option.isSome(token)) return token;
    }
    return Option.none();
  });

  // As in GitLabCli, an environment token is the login for glab's default host only. Without a host
  // variable, glab takes that host from its `host` setting.
  const configuredDefaultHost = yield* Cache.makeWith(
    (_: "host") =>
      glab(["config", "get", "host"]).pipe(
        Effect.map((host) => GitLabCli.hostOf(host || "gitlab.com")),
      ),
    { capacity: 1, timeToLive: () => TOKEN_TTL },
  );
  const environmentHost = GitLabCli.environmentHost(environment);
  const defaultHost =
    environmentHost === undefined
      ? Cache.get(configuredDefaultHost, "host").pipe(Effect.option)
      : Effect.succeedSome(GitLabCli.hostOf(environmentHost));

  const cache = yield* Cache.makeWith(
    (host: string) => lookup(host).pipe(Effect.orElseSucceed(() => Option.none())),
    {
      capacity: 32,
      timeToLive: (exit) =>
        Exit.isSuccess(exit) && Option.isSome(exit.value) ? TOKEN_TTL : MISSING_TTL,
    },
  );

  return GitLabCredentials.of({
    get: Effect.fn("GitLabCredentials.get")(function* (host) {
      const normalized = host.trim().toLowerCase();
      if (environmentToken !== undefined && Option.contains(yield* defaultHost, normalized)) {
        return Option.some(Redacted.make(environmentToken));
      }
      return yield* Cache.get(cache, normalized);
    }),
    invalidate: Effect.fn("GitLabCredentials.invalidate")((host) =>
      Cache.invalidate(cache, host.trim().toLowerCase()),
    ),
  });
});

export const layer = Layer.effect(GitLabCredentials, make);
