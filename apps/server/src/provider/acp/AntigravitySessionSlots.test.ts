// oxlint-disable effecttsgo/node-builtin-import -- fixtures replace links by rename and set timestamps.
import * as NodeFSP from "node:fs/promises";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  prepareAntigravityRuntimeSlot,
  releaseAntigravityRuntimeSlot,
  releaseAntigravityRuntimeSlots,
} from "./AntigravitySessionSlots.ts";

const SESSION_ID = "047c62f6-607b-44db-bfbe-f83b67e9e8b1";
const TOKEN = "antigravity-oauth-token-unified";

it.layer(NodeServices.layer)("Antigravity runtime slots", (it) => {
  it.effect.skipIf(!symlinksSupported)(
    "share everything but the summary store, and keep recorded paths and tokens across reuse",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-slot-" });
        const shared = path.join(profile, "antigravity-acp");
        const transcript = path.join("brain", SESSION_ID, "transcript.jsonl");
        yield* fs.makeDirectory(path.join(shared, "brain", SESSION_ID), { recursive: true });
        yield* fs.writeFileString(path.join(shared, transcript), "line\n");
        yield* fs.writeFileString(path.join(shared, TOKEN), "token-v1");
        yield* fs.writeFileString(path.join(shared, "conversation_summaries.db"), "running");
        yield* fs.writeFileString(path.join(shared, "jetbox_summaries_proto.pb"), "running");
        const setTime = (file: string, seconds: number) =>
          Effect.promise(() => NodeFSP.utimes(file, seconds, seconds));
        const refreshToken = (slotDir: string, contents: string, seconds: number) =>
          Effect.promise(async () => {
            const temporary = path.join(slotDir, `.${TOKEN}.tmp`);
            await NodeFSP.writeFile(temporary, contents);
            await NodeFSP.utimes(temporary, seconds, seconds);
            await NodeFSP.rename(temporary, path.join(slotDir, TOKEN));
          });

        // Sign-in and sign-out still run on antigravity-acp/, so its old store must not survive.
        yield* releaseAntigravityRuntimeSlots(profile);
        expect(yield* fs.exists(path.join(shared, "conversation_summaries.db"))).toBe(false);
        expect(yield* fs.exists(path.join(shared, "jetbox_summaries_proto.pb"))).toBe(false);

        const first = yield* prepareAntigravityRuntimeSlot(profile, 0);
        const second = yield* prepareAntigravityRuntimeSlot(profile, 1);
        expect(first).toBe(path.join("runtime-slots", "0"));
        const firstDir = path.join(profile, first);
        const secondDir = path.join(profile, second);

        yield* fs.writeFileString(path.join(firstDir, "conversation_summaries.db"), "private");
        expect(yield* fs.exists(path.join(shared, "conversation_summaries.db"))).toBe(false);
        expect(yield* fs.exists(path.join(secondDir, "conversation_summaries.db"))).toBe(false);
        yield* fs.writeFileString(path.join(secondDir, "conversations", "new.db"), "fresh");
        expect(yield* fs.readFileString(path.join(shared, "conversations", "new.db"))).toBe(
          "fresh",
        );

        // Both processes create a directory antigravity-acp/ does not have yet.
        for (const [slotDir, name] of [
          [firstDir, "a.md"],
          [secondDir, "b.md"],
        ] as const) {
          yield* fs.makeDirectory(path.join(slotDir, "knowledge"));
          yield* fs.writeFileString(path.join(slotDir, "knowledge", name), name);
        }
        yield* setTime(path.join(shared, TOKEN), 1_767_225_600);
        yield* refreshToken(firstDir, "token-v2", 1_767_225_610);

        yield* releaseAntigravityRuntimeSlot(profile, 0);
        yield* releaseAntigravityRuntimeSlot(profile, 1);
        expect(yield* fs.readFileString(path.join(shared, TOKEN))).toBe("token-v2");
        // Paths agy recorded under a finished slot keep resolving.
        expect(yield* fs.readFileString(path.join(firstDir, transcript))).toBe("line\n");
        expect(yield* fs.readFileString(path.join(firstDir, "knowledge", "a.md"))).toBe("a.md");
        expect(yield* fs.readFileString(path.join(secondDir, "knowledge", "b.md"))).toBe("b.md");
        expect(yield* fs.readDirectory(path.join(shared, "knowledge"))).toEqual(
          expect.arrayContaining(["a.md", "b.md"]),
        );

        // A token left in a slot by a crash never undoes a later Change account...
        yield* prepareAntigravityRuntimeSlot(profile, 1);
        yield* refreshToken(secondDir, "account-a", 1_767_225_620);
        yield* fs.writeFileString(path.join(shared, TOKEN), "account-b");
        yield* setTime(path.join(shared, TOKEN), 1_767_225_630);
        yield* releaseAntigravityRuntimeSlots(profile);
        expect(yield* fs.readFileString(path.join(shared, TOKEN))).toBe("account-b");

        // ...or a sign-out.
        yield* prepareAntigravityRuntimeSlot(profile, 1);
        yield* refreshToken(secondDir, "token-v3", 1_767_225_640);
        yield* fs.remove(path.join(shared, TOKEN));
        yield* releaseAntigravityRuntimeSlots(profile);
        expect(yield* fs.exists(path.join(shared, TOKEN))).toBe(false);
        expect(yield* fs.exists(path.join(secondDir, TOKEN))).toBe(false);

        // A reused slot starts with an empty summary store.
        expect(yield* prepareAntigravityRuntimeSlot(profile, 0)).toBe(first);
        expect(yield* fs.exists(path.join(firstDir, "conversation_summaries.db"))).toBe(false);
        expect(yield* fs.readFileString(path.join(firstDir, transcript))).toBe("line\n");

        // A linked runtime-slots is never followed out of the state directory.
        const outside = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-outside-" });
        yield* fs.makeDirectory(path.join(outside, "0", ".git"), { recursive: true });
        yield* fs.writeFileString(path.join(outside, "0", "notes.txt"), "notes");
        yield* fs.remove(path.join(profile, "runtime-slots"), { recursive: true });
        yield* fs.symlink(outside, path.join(profile, "runtime-slots"));
        yield* Effect.ignore(prepareAntigravityRuntimeSlot(profile, 0));
        yield* Effect.ignore(releaseAntigravityRuntimeSlot(profile, 0));
        yield* Effect.ignore(releaseAntigravityRuntimeSlots(profile));
        expect([...(yield* fs.readDirectory(path.join(outside, "0")))].sort()).toEqual([
          ".git",
          "notes.txt",
        ]);
      }),
  );
});
