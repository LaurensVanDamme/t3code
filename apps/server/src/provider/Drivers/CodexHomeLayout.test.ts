import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

import { CodexSettings } from "@t3tools/contracts";
import {
  CodexShadowHomeEntryConflictError,
  CodexShadowHomeFileSystemError,
  CodexShadowHomePathConflictError,
  materializeCodexShadowHome,
  resolveCodexHomeLayout,
} from "./CodexHomeLayout.ts";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
const decodeCodexSettingsValue = Schema.decodeSync(CodexSettings);
const isCodexShadowHomeFileSystemError = Schema.is(CodexShadowHomeFileSystemError);
const CONFLICTS_DIRECTORY = ".t3-shadow-conflicts";

const decodeCodexSettings = (input: {
  readonly enabled?: boolean;
  readonly homePath?: string;
  readonly shadowHomePath?: string;
  readonly customModels?: readonly string[];
  readonly binaryPath?: string;
}): CodexSettings => decodeCodexSettingsValue(input);

const makeTempDir = Effect.fn("CodexHomeLayout.test.makeTempDir")(function* (prefix: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.makeTempDirectoryScoped({ prefix });
});

const writeTextFile = Effect.fn("CodexHomeLayout.test.writeTextFile")(function* (
  filePath: string,
  contents: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fileSystem.makeDirectory(path.dirname(filePath), { recursive: true });
  yield* fileSystem.writeFileString(filePath, contents);
});

const listConflictRuns = Effect.fn("CodexHomeLayout.test.listConflictRuns")(function* (
  shadowHome: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const conflictsPath = path.join(shadowHome, CONFLICTS_DIRECTORY);
  if (!(yield* fileSystem.exists(conflictsPath))) return [];
  return yield* fileSystem.readDirectory(conflictsPath);
});

it.layer(NodeServices.layer)("CodexHomeLayout", (it) => {
  describe("resolveCodexHomeLayout", () => {
    it.effect("uses the shared home for continuation and the shadow home for runtime", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const sharedHome = yield* makeTempDir("t3code-codex-shared-");
        const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
        const shadowHome = path.join(shadowRoot, "shadow");

        const layout = yield* resolveCodexHomeLayout(
          decodeCodexSettings({
            homePath: sharedHome,
            shadowHomePath: shadowHome,
          }),
        );

        expect(layout).toMatchObject({
          mode: "authOverlay",
          sharedHomePath: sharedHome,
          effectiveHomePath: shadowHome,
          continuationKey: `codex:home:${sharedHome}`,
        });
      }),
    );
  });

  describe("materializeCodexShadowHome", () => {
    it.effect.skipIf(!symlinksSupported)(
      "materializes a shadow home with shared state links and private auth",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("t3code-codex-shared-");
          const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
          const shadowHome = path.join(shadowRoot, "shadow");

          yield* fileSystem.makeDirectory(path.join(sharedHome, "sessions"));
          yield* writeTextFile(path.join(sharedHome, "config.toml"), 'model = "gpt-5-codex"\n');
          yield* writeTextFile(
            path.join(sharedHome, "models_cache.json"),
            '{"models":["shared"]}\n',
          );
          yield* writeTextFile(path.join(sharedHome, "auth.json"), '{"shared":true}\n');
          yield* writeTextFile(path.join(sharedHome, "auth.lock"), "");
          yield* fileSystem.makeDirectory(shadowHome, { recursive: true });
          yield* writeTextFile(path.join(shadowHome, "auth.json"), '{"shadow":true}\n');
          yield* writeTextFile(path.join(shadowHome, "auth.lock"), "");
          yield* fileSystem.symlink(
            path.join(sharedHome, "models_cache.json"),
            path.join(shadowHome, "models_cache.json"),
          );

          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({
              homePath: sharedHome,
              shadowHomePath: shadowHome,
            }),
          );

          yield* materializeCodexShadowHome(layout);

          const sessionsTarget = yield* fileSystem.readLink(path.join(shadowHome, "sessions"));
          const configTarget = yield* fileSystem.readLink(path.join(shadowHome, "config.toml"));
          const mcpOauthLocksTarget = yield* fileSystem.readLink(
            path.join(shadowHome, "mcp-oauth-locks"),
          );
          const modelsCacheExists = yield* fileSystem.exists(
            path.join(shadowHome, "models_cache.json"),
          );
          const authLinkResult = yield* fileSystem
            .readLink(path.join(shadowHome, "auth.json"))
            .pipe(Effect.result);
          const authContents = yield* fileSystem.readFileString(path.join(shadowHome, "auth.json"));
          const authLockLinkResult = yield* fileSystem
            .readLink(path.join(shadowHome, "auth.lock"))
            .pipe(Effect.result);

          expect(sessionsTarget).toBe(path.join(sharedHome, "sessions"));
          expect(configTarget).toBe(path.join(sharedHome, "config.toml"));
          expect(mcpOauthLocksTarget).toBe(path.join(sharedHome, "mcp-oauth-locks"));
          expect(modelsCacheExists).toBe(false);
          expect(authLinkResult._tag).toBe("Failure");
          expect(authContents).toContain("shadow");
          expect(authLockLinkResult._tag).toBe("Failure");
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "replaces a Codex-created local sqlite maintenance lock with the shared lock",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("t3code-codex-shared-");
          const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
          const shadowHome = path.join(shadowRoot, "shadow");
          const sharedLock = path.join(sharedHome, ".sqlite-maintenance.lock");
          const shadowLock = path.join(shadowHome, ".sqlite-maintenance.lock");

          yield* writeTextFile(sharedLock, "");
          yield* writeTextFile(shadowLock, "");

          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({
              homePath: sharedHome,
              shadowHomePath: shadowHome,
            }),
          );

          yield* materializeCodexShadowHome(layout);

          expect(yield* fileSystem.readLink(shadowLock)).toBe(sharedLock);
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "replaces Codex-created local MCP OAuth locks with the shared lock directory",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("t3code-codex-shared-");
          const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
          const shadowHome = path.join(shadowRoot, "shadow");
          const sharedLocks = path.join(sharedHome, "mcp-oauth-locks");
          const shadowLocks = path.join(shadowHome, "mcp-oauth-locks");

          yield* writeTextFile(path.join(sharedLocks, "file-store.lock"), "");
          yield* writeTextFile(path.join(shadowLocks, "file-store.lock"), "");

          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({
              homePath: sharedHome,
              shadowHomePath: shadowHome,
            }),
          );

          yield* materializeCodexShadowHome(layout);

          const locksTarget = yield* fileSystem.readLink(shadowLocks);
          const sharedLockExists = yield* fileSystem.exists(
            path.join(sharedLocks, "file-store.lock"),
          );

          expect(locksTarget).toBe(sharedLocks);
          expect(sharedLockExists).toBe(true);
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "shares local thread writer locks once no writer still holds one",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("t3code-codex-shared-");
          const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
          const shadowHome = path.join(shadowRoot, "shadow");
          const shadowLocks = path.join(shadowHome, "thread-writer-locks");
          const threadLock = path.join(shadowLocks, "019a0000-0000-7000-8000-000000000000.lock");

          yield* writeTextFile(path.join(shadowLocks, ".coordination.lock"), "");
          yield* writeTextFile(path.join(shadowLocks, ".DS_Store"), "");
          yield* writeTextFile(threadLock, "");

          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({
              homePath: sharedHome,
              shadowHomePath: shadowHome,
            }),
          );

          yield* materializeCodexShadowHome(layout);
          expect(yield* fileSystem.exists(threadLock)).toBe(true);
          expect(yield* listConflictRuns(shadowHome)).toEqual([]);

          yield* fileSystem.remove(threadLock);
          yield* materializeCodexShadowHome(layout);
          expect(yield* fileSystem.readLink(shadowLocks)).toBe(
            path.join(sharedHome, "thread-writer-locks"),
          );
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "accepts Codex-created shadow-local runtime directories",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("t3code-codex-shared-");
          const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
          const shadowHome = path.join(shadowRoot, "shadow");

          yield* fileSystem.makeDirectory(path.join(sharedHome, "log"));
          yield* fileSystem.makeDirectory(path.join(sharedHome, "memories"));
          yield* fileSystem.makeDirectory(path.join(sharedHome, "tmp"));
          yield* writeTextFile(path.join(sharedHome, "config.toml"), 'model = "gpt-5-codex"\n');
          yield* writeTextFile(path.join(shadowHome, "auth.json"), '{"shadow":true}\n');
          yield* fileSystem.makeDirectory(path.join(shadowHome, "log"), { recursive: true });
          yield* fileSystem.makeDirectory(path.join(shadowHome, "memories"), { recursive: true });
          yield* fileSystem.makeDirectory(path.join(shadowHome, "tmp"), { recursive: true });

          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({
              homePath: sharedHome,
              shadowHomePath: shadowHome,
            }),
          );

          yield* materializeCodexShadowHome(layout);

          const configTarget = yield* fileSystem.readLink(path.join(shadowHome, "config.toml"));
          const logLinkResult = yield* fileSystem
            .readLink(path.join(shadowHome, "log"))
            .pipe(Effect.result);
          const memoriesLinkResult = yield* fileSystem
            .readLink(path.join(shadowHome, "memories"))
            .pipe(Effect.result);
          const tmpLinkResult = yield* fileSystem
            .readLink(path.join(shadowHome, "tmp"))
            .pipe(Effect.result);

          expect(configTarget).toBe(path.join(sharedHome, "config.toml"));
          expect(logLinkResult._tag).toBe("Failure");
          expect(memoriesLinkResult._tag).toBe("Failure");
          expect(tmpLinkResult._tag).toBe("Failure");
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "stops setup when an entry it moved aside cannot be put back",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("t3code-codex-shared-");
          const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
          const shadowHome = path.join(shadowRoot, "shadow");
          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({ homePath: sharedHome, shadowHomePath: shadowHome }),
          );
          yield* materializeCodexShadowHome(layout);
          yield* writeTextFile(path.join(sharedHome, "session_index.jsonl"), "shared");
          yield* writeTextFile(path.join(shadowHome, "session_index.jsonl"), "shadow");
          const failure = (method: string) =>
            PlatformError.systemError({
              _tag: "PermissionDenied",
              module: "FileSystem",
              method,
              description: "Forced failure.",
            });
          // The link fails after the move, and the moved entry cannot come back.
          const failingFileSystem = FileSystem.FileSystem.of({
            ...fileSystem,
            symlink: (target, link) =>
              link === path.join(shadowHome, "session_index.jsonl")
                ? Effect.fail(failure("symlink"))
                : fileSystem.symlink(target, link),
            rename: (fromPath, toPath) =>
              fromPath.includes(CONFLICTS_DIRECTORY)
                ? Effect.fail(failure("rename"))
                : fileSystem.rename(fromPath, toPath),
          });

          const error = yield* materializeCodexShadowHome(layout).pipe(
            Effect.provideService(FileSystem.FileSystem, failingFileSystem),
            Effect.flip,
          );

          expect(error).toBeInstanceOf(CodexShadowHomeFileSystemError);
          expect(error).toMatchObject({
            operation: "rename",
            entryName: "session_index.jsonl",
            targetPath: path.join(shadowHome, "session_index.jsonl"),
          });
          if (!isCodexShadowHomeFileSystemError(error)) return;
          expect(yield* fileSystem.readFileString(error.path)).toBe("shadow");
        }),
    );

    it.effect("rejects shadow homes that point at the shared home", () =>
      Effect.gen(function* () {
        const sharedHome = yield* makeTempDir("t3code-codex-shared-");
        const layout = yield* resolveCodexHomeLayout(
          decodeCodexSettings({
            homePath: sharedHome,
            shadowHomePath: sharedHome,
          }),
        );

        const error = yield* materializeCodexShadowHome(layout).pipe(Effect.flip);

        expect(error).toBeInstanceOf(CodexShadowHomePathConflictError);
        expect(error).toMatchObject({
          sharedHomePath: sharedHome,
          effectiveHomePath: sharedHome,
        });
        expect(error.message).toBe(
          `Codex shadow home path '${sharedHome}' must be different from the shared home path '${sharedHome}'.`,
        );
      }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "moves conflicting shadow files and directories aside, then links the shared entry",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("t3code-codex-shared-");
          const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
          const shadowHome = path.join(shadowRoot, "shadow");
          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({ homePath: sharedHome, shadowHomePath: shadowHome }),
          );
          yield* materializeCodexShadowHome(layout);

          // Codex adds new entries to both homes after the first setup.
          yield* writeTextFile(path.join(sharedHome, "memories_v2.lock"), "shared lock");
          yield* writeTextFile(path.join(shadowHome, "memories_v2.lock"), "shadow lock");
          yield* writeTextFile(path.join(sharedHome, "memories_v2", ".git", "HEAD"), "shared");
          yield* writeTextFile(path.join(shadowHome, "memories_v2", ".git", "HEAD"), "shadow");
          // An unchanged copy, as after Codex rewrites a shared file by rename, needs no backup.
          yield* writeTextFile(path.join(sharedHome, "installation_id"), "same");
          yield* writeTextFile(path.join(shadowHome, "installation_id"), "same");

          yield* materializeCodexShadowHome(layout);
          yield* materializeCodexShadowHome(layout);
          yield* fileSystem.remove(path.join(shadowHome, "installation_id"));
          yield* writeTextFile(path.join(shadowHome, "installation_id"), "same");
          yield* materializeCodexShadowHome(layout);

          const runs = yield* listConflictRuns(shadowHome);
          expect(runs).toHaveLength(1);
          const backup = path.join(shadowHome, CONFLICTS_DIRECTORY, runs[0]!);
          expect((yield* fileSystem.readDirectory(backup)).toSorted()).toEqual([
            "memories_v2",
            "memories_v2.lock",
          ]);
          expect(yield* fileSystem.readFileString(path.join(backup, "memories_v2.lock"))).toBe(
            "shadow lock",
          );
          expect(
            yield* fileSystem.readFileString(path.join(backup, "memories_v2", ".git", "HEAD")),
          ).toBe("shadow");
          for (const entryName of ["memories_v2.lock", "memories_v2", "installation_id"]) {
            expect(yield* fileSystem.readLink(path.join(shadowHome, entryName))).toBe(
              path.join(sharedHome, entryName),
            );
          }
          expect(yield* fileSystem.readFileString(path.join(sharedHome, "memories_v2.lock"))).toBe(
            "shared lock",
          );
          expect(
            yield* fileSystem.readFileString(path.join(sharedHome, "memories_v2", ".git", "HEAD")),
          ).toBe("shared");
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "keeps each account's own cloud caches when Codex rewrites them",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("t3code-codex-shared-");
          const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
          const shadowHome = path.join(shadowRoot, "shadow");
          const privateEntries = ["cloud-config-bundle-cache.json", ".codex-global-state.json"];
          for (const entryName of privateEntries) {
            yield* writeTextFile(path.join(sharedHome, entryName), '{"owner":"shared"}\n');
          }
          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({ homePath: sharedHome, shadowHomePath: shadowHome }),
          );
          yield* materializeCodexShadowHome(layout);

          // Codex saves these with write-temp-then-rename.
          for (const entryName of privateEntries) {
            const temporaryPath = path.join(shadowHome, `.${entryName}.tmp`);
            yield* fileSystem.writeFileString(temporaryPath, '{"owner":"shadow"}\n');
            yield* fileSystem.rename(temporaryPath, path.join(shadowHome, entryName));
          }
          yield* materializeCodexShadowHome(layout);

          for (const entryName of privateEntries) {
            expect(yield* fileSystem.readFileString(path.join(shadowHome, entryName))).toBe(
              '{"owner":"shadow"}\n',
            );
            expect(yield* fileSystem.readFileString(path.join(sharedHome, entryName))).toBe(
              '{"owner":"shared"}\n',
            );
          }
          expect(yield* listConflictRuns(shadowHome)).toEqual([]);
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "leaves a real shadow SQLite database or WAL in place and fails setup",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          for (const entryName of ["queue_1.sqlite", "queue_1.sqlite-wal"]) {
            const sharedHome = yield* makeTempDir("t3code-codex-shared-");
            const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
            const shadowHome = path.join(shadowRoot, "shadow");
            const layout = yield* resolveCodexHomeLayout(
              decodeCodexSettings({ homePath: sharedHome, shadowHomePath: shadowHome }),
            );
            yield* materializeCodexShadowHome(layout);
            // A conflict setup would otherwise move aside stays put when the database refuses.
            yield* writeTextFile(path.join(sharedHome, "history.jsonl"), "shared");
            yield* writeTextFile(path.join(shadowHome, "history.jsonl"), "shadow");
            yield* writeTextFile(path.join(sharedHome, entryName), "shared");
            yield* writeTextFile(path.join(shadowHome, entryName), "shadow");
            if (entryName !== "queue_1.sqlite") {
              // The Windows variant: the database is linked, its WAL is the shadow's own.
              yield* writeTextFile(path.join(sharedHome, "queue_1.sqlite"), "shared db");
              yield* fileSystem.symlink(
                path.join(sharedHome, "queue_1.sqlite"),
                path.join(shadowHome, "queue_1.sqlite"),
              );
            }

            const error = yield* materializeCodexShadowHome(layout).pipe(Effect.flip);

            expect(error).toBeInstanceOf(CodexShadowHomeEntryConflictError);
            expect(error).toMatchObject({ entryName, linkPath: path.join(shadowHome, entryName) });
            for (const name of [entryName, "history.jsonl"]) {
              expect(yield* fileSystem.readFileString(path.join(shadowHome, name))).toBe("shadow");
            }
            expect(yield* listConflictRuns(shadowHome)).toEqual([]);
          }
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "refuses to move aside what setup cannot safely move, and moves nothing",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const setUp = (sharedHome: string, shadowHome: string) =>
            resolveCodexHomeLayout(
              decodeCodexSettings({ homePath: sharedHome, shadowHomePath: shadowHome }),
            ).pipe(Effect.flatMap(materializeCodexShadowHome));
          const cases = [
            {
              // An old standalone Codex home, or another folder setup never linked.
              entryName: "config.toml",
              sharedHome: (root: string) => path.join(root, "shared"),
              prepare: (sharedHome: string, shadowHome: string) =>
                Effect.all([
                  writeTextFile(path.join(sharedHome, "config.toml"), "shared"),
                  writeTextFile(path.join(shadowHome, "config.toml"), "shadow"),
                ]),
            },
            {
              // Codex writes shared folders through their links; a real one holds data.
              entryName: "skills",
              sharedHome: (root: string) => path.join(root, "shared"),
              prepare: (sharedHome: string, shadowHome: string) =>
                Effect.all([
                  setUp(sharedHome, shadowHome),
                  fileSystem.remove(path.join(shadowHome, "skills")),
                  writeTextFile(path.join(shadowHome, "skills", "config.toml"), "shadow"),
                ]),
            },
            {
              // The shared home lives inside the shadow home's copy of a shared entry.
              entryName: "memories_v2",
              sharedHome: (root: string) => path.join(root, "shadow", "memories_v2", "shared"),
              prepare: (sharedHome: string, shadowHome: string) =>
                Effect.all([
                  setUp(sharedHome, shadowHome),
                  writeTextFile(path.join(sharedHome, "memories_v2", "config.toml"), "shared"),
                  writeTextFile(path.join(shadowHome, "memories_v2", "config.toml"), "shadow"),
                ]),
            },
          ];
          for (const { entryName, sharedHome: sharedHomeIn, prepare } of cases) {
            const root = yield* makeTempDir("t3code-codex-root-");
            const sharedHome = sharedHomeIn(root);
            const shadowHome = path.join(root, "shadow");
            yield* writeTextFile(path.join(sharedHome, "auth.json"), "shared auth");
            yield* prepare(sharedHome, shadowHome);

            const error = yield* setUp(sharedHome, shadowHome).pipe(Effect.flip);

            expect(error).toBeInstanceOf(CodexShadowHomeEntryConflictError);
            expect(error).toMatchObject({ entryName });
            const shadowCopy =
              entryName === "config.toml" ? entryName : path.join(entryName, "config.toml");
            expect(yield* fileSystem.readFileString(path.join(shadowHome, shadowCopy))).toBe(
              "shadow",
            );
            expect(yield* fileSystem.readFileString(path.join(sharedHome, "auth.json"))).toBe(
              "shared auth",
            );
            expect(yield* listConflictRuns(shadowHome)).toEqual([]);
          }
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "keeps an entry local and links the rest when moving or linking it fails",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("t3code-codex-shared-");
          const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
          const shadowHome = path.join(shadowRoot, "shadow");
          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({ homePath: sharedHome, shadowHomePath: shadowHome }),
          );
          yield* materializeCodexShadowHome(layout);
          yield* writeTextFile(path.join(sharedHome, "config.toml"), 'model = "gpt-5-codex"\n');
          for (const entryName of ["cache.json", "history.jsonl", "session_index.jsonl"]) {
            yield* writeTextFile(path.join(sharedHome, entryName), "shared");
            yield* writeTextFile(path.join(shadowHome, entryName), "shadow");
          }
          const failure = (method: string) =>
            PlatformError.systemError({
              _tag: "PermissionDenied",
              module: "FileSystem",
              method,
              description: "Forced failure.",
            });
          const failingFileSystem = FileSystem.FileSystem.of({
            ...fileSystem,
            // A file held open on Windows cannot move.
            rename: (fromPath, toPath) =>
              fromPath === path.join(shadowHome, "history.jsonl")
                ? Effect.fail(failure("rename"))
                : fileSystem.rename(fromPath, toPath),
            symlink: (target, link) =>
              link === path.join(shadowHome, "cache.json")
                ? Effect.fail(failure("symlink"))
                : link === path.join(shadowHome, "session_index.jsonl")
                  ? // Codex writes the entry between the move and the link.
                    fileSystem
                      .writeFileString(link, "codex")
                      .pipe(Effect.andThen(Effect.fail(failure("symlink"))))
                  : fileSystem.symlink(target, link),
          });

          yield* materializeCodexShadowHome(layout).pipe(
            Effect.provideService(FileSystem.FileSystem, failingFileSystem),
          );

          for (const entryName of ["cache.json", "history.jsonl"]) {
            expect(yield* fileSystem.readFileString(path.join(shadowHome, entryName))).toBe(
              "shadow",
            );
          }
          expect(
            yield* fileSystem.readFileString(path.join(shadowHome, "session_index.jsonl")),
          ).toBe("codex");
          const [run] = yield* listConflictRuns(shadowHome);
          expect(
            yield* fileSystem.readFileString(
              path.join(shadowHome, CONFLICTS_DIRECTORY, run!, "session_index.jsonl"),
            ),
          ).toBe("shadow");
          expect(yield* fileSystem.readLink(path.join(shadowHome, "config.toml"))).toBe(
            path.join(sharedHome, "config.toml"),
          );
        }),
    );
  });
});
