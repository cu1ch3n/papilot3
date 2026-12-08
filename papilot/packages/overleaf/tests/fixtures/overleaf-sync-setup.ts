// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off -- Sync test harness driving PaperSync against FakeOverleaf on loopback.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { PaperSync, type PaperSyncDeps } from "../../src/engine.ts";
import { OverleafStore } from "../../src/store.ts";
import { FakeOverleaf } from "./overleaf-server.ts";

export function pause(ms: number) {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

export function startTimer() {
  const start = Date.now();
  return () => Date.now() - start;
}

export function watchEvery(ms: number, check: () => void) {
  const id = setInterval(check, ms);
  return () => clearInterval(id);
}

export async function until(check: () => boolean, what: string, timeout = 8000) {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeout) throw new Error(`Timed out waiting for ${what}.`);
    await pause(25);
  }
}

export async function setup(
  prepare?: (server: FakeOverleaf) => void,
  options: {
    busy?: () => boolean;
    ignored?: string[] | Set<string>;
    deps?: PaperSyncDeps;
    compileRoots?: string[];
    uploadBbl?: boolean;
  } = {},
) {
  const server = await new FakeOverleaf().start();
  prepare?.(server);
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-overleaf-"));
  const root = NodePath.join(dir, "paper");
  const data = NodePath.join(dir, "data");
  NodeFS.mkdirSync(root);
  const store = new OverleafStore(data);
  store.saveAccount({
    origin: server.origin,
    cookies: { overleaf_session2: server.session },
    userId: server.userId,
    email: "author@example.com",
    savedAt: Date.now(),
  });
  const link = store.createLink({
    projectId: "paper",
    origin: server.origin,
    overleafId: server.projectId,
    name: "Fake paper",
    ...(options.compileRoots ? { compileRoots: options.compileRoots } : {}),
    ...(options.uploadBbl !== undefined ? { uploadBbl: options.uploadBbl } : {}),
  });
  let changed = 0;
  const sync = (
    instance = new PaperSync(
      link,
      root,
      store,
      {
        changed: () => {
          changed++;
        },
        busy: options.busy ?? (() => false),
        ignored: async (files) =>
          new Set(
            files.filter((file) =>
              options.ignored instanceof Set
                ? options.ignored.has(file)
                : Boolean(options.ignored?.includes(file)),
            ),
          ),
        status: () => {},
      },
      options.deps,
    ),
  ) => instance;
  const read = (file: string) => {
    try {
      return NodeFS.readFileSync(NodePath.join(root, file), "utf8");
    } catch {
      return undefined;
    }
  };
  const write = (file: string, text: string | Buffer) => {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(root, file)), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(root, file), text);
  };
  return {
    server,
    root,
    store,
    link,
    sync,
    read,
    write,
    changes: () => changed,
    close: async (...syncs: PaperSync[]) => {
      for (const item of syncs) await item.stop();
      await server.stop();
      NodeFS.rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** A coauthor's insert right after some text. */
export const insert = (find: string, text: string) => (doc: string) => [
  { p: doc.indexOf(find) + find.length, i: text },
];
