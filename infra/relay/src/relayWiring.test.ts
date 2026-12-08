// @effect-diagnostics unsafeEffectTypeAssertion:off - resource declaration tests evaluate Stack registration without live cloud providers.
import * as Alchemy from "alchemy";
import * as Output from "alchemy/Output";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import { describe, expect, it } from "vite-plus/test";

import {
  checkRelayAlchemyPlan,
  validateRelayDeployConfig,
} from "../../../papilot/scripts/relay-deploy-guards.ts";
import * as RelayDb from "./db.ts";
import {
  buildConnectGrantStatements,
  extractPostgresRoleName,
  reconcileLogicalDatabase,
  type SqlQueryExecutor,
} from "./logicalDatabase.ts";
import { RelayObservability } from "./observability.ts";

interface RecordedResource {
  readonly Type: string;
  readonly LogicalId: string;
  readonly Props: Record<string, unknown>;
}

const evaluateStackResources = async <A, E, R>(
  stage: string,
  env: Record<string, string>,
  effect: Effect.Effect<A, E, R>,
) => {
  const stack = {
    name: "T3CodeRelay",
    stage,
    resources: {} as Record<string, RecordedResource>,
    bindings: {},
    actions: {},
  };
  return await Effect.runPromise(
    (effect as Effect.Effect<A, E, Alchemy.Stack>).pipe(
      Effect.map((value) => ({ value, resources: stack.resources })),
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(Alchemy.Stack, stack as unknown as Alchemy.Stack["Service"]),
          ConfigProvider.layer(ConfigProvider.fromEnv({ env })),
        ),
      ),
    ),
  );
};

const resolveExpr = <A>(input: unknown, bindings: Record<string, unknown>): A => {
  if (!Output.isExpr(input)) return input as A;
  if (Output.isLiteralExpr(input)) return input.value as A;
  if (Output.isNamedExpr(input)) return resolveExpr<A>(input.expr, bindings);
  if (Output.isPropExpr(input)) {
    const parent = resolveExpr<Record<string, unknown>>(input.expr, bindings);
    return parent[input.identifier as string] as A;
  }
  if (Output.isApplyExpr(input)) {
    return input.f(resolveExpr(input.expr, bindings)) as A;
  }
  if (Output.isAllExpr(input)) {
    return input.outs.map((child) => resolveExpr(child, bindings)) as A;
  }
  if (Output.isResourceExpr(input)) {
    return bindings[input.src.LogicalId] as A;
  }
  if (Output.isRefExpr(input)) {
    return bindings[input.resourceId] as A;
  }
  return input as A;
};

describe("db.ts resource wiring", () => {
  it("preserves merge-base upstream PlanetScale and Hyperdrive properties when env is empty", async () => {
    const prod = await evaluateStackResources("prod", {}, RelayDb.RelayHyperdrive);
    expect(prod.resources.RelayPostgresDatabase?.Props).toMatchObject({
      name: "t3coderelay",
      region: { slug: "us-west" },
      clusterSize: "PS_320",
      replicas: 2,
    });
    expect(prod.resources.RelayPostgresLogicalDatabase).toBeUndefined();
    expect(prod.resources.RelayHyperdrive?.Props.originConnectionLimit).toBe(200);
    const prodOrigin = resolveExpr<{ user: string; database: string }>(
      prod.resources.RelayHyperdrive?.Props.origin,
      {
        RelayPostgresRuntimeRole: {
          pooledOrigin: { user: "pscale_api_prod.branch", database: "postgres", port: 6432 },
        },
      },
    );
    expect(prodOrigin.user).toBe("pscale_api_prod.branch|relay");
    expect(prodOrigin.database).toBe("postgres");

    const staging = await evaluateStackResources("staging", {}, RelayDb.RelayHyperdrive);
    expect(staging.resources.RelayPostgresDatabase).toBeUndefined();
    expect(staging.resources.RelayPostgresBranch).toBeDefined();
    expect(staging.resources.RelayPostgresLogicalDatabase).toBeUndefined();
    expect(staging.resources.RelayHyperdrive?.Props.originConnectionLimit).toBe(200);
  });

  it("wires Papilot branchless staging migration resource, CONNECT isolation, and 5-slot Hyperdrive budget", async () => {
    const staging = await evaluateStackResources(
      "staging",
      {
        RELAY_PLANETSCALE_STAGE_BRANCH: "false",
        RELAY_PLANETSCALE_LOGICAL_DATABASE: "relay_staging",
        RELAY_PLANETSCALE_DEDICATED_PGBOUNCER: "none",
        RELAY_HYPERDRIVE_ORIGIN_CONNECTION_LIMIT: "5",
      },
      RelayDb.RelayHyperdrive,
    );

    expect(staging.resources.RelayPostgresDatabase).toBeUndefined();
    expect(staging.resources.RelayPostgresBranch).toBeUndefined();
    expect(staging.resources.RelayPostgresLogicalDatabase?.Props).toMatchObject({
      stage: "staging",
      branch: "main",
      logicalDatabase: "relay_staging",
      migrationsTable: "relay_migrations",
    });
    expect(staging.resources.RelayPostgresLogicalDatabase?.Props.migrationsDir).toBeDefined();
    expect(staging.resources.RelayHyperdrive?.Props.originConnectionLimit).toBe(5);

    const resolvedOrigin = resolveExpr<{ user: string; database: string }>(
      staging.resources.RelayHyperdrive?.Props.origin,
      {
        RelayPostgresRuntimeRole: {
          pooledOrigin: { user: "pscale_api_stg.branch", database: "postgres", port: 6432 },
        },
        RelayPostgresLogicalDatabase: {
          databaseName: "relay_staging",
        },
      },
    );
    expect(resolvedOrigin.user).toBe("pscale_api_stg.branch");
    expect(resolvedOrigin.database).toBe("relay_staging");
  });

  it("rejects staging targeting prod database name 'postgres' in db.ts wiring", async () => {
    const exit = await Effect.runPromiseExit(
      (RelayDb.PlanetscaleDatabase as Effect.Effect<unknown, never, Alchemy.Stack>).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(Alchemy.Stack, {
              name: "T3CodeRelay",
              stage: "staging",
              resources: {},
              bindings: {},
              actions: {},
            } as unknown as Alchemy.Stack["Service"]),
            ConfigProvider.layer(
              ConfigProvider.fromEnv({
                env: {
                  RELAY_PLANETSCALE_STAGE_BRANCH: "false",
                  RELAY_PLANETSCALE_LOGICAL_DATABASE: "postgres",
                },
              }),
            ),
          ),
        ),
      ),
    );
    expect(Exit.isFailure(exit)).toBe(true);
  });

  it("wires Papilot prod PS_5, default local bouncer, 10-slot Hyperdrive, and CONNECT grant resource", async () => {
    const prod = await evaluateStackResources(
      "prod",
      {
        RELAY_PLANETSCALE_CLUSTER_SIZE: "PS_5",
        RELAY_PLANETSCALE_REPLICAS: "0",
        RELAY_PLANETSCALE_REGION: "ap-northeast",
        RELAY_PLANETSCALE_DEDICATED_PGBOUNCER: "none",
        RELAY_HYPERDRIVE_ORIGIN_CONNECTION_LIMIT: "10",
        RELAY_PLANETSCALE_ISOLATE_LOGICAL_DATABASES: "true",
      },
      RelayDb.RelayHyperdrive,
    );

    expect(prod.resources.RelayPostgresDatabase?.Props).toMatchObject({
      clusterSize: "PS_5",
      replicas: 0,
      region: { slug: "ap-northeast" },
    });
    expect(prod.resources.RelayPostgresLogicalDatabase?.Props).toMatchObject({
      stage: "prod",
      logicalDatabase: "postgres",
    });
    expect(prod.resources.RelayPostgresLogicalDatabase?.Props.migrationsDir).toBeUndefined();
    expect(prod.resources.RelayHyperdrive?.Props.originConnectionLimit).toBe(10);

    const resolvedOrigin = resolveExpr<{ user: string; database: string }>(
      prod.resources.RelayHyperdrive?.Props.origin,
      {
        RelayPostgresRuntimeRole: {
          pooledOrigin: { user: "pscale_api_prod.branch", database: "postgres", port: 6432 },
        },
        RelayPostgresLogicalDatabase: {
          databaseName: "postgres",
        },
      },
    );
    expect(resolvedOrigin.user).toBe("pscale_api_prod.branch");
    expect(resolvedOrigin.database).toBe("postgres");
  });
});

describe("logicalDatabase migration gating and CONNECT isolation", () => {
  it("extracts bare Postgres role name from PlanetScale pooled username", () => {
    expect(extractPostgresRoleName("pscale_api_p2eq7z23l2yl.zn0h44igy2rw")).toBe(
      "pscale_api_p2eq7z23l2yl",
    );
  });

  it("builds idempotent CONNECT grants revoking PUBLIC and isolating cross-stage access", () => {
    const statements = buildConnectGrantStatements({
      targetDatabase: "relay_staging",
      runtimeRoleName: "pscale_api_stg",
      otherDatabases: ["postgres"],
    });
    expect(statements).toEqual([
      `REVOKE CONNECT ON DATABASE "relay_staging" FROM PUBLIC`,
      `GRANT CONNECT ON DATABASE "relay_staging" TO "postgres"`,
      `GRANT CONNECT ON DATABASE "relay_staging" TO "pscale_api_stg"`,
      `REVOKE CONNECT ON DATABASE "postgres" FROM PUBLIC`,
      `GRANT CONNECT ON DATABASE "postgres" TO "postgres"`,
      `REVOKE CONNECT ON DATABASE "postgres" FROM "pscale_api_stg"`,
    ]);
  });

  it("verifies target current_database(), gates migrations on schema version, and applies CONNECT grants", async () => {
    const adminQueries: Array<string> = [];
    const appliedTargets: Array<string> = [];

    const makeAdmin = (): SqlQueryExecutor => ({
      query: async (sql) => {
        adminQueries.push(sql);
        if (sql.includes("FROM pg_database")) {
          return { rows: [{ datname: "postgres" }, { datname: "relay_staging" }] as never };
        }
        return { rows: [] };
      },
    });

    // 1. Up-to-date schema -> skips applyMigrations, still re-asserts CONNECT grants.
    const skipped = await reconcileLogicalDatabase({
      stage: "staging",
      targetDatabase: "relay_staging",
      runtimeRoleUsername: "pscale_api_stg.branch",
      migrationsDir: "./migrations/postgres",
      adminClient: makeAdmin(),
      withTargetClient: async (_db, use) =>
        use({
          query: async (sql) => {
            if (sql.includes("current_database()")) {
              return { rows: [{ current_database: "relay_staging" }] as never };
            }
            if (sql.includes("to_regclass")) {
              return { rows: [{ rel: "relay_migrations" }] as never };
            }
            return { rows: [{ id: "001_init", hash: "abc" }] as never };
          },
        }),
      readLocalMigrationHashes: async () => ({ "001_init": "abc" }),
      applyMigrations: async (db) => {
        appliedTargets.push(db);
      },
    });
    expect(skipped.migrationsApplied).toBe(false);
    expect(appliedTargets).toEqual([]);
    expect(adminQueries).toContain(`REVOKE CONNECT ON DATABASE "postgres" FROM PUBLIC`);
    expect(adminQueries).toContain(`REVOKE CONNECT ON DATABASE "postgres" FROM "pscale_api_stg"`);
    expect(adminQueries).toContain(`GRANT CONNECT ON DATABASE "relay_staging" TO "pscale_api_stg"`);

    // 2. Pending migration -> runs applyMigrations against relay_staging.
    const ran = await reconcileLogicalDatabase({
      stage: "staging",
      targetDatabase: "relay_staging",
      runtimeRoleUsername: "pscale_api_stg.branch",
      migrationsDir: "./migrations/postgres",
      adminClient: makeAdmin(),
      withTargetClient: async (_db, use) =>
        use({
          query: async (sql) => {
            if (sql.includes("current_database()")) {
              return { rows: [{ current_database: "relay_staging" }] as never };
            }
            if (sql.includes("to_regclass")) {
              return { rows: [{ rel: "relay_migrations" }] as never };
            }
            return { rows: [{ id: "001_init", hash: "abc" }] as never };
          },
        }),
      readLocalMigrationHashes: async () => ({ "001_init": "abc", "002_next": "def" }),
      applyMigrations: async (db) => {
        appliedTargets.push(db);
      },
    });
    expect(ran.migrationsApplied).toBe(true);
    expect(appliedTargets).toEqual(["relay_staging"]);

    // 3. Wrong current_database() -> aborts before running migrations.
    await expect(
      reconcileLogicalDatabase({
        stage: "staging",
        targetDatabase: "relay_staging",
        runtimeRoleUsername: "pscale_api_stg.branch",
        migrationsDir: "./migrations/postgres",
        adminClient: makeAdmin(),
        withTargetClient: async (_db, use) =>
          use({
            query: async () => ({ rows: [{ current_database: "postgres" }] as never }),
          }),
        readLocalMigrationHashes: async () => ({ "001_init": "abc" }),
        applyMigrations: async () => {},
      }),
    ).rejects.toThrow(/Migration target mismatch/);
  });
});

describe("observability.ts, monitoring.ts, and mobileTelemetry/monitoring.ts wiring", () => {
  const datasetBindings = {
    RelayTracesDataset: { name: "t3-code-relay-traces-prod" },
    MobileLogsDataset: { name: "t3-code-mobile-logs-prod" },
    MobileMetricsDataset: { name: "t3-code-mobile-metrics-prod" },
  };

  it("keeps exact merge-base Axiom view and monitor queries when RELAY_AXIOM_SHARE_PROD_DATASETS is unset", async () => {
    const prod = await evaluateStackResources(
      "prod",
      { RELAY_ALERT_NOTIFIER_ID: "notifier-page" },
      RelayObservability,
    );
    expect(prod.value.sharedDatasetStage).toBeUndefined();
    expect(prod.resources.RelayTracesDataset).toBeDefined();
    const viewApl = resolveExpr<string>(
      prod.resources.RelayRecentSpansView?.Props.aplQuery,
      datasetBindings,
    );
    expect(viewApl).not.toContain("deploymentEnvironment");

    const monitorApl = resolveExpr<string>(
      prod.resources.RelayLinkFailureRateMonitor?.Props.aplQuery,
      datasetBindings,
    );
    expect(monitorApl).not.toContain("deploymentEnvironment");
  });

  it("filters prod view, relay monitors, and mobile monitors to exclude staging when sharing prod datasets", async () => {
    const prod = await evaluateStackResources(
      "prod",
      {
        RELAY_AXIOM_SHARE_PROD_DATASETS: "true",
        RELAY_ALERT_NOTIFIER_ID: "notifier-page",
      },
      RelayObservability,
    );
    expect(prod.value.sharedDatasetStage).toBe("prod");
    expect(prod.resources.RelayTracesDataset).toBeDefined();
    expect(prod.resources.MobileLogsDataset).toBeDefined();
    expect(prod.resources.MobileMetricsDataset).toBeDefined();

    const viewApl = resolveExpr<string>(
      prod.resources.RelayRecentSpansView?.Props.aplQuery,
      datasetBindings,
    );
    expect(viewApl).toContain(
      "| where deploymentEnvironment == 'prod' or isempty(deploymentEnvironment)",
    );

    const relayMonitorApl = resolveExpr<string>(
      prod.resources.RelayTrafficDroppedMonitor?.Props.aplQuery,
      datasetBindings,
    );
    expect(relayMonitorApl).toContain(
      "| where deploymentEnvironment == 'prod' or isempty(deploymentEnvironment)",
    );

    const mobileStoppedApl = resolveExpr<string>(
      prod.resources.MobileTelemetryStoppedMonitor?.Props.aplQuery,
      datasetBindings,
    );
    expect(mobileStoppedApl).toContain(
      "| where deploymentEnvironment == 'prod' or isempty(deploymentEnvironment)",
    );

    const mobileCrashApl = resolveExpr<string>(
      prod.resources.MobileCrashSpikeMonitor?.Props.aplQuery,
      datasetBindings,
    );
    expect(mobileCrashApl).toContain(
      "| where deploymentEnvironment == 'prod' or isempty(deploymentEnvironment)",
    );
  });

  it("uses prod dataset refs (0 dataset resources) and strict staging filters on staging", async () => {
    const staging = await evaluateStackResources(
      "staging",
      {
        RELAY_AXIOM_SHARE_PROD_DATASETS: "true",
        RELAY_ALERT_NOTIFIER_ID: "notifier-page",
      },
      RelayObservability,
    );
    expect(staging.value.sharedDatasetStage).toBe("staging");
    expect(staging.resources.RelayTracesDataset).toBeUndefined();
    expect(staging.resources.MobileLogsDataset).toBeUndefined();
    expect(staging.resources.MobileMetricsDataset).toBeUndefined();
    expect(staging.resources.RelayWorkerAxiomIngestToken).toBeDefined();
    expect(staging.resources.RelayRecentSpansView).toBeDefined();

    const viewApl = resolveExpr<string>(
      staging.resources.RelayRecentSpansView?.Props.aplQuery,
      datasetBindings,
    );
    expect(viewApl).toContain("| where deploymentEnvironment == 'staging'");
    expect(viewApl).not.toContain("isempty(deploymentEnvironment)");
  });
});

describe("Papilot relay workflow deploy guards", () => {
  const baseSecrets = {
    CLOUDFLARE_ACCOUNT_ID: "acct",
    CLOUDFLARE_API_TOKEN: "tok",
    PLANETSCALE_ORGANIZATION: "papilot",
    PLANETSCALE_API_TOKEN_ID: "tid",
    PLANETSCALE_API_TOKEN: "ptok",
    AXIOM_ORG_ID: "papilot-zskz",
    AXIOM_TOKEN: "atok",
    CLERK_PUBLISHABLE_KEY: "clerk-publishable-fixture",
    CLERK_SECRET_KEY: "clerk-secret-fixture",
    RELAY_API_ZONE_NAME: "papilot.ai",
    RELAY_TUNNEL_ZONE_NAME: "papilot.app",
    CLERK_JWT_AUDIENCE: "papilot-relay",
    APNS_ENABLED: "false",
  };

  const validProdEnv = {
    ...baseSecrets,
    RELAY_PLANETSCALE_CLUSTER_SIZE: "PS_5",
    RELAY_PLANETSCALE_REPLICAS: "0",
    RELAY_PLANETSCALE_REGION: "ap-northeast",
    RELAY_PLANETSCALE_DEDICATED_PGBOUNCER: "none",
    RELAY_WORKER_PLACEMENT_REGION: "aws:ap-northeast-1",
    RELAY_TUNNEL_CLEANUP_CONCURRENCY: "2",
    RELAY_HYPERDRIVE_ORIGIN_CONNECTION_LIMIT: "10",
    RELAY_PLANETSCALE_ISOLATE_LOGICAL_DATABASES: "true",
    RELAY_AXIOM_SHARE_PROD_DATASETS: "true",
  };

  const validStagingEnv = {
    ...baseSecrets,
    RELAY_PLANETSCALE_CLUSTER_SIZE: "PS_5",
    RELAY_PLANETSCALE_REPLICAS: "0",
    RELAY_PLANETSCALE_REGION: "ap-northeast",
    RELAY_PLANETSCALE_DEDICATED_PGBOUNCER: "none",
    RELAY_WORKER_PLACEMENT_REGION: "aws:ap-northeast-1",
    RELAY_TUNNEL_CLEANUP_CONCURRENCY: "2",
    RELAY_PLANETSCALE_STAGE_BRANCH: "false",
    RELAY_PLANETSCALE_LOGICAL_DATABASE: "relay_staging",
    RELAY_HYPERDRIVE_ORIGIN_CONNECTION_LIMIT: "5",
    RELAY_AXIOM_SHARE_PROD_DATASETS: "true",
  };

  it("accepts valid Papilot prod and staging deploy configs", () => {
    expect(validateRelayDeployConfig("prod", validProdEnv)).toEqual({ ok: true, errors: [] });
    expect(validateRelayDeployConfig("staging", validStagingEnv)).toEqual({ ok: true, errors: [] });
  });

  it("rejects missing or drifted cost/isolation/sharing controls", () => {
    expect(validateRelayDeployConfig("prod", baseSecrets).ok).toBe(false);
    expect(validateRelayDeployConfig("staging", baseSecrets).ok).toBe(false);

    expect(
      validateRelayDeployConfig("prod", {
        ...validProdEnv,
        RELAY_PLANETSCALE_CLUSTER_SIZE: "PS_320",
      }).ok,
    ).toBe(false);
    expect(
      validateRelayDeployConfig("prod", {
        ...validProdEnv,
        RELAY_PLANETSCALE_DEDICATED_PGBOUNCER: "",
      }).ok,
    ).toBe(false);
    expect(
      validateRelayDeployConfig("staging", {
        ...validStagingEnv,
        RELAY_PLANETSCALE_STAGE_BRANCH: "",
      }).ok,
    ).toBe(false);
    expect(
      validateRelayDeployConfig("staging", {
        ...validStagingEnv,
        RELAY_PLANETSCALE_LOGICAL_DATABASE: "postgres",
      }).ok,
    ).toBe(false);
    expect(
      validateRelayDeployConfig("staging", {
        ...validStagingEnv,
        RELAY_AXIOM_SHARE_PROD_DATASETS: "false",
      }).ok,
    ).toBe(false);
    expect(
      validateRelayDeployConfig("staging", {
        ...validStagingEnv,
        RELAY_HYPERDRIVE_ORIGIN_CONNECTION_LIMIT: "10",
      }).ok,
    ).toBe(false);
  });

  it("blocks disallowed Alchemy plan mutations on billed PlanetScale and Axiom dataset resources", () => {
    const safePlan = [
      "[00:00:01] INFO: Plan ready (10s)",
      "[00:00:01] INFO: Plan: 0 to create, 2 to update",
      "[00:00:01] INFO: [RelayPostgresDatabase] noop",
      "[00:00:01] INFO: [RelayPostgresLogicalDatabase] update",
      "[00:00:01] INFO: [RelayHyperdrive] update",
      "[00:00:01] INFO: [Api] update",
    ].join("\n");
    expect(checkRelayAlchemyPlan(safePlan).ok).toBe(true);

    const billedBranchPlan = [
      "[00:00:01] INFO: Plan ready (10s)",
      "[00:00:01] INFO: [RelayPostgresBranch] create",
    ].join("\n");
    expect(checkRelayAlchemyPlan(billedBranchPlan).ok).toBe(false);

    const resizeDbPlan = [
      "[00:00:01] INFO: Plan ready (10s)",
      "[00:00:01] INFO: [RelayPostgresDatabase] update",
    ].join("\n");
    expect(checkRelayAlchemyPlan(resizeDbPlan).ok).toBe(false);

    const extraDatasetPlan = [
      "[00:00:01] INFO: Plan ready (10s)",
      "[00:00:01] INFO: [RelayTracesDataset] create",
    ].join("\n");
    expect(checkRelayAlchemyPlan(extraDatasetPlan).ok).toBe(false);

    expect(checkRelayAlchemyPlan("error: failed before plan").ok).toBe(false);
    expect(
      checkRelayAlchemyPlan(resizeDbPlan, {
        allowlist: new Set(["RelayPostgresDatabase:update"]),
      }).ok,
    ).toBe(true);
  });
});
