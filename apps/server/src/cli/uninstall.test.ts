// @effect-diagnostics nodeBuiltinImport:off - The test observes a real cleanup-shell spawn failure.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import {
  DEFAULT_APP_BRANDING,
  registerAppBranding,
  resetAppBrandingForTests,
} from "@t3tools/shared/branding";
import { afterEach, vi } from "vite-plus/test";

const TEST_PAPILOT_BRANDING = {
  ...DEFAULT_APP_BRANDING,
  baseName: "Papilot",
  cliCommand: "papilot",
  envPrefix: "PAPILOT_",
  serviceName: "papilot",
  defaultHomeDirName: ".papilot3",
  desktop: {
    ...DEFAULT_APP_BRANDING.desktop,
    appId: "ai.papilot.desktop",
  },
} as const;

import packageJson from "../../package.json" with { type: "json" };
import * as BootService from "../cloud/bootService.ts";
import { posixLauncherScript } from "../cloud/pinnedRuntime.ts";
import {
  findOwnedLauncher,
  findRecordedLaunchers,
  spawnWindowsRemoval,
  uninstallCommand,
} from "./uninstall.ts";

vi.mock("node:child_process", { spy: true });

afterEach(() => {
  vi.restoreAllMocks();
  resetAppBrandingForTests();
});

it.layer(Layer.mergeAll(NodeServices.layer, NetService.layer))("t3 uninstall command", (it) => {
  it.effect.each([
    {
      label: "names another home's service it leaves installed",
      installedBaseDir: "/home/me/.t3",
      otherFromRead: 1,
      removed: [],
      output: "--base-dir '/home/me/.t3'",
    },
  ])("$label", (input) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-uninstall-cli-test-" });
      const uninstalls: Array<true> = [];
      let reads = 0;
      vi.spyOn(BootService, "layer").mockReturnValue(
        Layer.succeed(
          BootService.BootService,
          BootService.BootService.of({
            status: Effect.sync(() => ({
              supported: true,
              installed: true,
              current: true,
              ...(input.installedBaseDir === undefined
                ? {}
                : { installedBaseDir: input.installedBaseDir }),
              ...(++reads >= input.otherFromRead ? { otherBaseDir: "/home/me/.t3" } : {}),
              unitPath: "/home/me/.config/systemd/user/t3code.service",
              logPath: "/home/me/.t3/userdata/logs/boot-service.log",
            })),
            withStopped: (operation) => operation,
            restart: Effect.die("unexpected restart"),
            install: () => Effect.die("unexpected install"),
            uninstall: Effect.sync(() => {
              uninstalls.push(true);
              return true;
            }),
          }),
        ),
      );

      const output = yield* Command.runWith(uninstallCommand, { version: packageJson.version })([
        "--base-dir",
        baseDir,
        "--yes",
      ]).pipe(
        Effect.andThen(TestConsole.logLines),
        Effect.map((lines) => lines.join("\n")),
        Effect.provideService(HostProcess.Environment, {}),
        Effect.provideService(HostProcess.IsExecutable, false),
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
            Layer.fresh(TestConsole.layer),
          ),
        ),
      );
      assert.deepStrictEqual(uninstalls, input.removed);
      assert.include(output, input.output);
    }),
  );

  it.effect.each([
    {
      label: "refuses to remove runtimeDir while a legacy systemd unit targets this home",
      platform: "linux" as const,
      unitRelPath: ".config/systemd/user/t3code.service",
      unitContents: (baseDir: string) =>
        `[Service]\nEnvironment=${DEFAULT_APP_BRANDING.envPrefix}HOME=${baseDir}\nExecStart=${baseDir}/runtime/versions/1.0.0/t3 __service-launcher\n`,
      expectedHint: "systemctl --user disable --now t3code.service",
    },
    {
      label: "refuses to remove runtimeDir while a legacy launchd plist targets this home",
      platform: "darwin" as const,
      unitRelPath: "Library/LaunchAgents/com.t3tools.t3code.service.plist",
      unitContents: (baseDir: string) =>
        `<?xml version="1.0"?><plist><dict><key>EnvironmentVariables</key><dict><key>${DEFAULT_APP_BRANDING.envPrefix}HOME</key><string>${baseDir}</string></dict></dict></plist>`,
      expectedHint: "launchctl bootout gui/$(id -u)/com.t3tools.t3code.service",
    },
    {
      label: "refuses to remove runtimeDir while a legacy Windows task XML targets this home",
      platform: "win32" as const,
      unitRelPath: "AppData/Local/t3code/t3code-task.xml",
      unitContents: (baseDir: string) =>
        `<Task><Actions><Exec><Arguments>--headless "${baseDir}/runtime/versions/1.0.0/t3.exe" "__service-launcher" "--base-dir" "${baseDir}"</Arguments></Exec></Actions></Task>`,
      expectedHint: 'old "t3code" scheduled task',
    },
  ])("$label", (testCase) =>
    Effect.gen(function* () {
      registerAppBranding(TEST_PAPILOT_BRANDING);
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs
        .makeTempDirectoryScoped({ prefix: "papilot-uninstall-legacy-" })
        .pipe(Effect.flatMap(fs.realPath));
      const baseDir = path.join(root, "home");
      const otherDir = path.join(root, "other-home");
      const runtimeDir = path.join(baseDir, "runtime");
      yield* fs.makeDirectory(path.join(runtimeDir, "versions", "1.0.0"), { recursive: true });
      yield* fs.makeDirectory(otherDir, { recursive: true });

      const legacyUnitPath = path.join(root, testCase.unitRelPath);
      yield* fs.makeDirectory(path.dirname(legacyUnitPath), { recursive: true });
      yield* fs.writeFileString(legacyUnitPath, testCase.unitContents(baseDir));

      vi.spyOn(BootService, "layer").mockReturnValue(
        Layer.succeed(
          BootService.BootService,
          BootService.BootService.of({
            status: Effect.succeed({
              supported: true,
              installed: false,
              current: false,
              unitPath: path.join(root, "current-unit"),
              logPath: path.join(baseDir, "userdata/logs/boot-service.log"),
            }),
            withStopped: (operation) => operation,
            restart: Effect.die("unexpected restart"),
            install: () => Effect.die("unexpected install"),
            uninstall: Effect.succeed(false),
          }),
        ),
      );

      const env: Record<string, string> =
        testCase.platform === "win32"
          ? { USERPROFILE: root, LOCALAPPDATA: path.join(root, "AppData/Local") }
          : { HOME: root };

      const run = (targetDir: string) =>
        Command.runWith(uninstallCommand, { version: packageJson.version })([
          "--base-dir",
          targetDir,
          "--yes",
        ]).pipe(
          Effect.provideService(HostProcess.Platform, testCase.platform),
          Effect.provideService(HostProcess.Environment, env),
          Effect.provideService(HostProcess.HomeDirectory, root),
          Effect.provideService(HostProcess.IsExecutable, false),
          Effect.provide(
            Layer.mergeAll(
              ConfigProvider.layer(ConfigProvider.fromEnv({ env })),
              Layer.fresh(TestConsole.layer),
            ),
          ),
        );

      const error = yield* run(baseDir).pipe(Effect.flip);
      assert.equal(error._tag, "CliUninstallError");
      assert.include(error.message, legacyUnitPath);
      assert.include(error.message, testCase.expectedHint);
      // Runtime directory must still exist because uninstall refused to strand the legacy unit.
      assert.isTrue(yield* fs.exists(runtimeDir));

      // Uninstalling a different home is unaffected by the legacy unit targeting `baseDir`.
      const otherRuntimeDir = path.join(otherDir, "runtime");
      yield* fs.makeDirectory(otherRuntimeDir, { recursive: true });
      if (testCase.platform !== "win32") {
        yield* run(otherDir);
        assert.isFalse(yield* fs.exists(otherRuntimeDir));
      }
    }),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "refuses to uninstall when a legacy service plist exists but is unreadable (chmod 000)",
    () =>
      Effect.gen(function* () {
        registerAppBranding(TEST_PAPILOT_BRANDING);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs
          .makeTempDirectoryScoped({ prefix: "t3-uninstall-unreadable-" })
          .pipe(Effect.flatMap(fs.realPath));
        const baseDir = path.join(root, ".papilot3");
        const runtimeDir = path.join(baseDir, "runtime");
        yield* fs.makeDirectory(path.join(runtimeDir, "versions", "1.0.0"), { recursive: true });
        yield* fs.writeFileString(path.join(runtimeDir, "versions", "1.0.0", "papilot"), "");

        const legacyPlist = path.join(
          root,
          "Library/LaunchAgents/com.t3tools.t3code.service.plist",
        );
        yield* fs.makeDirectory(path.dirname(legacyPlist), { recursive: true });
        yield* fs.writeFileString(legacyPlist, "<plist/>");
        yield* fs.chmod(legacyPlist, 0o000);
        yield* Effect.addFinalizer(() => fs.chmod(legacyPlist, 0o600).pipe(Effect.ignore));

        vi.spyOn(BootService, "layer").mockReturnValue(
          Layer.succeed(
            BootService.BootService,
            BootService.BootService.of({
              status: Effect.succeed({
                supported: true,
                installed: false,
                current: false,
                unitPath: path.join(root, "Library/LaunchAgents/ai.papilot.desktop.service.plist"),
                logPath: path.join(baseDir, "userdata/logs/boot-service.log"),
              }),
              withStopped: (operation) => operation,
              restart: Effect.die("unexpected restart"),
              install: () => Effect.die("unexpected install"),
              uninstall: Effect.succeed(false),
            }),
          ),
        );

        const env = { HOME: root };
        const error = yield* Command.runWith(uninstallCommand, { version: packageJson.version })([
          "--base-dir",
          baseDir,
          "--yes",
        ]).pipe(
          Effect.provideService(HostProcess.Platform, "darwin"),
          Effect.provideService(HostProcess.Environment, env),
          Effect.provideService(HostProcess.HomeDirectory, root),
          Effect.provideService(HostProcess.IsExecutable, false),
          Effect.provide(
            Layer.mergeAll(
              ConfigProvider.layer(ConfigProvider.fromEnv({ env })),
              Layer.fresh(TestConsole.layer),
            ),
          ),
          Effect.flip,
        );

        assert.equal(error._tag, "CliUninstallError");
        assert.include(error.message, legacyPlist);
        assert.include(error.message, "unreadable");
        assert.isTrue(yield* fs.exists(runtimeDir));
      }),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "refuses to uninstall when a legacy LaunchAgent plist is binary1 targeting this home or unparseable binary data",
    () =>
      Effect.gen(function* () {
        registerAppBranding(TEST_PAPILOT_BRANDING);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs
          .makeTempDirectoryScoped({ prefix: "t3-uninstall-binary-plist-" })
          .pipe(Effect.flatMap(fs.realPath));
        const baseDir = path.join(root, ".papilot3");
        const otherDir = path.join(root, ".other-home");
        const runtimeDir = path.join(baseDir, "runtime");
        yield* fs.makeDirectory(path.join(runtimeDir, "versions", "1.0.0"), { recursive: true });
        yield* fs.writeFileString(path.join(runtimeDir, "versions", "1.0.0", "papilot"), "");
        yield* fs.makeDirectory(otherDir, { recursive: true });

        const legacyPlist = path.join(
          root,
          "Library/LaunchAgents/com.t3tools.t3code.service.plist",
        );
        yield* fs.makeDirectory(path.dirname(legacyPlist), { recursive: true });

        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const writeBinaryOrStub = (targetBaseDir: string) =>
          Effect.gen(function* () {
            const xml = [
              `<?xml version="1.0" encoding="UTF-8"?>`,
              `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">`,
              `<plist version="1.0"><dict>`,
              `<key>Label</key><string>com.t3tools.t3code.service</string>`,
              `<key>ProgramArguments</key><array><string>${targetBaseDir}/runtime/versions/1.0.0/t3</string></array>`,
              `<key>EnvironmentVariables</key><dict><key>${DEFAULT_APP_BRANDING.envPrefix}HOME</key><string>${targetBaseDir}</string></dict>`,
              `</dict></plist>`,
            ].join("\n");
            yield* fs.writeFileString(legacyPlist, xml);
            if (HostProcess.Platform.defaultValue() === "darwin") {
              const handle = yield* spawner.spawn(
                ChildProcess.make("/usr/bin/plutil", ["-convert", "binary1", legacyPlist]),
              );
              const exitCode = yield* handle.exitCode;
              assert.equal(Number(exitCode), 0);
            } else {
              // On non-macOS hosts without plutil, raw bplist00 bytes must still be treated as unknown -> refuse.
              yield* fs.writeFile(legacyPlist, new TextEncoder().encode("bplist00\x00unparseable"));
            }
          });

        vi.spyOn(BootService, "layer").mockReturnValue(
          Layer.succeed(
            BootService.BootService,
            BootService.BootService.of({
              status: Effect.succeed({
                supported: true,
                installed: false,
                current: false,
                unitPath: path.join(root, "Library/LaunchAgents/ai.papilot.desktop.service.plist"),
                logPath: path.join(baseDir, "userdata/logs/boot-service.log"),
              }),
              withStopped: (operation) => operation,
              restart: Effect.die("unexpected restart"),
              install: () => Effect.die("unexpected install"),
              uninstall: Effect.succeed(false),
            }),
          ),
        );

        const runUninstall = (targetDir: string) => {
          const env = { HOME: root };
          return Command.runWith(uninstallCommand, { version: packageJson.version })([
            "--base-dir",
            targetDir,
            "--yes",
          ]).pipe(
            Effect.provideService(HostProcess.Platform, "darwin"),
            Effect.provideService(HostProcess.Environment, env),
            Effect.provideService(HostProcess.HomeDirectory, root),
            Effect.provideService(HostProcess.IsExecutable, false),
            Effect.provide(
              Layer.mergeAll(
                ConfigProvider.layer(ConfigProvider.fromEnv({ env })),
                Layer.fresh(TestConsole.layer),
              ),
            ),
          );
        };

        // Case 1: valid binary1 plist pointing to baseDir must block uninstall.
        yield* writeBinaryOrStub(baseDir);
        const binaryError = yield* runUninstall(baseDir).pipe(Effect.flip);
        assert.equal(binaryError._tag, "CliUninstallError");
        assert.include(binaryError.message, legacyPlist);
        assert.isTrue(yield* fs.exists(runtimeDir));

        // Case 2: corrupted/unparseable binary plist must also refuse rather than silently matching zero.
        yield* fs.writeFile(legacyPlist, new TextEncoder().encode("bplist00\x00corrupt"));
        const corruptError = yield* runUninstall(baseDir).pipe(Effect.flip);
        assert.equal(corruptError._tag, "CliUninstallError");
        assert.include(corruptError.message, legacyPlist);
        assert.isTrue(yield* fs.exists(runtimeDir));

        // Case 3: on macOS, a valid binary1 plist pointing to a different home allows uninstalling baseDir.
        if (HostProcess.Platform.defaultValue() === "darwin") {
          yield* writeBinaryOrStub(otherDir);
          yield* runUninstall(baseDir);
          assert.isFalse(yield* fs.exists(runtimeDir));
        }
      }),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "removes a pre-recording install's command when run through npx",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-uninstall-cli-test-" });
        const baseDir = path.join(home, ".t3");
        const entry = (version: string) => path.join(baseDir, "runtime/versions", version, "t3");
        const installed = entry("0.1.0");
        for (const executable of [installed, entry(packageJson.version)]) {
          yield* fs.makeDirectory(path.dirname(executable), { recursive: true });
          yield* fs.writeFileString(executable, "", { mode: 0o755 });
        }
        const binDir = path.join(home, ".local/bin");
        const launcher = path.join(binDir, "t3");
        yield* fs.makeDirectory(binDir, { recursive: true });
        yield* fs.symlink(installed, launcher);
        vi.spyOn(BootService, "layer").mockReturnValue(
          Layer.succeed(
            BootService.BootService,
            BootService.BootService.of({
              status: Effect.succeed({
                supported: true,
                installed: false,
                current: false,
                unitPath: path.join(home, "t3code.service"),
                logPath: path.join(home, "boot-service.log"),
              }),
              withStopped: (operation) => operation,
              restart: Effect.die("unexpected restart"),
              install: () => Effect.die("unexpected install"),
              uninstall: Effect.die("unexpected service removal"),
            }),
          ),
        );

        yield* Command.runWith(uninstallCommand, { version: packageJson.version })([
          "--base-dir",
          baseDir,
          "--yes",
        ]).pipe(
          Effect.provideService(HostProcess.Environment, { PATH: binDir }),
          Effect.provideService(HostProcess.HomeDirectory, home),
          Effect.provideService(HostProcess.IsExecutable, true),
          Effect.provideService(HostProcess.InvokedAs, entry(packageJson.version)),
          Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))),
        );

        assert.isFalse(yield* fs.exists(path.join(baseDir, "runtime")));
        assert.isFalse(yield* fs.readLink(launcher).pipe(Effect.isSuccess));
      }),
  );
});

it.layer(NodeServices.layer)("t3 uninstall launcher", (it) => {
  it.effect("claims only a launcher that points into this home's runtime tree", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      // macOS spells the temp folder /var but resolves it to /private/var.
      const root = yield* fs
        .makeTempDirectoryScoped({ prefix: "t3-uninstall-" })
        .pipe(Effect.flatMap(fs.realPath));
      const versionsDir = path.join(root, "runtime/versions");
      const exe = path.join(versionsDir, "1.0.0/t3");
      const otherExe = path.join(root, "other/runtime/versions/1.0.0/t3");
      const copy = path.join(root, "copy/t3");
      for (const file of [exe, otherExe, copy]) {
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(file, "");
      }
      const ours = path.join(root, "bin/t3");
      const theirs = path.join(root, "other/bin/t3");
      yield* fs.makeDirectory(path.dirname(ours), { recursive: true });
      yield* fs.makeDirectory(path.dirname(theirs), { recursive: true });
      yield* fs.symlink(exe, ours);
      yield* fs.symlink(otherExe, theirs);

      assert.equal(yield* findOwnedLauncher({ launchedAs: ours, versionsDir }), ours);
      assert.isUndefined(yield* findOwnedLauncher({ launchedAs: theirs, versionsDir }));
      assert.isUndefined(yield* findOwnedLauncher({ launchedAs: copy, versionsDir }));
      assert.isUndefined(yield* findOwnedLauncher({ launchedAs: undefined, versionsDir }));
      // A script launcher execs by absolute path, so argv0 names the executable.
      const scriptDir = path.join(root, "script-bin");
      const script = path.join(scriptDir, "t3");
      yield* fs.makeDirectory(scriptDir);
      yield* fs.writeFileString(script, posixLauncherScript(exe), { mode: 0o755 });
      assert.equal(
        yield* findOwnedLauncher({ launchedAs: exe, versionsDir }).pipe(
          Effect.provideService(HostProcess.Environment, { PATH: scriptDir }),
        ),
        script,
      );
      const editedScript = path.join(scriptDir, "t3-edited");
      yield* fs.writeFileString(editedScript, `${posixLauncherScript(exe)}# mine\n`);

      // On Windows, only the shim exactly as written is ours; a user's wrapper stays.
      const shimDir = path.join(root, "win-bin");
      const shim = path.join(shimDir, "t3.cmd");
      yield* fs.makeDirectory(shimDir);
      const windowsOwner = (contents: string) =>
        fs
          .writeFileString(shim, contents)
          .pipe(
            Effect.andThen(findOwnedLauncher({ launchedAs: exe, versionsDir })),
            Effect.provideService(HostProcess.Platform, "win32"),
            Effect.provideService(HostProcess.Environment, { PATH: shimDir }),
          );
      assert.equal(yield* windowsOwner(`@echo off\r\n"${exe}" %*`), shim);
      assert.isUndefined(yield* windowsOwner(`@echo off\r\nset FOO=1\r\n"${exe}" %*`));

      // npx can run another version than the installed one, so uninstall also reads the
      // recorded launchers: through a symlinked home, and dangling after a prune.
      const throughAlias = path.join(root, "bin/t3-alias");
      const pruned = path.join(root, "bin/t3-pruned");
      const scriptThroughAlias = path.join(scriptDir, "t3-alias");
      const prunedScript = path.join(scriptDir, "t3-pruned");
      yield* fs.symlink(root, path.join(root, "alias"));
      yield* fs.symlink(path.join(root, "alias/runtime/versions/1.0.0/t3"), throughAlias);
      yield* fs.symlink(path.join(versionsDir, "0.9.0/t3"), pruned);
      yield* fs.writeFileString(
        scriptThroughAlias,
        posixLauncherScript(path.join(root, "alias/runtime/versions/1.0.0/t3")),
        { mode: 0o755 },
      );
      yield* fs.writeFileString(
        prunedScript,
        posixLauncherScript(path.join(versionsDir, "0.9.0/t3")),
        { mode: 0o755 },
      );
      // Another program inside a version is not a launcher.
      const sibling = path.join(root, "bin/t3-sibling");
      yield* fs.symlink(path.join(versionsDir, "1.0.0/node"), sibling);
      yield* fs.writeFileString(
        path.join(root, "runtime/launchers"),
        [
          ours,
          theirs,
          copy,
          throughAlias,
          pruned,
          sibling,
          script,
          scriptThroughAlias,
          prunedScript,
          editedScript,
          path.join(root, "missing"),
        ].join("\n") + "\n",
      );
      for (const dir of [versionsDir, path.join(root, "alias/runtime/versions")]) {
        assert.deepStrictEqual(yield* findRecordedLaunchers(dir), [
          ours,
          throughAlias,
          pruned,
          script,
          scriptThroughAlias,
          prunedScript,
        ]);
      }

      // On Windows only an unedited t3.cmd is ours; a hand-edited wrapper belongs to the user.
      const cmd = path.join(root, "bin/t3.cmd");
      const edited = path.join(root, "bin/edited.cmd");
      yield* fs.writeFileString(cmd, `@echo off\r\n"${exe}" %*`);
      yield* fs.writeFileString(edited, `@echo off\r\nset "PAPILOT_HOME=D:\\other"\r\n"${exe}" %*`);
      yield* fs.writeFileString(path.join(root, "runtime/launchers"), `${cmd}\r\n${edited}\r\n`);
      assert.deepStrictEqual(
        yield* findRecordedLaunchers(versionsDir).pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
        ),
        [cmd],
      );
    }).pipe(Effect.provideService(HostProcess.Platform, "linux")),
  );
});

it.live.runIf(HostProcess.Platform.defaultValue() === "win32")(
  "t3 uninstall has cmd.exe remove the runtime directory with System32 tools, preserving spaces and literal environment-variable syntax",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-uninstall-" });
      const runtimeDir = path.join(root, "t3 home %COMSPEC% !COMSPEC! & data", "runtime");
      yield* fs.makeDirectory(path.join(runtimeDir, "versions", "1.0.0"), { recursive: true });
      yield* fs.writeFileString(path.join(runtimeDir, "versions", "1.0.0", "t3.exe"), "");

      // The directory `t3 uninstall` is run from holds its own `ping`, which must stay unused.
      const marker = path.join(root, "ping-ran.txt");
      yield* fs.writeFileString(path.join(root, "ping.cmd"), '@echo ran>"%~dp0ping-ran.txt"\r\n');
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          const previous = process.cwd();
          process.chdir(root);
          return previous;
        }),
        (previous) => Effect.sync(() => process.chdir(previous)),
      );

      const child = spawnWindowsRemoval(yield* HostProcess.Environment, runtimeDir);
      yield* Effect.callback<void, Error>((resume) => {
        child.once("error", (error) => resume(Effect.fail(error)));
        child.once("exit", (code) =>
          resume(code === 0 ? Effect.void : Effect.die(`cmd.exe exited with ${code}`)),
        );
      });

      assert.isFalse(yield* fs.exists(runtimeDir));
      assert.isFalse(yield* fs.exists(marker));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
