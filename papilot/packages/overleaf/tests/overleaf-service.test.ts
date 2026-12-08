// @effect-diagnostics nodeBuiltinImport:off -- Coordinator tests exercise accounts, links, reservations, and imports against FakeOverleaf.
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { test } from "vite-plus/test";
import { OverleafCoordinator } from "../src/coordinator.ts";
import { projectLink } from "../src/http.ts";
import { OverleafStore } from "../src/store.ts";
import { defaultPlatform } from "../src/types.ts";
import { FakeOverleaf } from "./fixtures/overleaf-server.ts";
import { until } from "./fixtures/overleaf-sync-setup.ts";

interface TestProject {
  id: string;
  name: string;
  path: string;
  createdAt: number;
}

function setup(server: FakeOverleaf) {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-overleaf-service-"));
  const root = NodePath.join(dir, "paper");
  NodeFS.mkdirSync(root);
  const projects: TestProject[] = [{ id: "paper", name: "Paper", path: root, createdAt: 1 }];
  let touched = 0;
  const service = new OverleafCoordinator({
    persistence: new OverleafStore(NodePath.join(dir, "overleaf")),
    projects: {
      getPath: (id) => {
        const found = projects.find((item) => item.id === id);
        if (!found) throw new Error("Paper project not found.");
        return found.path;
      },
      listIds: () => projects.map((item) => item.id),
    },
    repository: {
      isBusy: () => false,
      ignored: async () => new Set(),
    },
    onFilesChanged: () => {
      touched++;
    },
  });
  return {
    dir,
    root,
    projects,
    service,
    touched: () => touched,
    close: async () => {
      await service.stop();
      await server.stop();
      NodeFS.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("Overleaf links name projects, invitations and token links on any server", () => {
  NodeAssert.deepEqual(projectLink("https://www.overleaf.com/project/0123456789ABCDEF01234567"), {
    origin: "https://www.overleaf.com",
    overleafId: "0123456789abcdef01234567",
  });
  NodeAssert.deepEqual(projectLink("overleaf.com/project/0123456789abcdef01234567/share#tok"), {
    origin: "https://www.overleaf.com",
    overleafId: "0123456789abcdef01234567",
    invite: "tok",
  });
  NodeAssert.deepEqual(projectLink("https://latex.example.edu/project/0123456789abcdef01234567"), {
    origin: "https://latex.example.edu",
    overleafId: "0123456789abcdef01234567",
  });
  NodeAssert.deepEqual(projectLink("http://localhost:8090/project/0123456789abcdef01234567"), {
    origin: "http://localhost:8090",
    overleafId: "0123456789abcdef01234567",
  });
  NodeAssert.deepEqual(projectLink("https://www.overleaf.com/read/abcdefgh"), {
    origin: "https://www.overleaf.com",
    token: "/read/abcdefgh",
  });
  NodeAssert.deepEqual(projectLink("https://www.overleaf.com/1234567890abcdefgh#xy"), {
    origin: "https://www.overleaf.com",
    token: "/1234567890abcdefgh",
    hash: "#xy",
  });
  NodeAssert.deepEqual(projectLink("0123456789abcdef01234567"), {
    origin: "https://www.overleaf.com",
    overleafId: "0123456789abcdef01234567",
  });
  NodeAssert.throws(
    () => projectLink("https://www.overleaf.com/project/0123456789abcdef01234567/share"),
    /incomplete/,
  );
  NodeAssert.throws(
    () => projectLink("https://www.overleaf.com/learn/latex"),
    /link of an Overleaf project/,
  );
  NodeAssert.throws(() => projectLink(""), /link of an Overleaf project/);
});

test("signing in checks the session, lists projects, and signing out ends only Papilot’s own session", async () => {
  const server = await new FakeOverleaf().start();
  const t = setup(server);
  try {
    await NodeAssert.rejects(
      t.service.signIn(server.origin, "overleaf_session2=wrong"),
      /did not accept/,
    );
    await t.service.signIn(server.origin, `overleaf_session2=${server.session}`);
    const pasted = server.session;
    await t.service.signOut(server.origin);
    NodeAssert.equal(server.session, pasted, "the browser the cookie came from stays signed in");
    NodeAssert.deepEqual(
      await t.service.signIn(server.origin, `overleaf_session2=${server.session}`, true),
      { origin: server.origin, email: "author@example.com" },
    );
    NodeAssert.deepEqual(t.service.state().accounts, [
      { origin: server.origin, email: "author@example.com" },
    ]);
    const fileStat = NodeFS.statSync(NodePath.join(t.dir, "overleaf", "accounts.json"));
    if (defaultPlatform() !== "win32") {
      NodeAssert.equal(fileStat.mode & 0o077, 0, "only the user can read the sessions");
    }
    NodeAssert.deepEqual(
      (await t.service.projects(server.origin)).map((item) => item.name),
      ["Fake paper"],
    );
    const session = server.session;
    await t.service.signOut(server.origin);
    NodeAssert.notEqual(server.session, session, "the session ended on Overleaf");
    NodeAssert.deepEqual(t.service.state().accounts, []);
    await NodeAssert.rejects(
      t.service.projects(server.origin),
      (error: Error & { signIn?: string }) => error.signIn === server.origin,
    );
  } finally {
    await t.close();
  }
});

test("linking compares first, keeps the chosen version, saves the other, and joins through an invitation", async () => {
  const server = await new FakeOverleaf().start();
  const t = setup(server);
  server.addDoc("main.tex", "Overleaf main\n");
  server.addDoc("shared.tex", "Same\n");
  server.addFile("figs/plot.png", Buffer.from([1, 2, 3]));
  server.member = false;
  NodeFS.writeFileSync(NodePath.join(t.root, "main.tex"), "Local main\n");
  NodeFS.writeFileSync(NodePath.join(t.root, "shared.tex"), "Same\n");
  NodeFS.writeFileSync(NodePath.join(t.root, "notes.tex"), "Local only\n");
  NodeFS.writeFileSync(NodePath.join(t.root, "main.pdf"), "%PDF");
  try {
    await NodeAssert.rejects(
      t.service.compare("paper", `${server.origin}/project/${server.projectId}`),
      (error: Error & { signIn?: string }) => error.signIn === server.origin,
    );
    await t.service.signIn(server.origin, `overleaf_session2=${server.session}`);
    const invitation = `${server.origin}/project/${server.projectId}/share#${server.invite}`;
    const comparison = await t.service.compare("paper", invitation);
    NodeAssert.equal(server.member, true, "the invitation joined the project");
    NodeAssert.deepEqual(
      { ...comparison, origin: undefined, overleafId: undefined },
      {
        name: "Fake paper",
        same: 1,
        overleaf: ["figs/plot.png"],
        local: ["notes.tex"],
        different: ["main.tex"],
        origin: undefined,
        overleafId: undefined,
      },
    );
    await t.service.link("paper", invitation, "overleaf");
    await until(() => t.service.state().syncs[0]?.state === "synced-with-skips", "the sync");
    NodeAssert.ok(t.service.state().syncs[0]!.skipped.includes("main.pdf"));
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(t.root, "main.tex"), "utf8"),
      "Overleaf main\n",
    );
    NodeAssert.deepEqual(
      NodeFS.readFileSync(NodePath.join(t.root, "figs/plot.png")),
      Buffer.from([1, 2, 3]),
    );
    await until(() => server.text("notes.tex") === "Local only\n", "the upload");
    NodeAssert.ok(!server.paths().includes("main.pdf"));
    const [saved] = t.service.state().syncs[0]!.conflicts;
    NodeAssert.ok(saved);
    NodeAssert.deepEqual(
      { path: saved.path, kind: saved.kind },
      { path: "main.tex", kind: "file" },
    );
    await t.service.useMine("paper", saved.id);
    await until(
      () => server.text("main.tex") === "Local main\n",
      "the restored version on Overleaf",
    );
    await NodeAssert.rejects(t.service.link("paper", invitation, "overleaf"), /already synced/);
    const other = await new FakeOverleaf().start();
    try {
      other.addDoc("main.tex", "Other main\n");
      await t.service.signIn(other.origin, `overleaf_session2=${other.session}`);
      const elsewhere = `${other.origin}/project/${other.projectId}`;
      await NodeAssert.rejects(t.service.compare("paper", elsewhere), /already synced/);
      await NodeAssert.rejects(
        t.service.compare("paper", invitation, true),
        /already syncs with this/,
      );
      NodeAssert.deepEqual((await t.service.compare("paper", elsewhere, true)).different, [
        "main.tex",
      ]);
      await t.service.link("paper", elsewhere, "local", true);
      await until(
        () =>
          t.service.state().syncs[0]?.overleafId === other.projectId &&
          t.service.state().syncs[0]?.state === "synced-with-skips",
        "the sync with the other project",
      );
      NodeAssert.equal(t.service.state().syncs.length, 1);
      await until(() => server.clients.size === 0, "the first project left");
      await until(
        () =>
          other.text("main.tex") === "Local main\n" && other.text("notes.tex") === "Local only\n",
        "the paper on the other project",
      );
      t.service.unlink("paper");
    } finally {
      await other.stop();
    }
    NodeAssert.deepEqual(t.service.state().syncs, []);
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(t.root, "main.tex"), "utf8"),
      "Local main\n",
      "unlinking leaves the files",
    );
  } finally {
    await t.close();
  }
});

test("signing in as another account reconnects active syncs with that account’s access", async () => {
  const server = await new FakeOverleaf().start();
  const t = setup(server);
  server.addDoc("main.tex", "Shared main\n");
  NodeFS.writeFileSync(NodePath.join(t.root, "main.tex"), "Shared main\n");
  try {
    await t.service.signIn(server.origin, `overleaf_session2=${server.session}`);
    await t.service.link("paper", `${server.origin}/project/${server.projectId}`, "local");
    await until(
      () => t.service.state().syncs[0]?.state === "synced",
      "the original account’s sync",
    );
    const [previousClient] = server.clients;
    NodeAssert.ok(previousClient);

    server.userId = "0123456789abcdef01234567";
    server.session = "second-account-session";
    server.member = false;
    await t.service.signIn(server.origin, `overleaf_session2=${server.session}`);
    await until(
      () => !server.clients.has(previousClient),
      "the previous account’s connection to close",
    );
    await until(
      () => t.service.state().syncs[0]?.state === "no-access",
      "the new account’s project access",
    );
    NodeAssert.equal(t.service.store.account(server.origin)?.userId, server.userId);
    NodeAssert.equal(server.text("main.tex"), "Shared main\n");
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(t.root, "main.tex"), "utf8"),
      "Shared main\n",
    );

    server.member = true;
    t.service.retry("paper");
    await until(() => t.service.state().syncs[0]?.state === "synced", "the new account’s sync");
    NodeFS.writeFileSync(NodePath.join(t.root, "main.tex"), "Second account edit\n");
    await until(
      () => server.text("main.tex") === "Second account edit\n",
      "the new account’s edit",
    );
  } finally {
    await t.close();
  }
});

test("prepared imports can be abandoned or resumed but only one can start a sync", async () => {
  const server = await new FakeOverleaf().start();
  const t = setup(server);
  server.addDoc("main.tex", "Shared main\n");
  const other = NodePath.join(t.dir, "other");
  NodeFS.mkdirSync(other);
  t.projects.push({ id: "other", name: "Other paper", path: other, createdAt: 1 });
  try {
    await t.service.signIn(server.origin, `overleaf_session2=${server.session}`);
    const url = `${server.origin}/project/${server.projectId}`;
    const imported = await t.service.download(url, t.root);
    const another = await t.service.download(url, other);
    t.service.attach(imported.linkId, "paper");
    await until(() => t.service.state().syncs[0]?.state === "synced", "the imported paper’s sync");
    const sync = t.service.sync("paper");
    t.service.attach(imported.linkId, "paper");
    NodeAssert.equal(
      t.service.sync("paper"),
      sync,
      "a retried finalize receipt keeps the active sync",
    );
    NodeAssert.throws(
      () => t.service.attach(another.linkId, "other"),
      /Another paper is already synced/,
    );
    await NodeAssert.rejects(t.service.download(url, other), /Another paper is already synced/);
    await NodeAssert.rejects(
      t.service.link("other", url, "local"),
      /Another paper is already synced/,
    );
    t.service.discard(another.linkId);
    NodeAssert.equal(t.service.store.links().length, 1);
    NodeAssert.equal(t.service.state().syncs.length, 1);
  } finally {
    await t.close();
  }
});

test("concurrent links and imports cannot claim the same Overleaf project twice", async () => {
  const server = await new FakeOverleaf().start();
  const t = setup(server);
  server.addDoc("main.tex", "Shared main\n");
  const other = NodePath.join(t.dir, "other");
  NodeFS.mkdirSync(other);
  t.projects.push({ id: "other", name: "Other paper", path: other, createdAt: 1 });
  try {
    await t.service.signIn(server.origin, `overleaf_session2=${server.session}`);
    const url = `${server.origin}/project/${server.projectId}`;
    const imports = await Promise.allSettled([
      t.service.download(url, t.root),
      t.service.download(url, other),
    ]);
    NodeAssert.equal(imports.filter((result) => result.status === "fulfilled").length, 1);
    NodeAssert.equal(imports.filter((result) => result.status === "rejected").length, 1);
    for (const result of imports) {
      if (result.status === "fulfilled") t.service.discard(result.value.linkId);
    }
    NodeAssert.equal(
      t.service.store.links().length,
      0,
      "discarding releases the import’s reservation",
    );

    const links = await Promise.allSettled([
      t.service.link("paper", url, "overleaf"),
      t.service.link("other", url, "overleaf"),
    ]);
    NodeAssert.equal(links.filter((result) => result.status === "fulfilled").length, 1);
    NodeAssert.equal(links.filter((result) => result.status === "rejected").length, 1);
    NodeAssert.equal(t.service.store.links().length, 1);
    NodeAssert.equal(t.service.state().syncs.length, 1);
  } finally {
    await t.close();
  }
});

test("finalizing an import reserves the project before registration and releases failed attempts", async () => {
  const server = await new FakeOverleaf().start();
  const t = setup(server);
  server.addDoc("main.tex", "Shared main\n");
  const other = NodePath.join(t.dir, "other");
  NodeFS.mkdirSync(other);
  t.projects.push({ id: "other", name: "Other paper", path: other, createdAt: 1 });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    await t.service.signIn(server.origin, `overleaf_session2=${server.session}`);
    const url = `${server.origin}/project/${server.projectId}`;
    const first = await t.service.download(url, t.root);
    const second = await t.service.download(url, other);
    await NodeAssert.rejects(
      t.service.finishImport(first.linkId, async () => {
        throw new Error("Registration failed");
      }),
      /Registration failed/,
    );
    let registrations = 0;
    let competingRegistrations = 0;
    const finish = t.service.finishImport(first.linkId, async () => {
      registrations++;
      await gate;
      return t.projects[0]!;
    });
    const retry = t.service.finishImport(first.linkId, async () => {
      registrations++;
      return t.projects[0]!;
    });
    await NodeAssert.rejects(
      t.service.finishImport(second.linkId, async () => {
        competingRegistrations++;
        return t.projects[1]!;
      }),
      /Another paper is already synced/,
    );
    NodeAssert.equal(competingRegistrations, 0, "the competing paper is never registered");
    release();
    NodeAssert.equal(await finish, await retry);
    NodeAssert.equal(registrations, 1, "a duplicate in-flight receipt shares registration");
    await until(() => t.service.state().syncs[0]?.state === "synced", "the finalized sync");
    const sync = t.service.sync("paper");
    NodeAssert.equal(
      await t.service.finishImport(first.linkId, async () => t.projects[0]!),
      t.projects[0]!,
    );
    NodeAssert.equal(t.service.sync("paper"), sync, "a retried completed receipt keeps its sync");
  } finally {
    release();
    await t.close();
  }
});

// Tests Overleaf download/finalization directly; PaperImports draft workflow (src/server/imports.ts) is outside this package.
test("an import downloads the project at its own paths and syncs once the paper is added", async () => {
  const server = await new FakeOverleaf().start();
  const t = setup(server);
  server.addDoc(
    "paper/main.tex",
    "\\documentclass{article}\n\\begin{document}\nHi\n\\end{document}\n",
  );
  server.addDoc(
    "paper/appendix.tex",
    "\\documentclass{article}\n\\begin{document}\nMore\n\\end{document}\n",
  );
  server.rootDoc = "paper/main.tex";
  server.compiler = "xelatex";
  await t.service.signIn(server.origin, `overleaf_session2=${server.session}`);
  const importDir = NodePath.join(t.dir, "imported-paper");
  NodeFS.mkdirSync(importDir);
  try {
    const downloaded = await t.service.download(
      `${server.origin}/project/${server.projectId}`,
      importDir,
    );
    NodeAssert.equal(downloaded.name, "Fake paper");
    NodeAssert.ok(NodeFS.existsSync(NodePath.join(importDir, "paper/main.tex")));
    NodeAssert.deepEqual(
      { main: downloaded.main, compiler: downloaded.compiler },
      { main: "paper/main.tex", compiler: "xelatex" },
      "Overleaf’s main document and compiler",
    );
    const register = async () => {
      const existing = t.projects.find((project) => project.path === importDir);
      if (existing) return existing;
      const project: TestProject = {
        id: "imported",
        name: downloaded.name,
        path: importDir,
        createdAt: 2,
      };
      t.projects.push(project);
      return project;
    };
    const imported = await t.service.finishImport(downloaded.linkId, register);
    await until(
      () =>
        t.service
          .state()
          .syncs.some((sync) => sync.projectId === "imported" && sync.state === "synced"),
      "the attached sync",
    );
    const sync = t.service.sync(imported.id);
    NodeAssert.equal(
      await t.service.finishImport(downloaded.linkId, register),
      imported,
      "a lost finalize response can retry its receipt",
    );
    NodeAssert.equal(t.service.sync(imported.id), sync);
    NodeFS.writeFileSync(
      NodePath.join(importDir, "paper/main.tex"),
      "\\documentclass{article}\n\\begin{document}\nHello\n\\end{document}\n",
    );
    await until(() => server.text("paper/main.tex")!.includes("Hello"), "the edit after import");
    const failedDir = NodePath.join(t.dir, "failed-import");
    NodeFS.mkdirSync(failedDir);
    await NodeAssert.rejects(
      t.service.download(`${server.origin}/project/${"f".repeat(24)}`, failedDir),
    );
    NodeAssert.equal(t.service.store.links().filter((link) => !link.projectId).length, 0);
  } finally {
    await t.close();
  }
});
