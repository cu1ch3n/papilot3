// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - standalone Node CLI executed directly in GitHub Actions.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export type PapilotRelayStage = "prod" | "staging";

export const EXPECTED_COMMON_VARS: Readonly<Record<string, string>> = {
  RELAY_API_ZONE_NAME: "papilot.ai",
  RELAY_TUNNEL_ZONE_NAME: "papilot.app",
  CLERK_JWT_AUDIENCE: "papilot-relay",
  RELAY_PLANETSCALE_CLUSTER_SIZE: "PS_5",
  RELAY_PLANETSCALE_REPLICAS: "0",
  RELAY_PLANETSCALE_REGION: "ap-northeast",
  RELAY_PLANETSCALE_DEDICATED_PGBOUNCER: "none",
  RELAY_WORKER_PLACEMENT_REGION: "aws:ap-northeast-1",
  RELAY_TUNNEL_CLEANUP_CONCURRENCY: "2",
  RELAY_AXIOM_SHARE_PROD_DATASETS: "true",
};

export const EXPECTED_STAGE_VARS: Readonly<
  Record<PapilotRelayStage, Readonly<Record<string, string>>>
> = {
  prod: {
    RELAY_HYPERDRIVE_ORIGIN_CONNECTION_LIMIT: "10",
    RELAY_PLANETSCALE_ISOLATE_LOGICAL_DATABASES: "true",
  },
  staging: {
    RELAY_PLANETSCALE_STAGE_BRANCH: "false",
    RELAY_PLANETSCALE_LOGICAL_DATABASE: "relay_staging",
    RELAY_HYPERDRIVE_ORIGIN_CONNECTION_LIMIT: "5",
  },
};

export const EXPECTED_STAGE_DOMAIN: Readonly<Record<PapilotRelayStage, string>> = {
  prod: "relay.papilot.ai",
  staging: "relay-staging.papilot.ai",
};

const VALID_CLEANUP_MODES = new Set(["off", "dry-run", "enabled"]);
const VALID_APNS_ENVIRONMENTS = new Set(["sandbox", "production"]);
const VALID_BOOLEAN_LITERALS = new Set(["true", "false"]);
const POSITIVE_INT_PATTERN = /^[1-9]\d*$/;

const REQUIRED_NON_EMPTY_ENV = [
  "CLOUDFLARE_ACCOUNT_ID",
  "CLOUDFLARE_API_TOKEN",
  "PLANETSCALE_ORGANIZATION",
  "PLANETSCALE_API_TOKEN_ID",
  "PLANETSCALE_API_TOKEN",
  "AXIOM_ORG_ID",
  "AXIOM_TOKEN",
  "CLERK_PUBLISHABLE_KEY",
  "CLERK_SECRET_KEY",
] as const;

const REQUIRED_APNS_ENV = [
  "APNS_ENVIRONMENT",
  "APNS_TEAM_ID",
  "APNS_KEY_ID",
  "APNS_BUNDLE_ID",
  "APNS_PRIVATE_KEY",
] as const;

export interface ValidationResult {
  readonly ok: boolean;
  readonly errors: ReadonlyArray<string>;
}

const trimmed = (env: Readonly<Record<string, string | undefined>>, key: string): string =>
  (env[key] ?? "").trim();

export function validateRelayDeployConfig(
  stage: string,
  env: Readonly<Record<string, string | undefined>>,
): ValidationResult {
  const errors: Array<string> = [];
  if (stage !== "prod" && stage !== "staging") {
    return {
      ok: false,
      errors: [
        `Unsupported Papilot relay stage ${JSON.stringify(stage)}; expected "prod" or "staging".`,
      ],
    };
  }

  for (const key of REQUIRED_NON_EMPTY_ENV) {
    if (trimmed(env, key).length === 0) {
      errors.push(`Missing required env var: ${key}`);
    }
  }

  for (const [key, expected] of Object.entries(EXPECTED_COMMON_VARS)) {
    const actual = trimmed(env, key);
    if (actual !== expected) {
      errors.push(
        `Invalid ${key} for ${stage}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
      );
    }
  }

  for (const [key, expected] of Object.entries(EXPECTED_STAGE_VARS[stage])) {
    const actual = trimmed(env, key);
    if (actual !== expected) {
      errors.push(
        `Invalid ${key} for ${stage}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
      );
    }
  }

  const relayDomain = trimmed(env, "RELAY_DOMAIN");
  if (relayDomain.length > 0 && relayDomain !== EXPECTED_STAGE_DOMAIN[stage]) {
    errors.push(
      `Invalid RELAY_DOMAIN for ${stage}: expected ${JSON.stringify(EXPECTED_STAGE_DOMAIN[stage])} (or unset), got ${JSON.stringify(relayDomain)}`,
    );
  }

  if (stage === "prod") {
    const logicalDb = trimmed(env, "RELAY_PLANETSCALE_LOGICAL_DATABASE");
    if (logicalDb.length > 0 && logicalDb !== "postgres") {
      errors.push(
        `Unexpected RELAY_PLANETSCALE_LOGICAL_DATABASE on prod: ${JSON.stringify(logicalDb)}`,
      );
    }
    const stageBranch = trimmed(env, "RELAY_PLANETSCALE_STAGE_BRANCH");
    if (stageBranch.length > 0 && stageBranch.toLowerCase() !== "true") {
      errors.push(
        `Unexpected RELAY_PLANETSCALE_STAGE_BRANCH on prod: ${JSON.stringify(stageBranch)}`,
      );
    }
  } else {
    const isolateFlag = trimmed(env, "RELAY_PLANETSCALE_ISOLATE_LOGICAL_DATABASES");
    if (isolateFlag.length > 0) {
      const normalized = isolateFlag.toLowerCase();
      if (!VALID_BOOLEAN_LITERALS.has(normalized) || normalized !== "true") {
        errors.push(
          `Invalid RELAY_PLANETSCALE_ISOLATE_LOGICAL_DATABASES on staging: expected "true" (or unset), got ${JSON.stringify(isolateFlag)}`,
        );
      }
    }
  }

  for (const modeKey of [
    "RELAY_TUNNEL_CLEANUP_MODE",
    "RELAY_LEGACY_TUNNEL_CLEANUP_MODE",
  ] as const) {
    const mode = trimmed(env, modeKey);
    if (mode.length > 0 && !VALID_CLEANUP_MODES.has(mode)) {
      errors.push(
        `Invalid ${modeKey} for ${stage}: expected one of off|dry-run|enabled, got ${JSON.stringify(mode)}`,
      );
    }
  }

  const legacyGrace = trimmed(env, "RELAY_LEGACY_TUNNEL_GRACE_MINUTES");
  if (legacyGrace.length > 0 && !POSITIVE_INT_PATTERN.test(legacyGrace)) {
    errors.push(
      `Invalid RELAY_LEGACY_TUNNEL_GRACE_MINUTES for ${stage}: expected a positive integer, got ${JSON.stringify(legacyGrace)}`,
    );
  }

  const apnsEnabled = trimmed(env, "APNS_ENABLED");
  if (!VALID_BOOLEAN_LITERALS.has(apnsEnabled)) {
    errors.push(
      `Invalid APNS_ENABLED for ${stage}: expected "true" or "false", got ${JSON.stringify(apnsEnabled)}`,
    );
  } else if (apnsEnabled === "true") {
    for (const key of REQUIRED_APNS_ENV) {
      if (trimmed(env, key).length === 0) {
        errors.push(`Missing required APNs env var (APNS_ENABLED is "true"): ${key}`);
      }
    }
  }
  const apnsEnv = trimmed(env, "APNS_ENVIRONMENT");
  if (apnsEnv.length > 0 && !VALID_APNS_ENVIRONMENTS.has(apnsEnv)) {
    errors.push(
      `Invalid APNS_ENVIRONMENT for ${stage}: expected sandbox|production, got ${JSON.stringify(apnsEnv)}`,
    );
  }

  return { ok: errors.length === 0, errors };
}

export interface ParsedPlanEntry {
  readonly kind: "resource" | "binding" | "task";
  readonly resourceId: string;
  readonly action:
    | "create"
    | "update"
    | "adopted"
    | "replace"
    | "delete"
    | "orphaned"
    | "noop"
    | "unbind"
    | "run"
    | "drop";
}

export interface ParsedPlanSummary {
  readonly create: number;
  readonly update: number;
  readonly adopted: number;
  readonly replace: number;
  readonly delete: number;
  readonly orphaned: number;
  readonly bindingChanges: number;
  readonly tasks: number;
}

const ANSI_ESCAPE_PATTERN = /\u001b\[[0-9;]*m/gu;
const PLAN_SUMMARY_LINE_PATTERN = /INFO:\s+Plan:\s+(.+)$/;
const PLAN_TASK_LINE_PATTERN = /INFO:\s+\[([^\]]+)\]\s+(run|drop)\s+\[action\]\s*$/i;
const PLAN_RESOURCE_OR_BINDING_LINE_PATTERN =
  /INFO:\s+\[([^\]]+)\]\s+(create|update|adopted|replace|delete|orphaned|noop|unbind)(?:\s+\([^)]+\))*\s*$/i;
const INFO_LINE_PATTERN = /INFO:\s*(.*)$/;

const BILLED_PLANETSCALE_RESOURCE_PATTERN = /(?:^|\/)(?:Relay)?Postgres(?:Database|Branch)$/i;
const AXIOM_DATASET_RESOURCE_PATTERN =
  /(?:^|\/)(?:RelayTracesDataset|MobileLogsDataset|MobileMetricsDataset)$|Dataset$/i;
const DESTRUCTIVE_GUARDED_RESOURCE_PATTERN = /(?:Hyperdrive|LogicalDatabase)$/i;

const ALL_MUTATION_ACTIONS = new Set([
  "create",
  "update",
  "adopted",
  "replace",
  "delete",
  "orphaned",
]);
const DESTRUCTIVE_ACTIONS = new Set(["delete", "replace", "orphaned"]);

export interface PlanGuardResult {
  readonly ok: boolean;
  readonly summary?: ParsedPlanSummary | undefined;
  readonly entries: ReadonlyArray<ParsedPlanEntry>;
  readonly violations: ReadonlyArray<string>;
}

function parseSummaryClauses(
  summaryText: string,
):
  | { readonly ok: true; readonly summary: ParsedPlanSummary }
  | { readonly ok: false; readonly error: string } {
  const counts = {
    create: 0,
    update: 0,
    adopted: 0,
    replace: 0,
    delete: 0,
    orphaned: 0,
    bindingChanges: 0,
    tasks: 0,
  };
  const trimmedSummary = summaryText.trim();
  if (/^no changes\.?$/i.test(trimmedSummary)) {
    return { ok: true, summary: counts };
  }
  const clauses = trimmedSummary
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (clauses.length === 0) {
    return { ok: false, error: `Empty Alchemy plan summary: ${JSON.stringify(summaryText)}` };
  }
  for (const clause of clauses) {
    let match: RegExpExecArray | null;
    if ((match = /^(\d+)\s+to\s+create$/i.exec(clause))) {
      counts.create += Number(match[1]);
    } else if ((match = /^(\d+)\s+to\s+update$/i.exec(clause))) {
      counts.update += Number(match[1]);
    } else if ((match = /^(\d+)\s+to\s+adopted$/i.exec(clause))) {
      counts.adopted += Number(match[1]);
    } else if ((match = /^(\d+)\s+to\s+replace$/i.exec(clause))) {
      counts.replace += Number(match[1]);
    } else if ((match = /^(\d+)\s+to\s+delete$/i.exec(clause))) {
      counts.delete += Number(match[1]);
    } else if ((match = /^(\d+)\s+to\s+orphaned$/i.exec(clause))) {
      counts.orphaned += Number(match[1]);
    } else if ((match = /^(\d+)\s+binding\s+changes?$/i.exec(clause))) {
      counts.bindingChanges += Number(match[1]);
    } else if ((match = /^(\d+)\s+tasks?$/i.exec(clause))) {
      counts.tasks += Number(match[1]);
    } else {
      return {
        ok: false,
        error: `Unrecognized Alchemy plan summary clause: ${JSON.stringify(clause)}`,
      };
    }
  }
  return { ok: true, summary: counts };
}

export function checkRelayAlchemyPlan(
  planOutput: string,
  options: { readonly allowlist?: ReadonlySet<string> } = {},
): PlanGuardResult {
  const allowlist = options.allowlist ?? new Set<string>();
  const lines = planOutput.replace(ANSI_ESCAPE_PATTERN, "").split(/\r?\n/u);
  const summaryIndex = lines.findIndex((line) => PLAN_SUMMARY_LINE_PATTERN.test(line));
  if (summaryIndex === -1) {
    return {
      ok: false,
      entries: [],
      violations: [
        "Alchemy plan output did not include a recognized 'INFO: Plan: ...' summary line; refusing to deploy.",
      ],
    };
  }

  const summaryMatch = PLAN_SUMMARY_LINE_PATTERN.exec(lines[summaryIndex]!)!;
  const parsedSummary = parseSummaryClauses(summaryMatch[1]!);
  if (!parsedSummary.ok) {
    return { ok: false, entries: [], violations: [parsedSummary.error] };
  }
  const summary = parsedSummary.summary;

  const entries: Array<ParsedPlanEntry> = [];
  const violations: Array<string> = [];
  let currentResourceId: string | undefined;

  for (let i = summaryIndex + 1; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (line.trim().length === 0) break;
    const infoMatch = INFO_LINE_PATTERN.exec(line);
    if (!infoMatch) {
      violations.push(`Unrecognized non-INFO line in Alchemy plan body: ${JSON.stringify(line)}`);
      continue;
    }
    if (infoMatch[1]!.trim().length === 0) break;

    const taskMatch = PLAN_TASK_LINE_PATTERN.exec(line);
    if (taskMatch) {
      entries.push({
        kind: "task",
        resourceId: taskMatch[1]!,
        action: taskMatch[2]!.toLowerCase() as "run" | "drop",
      });
      continue;
    }

    const resourceMatch = PLAN_RESOURCE_OR_BINDING_LINE_PATTERN.exec(line);
    if (!resourceMatch) {
      violations.push(`Unrecognized Alchemy plan entry line: ${JSON.stringify(line)}`);
      continue;
    }
    const resourceId = resourceMatch[1]!;
    const action = resourceMatch[2]!.toLowerCase() as ParsedPlanEntry["action"];
    const isBinding =
      action === "unbind" ||
      (currentResourceId !== undefined && resourceId.startsWith(`${currentResourceId}/`));
    if (isBinding) {
      entries.push({ kind: "binding", resourceId, action });
    } else {
      currentResourceId = resourceId;
      entries.push({ kind: "resource", resourceId, action });
    }
  }

  if (entries.length === 0) {
    violations.push("Alchemy plan contained 0 parsed resource entries; refusing to deploy.");
  }

  const parsedCounts = {
    create: 0,
    update: 0,
    adopted: 0,
    replace: 0,
    delete: 0,
    orphaned: 0,
    bindingChanges: 0,
    tasks: 0,
  };
  for (const entry of entries) {
    if (entry.kind === "task") {
      parsedCounts.tasks += 1;
    } else if (entry.kind === "binding") {
      if (entry.action !== "noop") {
        parsedCounts.bindingChanges += 1;
      }
    } else if (entry.action === "create") {
      parsedCounts.create += 1;
    } else if (entry.action === "update") {
      parsedCounts.update += 1;
    } else if (entry.action === "adopted") {
      parsedCounts.adopted += 1;
    } else if (entry.action === "replace") {
      parsedCounts.replace += 1;
    } else if (entry.action === "delete") {
      parsedCounts.delete += 1;
    } else if (entry.action === "orphaned") {
      parsedCounts.orphaned += 1;
    }
  }

  for (const [label, expected, actual] of [
    ["create", summary.create, parsedCounts.create],
    ["update", summary.update, parsedCounts.update],
    ["adopted", summary.adopted, parsedCounts.adopted],
    ["replace", summary.replace, parsedCounts.replace],
    ["delete", summary.delete, parsedCounts.delete],
    ["orphaned", summary.orphaned, parsedCounts.orphaned],
    ["binding change", summary.bindingChanges, parsedCounts.bindingChanges],
    ["task", summary.tasks, parsedCounts.tasks],
  ] as const) {
    if (expected !== actual) {
      violations.push(
        `Plan summary reported ${expected} ${label}(s) but parsed ${actual} ${label} entry(ies).`,
      );
    }
  }

  for (const { kind, resourceId, action } of entries) {
    if (kind !== "resource") continue;
    const isBilledPlanetscale = BILLED_PLANETSCALE_RESOURCE_PATTERN.test(resourceId);
    const isAxiomDataset = AXIOM_DATASET_RESOURCE_PATTERN.test(resourceId);
    const isDestructiveGuarded = DESTRUCTIVE_GUARDED_RESOURCE_PATTERN.test(resourceId);

    const disallowed =
      ((isBilledPlanetscale || isAxiomDataset) && ALL_MUTATION_ACTIONS.has(action)) ||
      (isDestructiveGuarded && DESTRUCTIVE_ACTIONS.has(action));

    if (disallowed) {
      const key = `${resourceId}:${action}`;
      if (!allowlist.has(resourceId) && !allowlist.has(key)) {
        violations.push(
          `Disallowed ${action} on protected resource [${resourceId}] (add ${JSON.stringify(key)} to the explicit allowlist only after maintainer approval).`,
        );
      }
    }
  }

  return { ok: violations.length === 0, summary, entries, violations };
}

function parseAllowlist(raw: string | undefined): ReadonlySet<string> {
  if (!raw) return new Set();
  return new Set(
    raw
      .split(",")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0),
  );
}

function main(): void {
  const [command, stageOrFile, maybeFile] = process.argv.slice(2);
  if (command === "validate-config") {
    const result = validateRelayDeployConfig(stageOrFile ?? "", process.env);
    if (!result.ok) {
      for (const error of result.errors) {
        console.error(`::error::${error}`);
      }
      process.exit(1);
    }
    console.log(`Papilot relay deploy config validated for stage "${stageOrFile}".`);
    return;
  }

  if (command === "check-plan") {
    const planPath = maybeFile ?? stageOrFile;
    const planText = planPath ? readFileSync(planPath, "utf8") : readFileSync(0, "utf8");
    const allowlist = parseAllowlist(process.env.PAPILOT_RELAY_PLAN_ALLOWLIST);
    const result = checkRelayAlchemyPlan(planText, { allowlist });
    if (!result.ok) {
      for (const violation of result.violations) {
        console.error(`::error::${violation}`);
      }
      process.exit(1);
    }
    console.log(
      `Alchemy plan guard passed (${result.entries.length} planned entries, 0 disallowed billed PlanetScale, Axiom dataset, or destructive DB/Hyperdrive mutations).`,
    );
    return;
  }

  console.error(
    "Usage:\n  node papilot/scripts/relay-deploy-guards.ts validate-config <prod|staging>\n  node papilot/scripts/relay-deploy-guards.ts check-plan <plan-output-file>",
  );
  process.exit(2);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
