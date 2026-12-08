import "@papilot/server";
import { doctorCommand } from "./cli/doctor.ts";
import { policyCommand } from "./cli/policy.ts";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { Argument, Command } from "effect/cli";
import * as CliError from "effect/cli/CliError";

import * as NetService from "@t3tools/shared/Net";
import {
  applyBrandProductNames,
  getAppBranding,
  isCustomBrandingRegistered,
} from "@t3tools/shared/branding";
import packageJson from "../package.json" with { type: "json" };
import { acpMcpBridgeCommand, acpMcpCallCommand } from "./cli/acpMcpBridge.ts";
import { authCommand } from "./cli/auth.ts";
import { environmentCommand } from "./cli/environment.ts";
import { appCommand } from "./cli/app.ts";
import { browserCommand } from "./cli/browser.ts";
import { pairCommand } from "./cli/pair.ts";
import { hasCloudPublicConfig } from "./cloud/publicConfig.ts";
import { extendConnectionAttemptTimeout, keepOutboundFetchOnHttp1 } from "./outboundHttp.ts";
import { sharedServerCommandFlags } from "./cli/config.ts";
import { projectCommand } from "./cli/project.ts";
import { feedbackCommand } from "./cli/feedback.ts";
import { threadCommand } from "./cli/thread.ts";
import { workflowCommand } from "./cli/workflow.ts";
import { runDefaultServerCommand, serveCommand, startCommand } from "./cli/server.ts";
import { updateCommand } from "./cli/update.ts";
import {
  confirmCliInstall,
  inTerminalForeground,
  installCommand,
  offerCliInstall,
} from "./cli/install.ts";
import { uninstallCommand } from "./cli/uninstall.ts";
import { runServiceLauncherCli } from "./cli/serviceLauncher.ts";
import { speechWorkerCommand } from "./cli/speechWorker.ts";
import { claudeHistoryCommand } from "./cli/claudeHistory.ts";
import { sshHelperCommand } from "./cli/sshHelper.ts";
import { serviceCommand } from "./cli/service.ts";
import { servicePreflightCommand } from "./cli/servicePreflight.ts";
import { themeCommand } from "./cli/theme.ts";
import { traceCommand } from "./cli/trace.ts";
import { triageCommand } from "./cli/triage.ts";
import { connectCommand, statusCommand, upCommand } from "./cli/up.ts";

const layerCliRuntime = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer);

const getConnectPublicConfigMissingMessage = () => {
  const connectName = getAppBranding().connectName;
  return `${connectName} commands are unavailable: this build is missing ${connectName} public configuration.`;
};

class ConnectPublicConfigMissingError extends CliError.UserError {
  override get message() {
    return getConnectPublicConfigMissingMessage();
  }
}

const makeConnectUnavailableCommand = () =>
  Command.make("connect", {
    command: Argument.String("command").pipe(Argument.variadic),
  }).pipe(
    Command.withDescription(
      `${getAppBranding().connectName} is unavailable in builds without public configuration.`,
    ),
    Command.unlisted,
    Command.withHandler(() => {
      const message = getConnectPublicConfigMissingMessage();
      return Effect.fail(
        new CliError.ShowHelp({
          commandPath: [getAppBranding().cliCommand, "connect"],
          errors: [new ConnectPublicConfigMissingError({ cause: message })],
        }),
      );
    }),
  );

function brandHelpDoc<T>(value: T): T {
  if (typeof value === "string") {
    return applyBrandProductNames(value) as T;
  }
  if (Option.isOption(value)) {
    return Option.map(value, (inner) => brandHelpDoc(inner)) as T;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => brandHelpDoc(entry)) as T;
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      out[key] =
        key === "description" ||
        key === "shortDescription" ||
        key === "subcommands" ||
        key === "commands" ||
        key === "command" ||
        key === "usage" ||
        key === "flags" ||
        key === "inheritedFlags" ||
        key === "globalFlags" ||
        key === "args" ||
        key === "examples"
          ? brandHelpDoc(entry)
          : entry;
    }
    return out as T;
  }
  return value;
}

function applyBrandingToCommand<T extends object>(command: T): T {
  if (!isCustomBrandingRegistered()) {
    return command;
  }
  const cloned = Object.create(Object.getPrototypeOf(command)) as Record<string, unknown>;
  Object.assign(cloned, command);
  if (typeof cloned.description === "string") {
    cloned.description = applyBrandProductNames(cloned.description);
  }
  if (typeof cloned.shortDescription === "string") {
    cloned.shortDescription = applyBrandProductNames(cloned.shortDescription);
  }
  if (typeof cloned.buildHelpDoc === "function") {
    const originalBuildHelpDoc = cloned.buildHelpDoc as (
      ...args: ReadonlyArray<unknown>
    ) => unknown;
    cloned.buildHelpDoc = (...args: ReadonlyArray<unknown>) =>
      brandHelpDoc(Reflect.apply(originalBuildHelpDoc, cloned, args));
  }
  if (Array.isArray(cloned.subcommands)) {
    cloned.subcommands = cloned.subcommands.map((group) => {
      if (group !== null && typeof group === "object" && "commands" in group) {
        const typedGroup = group as { readonly commands: ReadonlyArray<object> };
        return {
          ...typedGroup,
          commands: typedGroup.commands.map((subcommand) => applyBrandingToCommand(subcommand)),
        };
      }
      return group;
    });
  }
  return cloned as T;
}

export const makeCli = ({ cloudEnabled = hasCloudPublicConfig } = {}) => {
  const cliCommand = getAppBranding().cliCommand;
  return applyBrandingToCommand(
    Command.make(cliCommand, { ...sharedServerCommandFlags }).pipe(
      Command.withDescription(
        `Run ${getAppBranding().baseName} in this terminal and open it in your browser. To use it from your other devices, run \`${cliCommand} up\`.`,
      ),
      Command.withHandler(runDefaultServerCommand),
      Command.withSubcommands([
        Command.make("help").pipe(
          Command.withDescription("Show command help."),
          Command.withHandler(() =>
            Effect.fail(new CliError.ShowHelp({ commandPath: [cliCommand], errors: [] })),
          ),
        ),
        acpMcpBridgeCommand,
        acpMcpCallCommand,
        startCommand,
        serveCommand,
        appCommand,
        pairCommand,
        authCommand,
        environmentCommand,
        browserCommand,
        projectCommand,
        threadCommand,
        feedbackCommand,
        workflowCommand,
        upCommand,
        statusCommand,
        serviceCommand,
        updateCommand,
        installCommand,
        uninstallCommand,
        // bin.ts runs the bare service invocation; this keeps flags and help working like other commands.
        Command.make("__service-launcher").pipe(
          Command.unlisted,
          // The launcher owns shutdown until its child exits; `runMain` would interrupt that shutdown.
          Command.withHandler(() => Effect.sync(() => void runServiceLauncherCli())),
        ),
        claudeHistoryCommand,
        speechWorkerCommand,
        sshHelperCommand,

        servicePreflightCommand,
        themeCommand,
        traceCommand,
        doctorCommand,
        policyCommand,
        triageCommand,
        cloudEnabled ? connectCommand : makeConnectUnavailableCommand(),
      ]),
    ),
  );
};

export const cli = makeCli();

export function runCli() {
  extendConnectionAttemptTimeout();
  keepOutboundFetchOnHttp1();
  offerCliInstall({
    args: process.argv.slice(2),
    // A child started over IPC (a service launcher) has no one to answer.
    interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY) && process.send === undefined,
    foreground: inTerminalForeground,
    confirm: confirmCliInstall,
  }).pipe(
    // The offer handles its own errors; even an unexpected defect must not stop the command.
    Effect.catchDefect(() => Effect.succeed(true)),
    Effect.flatMap((proceed) =>
      proceed
        ? Command.run(cli, { version: packageJson.version })
        : Effect.sync(() => {
            process.exitCode = 130;
          }),
    ),
    Effect.scoped,
    Effect.provide(layerCliRuntime),
    NodeRuntime.runMain,
  );
}
