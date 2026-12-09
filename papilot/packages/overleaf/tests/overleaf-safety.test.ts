// @effect-diagnostics nodeBuiltinImport:off -- Sync safety tests exercise PaperSync against local loopback FakeOverleaf and temp dirs.
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as ts from "typescript";
import { test } from "vite-plus/test";
import { PaperSync } from "../src/engine.ts";
import {
  TEMP_FILE_WRITE_FLAGS,
  isCaseInsensitive,
  moveNoClobber,
  write as writeSafe,
} from "../src/files.ts";
import { MutationAbortedError, OverleafHttp } from "../src/http.ts";
import { OverleafStore } from "../src/store.ts";
import {
  JournalError,
  defaultPlatform,
  nodeFileSystem,
  systemClock,
  type OverleafFileSystem,
} from "../src/types.ts";
import { insert, pause, setup, startTimer, until } from "./fixtures/overleaf-sync-setup.ts";

const skipPosixPermTests = defaultPlatform() === "win32" || process.getuid?.() === 0;

test("an acknowledgement never uploads a file through a replaced directory", async () => {
  const t = await setup((server) => {
    server.addDoc("main.tex", "Main\n");
    server.addDoc("sections/intro.tex", "Intro\n");
  });
  const sync = t.sync().start();
  try {
    await until(() => sync.state === "synced", "the first sync");
    t.server.hold = true;
    t.write("sections/intro.tex", "Safe local edit\n");
    await until(
      () => t.server.text("sections/intro.tex") === "Safe local edit\n",
      "the unacknowledged edit",
    );
    const outside = NodePath.join(NodePath.dirname(t.root), "outside");
    NodeFS.mkdirSync(outside);
    NodeFS.writeFileSync(NodePath.join(outside, "intro.tex"), "PRIVATE SECRET\n");
    NodeFS.renameSync(
      NodePath.join(t.root, "sections"),
      NodePath.join(NodePath.dirname(t.root), "saved-sections"),
    );
    NodeFS.symlinkSync(outside, NodePath.join(t.root, "sections"), "junction");
    t.server.release();
    await pause(2500);
    NodeAssert.equal(t.server.text("sections/intro.tex"), "Safe local edit\n");
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(outside, "intro.tex"), "utf8"),
      "PRIVATE SECRET\n",
    );
  } finally {
    await t.close(sync);
  }
});

test("remote edits pause immediately when Git starts merging", async () => {
  let merging = false;
  const t = await setup((server) => server.addDoc("main.tex", "Main\n"), { busy: () => merging });
  const sync = t.sync().start();
  try {
    await until(() => sync.state === "synced", "the first sync");
    merging = true;
    const conflict = "<<<<<<< HEAD\nMine\n=======\nTheirs\n>>>>>>> branch\n";
    t.write("main.tex", conflict);
    t.server.edit("main.tex", () => [{ p: 0, i: "Remote " }]);
    await until(() => sync.state === "paused", "the Git pause");
    NodeAssert.equal(t.read("main.tex"), conflict);
    NodeAssert.equal(t.server.text("main.tex"), "Remote Main\n");
    t.write("main.tex", "Main resolved\n");
    merging = false;
    sync.retry();
    await until(
      () =>
        t.server.text("main.tex") === "Remote Main resolved\n" &&
        t.read("main.tex") === "Remote Main resolved\n",
      "convergence after Git finishes",
    );
  } finally {
    await t.close(sync);
  }
});

test("a remote file arriving while the paper folder is missing cannot recreate it", async () => {
  const t = await setup((server) => {
    server.addDoc("main.tex", "Main\n");
    server.addDoc("intro.tex", "Intro\n");
  });
  const sync = t.sync().start();
  try {
    await until(() => sync.state === "synced", "the first sync");
    NodeFS.renameSync(t.root, `${t.root}-moved`);
    t.server.addDoc("new.tex", "New\n");
    await pause(2500);
    NodeAssert.equal(NodeFS.existsSync(t.root), false);
    NodeAssert.deepEqual(t.server.paths(), ["intro.tex", "main.tex", "new.tex"]);
    NodeAssert.ok(!t.server.requests.some((request) => request.startsWith("DELETE")));
    NodeFS.renameSync(`${t.root}-moved`, t.root);
    sync.retry();
    await until(
      () => t.read("new.tex") === "New\n" && sync.state === "synced",
      "recovery of the original folder",
    );
  } finally {
    await t.close(sync);
  }
});

test("Git starting during a remote edit preserves the pending remote text on resume", async () => {
  let merging = false;
  let armed = false;
  let mainTexPath = "";
  const wrappedFs = {
    ...nodeFileSystem,
    readFileSync(filePath: string) {
      const data = nodeFileSystem.readFileSync(filePath);
      if (armed && filePath === mainTexPath) {
        armed = false;
        queueMicrotask(() => {
          merging = true;
        });
      }
      return data;
    },
  };
  const t = await setup((server) => server.addDoc("main.tex", "Main text ends.\n"), {
    busy: () => merging,
    deps: { fs: wrappedFs },
  });
  mainTexPath = NodePath.join(t.root, "main.tex");
  const sync = t.sync().start();
  try {
    await until(() => sync.state === "synced", "the first sync");
    armed = true;
    t.write("main.tex", "Main text ends. local\n");
    t.server.edit("main.tex", () => [{ p: 0, i: "Remote " }]);
    await until(() => sync.state === "paused", "the pause during the read");
    NodeAssert.equal(t.read("main.tex"), "Main text ends. local\n");
    t.write("main.tex", "Main text ends. resolved\n");
    merging = false;
    sync.retry();
    await until(
      () =>
        sync.state === "synced" &&
        t.read("main.tex") === "Remote Main text ends. resolved\n" &&
        t.server.text("main.tex") === "Remote Main text ends. resolved\n",
      "both edits after resuming",
    );
  } finally {
    await t.close(sync);
  }
});

test.skipIf(skipPosixPermTests)("an unreadable subfolder is never treated as deleted", async () => {
  const t = await setup((server) => {
    server.addDoc("main.tex", "Main\n");
    server.addDoc("sections/intro.tex", "Intro\n");
  });
  const sync = t.sync().start();
  try {
    await until(() => sync.state === "synced", "the first sync");
    NodeFS.chmodSync(NodePath.join(t.root, "sections"), 0o000);
    await pause(2500);
    NodeAssert.deepEqual(t.server.paths(), ["main.tex", "sections/intro.tex"]);
    NodeAssert.ok(!t.server.requests.some((request) => request.startsWith("DELETE")));
  } finally {
    NodeFS.chmodSync(NodePath.join(t.root, "sections"), 0o755);
    await t.close(sync);
  }
});

test("a binary edited during a download is saved before the remote version replaces it", async () => {
  const t = await setup((server) => {
    server.addDoc("main.tex", "Main\n");
    server.addFile("fig.png", Buffer.from("original"));
  });
  let sync = t.sync().start();
  try {
    await until(() => sync.state === "synced", "the first sync");
    await sync.stop();
    t.server.addFile("fig.png", Buffer.from("remote replacement"));
    let changed = false;
    t.server.before = (method, route) => {
      if (!changed && method === "GET" && route.includes("/file/")) {
        changed = true;
        t.write("fig.png", "local edit during download");
      }
    };
    sync = t.sync().start();
    await until(() => changed && sync.state === "synced", "the downloaded file");
    NodeAssert.equal(t.read("fig.png"), "remote replacement");
    const conflict = sync.status("paper").conflicts.find((item) => item.path === "fig.png");
    NodeAssert.ok(conflict, "the competing local edit is saved");
    await sync.useMine(conflict.id);
    NodeAssert.equal(t.read("fig.png"), "local edit during download");
  } finally {
    await t.close(sync);
  }
});

test.skipIf(skipPosixPermTests)(
  "an unreadable binary stays on Overleaf when reconnecting",
  async () => {
    const t = await setup((server) => {
      server.addDoc("main.tex", "Main\n");
      server.addFile("fig.png", Buffer.from([1, 2, 3]));
    });
    let sync = t.sync().start();
    try {
      await until(() => sync.state === "synced", "the first sync");
      await sync.stop();
      NodeFS.chmodSync(NodePath.join(t.root, "fig.png"), 0o000);
      sync = t.sync().start();
      await until(
        () => sync.state === "synced" && sync.status("paper").skipped.includes("fig.png"),
        "the unreadable file set aside",
      );
      NodeAssert.deepEqual(t.server.paths(), ["fig.png", "main.tex"]);
      NodeAssert.ok(!t.server.requests.some((request) => request.startsWith("DELETE")));
    } finally {
      NodeFS.chmodSync(NodePath.join(t.root, "fig.png"), 0o644);
      await t.close(sync);
    }
  },
);

test("Use mine restores a text conflict after Overleaf clears the whole file", async () => {
  const t = await setup((server) => server.addDoc("main.tex", "original text"));
  let sync = t.sync().start();
  try {
    await until(() => sync.state === "synced", "the first sync");
    await sync.stop();
    t.write("main.tex", "local rewrite");
    t.server.edit("main.tex", (text) => [{ p: 0, d: text }]);
    sync = t.sync().start();
    await until(() => sync.state === "synced", "the conflict");
    NodeAssert.equal(t.read("main.tex"), "");
    const [conflict] = sync.status("paper").conflicts;
    NodeAssert.ok(conflict);
    await sync.useMine(conflict.id);
    await until(() => t.server.text("main.tex") === "local rewrite", "the restored text");
  } finally {
    await t.close(sync);
  }
});

test("a folder left with only build output deletes nothing on Overleaf when Papilot starts", async () => {
  const t = await setup((server) => {
    server.addDoc("main.tex", "Main\n");
    server.addDoc("sections/intro.tex", "Intro\n");
    server.addFile("fig.png", Buffer.from([1, 2, 3]));
  });
  let sync = t.sync().start();
  await until(() => sync.state === "synced", "the first sync");
  await sync.stop();
  for (const file of ["main.tex", "sections/intro.tex", "fig.png"]) {
    NodeFS.rmSync(NodePath.join(t.root, file));
  }
  t.write("main.pdf", "%PDF");
  t.write("main.log", "log");
  t.write("main.aux", "aux");
  sync = t.sync().start();
  await until(() => sync.state === "paused", "the pause");
  await pause(2000);
  NodeAssert.deepEqual(t.server.paths(), ["fig.png", "main.tex", "sections/intro.tex"]);
  NodeAssert.ok(!t.server.requests.some((request) => request.startsWith("DELETE")));
  await t.close(sync);
});

test("renaming the folder that holds the paper moves the files on Overleaf, keeping their history", async () => {
  const t = await setup((server) => {
    server.addDoc("paper/main.tex", "Main\n");
    server.addDoc("paper/intro.tex", "Intro\n");
    server.addFile("paper/fig.png", Buffer.from([1, 2, 3]));
  });
  const sync = t.sync().start();
  await until(() => sync.state === "synced", "the first sync");
  const ids = ["paper/main.tex", "paper/intro.tex", "paper/fig.png"].map(
    (file) => t.server.byPath(file)!.entity.id,
  );
  NodeFS.renameSync(NodePath.join(t.root, "paper"), NodePath.join(t.root, "manuscript"));
  await until(
    () => t.server.paths().join() === "manuscript/fig.png,manuscript/intro.tex,manuscript/main.tex",
    "the moves",
  );
  NodeAssert.deepEqual(
    ["manuscript/main.tex", "manuscript/intro.tex", "manuscript/fig.png"].map(
      (file) => t.server.byPath(file)!.entity.id,
    ),
    ids,
  );
  NodeAssert.ok(
    !t.server.requests.some(
      (request) => request.startsWith("DELETE") || request.includes("/upload"),
    ),
  );
  await t.close(sync);
});

test("a coauthor renaming a file onto a local file Papilot does not sync never uploads that file", async () => {
  const t = await setup(
    (server) => {
      server.addDoc("main.tex", "Main\n");
      server.addDoc("draft.tex", "Coauthor draft\n");
    },
    { ignored: ["notes.tex"] },
  );
  const sync = t.sync().start();
  await until(() => sync.state === "synced", "the first sync");
  t.write("notes.tex", "PRIVATE: my reviewer notes\n");
  await pause(1500);
  t.server.rename("draft.tex", "notes.tex");
  await until(
    () => sync.status("paper").skipped.includes("notes.tex"),
    "the git-ignored destination excluded",
  );
  await pause(2500);
  NodeAssert.equal(t.read("notes.tex"), "PRIVATE: my reviewer notes\n");
  NodeAssert.equal(t.server.text("notes.tex"), "Coauthor draft\n");
  NodeAssert.deepEqual(t.server.paths(), ["main.tex", "notes.tex"]);
  NodeAssert.ok(
    sync.status("paper").conflicts.some((conflict) => conflict.path === "draft.tex"),
    "the displaced tracked file is backed up",
  );
  await t.close(sync);
});

test.skipIf(skipPosixPermTests)(
  "a file whose merge cannot be written is set aside without undoing the coauthor’s edit",
  async () => {
    const t = await setup((server) => {
      server.addDoc("main.tex", "one\ntwo\nthree\n");
    });
    let sync = t.sync().start();
    await until(() => sync.state === "synced", "the first sync");
    await sync.stop();
    t.server.forgetUpdates();
    t.server.edit("main.tex", (doc) => [{ p: doc.length, i: "coauthor four\n" }]);
    t.write("main.tex", "ONE\ntwo\nthree\n");
    NodeFS.chmodSync(t.root, 0o555);
    try {
      sync = t.sync().start();
      await until(
        () => sync.state === "synced" && sync.status("paper").skipped.includes("main.tex"),
        "the file set aside",
      );
      await pause(2500);
      NodeAssert.equal(t.server.text("main.tex"), "one\ntwo\nthree\ncoauthor four\n");
    } finally {
      NodeFS.chmodSync(t.root, 0o755);
    }
    await t.close(sync);
  },
);

test("a burst of coauthor edits reaches the file at once", async () => {
  const t = await setup((server) => {
    server.addDoc("main.tex", "start\n");
  });
  const sync = t.sync().start();
  await until(() => sync.state === "synced", "the first sync");
  for (let i = 0; i < 60; i++) t.server.edit("main.tex", insert("start", ` ${i}`));
  const elapsed = startTimer();
  await until(
    () => t.read("main.tex") === t.server.text("main.tex"),
    "the burst in the file",
    8000,
  );
  const ms = elapsed();
  NodeAssert.ok(ms < 3000, `the burst took ${ms} ms`);
  await t.close(sync);
});

test("live folder creation rejects ignored and unsafe names so a rename cannot pull .git into sync", async () => {
  const t = await setup((server) => {
    server.addDoc("main.tex", "Main\n");
  });
  t.write(".git/config", "SECRET_GIT_CONFIG\n");
  const sync = t.sync().start();
  try {
    await until(() => sync.state === "synced", "the first sync");
    const ignoredFolderId = "a".repeat(24);
    t.server.broadcast("reciveNewFolder", [
      t.server.root.id,
      { _id: ignoredFolderId, name: ".git", docs: [], fileRefs: [], folders: [] },
    ]);
    await until(() => sync.status("paper").skipped.includes(".git"), "ignored folder skipped");
    t.server.broadcast("reciveEntityRename", [ignoredFolderId, "exfil"]);
    const unsafeFolderId = "b".repeat(24);
    t.server.broadcast("reciveNewFolder", [
      t.server.root.id,
      { _id: unsafeFolderId, name: "../escape", docs: [], fileRefs: [], folders: [] },
    ]);
    await until(() => sync.status("paper").skipped.includes("../escape"), "unsafe folder skipped");
    await pause(2000);
    NodeAssert.equal(t.read(".git/config"), "SECRET_GIT_CONFIG\n");
    NodeAssert.equal(NodeFS.existsSync(NodePath.join(t.root, "exfil")), false);
    NodeAssert.deepEqual(t.server.paths(), ["main.tex"]);
  } finally {
    await t.close(sync);
  }
});

test("write refuses a parent directory replaced by a symlink between validation and write or rename", () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-write-race-"));
  const root = NodePath.join(dir, "paper");
  const outside = NodePath.join(dir, "outside");
  NodeFS.mkdirSync(NodePath.join(root, "sections"), { recursive: true });
  NodeFS.mkdirSync(outside, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(outside, "intro.tex"), "OUTSIDE SECRET\n");
  try {
    // Case 1: parent swapped right after mkdirSync, before writeFileSync.
    let swappedBeforeWrite = false;
    const swapOnMkdirFs: OverleafFileSystem = {
      ...nodeFileSystem,
      mkdirSync(dirPath, options) {
        nodeFileSystem.mkdirSync(dirPath, options);
        if (!swappedBeforeWrite && dirPath === NodePath.join(root, "sections")) {
          swappedBeforeWrite = true;
          NodeFS.rmSync(dirPath, { recursive: true, force: true });
          NodeFS.symlinkSync(outside, dirPath, "junction");
        }
      },
    };
    NodeAssert.throws(
      () => writeSafe(root, "sections/intro.tex", "OVERWRITTEN\n", swapOnMkdirFs),
      /Invalid file path/,
    );
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(outside, "intro.tex"), "utf8"),
      "OUTSIDE SECRET\n",
    );
    NodeAssert.deepEqual(NodeFS.readdirSync(outside), ["intro.tex"]);

    // Restore real directory for Case 2: parent swapped right after writeFileSync, before renameSync.
    NodeFS.rmSync(NodePath.join(root, "sections"), { force: true });
    NodeFS.mkdirSync(NodePath.join(root, "sections"), { recursive: true });
    let swappedBeforeRename = false;
    let seenWriteFlags: number | string | undefined;
    const swapOnWriteFs: OverleafFileSystem = {
      ...nodeFileSystem,
      writeFileSync(filePath, data, options) {
        if (filePath.includes(".papilot")) seenWriteFlags = options?.flag;
        nodeFileSystem.writeFileSync(filePath, data, options);
        if (!swappedBeforeRename && filePath.includes(".papilot")) {
          swappedBeforeRename = true;
          const parent = NodePath.join(root, "sections");
          NodeFS.rmSync(parent, { recursive: true, force: true });
          NodeFS.symlinkSync(outside, parent, "junction");
        }
      },
    };
    NodeAssert.throws(
      () => writeSafe(root, "sections/intro.tex", "OVERWRITTEN\n", swapOnWriteFs),
      /Invalid file path/,
    );
    NodeAssert.equal(
      seenWriteFlags,
      TEMP_FILE_WRITE_FLAGS,
      "temp file creation uses O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW",
    );
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(outside, "intro.tex"), "utf8"),
      "OUTSIDE SECRET\n",
    );
    NodeAssert.deepEqual(NodeFS.readdirSync(outside), ["intro.tex"]);

    // Case 3: ancestor swapped during renameSync so final realpath escapes root -> removed and rejected.
    NodeFS.rmSync(NodePath.join(root, "sections"), { force: true });
    NodeFS.mkdirSync(NodePath.join(root, "sections"), { recursive: true });
    const escapedTarget = NodePath.join(outside, "escaped.tex");
    const swapDuringRenameFs: OverleafFileSystem = {
      ...nodeFileSystem,
      renameSync(fromPath, toPath) {
        nodeFileSystem.renameSync(fromPath, escapedTarget);
        const parent = NodePath.join(root, "sections");
        NodeFS.rmSync(parent, { recursive: true, force: true });
        NodeFS.symlinkSync(outside, parent, "junction");
        void toPath;
      },
    };
    NodeAssert.throws(
      () => writeSafe(root, "sections/escaped.tex", "REDIRECTED\n", swapDuringRenameFs),
      /Invalid file path/,
    );
    NodeAssert.equal(
      NodeFS.existsSync(escapedTarget),
      false,
      "post-rename containment check removes a redirected file outside root",
    );

    // Case 3b: ancestor swapped onto an unrelated existing file (different inode) -> preserved, still fails.
    NodeFS.rmSync(NodePath.join(root, "sections"), { force: true });
    NodeFS.mkdirSync(NodePath.join(root, "sections"), { recursive: true });
    const unrelatedVictim = NodePath.join(outside, "victim.tex");
    NodeFS.writeFileSync(unrelatedVictim, "UNRELATED VICTIM\n");
    const swapOntoUnrelatedFs: OverleafFileSystem = {
      ...nodeFileSystem,
      renameSync(fromPath, toPath) {
        NodeFS.rmSync(fromPath, { force: true });
        const parent = NodePath.join(root, "sections");
        NodeFS.rmSync(parent, { recursive: true, force: true });
        NodeFS.symlinkSync(outside, parent, "junction");
        void toPath;
      },
    };
    NodeAssert.throws(
      () => writeSafe(root, "sections/victim.tex", "REDIRECTED\n", swapOntoUnrelatedFs),
      /Invalid file path/,
    );
    NodeAssert.equal(
      NodeFS.readFileSync(unrelatedVictim, "utf8"),
      "UNRELATED VICTIM\n",
      "post-rename containment check never deletes an unrelated swapped-in file",
    );

    // Case 4: partial write throwing ENOSPC cleans up the temp file instead of leaking it.
    NodeFS.rmSync(NodePath.join(root, "sections"), { force: true });
    NodeFS.mkdirSync(NodePath.join(root, "sections"), { recursive: true });
    const enospcFs: OverleafFileSystem = {
      ...nodeFileSystem,
      writeFileSync(filePath, _data, options) {
        nodeFileSystem.writeFileSync(filePath, "partial", options);
        throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
      },
    };
    NodeAssert.throws(
      () => writeSafe(root, "sections/new.tex", "FULL CONTENT\n", enospcFs),
      (error: NodeJS.ErrnoException) => error.code === "ENOSPC",
    );
    NodeAssert.deepEqual(
      NodeFS.readdirSync(NodePath.join(root, "sections")),
      [],
      "partial ENOSPC temp file is cleaned up",
    );
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

test("remote directory rename checks git-ignore at destination, leaves unsafe untracked/symlink children with a warning, and keeps skipped paths excluded across restart", async () => {
  const warnings: unknown[][] = [];
  const t = await setup(
    (server) => {
      server.addDoc("main.tex", "Main\n");
      server.addDoc("draft/a.tex", "Tracked ignored dest\n");
      server.addDoc("draft/other.tex", "Other tracked\n");
      server.addDoc("notes/keep.tex", "Safe whole-dir move\n");
    },
    {
      ignored: ["draft/private.tex", "published/a.tex"],
      deps: {
        logger: {
          warn: (...args) => warnings.push(args),
        },
      },
    },
  );
  let sync = t.sync().start();
  try {
    await until(() => sync.state === "synced", "the first sync");
    const outside = NodePath.join(NodePath.dirname(t.root), "outside-dir");
    NodeFS.mkdirSync(outside);
    NodeFS.writeFileSync(NodePath.join(outside, "secret.txt"), "OUTSIDE\n");
    t.write("draft/private.tex", "FOLDER-IGNORED SECRET\n");
    t.write("draft/build.aux", "AUX OUTPUT\n");
    t.write("notes/build.aux", "SAFE AUX\n");
    NodeFS.symlinkSync(outside, NodePath.join(t.root, "draft/ext"), "junction");
    await pause(1200);
    // Remote folder rename checks git-ignore at destination (published/a.tex), moves non-excluded tracked files,
    // and leaves untracked/symlinked entries in draft/ with a warning.
    t.server.rename("draft", "published");
    await until(
      () =>
        t.read("published/other.tex") === "Other tracked\n" &&
        sync.status("paper").skipped.includes("published/a.tex"),
      "tracked non-excluded child relocated and git-ignored destination skipped",
    );
    await pause(1500);
    NodeAssert.equal(t.read("published/a.tex"), undefined);
    NodeAssert.equal(t.read("draft/private.tex"), "FOLDER-IGNORED SECRET\n");
    NodeAssert.equal(t.read("published/private.tex"), undefined);
    NodeAssert.equal(t.read("draft/build.aux"), "AUX OUTPUT\n");
    NodeAssert.equal(t.read("published/build.aux"), undefined);
    NodeAssert.equal(NodeFS.lstatSync(NodePath.join(t.root, "draft/ext")).isSymbolicLink(), true);
    NodeAssert.equal(NodeFS.existsSync(NodePath.join(t.root, "published/ext")), false);
    NodeAssert.ok(warnings.length > 0, "logs a warning when untracked/symlink entries stay behind");

    // Untracked local files (including build outputs) are never moved by a remote folder rename.
    t.server.rename("notes", "archive");
    await until(
      () => t.read("archive/keep.tex") === "Safe whole-dir move\n",
      "tracked child relocated without moving untracked build output",
    );
    NodeAssert.equal(t.read("notes/build.aux"), "SAFE AUX\n");
    NodeAssert.equal(t.read("archive/build.aux"), undefined);
    NodeAssert.ok(!t.server.paths().includes("archive/build.aux"));

    // Renaming a tracked file to a localOnly secret name stops syncing it rather than writing/syncing it.
    t.server.rename("published/other.tex", "secret.key");
    await until(
      () => sync.status("paper").skipped.includes("published/secret.key"),
      "localOnly rename destination skipped",
    );
    NodeAssert.equal(t.read("published/secret.key"), undefined);

    // Restarting sync must keep both the secret.key and git-ignored destination excluded (never downloaded).
    await sync.stop();
    sync = t.sync().start();
    await until(() => sync.state === "synced", "reconcile after restart");
    await pause(1500);
    NodeAssert.equal(t.read("published/secret.key"), undefined);
    NodeAssert.equal(t.read("published/a.tex"), undefined);
    NodeAssert.ok(sync.status("paper").skipped.includes("published/secret.key"));
    NodeAssert.ok(sync.status("paper").skipped.includes("published/a.tex"));
  } finally {
    await t.close(sync);
  }
});

test("case-only folder rename leaves symlink and directory untouched without reverting remote casing", async () => {
  const t = await setup((server) => {
    server.addDoc("main.tex", "Main\n");
    server.addDoc("chap/a.tex", "Chapter A\n");
  });
  let sync = t.sync().start();
  try {
    await until(() => sync.state === "synced", "the first sync");
    const outside = NodePath.join(NodePath.dirname(t.root), "outside-case");
    NodeFS.mkdirSync(outside);
    NodeFS.writeFileSync(NodePath.join(outside, "secret.txt"), "OUTSIDE\n");
    NodeFS.symlinkSync(outside, NodePath.join(t.root, "chap/ext"), "junction");
    await sync.quiesce();
    t.server.rename("chap", "Chap");
    await sync.quiesce(3);
    NodeAssert.ok(
      NodeFS.readdirSync(t.root).includes("chap"),
      "exact directory-entry spelling 'chap' must remain intact when symlink is present",
    );
    NodeAssert.equal(NodeFS.lstatSync(NodePath.join(t.root, "chap/ext")).isSymbolicLink(), true);
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(outside, "secret.txt"), "utf8"),
      "OUTSIDE\n",
    );
    NodeAssert.deepEqual(t.server.paths(), ["Chap/a.tex", "main.tex"]);
    await sync.stop();
    sync = t.sync().start();
    await until(() => sync.state === "synced", "reconcile after case-only folder rename");
    await sync.quiesce(2);
    NodeAssert.deepEqual(t.server.paths(), ["Chap/a.tex", "main.tex"]);
    NodeAssert.ok(
      NodeFS.readdirSync(t.root).includes("chap"),
      "exact directory-entry spelling 'chap' stays untouched across restart",
    );

    // Hardlink-only moveNoClobber refuses case-only renames without falling back to renameSync.
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-case-move-"));
    try {
      NodeFS.mkdirSync(NodePath.join(dir, "sub"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(dir, "sub/only.tex"), "Only\n");
      NodeAssert.throws(
        () => moveNoClobber(dir, "sub/only.tex", "Sub/only.tex"),
        (err: unknown) => err instanceof Error && err.name === "MoveUnsupportedError",
      );
      NodeAssert.deepEqual(NodeFS.readdirSync(dir), ["sub"]);
      NodeAssert.equal(NodeFS.readFileSync(NodePath.join(dir, "sub/only.tex"), "utf8"), "Only\n");
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  } finally {
    await t.close(sync);
  }
});

test("remote directory rename evaluates untracked local siblings before moving tracked PDFs", async () => {
  const t = await setup(
    (server) => {
      server.addDoc("main.tex", "Main\n");
      server.addFile("draft/paper.pdf", Buffer.from("%PDF-orig"));
    },
    {
      ignored: ["draft/paper.tex", "published/paper.tex"],
    },
  );
  let sync = t.sync().start();
  try {
    await until(() => sync.state === "synced", "the first sync");
    t.write("draft/paper.tex", "\\documentclass{article}\n");
    await pause(1200);
    t.server.rename("draft", "published");
    await until(
      () => sync.status("paper").skipped.includes("published/paper.pdf"),
      "tracked PDF excluded due to projected local TeX sibling",
    );
    NodeAssert.equal(t.read("draft/paper.tex"), "\\documentclass{article}\n");
    NodeAssert.equal(t.read("published/paper.tex"), undefined);
    // Writing rebuilt bytes to published/paper.pdf locally must never upload to Overleaf.
    t.write("published/paper.pdf", Buffer.from("%PDF-rebuilt"));
    await pause(2000);
    const pdfBeforeRestart = t.server.byPath("published/paper.pdf")?.entity;
    NodeAssert.equal(
      pdfBeforeRestart?.kind === "file" ? pdfBeforeRestart.data.toString("utf8") : undefined,
      "%PDF-orig",
    );
    await sync.stop();
    sync = t.sync().start();
    await until(() => sync.state === "synced", "reconcile after restart");
    await pause(1200);
    NodeAssert.ok(sync.status("paper").skipped.includes("published/paper.pdf"));
    const pdfAfterRestart = t.server.byPath("published/paper.pdf")?.entity;
    NodeAssert.equal(
      pdfAfterRestart?.kind === "file" ? pdfAfterRestart.data.toString("utf8") : undefined,
      "%PDF-orig",
    );
  } finally {
    await t.close(sync);
  }
});

test("live file rename into a git-ignored path is excluded, omitted from base, and stays skipped across restart", async () => {
  const t = await setup(
    (server) => {
      server.addDoc("main.tex", "Main\n");
      server.addDoc("draft.tex", "Draft body\n");
    },
    { ignored: ["private.tex"] },
  );
  let sync = t.sync().start();
  try {
    await until(() => sync.state === "synced", "the first sync");
    t.server.rename("draft.tex", "private.tex");
    await until(
      () => sync.status("paper").skipped.includes("private.tex"),
      "direct git-ignored file rename excluded",
    );
    NodeAssert.equal(t.read("private.tex"), undefined);
    NodeAssert.equal(t.read("draft.tex"), undefined);
    await sync.stop();
    const savedBase = t.store.base(t.link.id);
    NodeAssert.equal(
      "private.tex" in savedBase ||
        Object.values(savedBase).some((entry) => entry.path === "private.tex"),
      false,
      "excluded rename destination is never recorded in base",
    );
    sync = t.sync().start();
    await until(() => sync.state === "synced", "reconcile after restart");
    await pause(1500);
    NodeAssert.equal(t.read("private.tex"), undefined);
    NodeAssert.ok(sync.status("paper").skipped.includes("private.tex"));
  } finally {
    await t.close(sync);
  }
});

test("fresh project skips local-only build PDF alongside its TeX source while downloading standalone figure PDF", async () => {
  const t = await setup((server) => {
    server.addDoc("main.tex", "Main\n");
    server.addFile("main.pdf", Buffer.from("%PDF-remote"));
    server.addFile("figures/diagram.pdf", Buffer.from("%PDF-figure"));
  });
  const sync = t.sync().start();
  try {
    await until(() => sync.state === "synced", "initial fresh sync");
    NodeAssert.equal(t.read("main.tex"), "Main\n");
    NodeAssert.equal(
      t.read("main.pdf"),
      undefined,
      "local-only main.pdf must not be downloaded before or during reconcile",
    );
    NodeAssert.equal(t.read("figures/diagram.pdf"), "%PDF-figure");
  } finally {
    await t.close(sync);
  }
});

test("moving a tracked doc into a skipped folder unbinds local path so edits or deletes never touch Overleaf", async () => {
  const t = await setup((server) => {
    server.addDoc("main.tex", "Main\n");
    server.addDoc("draft.tex", "Original remote draft\n");
  });
  const sync = t.sync().start();
  try {
    await until(() => sync.state === "synced", "the first sync");
    t.server.move("draft.tex", ".private");
    await until(
      () =>
        t.read("draft.tex") === undefined &&
        sync.status("paper").skipped.includes(".private/draft.tex"),
      "move into skipped folder unbinds local draft.tex",
    );
    // Recreating, editing, and deleting local draft.tex must never mutate or delete .private/draft.tex.
    t.write("draft.tex", "Unrelated local rewrite\n");
    await pause(1500);
    NodeAssert.equal(t.server.text(".private/draft.tex"), "Original remote draft\n");
    NodeFS.rmSync(NodePath.join(t.root, "draft.tex"));
    await pause(2600);
    NodeAssert.ok(t.server.paths().includes(".private/draft.tex"));
    NodeAssert.equal(t.server.text(".private/draft.tex"), "Original remote draft\n");
  } finally {
    await t.close(sync);
  }
});

test("rebuilding a local PDF never overwrites or deletes the remote PDF online or across restart", async () => {
  const t = await setup((server) => {
    server.addDoc("main.tex", "Main\n");
    server.addFile("main.pdf", Buffer.from("%PDF-remote"));
  });
  let sync = t.sync().start();
  try {
    await until(() => sync.state === "synced", "initial fresh sync");
    NodeAssert.equal(t.read("main.pdf"), undefined);
    // Building main.pdf locally must never upload to Overleaf during live polling.
    t.write("main.pdf", Buffer.from("%PDF-rebuilt"));
    await pause(2500);
    NodeAssert.equal(t.server.text("main.pdf"), "%PDF-remote");
    NodeAssert.equal(t.read("main.pdf"), "%PDF-rebuilt");
    // Restarting must also keep both local and remote PDFs untouched.
    await sync.stop();
    sync = t.sync().start();
    await until(() => sync.state === "synced", "reconcile after local PDF rebuild");
    await pause(1500);
    NodeAssert.equal(t.server.text("main.pdf"), "%PDF-remote");
    NodeAssert.equal(t.read("main.pdf"), "%PDF-rebuilt");
  } finally {
    await t.close(sync);
  }
});

test("cold restart after offline remote rename onto a git-ignored local file preserves the local file", async () => {
  const t = await setup(
    (server) => {
      server.addDoc("main.tex", "Main\n");
      server.addDoc("draft.tex", "Remote draft\n");
    },
    { ignored: ["private.tex"] },
  );
  let sync = t.sync().start();
  try {
    await until(() => sync.state === "synced", "the first sync");
    await sync.stop();
    t.write("private.tex", "LOCAL PRIVATE SECRET\n");
    t.server.rename("draft.tex", "private.tex");
    sync = t.sync().start();
    await until(() => sync.state === "synced", "cold restart reconcile");
    await pause(1500);
    NodeAssert.equal(t.read("private.tex"), "LOCAL PRIVATE SECRET\n");
    NodeAssert.equal(t.server.text("private.tex"), "Remote draft\n");
    NodeAssert.ok(sync.status("paper").skipped.includes("private.tex"));
  } finally {
    await t.close(sync);
  }
});

test("remote directory rename never moves an untracked ignored local file even when ignored under both prefixes", async () => {
  const t = await setup(
    (server) => {
      server.addDoc("main.tex", "Main\n");
      server.addDoc("draft/a.tex", "Tracked A\n");
    },
    { ignored: ["draft/private.txt", "pub/private.txt"] },
  );
  const sync = t.sync().start();
  try {
    await until(() => sync.state === "synced", "the first sync");
    t.write("draft/private.txt", "KEEP IN DRAFT\n");
    await pause(1200);
    t.server.rename("draft", "pub");
    await until(() => t.read("pub/a.tex") === "Tracked A\n", "tracked child relocated");
    await pause(1200);
    NodeAssert.equal(t.read("draft/private.txt"), "KEEP IN DRAFT\n");
    NodeAssert.equal(t.read("pub/private.txt"), undefined);
  } finally {
    await t.close(sync);
  }
});

test("deleting an excluded remote doc, removing the ignore rule, and creating a new doc at that path resumes sync", async () => {
  const ignoredSet = new Set(["private.tex"]);
  const t = await setup(
    (server) => {
      server.addDoc("main.tex", "Main\n");
      server.addDoc("draft.tex", "Old remote draft\n");
    },
    { ignored: ignoredSet },
  );
  let sync = t.sync().start();
  try {
    await until(() => sync.state === "synced", "the first sync");
    t.server.rename("draft.tex", "private.tex");
    await until(
      () => sync.status("paper").skipped.includes("private.tex"),
      "initial rename excluded",
    );
    await sync.stop();
    t.server.remove("private.tex");
    ignoredSet.delete("private.tex");
    t.server.addDoc("private.tex", "Fresh unignored doc\n");
    sync = t.sync().start();
    await until(
      () => sync.state === "synced" && t.read("private.tex") === "Fresh unignored doc\n",
      "new doc at former excluded path syncs",
    );
    NodeAssert.ok(!sync.status("paper").skipped.includes("private.tex"));
  } finally {
    await t.close(sync);
  }
});

test("sticky exclusions: renaming an excluded doc to an allowed path stays excluded until explicit syncExcluded", async () => {
  const t = await setup(
    (server) => {
      server.addDoc("main.tex", "Main\n");
      server.addDoc("draft.tex", "Round-trip body\n");
    },
    { ignored: ["private.tex"] },
  );
  const sync = t.sync().start();
  try {
    await until(() => sync.state === "synced", "the first sync");
    t.server.rename("draft.tex", "private.tex");
    await until(
      () =>
        t.read("draft.tex") === undefined && sync.status("paper").skipped.includes("private.tex"),
      "excluded on move to ignored path",
    );
    t.server.rename("private.tex", "public.tex");
    await sync.quiesce(2);
    // Sticky exclusion: remote rename never releases an exclusion implicitly.
    NodeAssert.equal(t.read("public.tex"), undefined);
    NodeAssert.ok(sync.status("paper").skipped.includes("public.tex"));
    NodeAssert.ok(sync.status("paper").skipped.includes("private.tex"));
    // Explicit user action releases public.tex while private.tex stays excluded.
    await sync.syncExcluded("public.tex");
    await sync.quiesce();
    NodeAssert.equal(t.read("public.tex"), "Round-trip body\n");
    NodeAssert.ok(!sync.status("paper").skipped.includes("public.tex"));
    t.write("public.tex", "Edited after explicit release\n");
    await until(
      () => t.server.text("public.tex") === "Edited after explicit release\n",
      "local edit synced after explicit release",
    );
  } finally {
    await t.close(sync);
  }
});

test("OverleafPersistence requires entity-ID-keyed excluded and saveExcluded", async () => {
  const t = await setup(
    (server) => {
      server.addDoc("main.tex", "Main\n");
      server.addDoc("draft.tex", "Draft\n");
    },
    { ignored: ["private.tex"] },
  );
  const draftId = t.server.byPath("draft.tex")!.entity.id;
  const sync = t.sync().start();
  try {
    await until(() => sync.state === "synced", "the first sync");
    t.server.rename("draft.tex", "private.tex");
    await until(() => sync.status("paper").skipped.includes("private.tex"), "exclusion persisted");
    // Verify exclusion is persisted as an object keyed by entity ID (not a path array).
    const persisted = t.store.excluded(t.link.id);
    NodeAssert.equal(Array.isArray(persisted), false);
    NodeAssert.equal(persisted[draftId]?.path, "private.tex");
    NodeAssert.equal(persisted[draftId]?.mode, "skip-remote-only");
  } finally {
    await t.close(sync);
  }
});

test("offline hash-based rename detection skips git-ignored and localOnly destinations", async () => {
  const t = await setup(
    (server) => {
      server.addDoc("main.tex", "Main\n");
      server.addDoc("draft.tex", "Draft body\n");
      server.addDoc("extra.tex", "Extra body\n");
    },
    { ignored: ["private/draft.tex"] },
  );
  let sync = t.sync().start();
  try {
    await until(() => sync.state === "synced", "the first sync");
    await sync.stop();
    // Move draft.tex to a git-ignored path and extra.tex to a localOnly secret path while offline.
    NodeFS.mkdirSync(NodePath.join(t.root, "private"), { recursive: true });
    NodeFS.renameSync(
      NodePath.join(t.root, "draft.tex"),
      NodePath.join(t.root, "private/draft.tex"),
    );
    NodeFS.renameSync(NodePath.join(t.root, "extra.tex"), NodePath.join(t.root, "secret.key"));
    sync = t.sync().start();
    await until(() => sync.state === "synced", "reconcile after offline moves");
    await pause(1500);
    NodeAssert.equal(t.read("private/draft.tex"), "Draft body\n");
    NodeAssert.equal(t.read("secret.key"), "Extra body\n");
    NodeAssert.deepEqual(t.server.paths(), ["main.tex"]);
    NodeAssert.ok(
      !t.server.requests.some(
        (request) => request.endsWith("/rename") || request.endsWith("/move"),
      ),
      "excluded destinations are never paired as remote renames",
    );
  } finally {
    await t.close(sync);
  }
});

test("cold restart never applies an offline local delete to a different remote doc renamed onto that path", async () => {
  const t = await setup((server) => {
    server.addDoc("main.tex", "Main\n");
    server.addDoc("a.tex", "Identical text\n");
    server.addDoc("b.tex", "Identical text\n");
  });
  const idB = t.server.byPath("b.tex")!.entity.id;
  let sync = t.sync().start();
  try {
    await until(() => sync.state === "synced", "initial sync");
    await sync.stop();
    // Offline: delete local a.tex; remote deletes a.tex and renames b.tex -> a.tex.
    NodeFS.rmSync(NodePath.join(t.root, "a.tex"));
    t.server.remove("a.tex");
    t.server.rename("b.tex", "a.tex");
    sync = t.sync().start();
    await until(() => sync.state === "synced", "cold restart reconcile");
    await pause(1200);
    NodeAssert.equal(t.server.byId(idB)?.path, "a.tex");
    NodeAssert.equal(t.server.text("a.tex"), "Identical text\n");
    NodeAssert.equal(t.read("a.tex"), "Identical text\n");
    NodeAssert.equal(t.read("b.tex"), undefined);
    NodeAssert.ok(
      !t.server.operations.some((op) => op.op === "delete" && op.id === idB),
      "b.tex entity must never be deleted on Overleaf",
    );
  } finally {
    await t.close(sync);
  }
});

test("case-only directory rename with an untracked ignored child never moves or uploads that child", async () => {
  const t = await setup(
    (server) => {
      server.addDoc("main.tex", "Main\n");
      server.addDoc("chap/a.tex", "Chapter A\n");
    },
    { ignored: ["chap/private.txt"] },
  );
  const sync = t.sync().start();
  try {
    await until(() => sync.state === "synced", "initial sync");
    t.write("chap/private.txt", "TOP SECRET\n");
    await pause(1200);
    t.server.rename("chap", "Chap");
    await pause(2600);
    NodeAssert.ok(
      !t.server.paths().some((file) => file.toLowerCase().endsWith("private.txt")),
      "ignored child must never be uploaded under the renamed casing",
    );
    NodeAssert.ok(
      !t.server.operations.some(
        (op) => op.op === "upload" && op.path.toLowerCase().endsWith("private.txt"),
      ),
      "no upload operation may target private.txt",
    );
    NodeAssert.equal(t.read("chap/private.txt"), "TOP SECRET\n");
    const rootEntries = NodeFS.readdirSync(t.root);
    NodeAssert.ok(
      rootEntries.includes("chap"),
      "directory holding chap/private.txt must remain lowercase chap",
    );
  } finally {
    await t.close(sync);
  }
});

test("rebuilding a local PDF whose TeX source is git-ignored remotely never uploads to Overleaf", async () => {
  const t = await setup(
    (server) => {
      server.addDoc("main.tex", "Main\n");
      server.addDoc("paper.tex", "Ignored TeX source\n");
      server.addFile("paper.pdf", Buffer.from("%PDF-remote"));
      server.rootDoc = "paper.tex";
    },
    { ignored: ["paper.tex"] },
  );
  const sync = t.sync().start();
  try {
    await until(() => sync.state === "synced", "initial sync");
    NodeAssert.equal(t.read("paper.tex"), undefined);
    NodeAssert.equal(t.read("paper.pdf"), undefined);
    t.write("paper.pdf", Buffer.from("%PDF-rebuilt-locally"));
    await pause(2500);
    NodeAssert.equal(t.server.text("paper.pdf"), "%PDF-remote");
    NodeAssert.equal(t.read("paper.pdf"), "%PDF-rebuilt-locally");
    NodeAssert.ok(
      !t.server.operations.some((op) => op.op === "upload" && op.path === "paper.pdf"),
      "local PDF rebuild must never upload when remote TeX source exists",
    );
  } finally {
    await t.close(sync);
  }
});

test("coauthor edit to a tracked text build output like main.bbl never flushes locally rebuilt output back to Overleaf", async () => {
  const t = await setup((server) => {
    server.addDoc("main.tex", "Main\n");
    server.addDoc("main.bbl", "remote-bbl-v0\n");
  });
  const sync = t.sync().start();
  try {
    await until(() => sync.state === "synced", "initial sync");
    NodeAssert.equal(t.read("main.bbl"), undefined);
    t.write("main.bbl", "LOCAL-REBUILT-BBL\n");
    await pause(1500);
    t.server.edit("main.bbl", insert("remote-bbl-v0", " + coauthor"));
    await pause(1500);
    NodeAssert.equal(t.server.text("main.bbl"), "remote-bbl-v0 + coauthor\n");
    NodeAssert.equal(t.read("main.bbl"), "LOCAL-REBUILT-BBL\n");
    NodeAssert.ok(
      !t.server.operations.some(
        (op) => (op.op === "ot" || op.op === "upload") && op.path === "main.bbl",
      ),
      "local-output text doc must never flush edits back to Overleaf",
    );
  } finally {
    await t.close(sync);
  }
});

test("adding an ignore rule to an already-synced file unbinds it on the next poll without deleting or uploading local edits", async () => {
  const ignoredSet = new Set<string>();
  const t = await setup(
    (server) => {
      server.addDoc("main.tex", "Main\n");
      server.addDoc("notes.tex", "Initial synced notes\n");
    },
    { ignored: ignoredSet },
  );
  const sync = t.sync().start();
  try {
    await until(() => sync.state === "synced", "initial sync");
    NodeAssert.equal(t.read("notes.tex"), "Initial synced notes\n");
    const opsBeforeIgnore = t.server.operations.length;
    ignoredSet.add("notes.tex");
    t.write("notes.tex", "LOCAL SECRET AFTER IGNORE\n");
    await pause(2500);
    NodeAssert.equal(t.server.text("notes.tex"), "Initial synced notes\n");
    NodeAssert.equal(t.read("notes.tex"), "LOCAL SECRET AFTER IGNORE\n");
    NodeAssert.ok(sync.status("paper").skipped.includes("notes.tex"));
    const opsAfterIgnore = t.server.operations.slice(opsBeforeIgnore);
    NodeAssert.ok(
      !opsAfterIgnore.some((op) => op.path === "notes.tex"),
      "no Overleaf operation may occur for notes.tex after it becomes ignored",
    );
  } finally {
    await t.close(sync);
  }
});

test("live and cold renames of draft.bin to main.pdf beside main.tex produce identical local, remote, and skipped state", async () => {
  const runScenario = async (mode: "live" | "cold") => {
    const t = await setup((server) => {
      server.addDoc("main.tex", "Main\n");
      server.addFile("draft.bin", Buffer.from("%PDF-draft"));
    });
    let sync = t.sync().start();
    try {
      await until(() => sync.state === "synced", `${mode} initial sync`);
      if (mode === "live") {
        t.server.rename("draft.bin", "main.pdf");
        await until(
          () =>
            sync.status("paper").skipped.includes("main.pdf") && t.read("draft.bin") === undefined,
          "live rename settled",
        );
        await pause(1200);
      } else {
        await sync.stop();
        t.server.rename("draft.bin", "main.pdf");
        sync = t.sync().start();
        await until(() => sync.state === "synced", "cold restart settled");
        await pause(1200);
      }
      const localFiles = NodeFS.readdirSync(t.root)
        .sort()
        .map((name) => [name, t.read(name)]);
      const remoteFiles = t.server.paths().map((file) => [file, t.server.text(file)]);
      const skipped = sync.status("paper").skipped;
      return { localFiles, remoteFiles, skipped };
    } finally {
      await t.close(sync);
    }
  };

  const live = await runScenario("live");
  const cold = await runScenario("cold");
  NodeAssert.deepEqual(cold.localFiles, live.localFiles);
  NodeAssert.deepEqual(cold.remoteFiles, live.remoteFiles);
  NodeAssert.deepEqual(cold.skipped, live.skipped);
  NodeAssert.ok(cold.skipped.includes("main.pdf"));
  NodeAssert.ok(!cold.localFiles.some(([name]) => name === "main.pdf" || name === "draft.bin"));
});

test("legacy array-format excluded.json is migrated to entity IDs instead of dropped on cold start", async () => {
  const t = await setup((server) => {
    server.addDoc("main.tex", "Main\n");
    server.addFile("main.pdf", Buffer.from("%PDF-remote"));
  });
  const pdfId = t.server.byPath("main.pdf")!.entity.id;
  const excludedFile = NodePath.join(
    NodePath.dirname(t.root),
    "data",
    "links",
    t.link.id,
    "excluded.json",
  );
  NodeFS.mkdirSync(NodePath.dirname(excludedFile), { recursive: true });
  NodeFS.writeFileSync(excludedFile, JSON.stringify(["main.pdf"]));
  const sync = t.sync().start();
  try {
    await until(() => sync.state === "synced", "cold start with legacy excluded.json");
    await pause(1200);
    NodeAssert.equal(t.read("main.pdf"), undefined);
    NodeAssert.ok(sync.status("paper").skipped.includes("main.pdf"));
    NodeAssert.equal(t.store.excluded(t.link.id)[pdfId]?.path, "main.pdf");
    NodeAssert.equal(t.store.excluded(t.link.id)[pdfId]?.mode, "skip-remote-only");
  } finally {
    await t.close(sync);
  }
});

test("newly ignored file is never published when a coauthor edit arrives before the next poll", async () => {
  const ignoredSet = new Set<string>();
  const t = await setup(
    (server) => {
      server.addDoc("main.tex", "Main\n");
      server.addDoc("notes.tex", "same\n");
    },
    { ignored: ignoredSet },
  );
  const sync = t.sync().start();
  try {
    await until(() => sync.state === "synced", "initial sync");
    const opsBefore = t.server.operations.length;
    ignoredSet.add("notes.tex");
    t.write("notes.tex", "same PRIVATE\n");
    // Deliver a coauthor edit immediately before the next 1s poll fires.
    t.server.edit("notes.tex", insert("same", " REMOTE"));
    await pause(1600);
    NodeAssert.equal(t.server.text("notes.tex"), "same REMOTE\n");
    NodeAssert.equal(t.read("notes.tex"), "same PRIVATE\n");
    NodeAssert.ok(
      !t.server.operations.slice(opsBefore).some((op) => op.path === "notes.tex"),
      "no OT/upload may fire for newly ignored notes.tex",
    );
  } finally {
    await t.close(sync);
  }
});

test("newly ignored file is never moved or published when a coauthor renames it to an allowed path before the next poll", async () => {
  const ignoredSet = new Set<string>();
  const t = await setup(
    (server) => {
      server.addDoc("main.tex", "Main\n");
      server.addDoc("secret.tex", "remote text\n");
    },
    { ignored: ignoredSet },
  );
  const sync = t.sync().start();
  try {
    await until(() => sync.state === "synced", "initial sync");
    const opsBefore = t.server.operations.length;
    ignoredSet.add("secret.tex");
    t.write("secret.tex", "PRIVATE LOCAL TEXT\n");
    // Coauthor renames secret.tex -> public.tex before the next poll fires.
    t.server.rename("secret.tex", "public.tex");
    await until(
      () => t.read("public.tex") === "remote text\n",
      "remote text downloaded at public.tex",
    );
    await pause(1500);
    NodeAssert.equal(t.read("secret.tex"), "PRIVATE LOCAL TEXT\n");
    NodeAssert.equal(t.server.text("public.tex"), "remote text\n");
    NodeAssert.ok(
      !t.server.operations
        .slice(opsBefore)
        .some((op) => op.path === "public.tex" || op.path === "secret.tex"),
      "private local text must never be flushed or uploaded to public.tex",
    );
  } finally {
    await t.close(sync);
  }
});

test("legacy path-keyed base.json never authorizes remote deletion when a different ID occupies the path", async () => {
  const t = await setup((server) => {
    server.addDoc("main.tex", "Main\n");
    server.addDoc("a.tex", "Identical text\n");
    server.addDoc("b.tex", "Identical text\n");
  });
  const idB = t.server.byPath("b.tex")!.entity.id;
  let sync = t.sync().start();
  try {
    await until(() => sync.state === "synced", "initial sync");
    await sync.stop();
    // Simulate pre-journal legacy state: remove sync-state.json and write legacy path-keyed base.json.
    const linkDir = NodePath.join(NodePath.dirname(t.root), "data", "links", t.link.id);
    const baseFile = NodePath.join(linkDir, "base.json");
    const currentBase = t.store.base(t.link.id);
    NodeFS.rmSync(NodePath.join(linkDir, "sync-state.json"), { force: true });
    const legacyBase: Record<string, { kind: "doc" | "file"; hash: string }> = {};
    for (const [k, entry] of Object.entries(currentBase)) {
      legacyBase[entry.path ?? k] = { kind: entry.kind, hash: entry.hash };
    }
    NodeFS.writeFileSync(baseFile, JSON.stringify(legacyBase));
    // Offline: delete local a.tex; remote deletes a.tex and renames b.tex -> a.tex.
    NodeFS.rmSync(NodePath.join(t.root, "a.tex"));
    t.server.remove("a.tex");
    t.server.rename("b.tex", "a.tex");
    sync = t.sync().start();
    await until(() => sync.state === "synced", "legacy migration reconcile");
    await pause(1200);
    NodeAssert.equal(t.server.byId(idB)?.path, "a.tex");
    NodeAssert.equal(t.server.text("a.tex"), "Identical text\n");
    NodeAssert.equal(t.read("a.tex"), "Identical text\n");
    NodeAssert.ok(
      !t.server.operations.some((op) => op.op === "delete"),
      "first sync after legacy base migration must perform zero remote deletes",
    );
  } finally {
    await t.close(sync);
  }
});

test("offline case-only rename updates local spelling in place on case-insensitive volumes without deleting remote doc", async () => {
  const t = await setup((server) => {
    server.addDoc("main.tex", "Main\n");
    server.addDoc("a.tex", "Alpha body\n");
  });
  const idA = t.server.byPath("a.tex")!.entity.id;
  let sync = t.sync().start();
  try {
    await until(() => sync.state === "synced", "initial sync");
    await sync.stop();
    // Remote renames a.tex -> A.tex while local directory entry still says a.tex.
    t.server.rename("a.tex", "A.tex");
    sync = t.sync().start();
    await until(() => sync.state === "synced", "reconcile after offline case-only rename");
    await sync.quiesce(2);
    NodeAssert.equal(t.server.byId(idA)?.path, "A.tex");
    NodeAssert.equal(t.server.text("A.tex"), "Alpha body\n");
    NodeAssert.equal(t.read("a.tex"), "Alpha body\n");
    NodeAssert.ok(
      NodeFS.readdirSync(t.root).includes("a.tex"),
      "exact directory-entry spelling 'a.tex' stays untouched without renameSync",
    );
    NodeAssert.ok(
      !t.server.operations.some((op) => op.op === "delete" && op.id === idA),
      "case-only rename must never delete A.tex on Overleaf",
    );
  } finally {
    await t.close(sync);
  }
});

test("unmatched legacy array exclusion persists across startup and blocks uploading a local draft", async () => {
  const t = await setup((server) => {
    server.addDoc("main.tex", "Main\n");
  });
  const excludedFile = NodePath.join(
    NodePath.dirname(t.root),
    "data",
    "links",
    t.link.id,
    "excluded.json",
  );
  NodeFS.mkdirSync(NodePath.dirname(excludedFile), { recursive: true });
  NodeFS.writeFileSync(excludedFile, JSON.stringify(["absent.tex"]));
  t.write("absent.tex", "LOCAL DRAFT EXCLUDED BY LEGACY LIST\n");
  const sync = t.sync().start();
  try {
    await until(() => sync.state === "synced", "startup with unmatched legacy exclusion");
    await pause(2000);
    NodeAssert.ok(!t.server.paths().includes("absent.tex"));
    NodeAssert.ok(
      !t.server.operations.some((op) => op.op === "upload" && op.path === "absent.tex"),
      "unmatched legacy exclusion must never be uploaded",
    );
    NodeAssert.equal(t.read("absent.tex"), "LOCAL DRAFT EXCLUDED BY LEGACY LIST\n");
    NodeAssert.ok(sync.status("paper").skipped.includes("absent.tex"));
    const persisted = t.store.excluded(t.link.id);
    NodeAssert.ok(
      Object.values(persisted).some((entry) => entry.path === "absent.tex"),
      "unmatched legacy exclusion must remain persisted in excluded.json",
    );
  } finally {
    await t.close(sync);
  }
});

test("case-only folder rename with an untracked ignored sibling keeps tracked source files synced without conflict backups", async () => {
  const t = await setup(
    (server) => {
      server.addDoc("main.tex", "Main\n");
      server.addDoc("folder/a.tex", "Source A\n");
    },
    { ignored: ["folder/private.txt"] },
  );
  const sync = t.sync().start();
  try {
    await until(() => sync.state === "synced", "initial sync");
    t.write("folder/private.txt", "TOP SECRET\n");
    await pause(1200);
    t.server.rename("folder", "Folder");
    await pause(2500);
    NodeAssert.ok(
      !t.server.paths().some((file) => file.toLowerCase().endsWith("private.txt")),
      "ignored sibling must never be uploaded",
    );
    NodeAssert.equal(t.read("folder/private.txt"), "TOP SECRET\n");
    NodeAssert.equal(
      sync.status("paper").conflicts.length,
      0,
      "unchanged tracked a.tex must not receive a spurious conflict backup",
    );
    NodeAssert.ok(
      !sync.status("paper").skipped.includes("Folder/a.tex"),
      "tracked Folder/a.tex must remain synced instead of skipped",
    );
    const localPath = t.read("Folder/a.tex") !== undefined ? "Folder/a.tex" : "folder/a.tex";
    NodeAssert.equal(t.read(localPath), "Source A\n");
    t.write(localPath, "Source A edited\n");
    await until(
      () => t.server.text("Folder/a.tex") === "Source A edited\n",
      "tracked child keeps syncing after case-only folder rename",
    );
  } finally {
    await t.close(sync);
  }
});

test("offline local edit plus remote rename merges into the renamed doc without creating a duplicate", async () => {
  const t = await setup((server) => {
    server.addDoc("main.tex", "Main\n");
    server.addDoc("a.tex", "Line 1\nLine 2\n");
  });
  const idA = t.server.byPath("a.tex")!.entity.id;
  let sync = t.sync().start();
  try {
    await until(() => sync.state === "synced", "initial sync");
    await sync.stop();
    t.write("a.tex", "Line 1\nLocal offline edit\n");
    t.server.rename("a.tex", "b.tex");
    sync = t.sync().start();
    await until(() => sync.state === "synced", "reconcile after offline edit + remote rename");
    await until(
      () => t.server.text("b.tex") === "Line 1\nLocal offline edit\n",
      "offline edit merged into renamed doc",
    );
    await pause(1200);
    NodeAssert.deepEqual(t.server.paths(), ["b.tex", "main.tex"]);
    NodeAssert.equal(t.server.byId(idA)?.path, "b.tex");
    NodeAssert.equal(t.read("b.tex"), "Line 1\nLocal offline edit\n");
    NodeAssert.equal(t.read("a.tex"), undefined);
  } finally {
    await t.close(sync);
  }
});

test("removing an ignore rule re-binds a previously ignored file live and across restart through the conflict path", async () => {
  const ignoredSet = new Set<string>();
  const t = await setup(
    (server) => {
      server.addDoc("main.tex", "Main\n");
      server.addDoc("live-rebind.tex", "Remote live\n");
      server.addDoc("cold-rebind.tex", "Remote cold\n");
    },
    { ignored: ignoredSet },
  );
  let sync = t.sync().start();
  try {
    await until(() => sync.state === "synced", "initial sync");
    ignoredSet.add("live-rebind.tex");
    ignoredSet.add("cold-rebind.tex");
    t.write("live-rebind.tex", "Local live edit\n");
    t.write("cold-rebind.tex", "Local cold edit\n");
    await until(
      () =>
        sync.status("paper").skipped.includes("live-rebind.tex") &&
        sync.status("paper").skipped.includes("cold-rebind.tex"),
      "both files ignored and skipped",
    );
    // Live removal of ignore rule re-binds through normal conflict path.
    ignoredSet.delete("live-rebind.tex");
    await until(
      () => !sync.status("paper").skipped.includes("live-rebind.tex"),
      "live-rebind.tex re-bound live",
    );
    NodeAssert.ok(
      sync.status("paper").conflicts.some((c) => c.path === "live-rebind.tex"),
      "competing local edit backed up as conflict on live re-bind",
    );
    t.write("live-rebind.tex", "Synced again live\n");
    await until(
      () => t.server.text("live-rebind.tex") === "Synced again live\n",
      "live-rebind.tex syncs edits again",
    );

    // Cold removal of ignore rule across restart also re-binds through conflict path.
    await sync.stop();
    ignoredSet.delete("cold-rebind.tex");
    sync = t.sync().start();
    await until(() => sync.state === "synced", "restart after ignore removal");
    NodeAssert.ok(!sync.status("paper").skipped.includes("cold-rebind.tex"));
    NodeAssert.ok(
      sync.status("paper").conflicts.some((c) => c.path === "cold-rebind.tex"),
      "competing local edit backed up as conflict on cold re-bind",
    );
    t.write("cold-rebind.tex", "Synced again cold\n");
    await until(
      () => t.server.text("cold-rebind.tex") === "Synced again cold\n",
      "cold-rebind.tex syncs edits again",
    );
  } finally {
    await t.close(sync);
  }
});

test("PDF without a same-stem TeX file syncs normally while PDF with any same-stem TeX stays local-only", async () => {
  const t = await setup((server) => {
    server.addDoc("main.tex", "Main\n");
    server.addDoc("figures/plot.tex", "\\begin{tikzpicture}\\end{tikzpicture}\n");
    server.addFile("figures/plot.pdf", Buffer.from("%PDF-plot-v1"));
    server.addFile("figures/diagram.pdf", Buffer.from("%PDF-diagram-v1"));
  });
  const sync = t.sync().start();
  try {
    await until(() => sync.state === "synced", "initial sync");
    t.write("figures/diagram.pdf", Buffer.from("%PDF-diagram-v2"));
    t.write("figures/plot.pdf", Buffer.from("%PDF-plot-v2"));
    await until(
      () => t.server.text("figures/diagram.pdf") === "%PDF-diagram-v2",
      "figure PDF without same-stem TeX uploaded normally",
    );
    await sync.quiesce(2);
    NodeAssert.equal(
      t.server.text("figures/plot.pdf"),
      "%PDF-plot-v1",
      "PDF with same-stem TeX stays permanently local-only",
    );
    NodeAssert.equal(sync.status("paper").state, "synced-with-skips");
    NodeAssert.ok(
      sync
        .status("paper")
        .skippedDetails.some(
          (item) => item.path === "figures/plot.pdf" && item.reason === "local-output",
        ),
    );
  } finally {
    await t.close(sync);
  }
});

test("root .bbl is blocked by default with non-plain skipped status and syncs when uploadBbl is enabled", async () => {
  const blocked = await setup((server) => {
    server.addDoc("main.tex", "Main\n");
    server.addDoc("main.bbl", "remote-bbl-v0\n");
  });
  const blockedSync = blocked.sync().start();
  try {
    await until(() => blockedSync.state === "synced", "default initial sync");
    blocked.write("main.bbl", "rebuilt-local-bbl\n");
    await pause(2000);
    NodeAssert.equal(blocked.server.text("main.bbl"), "remote-bbl-v0\n");
    const st = blockedSync.status("paper");
    NodeAssert.equal(st.state, "synced-with-skips");
    NodeAssert.ok(st.skipped.includes("main.bbl"));
    NodeAssert.ok(
      st.skippedDetails.some((item) => item.path === "main.bbl" && item.reason === "local-output"),
    );
    NodeAssert.deepEqual(st.skippedSummary, { count: 1, reasons: ["local-output"] });
    NodeAssert.equal(st.message, undefined);
  } finally {
    await blocked.close(blockedSync);
  }

  const allowed = await setup(
    (server) => {
      server.addDoc("main.tex", "Main\n");
      server.addDoc("main.bbl", "remote-bbl-v0\n");
    },
    { uploadBbl: true },
  );
  const allowedSync = allowed.sync().start();
  try {
    await until(() => allowedSync.state === "synced", "uploadBbl initial sync");
    allowed.write("main.bbl", "user-maintained-bbl\n");
    await until(
      () => allowed.server.text("main.bbl") === "user-maintained-bbl\n",
      "main.bbl uploads when uploadBbl is true",
    );
    await until(
      () => allowedSync.status("paper").state === "synced",
      "status settles to synced after uploadBbl flush",
    );
    NodeAssert.equal(allowedSync.status("paper").state, "synced");
    NodeAssert.deepEqual(allowedSync.status("paper").skipped, []);
  } finally {
    await allowed.close(allowedSync);
  }
});

test("polling 2000 standalone PDFs scales linearly and ignoring 2000 files batches excluded.json into one write", async () => {
  let ignoreAll = false;
  const t = await setup((server) => {
    server.addDoc("main.tex", "Main\n");
    for (let i = 0; i < 2000; i++) {
      const name = `assets/fig-${String(i).padStart(4, "0")}.pdf`;
      server.addFile(name, Buffer.from(`%PDF-${i}`));
    }
  });
  // Pre-seed matching local files so reconcile binds all 2000 without 2000 HTTP downloads.
  for (let i = 0; i < 2000; i++) {
    t.write(`assets/fig-${String(i).padStart(4, "0")}.pdf`, Buffer.from(`%PDF-${i}`));
  }
  let stateWrites = 0;
  const origSaveExcluded = t.store.saveExcluded.bind(t.store);
  t.store.saveExcluded = (id, excluded) => {
    stateWrites++;
    origSaveExcluded(id, excluded);
  };
  const origSaveSyncState = t.store.saveSyncState.bind(t.store);
  t.store.saveSyncState = (id, state, texts, authors) => {
    stateWrites++;
    origSaveSyncState(id, state, texts, authors);
  };
  const sync = t
    .sync(
      new PaperSync(t.link, t.root, t.store, {
        changed: () => {},
        busy: () => false,
        ignored: async (files) =>
          ignoreAll ? new Set(files.filter((file) => file.startsWith("assets/"))) : new Set(),
        status: () => {},
      }),
    )
    .start();
  try {
    await until(() => sync.state === "synced", "initial sync of 2000 PDFs", 15000);
    await sync.quiesce();
    stateWrites = 0;
    ignoreAll = true;
    await sync.quiesce();
    NodeAssert.equal(
      stateWrites,
      1,
      "ignoring 2000 files in one poll must commit sync state exactly once",
    );
    NodeAssert.equal(sync.status("paper").skipped.length, 2000);
    NodeAssert.equal(sync.status("paper").state, "synced-with-skips");
  } finally {
    await t.close(sync);
  }
});

function auditOverleafSrcAst(srcDir: string, virtualFiles: Record<string, string> = {}): string[] {
  const collectTsFiles = (dir: string): string[] => {
    const out: string[] = [];
    for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
      const full = NodePath.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...collectTsFiles(full));
      else if (entry.isFile() && entry.name.endsWith(".ts")) out.push(full);
    }
    return out;
  };
  const virtualMap = new Map<string, string>();
  for (const [relName, content] of Object.entries(virtualFiles)) {
    virtualMap.set(NodePath.resolve(srcDir, relName), content);
  }
  const files = [...new Set([...collectTsFiles(srcDir), ...virtualMap.keys()])];
  const compilerOptions: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    strict: true,
    allowImportingTsExtensions: true,
    noEmit: true,
  };
  const baseHost = ts.createCompilerHost(compilerOptions);
  const host: ts.CompilerHost = {
    ...baseHost,
    fileExists: (fileName) =>
      virtualMap.has(NodePath.resolve(fileName)) || baseHost.fileExists(fileName),
    readFile: (fileName) =>
      virtualMap.get(NodePath.resolve(fileName)) ?? baseHost.readFile(fileName),
    getSourceFile: (fileName, languageVersion, onError, shouldCreate) => {
      const virt = virtualMap.get(NodePath.resolve(fileName));
      if (virt !== undefined) return ts.createSourceFile(fileName, virt, languageVersion, true);
      return baseHost.getSourceFile(fileName, languageVersion, onError, shouldCreate);
    },
  };
  const program = ts.createProgram(files, compilerOptions, host);
  const checker = program.getTypeChecker();
  const violations: string[] = [];

  // 1. RemoteMutator must NOT be exported from src/index.ts.
  const indexSf = program.getSourceFile(NodePath.join(srcDir, "index.ts"));
  NodeAssert.ok(indexSf, "src/index.ts must exist in TS program");
  const indexSymbol = checker.getSymbolAtLocation(indexSf);
  if (indexSymbol) {
    const exportedNames = checker.getExportsOfModule(indexSymbol).map((sym) => sym.getName());
    if (exportedNames.includes("RemoteMutator")) {
      violations.push("index.ts: RemoteMutator must not be exported");
    }
  }

  const READONLY_SOCKET_EVENTS = new Set(["joinDoc", "clientTracking.getConnectedUsers"]);
  const COORDINATOR_LIFECYCLE_PATHS = [
    "/logout",
    "/api/project",
    "/project/new",
    "/share",
    "/grant",
  ];
  const SOCKET_EMIT_METHODS = new Set(["call", "emit", "send"]);
  const HTTP_TRANSPORT_METHODS = new Set(["json", "request"]);
  const isOverleafType = (type: ts.Type, name: string): boolean => {
    if (type.getSymbol()?.getName() === name) return true;
    if (type.isUnion()) return type.types.some((part) => isOverleafType(part, name));
    return false;
  };
  const isMethodDeclaredInFile = (
    node: ts.Expression,
    baseName: string,
    allowedNames: ReadonlySet<string>,
  ): boolean => {
    const sym = checker.getSymbolAtLocation(node);
    if (!sym || !allowedNames.has(sym.getName())) return false;
    return (sym.getDeclarations() ?? []).some(
      (d) => NodePath.basename(d.getSourceFile().fileName) === baseName,
    );
  };
  const staticStringValue = (expr: ts.Expression | undefined): string | null =>
    expr && (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr))
      ? expr.text
      : null;
  const methodOptionValue = (optionsExpr: ts.Expression | undefined): string | "dynamic" | null => {
    if (!optionsExpr) return null;
    if (!ts.isObjectLiteralExpression(optionsExpr)) return "dynamic";
    for (const prop of optionsExpr.properties) {
      if (
        ts.isPropertyAssignment(prop) &&
        ((ts.isIdentifier(prop.name) && prop.name.text === "method") ||
          (ts.isStringLiteral(prop.name) && prop.name.text === "method"))
      ) {
        return staticStringValue(prop.initializer) ?? "dynamic";
      }
      if (ts.isSpreadAssignment(prop)) return "dynamic";
    }
    return null;
  };
  const isDirectCallee = (node: ts.Node) =>
    ts.isCallExpression(node.parent) && node.parent.expression === node;

  for (const sf of program.getSourceFiles()) {
    const abs = NodePath.resolve(sf.fileName);
    if (!abs.startsWith(srcDir + NodePath.sep)) continue;
    const rel = NodePath.relative(srcDir, abs).replaceAll("\\", "/");
    const visit = (node: ts.Node) => {
      const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
      if (rel === "mutations.ts") {
        if (ts.isCallExpression(node)) {
          const text = node.getText(sf);
          if (/\/folder\//.test(text) && /DELETE/.test(text)) {
            violations.push(`${rel}:${line}: automatic folder DELETE is forbidden`);
          }
        }
        ts.forEachChild(node, visit);
        return;
      }
      if (rel === "http.ts" || rel === "socket.ts") {
        ts.forEachChild(node, visit);
        return;
      }

      // Ban ANY direct, aliased, bound, or destructured reference to global fetch outside http.ts.
      if (ts.isIdentifier(node) && node.text === "fetch") {
        const isPropDeclName =
          (ts.isPropertyAssignment(node.parent) && node.parent.name === node) ||
          (ts.isPropertySignature(node.parent) && node.parent.name === node) ||
          (ts.isMethodDeclaration(node.parent) && node.parent.name === node);
        if (!isPropDeclName) {
          violations.push(`${rel}:${line}: fetch reference/alias outside http.ts`);
        }
      }
      if (
        ts.isBindingElement(node) &&
        ((node.propertyName &&
          ts.isIdentifier(node.propertyName) &&
          node.propertyName.text === "fetch") ||
          (!node.propertyName && ts.isIdentifier(node.name) && node.name.text === "fetch"))
      ) {
        violations.push(`${rel}:${line}: destructured fetch alias outside http.ts`);
      }

      // Track extraction, .bind(), or helper passing of OverleafHttp.json/request & OverleafSocket.call/emit/send.
      if (ts.isPropertyAccessExpression(node)) {
        const objType = checker.getTypeAtLocation(node.expression);
        if (HTTP_TRANSPORT_METHODS.has(node.name.text) && isOverleafType(objType, "OverleafHttp")) {
          if (!isDirectCallee(node)) {
            violations.push(
              `${rel}:${line}: extracted/bound OverleafHttp.${node.name.text} capability outside mutations.ts`,
            );
          }
        }
        if (SOCKET_EMIT_METHODS.has(node.name.text) && isOverleafType(objType, "OverleafSocket")) {
          if (!isDirectCallee(node)) {
            violations.push(
              `${rel}:${line}: extracted/bound OverleafSocket.${node.name.text} capability outside mutations.ts`,
            );
          }
        }
      }

      // Track destructuring of OverleafHttp or OverleafSocket transport capabilities.
      if (ts.isObjectBindingPattern(node)) {
        const parent = node.parent;
        const sourceExpr = ts.isVariableDeclaration(parent)
          ? parent.initializer
          : ts.isParameter(parent)
            ? parent
            : undefined;
        if (sourceExpr) {
          const srcType = checker.getTypeAtLocation(sourceExpr);
          for (const elem of node.elements) {
            const propName = elem.propertyName
              ? ts.isIdentifier(elem.propertyName)
                ? elem.propertyName.text
                : ""
              : ts.isIdentifier(elem.name)
                ? elem.name.text
                : "";
            if (isOverleafType(srcType, "OverleafHttp") && HTTP_TRANSPORT_METHODS.has(propName)) {
              violations.push(
                `${rel}:${line}: destructured OverleafHttp.${propName} outside mutations.ts`,
              );
            }
            if (isOverleafType(srcType, "OverleafSocket") && SOCKET_EMIT_METHODS.has(propName)) {
              violations.push(
                `${rel}:${line}: destructured OverleafSocket.${propName} outside mutations.ts`,
              );
            }
          }
        }
      }

      if (ts.isCallExpression(node)) {
        const callee = node.expression;
        const isSocketCall =
          (ts.isPropertyAccessExpression(callee) &&
            SOCKET_EMIT_METHODS.has(callee.name.text) &&
            isOverleafType(checker.getTypeAtLocation(callee.expression), "OverleafSocket")) ||
          isMethodDeclaredInFile(callee, "socket.ts", SOCKET_EMIT_METHODS);
        if (isSocketCall) {
          const eventName = staticStringValue(node.arguments[0]);
          if (!eventName || !READONLY_SOCKET_EVENTS.has(eventName)) {
            violations.push(
              `${rel}:${line}: mutating or dynamic OverleafSocket call outside mutations.ts (${node.getText(sf).slice(0, 80)})`,
            );
          }
        }
        const isHttpJson =
          (ts.isPropertyAccessExpression(callee) &&
            callee.name.text === "json" &&
            isOverleafType(checker.getTypeAtLocation(callee.expression), "OverleafHttp")) ||
          isMethodDeclaredInFile(callee, "http.ts", new Set(["json"]));
        if (isHttpJson) {
          const method = methodOptionValue(node.arguments[1]);
          if (method !== null && method !== "GET") {
            const pathText = node.arguments[0]?.getText(sf) ?? "";
            const isAllowedCoordinatorLifecycle =
              rel === "coordinator.ts" &&
              method === "POST" &&
              COORDINATOR_LIFECYCLE_PATHS.some((seg) => pathText.includes(seg));
            if (!isAllowedCoordinatorLifecycle) {
              violations.push(
                `${rel}:${line}: mutating OverleafHttp call (${method}) outside mutations.ts`,
              );
            }
          }
        }
        if (
          ts.isPropertyAccessExpression(callee) &&
          callee.name.text === "request" &&
          (isOverleafType(checker.getTypeAtLocation(callee.expression), "OverleafHttp") ||
            callee.expression.getText(sf).includes("Http") ||
            callee.expression.getText(sf).includes("http"))
        ) {
          violations.push(`${rel}:${line}: direct http.request() outside http.ts`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return violations;
}

test("structural AST guard: all remote project mutations route exclusively through internal src/mutations.ts and blocks bound/destructured/helper aliases and fetch", () => {
  const srcDir = NodePath.resolve(import.meta.dirname, "../src");
  const violations = auditOverleafSrcAst(srcDir);
  NodeAssert.deepEqual(
    violations,
    [],
    `AST structural guard violations:\n${violations.join("\n")}`,
  );

  // Negative fixtures: verify the AST guard catches bound aliases, destructuring, helpers, and aliased fetch.
  const negativeFixtures: [string, string][] = [
    [
      "aliased fetch",
      `export async function leak() { const f = globalThis.fetch; return f("https://www.overleaf.com/x", { method: "DELETE" }); }`,
    ],
    [
      "destructured globalThis.fetch",
      `export async function leak() { const { fetch: f } = globalThis; return f("https://www.overleaf.com/x"); }`,
    ],
    [
      "bound OverleafHttp.json alias",
      `import type { OverleafHttp } from "./http.ts"; export function leak(http: OverleafHttp) { const post = http.json.bind(http); return post("/project/1/doc/2", { method: "DELETE" }); }`,
    ],
    [
      "destructured OverleafHttp.json alias",
      `import type { OverleafHttp } from "./http.ts"; export function leak(http: OverleafHttp) { const { json: send } = http; return send("/project/1/doc/2", { method: "DELETE" }); }`,
    ],
    [
      "nested helper passing OverleafHttp.json",
      `import type { OverleafHttp } from "./http.ts"; function run(fn: OverleafHttp["json"]) { return fn("/project/1/doc/2", { method: "DELETE" }); } export function leak(http: OverleafHttp) { return run(http.json); }`,
    ],
    [
      "bound OverleafSocket.call alias",
      `import type { OverleafSocket } from "./socket.ts"; export function leak(socket: OverleafSocket) { const emit = socket.call.bind(socket); return emit("applyOtUpdate", "d1", {}); }`,
    ],
  ];
  for (const [label, source] of negativeFixtures) {
    const caught = auditOverleafSrcAst(srcDir, { "_negative_fixture.ts": source });
    NodeAssert.ok(caught.length > 0, `AST guard must reject negative fixture: ${label}`);
  }
});

test("deleting the last local child in a folder never deletes a concurrent coauthor doc", async () => {
  const t = await setup((server) => {
    server.addDoc("main.tex", "Main\n");
    server.addDoc("sub/a.tex", "Child A\n");
  });
  const docAId = t.server.byPath("sub/a.tex")!.entity.id;
  const subFolderId = t.server.byPath("sub")!.entity.id;
  const sync = t.sync().start();
  try {
    await until(() => sync.state === "synced", "initial sync");
    let coauthorInjected = false;
    t.server.before = (method, pathname) => {
      if (method === "DELETE" && pathname.endsWith(`/doc/${docAId}`) && !coauthorInjected) {
        coauthorInjected = true;
        t.server.addDoc("sub/new-coauthor.tex", "Coauthor work\n");
      }
    };
    NodeFS.rmSync(NodePath.join(t.root, "sub"), { recursive: true, force: true });
    await sync.quiesce(3);
    NodeAssert.equal(
      coauthorInjected,
      true,
      "coauthor created doc while child DELETE was in flight",
    );
    NodeAssert.equal(t.server.byPath("sub/a.tex"), null, "deleted local child removed remotely");
    NodeAssert.equal(
      t.server.text("sub/new-coauthor.tex"),
      "Coauthor work\n",
      "concurrent coauthor doc must survive folder cleanup",
    );
    NodeAssert.equal(
      t.read("sub/new-coauthor.tex"),
      "Coauthor work\n",
      "concurrent coauthor doc must sync locally",
    );
    NodeAssert.ok(
      !t.server.operations.some((op) => op.op === "delete" && op.id === subFolderId),
      "parent folder must not be deleted while coauthor doc exists",
    );
  } finally {
    await t.close(sync);
  }
});

test("deleting the last local child never deletes an empty remote-only subfolder", async () => {
  const t = await setup((server) => {
    server.addDoc("main.tex", "Main\n");
    server.addDoc("sub/a.tex", "Child A\n");
    server.addFolder("sub/empty-sub");
  });
  const subId = t.server.byPath("sub")!.entity.id;
  const emptySubId = t.server.byPath("sub/empty-sub")!.entity.id;
  const sync = t.sync().start();
  try {
    await until(() => sync.state === "synced", "initial sync");
    NodeFS.rmSync(NodePath.join(t.root, "sub"), { recursive: true, force: true });
    await sync.quiesce(3);
    NodeAssert.equal(t.server.byPath("sub/a.tex"), null, "local deleted child removed remotely");
    NodeAssert.ok(t.server.byId(emptySubId), "empty remote-only subfolder must survive");
    NodeAssert.ok(t.server.byId(subId), "parent containing remote-only subfolder must survive");
  } finally {
    await t.close(sync);
  }
});

test("unmatched ID exclusion converts to path exclusion on offline remote delete and never uploads private draft", async () => {
  const t = await setup((server) => {
    server.addDoc("main.tex", "Main\n");
    server.addDoc("draft.tex", "Remote draft\n");
  });
  t.write("draft.tex", "PRIVATE LOCAL DRAFT\n");
  let sync = t.sync().start();
  try {
    await until(() => sync.state === "synced", "initial sync with local-collision exclusion");
    NodeAssert.ok(sync.status("paper").skipped.includes("draft.tex"));
    await sync.stop();
    // Offline: coauthor deletes remote draft.tex.
    t.server.remove("draft.tex");
    sync = t.sync().start();
    await until(() => sync.state === "synced", "restart after remote delete");
    await sync.quiesce(2);
    NodeAssert.equal(
      t.server.byPath("draft.tex"),
      null,
      "private local draft must never be uploaded under a fresh remote ID",
    );
    NodeAssert.equal(t.read("draft.tex"), "PRIVATE LOCAL DRAFT\n");
    NodeAssert.equal(sync.status("paper").state, "synced-with-skips");
    NodeAssert.ok(sync.status("paper").skipped.includes("draft.tex"));
  } finally {
    await t.close(sync);
  }
});

test("crash after ignore rule persists atomic state and lifting ignore rule offline never auto-publishes private text", async () => {
  const ignoredSet = new Set<string>();
  const t = await setup(
    (server) => {
      server.addDoc("main.tex", "Main\n");
      server.addDoc("secret.tex", "Public v0\n");
    },
    { ignored: ignoredSet },
  );
  let sync = t.sync().start();
  try {
    await until(() => sync.state === "synced", "initial sync");
    await sync.quiesce();
    ignoredSet.add("secret.tex");
    t.write("secret.tex", "PRIVATE WHILE IGNORED\n");
    await sync.quiesce();
    NodeAssert.ok(sync.status("paper").skipped.includes("secret.tex"));
    // Simulate hard process crash right after the ignore poll without graceful shutdown save.
    const origSaveBase = t.store.saveBase.bind(t.store);
    const origSaveExcluded = t.store.saveExcluded.bind(t.store);
    const storeAny = t.store as {
      saveSyncState?: typeof t.store.saveSyncState;
    };
    const origSaveSyncState = storeAny.saveSyncState?.bind(t.store);
    t.store.saveBase = () => {};
    t.store.saveExcluded = () => {};
    if (origSaveSyncState) storeAny.saveSyncState = () => {};
    await sync.stop();
    t.store.saveBase = origSaveBase;
    t.store.saveExcluded = origSaveExcluded;
    if (origSaveSyncState) storeAny.saveSyncState = origSaveSyncState;

    // Lift the ignore rule offline and restart: must conflict-first, never auto-publish private text.
    ignoredSet.delete("secret.tex");
    sync = t.sync().start();
    await until(() => sync.state === "synced", "restart after crash and ignore removal");
    await sync.quiesce(2);
    NodeAssert.equal(
      t.server.text("secret.tex"),
      "Public v0\n",
      "private edits made while ignored must never auto-publish when ignore is lifted",
    );
    NodeAssert.equal(t.read("secret.tex"), "Public v0\n");
    NodeAssert.ok(
      sync.status("paper").conflicts.some((c) => c.path === "secret.tex"),
      "conflict must be surfaced in sync status",
    );
    const conflict = t.store.conflicts(t.link.id).find((c) => c.path === "secret.tex");
    NodeAssert.ok(conflict?.backup, "private local copy must be preserved in conflict backup");
    NodeAssert.equal(
      t.store.readBackup(t.link.id, conflict.backup)?.toString("utf8"),
      "PRIVATE WHILE IGNORED\n",
    );
  } finally {
    await t.close(sync);
  }
});

test("concurrent destination creation during live remote rename never overwrites destination file", async () => {
  const t = await setup((server) => {
    server.addDoc("main.tex", "Main\n");
    server.addDoc("a.tex", "Remote A\n");
  });
  let injectRace = false;
  let raceInjected = false;
  const targetAbs = NodePath.join(t.root, "b.tex");
  // Inject a destination file AFTER lstatSync (right when linkSync or renameSync runs) so only atomic
  // hardlink (EEXIST) prevents clobbering and a renameSync replacement fails immediately.
  const injectBeforeMove = (targetPath: string) => {
    if (injectRace && !raceInjected && targetPath === targetAbs) {
      raceInjected = true;
      nodeFileSystem.writeFileSync(targetAbs, "NEW CONCURRENT LOCAL FILE\n");
    }
  };
  const racingFs: OverleafFileSystem = {
    ...nodeFileSystem,
    linkSync: (existingPath, newPath) => {
      injectBeforeMove(newPath);
      nodeFileSystem.linkSync!(existingPath, newPath);
    },
    renameSync: (fromPath, toPath) => {
      injectBeforeMove(toPath);
      nodeFileSystem.renameSync(fromPath, toPath);
    },
  };
  const sync = t
    .sync(
      new PaperSync(
        t.link,
        t.root,
        t.store,
        {
          changed: () => {},
          busy: () => false,
          ignored: async () => new Set(),
          status: () => {},
        },
        { fs: racingFs },
      ),
    )
    .start();
  try {
    await until(() => sync.state === "synced", "initial sync");
    await sync.quiesce();
    injectRace = true;
    t.server.rename("a.tex", "b.tex");
    await sync.quiesce(2);
    NodeAssert.equal(raceInjected, true, "TOCTOU destination race was triggered after lstat");
    NodeAssert.equal(
      t.read("b.tex"),
      "NEW CONCURRENT LOCAL FILE\n",
      "concurrently created destination file must never be overwritten",
    );
    NodeAssert.equal(
      t.read("a.tex"),
      "Remote A\n",
      "source file must remain untouched on destination collision",
    );
    NodeAssert.ok(
      sync.status("paper").skipped.includes("b.tex"),
      "colliding destination must be marked skip-local-owned",
    );
    NodeAssert.ok(
      sync.status("paper").conflicts.some((c) => c.path === "a.tex"),
      "collision conflict must be surfaced in sync status",
    );
    const conflict = t.store.conflicts(t.link.id).find((c) => c.path === "a.tex");
    NodeAssert.ok(conflict?.backup, "original tracked source must be backed up as conflict");
    NodeAssert.equal(
      t.store.readBackup(t.link.id, conflict.backup)?.toString("utf8"),
      "Remote A\n",
    );
  } finally {
    await t.close(sync);
  }
});

test("dual offline rename prefers remote name, keeps content, records conflict, and creates zero duplicates", async () => {
  const t = await setup((server) => {
    server.addDoc("main.tex", "Main\n");
    server.addDoc("a.tex", "Line 1\nLine 2\n");
  });
  const idA = t.server.byPath("a.tex")!.entity.id;
  let sync = t.sync().start();
  try {
    await until(() => sync.state === "synced", "initial sync");
    await sync.stop();
    // Offline: remote renames a.tex -> b.tex (and edits) while local renames a.tex -> c.tex.
    t.server.rename("a.tex", "b.tex");
    t.server.edit("b.tex", insert("Line 2\n", "Remote addition\n"));
    NodeFS.renameSync(NodePath.join(t.root, "a.tex"), NodePath.join(t.root, "c.tex"));
    sync = t.sync().start();
    await until(() => sync.state === "synced", "restart after dual offline rename");
    await sync.quiesce(2);
    NodeAssert.deepEqual(
      t.server.paths(),
      ["b.tex", "main.tex"],
      "dual offline rename must create zero duplicate remote files",
    );
    NodeAssert.equal(t.server.byId(idA)?.path, "b.tex");
    NodeAssert.equal(
      t.read("b.tex"),
      "Line 1\nLine 2\nRemote addition\n",
      "remote name must be preferred with converged content",
    );
    NodeAssert.equal(t.read("c.tex"), undefined, "local duplicate name must be removed");
    NodeAssert.ok(
      sync.status("paper").conflicts.some((c) => c.path === "b.tex"),
      "dual offline rename must record a conflict for review",
    );
    const conflict = t.store.conflicts(t.link.id).find((c) => c.path === "b.tex");
    NodeAssert.ok(conflict?.backup, "dual offline rename must keep a backup of the local file");
    NodeAssert.equal(
      t.store.readBackup(t.link.id, conflict.backup)?.toString("utf8"),
      "Line 1\nLine 2\n",
    );
  } finally {
    await t.close(sync);
  }
});

test("dangling hidden symlink first in root does not fool case-sensitivity probe and EEXIST never unlinks pre-existing file", async () => {
  // 1. EEXIST on probe write must NEVER delete a pre-existing file at the probe path.
  const unlinkedPaths: string[] = [];
  const eexistFs: OverleafFileSystem = {
    ...nodeFileSystem,
    statSync: () => ({
      isFile: () => false,
      isDirectory: () => true,
      isSymbolicLink: () => false,
      size: 0,
      mtimeMs: 0,
      mode: 0o755,
      ino: 1,
      dev: 999991,
    }),
    writeFileSync: () => {
      const error = Object.assign(new Error("EEXIST"), { code: "EEXIST" });
      throw error;
    },
    rmSync: (path) => {
      unlinkedPaths.push(path);
    },
  };
  NodeAssert.equal(
    isCaseInsensitive("/virtual/eexist-probe-dir", eexistFs),
    true,
    "failed case-sensitivity probe must fail safe to case-insensitive",
  );
  NodeAssert.deepEqual(
    unlinkedPaths,
    [],
    "EEXIST probe collision must never delete a pre-existing file",
  );

  // 2. Real filesystem check (macOS APFS): a dangling hidden symlink sorted first must not return false.
  const t = await setup((server) => {
    server.addDoc("main.tex", "Main\n");
    server.addDoc("notes.tex", "Notes body\n");
  });
  const notesId = t.server.byPath("notes.tex")!.entity.id;
  NodeFS.symlinkSync(
    NodePath.join(t.root, "does-not-exist-target"),
    NodePath.join(t.root, ".000-dangling"),
  );
  let sync = t.sync().start();
  try {
    const detectedCi = isCaseInsensitive(t.root, nodeFileSystem);
    if (defaultPlatform() === "darwin") {
      NodeAssert.equal(
        detectedCi,
        true,
        "real macOS APFS volume with dangling hidden symlink must still detect case-insensitivity",
      );
    }
    await until(() => sync.state === "synced", "initial sync with dangling symlink");
    await sync.stop();
    // Offline case-only remote rename notes.tex -> NOTES.tex on case-insensitive volume must not delete.
    t.server.rename("notes.tex", "NOTES.tex");
    sync = t.sync().start();
    await until(() => sync.state === "synced", "restart after case-only rename");
    await sync.quiesce(2);
    NodeAssert.equal(t.server.byId(notesId)?.path, "NOTES.tex");
    NodeAssert.equal(t.server.text("NOTES.tex"), "Notes body\n");
    NodeAssert.ok(
      !t.server.operations.some((op) => op.op === "delete" && op.id === notesId),
      "case-only rename must never delete remote doc when dangling symlink is first in root",
    );
  } finally {
    await t.close(sync);
  }
});

test("live compile-root rename updates build-output filter dynamically and uncertain root fails closed", async () => {
  const t = await setup((server) => {
    server.addDoc("main.tex", "\\documentclass{article}\n");
    server.addDoc("other.tex", "\\section{Other}\n");
    server.rootDoc = "main.tex";
  });
  const sync = t.sync().start();
  try {
    await until(() => sync.state === "synced", "initial sync");
    // Coauthor renames the compile root live from main.tex -> paper.tex.
    t.server.rename("main.tex", "paper.tex");
    await sync.quiesce();
    // Local build now produces paper.pdf beside the renamed compile root.
    t.write("paper.pdf", Buffer.from("%PDF-renamed-root"));
    await sync.quiesce(2);
    NodeAssert.equal(
      t.server.byPath("paper.pdf"),
      null,
      "PDF beside renamed compile root must be blocked without reconnecting",
    );
    NodeAssert.equal(sync.status("paper").state, "synced-with-skips");
    NodeAssert.ok(
      sync
        .status("paper")
        .skippedDetails.some((item) => item.path === "paper.pdf" && item.reason === "local-output"),
    );

    // Deleting the compile root makes the root uncertain -> must fail closed for other.pdf beside other.tex.
    t.server.remove("paper.tex");
    await sync.quiesce();
    t.write("other.pdf", Buffer.from("%PDF-uncertain-root"));
    await sync.quiesce(2);
    NodeAssert.equal(
      t.server.byPath("other.pdf"),
      null,
      "when compile root is uncertain, PDF beside any .tex must fail closed and not upload",
    );
  } finally {
    await t.close(sync);
  }
});

test("pre-poll removeEntity never deletes a newly git-ignored local working file", async () => {
  const ignoredSet = new Set<string>();
  const t = await setup(
    (server) => {
      server.addDoc("main.tex", "Main\n");
      server.addDoc("secret.tex", "Initial\n");
    },
    { ignored: ignoredSet },
  );
  const sync = t.sync().start();
  try {
    await until(() => sync.state === "synced", "initial sync");
    await sync.quiesce();
    // User adds ignore rule and writes private text; coauthor deletes remote doc BEFORE next poll.
    ignoredSet.add("secret.tex");
    t.write("secret.tex", "PRIVATE WORK MUST SURVIVE\n");
    t.server.remove("secret.tex");
    await sync.quiesce(2);
    NodeAssert.equal(
      t.read("secret.tex"),
      "PRIVATE WORK MUST SURVIVE\n",
      "pre-poll remote delete must never remove a newly ignored local working file",
    );
    NodeAssert.equal(
      t.server.byPath("secret.tex"),
      null,
      "ignored local working file must not be re-uploaded",
    );
  } finally {
    await t.close(sync);
  }
});

test("cold restart with changed remote root PDF ID never overwrites locally rebuilt PDF", async () => {
  const t = await setup((server) => {
    server.addDoc("main.tex", "Main\n");
    server.addFile("main.pdf", Buffer.from("%PDF-remote-v1"));
  });
  let sync = t.sync().start();
  try {
    await until(() => sync.state === "synced", "initial sync");
    await sync.stop();
    // Offline: local rebuilds main.pdf while remote replaces main.pdf with a new ID and bytes.
    t.write("main.pdf", Buffer.from("%PDF-local-rebuilt"));
    t.server.addFile("main.pdf", Buffer.from("%PDF-remote-v2"));
    sync = t.sync().start();
    await until(() => sync.state === "synced", "restart with changed remote root PDF");
    await sync.quiesce(2);
    NodeAssert.deepEqual(
      NodeFS.readFileSync(NodePath.join(t.root, "main.pdf")),
      Buffer.from("%PDF-local-rebuilt"),
      "cold restart must never overwrite locally rebuilt root PDF with stale remote build",
    );
    NodeAssert.deepEqual(
      t.server.bytes("main.pdf"),
      Buffer.from("%PDF-remote-v2"),
      "locally rebuilt root PDF must never overwrite remote asset",
    );
    NodeAssert.equal(sync.status("paper").state, "synced-with-skips");
    NodeAssert.ok(
      sync
        .status("paper")
        .skippedDetails.some((item) => item.path === "main.pdf" && item.reason === "local-output"),
    );
  } finally {
    await t.close(sync);
  }
});

test("newly created root build outputs surface in structured status without hard-coded English message", async () => {
  const t = await setup((server) => {
    server.addDoc("main.tex", "Main\n");
  });
  const sync = t.sync().start();
  try {
    await until(() => sync.state === "synced", "initial sync");
    NodeAssert.equal(sync.status("paper").state, "synced");
    NodeAssert.equal(sync.status("paper").skippedSummary, undefined);

    t.write("main.pdf", Buffer.from("%PDF-fresh-local"));
    await sync.quiesce(2);
    const withPdf = sync.status("paper");
    NodeAssert.equal(t.server.byPath("main.pdf"), null, "root build PDF must not upload");
    NodeAssert.equal(withPdf.state, "synced-with-skips");
    NodeAssert.ok(withPdf.skipped.includes("main.pdf"));
    NodeAssert.ok(
      withPdf.skippedDetails.some(
        (item) => item.path === "main.pdf" && item.reason === "local-output",
      ),
    );
    NodeAssert.deepEqual(withPdf.skippedSummary, { count: 1, reasons: ["local-output"] });
    NodeAssert.equal(withPdf.message, undefined);

    // Removing the local build output clears skipped status cleanly.
    NodeFS.rmSync(NodePath.join(t.root, "main.pdf"));
    await sync.quiesce();
    const cleaned = sync.status("paper");
    NodeAssert.equal(cleaned.state, "synced");
    NodeAssert.deepEqual(cleaned.skipped, []);
    NodeAssert.equal(cleaned.skippedSummary, undefined);
  } finally {
    await t.close(sync);
  }
});

test("automatic remote folder pruning is disabled: deleting last local child leaves empty remote folder intact", async () => {
  const t = await setup((server) => {
    server.addDoc("main.tex", "Main\n");
    server.addDoc("empty-after/only.tex", "Only child\n");
  });
  const folderId = t.server.byPath("empty-after")!.entity.id;
  const sync = t.sync().start();
  try {
    await until(() => sync.state === "synced", "initial sync");
    NodeFS.rmSync(NodePath.join(t.root, "empty-after"), { recursive: true, force: true });
    await sync.quiesce(3);
    NodeAssert.equal(t.server.byPath("empty-after/only.tex"), null, "deleted child removed");
    NodeAssert.ok(
      t.server.byId(folderId),
      "empty remote folder must never be pruned automatically",
    );
    NodeAssert.ok(
      !t.server.operations.some((op) => op.op === "delete" && op.id === folderId),
      "no folder DELETE operation may ever be sent",
    );
  } finally {
    await t.close(sync);
  }
});

test("offline coauthor rename of an excluded entity keeps both entity and old local path excluded", async () => {
  const ignoredSet = new Set(["secret.tex"]);
  const t = await setup(
    (server) => {
      server.addDoc("main.tex", "Main\n");
      server.addDoc("secret.tex", "Remote secret\n");
    },
    { ignored: ignoredSet },
  );
  t.write("secret.tex", "LOCAL PRIVATE SECRET\n");
  let sync = t.sync().start();
  try {
    await until(() => sync.state === "synced", "initial sync");
    NodeAssert.ok(sync.status("paper").skipped.includes("secret.tex"));
    await sync.stop();
    // Offline: coauthor renames excluded entity secret.tex -> allowed.tex while ignore rule stays on secret.tex.
    t.server.rename("secret.tex", "allowed.tex");
    ignoredSet.delete("secret.tex");
    sync = t.sync().start();
    await until(() => sync.state === "synced", "restart after offline excluded rename");
    await sync.quiesce(2);
    NodeAssert.equal(
      t.read("allowed.tex"),
      undefined,
      "renamed excluded entity must stay excluded on restart",
    );
    NodeAssert.equal(
      t.server.byPath("secret.tex"),
      null,
      "old local path must stay sticky-excluded and never upload",
    );
    NodeAssert.equal(t.read("secret.tex"), "LOCAL PRIVATE SECRET\n");
    NodeAssert.ok(sync.status("paper").skipped.includes("allowed.tex"));
    NodeAssert.ok(sync.status("paper").skipped.includes("secret.tex"));

    // Second restart (where persisted path is now allowed.tex === remote path): sticky flag must still hold.
    await sync.stop();
    sync = t.sync().start();
    await until(() => sync.state === "synced", "second restart after sticky excluded rename");
    await sync.quiesce(2);
    NodeAssert.equal(
      t.read("allowed.tex"),
      undefined,
      "sticky renamed exclusion must stay excluded across subsequent restarts even when path matches",
    );
    NodeAssert.ok(sync.status("paper").skipped.includes("allowed.tex"));
  } finally {
    await t.close(sync);
  }
});

test("leftover legacy excluded.json is ignored when valid sync-state.json exists and migrated files are renamed to *.migrated", async () => {
  const t = await setup((server) => {
    server.addDoc("main.tex", "Main\n");
    server.addDoc("notes.tex", "Notes\n");
  });
  let sync = t.sync().start();
  try {
    await until(() => sync.state === "synced", "initial sync creates sync-state.json");
    await sync.stop();
    const linkDir = NodePath.join(NodePath.dirname(t.root), "data", "links", t.link.id);
    NodeAssert.ok(NodeFS.existsSync(NodePath.join(linkDir, "sync-state.json")));
    // Drop a stale leftover excluded.json and base.json alongside valid sync-state.json.
    NodeFS.writeFileSync(NodePath.join(linkDir, "excluded.json"), JSON.stringify(["notes.tex"]));
    NodeFS.writeFileSync(NodePath.join(linkDir, "base.json"), JSON.stringify({}));
    sync = t.sync().start();
    await until(() => sync.state === "synced", "restart with leftover legacy files");
    await sync.quiesce();
    NodeAssert.equal(
      sync.status("paper").state,
      "synced",
      "leftover legacy excluded.json must be ignored when valid sync-state.json exists",
    );
    NodeAssert.ok(!sync.status("paper").skipped.includes("notes.tex"));
    t.write("notes.tex", "Notes edited after restart\n");
    await until(
      () => t.server.text("notes.tex") === "Notes edited after restart\n",
      "notes.tex continues syncing normally",
    );
    NodeAssert.ok(
      NodeFS.existsSync(NodePath.join(linkDir, "excluded.json.migrated")),
      "legacy excluded.json must be renamed to *.migrated, not deleted",
    );
    NodeAssert.ok(
      NodeFS.existsSync(NodePath.join(linkDir, "base.json.migrated")),
      "legacy base.json must be renamed to *.migrated, not deleted",
    );
  } finally {
    await t.close(sync);
  }
});

test("interrupted hardlink move on startup resolves ONLY with a journal intent; without intent leaves both names untouched and reports conflict", async () => {
  // Part A: WITH journal intent (pendingMoves) -> recovers cleanly as one entity without uploading duplicate.
  const t = await setup((server) => {
    server.addDoc("main.tex", "Main\n");
    server.addDoc("a.tex", "Shared inode content\n");
  });
  const idA = t.server.byPath("a.tex")!.entity.id;
  let sync = t.sync().start();
  try {
    await until(() => sync.state === "synced", "initial sync");
    await sync.stop();
    t.server.rename("a.tex", "b.tex");
    NodeFS.linkSync(NodePath.join(t.root, "a.tex"), NodePath.join(t.root, "b.tex"));
    NodeFS.writeFileSync(NodePath.join(t.root, "a.tex"), "Shared inode edited offline\n");
    // Persist the journal intent { id, from, to } that moveWithJournalIntent writes before linkSync.
    const prev = t.store.syncState(t.link.id);
    t.store.saveSyncState(
      t.link.id,
      { ...prev, pendingMoves: [{ id: idA, from: "a.tex", to: "b.tex" }] },
      new Map(),
    );
    sync = t.sync().start();
    await until(() => sync.state === "synced", "restart with journal intent");
    await sync.quiesce(2);
    NodeAssert.deepEqual(t.server.paths(), ["b.tex", "main.tex"]);
    NodeAssert.equal(t.read("b.tex"), "Shared inode edited offline\n");
    NodeAssert.equal(t.server.text("b.tex"), "Shared inode edited offline\n");
    NodeAssert.equal(t.read("a.tex"), undefined, "intent-matched duplicate hardlink cleaned up");
  } finally {
    await t.close(sync);
  }

  // Part B: WITHOUT journal intent -> NEVER unlinks either hardlink; leaves both untouched and records conflict.
  const tNoIntent = await setup((server) => {
    server.addDoc("main.tex", "Main\n");
    server.addDoc("a.tex", "User hardlink content\n");
  });
  let syncNoIntent = tNoIntent.sync().start();
  try {
    await until(() => syncNoIntent.state === "synced", "initial sync no-intent");
    await syncNoIntent.stop();
    tNoIntent.server.rename("a.tex", "b.tex");
    NodeFS.linkSync(NodePath.join(tNoIntent.root, "a.tex"), NodePath.join(tNoIntent.root, "b.tex"));
    syncNoIntent = tNoIntent.sync().start();
    await until(() => syncNoIntent.state === "synced", "restart without journal intent");
    await syncNoIntent.quiesce(2);
    NodeAssert.equal(
      tNoIntent.read("a.tex"),
      "User hardlink content\n",
      "without journal intent, hardlink a.tex must NEVER be unlinked",
    );
    NodeAssert.equal(
      tNoIntent.read("b.tex"),
      "User hardlink content\n",
      "without journal intent, hardlink b.tex must stay untouched",
    );
    NodeAssert.deepEqual(
      tNoIntent.server.paths(),
      ["b.tex", "main.tex"],
      "without journal intent, duplicate a.tex must not be uploaded",
    );
    NodeAssert.ok(
      syncNoIntent.status("paper").conflicts.length > 0,
      "unexplained hardlink pair must report a conflict",
    );
  } finally {
    await tNoIntent.close(syncNoIntent);
  }
});

test("moveNoClobber refuses EXDEV and missing linkSync without falling back to renameSync", () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-exdev-"));
  try {
    NodeFS.writeFileSync(NodePath.join(dir, "src.tex"), "SOURCE\n");
    let renameCalled = false;
    const exdevFs: OverleafFileSystem = {
      ...nodeFileSystem,
      linkSync: () => {
        throw Object.assign(new Error("EXDEV"), { code: "EXDEV" });
      },
      renameSync: () => {
        renameCalled = true;
      },
    };
    // Destination does NOT exist: EXDEV must still refuse rather than falling back to renameSync.
    NodeAssert.throws(
      () => moveNoClobber(dir, "src.tex", "dst-exdev.tex", exdevFs),
      (err: unknown) => err instanceof Error && err.name === "MoveUnsupportedError",
    );
    NodeAssert.equal(renameCalled, false, "EXDEV must never fall back to renameSync");
    NodeAssert.equal(NodeFS.existsSync(NodePath.join(dir, "dst-exdev.tex")), false);
    NodeAssert.equal(NodeFS.readFileSync(NodePath.join(dir, "src.tex"), "utf8"), "SOURCE\n");

    // Missing linkSync must also refuse without falling back to renameSync.
    const { linkSync: _omittedLinkSync, ...baseWithoutLink } = nodeFileSystem;
    const noLinkFs: OverleafFileSystem = {
      ...baseWithoutLink,
      renameSync: () => {
        renameCalled = true;
      },
    };
    NodeAssert.throws(
      () => moveNoClobber(dir, "src.tex", "dst-nolink.tex", noLinkFs),
      (err: unknown) => err instanceof Error && err.name === "MoveUnsupportedError",
    );
    NodeAssert.equal(renameCalled, false, "missing linkSync must never fall back to renameSync");
    NodeAssert.equal(NodeFS.existsSync(NodePath.join(dir, "dst-nolink.tex")), false);
    NodeAssert.equal(NodeFS.readFileSync(NodePath.join(dir, "src.tex"), "utf8"), "SOURCE\n");
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

test("no rootDoc_id with main.tex plus chapters/other.tex blocks other.pdf everywhere while syncing figure PDFs", async () => {
  const t = await setup((server) => {
    server.addDoc("main.tex", "\\documentclass{article}\n");
    server.addDoc("chapters/other.tex", "\\section{Other}\n");
    server.rootDoc = "";
  });
  const sync = t.sync().start();
  try {
    await until(() => sync.state === "synced", "initial sync without rootDoc_id");
    t.write("chapters/other.pdf", Buffer.from("%PDF-chapter-build"));
    t.write("other.pdf", Buffer.from("%PDF-root-build-of-chapter"));
    t.write("figures/diagram.pdf", Buffer.from("%PDF-standalone-figure"));
    await sync.quiesce(2);
    NodeAssert.equal(
      t.server.byPath("chapters/other.pdf"),
      null,
      "chapters/other.pdf must stay local-only permanently",
    );
    NodeAssert.equal(
      t.server.byPath("other.pdf"),
      null,
      "root other.pdf matching chapters/other.tex stem must stay local-only permanently",
    );
    NodeAssert.equal(
      t.server.text("figures/diagram.pdf"),
      "%PDF-standalone-figure",
      "figure PDF with no same-stem TeX must sync normally",
    );
    NodeAssert.ok(sync.status("paper").skipped.includes("chapters/other.pdf"));
    NodeAssert.ok(sync.status("paper").skipped.includes("other.pdf"));
  } finally {
    await t.close(sync);
  }
});

test("late main.pdf after rootDoc switch stays permanently local-only while main.tex exists", async () => {
  const t = await setup((server) => {
    server.addDoc("main.tex", "\\documentclass{article}\n");
    server.addDoc("paper.tex", "\\documentclass{article}\n");
    server.rootDoc = "main.tex";
  });
  const sync = t.sync().start();
  try {
    await until(() => sync.state === "synced", "initial sync");
    t.server.setRootDoc("paper.tex");
    await sync.quiesce();
    t.write("main.pdf", Buffer.from("%PDF-late-after-root-switch"));
    await sync.quiesce(2);
    NodeAssert.equal(
      t.server.byPath("main.pdf"),
      null,
      "late main.pdf after root switch must never upload while main.tex exists",
    );
    NodeAssert.ok(sync.status("paper").skipped.includes("main.pdf"));
  } finally {
    await t.close(sync);
  }
});

test("remote delete (live and cold, unchanged and edited) never moves or removes local files and records sticky remoteDeleted until explicit user choice", async () => {
  const ignoredSet = new Set<string>();
  const t = await setup(
    (server) => {
      server.addDoc("main.tex", "Main\n");
      server.addDoc("newly-ignored.tex", "Unchanged base text\n");
      server.addDoc("cold-unchanged.tex", "Cold unedited text\n");
      server.addDoc("cold-edited.tex", "Cold original text\n");
      server.addDoc("live-deleted.tex", "Live original text\n");
    },
    { ignored: ignoredSet },
  );
  const coldUnchangedId = t.server.byPath("cold-unchanged.tex")!.entity.id;
  const coldEditedId = t.server.byPath("cold-edited.tex")!.entity.id;
  const liveDeletedId = t.server.byPath("live-deleted.tex")!.entity.id;
  let sync = t.sync().start();
  try {
    await until(() => sync.state === "synced", "initial sync");
    // Live remote delete leaves working file untouched and blocks re-upload.
    t.write("live-deleted.tex", "Live locally edited text\n");
    t.server.remove("live-deleted.tex");
    await sync.quiesce(2);
    NodeAssert.equal(t.read("live-deleted.tex"), "Live locally edited text\n");
    NodeAssert.equal(
      t.server.byPath("live-deleted.tex"),
      null,
      "sticky remote-deleted blocks upload",
    );
    NodeAssert.equal(t.store.excluded(t.link.id)[liveDeletedId]?.reason, "remote-deleted");
    NodeAssert.equal(
      t.store.excluded(t.link.id)["path:live-deleted.tex"]?.reason,
      "remote-deleted",
    );

    await sync.stop();
    // Offline: add newly-ignored.tex to ignore rules, edit cold-edited.tex locally, remote deletes all three.
    ignoredSet.add("newly-ignored.tex");
    t.write("cold-edited.tex", "Cold locally edited text\n");
    t.server.remove("newly-ignored.tex");
    t.server.remove("cold-unchanged.tex");
    t.server.remove("cold-edited.tex");
    sync = t.sync().start();
    await until(() => sync.state === "synced", "restart after cold remote deletes");
    await sync.quiesce(2);
    NodeAssert.equal(t.read("newly-ignored.tex"), "Unchanged base text\n");
    NodeAssert.equal(t.read("cold-unchanged.tex"), "Cold unedited text\n");
    NodeAssert.equal(t.read("cold-edited.tex"), "Cold locally edited text\n");
    NodeAssert.equal(t.server.byPath("newly-ignored.tex"), null);
    NodeAssert.equal(t.server.byPath("cold-unchanged.tex"), null);
    NodeAssert.equal(t.server.byPath("cold-edited.tex"), null);
    const persisted = t.store.excluded(t.link.id);
    NodeAssert.equal(persisted[coldUnchangedId]?.reason, "remote-deleted");
    NodeAssert.equal(persisted["path:cold-unchanged.tex"]?.reason, "remote-deleted");
    NodeAssert.equal(persisted[coldEditedId]?.reason, "remote-deleted");
    NodeAssert.equal(persisted["path:cold-edited.tex"]?.reason, "remote-deleted");

    // Explicit user actions: Restore to Overleaf & Delete locally.
    await sync.restoreRemoteDeleted("cold-edited.tex");
    await sync.quiesce();
    NodeAssert.equal(t.server.text("cold-edited.tex"), "Cold locally edited text\n");
    await sync.deleteRemoteDeleted("cold-unchanged.tex");
    NodeAssert.equal(t.read("cold-unchanged.tex"), undefined);
  } finally {
    await t.close(sync);
  }
});

test("live delete of remote root PDF never unlinks local PDF and remote binary overwrite always backs up old base", async () => {
  const t = await setup((server) => {
    server.addDoc("main.tex", "Main\n");
    server.addFile("main.pdf", Buffer.from("%PDF-v1"));
    server.addFile("asset.bin", Buffer.from("asset-v1"));
  });
  const sync = t.sync().start();
  try {
    await until(() => sync.state === "synced", "initial sync");
    t.write("main.pdf", Buffer.from("%PDF-local-build"));
    await sync.quiesce();
    // Coauthor deletes main.pdf remotely and updates asset.bin while local asset.bin still matches old base.
    t.server.remove("main.pdf");
    t.server.addFile("asset.bin", Buffer.from("asset-v2"));
    await sync.quiesce(2);
    NodeAssert.deepEqual(
      NodeFS.readFileSync(NodePath.join(t.root, "main.pdf")),
      Buffer.from("%PDF-local-build"),
      "live remote delete of root PDF must never unlink local build output",
    );
    NodeAssert.deepEqual(
      NodeFS.readFileSync(NodePath.join(t.root, "asset.bin")),
      Buffer.from("asset-v2"),
    );
    const conflict = t.store.conflicts(t.link.id).find((c) => c.path === "asset.bin");
    NodeAssert.ok(
      conflict?.backup,
      "remote overwrite must always back up prior local file with no matches-old-base exemption",
    );
    NodeAssert.equal(t.store.readBackup(t.link.id, conflict.backup)?.toString("utf8"), "asset-v1");
  } finally {
    await t.close(sync);
  }
});

test("ignore rule added during upload awaits or before OT retry is blocked at send time inside mutations.ts", async () => {
  const ignoredSet = new Set<string>();
  const asyncOnlyIgnored = new Set<string>();
  let now = 1_700_000_000_000;
  const fakeClock = { ...systemClock, now: () => now };
  const t = await setup(
    (server) => {
      server.addDoc("main.tex", "Main\n");
      server.addDoc("retry.tex", "Retry v0\n");
    },
    { ignored: ignoredSet, deps: { clock: fakeClock } },
  );
  const sync = new PaperSync(
    t.link,
    t.root,
    t.store,
    {
      changed: () => {},
      busy: () => false,
      ignored: async (files) =>
        new Set(files.filter((file) => ignoredSet.has(file) || asyncOnlyIgnored.has(file))),
      ignoredSync: (file) => ignoredSet.has(file),
      status: () => {},
    },
    { clock: fakeClock },
  ).start();
  try {
    await until(() => sync.state === "synced", "initial sync");
    let ruleAddedDuringFolderAwait = false;
    let binRuleAddedDuringFolderAwait = false;
    t.server.before = (method, pathname) => {
      if (method === "POST" && pathname.endsWith("/folder")) {
        if (!ruleAddedDuringFolderAwait) {
          ruleAddedDuringFolderAwait = true;
          asyncOnlyIgnored.add("nested/late-ignore.tex");
        } else if (!binRuleAddedDuringFolderAwait) {
          binRuleAddedDuringFolderAwait = true;
          asyncOnlyIgnored.add("nested-bin/late-ignore.png");
        }
      }
    };
    t.write("nested/late-ignore.tex", "PRIVATE ADDED MID-AWAIT\n");
    await sync.quiesce(2);
    NodeAssert.equal(ruleAddedDuringFolderAwait, true, "ignore rule added during folderFor await");
    NodeAssert.equal(
      t.server.byPath("nested/late-ignore.tex"),
      null,
      "send-time async ignore check inside mutations.ts must abort doc upload after folderFor await",
    );

    t.write("nested-bin/late-ignore.png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]));
    await sync.quiesce(2);
    NodeAssert.equal(
      binRuleAddedDuringFolderAwait,
      true,
      "binary ignore rule added during folderFor await",
    );
    NodeAssert.equal(
      t.server.byPath("nested-bin/late-ignore.png"),
      null,
      "send-time async ignore check inside mutations.ts must abort binary uploadFile after folderFor await",
    );

    // OT retry send-time check: first OT update is dropped by server; ignore rule is added before retry.
    t.server.dropUpdate = true;
    t.write("retry.tex", "PRIVATE BEFORE OT RETRY\n");
    await sync.quiesce();
    NodeAssert.equal(t.server.text("retry.tex"), "Retry v0\n");
    t.server.dropUpdate = false;
    ignoredSet.add("retry.tex");
    now += 6_000;
    await sync.quiesce(2);
    NodeAssert.equal(
      t.server.text("retry.tex"),
      "Retry v0\n",
      "OT retry must re-evaluate ignore rules at send time inside mutations.ts",
    );
  } finally {
    await t.close(sync);
  }
});

test("case probe handles EIO without caching, caches confirmed answers per device ID, and probes different mounts separately", () => {
  let probeWrites = 0;
  let throwEio = true;
  const created = new Set<string>();
  const devForPath = (p: string) => (p.startsWith("/mountB") ? 5002 : 5001);
  const mockFs: OverleafFileSystem = {
    ...nodeFileSystem,
    statSync: (p) => {
      const dev = devForPath(p);
      if (p === "/mountA/dir1" || p === "/mountA/dir2" || p === "/mountB/sub") {
        return {
          isFile: () => false,
          isDirectory: () => true,
          isSymbolicLink: () => false,
          size: 0,
          mtimeMs: 0,
          mode: 0o755,
          ino: 1,
          dev,
        };
      }
      if (created.has(p)) {
        return {
          isFile: () => true,
          isDirectory: () => false,
          isSymbolicLink: () => false,
          size: 0,
          mtimeMs: 0,
          mode: 0o644,
          ino: 2,
          dev,
        };
      }
      // Uppercase probe path check:
      if (p.endsWith("A")) {
        if (dev === 5001 && throwEio) {
          throw Object.assign(new Error("EIO"), { code: "EIO" });
        }
        if (dev === 5002) {
          // mountB is case-insensitive (same inode for uppercase probe).
          return {
            isFile: () => true,
            isDirectory: () => false,
            isSymbolicLink: () => false,
            size: 0,
            mtimeMs: 0,
            mode: 0o644,
            ino: 2,
            dev,
          };
        }
      }
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    },
    writeFileSync: (p) => {
      probeWrites++;
      created.add(p);
    },
    rmSync: (p) => {
      created.delete(p);
    },
  };

  // 1. EIO on mountA must return true (fail-safe case-insensitive) and NOT cache.
  NodeAssert.equal(isCaseInsensitive("/mountA/dir1", mockFs), true);
  NodeAssert.equal(probeWrites, 1);

  // 2. Once EIO clears, re-probing mountA confirms case-sensitive (false) and caches by device ID.
  throwEio = false;
  NodeAssert.equal(isCaseInsensitive("/mountA/dir1", mockFs), false);
  NodeAssert.equal(probeWrites, 2);

  // 3. Another directory on the SAME device ID (5001) must hit the device cache (0 extra probes -> kills cache-by-path).
  NodeAssert.equal(isCaseInsensitive("/mountA/dir2", mockFs), false);
  NodeAssert.equal(probeWrites, 2, "same device ID must reuse cached probe result");

  // 4. Directory on a DIFFERENT device ID (5002) probes independently and returns true.
  NodeAssert.equal(isCaseInsensitive("/mountB/sub", mockFs), true);
  NodeAssert.equal(probeWrites, 3, "different device ID must probe separately");
});

test("journal durability requires file fsync and parent-directory fsync under simulated power loss", async () => {
  const unsyncedFiles = new Set<string>();
  const unsyncedRenames = new Map<string, string>();
  const crashFs: OverleafFileSystem = {
    ...nodeFileSystem,
    writeFileSync: (filePath, data, options) => {
      nodeFileSystem.writeFileSync(filePath, data, options);
      if (!options?.fsync) {
        unsyncedFiles.add(filePath);
      } else {
        unsyncedFiles.delete(filePath);
      }
    },
    renameSync: (fromPath, toPath) => {
      const parent = NodePath.dirname(toPath);
      const wasUnsynced = unsyncedFiles.has(fromPath);
      nodeFileSystem.renameSync(fromPath, toPath);
      unsyncedFiles.delete(fromPath);
      if (wasUnsynced) unsyncedFiles.add(toPath);
      unsyncedRenames.set(toPath, parent);
    },
    fsyncDirSync: (dirPath) => {
      nodeFileSystem.fsyncDirSync!(dirPath);
      for (const [target, parent] of unsyncedRenames) {
        if (parent === dirPath) unsyncedRenames.delete(target);
      }
    },
  };
  const simulatePowerLoss = () => {
    for (const file of new Set([...unsyncedFiles, ...unsyncedRenames.keys()])) {
      nodeFileSystem.rmSync(file, { force: true });
    }
    unsyncedFiles.clear();
    unsyncedRenames.clear();
  };

  const t = await setup((server) => {
    server.addDoc("main.tex", "Main\n");
    server.addDoc("secret.tex", "Remote secret\n");
  });
  const crashStoreDir = NodePath.join(NodePath.dirname(t.root), "crash-store");
  const { OverleafStore } = await import("../src/store.ts");
  const crashStore = new OverleafStore(crashStoreDir, { fs: crashFs });
  const link = crashStore.createLink({
    projectId: "paper",
    origin: t.server.origin,
    overleafId: t.server.projectId,
    name: "Crash paper",
  });
  crashStore.saveAccount({
    origin: t.server.origin,
    cookies: { overleaf_session2: t.server.session },
    userId: t.server.userId,
    email: "author@example.com",
    savedAt: 1,
  });
  const ignoredSet = new Set(["secret.tex"]);
  const sync = t
    .sync(
      new PaperSync(link, t.root, crashStore, {
        changed: () => {},
        busy: () => false,
        ignored: async (files) => new Set(files.filter((f) => ignoredSet.has(f))),
        ignoredSync: (f) => ignoredSet.has(f),
        status: () => {},
      }),
    )
    .start();
  try {
    await until(() => sync.state === "synced", "initial sync onto crashFs store");
    await sync.quiesce();
    // Simulate sudden power loss right after commit: unsynced writes or unsynced dir renames vanish!
    simulatePowerLoss();
    const journalPath = NodePath.join(crashStoreDir, "links", link.id, "sync-state.json");
    NodeAssert.ok(
      NodeFS.existsSync(journalPath),
      "sync-state.json must survive simulated power loss (requires both file fsync and dir fsync)",
    );
    const recovered = crashStore.syncState(link.id);
    NodeAssert.ok(Object.keys(recovered.base).length > 0, "base must survive simulated power loss");
    NodeAssert.ok(
      Object.values(recovered.excluded).some((e) => e.path === "secret.tex"),
      "excluded state must survive simulated power loss",
    );
  } finally {
    await t.close(sync);
  }
});

test("HTTP transport authorize() runs after token acquisition and CSRF 403 retry before hitting the wire", async () => {
  // 1. Ignore rule flipped during initial GET /project CSRF token fetch.
  let allowed = true;
  const requests: string[] = [];
  const http1 = new OverleafHttp(
    "https://www.overleaf.com",
    { overleaf_session2: "tok" },
    () => {},
    undefined,
    {
      transport: {
        request: async (url, reqOptions) => {
          requests.push(`${reqOptions.method} ${url.pathname}`);
          if (url.pathname === "/project") {
            allowed = false;
            return {
              status: 200,
              headers: {},
              data: Buffer.from('<meta name="ol-csrfToken" content="csrf-1">'),
            };
          }
          return { status: 200, headers: {}, data: Buffer.from("{}") };
        },
      },
    },
  );
  await NodeAssert.rejects(
    () =>
      http1.json("/project/507f1f77bcf86cd799439011/doc/1", {
        method: "DELETE",
        authorize: () => allowed,
      }),
    (err: unknown) => err instanceof MutationAbortedError,
  );
  NodeAssert.deepEqual(requests, ["GET /project"]);

  // 2. Ignore rule flipped during CSRF 403 retry token refresh.
  let retryAllowed = true;
  let postAttempts = 0;
  const retryRequests: string[] = [];
  const http2 = new OverleafHttp(
    "https://www.overleaf.com",
    { overleaf_session2: "tok" },
    () => {},
    undefined,
    {
      transport: {
        request: async (url, reqOptions) => {
          retryRequests.push(`${reqOptions.method} ${url.pathname}`);
          if (url.pathname === "/project") {
            if (postAttempts > 0) retryAllowed = false;
            return {
              status: 200,
              headers: {},
              data: Buffer.from(`<meta name="ol-csrfToken" content="csrf-${postAttempts}">`),
            };
          }
          postAttempts++;
          return { status: 403, headers: {}, data: Buffer.from("invalid csrf token") };
        },
      },
    },
  );
  await NodeAssert.rejects(
    () =>
      http2.json("/Project/507f1f77bcf86cd799439011/upload", {
        method: "POST",
        body: { json: { name: "retry-secret.tex" } },
        authorize: () => retryAllowed,
      }),
    (err: unknown) => err instanceof MutationAbortedError,
  );
  NodeAssert.equal(postAttempts, 1, "CSRF retry POST must be aborted after refreshed token");
  NodeAssert.deepEqual(retryRequests, [
    "GET /project",
    "POST /Project/507f1f77bcf86cd799439011/upload",
    "GET /project",
  ]);
});

test("local-only outputs: offline remote edit never modifies local main.bbl (uploadBbl off) and adding sub/FIG.TEX protects fig.pdf case-insensitively", async () => {
  // Part A: With uploadBbl off, offline remote edit to main.bbl must NEVER overwrite local main.bbl.
  const tBbl = await setup((server) => {
    server.addDoc("main.tex", "Main\n");
    server.addDoc("main.bbl", "remote-bbl-v1\n");
  });
  tBbl.write("main.bbl", "remote-bbl-v1\n");
  let syncBbl = tBbl.sync().start();
  try {
    await until(() => syncBbl.state === "synced", "initial bbl sync");
    await syncBbl.stop();
    tBbl.server.edit("main.bbl", insert("remote-bbl-v1", " + offline remote"));
    syncBbl = tBbl.sync().start();
    await until(() => syncBbl.state === "synced", "restart after offline remote bbl edit");
    await syncBbl.quiesce(2);
    NodeAssert.equal(
      tBbl.read("main.bbl"),
      "remote-bbl-v1\n",
      "with uploadBbl off, offline remote edit must never modify local main.bbl",
    );
    NodeAssert.ok(
      syncBbl
        .status("paper")
        .skippedDetails.some((item) => item.path === "main.bbl" && item.reason === "local-output"),
      "main.bbl must be skipped with reason local-output when uploadBbl is off",
    );
  } finally {
    await tBbl.close(syncBbl);
  }

  // Part B: Adding local sub/FIG.TEX immediately before remote delete of fig.pdf classifies fig.pdf
  // as local-output case-insensitively and leaves fig.pdf untouched.
  const tFig = await setup((server) => {
    server.addDoc("main.tex", "Main\n");
    server.addFile("fig.pdf", Buffer.from("%PDF-fig-v1"));
  });
  const syncFig = tFig.sync().start();
  try {
    await until(() => syncFig.state === "synced", "initial fig sync");
    NodeAssert.equal(tFig.read("fig.pdf"), "%PDF-fig-v1");
    // Write local sub/FIG.TEX right before live remote delete arrives (before any poll).
    tFig.write("sub/FIG.TEX", "\\documentclass{standalone}\n");
    tFig.server.remove("fig.pdf");
    await syncFig.quiesce(0);
    NodeAssert.equal(
      tFig.read("fig.pdf"),
      "%PDF-fig-v1",
      "fig.pdf must stay untouched when local sub/FIG.TEX exists before remote delete",
    );
    NodeAssert.ok(
      syncFig
        .status("paper")
        .skippedDetails.some((item) => item.path === "fig.pdf" && item.reason === "local-output"),
      "fig.pdf must be classified as local-output from current local sub/FIG.TEX stem",
    );
  } finally {
    await tFig.close(syncFig);
  }
});

test("journal EIO pauses reconciliation and surfaces error without falling back to legacy migration", async () => {
  const t = await setup((server) => {
    server.addDoc("main.tex", "Main\n");
  });
  const linkDir = NodePath.join(NodePath.dirname(t.root), "data", "links", t.link.id);
  NodeFS.writeFileSync(NodePath.join(linkDir, "base.json"), JSON.stringify({}));
  NodeFS.writeFileSync(NodePath.join(linkDir, "excluded.json"), JSON.stringify(["main.tex"]));
  NodeFS.writeFileSync(
    NodePath.join(linkDir, "sync-state.json"),
    JSON.stringify({ version: 1, base: {}, excluded: {} }),
  );
  const eioFs: OverleafFileSystem = {
    ...nodeFileSystem,
    readTextFileSync: (filePath) => {
      if (filePath.endsWith("sync-state.json")) {
        throw Object.assign(new Error("EIO: disk read failed"), { code: "EIO" });
      }
      return nodeFileSystem.readTextFileSync(filePath);
    },
  };
  const eioStore = new OverleafStore(NodePath.join(NodePath.dirname(t.root), "data"), {
    fs: eioFs,
  });
  NodeAssert.throws(
    () => eioStore.syncState(t.link.id),
    (err: unknown) => err instanceof JournalError,
  );
  const sync = t
    .sync(
      new PaperSync(t.link, t.root, eioStore, {
        changed: () => {},
        busy: () => false,
        ignored: async () => new Set(),
        status: () => {},
      }),
    )
    .start();
  try {
    await until(
      () => sync.state === "paused" && Boolean(sync.message),
      "journal EIO pauses sync and surfaces error",
    );
    NodeAssert.equal(
      t.read("main.tex"),
      undefined,
      "reconciliation must not proceed after journal EIO",
    );
  } finally {
    await t.close(sync);
  }
});

test("sticky exclusion keeps BOTH entity ID and path records across remote delete and restart", async () => {
  const ignoredSet = new Set(["secret.tex"]);
  const t = await setup(
    (server) => {
      server.addDoc("main.tex", "Main\n");
      server.addDoc("secret.tex", "Remote secret\n");
    },
    { ignored: ignoredSet },
  );
  const secretId = t.server.byPath("secret.tex")!.entity.id;
  t.write("secret.tex", "LOCAL SECRET\n");
  let sync = t.sync().start();
  try {
    await until(() => sync.state === "synced", "initial sync");
    NodeAssert.ok(secretId in t.store.excluded(t.link.id));
    t.server.remove("secret.tex");
    await sync.quiesce();
    const afterDelete = t.store.excluded(t.link.id);
    NodeAssert.ok(
      secretId in afterDelete,
      "sticky exclusion entity ID must be preserved after live remote delete",
    );
    NodeAssert.ok(
      "path:secret.tex" in afterDelete,
      "sticky exclusion path must be preserved after live remote delete",
    );
    await sync.stop();
    sync = t.sync().start();
    await until(() => sync.state === "synced", "restart after excluded remote delete");
    await sync.quiesce();
    const afterRestart = t.store.excluded(t.link.id);
    NodeAssert.ok(
      secretId in afterRestart,
      "sticky exclusion entity ID must survive restart after remote delete",
    );
    NodeAssert.ok(
      "path:secret.tex" in afterRestart,
      "sticky exclusion path must survive restart after remote delete",
    );
  } finally {
    await t.close(sync);
  }
});

test("case probe does not walk up past an unreadable mount and returns case-insensitive without caching", async () => {
  const t = await setup((server) => {
    server.addDoc("main.tex", "Main\n");
  });
  let rootProbes = 0;
  const mountFs: OverleafFileSystem = {
    ...nodeFileSystem,
    lstatSync: (filePath) => {
      if (filePath === NodePath.join(t.root, "unreadable-mount")) {
        throw Object.assign(new Error("EACCES: unreadable mount"), { code: "EACCES" });
      }
      return nodeFileSystem.lstatSync(filePath);
    },
    statSync: (filePath) => {
      if (filePath === t.root) {
        return {
          isFile: () => false,
          isDirectory: () => true,
          isSymbolicLink: () => false,
          size: 0,
          mtimeMs: 0,
          mode: 0o755,
          ino: 1,
          dev: 777_001,
        };
      }
      if (filePath.includes(".papilot-case-") && filePath.endsWith("-A")) {
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      }
      return nodeFileSystem.statSync(filePath);
    },
    writeFileSync: (filePath, data, opts) => {
      if (filePath.startsWith(t.root) && filePath.includes(".papilot-case-")) rootProbes++;
      nodeFileSystem.writeFileSync(filePath, data, opts);
    },
  };
  const sync = new PaperSync(
    t.link,
    t.root,
    t.store,
    {
      changed: () => {},
      busy: () => false,
      ignored: async () => new Set(),
      status: () => {},
    },
    { fs: mountFs },
  );
  try {
    const internal = sync as unknown as { isCaseInsensitive(subDir?: string): boolean };
    // Unreadable mount (EACCES) must NOT walk up to root (which is case-sensitive); must return true!
    NodeAssert.equal(
      internal.isCaseInsensitive("unreadable-mount"),
      true,
      "unreadable mount must return case-insensitive (true) without walking up to parent mount",
    );
    NodeAssert.equal(rootProbes, 0, "unreadable mount must not probe parent root directory");
    // Confirmed missing directory (ENOENT) DOES walk up to parent root (case-sensitive -> false).
    NodeAssert.equal(
      internal.isCaseInsensitive("missing-subdir"),
      false,
      "confirmed ENOENT subdir should walk up to parent mount",
    );
    NodeAssert.equal(rootProbes, 1);
  } finally {
    await t.close();
  }
});

test("store.backup uses O_CREAT|O_EXCL|O_NOFOLLOW with EEXIST collision retry and fsync", () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-backup-excl-"));
  try {
    let eexistInjected = false;
    let usedExcl = false;
    let usedFsync = false;
    let dirFsynced = false;
    const backupFs: OverleafFileSystem = {
      ...nodeFileSystem,
      writeFileSync: (filePath, data, options) => {
        if (filePath.includes(`${NodePath.sep}backups${NodePath.sep}`)) {
          usedExcl =
            typeof options?.flag === "number" &&
            (options.flag & TEMP_FILE_WRITE_FLAGS) === TEMP_FILE_WRITE_FLAGS;
          usedFsync = Boolean(options?.fsync);
          if (!eexistInjected) {
            eexistInjected = true;
            throw Object.assign(new Error("EEXIST"), { code: "EEXIST" });
          }
        }
        nodeFileSystem.writeFileSync(filePath, data, options);
      },
      fsyncDirSync: (dirPath) => {
        if (dirPath.endsWith(`${NodePath.sep}backups`)) dirFsynced = true;
        nodeFileSystem.fsyncDirSync!(dirPath);
      },
    };
    const store = new OverleafStore(dir, { fs: backupFs });
    const link = store.createLink({
      projectId: "p",
      origin: "https://www.overleaf.com",
      overleafId: "507f1f77bcf86cd799439011",
      name: "Backup test",
    });
    const name = store.backup(link.id, Buffer.from("prior bytes"));
    NodeAssert.equal(eexistInjected, true);
    NodeAssert.equal(usedExcl, true, "backup must write with O_CREAT|O_EXCL|O_NOFOLLOW");
    NodeAssert.equal(usedFsync, true, "backup must fsync file");
    NodeAssert.equal(dirFsynced, true, "backup must fsync backups directory");
    NodeAssert.equal(store.readBackup(link.id, name)?.toString("utf8"), "prior bytes");
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});
