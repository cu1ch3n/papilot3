// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - standalone guarded deploy CLI for CI and local maintainer runs.
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import {
  checkStructuredAlchemyPlan,
  parsePlanAllowlist,
  validateRelayDeployConfig,
  type PapilotRelayStage,
  type StructuredPlanGuardResult,
  type StructuredPlanLike,
} from "./relay-deploy-guards.ts";

const THIS_DIR = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const REPO_ROOT = NodePath.resolve(THIS_DIR, "../..");
const RELAY_DIR = NodePath.join(REPO_ROOT, "infra", "relay");

export type RelayDeployMode = "plan" | "deploy";

export interface ParsedRelayDeployArgs {
  readonly mode: RelayDeployMode;
  readonly stage: PapilotRelayStage;
  readonly allowRaw: string | undefined;
}

export type ParseRelayDeployArgsResult =
  | { readonly ok: true; readonly args: ParsedRelayDeployArgs }
  | { readonly ok: false; readonly error: string };

export function parseRelayDeployArgs(
  argv: ReadonlyArray<string>,
  env: Readonly<Record<string, string | undefined>> = process.env,
): ParseRelayDeployArgsResult {
  if (argv.length === 0) {
    return {
      ok: false,
      error:
        "Missing mode. Usage: relay-deploy.ts <plan|deploy> --stage <prod|staging> [--allow LogicalId:action,...]",
    };
  }
  const [rawMode, ...rest] = argv;
  if (rawMode !== "plan" && rawMode !== "deploy") {
    return {
      ok: false,
      error: `Unsupported mode ${JSON.stringify(rawMode)}; expected "plan" or "deploy".`,
    };
  }

  let stage: string | undefined;
  let allowRaw: string | undefined = env.PAPILOT_RELAY_ALLOW_PLAN_MUTATIONS;

  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i]!;
    if (token === "--") continue;
    if (token === "--force" || token === "-f") {
      return {
        ok: false,
        error:
          "Refusing --force: forced deploys bypass plan-guard semantics and are disabled for Papilot relay.",
      };
    }
    if (token === "--stage" || token === "-s") {
      stage = rest[i + 1];
      i += 1;
      continue;
    }
    if (token.startsWith("--stage=")) {
      stage = token.slice("--stage=".length);
      continue;
    }
    if (token === "--allow") {
      allowRaw = rest[i + 1];
      i += 1;
      continue;
    }
    if (token.startsWith("--allow=")) {
      allowRaw = token.slice("--allow=".length);
      continue;
    }
    if (token === "--yes" || token === "--no-input") {
      // Accepted for ergonomic parity with CI/CLI invocations; non-interactive apply is controlled by mode.
      continue;
    }
    return {
      ok: false,
      error: `Unsupported flag ${JSON.stringify(token)}.`,
    };
  }

  if (stage !== "prod" && stage !== "staging") {
    return {
      ok: false,
      error: `Missing or invalid --stage ${JSON.stringify(stage)}; expected "prod" or "staging".`,
    };
  }

  return {
    ok: true,
    args: { mode: rawMode, stage, allowRaw },
  };
}

export function formatStructuredPlan(plan: StructuredPlanLike): ReadonlyArray<string> {
  const lines: Array<string> = [];
  const resources = [
    ...Object.values(plan.resources),
    ...Object.values(plan.deletions ?? {}).filter((node) => node !== undefined),
  ].sort((a, b) => a.resource.LogicalId.localeCompare(b.resource.LogicalId));

  for (const node of resources) {
    lines.push(`[${node.resource.LogicalId}] (${node.resource.Type}) ${node.action}`);
  }
  for (const [id, task] of Object.entries(plan.actions ?? {}).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    if (task && task.action !== "noop") {
      lines.push(`[${id}] (Action) ${task.action}`);
    }
  }
  return lines;
}

export interface GuardedRelayRunDeps<Snapshot extends { readonly native: StructuredPlanLike }> {
  readonly mode: RelayDeployMode;
  readonly stage: PapilotRelayStage;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly allowRaw?: string | undefined;
  readonly computePlan: () => Promise<Snapshot>;
  readonly applyPlan: (snapshot: Snapshot) => Promise<unknown>;
  readonly log?: (line: string) => void;
  readonly logError?: (line: string) => void;
}

export interface GuardedRelayRunResult {
  readonly ok: boolean;
  readonly applied: boolean;
  readonly guard?: StructuredPlanGuardResult | undefined;
  readonly errors: ReadonlyArray<string>;
}

/**
 * Validates config and per-run exceptions, computes one plan snapshot, checks it by resource
 * type, and in deploy mode applies that exact snapshot (zero re-plan or TOCTOU drift).
 */
export async function executeGuardedRelayRun<
  Snapshot extends { readonly native: StructuredPlanLike },
>(deps: GuardedRelayRunDeps<Snapshot>): Promise<GuardedRelayRunResult> {
  const log = deps.log ?? console.log;
  const logError = deps.logError ?? console.error;

  const configCheck = validateRelayDeployConfig(deps.stage, deps.env);
  if (!configCheck.ok) {
    for (const error of configCheck.errors) {
      logError(`::error::${error}`);
    }
    return { ok: false, applied: false, errors: configCheck.errors };
  }
  log(`Papilot relay deploy config validated for stage "${deps.stage}".`);

  const parsedAllow = parsePlanAllowlist(deps.allowRaw);
  if (!parsedAllow.ok) {
    for (const error of parsedAllow.errors) {
      logError(`::error::${error}`);
    }
    return { ok: false, applied: false, errors: parsedAllow.errors };
  }

  const snapshot = await deps.computePlan();
  log(`Planned ${deps.stage} changes (single-snapshot guarded ${deps.mode}):`);
  for (const line of formatStructuredPlan(snapshot.native)) {
    log(`  ${line}`);
  }

  const guard = checkStructuredAlchemyPlan(snapshot.native, {
    allowlist: parsedAllow.allowlist,
  });

  for (const dbId of guard.migrationOnlyDatabaseUpdates) {
    log(`Allowed migration-only Planetscale.PostgresDatabase update: [${dbId}]`);
  }
  for (const exception of guard.consumedExceptions) {
    log(`Consumed per-run plan exception: ${exception}`);
  }

  if (!guard.ok) {
    for (const violation of guard.violations) {
      logError(`::error::${violation}`);
    }
    return { ok: false, applied: false, guard, errors: guard.violations };
  }

  log(
    `Structured plan guard passed (${guard.evaluatedCount} resource nodes evaluated, ${guard.consumedExceptions.length} exception(s) consumed).`,
  );

  if (deps.mode === "plan") {
    return { ok: true, applied: false, guard, errors: [] };
  }

  await deps.applyPlan(snapshot);
  log(`Papilot relay deploy complete for stage "${deps.stage}".`);
  return { ok: true, applied: true, guard, errors: [] };
}

const SENSITIVE_OUTPUT_KEY = /token|secret|key|password|credential/i;

function sanitizeStackOutput(output: unknown): Record<string, unknown> | undefined {
  if (output === null || typeof output !== "object" || Array.isArray(output)) {
    return undefined;
  }
  const safe: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(output as Record<string, unknown>)) {
    if (SENSITIVE_OUTPUT_KEY.test(key)) {
      safe[key] = value === undefined ? undefined : "<redacted>";
    } else {
      safe[key] = value;
    }
  }
  return safe;
}

async function runLiveCli(): Promise<void> {
  const parsed = parseRelayDeployArgs(process.argv.slice(2), process.env);
  if (!parsed.ok) {
    console.error(`::error::${parsed.error}`);
    process.exit(2);
  }
  const { mode, stage, allowRaw } = parsed.args;

  // Fail fast on config or allowlist errors BEFORE loading Alchemy or touching cloud APIs.
  const preConfig = validateRelayDeployConfig(stage, process.env);
  if (!preConfig.ok) {
    for (const error of preConfig.errors) {
      console.error(`::error::${error}`);
    }
    process.exit(1);
  }
  const preAllow = parsePlanAllowlist(allowRaw);
  if (!preAllow.ok) {
    for (const error of preAllow.errors) {
      console.error(`::error::${error}`);
    }
    process.exit(1);
  }

  process.env.ALCHEMY_TELEMETRY_DISABLED ??= "1";
  process.chdir(RELAY_DIR);

  const requireFromRelay = NodeModule.createRequire(NodePath.join(RELAY_DIR, "package.json"));
  const alchemistEntry = requireFromRelay.resolve("alchemy/Alchemist");
  const alchemyPkgDir = NodePath.resolve(NodePath.dirname(alchemistEntry), "../..");

  // Install Alchemy's Oxc TypeScript loader before importing alchemy.run.ts (matches alchemy/bin/cli.js).
  await import(NodeURL.pathToFileURL(NodePath.join(alchemyPkgDir, "bin", "register-oxc.js")).href);

  type EffectLike<A = unknown> = {
    readonly [Symbol.iterator]: () => Generator<unknown, A, unknown>;
    readonly pipe: (...fns: ReadonlyArray<unknown>) => EffectLike<unknown>;
  };

  const Alchemist = (await import(NodeURL.pathToFileURL(alchemistEntry).href)) as {
    readonly importStack: (main: string) => EffectLike<unknown>;
    readonly plan: (options: {
      readonly stack: unknown;
      readonly stage: string;
      readonly operation: "deploy";
      readonly updateStateStore?: boolean;
    }) => EffectLike<{ readonly native: StructuredPlanLike }>;
    readonly apply: (snapshot: unknown) => EffectLike<unknown>;
    readonly layer: () => unknown;
  };
  const Effect = (await import(
    NodeURL.pathToFileURL(requireFromRelay.resolve("effect/Effect")).href
  )) as {
    readonly gen: (fn: () => Generator<unknown, unknown, unknown>) => EffectLike<unknown>;
    readonly promise: <A>(fn: () => Promise<A>) => EffectLike<A>;
    readonly provide: (layer: unknown) => unknown;
    readonly scoped: unknown;
    readonly runPromise: <A>(effect: EffectLike<A>) => Promise<A>;
  };

  let runResult: GuardedRelayRunResult | undefined;
  let sanitizedOutput: Record<string, unknown> | undefined;

  // Single Effect.scoped holds the Alchemy state-store lease continuously across
  // Alchemist.plan -> checkStructuredAlchemyPlan(snapshot.native) -> Alchemist.apply(snapshot).
  const program = Effect.gen(function* () {
    const stack = yield* Alchemist.importStack(NodePath.join(RELAY_DIR, "alchemy.run.ts"));
    const snapshot = yield* Alchemist.plan({
      stack,
      stage,
      operation: "deploy",
      updateStateStore: mode === "deploy",
    });

    runResult = yield* Effect.promise(() =>
      executeGuardedRelayRun({
        mode: "plan",
        stage,
        env: process.env,
        allowRaw,
        computePlan: async () => snapshot,
        applyPlan: async () => undefined,
      }),
    );

    if (!runResult.ok || mode === "plan") {
      return;
    }

    const appliedOutput = yield* Alchemist.apply(snapshot);
    sanitizedOutput = sanitizeStackOutput(appliedOutput);
    runResult = { ...runResult, applied: true };
  }).pipe(Effect.provide(Alchemist.layer()), Effect.scoped);

  await Effect.runPromise(program);

  if (!runResult?.ok) {
    process.exit(1);
  }
  if (sanitizedOutput) {
    console.log("Stack outputs (secrets redacted):", JSON.stringify(sanitizedOutput, null, 2));
  }
}

if (process.argv[1] && import.meta.url === NodeURL.pathToFileURL(process.argv[1]).href) {
  runLiveCli().catch((error) => {
    console.error(
      "::error::Guarded relay deploy failed:",
      error instanceof Error ? error.message : String(error),
    );
    process.exit(1);
  });
}
