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
  }

  if (trimmed(env, "APNS_ENABLED") !== "false") {
    for (const key of REQUIRED_APNS_ENV) {
      if (trimmed(env, key).length === 0) {
        errors.push(`Missing required APNs env var (APNS_ENABLED is not "false"): ${key}`);
      }
    }
  }

  return { ok: errors.length === 0, errors };
}

export interface ParsedPlanEntry {
  readonly resourceId: string;
  readonly action: string;
}

const PLAN_LINE_PATTERN = /INFO:\s+\[([^\]]+)\]\s+([a-zA-Z0-9_-]+)/;
const PLAN_SUMMARY_PATTERN = /INFO:\s+Plan(?:\s+ready|:)/;

const BILLED_PLANETSCALE_RESOURCE_PATTERN = /^(?:Relay)?Postgres(?:Database|Branch)$/i;
const AXIOM_DATASET_RESOURCE_PATTERN =
  /^(?:RelayTracesDataset|MobileLogsDataset|MobileMetricsDataset)$|Dataset$/i;
const PROTECTED_MUTATION_ACTIONS = new Set(["create", "update", "replace"]);

export interface PlanGuardResult {
  readonly ok: boolean;
  readonly entries: ReadonlyArray<ParsedPlanEntry>;
  readonly violations: ReadonlyArray<string>;
}

export function checkRelayAlchemyPlan(
  planOutput: string,
  options: { readonly allowlist?: ReadonlySet<string> } = {},
): PlanGuardResult {
  const allowlist = options.allowlist ?? new Set<string>();
  const entries: Array<ParsedPlanEntry> = [];
  const violations: Array<string> = [];

  if (!PLAN_SUMMARY_PATTERN.test(planOutput)) {
    return {
      ok: false,
      entries: [],
      violations: [
        "Alchemy plan output did not include a recognized 'Plan ready' / 'Plan:' summary line; refusing to deploy.",
      ],
    };
  }

  for (const line of planOutput.split(/\r?\n/u)) {
    const match = PLAN_LINE_PATTERN.exec(line);
    if (!match) continue;
    const resourceId = match[1]!;
    const action = match[2]!.toLowerCase();
    entries.push({ resourceId, action });

    const isBilledPlanetscale = BILLED_PLANETSCALE_RESOURCE_PATTERN.test(resourceId);
    const isAxiomDataset = AXIOM_DATASET_RESOURCE_PATTERN.test(resourceId);
    if (!isBilledPlanetscale && !isAxiomDataset) continue;

    if (PROTECTED_MUTATION_ACTIONS.has(action) || (isBilledPlanetscale && action === "delete")) {
      const key = `${resourceId}:${action}`;
      if (!allowlist.has(resourceId) && !allowlist.has(key)) {
        violations.push(
          `Disallowed ${action} on protected resource [${resourceId}] (add ${JSON.stringify(key)} to the explicit allowlist only after maintainer cost approval).`,
        );
      }
    }
  }

  return { ok: violations.length === 0, entries, violations };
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
      `Alchemy plan guard passed (${result.entries.length} planned entries, 0 disallowed billed PlanetScale or Axiom dataset mutations).`,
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
