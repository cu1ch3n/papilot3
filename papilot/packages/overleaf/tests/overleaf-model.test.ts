// @effect-diagnostics nodeBuiltinImport:off -- Deterministic seeded property and loopback model-based tests verifying exclusion, rename, local-output, and restart invariants.
import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as fc from "fast-check";
import { test } from "vite-plus/test";
import { classifyEntity } from "../src/engine.ts";
import { ignored, unsafeName } from "../src/files.ts";
import type { EntitySyncMode, OverleafPersistence } from "../src/types.ts";
import type { FakeOperation } from "./fixtures/overleaf-server.ts";
import { insert, setup, until } from "./fixtures/overleaf-sync-setup.ts";

// Compile-time check: exclusion persistence is required on OverleafPersistence (never optional).
type AssertRequired<T> = undefined extends T ? never : true;
const _excludedRequired: AssertRequired<OverleafPersistence["excluded"]> = true;
const _saveExcludedRequired: AssertRequired<OverleafPersistence["saveExcluded"]> = true;
void _excludedRequired;
void _saveExcludedRequired;

const FIXED_SEEDS = [0x5a17_2026, 0x1357_9bdf, 0x2468_ace0, 0x0bad_c0de] as const;

function configuredExtraSeed(): number | undefined {
  const configured = process.env.OVERLEAF_TEST_SEED;
  if (configured === undefined || configured === "") return undefined;
  if (configured === "random") return NodeCrypto.randomInt(1, 0x7fff_ffff);
  const parsed = Number(configured);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Invalid OVERLEAF_TEST_SEED: ${configured}`);
  }
  return parsed;
}

function mulberry32(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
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
    "main.bbl",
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
          localMatchesRemote,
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
            localMatchesRemote,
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
          if (
            kind !== "folder" &&
            localExists &&
            !hasBase &&
            !hasLinkChoice &&
            !localMatchesRemote
          ) {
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

  for (const seed of FIXED_SEEDS) check(seed);
  const extra = configuredExtraSeed();
  if (extra !== undefined) {
    try {
      check(extra);
    } catch (error) {
      throw new Error(`classifyEntity property failed with seed ${extra}`, { cause: error });
    }
  }
});

interface ModelEntity {
  kind: "doc" | "file";
  path: string;
  content: string;
}

async function runModelSequence(seed: number) {
  const rand = mulberry32(seed);
  const ignoredSet = new Set<string>([
    "ignored-local.tex",
    "maybe-ignored.tex",
    "draft/priv.txt",
    "pub/priv.txt",
    "chap/private.txt",
    "paper.tex",
  ]);
  const t = await setup(
    (server) => {
      server.addDoc("main.tex", "Main initial\n");
      server.addFile("main.pdf", Buffer.from("%PDF-main-remote"));
      server.addDoc("main.bbl", "remote-bbl-v0\n");
      server.addDoc("paper.tex", "Remote ignored TeX source\n");
      server.addFile("paper.pdf", Buffer.from("%PDF-paper-remote"));
      server.addDoc("alpha.tex", "Alpha v0\n");
      server.addDoc("beta.tex", "Beta v0\n");
      server.addDoc("watch-ignore.tex", "Initially synced doc\n");
      server.addDoc("draft/a.tex", "Draft A\n");
      server.addDoc("chap/a.tex", "Chapter A\n");
      server.addDoc("swap-a.tex", "Identical swap text\n");
      server.addDoc("swap-b.tex", "Identical swap text\n");
      server.addFile("draft.bin", Buffer.from("%PDF-draft-bin"));
    },
    { ignored: ignoredSet },
  );

  // Protected local files must never be moved, overwritten, deleted, or uploaded by remote events.
  const protectedLocal = new Map<string, string>([
    ["ignored-local.tex", "PROTECTED IGNORED LOCAL\n"],
    ["draft/priv.txt", "PROTECTED DRAFT IGNORED\n"],
    ["chap/private.txt", "PROTECTED CHAP PRIVATE\n"],
    ["scratch.aux", "PROTECTED BUILD OUTPUT\n"],
  ]);
  for (const [file, content] of protectedLocal) t.write(file, content);

  // Independent model of expected remote entities keyed by entity ID.
  const modelRemote = new Map<string, ModelEntity>();
  for (const file of t.server.paths()) {
    const found = t.server.byPath(file)!;
    if (found.entity.kind === "folder") continue;
    modelRemote.set(found.entity.id, {
      kind: found.entity.kind,
      path: file,
      content: t.server.text(file)!,
    });
  }

  let sync = t.sync().start();
  let opCursor = 0;
  let stepCounter = 0;
  let draftDir: "draft" | "pub" = "draft";
  let chapRenamed = false;
  let watchIgnored = false;
  let offlineSwapDone = false;
  let offlineDraftRenamed = false;

  const outputPaths = new Set(["main.pdf", "paper.pdf", "main.bbl", "scratch.aux", "secret.key"]);

  const assertModelAndOps = (
    label: string,
    allowedOps: {
      uploads?: Set<string>;
      ots?: Set<string>;
      deletes?: Set<string>;
      renames?: Set<string>;
      moves?: Set<string>;
    } = {},
  ) => {
    const newOps: FakeOperation[] = t.server.operations.slice(opCursor);
    opCursor = t.server.operations.length;

    for (const op of newOps) {
      const lowerPath = op.path.toLowerCase();
      NodeAssert.equal(
        outputPaths.has(lowerPath) && (op.op === "upload" || op.op === "ot"),
        false,
        `[seed=${seed} step=${label}] forbidden ${op.op} on local-output ${op.path}`,
      );
      NodeAssert.equal(
        lowerPath.endsWith("private.txt") || lowerPath.endsWith("priv.txt"),
        false,
        `[seed=${seed} step=${label}] forbidden ${op.op} on untracked ignored file ${op.path}`,
      );
      if (op.op === "upload") {
        NodeAssert.ok(
          allowedOps.uploads?.has(op.path),
          `[seed=${seed} step=${label}] unexpected upload for ${op.path} (${op.id})`,
        );
      } else if (op.op === "ot") {
        NodeAssert.ok(
          allowedOps.ots?.has(op.id),
          `[seed=${seed} step=${label}] unexpected OT edit for ${op.path} (${op.id})`,
        );
      } else if (op.op === "delete") {
        NodeAssert.ok(
          allowedOps.deletes?.has(op.id),
          `[seed=${seed} step=${label}] unexpected remote delete for ${op.path} (${op.id})`,
        );
      } else if (op.op === "rename") {
        NodeAssert.ok(
          allowedOps.renames?.has(op.id),
          `[seed=${seed} step=${label}] unexpected remote rename for ${op.path} (${op.id})`,
        );
      } else if (op.op === "move") {
        NodeAssert.ok(
          allowedOps.moves?.has(op.id),
          `[seed=${seed} step=${label}] unexpected remote move for ${op.path} (${op.id})`,
        );
      }
    }

    // Protected local files must remain intact at their exact paths.
    for (const [file, content] of protectedLocal) {
      NodeAssert.equal(
        t.read(file),
        content,
        `[seed=${seed} step=${label}] protected local file ${file} changed`,
      );
    }
    // Untracked ignored child in draft/ must never be copied/moved into pub/.
    NodeAssert.equal(
      t.read("pub/priv.txt"),
      undefined,
      `[seed=${seed} step=${label}] draft/priv.txt leaked into pub/priv.txt`,
    );
    // Root directory holding chap/private.txt must retain lowercase "chap".
    NodeAssert.ok(
      NodeFS.readdirSync(t.root).includes("chap"),
      `[seed=${seed} step=${label}] directory chap holding ignored child was renamed away`,
    );

    // Every remote entity in the model must exist at the exact expected path and content.
    const actualPaths = t.server.paths();
    NodeAssert.equal(
      actualPaths.length,
      modelRemote.size,
      `[seed=${seed} step=${label}] remote entity count diverged (${actualPaths.join(", ")})`,
    );
    for (const [id, expected] of modelRemote) {
      const found = t.server.byId(id);
      NodeAssert.ok(
        found,
        `[seed=${seed} step=${label}] remote ${expected.kind} ${expected.path} (${id}) missing`,
      );
      NodeAssert.equal(
        found.path,
        expected.path,
        `[seed=${seed} step=${label}] remote entity ${id} path diverged`,
      );
      NodeAssert.equal(
        t.server.text(found.path),
        expected.content,
        `[seed=${seed} step=${label}] remote entity ${found.path} (${id}) content diverged`,
      );
    }

    // Every non-skipped synced remote entity without a local-output rebuild matches local content.
    const skipped = new Set(sync.status("paper").skipped);
    for (const expected of modelRemote.values()) {
      if (skipped.has(expected.path)) continue;
      if (outputPaths.has(expected.path.toLowerCase())) continue;
      if (ignoredSet.has(expected.path) || ignored(expected.path)) continue;
      NodeAssert.equal(
        t.read(expected.path),
        expected.content,
        `[seed=${seed} step=${label}] synced local file ${expected.path} diverged from remote`,
      );
    }
  };

  const remoteRename = (from: string, newName: string) => {
    const found = t.server.byPath(from)!;
    t.server.rename(from, newName);
    const updated = t.server.byId(found.entity.id)!;
    const entry = modelRemote.get(found.entity.id);
    if (entry) entry.path = updated.path;
  };

  const remoteMove = (from: string, folder: string) => {
    const found = t.server.byPath(from)!;
    t.server.move(from, folder);
    const updated = t.server.byId(found.entity.id)!;
    const entry = modelRemote.get(found.entity.id);
    if (entry) entry.path = updated.path;
  };

  const remoteRenameFolder = (from: string, toName: string) => {
    t.server.rename(from, toName);
    for (const [id, entry] of modelRemote) {
      const updated = t.server.byId(id);
      if (updated) entry.path = updated.path;
    }
  };

  const verifyColdRestartIdempotence = async (label: string) => {
    await sync.quiesce();
    assertModelAndOps(`${label}-pre-restart`);
    const beforeLocal = readLocalSnapshot(t.root);
    const beforeRemote = Object.fromEntries(
      t.server.paths().map((file) => [file, t.server.text(file)]),
    );
    const beforeSkipped = sync.status("paper").skipped;

    await sync.stop();
    sync = t.sync().start();
    await until(() => sync.state === "synced", `${label} restart`);
    await sync.quiesce();

    NodeAssert.deepEqual(
      readLocalSnapshot(t.root),
      beforeLocal,
      `[seed=${seed} step=${label}] local files differed after restart`,
    );
    NodeAssert.deepEqual(
      Object.fromEntries(t.server.paths().map((file) => [file, t.server.text(file)])),
      beforeRemote,
      `[seed=${seed} step=${label}] remote state differed after restart`,
    );
    NodeAssert.deepEqual(
      sync.status("paper").skipped,
      beforeSkipped,
      `[seed=${seed} step=${label}] skipped set differed after restart`,
    );
    assertModelAndOps(`${label}-post-restart`);
  };

  try {
    await until(() => sync.state === "synced", "initial sync");
    await sync.quiesce();
    assertModelAndOps("init");

    // Structured actions covering every critical invariant class, interleaved in seeded order.
    const scriptedActions = [
      "dir-rename-non-case",
      "dir-rename-case-only",
      "local-output-ignored-source",
      "local-output-text-bbl",
      "ignore-synced-path",
      "offline-identical-swap",
      "offline-localonly-rename",
    ];
    // Fisher-Yates shuffle using the deterministic seed so each seed runs a different ordering.
    for (let i = scriptedActions.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      const tmp = scriptedActions[i]!;
      scriptedActions[i] = scriptedActions[j]!;
      scriptedActions[j] = tmp;
    }

    const allowedNames = ["alpha.tex", "beta.tex", "gamma.tex", "delta.tex"];
    const excludedTargets = ["ignored-local.tex", "maybe-ignored.tex", "secret.key"];

    const runRandomStep = async () => {
      stepCounter++;
      const roll = rand();
      const reserved = new Set([
        "main.tex",
        "main.bbl",
        "paper.tex",
        "watch-ignore.tex",
        "draft/a.tex",
        "pub/a.tex",
        "chap/a.tex",
        "Chap/a.tex",
        "swap-a.tex",
        "swap-b.tex",
      ]);
      const mutableDocs = [...modelRemote.entries()]
        .filter(([, entry]) => entry.kind === "doc" && !reserved.has(entry.path))
        .map(([id, entry]) => ({ id, ...entry }));

      if (roll < 0.25 && mutableDocs.length > 0) {
        const picked = mutableDocs[Math.floor(rand() * mutableDocs.length)]!;
        const modeRoll = rand();
        if (modeRoll < 0.35) {
          const destPath = `.private/${NodePath.posix.basename(picked.path)}`;
          if (!t.server.byPath(destPath)) {
            remoteMove(picked.path, ".private");
          }
        } else if (modeRoll < 0.7) {
          const name = excludedTargets[Math.floor(rand() * excludedTargets.length)]!;
          const dir = NodePath.posix.dirname(picked.path);
          if (dir === "." && !t.server.byPath(name)) {
            remoteRename(picked.path, name);
          }
        } else {
          const name = allowedNames[Math.floor(rand() * allowedNames.length)]!;
          if (!t.server.byPath(name)) {
            if (NodePath.posix.dirname(picked.path) !== ".") {
              remoteMove(picked.path, "");
            }
            const current = modelRemote.get(picked.id)!;
            if (current.path !== name && !t.server.byPath(name)) {
              remoteRename(current.path, name);
            }
          }
        }
        await sync.quiesce();
        assertModelAndOps(`rand-move-${stepCounter}`);
      } else if (roll < 0.45) {
        t.write("main.pdf", Buffer.from(`%PDF-main-rebuilt-${stepCounter}`));
        t.write("scratch.aux", protectedLocal.get("scratch.aux")!);
        await sync.quiesce(2);
        assertModelAndOps(`rand-rebuild-${stepCounter}`);
      } else if (roll < 0.65) {
        const skipped = new Set(sync.status("paper").skipped);
        const syncedDoc = mutableDocs.find(
          (item) => !skipped.has(item.path) && t.read(item.path) !== undefined,
        );
        if (syncedDoc) {
          const nextText = `Edited locally ${stepCounter}\n`;
          t.write(syncedDoc.path, nextText);
          await sync.quiesce();
          modelRemote.get(syncedDoc.id)!.content = nextText;
          assertModelAndOps(`rand-edit-${stepCounter}`, { ots: new Set([syncedDoc.id]) });
        } else {
          const candidate = `fresh-${stepCounter}.tex`;
          if (!t.server.byPath(candidate)) {
            const doc = t.server.addDoc(candidate, `Fresh ${stepCounter}\n`);
            modelRemote.set(doc.id, {
              kind: "doc",
              path: candidate,
              content: `Fresh ${stepCounter}\n`,
            });
          }
          await sync.quiesce();
          assertModelAndOps(`rand-add-${stepCounter}`);
        }
      } else if (roll < 0.85 && mutableDocs.length > 1) {
        const skipped = new Set(sync.status("paper").skipped);
        const syncedDoc = mutableDocs.find(
          (item) => !skipped.has(item.path) && t.read(item.path) !== undefined,
        );
        if (syncedDoc && rand() < 0.5) {
          NodeFS.rmSync(NodePath.join(t.root, syncedDoc.path));
          await sync.quiesce(2);
          modelRemote.delete(syncedDoc.id);
          assertModelAndOps(`rand-local-del-${stepCounter}`, { deletes: new Set([syncedDoc.id]) });
        } else {
          const picked = mutableDocs[Math.floor(rand() * mutableDocs.length)]!;
          t.server.remove(picked.path);
          modelRemote.delete(picked.id);
          await sync.quiesce();
          assertModelAndOps(`rand-remote-del-${stepCounter}`);
        }
      } else {
        await verifyColdRestartIdempotence(`rand-restart-${stepCounter}`);
      }
    };

    for (const action of scriptedActions) {
      stepCounter++;
      if (action === "dir-rename-non-case") {
        const nextDir: "draft" | "pub" = draftDir === "draft" ? "pub" : "draft";
        remoteRenameFolder(draftDir, nextDir);
        draftDir = nextDir;
        await sync.quiesce();
        assertModelAndOps(`dir-rename-${stepCounter}`);
      } else if (action === "dir-rename-case-only" && !chapRenamed) {
        chapRenamed = true;
        remoteRenameFolder("chap", "Chap");
        await sync.quiesce(2);
        assertModelAndOps(`case-dir-rename-${stepCounter}`);
      } else if (action === "local-output-ignored-source") {
        t.write("paper.pdf", Buffer.from(`%PDF-paper-rebuilt-${stepCounter}`));
        await sync.quiesce(2);
        assertModelAndOps(`ignored-source-pdf-${stepCounter}`);
      } else if (action === "local-output-text-bbl") {
        t.write("main.bbl", `LOCAL-BBL-REBUILD-${stepCounter}\n`);
        await sync.quiesce();
        const bblEntry = [...modelRemote.values()].find((entry) => entry.path === "main.bbl")!;
        const suffix = ` +c${stepCounter}`;
        t.server.edit("main.bbl", insert(bblEntry.content.trimEnd(), suffix));
        bblEntry.content = t.server.text("main.bbl")!;
        await sync.quiesce(2);
        assertModelAndOps(`text-bbl-coauthor-${stepCounter}`);
      } else if (action === "ignore-synced-path" && !watchIgnored) {
        watchIgnored = true;
        ignoredSet.add("watch-ignore.tex");
        const localSecret = `SECRET-AFTER-IGNORE-${stepCounter}\n`;
        protectedLocal.set("watch-ignore.tex", localSecret);
        t.write("watch-ignore.tex", localSecret);
        await sync.quiesce(2);
        NodeAssert.ok(
          sync.status("paper").skipped.includes("watch-ignore.tex"),
          `[seed=${seed}] newly ignored watch-ignore.tex must be skipped`,
        );
        assertModelAndOps(`ignore-synced-${stepCounter}`);
      } else if (action === "offline-identical-swap" && !offlineSwapDone) {
        offlineSwapDone = true;
        const idA = t.server.byPath("swap-a.tex")!.entity.id;
        const idB = t.server.byPath("swap-b.tex")!.entity.id;
        await sync.quiesce();
        await sync.stop();
        NodeFS.rmSync(NodePath.join(t.root, "swap-a.tex"));
        t.server.remove("swap-a.tex");
        modelRemote.delete(idA);
        remoteRename("swap-b.tex", "swap-a.tex");
        sync = t.sync().start();
        await until(() => sync.state === "synced", "restart after identical swap");
        await sync.quiesce();
        NodeAssert.equal(
          t.server.byId(idB)?.path,
          "swap-a.tex",
          `[seed=${seed}] swap-b.tex entity (${idB}) must survive offline swap`,
        );
        NodeAssert.equal(
          t.read("swap-a.tex"),
          "Identical swap text\n",
          `[seed=${seed}] swap-a.tex must be restored locally`,
        );
        assertModelAndOps(`offline-swap-${stepCounter}`);
      } else if (action === "offline-localonly-rename" && !offlineDraftRenamed) {
        offlineDraftRenamed = true;
        const draftId = t.server.byPath("draft.bin")!.entity.id;
        // Rename draft.bin -> draft-output.pdf? Use paper2.pdf beside an existing TeX doc:
        // rename draft.bin -> alpha.pdf is not guaranteed, so add a dedicated source doc first.
        const srcDoc = t.server.addDoc("renamed-src.tex", "Renamed source\n");
        modelRemote.set(srcDoc.id, {
          kind: "doc",
          path: "renamed-src.tex",
          content: "Renamed source\n",
        });
        await sync.quiesce();
        await sync.stop();
        remoteRename("draft.bin", "renamed-src.pdf");
        sync = t.sync().start();
        await until(() => sync.state === "synced", "restart after offline local-output rename");
        await sync.quiesce();
        NodeAssert.equal(
          t.read("draft.bin"),
          undefined,
          `[seed=${seed}] old draft.bin must be removed after offline rename to local-output`,
        );
        NodeAssert.equal(
          t.read("renamed-src.pdf"),
          undefined,
          `[seed=${seed}] offline rename to local-output renamed-src.pdf must stay skipped like live rename`,
        );
        NodeAssert.ok(
          sync.status("paper").skipped.includes("renamed-src.pdf"),
          `[seed=${seed}] renamed-src.pdf must be in skipped after offline rename`,
        );
        NodeAssert.equal(t.server.byId(draftId)?.path, "renamed-src.pdf");
        assertModelAndOps(`offline-localonly-rename-${stepCounter}`);
      }

      // Interleave one random mutation after each scripted scenario.
      await runRandomStep();
    }

    await verifyColdRestartIdempotence("final");
  } finally {
    await t.close(sync);
  }
}

test.each(FIXED_SEEDS)(
  "deterministic model-based interleaving preserves invariants (seed %d)",
  async (seed) => {
    await runModelSequence(seed);
  },
);

const extraSeed = configuredExtraSeed();
if (extraSeed !== undefined) {
  test(`env-configured model-based interleaving preserves invariants (seed ${extraSeed})`, async () => {
    try {
      await runModelSequence(extraSeed);
    } catch (error) {
      throw new Error(`Model-based sync test failed with seed ${extraSeed}`, { cause: error });
    }
  });
}
