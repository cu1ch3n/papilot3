import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import { registerAppBranding, resetAppBrandingForTests } from "@t3tools/shared/branding";
import { cliArchiveFileName as sharedCliArchiveFileName } from "@t3tools/shared/cliRelease";
import { PAPILOT_BRANDING } from "@papilot/branding";
import { FetchHttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import { afterEach } from "vite-plus/test";

import {
  awaitCliNotarization,
  cliArchiveExecutableName,
  cliArchiveFileName,
  cliArchiveStem,
  resolveBuiltCliExecutable,
  signMacArchiveContents,
} from "./build-cli-archive.ts";
import { smokeCliArchive } from "./smoke-cli-archive.ts";

afterEach(() => {
  resetAppBrandingForTests();
});

const signedEnv = {
  PAPILOT_CLI_MAC_SIGN_IDENTITY: "Developer ID Application: Test (TEAM)",
  APPLE_API_KEY: "/tmp/AuthKey_TEST.p8",
  APPLE_API_KEY_ID: "TEST",
  APPLE_API_ISSUER: "issuer",
};

type NotaryReply = { readonly exitCode: number; readonly stdout?: string };

/** Stands in for `xcrun notarytool`, codesign and ditto; records each invocation. */
function stubSpawner(notary: (subcommand: string) => NotaryReply) {
  const calls: Array<ReadonlyArray<string>> = [];
  const spawner = ChildProcessSpawner.make((command) => {
    const argv = ChildProcess.isStandardCommand(command)
      ? [command.command, ...command.args.map(String)]
      : [];
    calls.push(argv);
    const reply = argv[1] === "notarytool" ? notary(argv[2] ?? "") : { exitCode: 0 };
    return Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(reply.exitCode)),
        exitStatus: Effect.succeed({
          _tag: "Exited",
          code: ChildProcessSpawner.ExitCode(reply.exitCode),
        }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: reply.stdout ? Stream.make(new TextEncoder().encode(reply.stdout)) : Stream.empty,
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      }),
    );
  });
  return { calls, spawner };
}

const withStubs = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  stub: ReturnType<typeof stubSpawner>,
  env: Record<string, string> = signedEnv,
) =>
  effect.pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, stub.spawner),
    Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
  );

const makeContent = Effect.fn("test.makeContent")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cli-notary-" });
  const contentDir = path.join(root, "content");
  yield* fs.makeDirectory(contentDir);
  const executablePath = path.join(contentDir, "t3");
  yield* fs.writeFileString(executablePath, "t3");
  return { root, contentDir, executablePath, submissionFile: path.join(root, "submission") };
});

const notarySubcommands = (calls: ReadonlyArray<ReadonlyArray<string>>) =>
  calls.filter((argv) => argv[1] === "notarytool").map((argv) => argv.slice(2));

it.layer(NodeServices.layer)("build-cli-archive notarization", (it) => {
  it.effect("records a deferred submission without waiting, then gates on Accepted", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      // Apple documents id and path for an unwaited submit; a pending status must not fail it.
      for (const submitted of [
        '{"id":"new-id","message":"Successfully uploaded file","path":"t3.zip"}',
        '{"id":"new-id","status":"In Progress"}',
      ]) {
        const content = yield* makeContent();
        yield* fs.writeFileString(content.submissionFile, "stale-id");
        const stub = stubSpawner((subcommand) =>
          subcommand === "submit"
            ? { exitCode: 0, stdout: submitted }
            : { exitCode: 0, stdout: '{"id":"new-id","status":"Accepted"}' },
        );

        yield* withStubs(
          signMacArchiveContents({
            repoRoot: content.root,
            contentDir: content.contentDir,
            executablePath: content.executablePath,
            notarySubmissionFile: Option.some(content.submissionFile),
          }),
          stub,
        );
        assert.equal(yield* fs.readFileString(content.submissionFile), "new-id");
        const [submit] = notarySubcommands(stub.calls);
        assert.equal(submit?.[0], "submit");
        assert.isFalse(submit?.includes("--wait"));

        yield* withStubs(awaitCliNotarization(content.submissionFile), stub);
        assert.deepEqual(notarySubcommands(stub.calls)[1]?.slice(0, 2), ["wait", "new-id"]);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("fails the gate unless Apple accepted the submission", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cases: ReadonlyArray<{
        readonly name: string;
        readonly wait: NotaryReply;
        readonly submitted?: boolean;
        readonly env?: Record<string, string>;
        readonly error: string | undefined;
        readonly fetchesLog?: boolean;
      }> = [
        {
          name: "invalid",
          wait: { exitCode: 0, stdout: '{"id":"sub","status":"Invalid"}' },
          error: "CliArchiveNotarizationRejectedError",
          fetchesLog: true,
        },
        {
          name: "rejected with a non-zero exit",
          wait: { exitCode: 1, stdout: '{"id":"sub","status":"Rejected"}' },
          error: "CliArchiveNotarizationRejectedError",
          fetchesLog: true,
        },
        {
          name: "still in progress",
          wait: { exitCode: 0, stdout: '{"id":"sub","status":"In Progress"}' },
          error: "CliArchiveNotarizationRejectedError",
        },
        {
          name: "still in progress with a non-zero exit",
          wait: { exitCode: 1, stdout: '{"id":"sub","status":"In Progress"}' },
          error: "CliArchiveCommandFailedError",
        },
        {
          name: "notarytool failed",
          wait: { exitCode: 69 },
          error: "CliArchiveCommandFailedError",
        },
        {
          name: "no status",
          wait: { exitCode: 0, stdout: '{"id":"sub"}' },
          error: "CliArchiveNotarizationRejectedError",
        },
        {
          name: "accepted with a non-zero exit",
          wait: { exitCode: 1, stdout: '{"id":"sub","status":"Accepted"}' },
          error: "CliArchiveCommandFailedError",
        },
        {
          name: "submission missing",
          wait: { exitCode: 0, stdout: '{"id":"sub","status":"Accepted"}' },
          submitted: false,
          error: "CliArchiveInputMissingError",
        },
        {
          name: "submission without credentials",
          wait: { exitCode: 0, stdout: '{"id":"sub","status":"Accepted"}' },
          env: { PAPILOT_CLI_MAC_SIGN_IDENTITY: signedEnv.PAPILOT_CLI_MAC_SIGN_IDENTITY },
          error: "CliArchiveInputMissingError",
        },
        {
          name: "notarization not configured",
          wait: { exitCode: 0 },
          submitted: false,
          env: {},
          error: undefined,
        },
      ];
      for (const testCase of cases) {
        const content = yield* makeContent();
        if (testCase.submitted !== false) yield* fs.writeFileString(content.submissionFile, "sub");
        const stub = stubSpawner(() => testCase.wait);
        const exit = yield* withStubs(
          awaitCliNotarization(content.submissionFile),
          stub,
          testCase.env,
        ).pipe(Effect.flip, Effect.option);
        assert.equal(Option.getOrUndefined(exit)?._tag, testCase.error, testCase.name);
        assert.equal(
          notarySubcommands(stub.calls).some((argv) => argv[0] === "log"),
          testCase.fetchesLog ?? false,
          testCase.name,
        );
      }
    }).pipe(Effect.scoped),
  );

  it.effect("fails a standalone build whose waited submission is not Accepted", () =>
    Effect.gen(function* () {
      const content = yield* makeContent();
      const stub = stubSpawner(() => ({ exitCode: 0, stdout: '{"id":"sub","status":"Invalid"}' }));
      const error = yield* withStubs(
        signMacArchiveContents({
          repoRoot: content.root,
          contentDir: content.contentDir,
          executablePath: content.executablePath,
          notarySubmissionFile: Option.none(),
        }),
        stub,
      ).pipe(Effect.flip);
      assert.equal(error._tag, "CliArchiveNotarizationRejectedError");
      assert.isTrue(notarySubcommands(stub.calls)[0]?.includes("--wait"));
    }).pipe(Effect.scoped),
  );
});

it.layer(Layer.mergeAll(NodeServices.layer, NetService.layer, FetchHttpClient.layer))(
  "build-cli-archive branding",
  (it) => {
    it.effect("uses the branded executable name for lookup, staging stem, and smoke checks", () =>
      Effect.gen(function* () {
        registerAppBranding(PAPILOT_BRANDING);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "papilot-cli-archive-brand-" });
        const serverDir = path.join(root, "apps/server");
        const distExeDir = path.join(serverDir, "dist-exe");
        yield* fs.makeDirectory(distExeDir, { recursive: true });

        assert.equal(cliArchiveExecutableName("mac"), "papilot");
        assert.equal(cliArchiveExecutableName("win"), "papilot.exe");
        assert.equal(cliArchiveStem("1.2.3", "mac", "arm64"), "papilot-1.2.3-darwin-arm64");
        assert.equal(
          cliArchiveFileName("1.2.3", "mac", "arm64"),
          "papilot-1.2.3-darwin-arm64.tar.gz",
        );
        assert.equal(
          sharedCliArchiveFileName("1.2.3", "darwin-arm64"),
          "papilot-1.2.3-darwin-arm64.tar.gz",
        );

        // Host build falls back to unsuffixed `papilot`, not `t3`.
        const hostResolved = yield* resolveBuiltCliExecutable({
          serverDir,
          platform: "mac",
          arch: "arm64",
        }).pipe(
          Effect.provideService(HostProcess.Platform, "darwin"),
          Effect.provideService(HostProcess.Architecture, "arm64"),
        );
        assert.equal(hostResolved.executableName, "papilot");
        assert.equal(hostResolved.builtExecutable, path.join(distExeDir, "papilot"));

        // Cross-target prefers `papilot-<target>` when present (and expects it when missing).
        const crossTarget = path.join(distExeDir, "papilot-linux-x64");
        yield* fs.writeFileString(crossTarget, "stub");
        const crossResolved = yield* resolveBuiltCliExecutable({
          serverDir,
          platform: "linux",
          arch: "x64",
        }).pipe(
          Effect.provideService(HostProcess.Platform, "darwin"),
          Effect.provideService(HostProcess.Architecture, "arm64"),
        );
        assert.equal(crossResolved.builtExecutable, crossTarget);

        // Archive smoke check rejects an archive containing `t3` instead of `papilot`.
        const stageRoot = path.join(root, "stage");
        const contentDir = path.join(stageRoot, "papilot-1.2.3-darwin-arm64");
        yield* fs.makeDirectory(path.join(contentDir, "client/.vite"), { recursive: true });
        yield* fs.writeFileString(path.join(contentDir, "t3"), "#!/bin/sh\n");
        yield* fs.writeFileString(path.join(contentDir, "client/index.html"), "<html></html>");
        yield* fs.writeFileString(path.join(contentDir, "client/.vite/manifest.json"), "{}");
        const badArchive = path.join(root, "bad.tar.gz");
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        yield* spawner
          .spawn(
            ChildProcess.make("tar", [
              "-czf",
              badArchive,
              "-C",
              stageRoot,
              "papilot-1.2.3-darwin-arm64",
            ]),
          )
          .pipe(Effect.flatMap((child) => child.exitCode));

        const smokeErr = yield* smokeCliArchive({
          archive: badArchive,
          expectVersion: "1.2.3",
        }).pipe(Effect.provideService(HostProcess.Platform, "darwin"), Effect.flip);
        assert.equal(smokeErr._tag, "CliArchiveSmokeError");
        assert.include(smokeErr.message, "missing papilot");
      }).pipe(Effect.scoped),
    );
  },
);
