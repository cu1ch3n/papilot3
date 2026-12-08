// @effect-diagnostics nodeBuiltinImport:off -- Tests OverleafHttp proxy routing and header-time cookie rotation against a local server.
import * as NodeAssert from "node:assert/strict";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { test } from "vite-plus/test";
import { ConnectionError, OverleafHttp, getProxyForUrl } from "../src/http.ts";
import { OverleafSocket } from "../src/socket.ts";
import { OverleafStore } from "../src/store.ts";
import {
  nodeFileSystem,
  type OverleafHttpTransport,
  type OverleafWebSocket,
} from "../src/types.ts";

function withEnv<T>(patch: Record<string, string | undefined>, fn: () => T): T {
  const previous: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(patch)) {
    previous[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return fn();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("proxy routing uses proxy-from-env semantics and honors injected proxyForUrl", () => {
  withEnv(
    {
      HTTPS_PROXY: "proxy.local:8080",
      https_proxy: undefined,
      ALL_PROXY: undefined,
      all_proxy: undefined,
      NO_PROXY: "overleaf.com",
      no_proxy: undefined,
    },
    () => {
      // Bare NO_PROXY host matches exact host only, not subdomains, and scheme-less proxy gets the URL protocol.
      NodeAssert.equal(getProxyForUrl("https://overleaf.com/project"), "");
      NodeAssert.equal(
        getProxyForUrl("https://www.overleaf.com/project"),
        "https://proxy.local:8080",
      );
      const http = new OverleafHttp("https://www.overleaf.com", {});
      const agent = http.agent(new URL("https://www.overleaf.com/project"));
      NodeAssert.ok(agent, "scheme-less HTTPS_PROXY creates an HttpsProxyAgent for subdomains");
      agent.destroy();
      const bypassed = http.agent(new URL("https://overleaf.com/project"));
      NodeAssert.equal(bypassed, undefined, "exact NO_PROXY host bypasses the proxy");
    },
  );

  // Leading dot in NO_PROXY matches subdomains.
  withEnv(
    {
      HTTPS_PROXY: "http://proxy.local:8080",
      https_proxy: undefined,
      NO_PROXY: ".overleaf.com",
      no_proxy: undefined,
    },
    () => {
      NodeAssert.equal(getProxyForUrl("https://www.overleaf.com/project"), "");
    },
  );

  // Custom proxyForUrl injection overrides env resolution.
  const seen: string[] = [];
  const custom = new OverleafHttp("https://www.overleaf.com", {}, undefined, undefined, {
    proxyForUrl: (url) => {
      seen.push(url);
      return "http://custom-proxy.internal:3128";
    },
  });
  const wsAgent = custom.agent(new URL("wss://www.overleaf.com/socket.io/1/websocket/abc"));
  NodeAssert.ok(wsAgent);
  wsAgent.destroy();
  NodeAssert.deepEqual(seen, ["https://www.overleaf.com/socket.io/1/websocket/abc"]);
});

test("rotated Set-Cookie headers are saved even when the response body is interrupted or oversized", async () => {
  const server = NodeHttp.createServer((request, response) => {
    if (request.url === "/interrupted") {
      response.writeHead(200, {
        "Content-Type": "text/plain",
        "Content-Length": "100",
        "Set-Cookie": "overleaf_session2=rotated-on-abort; Path=/",
      });
      response.write("partial", () => {
        response.socket?.destroy();
      });
      return;
    }
    if (request.url === "/oversized") {
      response.writeHead(200, {
        "Content-Type": "text/plain",
        "Set-Cookie": "overleaf_session2=rotated-on-limit; Path=/",
      });
      response.end("x".repeat(2048));
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    let saves = 0;
    const cookies = { overleaf_session2: "initial" };
    const http = new OverleafHttp(origin, cookies, () => {
      saves++;
    });

    await NodeAssert.rejects(http.request("/interrupted"), ConnectionError);
    NodeAssert.equal(cookies.overleaf_session2, "rotated-on-abort");
    NodeAssert.equal(saves, 1);

    await NodeAssert.rejects(
      http.request("/oversized", { limit: 64 }),
      /Overleaf sent more data than expected/,
    );
    NodeAssert.equal(cookies.overleaf_session2, "rotated-on-limit");
    NodeAssert.equal(saves, 2);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("custom injected OverleafHttpTransport preserves rotated cookies via onHeaders on failure", async () => {
  const transport: OverleafHttpTransport = {
    async request(_url, options) {
      options.onHeaders?.({ "set-cookie": ["overleaf_session2=from-fake-headers; Path=/"] });
      throw new ConnectionError("stream reset");
    },
  };
  let saves = 0;
  const cookies = { overleaf_session2: "old" };
  const http = new OverleafHttp(
    "https://www.overleaf.com",
    cookies,
    () => {
      saves++;
    },
    undefined,
    { transport },
  );
  await NodeAssert.rejects(http.request("/project"), ConnectionError);
  NodeAssert.equal(cookies.overleaf_session2, "from-fake-headers");
  NodeAssert.equal(saves, 1);
});

test("cookie persistence failures in response headers reject the request instead of crashing the host", async () => {
  const server = NodeHttp.createServer((_request, response) => {
    response.writeHead(200, {
      "Content-Type": "text/plain",
      "Set-Cookie": "overleaf_session2=rotated; Path=/",
    });
    response.end("ok");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-cookie-err-"));
  try {
    const failingFs = {
      ...nodeFileSystem,
      writeFileSync() {
        throw Object.assign(new Error("read-only file system"), { code: "EROFS" });
      },
    };
    const store = new OverleafStore(dir);
    store.saveAccount({
      origin,
      cookies: { overleaf_session2: "initial" },
      userId: "user-1",
      email: "author@example.com",
      savedAt: 1,
    });
    const readonlyStore = new OverleafStore(dir, { fs: failingFs });
    const account = readonlyStore.account(origin)!;
    const http = new OverleafHttp(origin, account.cookies, (delta) =>
      readonlyStore.updateCookies(account, delta),
    );
    await NodeAssert.rejects(
      http.request("/project"),
      (error: Error & { cause?: NodeJS.ErrnoException }) =>
        error instanceof ConnectionError && error.cause?.code === "EROFS",
    );

    // WebSocket upgrade Set-Cookie persistence failures also reject instead of crashing the host.
    const handshakeTransport: OverleafHttpTransport = {
      async request() {
        return {
          status: 200,
          headers: {},
          data: Buffer.from("sid-1:60:60:websocket"),
        };
      },
    };
    let terminated = false;
    const wsHttp = new OverleafHttp(
      origin,
      { overleaf_session2: "initial" },
      (delta) => readonlyStore.updateCookies(account, delta),
      undefined,
      { transport: handshakeTransport },
    );
    const socket = new OverleafSocket(wsHttp, "proj-1", "/socket.io", {
      webSocketFactory() {
        const emitter = new NodeEvents.EventEmitter();
        const fake = Object.assign(emitter, {
          readyState: 1,
          OPEN: 1,
          send() {},
          close() {},
          terminate() {
            terminated = true;
            emitter.emit("close", 1006, Buffer.alloc(0));
          },
        }) as unknown as OverleafWebSocket;
        queueMicrotask(() => {
          emitter.emit("upgrade", {
            headers: { "set-cookie": ["overleaf_session2=rotated-ws; Path=/"] },
          });
        });
        return fake;
      },
    });
    await NodeAssert.rejects(
      socket.connect(),
      (error: Error & { cause?: NodeJS.ErrnoException }) =>
        error instanceof ConnectionError && error.cause?.code === "EROFS",
    );
    NodeAssert.equal(terminated, true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

test("concurrent cookie updates merge deltas instead of overwriting another sync’s rotated session", async () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-cookie-merge-"));
  const origin = "https://www.overleaf.com";
  try {
    const store = new OverleafStore(dir);
    store.saveAccount({
      origin,
      cookies: { overleaf_session2: "s1", GCLB: "a" },
      userId: "user-1",
      email: "author@example.com",
      savedAt: 1,
    });
    // Two independent syncs read the same initial account snapshot.
    const accountA = store.account(origin)!;
    const accountB = store.account(origin)!;
    const httpA = new OverleafHttp(origin, accountA.cookies, (delta) =>
      store.updateCookies(accountA, delta),
    );
    const httpB = new OverleafHttp(origin, accountB.cookies, (delta) =>
      store.updateCookies(accountB, delta),
    );

    // Sync B rotates the session cookie.
    httpB.absorb(["overleaf_session2=s2; Path=/"]);
    NodeAssert.deepEqual(store.account(origin)?.cookies, { overleaf_session2: "s2", GCLB: "a" });

    // Sync A receives a load-balancer affinity update while holding the older snapshot.
    httpA.absorb(["GCLB=b; Path=/"]);
    NodeAssert.deepEqual(
      store.account(origin)?.cookies,
      { overleaf_session2: "s2", GCLB: "b" },
      "Sync A merges only its delta and preserves Sync B’s rotated session cookie",
    );
    NodeAssert.deepEqual(
      httpA.cookies,
      { overleaf_session2: "s2", GCLB: "b" },
      "Sync A’s in-memory jar also receives the latest rotated session cookie",
    );

    // Expiring one cookie deletes only that key while keeping other cookies intact.
    httpB.absorb(["GCLB=; Max-Age=0; Path=/"]);
    NodeAssert.deepEqual(store.account(origin)?.cookies, { overleaf_session2: "s2" });
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

test("failed cookie persistence leaves live jar unchanged so an identical later rotation retries", () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-cookie-retry-"));
  const origin = "https://www.overleaf.com";
  try {
    let failWrites = true;
    const flakyFs = {
      ...nodeFileSystem,
      writeFileSync(filePath: string, data: Buffer | string, options?: { mode?: number }) {
        if (failWrites) {
          throw Object.assign(new Error("read-only file system"), { code: "EROFS" });
        }
        nodeFileSystem.writeFileSync(filePath, data, options);
      },
    };
    const seedStore = new OverleafStore(dir);
    seedStore.saveAccount({
      origin,
      cookies: { overleaf_session2: "initial" },
      userId: "user-1",
      email: "author@example.com",
      savedAt: 1,
    });
    const store = new OverleafStore(dir, { fs: flakyFs });
    const account = store.account(origin)!;
    const http = new OverleafHttp(origin, account.cookies, (delta) =>
      store.updateCookies(account, delta),
    );

    NodeAssert.throws(
      () => http.absorb(["overleaf_session2=rotated; Path=/"]),
      (error: NodeJS.ErrnoException) => error.code === "EROFS",
    );
    NodeAssert.equal(
      http.cookies.overleaf_session2,
      "initial",
      "live cookie jar is not mutated when persistence fails",
    );
    NodeAssert.equal(store.account(origin)?.cookies.overleaf_session2, "initial");

    // Once disk writes succeed, an identical Set-Cookie rotation is persisted instead of suppressed.
    failWrites = false;
    http.absorb(["overleaf_session2=rotated; Path=/"]);
    NodeAssert.equal(http.cookies.overleaf_session2, "rotated");
    NodeAssert.equal(store.account(origin)?.cookies.overleaf_session2, "rotated");
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

test("saveBase cleans up object temp files when writing fails with ENOSPC", () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-base-enospc-"));
  try {
    const enospcFs = {
      ...nodeFileSystem,
      writeFileSync(filePath: string, _data: Buffer | string, options?: { mode?: number }) {
        nodeFileSystem.writeFileSync(filePath, "partial", options);
        throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
      },
    };
    const linkId = "00000000-0000-0000-0000-000000000001";
    const store = new OverleafStore(dir, { fs: enospcFs });
    NodeAssert.throws(
      () =>
        store.saveBase(
          linkId,
          { "main.tex": { kind: "doc", hash: "abc123" } },
          new Map([["main.tex", "Hello\\n"]]),
        ),
      (error: NodeJS.ErrnoException) => error.code === "ENOSPC",
    );
    const objectsDir = NodePath.join(dir, "links", linkId, "objects");
    NodeAssert.deepEqual(
      NodeFS.readdirSync(objectsDir),
      [],
      "saveBase removes partial .tmp files from objects/ on failure",
    );
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});
