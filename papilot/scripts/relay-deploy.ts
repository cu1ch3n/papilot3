// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - standalone guarded deploy CLI for CI and local plan runs.
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import {
  EXPECTED_COMMON_VARS,
  assertCiDeployEnvironment,
  assertValidNativePlanShape,
  checkStructuredAlchemyPlan,
  parsePlanAllowlist,
  resolveEffectiveRelayEnv,
  validateRelayDeployConfig,
  type PapilotRelayStage,
  type StructuredPlanGuardResult,
  type StructuredPlanLike,
  type ValidationResult,
} from "./relay-deploy-guards.ts";

const THIS_DIR = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const REPO_ROOT = NodePath.resolve(THIS_DIR, "../..");
const RELAY_DIR = NodePath.join(REPO_ROOT, "infra", "relay");
const PLANETSCALE_API = "https://api.planetscale.com/v1";
const RELAY_DATABASE_NAME = "t3coderelay";
const RELAY_PRIMARY_BRANCH = "main";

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

/**
 * Read-only pre-apply check against the PlanetScale API confirming the live primary branch SKU
 * still matches Papilot's approved PS_5 / 0-replica / ap-northeast profile before applying.
 */
export async function verifyLivePlanetscaleBranchSku(options: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly database?: string;
  readonly branch?: string;
  readonly fetchImpl?: typeof fetch;
}): Promise<ValidationResult & { readonly observedClusterName?: string | undefined }> {
  const org = (options.env.PLANETSCALE_ORGANIZATION ?? "").trim();
  const tokenId = (options.env.PLANETSCALE_API_TOKEN_ID ?? "").trim();
  const token = (options.env.PLANETSCALE_API_TOKEN ?? "").trim();
  if (!org || !tokenId || !token) {
    return {
      ok: false,
      errors: [
        "Missing PlanetScale credentials for live branch SKU verification (PLANETSCALE_ORGANIZATION, PLANETSCALE_API_TOKEN_ID, PLANETSCALE_API_TOKEN).",
      ],
    };
  }

  const database = options.database ?? RELAY_DATABASE_NAME;
  const branch = options.branch ?? RELAY_PRIMARY_BRANCH;
  const fetchFn = options.fetchImpl ?? fetch;
  const url = `${PLANETSCALE_API}/organizations/${encodeURIComponent(org)}/databases/${encodeURIComponent(database)}/branches/${encodeURIComponent(branch)}`;

  let response: Response;
  try {
    response = await fetchFn(url, {
      method: "GET",
      headers: { Authorization: `${tokenId}:${token}` },
    });
  } catch (error) {
    return {
      ok: false,
      errors: [
        `Failed to query live PlanetScale branch SKU: ${error instanceof Error ? error.message : String(error)}`,
      ],
    };
  }

  if (!response.ok) {
    return {
      ok: false,
      errors: [
        `PlanetScale live branch SKU check returned HTTP ${response.status} for ${org}/${database}/${branch}.`,
      ],
    };
  }

  const body = (await response.json()) as {
    readonly cluster_name?: unknown;
    readonly replica_count?: unknown;
    readonly region?: { readonly slug?: unknown } | undefined;
  };
  const clusterName = typeof body.cluster_name === "string" ? body.cluster_name : "";
  const expectedTier = EXPECTED_COMMON_VARS.RELAY_PLANETSCALE_CLUSTER_SIZE!;
  const expectedReplicas = Number(EXPECTED_COMMON_VARS.RELAY_PLANETSCALE_REPLICAS);
  const expectedRegion = EXPECTED_COMMON_VARS.RELAY_PLANETSCALE_REGION!;
  const errors: Array<string> = [];

  if (clusterName !== expectedTier && !clusterName.startsWith(`${expectedTier}_`)) {
    errors.push(
      `Live PlanetScale branch SKU drift on ${database}/${branch}: expected ${expectedTier}*, observed ${JSON.stringify(clusterName)}.`,
    );
  }
  if (typeof body.replica_count === "number" && body.replica_count !== expectedReplicas) {
    errors.push(
      `Live PlanetScale replica count drift on ${database}/${branch}: expected ${expectedReplicas}, observed ${body.replica_count}.`,
    );
  }
  if (typeof body.region?.slug === "string" && body.region.slug !== expectedRegion) {
    errors.push(
      `Live PlanetScale region drift on ${database}/${branch}: expected ${JSON.stringify(expectedRegion)}, observed ${JSON.stringify(body.region.slug)}.`,
    );
  }

  return {
    ok: errors.length === 0,
    observedClusterName: clusterName || undefined,
    errors,
  };
}

export interface EffectYieldable<Y, A> {
  readonly [Symbol.iterator]: () => Iterator<Y, A, unknown>;
}

export type LiveSkuCheckResult = ValidationResult & {
  readonly observedClusterName?: string | undefined;
};

export interface RunAlchemistGuardedDeployInput<
  Y1,
  Y2,
  Y3,
  Y4,
  Stack,
  Snapshot extends { readonly native: unknown },
> {
  readonly fromPromise: (
    thunk: () => Promise<LiveSkuCheckResult>,
  ) => EffectYieldable<Y1, LiveSkuCheckResult>;
  readonly mode: RelayDeployMode;
  readonly stage: PapilotRelayStage;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly allowRaw?: string | undefined;
  readonly relayDir?: string | undefined;
  readonly importStack: () => EffectYieldable<Y2, Stack>;
  readonly plan: (
    stack: Stack,
    options: { readonly stage: PapilotRelayStage; readonly updateStateStore: boolean },
  ) => EffectYieldable<Y3, Snapshot>;
  readonly apply: (snapshot: Snapshot) => EffectYieldable<Y4, unknown>;
  readonly verifyLiveSku?: (
    env: Readonly<Record<string, string | undefined>>,
  ) => Promise<LiveSkuCheckResult>;
  readonly log?: (line: string) => void;
  readonly logError?: (line: string) => void;
}

export interface GuardedRelayRunResult {
  readonly ok: boolean;
  readonly applied: boolean;
  readonly appliedOutput?: Record<string, unknown> | undefined;
  readonly guard?: StructuredPlanGuardResult | undefined;
  readonly errors: ReadonlyArray<string>;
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

/**
 * Production guarded plan/deploy flow run inside `Effect.gen`: enforces CI-only deploys, validates
 * the exact effective env (refusing `infra/relay/.env` in CI), checks the live PlanetScale branch
 * SKU, computes ONE plan snapshot, guards `snapshot.native`, and applies that identical snapshot.
 */
export function* runAlchemistGuardedDeploy<
  Y1,
  Y2,
  Y3,
  Y4,
  Stack,
  Snapshot extends { readonly native: unknown },
>(
  input: RunAlchemistGuardedDeployInput<Y1, Y2, Y3, Y4, Stack, Snapshot>,
): Generator<Y1 | Y2 | Y3 | Y4, GuardedRelayRunResult, unknown> {
  const log = input.log ?? console.log;
  const logError = input.logError ?? console.error;
  const relayDir = input.relayDir ?? RELAY_DIR;
  const isCi = (input.env.GITHUB_ACTIONS ?? "").trim() === "true";

  if (input.mode === "deploy") {
    const ciCheck = assertCiDeployEnvironment(input.stage, input.env);
    if (!ciCheck.ok) {
      for (const error of ciCheck.errors) logError(`::error::${error}`);
      return { ok: false, applied: false, errors: ciCheck.errors };
    }
  }

  const effective = resolveEffectiveRelayEnv({
    relayDir,
    processEnv: input.env,
    isCi,
  });
  if (!effective.ok) {
    for (const error of effective.errors) logError(`::error::${error}`);
    return { ok: false, applied: false, errors: effective.errors };
  }

  const configCheck = validateRelayDeployConfig(input.stage, effective.env);
  if (!configCheck.ok) {
    for (const error of configCheck.errors) logError(`::error::${error}`);
    return { ok: false, applied: false, errors: configCheck.errors };
  }
  log(`Papilot relay deploy config validated for stage "${input.stage}".`);

  const parsedAllow = parsePlanAllowlist(input.allowRaw);
  if (!parsedAllow.ok) {
    for (const error of parsedAllow.errors) logError(`::error::${error}`);
    return { ok: false, applied: false, errors: parsedAllow.errors };
  }

  const verifySku = input.verifyLiveSku ?? ((env) => verifyLivePlanetscaleBranchSku({ env }));
  const skuCheck = yield* input.fromPromise(() => verifySku(effective.env));
  if (!skuCheck.ok) {
    for (const error of skuCheck.errors) logError(`::error::${error}`);
    return { ok: false, applied: false, errors: skuCheck.errors };
  }
  if (skuCheck.observedClusterName) {
    log(`Verified live PlanetScale branch SKU: ${skuCheck.observedClusterName}.`);
  }

  const stack = yield* input.importStack();
  const snapshot = yield* input.plan(stack, {
    stage: input.stage,
    updateStateStore: input.mode === "deploy",
  });

  let nativePlan: StructuredPlanLike;
  try {
    nativePlan = assertValidNativePlanShape(snapshot.native);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logError(`::error::${message}`);
    return { ok: false, applied: false, errors: [message] };
  }

  log(`Planned ${input.stage} changes (single-snapshot guarded ${input.mode}):`);
  for (const line of formatStructuredPlan(nativePlan)) {
    log(`  ${line}`);
  }

  const guard = checkStructuredAlchemyPlan(nativePlan, {
    allowlist: parsedAllow.allowlist,
  });
  for (const exception of guard.consumedExceptions) {
    log(`Consumed per-run plan exception: ${exception}`);
  }

  if (!guard.ok) {
    for (const violation of guard.violations) logError(`::error::${violation}`);
    return { ok: false, applied: false, guard, errors: guard.violations };
  }

  log(
    `Structured plan guard passed (${guard.evaluatedCount} resource nodes evaluated, ${guard.consumedExceptions.length} exception(s) consumed).`,
  );

  if (input.mode === "plan") {
    return { ok: true, applied: false, guard, errors: [] };
  }

  const rawOutput = yield* input.apply(snapshot);
  const appliedOutput = sanitizeStackOutput(rawOutput);
  log(`Papilot relay deploy complete for stage "${input.stage}".`);
  return { ok: true, applied: true, appliedOutput, guard, errors: [] };
}

async function runLiveCli(): Promise<void> {
  const parsed = parseRelayDeployArgs(process.argv.slice(2), process.env);
  if (!parsed.ok) {
    console.error(`::error::${parsed.error}`);
    process.exit(2);
  }
  const { mode, stage, allowRaw } = parsed.args;

  // Fail fast before loading Alchemy if CI-only gate, .env presence, config, or allowlist fails.
  const isCi = (process.env.GITHUB_ACTIONS ?? "").trim() === "true";
  if (mode === "deploy") {
    const ciCheck = assertCiDeployEnvironment(stage, process.env);
    if (!ciCheck.ok) {
      for (const error of ciCheck.errors) console.error(`::error::${error}`);
      process.exit(1);
    }
  }
  const preEnv = resolveEffectiveRelayEnv({ relayDir: RELAY_DIR, processEnv: process.env, isCi });
  if (!preEnv.ok) {
    for (const error of preEnv.errors) console.error(`::error::${error}`);
    process.exit(1);
  }
  const preConfig = validateRelayDeployConfig(stage, preEnv.env);
  if (!preConfig.ok) {
    for (const error of preConfig.errors) console.error(`::error::${error}`);
    process.exit(1);
  }
  const preAllow = parsePlanAllowlist(allowRaw);
  if (!preAllow.ok) {
    for (const error of preAllow.errors) console.error(`::error::${error}`);
    process.exit(1);
  }

  process.env.ALCHEMY_TELEMETRY_DISABLED ??= "1";
  process.chdir(RELAY_DIR);

  const requireFromRelay = NodeModule.createRequire(NodePath.join(RELAY_DIR, "package.json"));
  const alchemistEntry = requireFromRelay.resolve("alchemy/Alchemist");
  const alchemyPkgDir = NodePath.resolve(NodePath.dirname(alchemistEntry), "../..");

  await import(NodeURL.pathToFileURL(NodePath.join(alchemyPkgDir, "bin", "register-oxc.js")).href);

  type EffectLike<A = unknown> = EffectYieldable<unknown, A> & {
    readonly pipe: (...fns: ReadonlyArray<unknown>) => EffectLike<unknown>;
  };

  const Alchemist = (await import(NodeURL.pathToFileURL(alchemistEntry).href)) as {
    readonly importStack: (main: string) => EffectLike<unknown>;
    readonly plan: (options: {
      readonly stack: unknown;
      readonly stage: string;
      readonly operation: "deploy";
      readonly updateStateStore?: boolean;
    }) => EffectLike<{ readonly native: unknown }>;
    readonly apply: (snapshot: unknown) => EffectLike<unknown>;
    readonly layer: () => unknown;
  };
  const Effect = (await import(
    NodeURL.pathToFileURL(requireFromRelay.resolve("effect/Effect")).href
  )) as {
    readonly gen: <A>(fn: () => Generator<unknown, A, unknown>) => EffectLike<A>;
    readonly promise: <A>(fn: () => Promise<A>) => EffectLike<A>;
    readonly provide: (layer: unknown) => unknown;
    readonly scoped: unknown;
    readonly runPromise: <A>(effect: EffectLike<A>) => Promise<A>;
  };

  const program = Effect.gen(function* () {
    return yield* runAlchemistGuardedDeploy({
      fromPromise: Effect.promise,
      mode,
      stage,
      env: process.env,
      allowRaw,
      relayDir: RELAY_DIR,
      importStack: () => Alchemist.importStack(NodePath.join(RELAY_DIR, "alchemy.run.ts")),
      plan: (stack, opts) =>
        Alchemist.plan({
          stack,
          stage: opts.stage,
          operation: "deploy",
          updateStateStore: opts.updateStateStore,
        }),
      apply: (snapshot) => Alchemist.apply(snapshot),
    });
  }).pipe(Effect.provide(Alchemist.layer()), Effect.scoped);

  const result = (await Effect.runPromise(program)) as GuardedRelayRunResult;

  if (!result.ok) {
    process.exit(1);
  }
  if (result.appliedOutput) {
    console.log("Stack outputs (secrets redacted):", JSON.stringify(result.appliedOutput, null, 2));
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
