// oxlint-disable effecttsgo/node-builtin-import -- slots need links, lstat, and inode checks that Effect's FileSystem does not expose.
import * as NodeFSP from "node:fs/promises";

import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as HostProcess from "@t3tools/shared/HostProcess";

class AntigravityRuntimeSlotError extends Schema.TaggedError<AntigravityRuntimeSlotError>()(
  "AntigravityRuntimeSlotError",
  { directory: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not prepare or clean up Antigravity runtime slots in ${this.directory}.`;
  }
}

const tryInDirectory = (directory: string, task: () => Promise<unknown>) =>
  Effect.tryPromise({
    try: task,
    catch: (cause) => new AntigravityRuntimeSlotError({ directory, cause }),
  }).pipe(Effect.asVoid);

const ANTIGRAVITY_RUNTIME_SLOTS_DIR = "runtime-slots";
const SHARED_DIR = "antigravity-acp";
/** A slot that can't be prepared stays held while the next number is tried. */
const SLOT_ATTEMPTS = 3;

/**
 * Slot numbers held by a live process or a release still running, per profile directory. Kept
 * outside driver instances: a settings save builds a new instance while the old one's processes
 * may still be exiting, and their slots must not be handed out or swept meanwhile.
 */
const heldSlotsByProfile = new Map<string, Set<number>>();

/** Created in `antigravity-acp/` before a slot links to it, so no process makes its own copy. */
const SHARED_DIRECTORIES = [
  "annotations",
  "brain",
  "cache",
  "conversations",
  "crashes",
  "implicit",
  "log",
  "mcp",
  "plugin_data",
  "tmp",
];

/**
 * agy resumes at startup every conversation this store lists as running, including ones a sibling
 * process still runs. Each process gets its own store; everything else is shared.
 */
const isSummaryStoreEntry = (name: string) => {
  const lower = name.toLowerCase();
  return lower.startsWith("conversation_summaries.db") || lower.startsWith("jetbox_summaries");
};

// agy refreshes these by rename, which replaces the slot's link with a file of its own.
const isAuthTokenFile = (name: string) =>
  name.startsWith("antigravity-oauth-token") || name === "acp_token.json";

const hasCode = (error: unknown, ...codes: ReadonlyArray<string>) =>
  typeof error === "object" &&
  error !== null &&
  "code" in error &&
  typeof error.code === "string" &&
  codes.includes(error.code);

const orMissing = <A>(promise: Promise<A>) =>
  promise.catch((error) => {
    if (hasCode(error, "ENOENT", "ENOTDIR")) return undefined;
    throw error;
  });

const lstat = (target: string) => orMissing(NodeFSP.lstat(target, { bigint: true }));
const stat = (target: string) => NodeFSP.stat(target, { bigint: true }).catch(() => undefined);
const readdir = async (directory: string) => (await orMissing(NodeFSP.readdir(directory))) ?? [];
// Windows can hold a just-exited agy's files for a moment.
const remove = (target: string) =>
  NodeFSP.rm(target, { recursive: true, force: true, maxRetries: 3 });

/**
 * False when `directory` is missing. lstat reports a symlink or junction as not a directory, so
 * cleanup never follows a link out of the state directory.
 */
async function isRealDirectory(directory: string) {
  const info = await lstat(directory);
  if (info !== undefined && !info.isDirectory()) {
    throw new Error(`Expected a directory, not a link or file, at ${directory}`);
  }
  return info !== undefined;
}

const detachLink = (target: string) =>
  orMissing(NodeFSP.unlink(target)).catch((error) => {
    // Windows removes a directory junction with rmdir, which never touches its target.
    if (hasCode(error, "EPERM", "EISDIR")) return orMissing(NodeFSP.rmdir(target));
    throw error;
  });

async function linkSharedEntry(
  target: string,
  linkPath: string,
  platform: NodeJS.Platform,
  path: Path.Path,
) {
  if (platform !== "win32") {
    // Relative, so the links survive moving the state directory.
    await NodeFSP.symlink(path.relative(path.dirname(linkPath), target), linkPath);
    return;
  }
  const info = await stat(target);
  if (info?.isDirectory()) {
    await NodeFSP.symlink(target, linkPath, "junction");
  } else if (info?.isFile()) {
    // File symlinks need Developer Mode on Windows.
    await NodeFSP.link(target, linkPath).catch(() => NodeFSP.symlink(target, linkPath, "file"));
  }
}

/** Runs every task, so one entry that cannot be cleaned up does not keep the rest. */
async function runAll(tasks: ReadonlyArray<() => Promise<unknown>>) {
  const errors: Array<unknown> = [];
  for (const task of tasks) await task().catch((error: unknown) => errors.push(error));
  if (errors.length > 0) throw errors[0];
}

/** Moves what `source` has and `target` lacks into `target`, merging directories. */
async function moveMissing(source: string, target: string, path: Path.Path): Promise<void> {
  if ((await lstat(target)) === undefined) {
    const moved = await NodeFSP.rename(source, target).then(
      () => true,
      async (error: unknown) => {
        // Another release moved the same name first: merge below. Otherwise keep the entry.
        if ((await lstat(target)) === undefined) throw error;
        return false;
      },
    );
    if (moved) return;
  }
  const [sourceInfo, targetInfo] = await Promise.all([lstat(source), lstat(target)]);
  if (!sourceInfo?.isDirectory() || !targetInfo?.isDirectory()) return;
  for (const name of await readdir(source)) {
    await moveMissing(path.join(source, name), path.join(target, name), path);
  }
}

async function releaseEntry(
  name: string,
  slotDir: string,
  sharedDir: string,
  platform: NodeJS.Platform,
  path: Path.Path,
) {
  const entry = path.join(slotDir, name);
  const shared = path.join(sharedDir, name);
  const info = await lstat(entry);
  if (info === undefined) return;
  if (info.isSymbolicLink()) {
    const [linked, sharedInfo] = await Promise.all([stat(entry), stat(shared)]);
    const sharedDirectoryLink =
      linked?.isDirectory() === true &&
      sharedInfo !== undefined &&
      linked.dev === sharedInfo.dev &&
      linked.ino === sharedInfo.ino;
    if (!sharedDirectoryLink) await detachLink(entry);
    return;
  }
  if (isAuthTokenFile(name)) {
    const sharedInfo = await lstat(shared);
    if (
      info.isFile() &&
      sharedInfo?.isFile() === true &&
      (info.dev !== sharedInfo.dev || info.ino !== sharedInfo.ino) &&
      info.mtimeNs > sharedInfo.mtimeNs
    ) {
      await NodeFSP.rename(entry, shared);
    }
  } else if (!isSummaryStoreEntry(name)) {
    await moveMissing(entry, shared, path);
  }
  await remove(entry);
  if (info.isDirectory() && (await stat(shared))?.isDirectory()) {
    await linkSharedEntry(shared, entry, platform, path);
  }
}

/**
 * Leaves only links to shared directories, so paths agy recorded under the slot keep resolving.
 * Moves what agy created here to `antigravity-acp/`, and a refreshed token over an older shared
 * one, but never one that sign-out deleted there.
 */
async function releaseSlot(
  slotDir: string,
  sharedDir: string,
  platform: NodeJS.Platform,
  path: Path.Path,
) {
  for (const directory of [sharedDir, path.dirname(slotDir)]) await isRealDirectory(directory);
  if (!(await isRealDirectory(slotDir))) return;
  await runAll(
    (await readdir(slotDir)).map(
      (name) => () => releaseEntry(name, slotDir, sharedDir, platform, path),
    ),
  );
}

const slotPaths = (path: Path.Path, profileDirectory: string, index: number) => ({
  appDataDir: path.join(ANTIGRAVITY_RUNTIME_SLOTS_DIR, String(index)),
  slotDir: path.join(profileDirectory, ANTIGRAVITY_RUNTIME_SLOTS_DIR, String(index)),
  sharedDir: path.join(profileDirectory, SHARED_DIR),
});

/**
 * Gives one `agy acp` process its own `--app-data-dir`, linked to everything in `antigravity-acp/`
 * except the summary store. The caller keeps `index` unused by any other live process.
 */
export const prepareAntigravityRuntimeSlot = Effect.fn("prepareAntigravityRuntimeSlot")(function* (
  profileDirectory: string,
  index: number,
) {
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const { appDataDir, slotDir, sharedDir } = slotPaths(path, profileDirectory, index);
  yield* tryInDirectory(slotDir, async () => {
    for (const directory of [sharedDir, path.dirname(slotDir)]) {
      await NodeFSP.mkdir(directory, { recursive: true, mode: 0o700 });
      await isRealDirectory(directory);
    }
    for (const name of SHARED_DIRECTORIES) {
      await NodeFSP.mkdir(path.join(sharedDir, name), { recursive: true });
    }
    await NodeFSP.mkdir(slotDir, { mode: 0o700 }).catch((error: unknown) => {
      if (!hasCode(error, "EEXIST")) throw error;
    });
    await releaseSlot(slotDir, sharedDir, platform, path);
    for (const name of await readdir(sharedDir)) {
      const entry = path.join(slotDir, name);
      if (isSummaryStoreEntry(name) || (await lstat(entry)) !== undefined) continue;
      await linkSharedEntry(path.join(sharedDir, name), entry, platform, path);
    }
  });
  return appDataDir;
});

export const releaseAntigravityRuntimeSlot = Effect.fn("releaseAntigravityRuntimeSlot")(function* (
  profileDirectory: string,
  index: number,
) {
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const { slotDir, sharedDir } = slotPaths(path, profileDirectory, index);
  yield* tryInDirectory(slotDir, () => releaseSlot(slotDir, sharedDir, platform, path));
});

/**
 * Gives one `agy acp` process a slot for the life of the current scope: the lowest number no live
 * process of this profile holds. Returns undefined when no slot can be prepared; the process then
 * runs in `antigravity-acp/` without isolation.
 */
export const acquireAntigravityRuntimeSlot = Effect.fn("acquireAntigravityRuntimeSlot")(function* (
  profileDirectory: string,
) {
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const held = heldSlotsByProfile.get(profileDirectory) ?? new Set<number>();
  heldSlotsByProfile.set(profileDirectory, held);
  for (let attempt = 1; ; attempt += 1) {
    const index = yield* Effect.acquireRelease(
      Effect.sync(() => {
        let index = 0;
        while (held.has(index)) index += 1;
        held.add(index);
        return index;
      }),
      (index) =>
        releaseAntigravityRuntimeSlot(profileDirectory, index).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Could not clean up an Antigravity runtime slot.", { error }),
          ),
          Effect.ensuring(Effect.sync(() => held.delete(index))),
          Effect.provideService(HostProcess.Platform, platform),
          Effect.provideService(Path.Path, path),
        ),
    );
    const prepared = yield* prepareAntigravityRuntimeSlot(profileDirectory, index).pipe(
      Effect.result,
    );
    if (Result.isSuccess(prepared)) return prepared.success;
    if (attempt === SLOT_ATTEMPTS) {
      yield* Effect.logWarning(
        "No Antigravity runtime slot; this agy process runs in antigravity-acp without isolation.",
        { error: prepared.failure },
      );
      return undefined;
    }
  }
});

/**
 * Run before the instance starts any process. Releases slots an earlier run left behind, and
 * deletes the shared summary store, which predates slots or comes from sign-in and sign-out
 * processes. Sign-in and sign-out still run on `antigravity-acp/` and would resume what it lists.
 */
export const releaseAntigravityRuntimeSlots = Effect.fn("releaseAntigravityRuntimeSlots")(
  function* (profileDirectory: string) {
    const path = yield* Path.Path;
    const platform = yield* HostProcess.Platform;
    const sharedDir = path.join(profileDirectory, SHARED_DIR);
    const slotsDir = path.join(profileDirectory, ANTIGRAVITY_RUNTIME_SLOTS_DIR);
    yield* tryInDirectory(slotsDir, async () => {
      for (const directory of [sharedDir, slotsDir]) await isRealDirectory(directory);
      // A slot whose release is still running belongs to a process the old instance is stopping.
      const held = heldSlotsByProfile.get(profileDirectory);
      await runAll([
        ...(await readdir(sharedDir))
          .filter(isSummaryStoreEntry)
          .map((name) => () => remove(path.join(sharedDir, name))),
        ...(await readdir(slotsDir))
          .filter((name) => /^\d+$/.test(name) && held?.has(Number(name)) !== true)
          .map((name) => () => releaseSlot(path.join(slotsDir, name), sharedDir, platform, path)),
      ]);
    });
  },
);
