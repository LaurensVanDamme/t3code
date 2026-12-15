import { ProviderDriverKind, type CodexSettings } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as PlatformError from "effect/PlatformError";

import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";

export interface CodexHomeLayout {
  readonly mode: "direct" | "authOverlay";
  readonly sharedHomePath: string;
  readonly effectiveHomePath: string | undefined;
  readonly continuationKey: string;
}

const KNOWN_SHARED_DIRECTORIES = [
  "sessions",
  "archived_sessions",
  "sqlite",
  "shell_snapshots",
  "worktrees",
  "skills",
  "plugins",
  "cache",
  "logs",
  "mcp-oauth-locks",
  "thread-writer-locks",
] as const;
// Codex writes these through the shadow home's links; a real one holds data setup must not hide.
const KNOWN_SHARED_DIRECTORY_NAMES = new Set<string>(KNOWN_SHARED_DIRECTORIES);

// auth.lock and auth.json.lock guard the shadow home's private auth.json. The cloud caches are
// signed per ChatGPT identity, and Codex replaces them and its global state by rename, which would
// break a link.
const PRIVATE_ENTRY_NAMES = new Set([
  "auth.json",
  "auth.lock",
  "auth.json.lock",
  "models_cache.json",
  "cloud-config-bundle-cache.json",
  "cloud-requirements-cache.json",
  ".codex-global-state.json",
  ".codex-global-state.json.bak",
]);
// Codex writes originator-partitioned catalogs as models_cache.<originator>.json.
const PARTITIONED_MODELS_CACHE_PATTERN = /^models_cache\.[^.]+\.json$/;

function isPrivateEntryName(entryName: string): boolean {
  return PRIVATE_ENTRY_NAMES.has(entryName) || PARTITIONED_MODELS_CACHE_PATTERN.test(entryName);
}

const SHADOW_CONFLICTS_DIRECTORY = ".t3-shadow-conflicts";
// Finder maintains metadata separately for each directory, including shadow homes.
const SHADOW_LOCAL_ENTRY_NAMES = new Set([
  "log",
  "memories",
  "tmp",
  ".DS_Store",
  SHADOW_CONFLICTS_DIRECTORY,
]);
// Shadow homes may create local runtime locks first; replace them with shared links because they guard shared state.
const REPLACEABLE_SHARED_RUNTIME_ENTRIES = new Set([
  "mcp-oauth-locks",
  "thread-writer-locks",
  ".sqlite-maintenance.lock",
]);

function resolveHomePath(path: Path.Path, home: string, value: string | undefined): string {
  const expanded =
    value && value.trim().length > 0 ? expandHomePath(value, home) : path.join(home, ".codex");
  return path.resolve(expanded);
}

export const resolveCodexHomeLayout = Effect.fn("resolveCodexHomeLayout")(function* (
  config: CodexSettings,
): Effect.fn.Return<CodexHomeLayout, never, Path.Path> {
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const sharedHomePath = resolveHomePath(path, home, config.homePath);
  const shadowHomePath = config.shadowHomePath.trim();
  if (shadowHomePath.length === 0) {
    return {
      mode: "direct",
      sharedHomePath,
      effectiveHomePath: config.homePath.trim().length > 0 ? sharedHomePath : undefined,
      continuationKey: `codex:home:${sharedHomePath}`,
    };
  }

  const effectiveHomePath = path.resolve(expandHomePath(shadowHomePath, home));
  return {
    mode: "authOverlay",
    sharedHomePath,
    effectiveHomePath,
    continuationKey: `codex:home:${sharedHomePath}`,
  };
});

// Codex accepts bundled plugins only from this path under CODEX_HOME. The shared
// config names the original home, so shadow homes must override it through their .tmp link.
const BUNDLED_MARKETPLACE = "openai-bundled";

const quoteCliArg = (value: string) => `"${value.replace(/["\\$`]/g, "\\$&")}"`;

export function codexHomeLaunchArgs(path: Path.Path, layout: CodexHomeLayout, launchArgs: string) {
  const homePath = layout.effectiveHomePath;
  if (layout.mode !== "authOverlay" || homePath === undefined) return launchArgs;
  const source = path.join(homePath, ".tmp", "bundled-marketplaces", BUNDLED_MARKETPLACE);
  const setting = `marketplaces.${BUNDLED_MARKETPLACE}.source=${JSON.stringify(source)}`;
  const override = `-c ${quoteCliArg(setting)}`;
  // User launch args come last so an explicit source still wins.
  return launchArgs.length > 0 ? `${override} ${launchArgs}` : override;
}

const CodexShadowHomeContext = {
  sharedHomePath: Schema.String,
  effectiveHomePath: Schema.String,
};

export class CodexShadowHomeFileSystemError extends Schema.TaggedError<CodexShadowHomeFileSystemError>()(
  "CodexShadowHomeFileSystemError",
  {
    ...CodexShadowHomeContext,
    operation: Schema.Literals([
      "readLink",
      "makeDirectory",
      "readDirectory",
      "remove",
      "rename",
      "symlink",
    ]),
    path: Schema.String,
    targetPath: Schema.optional(Schema.String),
    entryName: Schema.optional(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    const target = this.targetPath === undefined ? "" : ` to '${this.targetPath}'`;
    return `Codex shadow home filesystem operation '${this.operation}' failed for '${this.path}'${target}.`;
  }
}

export class CodexShadowHomePathConflictError extends Schema.TaggedError<CodexShadowHomePathConflictError>()(
  "CodexShadowHomePathConflictError",
  CodexShadowHomeContext,
) {
  override get message(): string {
    return `Codex shadow home path '${this.effectiveHomePath}' must be different from the shared home path '${this.sharedHomePath}'.`;
  }
}

export class CodexShadowHomeEntryConflictError extends Schema.TaggedError<CodexShadowHomeEntryConflictError>()(
  "CodexShadowHomeEntryConflictError",
  {
    ...CodexShadowHomeContext,
    entryName: Schema.String,
    linkPath: Schema.String,
    targetPath: Schema.String,
    reason: Schema.Literals([
      "holds-shared-home",
      "sqlite",
      "shared-folder",
      "unmanaged-home",
      "written-during-setup",
    ]),
  },
) {
  override get message(): string {
    const reason =
      this.reason === "holds-shared-home"
        ? `the shared home '${this.sharedHomePath}' is inside it`
        : this.reason === "sqlite"
          ? "it is a SQLite database file, which T3 Code never moves"
          : this.reason === "shared-folder"
            ? "it is a folder T3 Code always links, so it may hold Codex data"
            : this.reason === "unmanaged-home"
              ? "T3 Code has not set up this shadow home before, so it moves nothing in it"
              : "Codex wrote it while setup was running";
    const fix =
      this.reason === "holds-shared-home"
        ? "Use a CODEX_HOME path outside the shadow home to fix this."
        : this.reason === "sqlite"
          ? "Move the database's files (.sqlite, -wal, -shm, -journal) out of the shadow home together to fix this."
          : "Move it out of the shadow home to fix this.";
    return `Cannot link Codex shadow home entry '${this.entryName}' because '${this.linkPath}' already exists and is not a symlink, and ${reason}. ${fix}`;
  }
}

export class CodexShadowHomePrivateEntrySymlinkError extends Schema.TaggedError<CodexShadowHomePrivateEntrySymlinkError>()(
  "CodexShadowHomePrivateEntrySymlinkError",
  {
    ...CodexShadowHomeContext,
    entryName: Schema.String,
    path: Schema.String,
  },
) {
  override get message(): string {
    return `Codex shadow home private entry '${this.entryName}' at '${this.path}' must be a real file, not a symlink.`;
  }
}

export const CodexShadowHomeError = Schema.Union([
  CodexShadowHomeFileSystemError,
  CodexShadowHomePathConflictError,
  CodexShadowHomeEntryConflictError,
  CodexShadowHomePrivateEntrySymlinkError,
]);
export type CodexShadowHomeError = typeof CodexShadowHomeError.Type;

type LinkState =
  | {
      readonly _tag: "Missing";
    }
  | {
      readonly _tag: "NotSymlink";
    }
  | {
      readonly _tag: "Symlink";
      readonly target: string;
    };

function isNotSymlinkError(error: PlatformError.PlatformError): boolean {
  const cause = error.reason.cause;
  return (
    error.reason._tag === "Unknown" &&
    typeof cause === "object" &&
    cause !== null &&
    "code" in cause &&
    cause.code === "EINVAL"
  );
}

const readLinkState = Effect.fn("CodexHomeLayout.readLinkState")(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly sharedHomePath: string;
  readonly effectiveHomePath: string;
  readonly entryName: string;
  readonly linkPath: string;
}): Effect.fn.Return<LinkState, CodexShadowHomeError> {
  return yield* input.fileSystem.readLink(input.linkPath).pipe(
    Effect.map((target): LinkState => ({ _tag: "Symlink", target })),
    Effect.catchTags({
      PlatformError: (cause) => {
        if (cause.reason._tag === "NotFound") {
          return Effect.succeed<LinkState>({ _tag: "Missing" });
        }
        if (isNotSymlinkError(cause)) {
          return Effect.succeed<LinkState>({ _tag: "NotSymlink" });
        }
        return new CodexShadowHomeFileSystemError({
          sharedHomePath: input.sharedHomePath,
          effectiveHomePath: input.effectiveHomePath,
          operation: "readLink",
          path: input.linkPath,
          entryName: input.entryName,
          cause,
        });
      },
    }),
  );
});

const removePrivateSymlink = Effect.fn("CodexHomeLayout.removePrivateSymlink")(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly sharedHomePath: string;
  readonly effectiveHomePath: string;
  readonly entryName: string;
}): Effect.fn.Return<void, CodexShadowHomeError, Path.Path> {
  const path = yield* Path.Path;
  const privatePath = path.join(input.effectiveHomePath, input.entryName);
  const state = yield* readLinkState({
    ...input,
    linkPath: privatePath,
  });
  if (state._tag === "Symlink") {
    yield* input.fileSystem.remove(privatePath).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          new CodexShadowHomeFileSystemError({
            sharedHomePath: input.sharedHomePath,
            effectiveHomePath: input.effectiveHomePath,
            operation: "remove",
            path: privatePath,
            entryName: input.entryName,
            cause,
          }),
      }),
    );
  }
});

// SQLite can name a database's -wal and -shm after the path Codex opened, so moving or linking
// them one at a time can split a database from its journal. They still fail setup.
const SQLITE_ENTRY_NAME = /\.sqlite(?:-(?:wal|shm|journal))?$/i;

const sameFileContents = Effect.fn("CodexHomeLayout.sameFileContents")(
  function* (fileSystem: FileSystem.FileSystem, left: string, right: string) {
    const [leftInfo, rightInfo] = yield* Effect.all([
      fileSystem.stat(left),
      fileSystem.stat(right),
    ]);
    if (leftInfo.type !== "File" || rightInfo.type !== "File" || leftInfo.size !== rightInfo.size) {
      return false;
    }
    const [leftBytes, rightBytes] = yield* Effect.all([
      fileSystem.readFile(left),
      fileSystem.readFile(right),
    ]);
    return Buffer.compare(leftBytes, rightBytes) === 0;
  },
  Effect.orElseSucceed(() => false),
);

// Moves a real shadow entry into this setup's backup folder and links the shared entry instead.
const replaceConflict = Effect.fn("CodexHomeLayout.replaceConflict")(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly sharedHomePath: string;
  readonly effectiveHomePath: string;
  readonly entryName: string;
  readonly backupDirectory: Effect.Effect<string, PlatformError.PlatformError>;
}): Effect.fn.Return<void, CodexShadowHomeError, Path.Path> {
  const path = yield* Path.Path;
  const entryPath = path.join(input.effectiveHomePath, input.entryName);
  let backupPath: string | undefined;
  const replace = Effect.gen(function* () {
    const movedTo = path.join(yield* input.backupDirectory, input.entryName);
    yield* input.fileSystem.rename(entryPath, movedTo);
    backupPath = movedTo;
    const sharedPath = path.join(input.sharedHomePath, input.entryName);
    yield* input.fileSystem.symlink(sharedPath, entryPath);
    // Codex rewrites some shared files by rename; an unchanged copy needs no backup.
    if (yield* sameFileContents(input.fileSystem, movedTo, sharedPath)) {
      return yield* input.fileSystem.remove(movedTo).pipe(Effect.ignore);
    }
    yield* Effect.logWarning(
      `Moved Codex shadow home entry '${input.entryName}' to '${movedTo}' so the shared copy can be linked.`,
      { entryName: input.entryName, path: entryPath, backupPath: movedTo },
    );
  });
  const restore = (movedTo: string) =>
    input.fileSystem.rename(movedTo, entryPath).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          new CodexShadowHomeFileSystemError({
            sharedHomePath: input.sharedHomePath,
            effectiveHomePath: input.effectiveHomePath,
            operation: "rename",
            path: movedTo,
            targetPath: entryPath,
            entryName: input.entryName,
            cause,
          }),
      }),
    );

  // Interrupting between the move and the link would skip the restore.
  return yield* replace.pipe(
    Effect.catch((cause) =>
      Effect.gen(function* () {
        const annotations = { entryName: input.entryName, path: entryPath, cause };
        if (backupPath !== undefined) {
          const movedTo = backupPath;
          // Codex may have written the entry since the move; a rename back would replace its copy.
          const current = yield* readLinkState({ ...input, linkPath: entryPath }).pipe(
            Effect.tapError((readFailure) =>
              Effect.logError(
                `Could not check Codex shadow home entry '${input.entryName}' after a failed replacement; the moved copy stays in '${movedTo}'.`,
                { ...annotations, backupPath: movedTo, readFailure },
              ),
            ),
          );
          if (current._tag !== "Missing") {
            return yield* Effect.logWarning(
              `Codex wrote shadow home entry '${input.entryName}' while setup moved it; the earlier copy stays in '${backupPath}'.`,
              { ...annotations, backupPath },
            );
          }
          const restored = yield* restore(backupPath).pipe(Effect.result);
          // Codex would start without the entry and hide what the backup holds, so stop.
          if (restored._tag === "Failure") {
            yield* Effect.logError(
              `Could not restore Codex shadow home entry '${input.entryName}' after a failed replacement.`,
              { ...annotations, restoreFailure: restored.failure },
            );
            return yield* restored.failure;
          }
        }
        yield* Effect.logWarning(
          `Could not replace Codex shadow home entry '${input.entryName}' with a shared link; it stays local until a later setup.`,
          annotations,
        );
      }),
    ),
    Effect.uninterruptible,
  );
});

const ensureSymlink = Effect.fn("CodexHomeLayout.ensureSymlink")(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly sharedHomePath: string;
  readonly effectiveHomePath: string;
  readonly entryName: string;
  readonly backupDirectory: Effect.Effect<string, PlatformError.PlatformError>;
  /** Conflicts the whole setup checked before moving any of them. */
  readonly movable: ReadonlySet<string>;
}): Effect.fn.Return<void, CodexShadowHomeError, Path.Path> {
  const path = yield* Path.Path;
  const target = path.join(input.sharedHomePath, input.entryName);
  const link = path.join(input.effectiveHomePath, input.entryName);
  const state = yield* readLinkState({
    ...input,
    linkPath: link,
  });

  const createLink = input.fileSystem.symlink(target, link).pipe(
    Effect.catchTags({
      PlatformError: (cause) =>
        new CodexShadowHomeFileSystemError({
          sharedHomePath: input.sharedHomePath,
          effectiveHomePath: input.effectiveHomePath,
          operation: "symlink",
          path: link,
          targetPath: target,
          entryName: input.entryName,
          cause,
        }),
    }),
  );

  if (state._tag === "NotSymlink") {
    if (!REPLACEABLE_SHARED_RUNTIME_ENTRIES.has(input.entryName)) {
      if (input.movable.has(input.entryName)) return yield* replaceConflict(input);
      return yield* new CodexShadowHomeEntryConflictError({
        sharedHomePath: input.sharedHomePath,
        effectiveHomePath: input.effectiveHomePath,
        entryName: input.entryName,
        linkPath: link,
        targetPath: target,
        reason: "written-during-setup",
      });
    }

    if (input.entryName === "thread-writer-locks") {
      const lockNames = yield* input.fileSystem.readDirectory(link).pipe(
        Effect.catchTags({
          PlatformError: (cause) =>
            new CodexShadowHomeFileSystemError({
              sharedHomePath: input.sharedHomePath,
              effectiveHomePath: input.effectiveHomePath,
              operation: "readDirectory",
              path: link,
              entryName: input.entryName,
              cause,
            }),
        }),
      );
      // Codex deletes a thread lock on release, so one that is left may still guard a live
      // writer. Keep the local directory until a later setup finds none.
      if (lockNames.some((name) => name.endsWith(".lock") && name !== ".coordination.lock")) {
        return yield* Effect.logWarning(
          "Codex shadow home still has thread writer locks; it will share them on a later setup.",
          { path: link },
        );
      }
    }

    yield* input.fileSystem.remove(link, { recursive: true }).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          new CodexShadowHomeFileSystemError({
            sharedHomePath: input.sharedHomePath,
            effectiveHomePath: input.effectiveHomePath,
            operation: "remove",
            path: link,
            entryName: input.entryName,
            cause,
          }),
      }),
    );
    return yield* createLink;
  }

  if (state._tag === "Missing") {
    return yield* createLink;
  }

  const resolvedExisting = path.resolve(path.dirname(link), state.target);
  if (resolvedExisting !== target) {
    yield* input.fileSystem.remove(link).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          new CodexShadowHomeFileSystemError({
            sharedHomePath: input.sharedHomePath,
            effectiveHomePath: input.effectiveHomePath,
            operation: "remove",
            path: link,
            entryName: input.entryName,
            cause,
          }),
      }),
    );
    yield* createLink;
  }
});

const ensureShadowAuthIsPrivate = Effect.fn("CodexHomeLayout.ensureShadowAuthIsPrivate")(
  function* (input: {
    readonly fileSystem: FileSystem.FileSystem;
    readonly sharedHomePath: string;
    readonly effectiveHomePath: string;
  }): Effect.fn.Return<void, CodexShadowHomeError, Path.Path> {
    const path = yield* Path.Path;
    const entryName = "auth.json";
    const authPath = path.join(input.effectiveHomePath, entryName);
    const state = yield* readLinkState({
      ...input,
      entryName,
      linkPath: authPath,
    });
    if (state._tag === "Symlink") {
      return yield* new CodexShadowHomePrivateEntrySymlinkError({
        sharedHomePath: input.sharedHomePath,
        effectiveHomePath: input.effectiveHomePath,
        entryName,
        path: authPath,
      });
    }
  },
);

export const materializeCodexShadowHome = Effect.fn("materializeCodexShadowHome")(function* (
  layout: CodexHomeLayout,
) {
  if (layout.mode !== "authOverlay") return;
  const effectiveHomePath = layout.effectiveHomePath;
  if (!effectiveHomePath) return;
  if (layout.sharedHomePath === effectiveHomePath) {
    return yield* new CodexShadowHomePathConflictError({
      sharedHomePath: layout.sharedHomePath,
      effectiveHomePath,
    });
  }

  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const makeDirectory = (directoryPath: string) =>
    fileSystem.makeDirectory(directoryPath, { recursive: true }).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          new CodexShadowHomeFileSystemError({
            sharedHomePath: layout.sharedHomePath,
            effectiveHomePath,
            operation: "makeDirectory",
            path: directoryPath,
            cause,
          }),
      }),
    );

  yield* Effect.all(
    [
      makeDirectory(layout.sharedHomePath),
      makeDirectory(effectiveHomePath),
      ...KNOWN_SHARED_DIRECTORIES.map((directory) =>
        makeDirectory(path.join(layout.sharedHomePath, directory)),
      ),
    ],
    { concurrency: "unbounded" },
  );

  const readDirectoryEntries = (directoryPath: string) =>
    fileSystem.readDirectory(directoryPath).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          new CodexShadowHomeFileSystemError({
            sharedHomePath: layout.sharedHomePath,
            effectiveHomePath,
            operation: "readDirectory",
            path: directoryPath,
            cause,
          }),
      }),
    );

  const [sharedEntryNames, shadowEntryNames] = yield* Effect.all(
    [readDirectoryEntries(layout.sharedHomePath), readDirectoryEntries(effectiveHomePath)],
    { concurrency: "unbounded" },
  );
  // Created only when a conflict needs it; the random suffix keeps runs from colliding.
  const backupRun: { path?: string } = {};
  const backupDirectory = yield* Effect.cached(
    Effect.gen(function* () {
      const conflictsPath = path.join(effectiveHomePath, SHADOW_CONFLICTS_DIRECTORY);
      yield* fileSystem.makeDirectory(conflictsPath, { recursive: true });
      const timestamp = DateTime.formatIso(yield* DateTime.now).replace(/[:.]/g, "-");
      backupRun.path = yield* fileSystem.makeTempDirectory({
        directory: conflictsPath,
        prefix: `${timestamp}-`,
      });
      return backupRun.path;
    }),
  );
  const entries = new Set<string>(KNOWN_SHARED_DIRECTORIES);
  for (const entryName of sharedEntryNames) {
    if (!isPrivateEntryName(entryName) && !SHADOW_LOCAL_ENTRY_NAMES.has(entryName)) {
      entries.add(entryName);
    }
  }

  // T3 links `sessions` on a shadow home's first setup. Without that link the directory may be an
  // old Codex home or another folder, and moving its entries aside would hide the user's data.
  const sessionsLink = yield* readLinkState({
    fileSystem,
    sharedHomePath: layout.sharedHomePath,
    effectiveHomePath,
    entryName: "sessions",
    linkPath: path.join(effectiveHomePath, "sessions"),
  });
  const managed =
    sessionsLink._tag === "Symlink" &&
    path.resolve(effectiveHomePath, sessionsLink.target) ===
      path.join(layout.sharedHomePath, "sessions");
  const sharedRealPath = yield* fileSystem.realPath(layout.sharedHomePath).pipe(Effect.option);
  // An entry that cannot be resolved counts as holding the shared home.
  const holdsSharedHome = (entryPath: string) =>
    Option.isNone(sharedRealPath)
      ? Effect.succeed(true)
      : fileSystem.realPath(entryPath).pipe(
          Effect.map((entryRealPath) => {
            const relative = path.relative(entryRealPath, sharedRealPath.value);
            return (
              relative === "" ||
              (relative !== ".." &&
                !relative.startsWith(`..${path.sep}`) &&
                !path.isAbsolute(relative))
            );
          }),
          Effect.orElseSucceed(() => true),
        );

  // Refuse before moving anything, so a refused setup leaves the shadow home as it was.
  const movable = new Set<string>();
  for (const entryName of entries) {
    if (isPrivateEntryName(entryName) || REPLACEABLE_SHARED_RUNTIME_ENTRIES.has(entryName)) {
      continue;
    }
    const linkPath = path.join(effectiveHomePath, entryName);
    const state = yield* readLinkState({
      fileSystem,
      sharedHomePath: layout.sharedHomePath,
      effectiveHomePath,
      entryName,
      linkPath,
    });
    if (state._tag !== "NotSymlink") continue;
    const refusal = (yield* holdsSharedHome(linkPath))
      ? "holds-shared-home"
      : SQLITE_ENTRY_NAME.test(entryName)
        ? "sqlite"
        : KNOWN_SHARED_DIRECTORY_NAMES.has(entryName)
          ? "shared-folder"
          : !managed
            ? "unmanaged-home"
            : undefined;
    if (refusal !== undefined) {
      return yield* new CodexShadowHomeEntryConflictError({
        sharedHomePath: layout.sharedHomePath,
        effectiveHomePath,
        entryName,
        linkPath,
        targetPath: path.join(layout.sharedHomePath, entryName),
        reason: refusal,
      });
    }
    movable.add(entryName);
  }

  yield* Effect.forEach(
    shadowEntryNames,
    (entryName) =>
      entryName !== "auth.json" && isPrivateEntryName(entryName)
        ? removePrivateSymlink({
            fileSystem,
            sharedHomePath: layout.sharedHomePath,
            effectiveHomePath,
            entryName,
          })
        : Effect.void,
    { discard: true },
  );

  yield* Effect.forEach(
    entries,
    (entryName) => {
      if (isPrivateEntryName(entryName)) {
        return Effect.void;
      }
      return ensureSymlink({
        fileSystem,
        sharedHomePath: layout.sharedHomePath,
        effectiveHomePath,
        entryName,
        backupDirectory,
        movable,
      });
    },
    { discard: true },
  );
  if (backupRun.path !== undefined) {
    const kept = yield* fileSystem.readDirectory(backupRun.path).pipe(Effect.option);
    // Only this setup writes to its run folder, so an empty one can go.
    if (Option.isSome(kept) && kept.value.length === 0) {
      yield* fileSystem.remove(backupRun.path, { recursive: true }).pipe(Effect.ignore);
    }
  }

  yield* ensureShadowAuthIsPrivate({
    fileSystem,
    sharedHomePath: layout.sharedHomePath,
    effectiveHomePath,
  });
});

export function codexContinuationIdentity(layout: CodexHomeLayout) {
  return {
    driverKind: ProviderDriverKind.make("codex"),
    continuationKey: layout.continuationKey,
  };
}
