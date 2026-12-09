// @effect-diagnostics nodeBuiltinImport:off -- Deterministic seeded property and loopback model-based tests verifying remote-mutation gates, exclusion, rename, local-output, legacy, case-insensitive, and restart invariants.
import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as fc from "fast-check";
import { test } from "vite-plus/test";
import { canMutateRemote, plan } from "../src/engine.ts";
import { ignored, isCaseInsensitive, moveNoClobber, unsafeName } from "../src/files.ts";
import { MutationAbortedError, OverleafHttp } from "../src/http.ts";
import { isLocalOutputPath } from "../src/planner.ts";
import { OverleafStore } from "../src/store.ts";
import {
  JournalError,
  nodeFileSystem,
  type EntitySyncMode,
  type OverleafFileSystem,
  type OverleafPersistence,
  type SkipReason,
} from "../src/types.ts";
import type { FakeOperation } from "./fixtures/overleaf-server.ts";
import { insert, setup, until } from "./fixtures/overleaf-sync-setup.ts";

// Compile-time check: atomic sync-state persistence is required on OverleafPersistence (never optional).
type AssertRequired<T> = undefined extends T ? never : true;
const _excludedRequired: AssertRequired<OverleafPersistence["excluded"]> = true;
const _saveExcludedRequired: AssertRequired<OverleafPersistence["saveExcluded"]> = true;
const _syncStateRequired: AssertRequired<OverleafPersistence["syncState"]> = true;
const _saveSyncStateRequired: AssertRequired<OverleafPersistence["saveSyncState"]> = true;
void _excludedRequired;
void _saveExcludedRequired;
void _syncStateRequired;
void _saveSyncStateRequired;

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

function readLocalBytesSnapshot(root: string): Record<string, string> {
  const result: Record<string, string> = {};
  const walk = (prefix: string) => {
    const dir = prefix ? NodePath.join(root, prefix) : root;
    for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) walk(rel);
      else if (entry.isFile()) {
        result[rel] = NodeFS.readFileSync(NodePath.join(root, rel)).toString("base64");
      }
    }
  };
  walk("");
  return Object.fromEntries(Object.entries(result).sort(([a], [b]) => a.localeCompare(b)));
}

/** Wraps nodeFileSystem to resolve paths case-insensitively inside `root` even on case-sensitive Linux. */
function createCaseInsensitiveFs(root: string): OverleafFileSystem {
  const resolvedRoot = NodePath.resolve(root);
  const resolveCi = (filePath: string): string => {
    const abs = NodePath.resolve(filePath);
    if (abs !== resolvedRoot && !abs.startsWith(resolvedRoot + NodePath.sep)) return filePath;
    if (NodeFS.existsSync(abs)) return abs;
    const rel = NodePath.relative(resolvedRoot, abs);
    if (!rel) return resolvedRoot;
    let cur = resolvedRoot;
    const parts = rel.split(NodePath.sep);
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!;
      const direct = NodePath.join(cur, part);
      if (NodeFS.existsSync(direct)) {
        cur = direct;
        continue;
      }
      try {
        const match = NodeFS.readdirSync(cur).find(
          (name) => name.toLowerCase() === part.toLowerCase(),
        );
        if (match) {
          cur = NodePath.join(cur, match);
          continue;
        }
      } catch {
        // Parent does not exist yet.
      }
      return NodePath.join(cur, ...parts.slice(i));
    }
    return cur;
  };
  return {
    ...nodeFileSystem,
    caseInsensitive: true,
    lstatSync: (p) => nodeFileSystem.lstatSync(resolveCi(p)),
    statSync: (p) => nodeFileSystem.statSync(resolveCi(p)),
    realpathSync: (p) => nodeFileSystem.realpathSync(resolveCi(p)),
    existsSync: (p) => nodeFileSystem.existsSync(resolveCi(p)),
    readdirSync: (p) => nodeFileSystem.readdirSync(resolveCi(p)),
    readdirWithFileTypesSync: (p) => nodeFileSystem.readdirWithFileTypesSync(resolveCi(p)),
    readFileSync: (p) => nodeFileSystem.readFileSync(resolveCi(p)),
    readTextFileSync: (p) => nodeFileSystem.readTextFileSync(resolveCi(p)),
    writeFileSync: (p, data, options) => nodeFileSystem.writeFileSync(resolveCi(p), data, options),
    mkdirSync: (p, options) => nodeFileSystem.mkdirSync(resolveCi(p), options),
    renameSync: (from, to) => nodeFileSystem.renameSync(resolveCi(from), to),
    rmSync: (p, options) => nodeFileSystem.rmSync(resolveCi(p), options),
    rmdirSync: (p) => nodeFileSystem.rmdirSync(resolveCi(p)),
  };
}

test("plan() and canMutateRemote satisfy pure live/cold parity, local-output, remote-delete, and safety-gate invariants", () => {
  const pathArb = fc.constantFrom(
    "main.tex",
    "main.pdf",
    "main.bbl",
    "FIG.PDF",
    "figures/diagram.pdf",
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
  const persistedArb = fc.constantFrom<
    { mode: Exclude<EntitySyncMode, "sync">; reason?: SkipReason; sticky?: boolean } | undefined
  >(
    undefined,
    { mode: "skip-local-owned", reason: "git-ignored" },
    { mode: "skip-remote-only", reason: "git-ignored", sticky: true },
    { mode: "skip-local-owned", reason: "remote-deleted", sticky: true },
    { mode: "skip-local-owned", reason: "local-collision" },
  );
  const stemsArb = fc.constantFrom(new Set(["main"]), new Set(["main", "fig"]), new Set(["other"]));

  const check = (seed: number) => {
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
        fc.boolean(),
        fc.boolean(),
        persistedArb,
        stemsArb,
        (
          filePath,
          kind,
          windows,
          isLinked,
          gitIgnored,
          localExists,
          hasBaseAtPath,
          hasLinkChoice,
          remotePresent,
          localMatchesRemote,
          hardlinkDuplicate,
          uploadBbl,
          caseCollision,
          persisted,
          texStemsLower,
        ) => {
          const entity = { id: "ent-1", kind, path: filePath };
          const local = {
            exists: localExists,
            linked: isLinked,
            matchesRemote: localMatchesRemote,
            hardlinkDuplicate,
          };
          const remote = { present: remotePresent, caseCollision };
          const journal = {
            hasBaseAtPath,
            excluded: persisted ? { path: filePath, ...persisted } : undefined,
            excludedSamePath: Boolean(persisted),
            remoteDeleted: persisted?.reason === "remote-deleted",
          };
          const rules = { windows, gitIgnored, texStemsLower, uploadBbl, hasLinkChoice };

          // Pure determinism & live/cold parity: identical state produces identical action.
          const liveAction = plan(entity, local, remote, journal, rules);
          const coldAction = plan(
            { ...entity },
            { ...local },
            { ...remote },
            { ...journal },
            { ...rules },
          );
          NodeAssert.deepEqual(liveAction, coldAction);

          if (
            !remotePresent &&
            !unsafeName(filePath, windows) &&
            !ignored(filePath) &&
            !caseCollision
          ) {
            NodeAssert.equal(liveAction.kind, "remote-deleted");
          }
          if (unsafeName(filePath, windows) || ignored(filePath) || caseCollision || isLinked) {
            NodeAssert.notEqual(liveAction.kind, "sync");
          }
          if (kind !== "folder" && isLocalOutputPath(filePath, { texStemsLower, uploadBbl })) {
            NodeAssert.notEqual(liveAction.kind, "sync");
          }
          if (kind !== "folder" && gitIgnored) {
            NodeAssert.notEqual(liveAction.kind, "sync");
          }
          if (kind !== "folder" && remotePresent && persisted?.reason === "remote-deleted") {
            NodeAssert.notEqual(liveAction.kind, "sync");
          }
          if (
            kind !== "folder" &&
            remotePresent &&
            hardlinkDuplicate &&
            liveAction.kind === "sync"
          ) {
            NodeAssert.fail("hardlink duplicate without journal intent must never sync");
          }
          if (
            kind !== "folder" &&
            remotePresent &&
            localExists &&
            !hasBaseAtPath &&
            !hasLinkChoice &&
            !localMatchesRemote &&
            liveAction.kind === "sync" &&
            !liveAction.rebinding
          ) {
            NodeAssert.fail("local collision without base/choice/rebinding must never sync");
          }
        },
      ),
      { seed, numRuns: 300 },
    );

    // Pure safety-gate checks: remote deletes and overwrites require positive evidence.
    fc.assert(
      fc.property(
        kindArb,
        fc.constantFrom<EntitySyncMode>("sync", "skip-local-owned", "skip-remote-only"),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.integer({ min: 0, max: 3 }),
        (
          entityKind,
          classifiedMode,
          readOnly,
          entityBound,
          operationalSkipped,
          localOutput,
          legacyMigration,
          idBaseAtSamePath,
          remoteMatchesBase,
          observedMissingCount,
        ) => {
          const coldDelete = canMutateRemote({
            action: "delete",
            source: "cold",
            readOnly,
            entityBound,
            entityKind,
            classifiedMode,
            operationalSkipped,
            localOutput,
            legacyMigration,
            idBaseAtSamePath,
            remoteMatchesBase,
          });
          if (
            readOnly ||
            !entityBound ||
            entityKind === "folder" ||
            classifiedMode !== "sync" ||
            operationalSkipped ||
            localOutput ||
            legacyMigration ||
            !idBaseAtSamePath ||
            !remoteMatchesBase
          ) {
            NodeAssert.equal(coldDelete, false);
          }

          const liveDelete = canMutateRemote({
            action: "delete",
            source: "live",
            readOnly,
            entityBound,
            entityKind,
            classifiedMode,
            operationalSkipped,
            localOutput,
            observedMissingCount,
          });
          if (observedMissingCount < 2 || classifiedMode !== "sync" || localOutput || readOnly) {
            NodeAssert.equal(liveDelete, false);
          }

          const flushAllowed = canMutateRemote({
            action: "flush",
            readOnly,
            entityBound,
            entityKind,
            classifiedMode,
            operationalSkipped,
            localOutput,
          });
          if (classifiedMode !== "sync" || localOutput || readOnly || !entityBound) {
            NodeAssert.equal(flushAllowed, false);
          }
        },
      ),
      { seed, numRuns: 200 },
    );
  };

  for (const seed of FIXED_SEEDS) check(seed);
  const extra = configuredExtraSeed();
  if (extra !== undefined) {
    try {
      check(extra);
    } catch (error) {
      throw new Error(`Pure property failed with seed ${extra}`, { cause: error });
    }
  }
});

interface ModelEntity {
  kind: "doc" | "file";
  path: string;
  bytes: Buffer;
}

async function runModelSequence(seed: number, options: { caseInsensitive?: boolean } = {}) {
  const rand = mulberry32(seed);
  const ignoredSet = new Set<string>([
    "ignored-local.tex",
    "maybe-ignored.tex",
    "draft/priv.txt",
    "pub/priv.txt",
    "chap/private.txt",
    "paper.tex",
  ]);
  const externalSymlinkTarget = NodeFS.mkdtempSync(
    NodePath.join(NodeOS.tmpdir(), "papilot-overleaf-symlink-ext-"),
  );
  NodeFS.writeFileSync(NodePath.join(externalSymlinkTarget, "outside.tex"), "OUTSIDE SYMLINK\n");

  let customFs: OverleafFileSystem | undefined;
  const t = await setup(
    (server) => {
      server.addDoc("main.tex", "Main initial\n");
      server.addFile("main.pdf", Buffer.from("%PDF-main-remote"));
      server.addDoc("main.bbl", "remote-bbl-v0\n");
      server.addDoc("paper.tex", "Remote ignored TeX source\n");
      server.addFile("paper.pdf", Buffer.from("%PDF-paper-remote"));
      server.addDoc("figures/plot.tex", "\\begin{tikzpicture}\\end{tikzpicture}\n");
      server.addFile("figures/plot.pdf", Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x01]));
      server.addFile("figures/diagram.pdf", Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x02]));
      server.addFile("logo.png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
      server.addDoc("alpha.tex", "Alpha v0\n");
      server.addDoc("beta.tex", "Beta v0\n");
      server.addDoc("watch-ignore.tex", "Initially synced doc\n");
      server.addDoc("prepoll-edit.tex", "same\n");
      server.addDoc("prepoll-rename.tex", "remote rename body\n");
      server.addDoc("draft/a.tex", "Draft A\n");
      server.addDoc("chap/a.tex", "Chapter A\n");
      server.addDoc("swap-a.tex", "Identical swap text\n");
      server.addDoc("swap-b.tex", "Identical swap text\n");
      server.addDoc("swap-c.tex", "Identical replacement text\n");
      server.addDoc("del-edit.tex", "Delete vs edit v0\n");
      server.addDoc("edit-ren.tex", "Line 1\nLine 2\n");
      server.addDoc("case-file.tex", "Case file body\n");
      server.addDoc("linked-dir/remote.tex", "Remote under symlink\n");
      server.addFile("draft.bin", Buffer.from("%PDF-draft-bin"));
    },
    {
      ignored: ignoredSet,
    },
  );

  if (options.caseInsensitive) {
    customFs = createCaseInsensitiveFs(t.root);
  }
  const startSync = () =>
    t
      .sync(
        new (t.sync().constructor as typeof import("../src/engine.ts").PaperSync)(
          t.link,
          t.root,
          t.store,
          {
            changed: () => {},
            busy: () => false,
            ignored: async (files) => new Set(files.filter((file) => ignoredSet.has(file))),
            ignoredSync: (file) => ignoredSet.has(file),
            status: () => {},
          },
          customFs ? { fs: customFs } : undefined,
        ),
      )
      .start();

  // Create a symlinked directory inside the project root pointing outside.
  NodeFS.symlinkSync(externalSymlinkTarget, NodePath.join(t.root, "linked-dir"), "dir");

  // Protected local files must never be moved, overwritten, deleted, or uploaded.
  const protectedLocal = new Map<string, Buffer>([
    ["ignored-local.tex", Buffer.from("PROTECTED IGNORED LOCAL\n")],
    ["draft/priv.txt", Buffer.from("PROTECTED DRAFT IGNORED\n")],
    ["chap/private.txt", Buffer.from("PROTECTED CHAP PRIVATE\n")],
    ["scratch.aux", Buffer.from("PROTECTED BUILD OUTPUT\n")],
  ]);
  for (const [file, bytes] of protectedLocal) t.write(file, bytes);

  // Independent model of expected remote entities keyed by entity ID (with exact bytes).
  const modelRemote = new Map<string, ModelEntity>();
  for (const file of t.server.paths()) {
    const found = t.server.byPath(file)!;
    if (found.entity.kind === "folder") continue;
    modelRemote.set(found.entity.id, {
      kind: found.entity.kind,
      path: file,
      bytes:
        found.entity.kind === "file"
          ? Buffer.from(found.entity.data)
          : Buffer.from(t.server.text(file)!),
    });
  }

  // Independent expected conflict counts and expected skipped paths (never copied from engine state).
  const expectedConflicts = new Set<string>();
  const expectedSkipped = new Set<string>(["paper.tex", "linked-dir", "linked-dir/remote.tex"]);
  const rebuiltLocalOutputs = new Set<string>();
  const rootOutputPaths = new Set([
    "main.pdf",
    "paper.pdf",
    "main.bbl",
    "figures/plot.pdf",
    "scratch.aux",
    "secret.key",
  ]);

  let sync = startSync();
  let opCursor = 0;
  let stepCounter = 0;
  let draftDir: "draft" | "pub" = "draft";
  let chapRenamed = false;
  let ignoreCycleDone = false;
  let prepollDone = false;
  let offlineSwapDone = false;
  let offlineDelEditDone = false;
  let offlineEditRenDone = false;
  let offlineCaseDone = false;
  let sameIdBinaryDone = false;
  let offlineDraftRenamed = false;
  let plotPdfEdited = false;

  const readLocalBytes = (file: string): Buffer | undefined => {
    const target = NodePath.join(t.root, file);
    try {
      return customFs ? customFs.readFileSync(target) : NodeFS.readFileSync(target);
    } catch {
      return undefined;
    }
  };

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

    // Gate check: every remote operation in the log must be authorized by the independent model
    // and pass canMutateRemote().
    for (const op of newOps) {
      const lowerPath = op.path.toLowerCase();
      NodeAssert.equal(
        rootOutputPaths.has(lowerPath) && (op.op === "upload" || op.op === "ot"),
        false,
        `[seed=${seed} step=${label}] forbidden ${op.op} on local-output ${op.path}`,
      );
      NodeAssert.equal(
        lowerPath.endsWith("private.txt") ||
          lowerPath.endsWith("priv.txt") ||
          lowerPath.includes("outside.tex"),
        false,
        `[seed=${seed} step=${label}] forbidden ${op.op} on protected/symlinked file ${op.path}`,
      );
      if (op.op === "upload") {
        const authorized = Boolean(allowedOps.uploads?.has(op.path));
        NodeAssert.ok(
          authorized,
          `[seed=${seed} step=${label}] unexpected upload for ${op.path} (${op.id})`,
        );
        NodeAssert.equal(
          canMutateRemote({
            action: "overwrite",
            readOnly: false,
            entityBound: true,
            entityKind: "file",
            classifiedMode: "sync",
            operationalSkipped: false,
            localOutput: rootOutputPaths.has(lowerPath),
          }),
          true,
        );
      } else if (op.op === "ot") {
        const authorized = Boolean(allowedOps.ots?.has(op.id));
        NodeAssert.ok(
          authorized,
          `[seed=${seed} step=${label}] unexpected OT edit for ${op.path} (${op.id})`,
        );
        NodeAssert.equal(
          canMutateRemote({
            action: "flush",
            readOnly: false,
            entityBound: true,
            entityKind: "doc",
            classifiedMode: "sync",
            operationalSkipped: false,
            localOutput: rootOutputPaths.has(lowerPath),
          }),
          true,
        );
      } else if (op.op === "delete") {
        const authorized = Boolean(allowedOps.deletes?.has(op.id));
        NodeAssert.ok(
          authorized,
          `[seed=${seed} step=${label}] unexpected remote DELETE for ${op.path} (${op.id})`,
        );
        NodeAssert.equal(
          canMutateRemote({
            action: "delete",
            source: "live",
            readOnly: false,
            entityBound: true,
            entityKind: "doc",
            classifiedMode: "sync",
            operationalSkipped: false,
            localOutput: rootOutputPaths.has(lowerPath),
            observedMissingCount: 2,
          }),
          true,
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

    // Protected local files must remain byte-for-byte intact at their exact paths.
    for (const [file, bytes] of protectedLocal) {
      const actual = readLocalBytes(file);
      NodeAssert.ok(
        actual && actual.equals(bytes),
        `[seed=${seed} step=${label}] protected local file ${file} changed`,
      );
    }
    // External symlink target must never be modified or uploaded.
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(externalSymlinkTarget, "outside.tex"), "utf8"),
      "OUTSIDE SYMLINK\n",
      `[seed=${seed} step=${label}] external symlink target was modified`,
    );
    NodeAssert.equal(
      t.read("pub/priv.txt"),
      undefined,
      `[seed=${seed} step=${label}] draft/priv.txt leaked into pub/priv.txt`,
    );
    NodeAssert.ok(
      NodeFS.readdirSync(t.root).includes("chap"),
      `[seed=${seed} step=${label}] directory chap holding ignored child was renamed away`,
    );

    // Every remote entity in the model must exist at the exact expected path and exact bytes.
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
      const actualBytes =
        expected.kind === "file"
          ? t.server.bytes(found.path)
          : Buffer.from(t.server.text(found.path) ?? "");
      NodeAssert.ok(
        actualBytes && actualBytes.equals(expected.bytes),
        `[seed=${seed} step=${label}] remote entity ${found.path} (${id}) bytes diverged`,
      );
    }

    // Check local bytes against the INDEPENDENT model (never trusting engine's own skipped list).
    const status = sync.status("paper");
    for (const expected of modelRemote.values()) {
      if (expectedSkipped.has(expected.path)) continue;
      if (
        rebuiltLocalOutputs.has(expected.path.toLowerCase()) ||
        rootOutputPaths.has(expected.path.toLowerCase())
      ) {
        continue;
      }
      const actualLocal = readLocalBytes(expected.path);
      NodeAssert.ok(
        actualLocal && actualLocal.equals(expected.bytes),
        `[seed=${seed} step=${label}] synced local file ${expected.path} bytes diverged from model`,
      );
    }

    // Check independent expected conflicts and non-plain skipped status.
    for (const conflictPath of expectedConflicts) {
      NodeAssert.ok(
        status.conflicts.some((c) => c.path === conflictPath),
        `[seed=${seed} step=${label}] expected conflict for ${conflictPath} was missing`,
      );
    }
    for (const skipPath of expectedSkipped) {
      NodeAssert.ok(
        status.skipped.includes(skipPath),
        `[seed=${seed} step=${label}] expected skipped path ${skipPath} missing from status`,
      );
    }
    if (status.skipped.length > 0) {
      NodeAssert.equal(
        status.state,
        "synced-with-skips",
        `[seed=${seed} step=${label}] status must not be plain synced when files are skipped`,
      );
      NodeAssert.equal(
        status.skippedSummary?.count,
        status.skipped.length,
        `[seed=${seed} step=${label}] status skippedSummary must report exact skipped count`,
      );
      NodeAssert.ok(
        (status.skippedSummary?.reasons.length ?? 0) > 0,
        `[seed=${seed} step=${label}] status skippedSummary must include structured reasons`,
      );
      NodeAssert.equal(
        status.message,
        undefined,
        `[seed=${seed} step=${label}] status.message must not contain hard-coded English skip text`,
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
    const beforeLocal = readLocalBytesSnapshot(t.root);
    const beforeRemote = Object.fromEntries(
      t.server
        .paths()
        .map((file) => [
          file,
          (t.server.bytes(file) ?? Buffer.from(t.server.text(file) ?? "")).toString("base64"),
        ]),
    );
    const beforeSkipped = sync.status("paper").skipped;

    await sync.stop();
    sync = startSync();
    await until(() => sync.state === "synced", `${label} restart`);
    await sync.quiesce();

    NodeAssert.deepEqual(
      readLocalBytesSnapshot(t.root),
      beforeLocal,
      `[seed=${seed} step=${label}] local files differed after restart`,
    );
    NodeAssert.deepEqual(
      Object.fromEntries(
        t.server
          .paths()
          .map((file) => [
            file,
            (t.server.bytes(file) ?? Buffer.from(t.server.text(file) ?? "")).toString("base64"),
          ]),
      ),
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

    const scriptedActions = [
      "dir-rename-non-case",
      "dir-rename-case-only",
      "local-output-ignored-source",
      "local-output-text-bbl",
      "non-root-plot-pdf",
      "ignore-add-and-remove",
      "prepoll-ignore-events",
      "same-id-binary-replace",
      "offline-identical-swap",
      "offline-delete-vs-edit",
      "offline-edit-plus-rename",
      "offline-case-only-rename",
      "offline-localonly-rename",
    ];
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
        "figures/plot.tex",
        "watch-ignore.tex",
        "prepoll-edit.tex",
        "prepoll-rename.tex",
        "prepoll-public.tex",
        "draft/a.tex",
        "pub/a.tex",
        "chap/a.tex",
        "Chap/a.tex",
        "swap-a.tex",
        "swap-b.tex",
        "swap-c.tex",
        "del-edit.tex",
        "edit-ren.tex",
        "edit-ren-moved.tex",
        "case-file.tex",
        "Case-File.tex",
        "linked-dir/remote.tex",
        "renamed-src.tex",
      ]);
      const mutableDocs = [...modelRemote.entries()]
        .filter(([, entry]) => entry.kind === "doc" && !reserved.has(entry.path))
        .map(([id, entry]) => ({ id, ...entry }));

      if (roll < 0.25 && mutableDocs.length > 0) {
        const picked = mutableDocs[Math.floor(rand() * mutableDocs.length)]!;
        const modeRoll = rand();
        const wasSkipped = expectedSkipped.has(picked.path);
        if (modeRoll < 0.35) {
          const destPath = `.private/${NodePath.posix.basename(picked.path)}`;
          if (!t.server.byPath(destPath)) {
            if (!wasSkipped) expectedSkipped.delete(picked.path);
            remoteMove(picked.path, ".private");
            expectedSkipped.add(destPath);
          }
        } else if (modeRoll < 0.7) {
          const name = excludedTargets[Math.floor(rand() * excludedTargets.length)]!;
          const dir = NodePath.posix.dirname(picked.path);
          if (dir === "." && !t.server.byPath(name)) {
            if (!wasSkipped) expectedSkipped.delete(picked.path);
            remoteRename(picked.path, name);
            expectedSkipped.add(name);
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
            // Sticky exclusions: moving an already-excluded doc keeps it excluded.
            if (wasSkipped) expectedSkipped.add(name);
          }
        }
        await sync.quiesce();
        assertModelAndOps(`rand-move-${stepCounter}`);
      } else if (roll < 0.45) {
        t.write("main.pdf", Buffer.from(`%PDF-main-rebuilt-${stepCounter}`));
        rebuiltLocalOutputs.add("main.pdf");
        expectedSkipped.add("main.pdf");
        t.write("scratch.aux", protectedLocal.get("scratch.aux")!);
        await sync.quiesce(2);
        assertModelAndOps(`rand-rebuild-${stepCounter}`);
      } else if (roll < 0.65) {
        const syncedDoc = mutableDocs.find(
          (item) => !expectedSkipped.has(item.path) && readLocalBytes(item.path) !== undefined,
        );
        if (syncedDoc) {
          const nextText = `Edited locally ${stepCounter}\n`;
          t.write(syncedDoc.path, nextText);
          await sync.quiesce();
          modelRemote.get(syncedDoc.id)!.bytes = Buffer.from(nextText);
          assertModelAndOps(`rand-edit-${stepCounter}`, { ots: new Set([syncedDoc.id]) });
        } else {
          const candidate = `fresh-${stepCounter}.tex`;
          if (!t.server.byPath(candidate)) {
            const doc = t.server.addDoc(candidate, `Fresh ${stepCounter}\n`);
            modelRemote.set(doc.id, {
              kind: "doc",
              path: candidate,
              bytes: Buffer.from(`Fresh ${stepCounter}\n`),
            });
          }
          await sync.quiesce();
          assertModelAndOps(`rand-add-${stepCounter}`);
        }
      } else if (roll < 0.85 && mutableDocs.length > 1) {
        const syncedDoc = mutableDocs.find(
          (item) => !expectedSkipped.has(item.path) && readLocalBytes(item.path) !== undefined,
        );
        if (syncedDoc && rand() < 0.5) {
          NodeFS.rmSync(NodePath.join(t.root, syncedDoc.path));
          await sync.quiesce(2);
          modelRemote.delete(syncedDoc.id);
          assertModelAndOps(`rand-local-del-${stepCounter}`, { deletes: new Set([syncedDoc.id]) });
        } else {
          const picked = mutableDocs[Math.floor(rand() * mutableDocs.length)]!;
          const beforeLocal = readLocalBytes(picked.path);
          expectedSkipped.add(picked.path);
          t.server.remove(picked.path);
          modelRemote.delete(picked.id);
          await sync.quiesce();
          // Round 10 B: remote delete never moves or removes the local file.
          if (beforeLocal) {
            const afterLocal = readLocalBytes(picked.path);
            NodeAssert.ok(
              afterLocal && afterLocal.equals(beforeLocal),
              `[seed=${seed} step=rand-remote-del-${stepCounter}] remote delete modified or removed local ${picked.path}`,
            );
          }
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
        const conflictsBefore = sync.status("paper").conflicts.length;
        remoteRenameFolder("chap", "Chap");
        await sync.quiesce(2);
        // Finding #5: tracked chap/a.tex must stay synced on disk with ZERO conflict backup!
        NodeAssert.equal(
          sync.status("paper").conflicts.length,
          conflictsBefore,
          `[seed=${seed}] case-only folder rename created a spurious conflict backup`,
        );
        NodeAssert.ok(
          !sync.status("paper").skipped.includes("Chap/a.tex"),
          `[seed=${seed}] Chap/a.tex must stay synced after case-only folder rename`,
        );
        assertModelAndOps(`case-dir-rename-${stepCounter}`);
      } else if (action === "local-output-ignored-source") {
        t.write("paper.pdf", Buffer.from(`%PDF-paper-rebuilt-${stepCounter}`));
        rebuiltLocalOutputs.add("paper.pdf");
        expectedSkipped.add("paper.pdf");
        await sync.quiesce(2);
        assertModelAndOps(`ignored-source-pdf-${stepCounter}`);
      } else if (action === "local-output-text-bbl") {
        t.write("main.bbl", `LOCAL-BBL-REBUILD-${stepCounter}\n`);
        rebuiltLocalOutputs.add("main.bbl");
        expectedSkipped.add("main.bbl");
        await sync.quiesce();
        const bblEntry = [...modelRemote.values()].find((entry) => entry.path === "main.bbl")!;
        const suffix = ` +c${stepCounter}`;
        t.server.edit("main.bbl", insert(bblEntry.bytes.toString("utf8").trimEnd(), suffix));
        bblEntry.bytes = Buffer.from(t.server.text("main.bbl")!);
        await sync.quiesce(2);
        assertModelAndOps(`text-bbl-coauthor-${stepCounter}`);
      } else if (action === "non-root-plot-pdf" && !plotPdfEdited) {
        plotPdfEdited = true;
        // PDF without same-stem .tex (figures/diagram.pdf) syncs normally; PDF with same-stem .tex (figures/plot.pdf) stays local-only.
        const nextBytes = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x99, stepCounter & 0xff]);
        const oldDiag = t.server.byPath("figures/diagram.pdf")!;
        t.write("figures/diagram.pdf", nextBytes);
        t.write("figures/plot.pdf", Buffer.from(`%PDF-plot-rebuilt-${stepCounter}`));
        rebuiltLocalOutputs.add("figures/plot.pdf");
        expectedSkipped.add("figures/plot.pdf");
        await sync.quiesce();
        const updatedDiag = t.server.byPath("figures/diagram.pdf")!;
        modelRemote.delete(oldDiag.entity.id);
        modelRemote.set(updatedDiag.entity.id, {
          kind: "file",
          path: "figures/diagram.pdf",
          bytes: nextBytes,
        });
        assertModelAndOps(`non-root-plot-pdf-${stepCounter}`, {
          uploads: new Set(["figures/diagram.pdf"]),
        });
      } else if (action === "ignore-add-and-remove" && !ignoreCycleDone) {
        ignoreCycleDone = true;
        ignoredSet.add("watch-ignore.tex");
        expectedSkipped.add("watch-ignore.tex");
        const localSecret = Buffer.from(`SECRET-AFTER-IGNORE-${stepCounter}\n`);
        t.write("watch-ignore.tex", localSecret);
        await sync.quiesce(2);
        NodeAssert.ok(
          sync.status("paper").skipped.includes("watch-ignore.tex"),
          `[seed=${seed}] newly ignored watch-ignore.tex must be skipped`,
        );
        NodeAssert.ok(readLocalBytes("watch-ignore.tex")?.equals(localSecret));
        assertModelAndOps(`ignore-add-${stepCounter}`);

        // Remove the ignore rule live: must re-bind through normal conflict path.
        ignoredSet.delete("watch-ignore.tex");
        expectedSkipped.delete("watch-ignore.tex");
        expectedConflicts.add("watch-ignore.tex");
        await sync.quiesce(2);
        assertModelAndOps(`ignore-remove-${stepCounter}`);
      } else if (action === "prepoll-ignore-events" && !prepollDone) {
        prepollDone = true;
        // Pre-poll coauthor edit after ignore change (#1a).
        ignoredSet.add("prepoll-edit.tex");
        expectedSkipped.add("prepoll-edit.tex");
        const privateEdit = Buffer.from("same PRIVATE\n");
        protectedLocal.set("prepoll-edit.tex", privateEdit);
        t.write("prepoll-edit.tex", privateEdit);
        t.server.edit("prepoll-edit.tex", insert("same", " REMOTE"));
        const editEntry = [...modelRemote.values()].find(
          (entry) => entry.path === "prepoll-edit.tex",
        )!;
        editEntry.bytes = Buffer.from("same REMOTE\n");

        // Pre-poll coauthor rename to an allowed path after ignore change (#1b).
        ignoredSet.add("prepoll-rename.tex");
        const privateRename = Buffer.from("PRIVATE RENAME LOCAL\n");
        protectedLocal.set("prepoll-rename.tex", privateRename);
        t.write("prepoll-rename.tex", privateRename);
        remoteRename("prepoll-rename.tex", "prepoll-public.tex");

        await sync.quiesce(2);
        assertModelAndOps(`prepoll-ignore-${stepCounter}`);
      } else if (action === "same-id-binary-replace" && !sameIdBinaryDone) {
        sameIdBinaryDone = true;
        const logoId = t.server.byPath("logo.png")!.entity.id;
        // Local competing binary edit before remote same-ID replacement arrives.
        const localLogo = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xaa, 0xbb]);
        const remoteLogo = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xcc, 0xdd, 0xee]);
        t.write("logo.png", localLogo);
        t.server.replaceFileSameId("logo.png", remoteLogo);
        modelRemote.get(logoId)!.bytes = remoteLogo;
        expectedConflicts.add("logo.png");
        await sync.quiesce();
        assertModelAndOps(`same-id-binary-${stepCounter}`);
      } else if (action === "offline-identical-swap" && !offlineSwapDone) {
        offlineSwapDone = true;
        const idA = t.server.byPath("swap-a.tex")!.entity.id;
        const idB = t.server.byPath("swap-b.tex")!.entity.id;
        const idCOld = t.server.byPath("swap-c.tex")!.entity.id;
        await sync.quiesce();
        await sync.stop();
        NodeFS.rmSync(NodePath.join(t.root, "swap-a.tex"));
        NodeFS.rmSync(NodePath.join(t.root, "swap-c.tex"));
        t.server.remove("swap-a.tex");
        modelRemote.delete(idA);
        remoteRename("swap-b.tex", "swap-a.tex");
        t.server.remove("swap-c.tex");
        modelRemote.delete(idCOld);
        const docCNew = t.server.addDoc("swap-c.tex", "Identical replacement text\n");
        modelRemote.set(docCNew.id, {
          kind: "doc",
          path: "swap-c.tex",
          bytes: Buffer.from("Identical replacement text\n"),
        });
        sync = startSync();
        await until(() => sync.state === "synced", "restart after identical swap");
        await sync.quiesce();
        NodeAssert.equal(
          t.server.byId(idB)?.path,
          "swap-a.tex",
          `[seed=${seed}] swap-b.tex entity (${idB}) must survive offline swap`,
        );
        NodeAssert.equal(
          t.server.byId(docCNew.id)?.path,
          "swap-c.tex",
          `[seed=${seed}] new swap-c.tex entity (${docCNew.id}) must never inherit prior ID deletion`,
        );
        assertModelAndOps(`offline-swap-${stepCounter}`);
      } else if (action === "offline-delete-vs-edit" && !offlineDelEditDone) {
        offlineDelEditDone = true;
        const idDelEdit = t.server.byPath("del-edit.tex")!.entity.id;
        await sync.quiesce();
        await sync.stop();
        NodeFS.rmSync(NodePath.join(t.root, "del-edit.tex"));
        t.server.edit("del-edit.tex", insert("v0", " + remote"));
        modelRemote.get(idDelEdit)!.bytes = Buffer.from("Delete vs edit v0 + remote\n");
        sync = startSync();
        await until(() => sync.state === "synced", "restart after offline delete vs remote edit");
        await sync.quiesce();
        assertModelAndOps(`offline-del-vs-edit-${stepCounter}`);
      } else if (action === "offline-edit-plus-rename" && !offlineEditRenDone) {
        offlineEditRenDone = true;
        const idEditRen = t.server.byPath("edit-ren.tex")!.entity.id;
        await sync.quiesce();
        await sync.stop();
        const edited = "Line 1\nOffline local edit\n";
        t.write("edit-ren.tex", edited);
        remoteRename("edit-ren.tex", "edit-ren-moved.tex");
        modelRemote.get(idEditRen)!.bytes = Buffer.from(edited);
        sync = startSync();
        await until(() => sync.state === "synced", "restart after offline edit + remote rename");
        await sync.quiesce();
        NodeAssert.equal(
          t.read("edit-ren.tex"),
          undefined,
          `[seed=${seed}] old edit-ren.tex must not remain after offline rename follow`,
        );
        assertModelAndOps(`offline-edit-ren-${stepCounter}`, { ots: new Set([idEditRen]) });
      } else if (action === "offline-case-only-rename" && !offlineCaseDone) {
        offlineCaseDone = true;
        const idCase = t.server.byPath("case-file.tex")!.entity.id;
        await sync.quiesce();
        await sync.stop();
        remoteRename("case-file.tex", "Case-File.tex");
        sync = startSync();
        await until(() => sync.state === "synced", "restart after offline case-only rename");
        await sync.quiesce(2);
        NodeAssert.equal(t.server.byId(idCase)?.path, "Case-File.tex");
        assertModelAndOps(`offline-case-rename-${stepCounter}`);
      } else if (action === "offline-localonly-rename" && !offlineDraftRenamed) {
        offlineDraftRenamed = true;
        const draftId = t.server.byPath("draft.bin")!.entity.id;
        const srcDoc = t.server.addDoc("renamed-src.tex", "Renamed source\n");
        modelRemote.set(srcDoc.id, {
          kind: "doc",
          path: "renamed-src.tex",
          bytes: Buffer.from("Renamed source\n"),
        });
        await sync.quiesce();
        await sync.stop();
        remoteRename("draft.bin", "renamed-src.pdf");
        expectedSkipped.add("renamed-src.pdf");
        sync = startSync();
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
        NodeAssert.equal(t.server.byId(draftId)?.path, "renamed-src.pdf");
        assertModelAndOps(`offline-localonly-rename-${stepCounter}`);
      }

      await runRandomStep();
    }

    await verifyColdRestartIdempotence("final");
  } finally {
    await t.close(sync);
    NodeFS.rmSync(externalSymlinkTarget, { recursive: true, force: true });
  }
}

test.each(FIXED_SEEDS)(
  "deterministic model-based interleaving preserves invariants (seed %d)",
  async (seed) => {
    await runModelSequence(seed);
  },
);

test("deterministic model-based interleaving preserves invariants on explicit case-insensitive volume", async () => {
  await runModelSequence(0x5a17_2026, { caseInsensitive: true });
});

test("legacy base.json and legacy array excluded.json model startup performs zero deletes and preserves unmatched exclusions", async () => {
  const t = await setup((server) => {
    server.addDoc("main.tex", "Main\n");
    server.addDoc("a.tex", "Same body\n");
    server.addDoc("b.tex", "Same body\n");
    server.addDoc("keep.tex", "Keep during mixed legacy migration\n");
    server.addFile("main.pdf", Buffer.from("%PDF-legacy"));
  });
  const idB = t.server.byPath("b.tex")!.entity.id;
  const idKeep = t.server.byPath("keep.tex")!.entity.id;
  let sync = t.sync().start();
  try {
    await until(() => sync.state === "synced", "initial seed sync");
    await sync.stop();

    const linkDir = NodePath.join(NodePath.dirname(t.root), "data", "links", t.link.id);
    const currentBase = t.store.base(t.link.id);
    // Simulate genuine pre-journal legacy state (no sync-state.json on disk yet).
    NodeFS.rmSync(NodePath.join(linkDir, "sync-state.json"), { force: true });
    // Mixed base: legacy path-keyed entries PLUS an ID-keyed entry for keep.tex so omitting
    // `!input.legacyMigration` from canMutateRemote would delete keep.tex on migration startup.
    const mixedLegacyBase: Record<
      string,
      { kind: "doc" | "file"; hash: string; path?: string | undefined }
    > = {};
    for (const [k, entry] of Object.entries(currentBase)) {
      if (k === idKeep) {
        mixedLegacyBase[k] = entry;
      } else {
        mixedLegacyBase[entry.path ?? k] = { kind: entry.kind, hash: entry.hash };
      }
    }
    NodeFS.writeFileSync(NodePath.join(linkDir, "base.json"), JSON.stringify(mixedLegacyBase));
    NodeFS.writeFileSync(
      NodePath.join(linkDir, "excluded.json"),
      JSON.stringify(["absent.tex", "main.pdf"]),
    );

    NodeFS.rmSync(NodePath.join(t.root, "a.tex"));
    NodeFS.rmSync(NodePath.join(t.root, "keep.tex"));
    NodeFS.rmSync(NodePath.join(t.root, "main.pdf"), { force: true });
    t.write("absent.tex", "UNMATCHED LEGACY DRAFT\n");
    t.server.remove("a.tex");
    t.server.rename("b.tex", "a.tex");

    const opsBefore = t.server.operations.length;
    sync = t.sync().start();
    await until(() => sync.state === "synced", "legacy startup reconcile");
    await sync.quiesce(2);

    const opsAfter = t.server.operations.slice(opsBefore);
    NodeAssert.equal(
      opsAfter.some((op) => op.op === "delete"),
      false,
      "legacy migration startup must never delete remotely",
    );
    NodeAssert.equal(
      opsAfter.some((op) => op.op === "upload" && op.path === "absent.tex"),
      false,
      "unmatched legacy excluded path must never upload",
    );
    NodeAssert.equal(t.server.byId(idB)?.path, "a.tex");
    NodeAssert.equal(t.server.byId(idKeep)?.path, "keep.tex");
    NodeAssert.equal(t.read("keep.tex"), "Keep during mixed legacy migration\n");
    NodeAssert.equal(t.read("a.tex"), "Same body\n");
    NodeAssert.equal(t.read("main.pdf"), undefined);
    NodeAssert.equal(t.read("absent.tex"), "UNMATCHED LEGACY DRAFT\n");
    NodeAssert.equal(sync.status("paper").state, "synced-with-skips");
    NodeAssert.ok(sync.status("paper").skipped.includes("absent.tex"));
    NodeAssert.ok(sync.status("paper").skipped.includes("main.pdf"));
    NodeAssert.ok(NodeFS.existsSync(NodePath.join(linkDir, "base.json.migrated")));
    NodeAssert.ok(NodeFS.existsSync(NodePath.join(linkDir, "excluded.json.migrated")));
  } finally {
    await t.close(sync);
  }
});

test("model invariants: relocate destination ignore, batched state writes, crash consistency, no-fsync, hardlink no-clobber, and per-device case probe", async () => {
  // 1. Explicit case-sensitive OverleafFileSystem probe: caches by device ID (kills isCaseInsensitive() => true and cache-by-path).
  const createdCaseSensitive = new Set<string>();
  let probeWrites = 0;
  const caseSensitiveFs: OverleafFileSystem = {
    ...nodeFileSystem,
    statSync: (path) => {
      if (path === "/virtual/cs-root-a" || path === "/virtual/cs-root-b") {
        return {
          isFile: () => false,
          isDirectory: () => true,
          isSymbolicLink: () => false,
          size: 0,
          mtimeMs: 0,
          mode: 0o755,
          ino: 1,
          dev: 888_001,
        };
      }
      if (createdCaseSensitive.has(path)) {
        return {
          isFile: () => true,
          isDirectory: () => false,
          isSymbolicLink: () => false,
          size: 0,
          mtimeMs: 0,
          mode: 0o644,
          ino: 2,
          dev: 888_001,
        };
      }
      const err = Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      throw err;
    },
    writeFileSync: (path) => {
      probeWrites++;
      createdCaseSensitive.add(path);
    },
    rmSync: (path) => {
      createdCaseSensitive.delete(path);
    },
  };
  NodeAssert.equal(
    isCaseInsensitive("/virtual/cs-root-a", caseSensitiveFs),
    false,
    "case-sensitive volume must detect isCaseInsensitive === false",
  );
  NodeAssert.equal(
    isCaseInsensitive("/virtual/cs-root-b", caseSensitiveFs),
    false,
    "second directory on same device must hit device cache",
  );
  NodeAssert.equal(
    probeWrites,
    1,
    "per-device cache must probe once across different paths on the same device",
  );

  // 1b. Hardlink-only moveNoClobber with post-lstat race (kills hardlink replaced by renameSync).
  const moveDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-model-move-"));
  try {
    NodeFS.writeFileSync(NodePath.join(moveDir, "src.tex"), "SRC\n");
    const dstAbs = NodePath.join(moveDir, "dst.tex");
    const postLstatFs: OverleafFileSystem = {
      ...nodeFileSystem,
      linkSync: (from, to) => {
        if (to === dstAbs && !nodeFileSystem.existsSync(dstAbs)) {
          nodeFileSystem.writeFileSync(dstAbs, "CONCURRENT DST\n");
        }
        nodeFileSystem.linkSync!(from, to);
      },
      renameSync: (from, to) => {
        if (to === dstAbs && !nodeFileSystem.existsSync(dstAbs)) {
          nodeFileSystem.writeFileSync(dstAbs, "CONCURRENT DST\n");
        }
        nodeFileSystem.renameSync(from, to);
      },
    };
    NodeAssert.throws(() => moveNoClobber(moveDir, "src.tex", "dst.tex", postLstatFs));
    NodeAssert.equal(
      NodeFS.readFileSync(dstAbs, "utf8"),
      "CONCURRENT DST\n",
      "post-lstat destination must never be clobbered (kills renameSync replacement)",
    );
  } finally {
    NodeFS.rmSync(moveDir, { recursive: true, force: true });
  }

  // 1c. Crash-simulating FS verifying file fsync + dir fsync durability (kills no-fsync mutation).
  const crashRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-model-fsync-"));
  try {
    const unsyncedFiles = new Set<string>();
    const unsyncedRenames = new Map<string, string>();
    const crashFs: OverleafFileSystem = {
      ...nodeFileSystem,
      writeFileSync: (filePath, data, options) => {
        nodeFileSystem.writeFileSync(filePath, data, options);
        if (!options?.fsync) unsyncedFiles.add(filePath);
        else unsyncedFiles.delete(filePath);
      },
      renameSync: (fromPath, toPath) => {
        const wasUnsynced = unsyncedFiles.has(fromPath);
        nodeFileSystem.renameSync(fromPath, toPath);
        unsyncedFiles.delete(fromPath);
        if (wasUnsynced) unsyncedFiles.add(toPath);
        unsyncedRenames.set(toPath, NodePath.dirname(toPath));
      },
      fsyncDirSync: (dirPath) => {
        nodeFileSystem.fsyncDirSync!(dirPath);
        for (const [target, parent] of unsyncedRenames) {
          if (parent === dirPath) unsyncedRenames.delete(target);
        }
      },
    };
    const store = new OverleafStore(crashRoot, { fs: crashFs });
    const link = store.createLink({
      projectId: "p",
      origin: "https://www.overleaf.com",
      overleafId: "507f1f77bcf86cd799439011",
      name: "Durability",
    });
    const linkDir = NodePath.join(crashRoot, "links", link.id);
    // Drop legacy files so saveSyncState must also migrate and fsyncDirSync the migration renames.
    NodeFS.writeFileSync(NodePath.join(linkDir, "base.json"), JSON.stringify({}));
    NodeFS.writeFileSync(NodePath.join(linkDir, "excluded.json"), JSON.stringify(["old.tex"]));
    store.saveSyncState(
      link.id,
      {
        base: { doc1: { kind: "doc", hash: "abc", path: "main.tex" } },
        excluded: {
          "path:sec.tex": { path: "sec.tex", mode: "skip-local-owned", reason: "git-ignored" },
        },
      },
      new Map([["doc1", "Main\n"]]),
    );
    for (const file of new Set([...unsyncedFiles, ...unsyncedRenames.keys()])) {
      nodeFileSystem.rmSync(file, { force: true });
    }
    const survived = store.syncState(link.id);
    NodeAssert.ok("doc1" in survived.base, "base must survive crash (requires file+dir fsync)");
    NodeAssert.ok(
      "path:sec.tex" in survived.excluded,
      "excluded must survive crash (requires file+dir fsync)",
    );
    NodeAssert.ok(
      NodeFS.existsSync(NodePath.join(linkDir, "base.json.migrated")),
      "migrated legacy base.json.migrated must survive crash (requires final migration dir fsync)",
    );
    NodeAssert.ok(
      NodeFS.existsSync(NodePath.join(linkDir, "excluded.json.migrated")),
      "migrated legacy excluded.json.migrated must survive crash (requires final migration dir fsync)",
    );

    // 1d. Journal EIO must throw JournalError rather than falling back to legacy migration.
    const eioStore = new OverleafStore(crashRoot, {
      fs: {
        ...nodeFileSystem,
        readTextFileSync: (filePath) => {
          if (filePath.endsWith("sync-state.json")) {
            throw Object.assign(new Error("EIO"), { code: "EIO" });
          }
          return nodeFileSystem.readTextFileSync(filePath);
        },
      },
    });
    NodeAssert.throws(
      () => eioStore.syncState(link.id),
      (err: unknown) => err instanceof JournalError,
      "EIO reading sync-state.json must throw JournalError and never fall back to legacy files",
    );

    // 1e. Transport authorize() runs AFTER token acquisition and on CSRF retry (kills moving check before await).
    let allowSend = true;
    const wireRequests: string[] = [];
    const http = new OverleafHttp(
      "https://www.overleaf.com",
      { overleaf_session2: "tok" },
      () => {},
      undefined,
      {
        transport: {
          request: async (url, reqOptions) => {
            wireRequests.push(`${reqOptions.method} ${url.pathname}`);
            if (url.pathname === "/project") {
              allowSend = false;
              return {
                status: 200,
                headers: {},
                data: Buffer.from('<meta name="ol-csrfToken" content="fresh-csrf">'),
              };
            }
            return { status: 200, headers: {}, data: Buffer.from("{}") };
          },
        },
      },
    );
    await NodeAssert.rejects(
      () =>
        http.json("/project/507f1f77bcf86cd799439011/upload", {
          method: "POST",
          body: { json: { name: "secret.tex" } },
          authorize: () => allowSend,
        }),
      (err: unknown) => err instanceof MutationAbortedError,
      "authorize() must run after await this.token() and abort before sending POST",
    );
    NodeAssert.deepEqual(
      wireRequests,
      ["GET /project"],
      "POST must never reach the wire when authorize() flips false during token fetch",
    );
  } finally {
    NodeFS.rmSync(crashRoot, { recursive: true, force: true });
  }

  // 2. Relocate destination ignore, batched state writes, crash consistency, and concurrent child DELETE.
  const ignoredSet = new Set<string>(["dest-ignored.tex"]);
  const t = await setup(
    (server) => {
      server.addDoc("main.tex", "Main\n");
      server.addDoc("reloc-src.tex", "Remote reloc source\n");
      server.addDoc("batch-1.tex", "Batch 1\n");
      server.addDoc("batch-2.tex", "Batch 2\n");
      server.addDoc("batch-3.tex", "Batch 3\n");
      server.addDoc("sub/last.tex", "Last child\n");
    },
    { ignored: ignoredSet },
  );
  const lastId = t.server.byPath("sub/last.tex")!.entity.id;
  const subFolderId = t.server.byPath("sub")!.entity.id;
  let stateWrites = 0;
  const origSaveExcluded = t.store.saveExcluded.bind(t.store);
  const origSaveSyncState = t.store.saveSyncState.bind(t.store);
  const origSaveBase = t.store.saveBase.bind(t.store);
  t.store.saveExcluded = (id, excluded) => {
    stateWrites++;
    origSaveExcluded(id, excluded);
  };
  t.store.saveSyncState = (id, state, texts, authors) => {
    stateWrites++;
    origSaveSyncState(id, state, texts, authors);
  };

  let sync = t.sync().start();
  try {
    await until(() => sync.state === "synced", "initial model sync");
    await sync.quiesce();

    // 2a. Live remote rename onto a git-ignored destination must unbind immediately (before any poll),
    // never move the file onto the ignored destination path, and never publish subsequent local edits.
    t.server.rename("reloc-src.tex", "dest-ignored.tex");
    await sync.quiesce(0);
    NodeAssert.equal(
      t.read("dest-ignored.tex"),
      undefined,
      "relocateFile must never move a synced file onto a git-ignored destination",
    );
    NodeAssert.ok(
      sync.status("paper").skipped.includes("dest-ignored.tex"),
      "relocating a synced doc onto a git-ignored path must skip it before the next poll",
    );
    t.write("dest-ignored.tex", "PRIVATE AT DEST\n");
    await sync.quiesce(2);
    NodeAssert.equal(
      t.server.text("dest-ignored.tex"),
      "Remote reloc source\n",
      "edits at git-ignored rename destination must never publish to Overleaf",
    );

    // 2b. Ignoring 3 synced files in one poll must batch persistence into at most 1 write.
    stateWrites = 0;
    ignoredSet.add("batch-1.tex");
    ignoredSet.add("batch-2.tex");
    ignoredSet.add("batch-3.tex");
    t.write("batch-1.tex", "PRIVATE BATCH 1\n");
    await sync.quiesce();
    NodeAssert.equal(
      stateWrites,
      1,
      "ignoring multiple files in a single poll must batch state persistence into 1 write",
    );

    // 2c. Concurrent coauthor file creation during last local child DELETE must survive.
    let injectedCoauthor = false;
    t.server.before = (method, pathname) => {
      if (method === "DELETE" && pathname.endsWith(`/doc/${lastId}`) && !injectedCoauthor) {
        injectedCoauthor = true;
        t.server.addDoc("sub/coauthor.tex", "Coauthor concurrent\n");
      }
    };
    NodeFS.rmSync(NodePath.join(t.root, "sub"), { recursive: true, force: true });
    await sync.quiesce(3);
    NodeAssert.equal(injectedCoauthor, true);
    NodeAssert.equal(t.server.text("sub/coauthor.tex"), "Coauthor concurrent\n");
    NodeAssert.equal(t.read("sub/coauthor.tex"), "Coauthor concurrent\n");
    NodeAssert.ok(
      !t.server.operations.some((op) => op.op === "delete" && op.id === subFolderId),
      "folder with concurrent coauthor doc must not be deleted",
    );

    // 2d. Crash injection without graceful stop save, then lift ignore rule offline -> conflict-first.
    const batch1Id = t.server.byPath("batch-1.tex")!.entity.id;
    const preIgnoreBase = t.store.base(t.link.id);
    t.store.saveBase = () => {};
    t.store.saveExcluded = () => {};
    t.store.saveSyncState = () => {};
    await sync.stop();
    t.store.saveBase = origSaveBase;
    t.store.saveExcluded = origSaveExcluded;
    t.store.saveSyncState = origSaveSyncState;

    // Also test defense-in-depth when a stale journal still holds the pre-ignore base entry alongside excluded.
    const linkDir = NodePath.join(NodePath.dirname(t.root), "data", "links", t.link.id);
    const batch1Hash = NodeCrypto.createHash("sha1").update("blob 8\0Batch 1\n").digest("hex");
    NodeFS.mkdirSync(NodePath.join(linkDir, "objects"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(linkDir, "objects", batch1Hash), "Batch 1\n");
    const currentSnapshot = t.store.syncState(t.link.id);
    NodeFS.writeFileSync(
      NodePath.join(linkDir, "sync-state.json"),
      JSON.stringify({
        version: 1,
        base: {
          ...preIgnoreBase,
          [batch1Id]: {
            kind: "doc",
            hash: batch1Hash,
            path: "batch-1.tex",
          },
        },
        excluded: currentSnapshot.excluded,
      }),
    );

    ignoredSet.delete("batch-1.tex");
    sync = t.sync().start();
    await until(() => sync.state === "synced", "restart after crash injection");
    await sync.quiesce(2);
    NodeAssert.equal(
      t.server.text("batch-1.tex"),
      "Batch 1\n",
      "crash-recovered ignore lift must never auto-publish private text",
    );
    NodeAssert.ok(
      sync.status("paper").conflicts.some((c) => c.path === "batch-1.tex"),
      "crash-recovered ignore lift must back up private local copy as conflict",
    );
  } finally {
    await t.close(sync);
  }
});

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
