import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { GitCommandError } from "@t3tools/contracts";
import {
  DEFAULT_APP_BRANDING,
  registerAppBranding,
  resetAppBrandingForTests,
} from "@t3tools/shared/branding";
import { assert, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { ChildProcessSpawner } from "effect/process";

import packageJson from "../../package.json" with { type: "json" };
import * as ServerConfig from "../config.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as TriageService from "./TriageService.ts";
import { pickSourceRef } from "./TriageService.ts";

const MAIN = "a1dc856ee61278d0199c36d4bcdef5fdea4d21fe\trefs/heads/main";

it("clones the server's release tag, peeling annotated tags to their commit", () => {
  assert.deepEqual(pickSourceRef(`${MAIN}\n7027b1f\trefs/tags/v0.1.1\n`, "0.1.1"), {
    ref: "v0.1.1",
    commit: "7027b1f",
  });
  assert.deepEqual(
    pickSourceRef(`${MAIN}\n1111111\trefs/tags/v0.1.1\n2222222\trefs/tags/v0.1.1^{}\n`, "0.1.1"),
    { ref: "v0.1.1", commit: "2222222" },
  );
});

const TestLayer = GitVcsDriver.layer.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-triage-service-" })),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const RELEASE_COMMIT = "7027b1f";

/** The service over a stub git that answers each command with `answer`. */
const makeTriage = (
  answer: (command: string) => Effect.Effect<string, GitCommandError> = (command) =>
    Effect.succeed(
      command === "ls-remote"
        ? `${RELEASE_COMMIT}\trefs/tags/v${packageJson.version}\n`
        : command === "rev-parse"
          ? `${RELEASE_COMMIT}\n`
          : "",
    ),
) =>
  Effect.gen(function* () {
    const git = yield* GitVcsDriver.GitVcsDriver;
    const commands: string[] = [];
    const argLists: Array<ReadonlyArray<string>> = [];
    const triage = yield* Layer.build(TriageService.layer).pipe(
      Effect.map(Context.get(TriageService.TriageService)),
      Effect.provideService(GitVcsDriver.GitVcsDriver, {
        ...git,
        execute: (input) => {
          const command = input.args[0] ?? "";
          commands.push(command);
          argLists.push([...input.args]);
          return answer(command).pipe(
            Effect.map((stdout) => ({
              exitCode: ChildProcessSpawner.ExitCode(0),
              stdout,
              stderr: "",
              stdoutTruncated: false,
              stderrTruncated: false,
            })),
          );
        },
      }),
    );
    return { triage, commands, argLists };
  });

const readContext = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const config = yield* ServerConfig.ServerConfig;
  const sessions = `${config.stateDir}/triage`;
  const [session] = yield* fs.readDirectory(sessions);
  return yield* fs.readFileString(`${sessions}/${session}/context.md`);
});

it.effect("reuses a finished clone without fetching", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const config = yield* ServerConfig.ServerConfig;
    yield* fs.makeDirectory(`${config.baseDir}/source/${RELEASE_COMMIT}/.git`, {
      recursive: true,
    });
    const { triage, commands } = yield* makeTriage();

    yield* triage.prepare({ client: {} });

    assert.deepEqual(commands, ["ls-remote", "rev-parse"]);
    assert.include(yield* readContext, "The server cloned the source for its own version");
  }).pipe(Effect.provide(TestLayer)),
);

it.effect("still starts triage when the source lookup fails", () =>
  Effect.gen(function* () {
    const { triage } = yield* makeTriage(() =>
      Effect.fail(
        new GitCommandError({
          operation: "TriageService.resolveSourceRef",
          command: "git ls-remote",
          cwd: "/",
          detail: "Could not resolve host: github.com",
        }),
      ),
    );

    const { prompt } = yield* triage.prepare({ client: {} });

    assert.include(prompt, "triage-playbook.md");
    assert.include(yield* readContext, "Could not resolve host: github.com");
  }).pipe(Effect.provide(TestLayer)),
);

it.effect(
  "uses branded repository URL for source lookup and clone without leaking app.t3.codes",
  () =>
    Effect.gen(function* () {
      const unregister = registerAppBranding({
        ...DEFAULT_APP_BRANDING,
        baseName: "Papilot",
        cliCommand: "papilot",
        urls: {
          ...DEFAULT_APP_BRANDING.urls,
          repository: "https://github.com/cu1ch3n/papilot3",
          desktopReleaseRepository: "cu1ch3n/papilot3",
          hostedAppHost: "",
        },
      });
      try {
        const remoteAddSeen = yield* Deferred.make<void>();
        const { triage, argLists } = yield* makeTriage((command) =>
          Effect.gen(function* () {
            if (command === "remote") {
              yield* Deferred.succeed(remoteAddSeen, undefined);
            }
            return command === "ls-remote"
              ? `${RELEASE_COMMIT}\trefs/tags/v${packageJson.version}\n`
              : "";
          }),
        );
        yield* triage.prepare({
          client: { label: "Papilot Web", webDeployment: "hosted" },
        });

        const lsRemote = argLists.find((args) => args[0] === "ls-remote");
        assert.isDefined(lsRemote);
        assert.include(lsRemote, "https://github.com/cu1ch3n/papilot3");
        assert.notInclude(lsRemote, "https://github.com/pingdotgg/t3code");

        yield* Deferred.await(remoteAddSeen);
        const remoteAdd = argLists.find((args) => args[0] === "remote" && args[1] === "add");
        assert.isDefined(remoteAdd);
        assert.include(remoteAdd, "https://github.com/cu1ch3n/papilot3");
        assert.notInclude(remoteAdd, "https://github.com/pingdotgg/t3code");

        const context = yield* readContext;
        assert.include(context, "https://github.com/cu1ch3n/papilot3");
        assert.notInclude(context, "app.t3.codes");
      } finally {
        unregister();
        resetAppBrandingForTests();
      }
    }).pipe(Effect.provide(TestLayer)),
);
