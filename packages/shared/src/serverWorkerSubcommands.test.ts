import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  getServerRuntimeAssets,
  registerServerRuntimeAsset,
  registerServerWorkerSubcommand,
  resetServerWorkerSubcommandsForTests,
  runRegisteredServerWorkerSubcommand,
} from "./serverWorkerSubcommands.ts";

describe("serverWorkerSubcommands", () => {
  afterEach(() => {
    resetServerWorkerSubcommandsForTests();
  });

  it("dispatches registered worker subcommands lazily and supports unregister", async () => {
    let loaded = 0;
    let received: ReadonlyArray<string> = [];
    const unregister = registerServerWorkerSubcommand("__probe", async () => {
      loaded += 1;
      return async (args) => {
        received = args;
      };
    });

    expect(loaded).toBe(0);
    expect(await runRegisteredServerWorkerSubcommand("__other", [])).toBe(false);
    expect(loaded).toBe(0);

    expect(await runRegisteredServerWorkerSubcommand("__probe", ["--pdf", "a.pdf"])).toBe(true);
    expect(loaded).toBe(1);
    expect(received).toEqual(["--pdf", "a.pdf"]);

    unregister();
    expect(await runRegisteredServerWorkerSubcommand("__probe", [])).toBe(false);
  });

  it("registers and unregisters companion server runtime assets", () => {
    const unregister = registerServerRuntimeAsset({
      fileName: "example.wasm",
      sourcePath: "/abs/example.wasm",
    });

    expect(getServerRuntimeAssets()).toEqual([
      { fileName: "example.wasm", sourcePath: "/abs/example.wasm" },
    ]);

    unregister();
    expect(getServerRuntimeAssets()).toEqual([]);
  });
});
