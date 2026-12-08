// @effect-diagnostics nodeBuiltinImport:off -- Seeded property and loopback model-based tests verifying exclusion, rename, local-output, and restart invariants.
import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as fc from "fast-check";
import { test } from "vite-plus/test";
import { classifyEntity } from "../src/engine.ts";
import { ignored, localOnly, unsafeName } from "../src/files.ts";
import type { EntitySyncMode, OverleafPersistence } from "../src/types.ts";
import { pause, setup, until } from "./fixtures/overleaf-sync-setup.ts";

// Compile-time check: exclusion persistence is required on OverleafPersistence (never optional).
type AssertRequired<T> = undefined extends T ? never : true;
const _excludedRequired: AssertRequired<OverleafPersistence["excluded"]> = true;
const _saveExcludedRequired: AssertRequired<OverleafPersistence["saveExcluded"]> = true;
void _excludedRequired;
void _saveExcludedRequired;

function mulberry32(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function nextVaryingSeed() {
  const configured = process.env.OVERLEAF_TEST_SEED;
  if (configured !== undefined) return Number(configured);
  return NodeCrypto.randomInt(1, 0x7fff_ffff);
}

function readLocalSnapshot(root: string): Record<string, string> {
  const result: Record<string, string> = {};
  const walk = (prefix: string) => {
    const dir = prefix ? NodePath.join(root, prefix) : root;
    for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) walk(rel);
      else if (entry.isFile()) result[rel] = NodeFS.readFileSync(NodePath.join(root, rel), "utf8");
    }
  };
  walk("");
  return Object.fromEntries(Object.entries(result).sort(([a], [b]) => a.localeCompare(b)));
}

test("classifyEntity satisfies pure stateless and restart-idempotence invariants", () => {
  const pathArb = fc.constantFrom(
    "main.tex",
    "main.pdf",
    "draft.tex",
    "private.tex",
    "public.tex",
    "secret.key",
    ".private/draft.tex",
    "../escape.tex",
    "sub/a.tex",
    "sub/build.aux",
  );
  const kindArb = fc.constantFrom<"doc" | "file" | "folder">("doc", "file", "folder");
  const persistedArb = fc.constantFrom<Exclude<EntitySyncMode, "sync"> | undefined>(
    undefined,
    "skip-local-owned",
    "skip-remote-only",
  );

  const check = (seed: number) =>
    fc.assert(
      fc.property(
        pathArb,
        kindArb,
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        persistedArb,
        fc.boolean(),
        (
          filePath,
          kind,
          windows,
          isLinked,
          gitIgnored,
          isLocalOnly,
          localExists,
          hasBase,
          hasLinkChoice,
          isRename,
          persistedMode,
          caseCollision,
        ) => {
          const input = {
            path: filePath,
            kind,
            windows,
            linked: isLinked,
            gitIgnored,
            localOnly: isLocalOnly,
            localExists,
            hasBase,
            hasLinkChoice,
            isRename,
            persistedMode,
            caseCollision,
          };
          const mode = classifyEntity(input);

          if (unsafeName(filePath, windows) || ignored(filePath) || caseCollision || isLinked) {
            NodeAssert.notEqual(mode, "sync");
          }
          if (kind !== "folder" && gitIgnored) {
            NodeAssert.notEqual(mode, "sync");
          }
          if (kind !== "folder" && localExists && !hasBase && !hasLinkChoice) {
            NodeAssert.notEqual(mode, "sync");
          }
          if (kind !== "folder" && isRename && isLocalOnly) {
            NodeAssert.notEqual(mode, "sync");
          }
          if (
            kind === "file" &&
            !unsafeName(filePath, windows) &&
            !ignored(filePath) &&
            !caseCollision &&
            !isLinked &&
            !gitIgnored &&
            !localExists &&
            !persistedMode &&
            !isRename
          ) {
            NodeAssert.equal(mode, "sync");
          }
          const afterRestart = classifyEntity({
            ...input,
            isRename: false,
            persistedMode: mode === "sync" ? undefined : mode,
          });
          NodeAssert.equal(afterRestart === "sync", mode === "sync");
        },
      ),
      { seed, numRuns: 200 },
    );

  check(0x5a17_0001);
  const varyingSeed = nextVaryingSeed();
  try {
    check(varyingSeed);
  } catch (error) {
    throw new Error(`classifyEntity property failed with seed ${varyingSeed}`, { cause: error });
  }
});

async function runModelSequence(seed: number) {
  const rand = mulberry32(seed);
  const ignoredSet = new Set<string>(["ignored-local.tex", "maybe-ignored.tex", "dir/priv.txt"]);
  const t = await setup(
    (server) => {
      server.addDoc("main.tex", "Main initial\n");
      server.addFile("main.pdf", Buffer.from("%PDF-remote"));
      server.addDoc("alpha.tex", "Alpha v0\n");
      server.addDoc("beta.tex", "Beta v0\n");
    },
    { ignored: ignoredSet },
  );

  // Protected local files must never be moved, overwritten, or deleted by remote events.
  const protectedLocal: Record<string, string> = {
    "ignored-local.tex": "PROTECTED IGNORED LOCAL\n",
    "dir/priv.txt": "PROTECTED DIR IGNORED\n",
    "scratch.aux": "PROTECTED BUILD OUTPUT\n",
  };
  for (const [file, content] of Object.entries(protectedLocal)) t.write(file, content);

  const expectedRemoteById = new Map<string, string>();
  for (const file of t.server.paths()) {
    const found = t.server.byPath(file)!;
    if (found.entity.kind === "doc") {
      expectedRemoteById.set(found.entity.id, t.server.text(file)!);
    }
  }

  let sync = t.sync().start();
  let stepCounter = 0;

  const assertInvariants = (label: string) => {
    for (const [file, content] of Object.entries(protectedLocal)) {
      NodeAssert.equal(
        t.read(file),
        content,
        `[seed=${seed} step=${label}] protected local file ${file} changed`,
      );
    }
    NodeAssert.equal(
      t.server.text("main.pdf"),
      "%PDF-remote",
      `[seed=${seed} step=${label}] remote main.pdf was overwritten`,
    );
    NodeAssert.ok(
      !t.server.paths().includes("scratch.aux"),
      `[seed=${seed} step=${label}] scratch.aux was uploaded`,
    );
    for (const remotePath of t.server.paths()) {
      if (remotePath !== "main.pdf") {
        NodeAssert.equal(
          localOnly(remotePath, () => true) &&
            t.server.requests.some((req) => req.includes("/upload") && req.includes(remotePath)),
          false,
          `[seed=${seed} step=${label}] local-output ${remotePath} was uploaded`,
        );
      }
    }
    for (const [id, expectedText] of expectedRemoteById) {
      const found = t.server.byId(id);
      NodeAssert.ok(
        found,
        `[seed=${seed} step=${label}] remote doc ${id} was unexpectedly deleted`,
      );
      NodeAssert.equal(
        t.server.text(found.path),
        expectedText,
        `[seed=${seed} step=${label}] remote doc ${found.path} (${id}) content diverged`,
      );
    }
  };

  const waitSettled = async () => {
    await until(() => sync.state === "synced", "sync settled");
    await pause(1200);
  };

  try {
    await until(() => sync.state === "synced", "initial sync");
    assertInvariants("init");

    const allowedNames = ["alpha.tex", "beta.tex", "gamma.tex", "delta.tex"];
    const excludedTargets = ["ignored-local.tex", "maybe-ignored.tex", "secret.key"];

    for (let step = 0; step < 7; step++) {
      stepCounter++;
      const roll = rand();
      const remoteDocs = t.server
        .paths()
        .map((file) => ({ path: file, found: t.server.byPath(file)! }))
        .filter((item) => item.found.entity.kind === "doc" && item.path !== "main.tex");

      if (roll < 0.25 && remoteDocs.length > 0) {
        const picked = remoteDocs[Math.floor(rand() * remoteDocs.length)]!;
        const modeRoll = rand();
        if (modeRoll < 0.35) {
          const destPath = `.private/${NodePath.posix.basename(picked.path)}`;
          if (!t.server.byPath(destPath)) {
            t.server.move(picked.path, ".private");
          }
        } else if (modeRoll < 0.7) {
          const name = excludedTargets[Math.floor(rand() * excludedTargets.length)]!;
          const dir = NodePath.posix.dirname(picked.path);
          if (dir === "." && !t.server.byPath(name)) {
            t.server.rename(picked.path, name);
          }
        } else {
          const name = allowedNames[Math.floor(rand() * allowedNames.length)]!;
          if (!t.server.byPath(name)) {
            if (NodePath.posix.dirname(picked.path) !== ".") {
              t.server.move(picked.path, "");
            }
            const moved = t.server.byId(picked.found.entity.id)!;
            if (moved.path !== name && !t.server.byPath(name)) {
              t.server.rename(moved.path, name);
            }
          }
        }
        await pause(250);
      } else if (roll < 0.42) {
        t.write("main.pdf", Buffer.from(`%PDF-rebuilt-${stepCounter}`));
        t.write("scratch.aux", protectedLocal["scratch.aux"]!);
        await pause(1200);
      } else if (roll < 0.58) {
        // Toggle ignore rule when maybe-ignored.tex is not currently synced, then add a remote doc.
        if (
          !t.server.byPath("maybe-ignored.tex") ||
          sync.status("paper").skipped.includes("maybe-ignored.tex")
        ) {
          if (ignoredSet.has("maybe-ignored.tex")) ignoredSet.delete("maybe-ignored.tex");
          else ignoredSet.add("maybe-ignored.tex");
        }
        const candidate = `fresh-${stepCounter}.tex`;
        if (!t.server.byPath(candidate)) {
          const doc = t.server.addDoc(candidate, `Fresh ${stepCounter}\n`);
          expectedRemoteById.set(doc.id, `Fresh ${stepCounter}\n`);
        }
        await pause(250);
      } else if (roll < 0.74) {
        const skipped = new Set(sync.status("paper").skipped);
        const syncedDoc = remoteDocs.find(
          (item) => !skipped.has(item.path) && t.read(item.path) !== undefined,
        );
        if (syncedDoc) {
          const nextText = `Edited locally ${stepCounter}\n`;
          t.write(syncedDoc.path, nextText);
          await until(
            () => t.server.text(syncedDoc.path) === nextText,
            "authorized local edit synced",
          );
          expectedRemoteById.set(syncedDoc.found.entity.id, nextText);
        }
      } else if (roll < 0.87 && remoteDocs.length > 1) {
        const skipped = new Set(sync.status("paper").skipped);
        const syncedDoc = remoteDocs.find(
          (item) => !skipped.has(item.path) && t.read(item.path) !== undefined,
        );
        if (syncedDoc && rand() < 0.5) {
          // Authorized local delete of a synced doc.
          NodeFS.rmSync(NodePath.join(t.root, syncedDoc.path));
          await until(() => !t.server.byId(syncedDoc.found.entity.id), "authorized local delete");
          expectedRemoteById.delete(syncedDoc.found.entity.id);
        } else {
          const picked = remoteDocs[Math.floor(rand() * remoteDocs.length)]!;
          t.server.remove(picked.path);
          expectedRemoteById.delete(picked.found.entity.id);
          await pause(250);
        }
      } else {
        await waitSettled();
        assertInvariants(`pre-restart-${stepCounter}`);
        const beforeLocal = readLocalSnapshot(t.root);
        const beforeRemote = Object.fromEntries(
          t.server.paths().map((file) => [file, t.server.text(file)]),
        );
        const beforeSkipped = sync.status("paper").skipped;

        await sync.stop();
        sync = t.sync().start();
        await waitSettled();

        NodeAssert.deepEqual(
          readLocalSnapshot(t.root),
          beforeLocal,
          `[seed=${seed} step=${stepCounter}] local files differed after restart`,
        );
        NodeAssert.deepEqual(
          Object.fromEntries(t.server.paths().map((file) => [file, t.server.text(file)])),
          beforeRemote,
          `[seed=${seed} step=${stepCounter}] remote state differed after restart`,
        );
        NodeAssert.deepEqual(
          sync.status("paper").skipped,
          beforeSkipped,
          `[seed=${seed} step=${stepCounter}] skipped set differed after restart`,
        );
      }
      assertInvariants(`step-${stepCounter}`);
    }

    await waitSettled();
    assertInvariants("final-pre-restart");
    const beforeLocal = readLocalSnapshot(t.root);
    const beforeRemote = Object.fromEntries(
      t.server.paths().map((file) => [file, t.server.text(file)]),
    );
    const beforeSkipped = sync.status("paper").skipped;
    await sync.stop();
    sync = t.sync().start();
    await waitSettled();
    NodeAssert.deepEqual(readLocalSnapshot(t.root), beforeLocal);
    NodeAssert.deepEqual(
      Object.fromEntries(t.server.paths().map((file) => [file, t.server.text(file)])),
      beforeRemote,
    );
    NodeAssert.deepEqual(sync.status("paper").skipped, beforeSkipped);
    assertInvariants("final-post-restart");
  } finally {
    await t.close(sync);
  }
}

test("seeded model-based interleaving preserves invariants (fixed regression seed)", async () => {
  await runModelSequence(0x5a17_2026);
});

test("seeded model-based interleaving preserves invariants (varying replayable seed)", async () => {
  const seed = nextVaryingSeed();
  try {
    await runModelSequence(seed);
  } catch (error) {
    throw new Error(`Model-based sync test failed with seed ${seed}`, { cause: error });
  }
});
