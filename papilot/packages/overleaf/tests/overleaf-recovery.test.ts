// @effect-diagnostics nodeBuiltinImport:off -- Sync recovery tests exercise PaperSync against local loopback FakeOverleaf and temp dirs.
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { test } from "vite-plus/test";
import { pause, setup, until, watchEvery } from "./fixtures/overleaf-sync-setup.ts";

test("a missing or emptied folder and symbolic links never delete files on Overleaf", async () => {
  const t = await setup((server) => {
    server.addDoc("main.tex", "Main\n");
    server.addDoc("sections/intro.tex", "Intro\n");
    server.addFile("fig.png", Buffer.from([1, 2, 3]));
  });
  const sync = t.sync().start();
  await until(() => sync.state === "synced", "the first sync");
  const paths = t.server.paths();
  NodeFS.renameSync(t.root, `${t.root}-moved`);
  await until(() => sync.state === "paused", "the pause for the missing folder");
  await pause(2500);
  NodeAssert.deepEqual(t.server.paths(), paths);
  NodeFS.renameSync(`${t.root}-moved`, t.root);
  await until(() => sync.state === "synced", "the sync once the folder is back", 15000);
  const shared = NodePath.join(NodePath.dirname(t.root), "shared-sections");
  NodeFS.renameSync(NodePath.join(t.root, "sections"), shared);
  NodeFS.symlinkSync(shared, NodePath.join(t.root, "sections"));
  await pause(3000);
  NodeAssert.deepEqual(t.server.paths(), paths);
  NodeAssert.ok(!t.server.requests.some((request) => request.startsWith("DELETE")));
  await t.close(sync);
});

test("the connection can drop while reconciling, and syncing picks up again", async () => {
  let dropped = false;
  const t = await setup((server) => {
    server.addDoc("main.tex", "Hello\n");
    server.addFile("fig.png", Buffer.from([1, 2, 3]));
    server.before = async (_method, route) => {
      if (!dropped && route.includes("/file/")) {
        dropped = true;
        server.disconnectAll();
        await pause(200);
      }
    };
  });
  const sync = t.sync().start();
  await until(
    () => dropped && sync.state === "synced" && t.server.clients.size === 1,
    "the sync after the drop",
    15000,
  );
  t.write("main.tex", "Hello local\n");
  t.server.edit("main.tex", () => [{ p: 0, i: "Remote " }]);
  await until(
    () =>
      t.server.text("main.tex") === "Remote Hello local\n" &&
      t.read("main.tex") === "Remote Hello local\n",
    "convergence after the drop",
    15000,
  );
  await t.close(sync);
});

test("an edit Overleaf applies late, after a reconnect, is not applied twice", async () => {
  const t = await setup((server) => {
    server.addDoc("main.tex", "alpha\n");
  });
  const sync = t.sync().start();
  await until(() => sync.state === "synced", "the first sync");
  t.server.deferUpdate = true;
  t.write("main.tex", "alpha beta\n");
  await until(() => t.server.deferred !== null, "the edit held by Overleaf");
  t.server.disconnectAll();
  await until(
    () => t.server.text("main.tex") === "alpha beta\n" && sync.status("paper").state === "synced",
    "the late edit applied once",
    20000,
  );
  t.write("main.tex", "alpha beta\ngamma\n");
  await until(() => t.server.text("main.tex") === "alpha beta\ngamma\n", "the next edit");
  NodeAssert.equal(t.read("main.tex"), "alpha beta\ngamma\n");
  await t.close(sync);
});

test("an edit Overleaf never confirms is sent again", async () => {
  const t = await setup((server) => {
    server.addDoc("main.tex", "one\n");
  });
  const sync = t.sync().start();
  await until(() => sync.state === "synced", "the first sync");
  t.server.dropUpdate = true;
  t.write("main.tex", "one two\n");
  await until(
    () => t.server.text("main.tex") === "one two\n" && sync.status("paper").state === "synced",
    "the resent edit",
    12000,
  );
  await t.close(sync);
});

test("stopping while connecting leaves the folder and the link alone", async () => {
  const t = await setup((server) => {
    server.addDoc("main.tex", "Remote\n");
    server.before = async (_method, route) => {
      if (route === `/project/${server.projectId}`) await pause(500);
    };
  });
  const sync = t.sync().start();
  await pause(100);
  await sync.stop();
  t.store.removeLink(t.link.id);
  await pause(2000);
  NodeAssert.equal(t.read("main.tex"), undefined);
  NodeAssert.equal(t.server.clients.size, 0);
  NodeAssert.equal(t.store.link(t.link.id), undefined);
  await t.close();
});

test("a coauthor moving a file to a name this folder does not sync keeps it on Overleaf", async () => {
  const t = await setup((server) => {
    server.addDoc("main.tex", "Main\n");
    server.addDoc("latexmkrc", "$pdf_mode = 5;\n");
  });
  const sync = t.sync().start();
  await until(() => sync.state === "synced" && t.read("latexmkrc") !== undefined, "the first sync");
  t.server.rename("latexmkrc", ".latexmkrc");
  await until(() => t.read("latexmkrc") === undefined, "the file leaving the folder");
  await pause(2500);
  NodeAssert.deepEqual(t.server.paths(), [".latexmkrc", "main.tex"]);
  NodeAssert.ok(!t.server.requests.some((request) => request.startsWith("DELETE")));
  NodeAssert.deepEqual(
    sync.status("paper").conflicts.map((conflict) => conflict.path),
    ["latexmkrc"],
    "kept to put back",
  );
  await t.close(sync);
});

test("characters Overleaf already stores stay, and files created while reconciling are uploaded", async () => {
  let written = false;
  const t = await setup((server) => {
    server.addDoc("main.tex", "Let $x \\in 𝔸$.\n");
    server.addFile("fig.png", Buffer.from([1, 2, 3]));
    server.before = async (_method, route) => {
      if (!written && route.includes("/file/")) {
        written = true;
        NodeFS.writeFileSync(NodePath.join(t.root, "new-figure.png"), Buffer.from([9, 9, 9]));
      }
    };
  });
  const sync = t.sync().start();
  await until(
    () => sync.state === "synced" && t.server.paths().includes("new-figure.png"),
    "the upload of the file made meanwhile",
  );
  NodeAssert.equal(t.read("main.tex"), "Let $x \\in 𝔸$.\n");
  await pause(1500);
  NodeAssert.equal(t.server.text("main.tex"), "Let $x \\in 𝔸$.\n");
  await t.close(sync);
});

test("a file Overleaf refuses is set aside without holding up the rest", async () => {
  const t = await setup((server) => {
    server.addDoc("main.tex", "Main\n");
    server.failUpload.add("data.bin");
  });
  const sync = t.sync().start();
  await until(() => sync.state === "synced", "the first sync");
  t.write("data.bin", Buffer.from([0, 1, 2, 3]));
  t.write("new.tex", "New\n");
  await until(
    () => t.server.text("new.tex") === "New\n" && sync.status("paper").skipped.includes("data.bin"),
    "the other upload",
  );
  t.write("main.tex", "Main edited\n");
  await until(() => t.server.text("main.tex") === "Main edited\n", "later edits");
  await t.close(sync);
});

test("history-ot edits go as tracked changes while Overleaf tracks this author", async () => {
  const t = await setup((server) => {
    server.addDoc("main.tex", "keep this word please", "history-ot");
    server.trackChanges = true;
  });
  const sync = t.sync().start();
  await until(() => sync.state === "synced", "the first sync");
  t.write("main.tex", "keep this please");
  await until(() => t.server.text("main.tex") === "keep this please", "the tracked deletion");
  const doc = t.server.byPath("main.tex")!.entity as unknown as {
    text: { content: string; deleted: Uint8Array };
  };
  NodeAssert.equal(
    doc.text.content,
    "keep this word please",
    "the removed word stays as a suggestion",
  );
  await pause(1200);
  NodeAssert.equal(t.read("main.tex"), "keep this please");
  await t.close(sync);
});

test("a file rewritten through an empty moment never empties Overleaf, and a rename of case only holds", async () => {
  const t = await setup((server) => {
    server.addDoc("main.tex", "Some text\n");
    server.addFile("fig.png", Buffer.from([1, 2, 3]));
  });
  const sync = t.sync().start();
  await until(() => sync.state === "synced", "the first sync");
  let emptied = false;
  const stopWatching = watchEvery(10, () => {
    if (t.server.text("main.tex") === "") emptied = true;
  });
  t.write("main.tex", "");
  await pause(600);
  t.write("main.tex", "Some new text\n");
  await until(() => t.server.text("main.tex") === "Some new text\n", "the rewritten file");
  stopWatching();
  NodeAssert.equal(emptied, false);
  t.server.rename("fig.png", "Fig.png");
  await until(() => NodeFS.readdirSync(t.root).includes("Fig.png"), "the case change here");
  await pause(2500);
  NodeAssert.deepEqual(t.server.paths(), ["Fig.png", "main.tex"]);
  NodeAssert.ok(NodeFS.readdirSync(t.root).includes("Fig.png"));
  await t.close(sync);
});
