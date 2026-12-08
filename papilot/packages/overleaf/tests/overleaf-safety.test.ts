// @effect-diagnostics nodeBuiltinImport:off -- Sync safety tests exercise PaperSync against local loopback FakeOverleaf and temp dirs.
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { test } from "vite-plus/test";
import { TEMP_FILE_WRITE_FLAGS, move as moveSafe, write as writeSafe } from "../src/files.ts";
import { defaultPlatform, nodeFileSystem, type OverleafFileSystem } from "../src/types.ts";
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

test("case-only folder rename updates on-disk casing even with a leftover symlink and never reverts on later sync or restart", async () => {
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
    await pause(1200);
    t.server.rename("chap", "Chap");
    await until(
      () => NodeFS.readdirSync(t.root).includes("Chap"),
      "folder renamed to Chap on disk",
    );
    NodeAssert.ok(!NodeFS.readdirSync(t.root).includes("chap"));
    NodeAssert.equal(NodeFS.lstatSync(NodePath.join(t.root, "Chap/ext")).isSymbolicLink(), true);
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(outside, "secret.txt"), "utf8"),
      "OUTSIDE\n",
    );
    await pause(2500);
    NodeAssert.deepEqual(t.server.paths(), ["Chap/a.tex", "main.tex"]);
    await sync.stop();
    sync = t.sync().start();
    await until(() => sync.state === "synced", "reconcile after case-only folder rename");
    await pause(1500);
    NodeAssert.ok(NodeFS.readdirSync(t.root).includes("Chap"));
    NodeAssert.ok(!NodeFS.readdirSync(t.root).includes("chap"));
    NodeAssert.deepEqual(t.server.paths(), ["Chap/a.tex", "main.tex"]);

    // File-level helper also updates ancestor folder casing when only case differs.
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-case-move-"));
    try {
      NodeFS.mkdirSync(NodePath.join(dir, "sub"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(dir, "sub/only.tex"), "Only\n");
      moveSafe(dir, "sub/only.tex", "Sub/only.tex");
      NodeAssert.deepEqual(NodeFS.readdirSync(dir), ["Sub"]);
      NodeAssert.equal(NodeFS.readFileSync(NodePath.join(dir, "Sub/only.tex"), "utf8"), "Only\n");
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
    { ignored: ["draft/paper.tex", "published/paper.tex"] },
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

test("fresh project downloads pre-existing remote PDF alongside its TeX source", async () => {
  const t = await setup((server) => {
    server.addDoc("main.tex", "Main\n");
    server.addFile("main.pdf", Buffer.from("%PDF-remote"));
  });
  const sync = t.sync().start();
  try {
    await until(() => sync.state === "synced", "initial fresh sync");
    NodeAssert.equal(t.read("main.tex"), "Main\n");
    NodeAssert.equal(t.read("main.pdf"), "%PDF-remote");
    NodeAssert.deepEqual(sync.status("paper").skipped, []);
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

test("rebuilding a pre-existing downloaded PDF never overwrites or deletes the remote PDF online or across restart", async () => {
  const t = await setup((server) => {
    server.addDoc("main.tex", "Main\n");
    server.addFile("main.pdf", Buffer.from("%PDF-remote"));
  });
  let sync = t.sync().start();
  try {
    await until(() => sync.state === "synced", "initial fresh sync");
    NodeAssert.equal(t.read("main.pdf"), "%PDF-remote");
    // Rebuilding main.pdf locally must never upload to Overleaf during live polling.
    t.write("main.pdf", Buffer.from("%PDF-rebuilt"));
    await pause(2500);
    NodeAssert.equal(t.server.text("main.pdf"), "%PDF-remote");
    NodeAssert.equal(t.read("main.pdf"), "%PDF-rebuilt");
    // Restarting must also keep the remote PDF untouched and never upload local build bytes.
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

test("renaming a tracked doc into an ignored path and then to an allowed path resumes sync in-session", async () => {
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
    await until(
      () => t.read("public.tex") === "Round-trip body\n",
      "resumed syncing in-session on move to allowed path",
    );
    NodeAssert.ok(!sync.status("paper").skipped.includes("public.tex"));
    t.write("public.tex", "Edited after resume\n");
    await until(() => t.server.text("public.tex") === "Edited after resume\n", "local edit synced");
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
    NodeAssert.deepEqual(persisted[draftId], {
      path: "private.tex",
      mode: "skip-remote-only",
    });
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
    },
    { ignored: ["paper.tex"] },
  );
  const sync = t.sync().start();
  try {
    await until(() => sync.state === "synced", "initial sync");
    NodeAssert.equal(t.read("paper.tex"), undefined);
    NodeAssert.equal(t.read("paper.pdf"), "%PDF-remote");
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
    NodeAssert.equal(t.read("main.bbl"), "remote-bbl-v0\n");
    t.write("main.bbl", "LOCAL-REBUILT-BBL\n");
    await pause(1500);
    t.server.edit("main.bbl", insert("remote-bbl-v0", " + coauthor"));
    await pause(1500);
    NodeAssert.equal(t.server.text("main.bbl"), "remote-bbl-v0 + coauthor\n");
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
    NodeAssert.deepEqual(t.store.excluded(t.link.id)[pdfId], {
      path: "main.pdf",
      mode: "skip-remote-only",
    });
  } finally {
    await t.close(sync);
  }
});
