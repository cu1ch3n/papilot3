// @effect-diagnostics nodeBuiltinImport:off -- Uses node:assert/strict matching the ported test suite.
import * as NodeAssert from "node:assert/strict";
import { test } from "vite-plus/test";
import { carry, tidy, type Span } from "../src/authors.ts";
import { PaperSync } from "../src/engine.ts";
import { insert, setup, until } from "./fixtures/overleaf-sync-setup.ts";

const span = (from: number, to: number, user = "ada", at = 1): Span => ({ from, to, user, at });
const words = (text: string, spans: Span[]) =>
  spans.map((item) => `${item.user}:${text.slice(item.from, item.to)}`);

test("who wrote what moves with the text around it", () => {
  const before = "Hello brave world";
  const spans = [span(6, 12)];
  let after = "Oh, Hello brave world!";
  NodeAssert.deepEqual(words(after, carry(before, after, spans)), ["ada:brave "]);
  after = "Hello bravest world";
  NodeAssert.deepEqual(words(after, carry(before, after, spans)), ["ada:brave", "ada: "]);
  after = "Hello bra world";
  NodeAssert.deepEqual(words(after, carry(before, after, spans)), ["ada:bra "]);
  NodeAssert.deepEqual(carry(before, "Hello world", spans), []);
  after = "Hello stoic world";
  NodeAssert.deepEqual(words(after, carry(before, after, spans, "grace", 2)), [
    "grace:stoic",
    "ada: ",
  ]);
  after = "Hello brave new world";
  NodeAssert.deepEqual(words(after, carry(before, after, spans, "ada", 3)), ["ada:brave new "]);
  NodeAssert.equal(carry(before, after, spans, "ada", 3)[0]!.at, 3);
  NodeAssert.equal(carry(before, before, spans), spans);
  NodeAssert.deepEqual(
    tidy([span(4, 6), span(0, 2), span(2, 4), span(6, 6), span(6, 8, "grace")]),
    [span(0, 6), span(6, 8, "grace")],
  );
});

test("a coauthor’s words are theirs in the file, through edits and restarts, and the author’s are not", async () => {
  const t = await setup((server) => {
    server.addDoc("main.tex", "The quick fox\njumps.\n");
  });
  let sync = t.sync().start();
  await until(() => sync.state === "synced", "the first sync");
  t.server.edit("main.tex", insert("quick ", "brown "));
  await until(() => t.read("main.tex") === "The quick brown fox\njumps.\n", "the coauthor’s edit");
  const ada = (
    authors: { from: number; to: number; name: string; id: string; you?: boolean }[],
    text: string,
  ) =>
    authors.map(
      (item) => `${item.name}${item.you ? " (you)" : ""}:${text.slice(item.from, item.to)}`,
    );
  let text = t.read("main.tex")!;
  NodeAssert.deepEqual(ada(sync.authors("main.tex", text), text), ["Ada Lovelace:brown "]);
  NodeAssert.equal(sync.authors("main.tex", text)[0]!.id, t.server.coauthor._id);
  t.write("main.tex", "So, the quick brown fox\njumps.\n");
  await until(
    () => t.server.text("main.tex") === "So, the quick brown fox\njumps.\n",
    "the author’s edit on Overleaf",
  );
  text = t.read("main.tex")!;
  NodeAssert.deepEqual(ada(sync.authors("main.tex", text), text), ["Ada Lovelace:brown "]);
  NodeAssert.deepEqual(ada(sync.authors("main.tex", `X${text}`), `X${text}`), [
    "Ada Lovelace:brown ",
  ]);
  t.server.edit("main.tex", insert("jumps", " high"), t.server.userId);
  await until(() => t.read("main.tex")!.includes("jumps high"), "the author’s edit from a browser");
  text = t.read("main.tex")!;
  NodeAssert.deepEqual(ada(sync.authors("main.tex", text), text), [
    "Ada Lovelace:brown ",
    "Author (you): high",
  ]);
  await sync.stop();
  t.write("main.tex", `Yes. ${t.read("main.tex")}`);
  sync = t
    .sync(
      new PaperSync(t.link, t.root, t.store, {
        changed: () => {},
        busy: () => false,
        ignored: async () => new Set(),
        status: () => {},
      }),
    )
    .start();
  await until(
    () => sync.state === "synced" && t.server.text("main.tex")!.startsWith("Yes. "),
    "the sync after a restart",
  );
  text = t.read("main.tex")!;
  NodeAssert.deepEqual(ada(sync.authors("main.tex", text), text), [
    "Ada Lovelace:brown ",
    "Author (you): high",
  ]);
  NodeAssert.deepEqual(sync.authors("other.tex", text), []);
  await t.close(sync);
});

test("who has the project open shows by account, with the file they are in, as they come, move and go", async () => {
  const t = await setup((server) => {
    server.addDoc("main.tex", "One\nTwo\n");
    server.addDoc("intro.tex", "Intro\n");
    server.visit("P.grace", undefined, undefined, undefined, {
      _id: "f".repeat(24),
      first_name: "Grace",
      last_name: "Hopper",
      email: "grace@example.com",
    });
  });
  let statuses = 0;
  let moves = 0;
  const sync = t
    .sync(
      new PaperSync(t.link, t.root, t.store, {
        changed: () => {},
        busy: () => false,
        ignored: async () => new Set(),
        status: () => {
          statuses++;
        },
        presence: () => {
          moves++;
        },
      }),
    )
    .start();
  await until(() => sync.status("paper").collaborators.length === 1, "the connected users");
  NodeAssert.deepEqual(sync.status("paper").collaborators, [
    { id: "f".repeat(24), name: "Grace Hopper" },
  ]);
  t.server.visit("P.ada", "intro.tex", 0, 3);
  await until(() => sync.status("paper").collaborators.length === 2, "the coauthor");
  NodeAssert.deepEqual(sync.status("paper").collaborators[0], {
    id: t.server.coauthor._id,
    name: "Ada Lovelace",
    file: "intro.tex",
  });
  NodeAssert.deepEqual(sync.cursors(), [
    {
      id: t.server.coauthor._id,
      name: "Ada Lovelace",
      file: "intro.tex",
      client: "P.ada",
      line: 0,
      column: 3,
    },
  ]);
  const listed = statuses;
  const moved = moves;
  t.server.visit("P.ada", "intro.tex", 0, 5);
  await until(() => sync.cursors()[0]?.column === 5, "the cursor move");
  NodeAssert.equal(statuses, listed);
  NodeAssert.ok(moves > moved);
  t.server.visit("P.ada-2", "main.tex", 1, 0);
  await until(
    () => sync.status("paper").collaborators.some((person) => person.file === "main.tex"),
    "the second window",
  );
  NodeAssert.equal(sync.status("paper").collaborators.length, 2);
  NodeAssert.equal(sync.cursors().length, 2);
  t.server.visit("P.browser", "main.tex", 0, 0, {
    _id: t.server.userId,
    first_name: "Author",
    last_name: "",
    email: "author@example.com",
  });
  await until(() => sync.status("paper").collaborators.length === 3, "the author’s browser");
  NodeAssert.deepEqual(sync.status("paper").collaborators.at(-1), {
    id: t.server.userId,
    name: "Author",
    you: true,
    file: "main.tex",
  });
  t.server.leave("P.ada");
  t.server.leave("P.ada-2");
  t.server.leave("P.browser");
  t.server.leave("P.grace");
  await until(() => sync.status("paper").collaborators.length === 0, "everyone leaving");
  NodeAssert.deepEqual(sync.cursors(), []);
  await t.close(sync);
});
