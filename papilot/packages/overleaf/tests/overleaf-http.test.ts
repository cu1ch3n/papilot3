// @effect-diagnostics nodeBuiltinImport:off -- Tests OverleafHttp proxy routing and header-time cookie rotation against a local server.
import * as NodeAssert from "node:assert/strict";
import * as NodeHttp from "node:http";
import { test } from "vite-plus/test";
import { ConnectionError, OverleafHttp, getProxyForUrl } from "../src/http.ts";
import type { OverleafHttpTransport } from "../src/types.ts";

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
