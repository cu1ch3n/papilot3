// @effect-diagnostics nodeBuiltinImport:off - Behavioural wiring tests execute real build entry points.

import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { loadConfigFromFile } from "vite-plus";

import { it as effectIt } from "@effect/vitest";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { buildCliArchive } from "./build-cli-archive.ts";
import {
  installAndAuditDesktopStage,
  stageWindowsServerSidecar,
} from "./build-desktop-artifact.ts";

const tempDirectories: string[] = [];

async function writeJson(path: string, value: unknown): Promise<void> {
  await NodeFSP.mkdir(NodePath.dirname(path), { recursive: true });
  await NodeFSP.writeFile(path, `${JSON.stringify(value)}\n`, "utf8");
}

afterEach(async () => {
  await Promise.all(
    tempDirectories
      .splice(0, tempDirectories.length)
      .map((directory) => NodeFSP.rm(directory, { recursive: true, force: true })),
  );
});

describe("build-entry license audit wiring", () => {
  it("behaviourally enforces shipped license audit in real apps/web/vite.config.ts (HIGH 4)", async () => {
    const repoRoot = NodePath.resolve(import.meta.dirname, "..");
    const realHeicRoot = await NodeFSP.realpath(
      NodePath.join(repoRoot, "apps/web/node_modules/heic-to"),
    );
    const realHeicLicense = await NodeFSP.readFile(NodePath.join(realHeicRoot, "LICENSE"), "utf8");
    const webRoot = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-wire-web-"));
    tempDirectories.push(webRoot);
    const webDist = NodePath.join(webRoot, "dist");
    await NodeFSP.mkdir(NodePath.join(webDist, "assets"), { recursive: true });
    await NodeFSP.writeFile(NodePath.join(webDist, "index.html"), "<html></html>", "utf8");
    await writeJson(NodePath.join(webDist, "third-party-licenses.json"), {
      schemaVersion: 1,
      entries: [
        {
          bundles: ["web"],
          kind: "package",
          license: "LGPL-3.0",
          name: "heic-to",
          noticeText: realHeicLicense,
          sourceUrl: "https://registry.npmjs.org/heic-to/-/heic-to-1.5.2.tgz",
          version: "1.5.2",
        },
      ],
    });
    await NodeFSP.copyFile(
      NodePath.join(realHeicRoot, "dist/csp/heic-to.js"),
      NodePath.join(webDist, "assets/heic-to-1.5.2.js"),
    );
    await NodeFSP.writeFile(
      NodePath.join(webDist, "assets/evil.wasm"),
      Uint8Array.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]),
    );
    await NodeFSP.writeFile(
      NodePath.join(webDist, "assets/evil.wasm.LICENSE"),
      "SPDX-License-Identifier: GPL-3.0-only\nGNU GENERAL PUBLIC LICENSE Version 3\n",
      "utf8",
    );

    const loadedWebConfig = await loadConfigFromFile(
      { command: "build", mode: "production" },
      NodePath.join(repoRoot, "apps/web/vite.config.ts"),
      NodePath.join(repoRoot, "apps/web"),
    );
    expect(loadedWebConfig).not.toBeNull();
    const flattenPlugins = (items: unknown): Array<Record<string, unknown>> => {
      if (!Array.isArray(items)) {
        return items && typeof items === "object" ? [items as Record<string, unknown>] : [];
      }
      const out: Array<Record<string, unknown>> = [];
      for (const item of items) out.push(...flattenPlugins(item));
      return out;
    };
    const flatPlugins = flattenPlugins(loadedWebConfig!.config.plugins) as Array<{
      readonly name?: string;
      readonly configResolved?:
        | ((config: unknown) => void)
        | { readonly handler: (config: unknown) => void };
      readonly closeBundle?:
        | (() => Promise<void> | void)
        | { readonly handler: () => Promise<void> | void };
    }>;
    const webPlugin = flatPlugins.find((p) => p?.name === "t3code:third-party-licenses");
    expect(
      webPlugin,
      "apps/web/vite.config.ts must register t3code:third-party-licenses",
    ).toBeDefined();

    const configResolved =
      typeof webPlugin!.configResolved === "function"
        ? webPlugin!.configResolved
        : webPlugin!.configResolved?.handler;
    const closeBundle =
      typeof webPlugin!.closeBundle === "function"
        ? webPlugin!.closeBundle
        : webPlugin!.closeBundle?.handler;
    expect(typeof configResolved).toBe("function");
    expect(typeof closeBundle).toBe("function");

    configResolved!.call(
      {} as never,
      { command: "build", root: webRoot, build: { outDir: "dist" } } as never,
    );
    await expect(closeBundle!.call({} as never)).rejects.toThrow(/copyleft|Unlisted WASM/i);
  });

  effectIt.effect(
    "behaviourally enforces shipped license audits across real server Vite/CLI/SEA, CLI archive, and desktop build entry points (HIGH 1)",
    () =>
      Effect.gen(function* () {
        const repoRoot = NodePath.resolve(import.meta.dirname, "..");

        const makeFakeSpawnerLayer = (
          handler: (
            cmd: string,
            args: ReadonlyArray<string>,
            cwd?: string,
            env?: Readonly<Record<string, unknown>>,
          ) => Promise<void> | void,
        ) => {
          const invokedCommands: Array<ReadonlyArray<string>> = [];
          const spawner = ChildProcessSpawner.make((command) => {
            const argv = ChildProcess.isStandardCommand(command)
              ? [command.command, ...command.args.map(String)]
              : [];
            const cwd = ChildProcess.isStandardCommand(command) ? command.options.cwd : undefined;
            const env = ChildProcess.isStandardCommand(command)
              ? (command.options.env as Readonly<Record<string, unknown>> | undefined)
              : undefined;
            invokedCommands.push(argv);
            return Effect.promise(async () => {
              await handler(argv[0] ?? "", argv.slice(1), cwd, env);
              return ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(1),
                exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
                exitStatus: Effect.succeed({
                  _tag: "Exited",
                  code: ChildProcessSpawner.ExitCode(0),
                }),
                isRunning: Effect.succeed(false),
                kill: () => Effect.void,
                unref: Effect.succeed(Effect.void),
                stdin: Sink.drain,
                stdout: Stream.empty,
                stderr: Stream.empty,
                all: Stream.empty,
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
              });
            });
          });
          return {
            invokedCommands,
            layer: Layer.mergeAll(
              NodeServices.layer,
              Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
            ),
          };
        };

        const realHeicRoot = yield* Effect.promise(() =>
          NodeFSP.realpath(NodePath.join(repoRoot, "apps/web/node_modules/heic-to")),
        );
        const realHeicLicense = yield* Effect.promise(() =>
          NodeFSP.readFile(NodePath.join(realHeicRoot, "LICENSE"), "utf8"),
        );
        const writeValidWeb = async (dir: string) => {
          await NodeFSP.mkdir(NodePath.join(dir, "assets"), { recursive: true });
          await NodeFSP.writeFile(NodePath.join(dir, "index.html"), "<html></html>", "utf8");
          await writeJson(NodePath.join(dir, "third-party-licenses.json"), {
            schemaVersion: 1,
            entries: [
              {
                bundles: ["web"],
                kind: "package",
                license: "LGPL-3.0",
                name: "heic-to",
                noticeText: realHeicLicense,
                sourceUrl: "https://registry.npmjs.org/heic-to/-/heic-to-1.5.2.tgz",
                version: "1.5.2",
              },
            ],
          });
          await NodeFSP.copyFile(
            NodePath.join(realHeicRoot, "dist/csp/heic-to.js"),
            NodePath.join(dir, "assets/heic-to-1.5.2.js"),
          );
        };

        const plantBadWasm = async (dir: string) => {
          await NodeFSP.mkdir(dir, { recursive: true });
          await NodeFSP.writeFile(
            NodePath.join(dir, "evil.wasm"),
            Uint8Array.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]),
          );
          await NodeFSP.writeFile(
            NodePath.join(dir, "evil.wasm.LICENSE"),
            "SPDX-License-Identifier: GPL-3.0-only\nGNU GENERAL PUBLIC LICENSE Version 3\n",
            "utf8",
          );
        };

        const plantNestedMplNodeModules = async (nmDir: string) => {
          await writeJson(NodePath.join(nmDir, "mit-parent/package.json"), {
            name: "mit-parent",
            version: "1.0.0",
            license: "MIT",
          });
          await writeJson(NodePath.join(nmDir, "mit-parent/node_modules/nested-mpl/package.json"), {
            name: "nested-mpl",
            version: "1.0.0",
            license: "MPL-2.0",
          });
        };

        const writeValidServerWasm = async (dir: string) => {
          await NodeFSP.mkdir(dir, { recursive: true });
          for (const wasm of ["pdfium.wasm", "synctex.wasm"]) {
            await NodeFSP.writeFile(
              NodePath.join(dir, wasm),
              Uint8Array.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]),
            );
            await NodeFSP.writeFile(
              NodePath.join(dir, `${wasm}.LICENSE`),
              "SPDX-License-Identifier: MIT\nMIT License\n",
              "utf8",
            );
          }
        };

        // 1. REAL apps/server/vite.config.ts: invokes stage-runtime-assets writeBundle hook.
        yield* Effect.promise(async () => {
          const viteSeaDir = await NodeFSP.mkdtemp(
            NodePath.join(NodeOS.tmpdir(), "t3-wire-vite-sea-"),
          );
          tempDirectories.push(viteSeaDir);
          await NodeFSP.writeFile(NodePath.join(viteSeaDir, "binMain.mjs"), "export {};\n", "utf8");
          await plantBadWasm(viteSeaDir);
          const viteRes = NodeChildProcess.spawnSync(
            process.execPath,
            [
              "--input-type=module",
              "-e",
              `const mod = await import(${JSON.stringify(NodePath.join(repoRoot, "apps/server/vite.config.ts"))});
const plugins = mod.default.pack?.plugins ?? [];
const stage = plugins.find((p) => p && p.name === "t3code:stage-runtime-assets");
if (!stage || typeof stage.writeBundle !== "function") throw new Error("missing stage-runtime-assets");
await stage.writeBundle();`,
            ],
            {
              cwd: repoRoot,
              env: {
                ...process.env,
                T3CODE_PACK_EXE: "bundle",
                T3CODE_CLI_ASSET_DIR: viteSeaDir,
              },
              encoding: "utf8",
            },
          );
          expect(viteRes.status, viteRes.stderr).not.toBe(0);
          expect(`${viteRes.stdout}\n${viteRes.stderr}`).toMatch(
            /copyleft|Unlisted WASM|evil\.wasm/i,
          );
        });

        // 3. Server CLI `build`: actually invokes runServerBuild against a planted bad server dist.
        const serverCliMod = (yield* Effect.promise(
          () =>
            import(
              NodeURL.pathToFileURL(NodePath.join(repoRoot, "apps/server/scripts/cli.ts")).href
            ),
        )) as {
          readonly runServerBuild: (config: {
            readonly verbose: boolean;
            readonly repoRootOverride?: string;
          }) => Effect.Effect<void, Error, never>;
          readonly runServerBuildExe: (config: {
            readonly verbose: boolean;
            readonly target: Option.Option<string>;
            readonly repoRootOverride?: string;
          }) => Effect.Effect<void, Error, never>;
        };
        const fakeServerRepo = yield* Effect.promise(async () => {
          const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-wire-srv-"));
          tempDirectories.push(dir);
          await NodeFSP.copyFile(
            NodePath.join(repoRoot, "third-party-licenses.config.json"),
            NodePath.join(dir, "third-party-licenses.config.json"),
          );
          await NodeFSP.copyFile(
            NodePath.join(repoRoot, "third-party-copyleft-allowlist.json"),
            NodePath.join(dir, "third-party-copyleft-allowlist.json"),
          );
          return dir;
        });
        const srvSpawner = makeFakeSpawnerLayer(async (_cmd, _args, cwd) => {
          if (!cwd) return;
          const distDir = NodePath.join(cwd, "dist");
          await writeValidServerWasm(distDir);
          await NodeFSP.writeFile(NodePath.join(distDir, "bin.mjs"), "export {};\n", "utf8");
          await plantBadWasm(distDir);
        });
        const srvExit = yield* Effect.exit(
          serverCliMod
            .runServerBuild({ verbose: false, repoRootOverride: fakeServerRepo })
            .pipe(Effect.scoped, Effect.provide(srvSpawner.layer)),
        );
        expect(srvExit._tag).toBe("Failure");
        expect(String(srvExit)).toMatch(/ServerCliLicenseAuditError|copyleft|evil\.wasm/i);

        // 4. Server SEA `build-exe`: actually invokes runServerBuildExe and fails BEFORE pack("1").
        const seaSpawner = makeFakeSpawnerLayer(async (_cmd, _args, _cwd, env) => {
          const assetDir = env?.T3CODE_CLI_ASSET_DIR;
          if (env?.T3CODE_PACK_EXE === "bundle" && typeof assetDir === "string") {
            await writeValidServerWasm(assetDir);
            await NodeFSP.writeFile(NodePath.join(assetDir, "binMain.mjs"), "export {};\n", "utf8");
            await plantBadWasm(assetDir);
          }
        });
        const seaExit = yield* Effect.exit(
          serverCliMod
            .runServerBuildExe({
              verbose: false,
              target: Option.none(),
              repoRootOverride: fakeServerRepo,
            })
            .pipe(Effect.scoped, Effect.provide(seaSpawner.layer)),
        );
        expect(seaExit._tag).toBe("Failure");
        expect(String(seaExit)).toMatch(/ServerCliLicenseAuditError|copyleft|evil\.wasm/i);
        expect(seaSpawner.invokedCommands).toHaveLength(1);

        // 5. CLI archive (`scripts/build-cli-archive.ts`): fails BEFORE `tar`/`zip`.
        const fakeCliRepo = yield* Effect.promise(async () => {
          const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-wire-cli-arch-"));
          tempDirectories.push(dir);
          await NodeFSP.copyFile(
            NodePath.join(repoRoot, "pnpm-workspace.yaml"),
            NodePath.join(dir, "pnpm-workspace.yaml"),
          );
          await NodeFSP.copyFile(
            NodePath.join(repoRoot, "third-party-licenses.config.json"),
            NodePath.join(dir, "third-party-licenses.config.json"),
          );
          await NodeFSP.copyFile(
            NodePath.join(repoRoot, "third-party-copyleft-allowlist.json"),
            NodePath.join(dir, "third-party-copyleft-allowlist.json"),
          );
          await NodeFSP.mkdir(NodePath.join(dir, "patches"), { recursive: true });
          await NodeFSP.mkdir(NodePath.join(dir, "apps/server/dist-exe"), { recursive: true });
          await NodeFSP.writeFile(
            NodePath.join(dir, "apps/server/dist-exe/t3-darwin-arm64"),
            "#!/bin/sh\n",
            "utf8",
          );
          await writeValidWeb(NodePath.join(dir, "apps/server/dist/client"));
          await NodeFSP.mkdir(NodePath.join(dir, "apps/server/dist/resource-monitor"), {
            recursive: true,
          });
          return dir;
        });
        const cliArchSpawner = makeFakeSpawnerLayer(async (cmd, args, cwd) => {
          if (cwd && (cmd.includes("vp") || args.includes("install"))) {
            await plantNestedMplNodeModules(NodePath.join(cwd, "node_modules"));
          }
        });
        const cliArchExit = yield* Effect.exit(
          buildCliArchive({
            platform: "mac",
            arch: "arm64",
            version: "0.0.1-test",
            outputDir: NodePath.join(fakeCliRepo, "out"),
            resourceMonitorDir: Option.none(),
            notarySubmissionFile: Option.none(),
            repoRootOverride: fakeCliRepo,
          }).pipe(Effect.scoped, Effect.provide(cliArchSpawner.layer)),
        );
        expect(cliArchExit._tag).toBe("Failure");
        expect(String(cliArchExit)).toMatch(/CliArchiveLicenseAuditError|nested-mpl|copyleft/i);
        expect(
          cliArchSpawner.invokedCommands.some((argv) => argv[0] === "tar" || argv[0] === "zip"),
        ).toBe(false);

        // 6. Desktop Windows server sidecar (`stageWindowsServerSidecar`): fails BEFORE server.asar.
        const { deskSidecarStage, fakeServerDist } = yield* Effect.promise(async () => {
          const stage = await NodeFSP.mkdtemp(
            NodePath.join(NodeOS.tmpdir(), "t3-wire-win-sidecar-"),
          );
          tempDirectories.push(stage);
          const srvDist = NodePath.join(stage, "src-server-dist");
          await writeValidServerWasm(srvDist);
          await NodeFSP.writeFile(NodePath.join(srvDist, "bin.mjs"), "export {};\n", "utf8");
          return { deskSidecarStage: stage, fakeServerDist: srvDist };
        });
        const sidecarSpawner = makeFakeSpawnerLayer(async (_cmd, _args, cwd) => {
          if (cwd) await plantNestedMplNodeModules(NodePath.join(cwd, "node_modules"));
        });
        const sidecarExit = yield* Effect.exit(
          stageWindowsServerSidecar({
            stageRoot: deskSidecarStage,
            repoRoot,
            serverDistDir: fakeServerDist,
            arch: "x64",
            appVersion: "0.0.1-test",
            runtimeExternalDependencies: { "mit-parent": "1.0.0" },
            fffNodeVersion: "1.0.0",
            allowBuilds: {},
            patchedDependencies: {},
            overrides: {},
            asarPath: NodePath.join(deskSidecarStage, "server.asar"),
            verbose: false,
          }).pipe(Effect.scoped, Effect.provide(sidecarSpawner.layer)),
        );
        expect(sidecarExit._tag).toBe("Failure");
        expect(String(sidecarExit)).toMatch(/DesktopBuildLicenseAuditError|nested-mpl|copyleft/i);

        // 7. Desktop app staging (`installAndAuditDesktopStage`): fails on nested MPL dependency.
        const { deskStageRoot, deskAppDir, deskProdResDir } = yield* Effect.promise(async () => {
          const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-wire-desk-"));
          tempDirectories.push(root);
          const appDir = NodePath.join(root, "app");
          const prodRes = NodePath.join(appDir, "apps/desktop/prod-resources");
          await writeValidWeb(NodePath.join(appDir, "apps/web/dist"));
          await writeValidServerWasm(NodePath.join(appDir, "apps/server/dist"));
          await NodeFSP.writeFile(
            NodePath.join(appDir, "apps/server/dist/bin.mjs"),
            "export {};\n",
            "utf8",
          );
          await NodeFSP.mkdir(prodRes, { recursive: true });
          return { deskStageRoot: root, deskAppDir: appDir, deskProdResDir: prodRes };
        });
        const deskSpawner = makeFakeSpawnerLayer(async (_cmd, _args, cwd) => {
          if (!cwd) return;
          const nm = NodePath.join(cwd, "node_modules");
          await plantNestedMplNodeModules(nm);
          await writeJson(NodePath.join(nm, "@clerk/electron-passkeys/package.json"), {
            name: "@clerk/electron-passkeys",
            version: "1.0.0",
            license: "MIT",
            main: "index.js",
          });
          await NodeFSP.writeFile(
            NodePath.join(nm, "@clerk/electron-passkeys/index.js"),
            "module.exports = {};\n",
            "utf8",
          );
          await writeJson(NodePath.join(nm, "@napi-rs/keyring/package.json"), {
            name: "@napi-rs/keyring",
            version: "1.0.0",
            license: "MIT",
            main: "index.js",
          });
          await NodeFSP.writeFile(
            NodePath.join(nm, "@napi-rs/keyring/index.js"),
            "module.exports = {};\n",
            "utf8",
          );
          await writeJson(NodePath.join(nm, "@napi-rs/keyring-linux-x64-gnu/package.json"), {
            name: "@napi-rs/keyring-linux-x64-gnu",
            version: "1.0.0",
            license: "MIT",
          });
          await NodeFSP.writeFile(
            NodePath.join(nm, "@napi-rs/keyring-linux-x64-gnu/keyring.linux-x64-gnu.node"),
            "",
            "utf8",
          );
        });
        const deskExit = yield* Effect.exit(
          installAndAuditDesktopStage({
            repoRoot,
            stageAppDir: deskAppDir,
            stageRoot: deskStageRoot,
            stageProdResourcesDir: deskProdResDir,
            platform: "linux",
            arch: "x64",
            appVersion: "0.0.1-test",
            serverDistDir: fakeServerDist,
            resolvedServerRuntimeExternalDependencies: {},
            fffNodeVersion: "1.0.0",
            workspaceAllowBuilds: {},
            workspacePatchedDependencies: {},
            resolvedOverrides: {},
            windowsServerAsarPath: undefined,
            wslRuntime: undefined,
            verbose: false,
          }).pipe(Effect.scoped, Effect.provide(deskSpawner.layer)),
        );
        expect(deskExit._tag).toBe("Failure");
        expect(String(deskExit)).toMatch(/DesktopBuildLicenseAuditError|nested-mpl|copyleft/i);
      }),
  );

  it("behaviourally enforces mobile license guard in real apps/mobile/metro.config.js (HIGH 1 & HIGH 2)", async () => {
    const repoRoot = NodePath.resolve(import.meta.dirname, "..");
    const mobileDir = NodePath.join(repoRoot, "apps/mobile");
    const fixtureDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-wire-metro-"));
    tempDirectories.push(fixtureDir);

    const mitFile = NodePath.join(fixtureDir, "node_modules/mit-mod/index.js");
    const mplFile = NodePath.join(fixtureDir, "node_modules/mpl-mod/index.js");
    await writeJson(NodePath.join(fixtureDir, "node_modules/mit-mod/package.json"), {
      name: "mit-mod",
      version: "1.0.0",
      license: "MIT",
    });
    await NodeFSP.writeFile(mitFile, "module.exports = 1;\n", "utf8");
    await writeJson(NodePath.join(fixtureDir, "node_modules/mpl-mod/package.json"), {
      name: "mpl-mod",
      version: "1.0.0",
      license: "MPL-2.0",
    });
    await NodeFSP.writeFile(mplFile, "module.exports = 2;\n", "utf8");

    // Loads the real apps/mobile/metro.config.js (stubbing only unrelated Expo/Uniwind/stream
    // wrappers so we exercise its actual license guard hook). Deleting checkModulePath fails this.
    const metroProbe = NodeChildProcess.spawnSync(
      process.execPath,
      [
        "-e",
        `const Module = require("node:module");
const origLoad = Module._load;
Module._load = function(request, parent, isMain) {
  if (request === "expo/metro-config") {
    return { getDefaultConfig: () => ({ watchFolders: [], resolver: {}, serializer: {} }) };
  }
  if (request === "uniwind/metro") {
    return { withUniwindConfig: (cfg) => cfg };
  }
  return origLoad.apply(this, arguments);
};
if (typeof Module.registerHooks === "function") {
  const realLicensesUrl = require("node:url").pathToFileURL(${JSON.stringify(NodePath.join(repoRoot, "scripts/lib/third-party-licenses.ts"))}).href;
  Module.registerHooks({
    load(url, context, nextLoad) {
      if (url.includes("generate-device-stream.mts")) {
        return {
          format: "module",
          shortCircuit: true,
          source: "export const generateDeviceStreamScript = async () => {}; export const generatePreviewStreamScript = async () => {};",
        };
      }
      if (url.includes("third-party-licenses.ts?version=")) {
        return {
          format: "module",
          shortCircuit: true,
          source: "export { createMobileBundleLicenseGuard } from " + JSON.stringify(realLicensesUrl) + "; export const generateThirdPartyLicenseManifest = async () => ({ schemaVersion: 1, entries: [] });",
        };
      }
      return nextLoad(url, context);
    },
  });
}
require(${JSON.stringify(NodePath.join(mobileDir, "metro.config.js"))}).then((cfg) => {
  const filter = cfg?.serializer?.processModuleFilter;
  if (typeof filter !== "function") {
    throw new Error("metro.config.js missing serializer.processModuleFilter");
  }
  if (filter({ path: ${JSON.stringify(mitFile)} }) !== true) {
    throw new Error("MIT module was unexpectedly filtered out");
  }
  for (let attempt = 1; attempt <= 2; attempt++) {
    let threw = false;
    try {
      filter({ path: ${JSON.stringify(mplFile)} });
    } catch (err) {
      threw = /Disallowed copyleft.*mpl-mod/i.test(String(err));
    }
    if (!threw) {
      throw new Error("metro.config.js processModuleFilter failed to reject MPL module on attempt " + attempt);
    }
  }
  process.exit(0);
}).catch((err) => {
  console.error(err);
  process.exit(1);
});`,
      ],
      {
        cwd: mobileDir,
        env: { ...process.env, NODE_ENV: "production" },
        encoding: "utf8",
      },
    );
    expect(metroProbe.status, `${metroProbe.stdout}\n${metroProbe.stderr}`).toBe(0);
  });

  it("behaviourally enforces mobile license audit across all 6 EAS iOS profiles and executes the eas-local-build action step (HIGH 3 & MEDIUM 7)", async () => {
    const repoRoot = NodePath.resolve(import.meta.dirname, "..");
    const mobileDir = NodePath.join(repoRoot, "apps/mobile");
    const fixtureDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-wire-eas-"));
    tempDirectories.push(fixtureDir);

    const auditMod = (await import(
      NodeURL.pathToFileURL(NodePath.join(mobileDir, "scripts/audit-mobile-export.mts")).href
    )) as {
      readonly resolveEasBuildProfileConfig: (
        easConfig: { readonly build?: Readonly<Record<string, unknown>> },
        profileName: string | undefined,
      ) => { readonly developmentClient: boolean; readonly env: Readonly<Record<string, string>> };
      readonly shouldAuditEasEmbeddedBundle: (
        easConfig: { readonly build?: Readonly<Record<string, unknown>> },
        profileName: string | undefined,
      ) => boolean;
    };

    const easConfig = JSON.parse(
      await NodeFSP.readFile(NodePath.join(mobileDir, "eas.json"), "utf8"),
    ) as { readonly build: Record<string, unknown> };

    const mitFile = NodePath.join(fixtureDir, "node_modules/mit-mod/index.js");
    await writeJson(NodePath.join(fixtureDir, "node_modules/mit-mod/package.json"), {
      name: "mit-mod",
      version: "1.0.0",
      license: "MIT",
    });
    await NodeFSP.writeFile(mitFile, "module.exports = 1;\n", "utf8");

    const mplFile = NodePath.join(fixtureDir, "node_modules/mpl-mod/index.js");
    await writeJson(NodePath.join(fixtureDir, "node_modules/mpl-mod/package.json"), {
      name: "mpl-mod",
      version: "1.0.0",
      license: "MPL-2.0",
    });
    await NodeFSP.writeFile(mplFile, "module.exports = 2;\n", "utf8");

    const goodEasMap = NodePath.join(fixtureDir, "ios-good.jsbundle.map");
    await writeJson(goodEasMap, {
      version: 3,
      sources: [mitFile],
      names: [],
      mappings: "AAAA",
    });
    const badEasMap = NodePath.join(fixtureDir, "ios-bad.jsbundle.map");
    await writeJson(badEasMap, {
      version: 3,
      sources: [mplFile],
      names: [],
      mappings: "AAAA",
    });

    // 1. Test every iOS profile defined in apps/mobile/eas.json with its resolved environment.
    const devClientProfiles = ["development", "development-simulator", "preview:dev"] as const;
    const embeddedBundleProfiles = ["preview", "production", "testflight"] as const;
    expect(Object.keys(easConfig.build).sort()).toEqual(
      [...devClientProfiles, ...embeddedBundleProfiles].sort(),
    );

    for (const profile of devClientProfiles) {
      const resolved = auditMod.resolveEasBuildProfileConfig(easConfig, profile);
      expect(resolved.developmentClient, `${profile} must be developmentClient`).toBe(true);
      expect(auditMod.shouldAuditEasEmbeddedBundle(easConfig, profile), profile).toBe(false);
      // Dev-client profiles do NOT set SOURCEMAP_FILE; hook must run native-module audit and exit 0.
      const res = NodeChildProcess.spawnSync(
        process.execPath,
        [NodePath.join(mobileDir, "scripts/audit-mobile-export.mts"), "--eas-build"],
        {
          cwd: mobileDir,
          env: {
            ...process.env,
            ...resolved.env,
            SOURCEMAP_FILE: "",
            EAS_BUILD_PLATFORM: "ios",
            EAS_BUILD_PROFILE: profile,
            EAS_BUILD_ID: `test-${profile}`,
          },
          encoding: "utf8",
        },
      );
      expect(res.status, `${profile}: ${res.stdout}\n${res.stderr}`).toBe(0);
      expect(res.stdout).toMatch(/dev-client native license audit passed/i);
    }

    for (const profile of embeddedBundleProfiles) {
      const resolved = auditMod.resolveEasBuildProfileConfig(easConfig, profile);
      expect(resolved.developmentClient, `${profile} must not be developmentClient`).toBe(false);
      expect(auditMod.shouldAuditEasEmbeddedBundle(easConfig, profile), profile).toBe(true);
      expect(
        resolved.env.SOURCEMAP_FILE,
        `${profile} must declare SOURCEMAP_FILE in apps/mobile/eas.json`,
      ).toBeTruthy();

      // Must fail on bad MPL source map.
      const badRes = NodeChildProcess.spawnSync(
        process.execPath,
        [NodePath.join(mobileDir, "scripts/audit-mobile-export.mts"), "--eas-build"],
        {
          cwd: mobileDir,
          env: {
            ...process.env,
            ...resolved.env,
            EAS_BUILD_PLATFORM: "ios",
            EAS_BUILD_PROFILE: profile,
            EAS_BUILD_ID: `test-${profile}`,
            SOURCEMAP_FILE: badEasMap,
          },
          encoding: "utf8",
        },
      );
      expect(badRes.status, `${profile} bad map`).not.toBe(0);
      expect(`${badRes.stdout}\n${badRes.stderr}`).toMatch(/Disallowed copyleft.*mpl-mod/i);

      // Must pass on valid source map.
      const goodRes = NodeChildProcess.spawnSync(
        process.execPath,
        [NodePath.join(mobileDir, "scripts/audit-mobile-export.mts"), "--eas-build"],
        {
          cwd: mobileDir,
          env: {
            ...process.env,
            ...resolved.env,
            EAS_BUILD_PLATFORM: "ios",
            EAS_BUILD_PROFILE: profile,
            EAS_BUILD_ID: `test-${profile}`,
            SOURCEMAP_FILE: goodEasMap,
          },
          encoding: "utf8",
        },
      );
      expect(goodRes.status, `${profile} good map: ${goodRes.stdout}\n${goodRes.stderr}`).toBe(0);
    }

    // Verify EAS build-on-success hook wires audit before sourcemap upload.
    const mobilePkg = JSON.parse(
      await NodeFSP.readFile(NodePath.join(mobileDir, "package.json"), "utf8"),
    ) as { scripts?: Record<string, string> };
    expect(mobilePkg.scripts?.["eas-build-on-success"]).toMatch(
      /audit-mobile-export\.mts\s+--eas-build\s*&&\s*node\s+scripts\/upload-sourcemaps\.mts\s+build/,
    );

    // 2. Behaviourally EXECUTE the real `Audit mobile third-party licenses` step from
    //    `.github/actions/eas-local-build/action.yml` against a planted failing export fixture.
    //    Commenting out the audit command in action.yml causes bash to exit 0 and FAILS this test.
    const easLocalAction = await NodeFSP.readFile(
      NodePath.join(repoRoot, ".github/actions/eas-local-build/action.yml"),
      "utf8",
    );
    const stepMatch =
      /- name:\s*Audit mobile third-party licenses[\s\S]*?run:\s*\|\n((?:[ \t]+.*\n?)+)/.exec(
        easLocalAction,
      );
    expect(
      stepMatch,
      "action.yml must contain an 'Audit mobile third-party licenses' bash step",
    ).not.toBeNull();
    const rawBlockLines = stepMatch![1]!.split("\n");
    const minIndent = Math.min(
      ...rawBlockLines.filter((l) => l.trim().length > 0).map((l) => /^ */.exec(l)![0].length),
    );
    const stepScriptLines: string[] = [];
    for (const line of rawBlockLines) {
      if (line.trim().length === 0) {
        stepScriptLines.push("");
        continue;
      }
      const indent = /^ */.exec(line)![0].length;
      if (indent < minIndent) break;
      stepScriptLines.push(line.slice(minIndent));
    }
    const extractedRunScript = stepScriptLines.join("\n").trim();
    expect(extractedRunScript.length).toBeGreaterThan(0);
    expect(easLocalAction.indexOf("Audit mobile third-party licenses")).toBeLessThan(
      easLocalAction.lastIndexOf("eas build --local"),
    );

    const actionWorkDir = NodePath.join(fixtureDir, "action-mobile");
    const actionRunnerTemp = NodePath.join(fixtureDir, "runner-temp");
    await NodeFSP.mkdir(NodePath.join(actionWorkDir, "node_modules/.bin"), { recursive: true });
    await NodeFSP.mkdir(NodePath.join(actionWorkDir, "scripts"), { recursive: true });
    await NodeFSP.mkdir(actionRunnerTemp, { recursive: true });
    await NodeFSP.symlink(
      NodePath.join(mobileDir, "scripts/audit-mobile-export.mts"),
      NodePath.join(actionWorkDir, "scripts/audit-mobile-export.mts"),
    );
    const stubExpoPath = NodePath.join(actionWorkDir, "node_modules/.bin/expo");
    await NodeFSP.writeFile(
      stubExpoPath,
      `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const idx = process.argv.indexOf("--output-dir");
const outDir = idx !== -1 ? process.argv[idx + 1] : "dist";
const jsDir = path.join(outDir, "_expo/static/js/ios");
fs.mkdirSync(jsDir, { recursive: true });
fs.writeFileSync(path.join(jsDir, "entry.hbc"), "bytecode", "utf8");
fs.writeFileSync(
  path.join(jsDir, "entry.hbc.map"),
  JSON.stringify({ version: 3, sources: [${JSON.stringify(mplFile)}], names: [], mappings: "AAAA" }),
  "utf8",
);
`,
      "utf8",
    );
    await NodeFSP.chmod(stubExpoPath, 0o755);

    const actionRes = NodeChildProcess.spawnSync(
      "bash",
      ["-euo", "pipefail", "-c", extractedRunScript],
      {
        cwd: actionWorkDir,
        env: {
          ...process.env,
          PATH: `${NodePath.dirname(process.execPath)}:${process.env.PATH ?? ""}`,
          PLATFORM: "ios",
          RUNNER_TEMP: actionRunnerTemp,
        },
        encoding: "utf8",
      },
    );
    expect(
      actionRes.status,
      `Executing action.yml audit step on an MPL export must fail (stdout=${actionRes.stdout}, stderr=${actionRes.stderr})`,
    ).not.toBe(0);
    expect(`${actionRes.stdout}\n${actionRes.stderr}`).toMatch(/Disallowed copyleft.*mpl-mod/i);
  });
});
