// @effect-diagnostics nodeBuiltinImport:off -- Process launch tests exercise Node child processes directly.
import crossSpawn from "cross-spawn";
import { describe, expect, it } from "vite-plus/test";
import { capture, run } from "../src/core/process.ts";

describe("engine process launching", () => {
  it("runs a synchronous child process via process.ts and commands.mjs", () => {
    const result = run(process.execPath, ["-e", "process.stdout.write('hello-sync')"]);
    expect(result.status).toBe(0);
    expect(result.stdout.toString("utf8")).toBe("hello-sync");
  });

  it("captures an asynchronous child process via process.ts and commands.mjs", async () => {
    const result = await capture(process.execPath, ["-e", "process.stdout.write('hello-async')"]);
    expect(result.status).toBe(0);
    expect(result.stdout.toString("utf8")).toBe("hello-async");
  });

  it("resolves and launches a process through cross-spawn", () => {
    const result = crossSpawn.sync(process.execPath, ["-e", "process.stdout.write('cross-ok')"], {
      encoding: "utf8",
    });
    expect(result.error).toBeFalsy();
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("cross-ok");
  });
});
