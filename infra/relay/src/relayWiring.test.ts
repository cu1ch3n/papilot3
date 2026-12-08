// @effect-diagnostics nodeBuiltinImport:off unsafeEffectTypeAssertion:off anyUnknownInErrorContext:off - test suite checks real workflow/source wiring, Alchemy stack registration, and real migrations directory.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import * as Alchemy from "alchemy";
import * as Output from "alchemy/Output";
import { inMemoryState } from "alchemy/State";
import * as Test from "@alchemy.run/test/Vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { describe, expect, it } from "vite-plus/test";

import {
  checkRelayAlchemyPlan,
  validateRelayDeployConfig,
} from "../../../papilot/scripts/relay-deploy-guards.ts";
import { PublishClientConfig } from "./clientConfig.ts";
import * as RelayDb from "./db.ts";
import {
  LOGICAL_DB_ADVISORY_LOCK_KEY,
  buildConnectGrantStatements,
  extractPostgresRoleName,
  reconcileLogicalDatabase,
  type SqlQueryExecutor,
} from "./logicalDatabase.ts";
import {
  deleteTemporaryPlanetscaleRole,
  readRealLocalMigrationRecords,
} from "./logicalDatabaseProvider.ts";
import { RelayObservability } from "./observability.ts";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const RELAY_DIR = path.resolve(THIS_DIR, "..");
const REPO_ROOT = path.resolve(RELAY_DIR, "../..");
const REAL_MIGRATIONS_DIR = path.join(RELAY_DIR, "migrations", "postgres");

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

describe("logicalDatabase migration gating, advisory locking, and strictly scoped CONNECT isolation", () => {
  it("extracts bare Postgres role name from PlanetScale pooled username", () => {
    expect(extractPostgresRoleName("pscale_api_p2eq7z23l2yl.zn0h44igy2rw")).toBe(
      "pscale_api_p2eq7z23l2yl",
    );
  });

  it("builds idempotent CONNECT grants strictly scoped to the stage's own database", () => {
    const statements = buildConnectGrantStatements({
      targetDatabase: "relay_staging",
      runtimeRoleName: "pscale_api_stg",
    });
    expect(statements).toEqual([
      `REVOKE CONNECT ON DATABASE "relay_staging" FROM PUBLIC`,
      `GRANT CONNECT ON DATABASE "relay_staging" TO "postgres"`,
      `GRANT CONNECT ON DATABASE "relay_staging" TO "pscale_api_stg"`,
    ]);
    for (const statement of statements) {
      expect(statement).not.toContain(`DATABASE "postgres"`);
    }
  });

  it("acquires advisory lock, commits PUBLIC revoke BEFORE migrating, never touches another DB, and unlocks on migration failure", async () => {
    const adminLog: Array<string> = [];
    const events: Array<string> = [];

    const adminClient: SqlQueryExecutor = {
      query: async (sql) => {
        adminLog.push(sql);
        events.push(`admin:${sql}`);
        if (sql.includes("FROM pg_database")) {
          // Simulate newly created staging DB missing initially so CREATE DATABASE runs too.
          return { rows: [] };
        }
        return { rows: [] };
      },
    };

    await expect(
      reconcileLogicalDatabase({
        stage: "staging",
        targetDatabase: "relay_staging",
        runtimeRoleUsername: "pscale_api_stg.branch",
        migrationsDir: REAL_MIGRATIONS_DIR,
        adminClient,
        withTargetClient: async (_db, use) =>
          use({
            query: async (sql) => {
              events.push(`target:${sql}`);
              if (sql.includes("current_database()")) {
                return { rows: [{ current_database: "relay_staging" }] as never };
              }
              if (sql.includes("to_regclass")) {
                return { rows: [{ rel: null }] as never };
              }
              return { rows: [] };
            },
          }),
        readLocalMigrationRecords: async () => [{ name: "20260527044716_baseline", hash: "abc" }],
        applyMigrations: async () => {
          events.push("applyMigrations:start");
          throw new Error("simulated migration failure");
        },
      }),
    ).rejects.toThrow("simulated migration failure");

    // 1. Advisory lock acquired first and released last even when migration throws.
    expect(adminLog[0]).toBe(`SELECT pg_advisory_lock(${LOGICAL_DB_ADVISORY_LOCK_KEY})`);
    expect(adminLog[adminLog.length - 1]).toBe(
      `SELECT pg_advisory_unlock(${LOGICAL_DB_ADVISORY_LOCK_KEY})`,
    );

    // 2. PUBLIC CONNECT was revoked and committed inside a transaction BEFORE applyMigrations ran.
    const beginIdx = events.indexOf("admin:BEGIN");
    const revokeIdx = events.indexOf(
      `admin:REVOKE CONNECT ON DATABASE "relay_staging" FROM PUBLIC`,
    );
    const grantRoleIdx = events.indexOf(
      `admin:GRANT CONNECT ON DATABASE "relay_staging" TO "pscale_api_stg"`,
    );
    const commitIdx = events.indexOf("admin:COMMIT");
    const migrateIdx = events.indexOf("applyMigrations:start");

    expect(beginIdx).toBeGreaterThan(0);
    expect(revokeIdx).toBeGreaterThan(beginIdx);
    expect(grantRoleIdx).toBeGreaterThan(revokeIdx);
    expect(commitIdx).toBeGreaterThan(grantRoleIdx);
    expect(migrateIdx).toBeGreaterThan(commitIdx);

    // 3. Staging reconcile NEVER issues any DDL against `postgres` or any DB other than `relay_staging`.
    for (const sql of adminLog) {
      expect(sql).not.toMatch(/ON DATABASE\s+"postgres"/i);
      expect(sql).not.toMatch(/CREATE DATABASE\s+"postgres"/i);
    }
    expect(adminLog).toContain(
      "SELECT datname FROM pg_database WHERE NOT datistemplate AND datname = $1",
    );
  });

  it(
    "reads the REAL migrations directory via @alchemy.run/sql readMigrationRecords and gates migrations on distinct name+hash",
    { timeout: 20_000 },
    async () => {
      const realRecords = await readRealLocalMigrationRecords(REAL_MIGRATIONS_DIR);
      expect(realRecords.length).toBeGreaterThanOrEqual(19);

      const names = realRecords.map((record) => record.name);
      expect(new Set(names).size).toBe(realRecords.length);
      expect(names).not.toContain("undefined");
      expect(names).toContain("20260527044716_baseline");
      expect(names).toContain("20261205225452_host_requests");
      for (const record of realRecords) {
        expect(record.name.length).toBeGreaterThan(0);
        expect(record.hash).toMatch(/^[a-f0-9]{64}$/);
      }

      const makeAdmin = (): SqlQueryExecutor => ({
        query: async (sql) => {
          if (sql.includes("FROM pg_database")) {
            return { rows: [{ datname: "relay_staging" }] as never };
          }
          return { rows: [] };
        },
      });

      // 1. All real migrations already present in relay_migrations (including `<name>/migration.sql` alias) -> skips.
      const appliedTargets: Array<string> = [];
      const existingRows = realRecords.map((record, index) => ({
        name: index === 0 ? `${record.name}/migration.sql` : record.name,
        hash: record.hash,
      }));

      const skipped = await reconcileLogicalDatabase({
        stage: "staging",
        targetDatabase: "relay_staging",
        runtimeRoleUsername: "pscale_api_stg.branch",
        migrationsDir: REAL_MIGRATIONS_DIR,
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
              expect(sql).toContain("SELECT name, hash FROM");
              return { rows: existingRows as never };
            },
          }),
        readLocalMigrationRecords: readRealLocalMigrationRecords,
        applyMigrations: async (db) => {
          appliedTargets.push(db);
        },
      });
      expect(skipped.migrationsApplied).toBe(false);
      expect(skipped.appliedMigrationCount).toBe(realRecords.length);
      expect(appliedTargets).toEqual([]);

      // 2. Missing the newest real migration -> triggers applyMigrations for relay_staging.
      const partialRows = existingRows.slice(0, -1);
      const ran = await reconcileLogicalDatabase({
        stage: "staging",
        targetDatabase: "relay_staging",
        runtimeRoleUsername: "pscale_api_stg.branch",
        migrationsDir: REAL_MIGRATIONS_DIR,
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
              return { rows: partialRows as never };
            },
          }),
        readLocalMigrationRecords: readRealLocalMigrationRecords,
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
          migrationsDir: REAL_MIGRATIONS_DIR,
          adminClient: makeAdmin(),
          withTargetClient: async (_db, use) =>
            use({
              query: async () => ({ rows: [{ current_database: "postgres" }] as never }),
            }),
          readLocalMigrationRecords: readRealLocalMigrationRecords,
          applyMigrations: async () => {},
        }),
      ).rejects.toThrow(/Migration target mismatch/);
    },
  );

  it("logs sanitized warning on non-2xx/non-404 or transport failure when deleting temporary PlanetScale role", async () => {
    const runCleanupWithClient = async (httpClient: HttpClient.HttpClient) => {
      const warnings: Array<string> = [];
      const captureLogger = Logger.make(({ logLevel, message }) => {
        if (logLevel === "Warn") {
          warnings.push(JSON.stringify(message));
        }
      });
      await Effect.runPromise(
        deleteTemporaryPlanetscaleRole({
          organization: "papilot",
          database: "t3coderelay",
          branch: "main",
          roleId: "role_temp_123",
          tokenId: "tok_id_secret_fixture",
          token: Redacted.make("tok_value_secret_fixture"),
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(HttpClient.HttpClient, httpClient),
              Logger.layer([captureLogger]),
            ),
          ),
        ),
      );
      return warnings;
    };

    const okClient = HttpClient.make((request) =>
      Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 204 }))),
    );
    expect(await runCleanupWithClient(okClient)).toEqual([]);

    const notFoundClient = HttpClient.make((request) =>
      Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 404 }))),
    );
    expect(await runCleanupWithClient(notFoundClient)).toEqual([]);

    const serverErrClient = HttpClient.make((request) =>
      Effect.succeed(
        HttpClientResponse.fromWeb(request, new Response("internal error", { status: 500 })),
      ),
    );
    const httpWarnings = await runCleanupWithClient(serverErrClient);
    expect(httpWarnings).toHaveLength(1);
    expect(httpWarnings[0]).toContain("role_temp_123");
    expect(httpWarnings[0]).toContain("500");
    expect(httpWarnings[0]).not.toContain("tok_id_secret_fixture");
    expect(httpWarnings[0]).not.toContain("tok_value_secret_fixture");

    const transportErrClient = HttpClient.make((request) =>
      Effect.fail(
        new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({
            request,
            cause: new Error("socket closed"),
          }),
        }),
      ),
    );
    const transportWarnings = await runCleanupWithClient(transportErrClient);
    expect(transportWarnings).toHaveLength(1);
    expect(transportWarnings[0]).toContain("role_temp_123");
    expect(transportWarnings[0]).toContain("HttpClientError");
    expect(transportWarnings[0]).not.toContain("tok_id_secret_fixture");
    expect(transportWarnings[0]).not.toContain("tok_value_secret_fixture");
  });
});

describe("observability.ts, monitoring.ts, mobileTelemetry/monitoring.ts, and clientConfig.ts wiring", () => {
  const datasetBindings = {
    RelayTracesDataset: { name: "t3-code-relay-traces-prod" },
    MobileLogsDataset: { name: "t3-code-mobile-logs-prod" },
    MobileMetricsDataset: { name: "t3-code-mobile-metrics-prod" },
  };

  it("keeps exact merge-base Axiom view, monitors, and direct client tokens when RELAY_AXIOM_SHARE_PROD_DATASETS is unset", async () => {
    const prod = await evaluateStackResources(
      "prod",
      { RELAY_ALERT_NOTIFIER_ID: "notifier-page" },
      RelayObservability,
    );
    expect(prod.value.sharedDatasetStage).toBeUndefined();
    expect(prod.value.mobileIngestToken).toBeDefined();
    expect(prod.value.clientIngestToken).toBeDefined();
    expect(prod.resources.RelayTracesDataset).toBeDefined();
    expect(prod.resources.RelayMobileAxiomIngestToken).toBeDefined();
    expect(prod.resources.RelayClientAxiomIngestToken).toBeDefined();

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

  it("filters prod view and monitors on deployment.environment.name ('prod'/'production') and excludes staging when sharing prod datasets", async () => {
    const prod = await evaluateStackResources(
      "prod",
      {
        RELAY_AXIOM_SHARE_PROD_DATASETS: "true",
        RELAY_ALERT_NOTIFIER_ID: "notifier-page",
      },
      RelayObservability,
    );
    expect(prod.value.sharedDatasetStage).toBe("prod");
    expect(prod.value.mobileIngestToken).toBeDefined();
    expect(prod.value.clientIngestToken).toBeDefined();
    expect(prod.resources.RelayTracesDataset).toBeDefined();
    expect(prod.resources.MobileLogsDataset).toBeDefined();
    expect(prod.resources.MobileMetricsDataset).toBeDefined();
    expect(prod.resources.RelayMobileAxiomIngestToken).toBeDefined();
    expect(prod.resources.RelayClientAxiomIngestToken).toBeDefined();

    const viewApl = resolveExpr<string>(
      prod.resources.RelayRecentSpansView?.Props.aplQuery,
      datasetBindings,
    );
    expect(viewApl).toContain(`column_ifexists('resource.deployment.environment.name', '')`);
    expect(viewApl).toContain(
      "| where deploymentEnvironment in ('prod', 'production') or isempty(deploymentEnvironment)",
    );

    const relayMonitorApl = resolveExpr<string>(
      prod.resources.RelayTrafficDroppedMonitor?.Props.aplQuery,
      datasetBindings,
    );
    expect(relayMonitorApl).toContain(
      "| where deploymentEnvironment in ('prod', 'production') or isempty(deploymentEnvironment)",
    );

    const mobileStoppedApl = resolveExpr<string>(
      prod.resources.MobileTelemetryStoppedMonitor?.Props.aplQuery,
      datasetBindings,
    );
    expect(mobileStoppedApl).toContain(
      "| where deploymentEnvironment in ('prod', 'production') or isempty(deploymentEnvironment)",
    );

    const mobileCrashApl = resolveExpr<string>(
      prod.resources.MobileCrashSpikeMonitor?.Props.aplQuery,
      datasetBindings,
    );
    expect(mobileCrashApl).toContain(
      "| where deploymentEnvironment in ('prod', 'production') or isempty(deploymentEnvironment)",
    );
  });

  it("uses prod dataset refs, strict staging filters, and disables direct client/mobile ingest tokens on shared-dataset staging", async () => {
    const staging = await evaluateStackResources(
      "staging",
      {
        RELAY_AXIOM_SHARE_PROD_DATASETS: "true",
        RELAY_ALERT_NOTIFIER_ID: "notifier-page",
      },
      RelayObservability,
    );
    expect(staging.value.sharedDatasetStage).toBe("staging");
    expect(staging.value.useProdDatasetRefs).toBe(true);
    expect(staging.value.mobileIngestToken).toBeUndefined();
    expect(staging.value.clientIngestToken).toBeUndefined();
    expect(staging.resources.RelayTracesDataset).toBeUndefined();
    expect(staging.resources.MobileLogsDataset).toBeUndefined();
    expect(staging.resources.MobileMetricsDataset).toBeUndefined();
    expect(staging.resources.RelayMobileAxiomIngestToken).toBeUndefined();
    expect(staging.resources.RelayClientAxiomIngestToken).toBeUndefined();
    expect(staging.resources.RelayWorkerAxiomIngestToken).toBeDefined();
    expect(staging.resources.MobileTelemetryAxiomIngestToken).toBeDefined();
    expect(staging.resources.RelayRecentSpansView).toBeDefined();

    const viewApl = resolveExpr<string>(
      staging.resources.RelayRecentSpansView?.Props.aplQuery,
      datasetBindings,
    );
    expect(viewApl).toContain(`column_ifexists('resource.deployment.environment.name', '')`);
    expect(viewApl).toContain("| where deploymentEnvironment == 'staging'");
    expect(viewApl).not.toContain("isempty(deploymentEnvironment)");
  });

  const { test: providerTest } = Test.make({
    providers: Layer.empty,
    state: inMemoryState(),
  });

  providerTest.provider(
    "PublishClientConfig clears direct OTLP tracing vars when staging disables direct client tracing",
    (stack) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const p = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-relay-staging-client-cfg-" });
        const target = p.join(dir, "client.env");
        yield* fs.writeFileString(
          target,
          [
            "T3CODE_MOBILE_OTLP_TRACES_URL=https://old",
            "T3CODE_MOBILE_OTLP_TRACES_DATASET=old-ds",
            "T3CODE_MOBILE_OTLP_TRACES_TOKEN=old-tok",
            "T3CODE_RELAY_CLIENT_OTLP_TRACES_URL=https://old",
            "T3CODE_RELAY_CLIENT_OTLP_TRACES_DATASET=old-ds",
            "T3CODE_RELAY_CLIENT_OTLP_TRACES_TOKEN=old-tok",
            "",
          ].join("\n"),
        );

        yield* stack
          .deploy(
            PublishClientConfig({
              url: "https://relay-staging.papilot.ai",
              mobileTracingUrl: undefined,
              mobileTracingDataset: undefined,
              mobileTracingToken: undefined,
              clientTracingUrl: undefined,
              clientTracingDataset: undefined,
              clientTracingToken: undefined,
              tokenDigest: "",
            }),
          )
          .pipe(
            Effect.provide(
              ConfigProvider.layer(
                ConfigProvider.fromUnknown({ T3CODE_RELAY_CLIENT_CONFIG_ENV: target }),
              ),
            ),
          );

        const content = yield* fs.readFileString(target);
        expect(content).toContain("T3CODE_RELAY_URL=https://relay-staging.papilot.ai\n");
        expect(content).toContain("T3CODE_MOBILE_OTLP_TRACES_URL=\n");
        expect(content).toContain("T3CODE_MOBILE_OTLP_TRACES_DATASET=\n");
        expect(content).toContain("T3CODE_MOBILE_OTLP_TRACES_TOKEN=\n");
        expect(content).toContain("T3CODE_RELAY_CLIENT_OTLP_TRACES_URL=\n");
        expect(content).toContain("T3CODE_RELAY_CLIENT_OTLP_TRACES_DATASET=\n");
        expect(content).toContain("T3CODE_RELAY_CLIENT_OTLP_TRACES_TOKEN=\n");
        expect(content).not.toContain("old-tok");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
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
    RELAY_DOMAIN: "relay.papilot.ai",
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
    RELAY_DOMAIN: "relay-staging.papilot.ai",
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
    expect(
      validateRelayDeployConfig("staging", {
        ...validStagingEnv,
        RELAY_PLANETSCALE_ISOLATE_LOGICAL_DATABASES: "true",
        RELAY_TUNNEL_CLEANUP_MODE: "dry-run",
        RELAY_LEGACY_TUNNEL_CLEANUP_MODE: "off",
        RELAY_LEGACY_TUNNEL_GRACE_MINUTES: "30",
        APNS_ENVIRONMENT: "sandbox",
      }),
    ).toEqual({ ok: true, errors: [] });
  });

  it("rejects missing, drifted, or invalid domain, isolation, cleanup mode, and APNs settings", () => {
    expect(validateRelayDeployConfig("prod", baseSecrets).ok).toBe(false);
    expect(validateRelayDeployConfig("staging", baseSecrets).ok).toBe(false);

    const invalidCases: ReadonlyArray<readonly ["prod" | "staging", Record<string, string>]> = [
      ["prod", { ...validProdEnv, RELAY_PLANETSCALE_CLUSTER_SIZE: "PS_320" }],
      ["prod", { ...validProdEnv, RELAY_PLANETSCALE_DEDICATED_PGBOUNCER: "" }],
      ["prod", { ...validProdEnv, RELAY_DOMAIN: "relay-staging.papilot.ai" }],
      ["staging", { ...validStagingEnv, RELAY_DOMAIN: "relay.papilot.ai" }],
      ["staging", { ...validStagingEnv, RELAY_PLANETSCALE_STAGE_BRANCH: "" }],
      ["staging", { ...validStagingEnv, RELAY_PLANETSCALE_LOGICAL_DATABASE: "postgres" }],
      ["staging", { ...validStagingEnv, RELAY_PLANETSCALE_ISOLATE_LOGICAL_DATABASES: "false" }],
      ["staging", { ...validStagingEnv, RELAY_PLANETSCALE_ISOLATE_LOGICAL_DATABASES: "maybe" }],
      ["staging", { ...validStagingEnv, RELAY_AXIOM_SHARE_PROD_DATASETS: "false" }],
      ["staging", { ...validStagingEnv, RELAY_HYPERDRIVE_ORIGIN_CONNECTION_LIMIT: "10" }],
      ["prod", { ...validProdEnv, RELAY_TUNNEL_CLEANUP_MODE: "aggressive" }],
      ["prod", { ...validProdEnv, RELAY_LEGACY_TUNNEL_CLEANUP_MODE: "force" }],
      ["prod", { ...validProdEnv, RELAY_LEGACY_TUNNEL_GRACE_MINUTES: "0" }],
      ["prod", { ...validProdEnv, RELAY_LEGACY_TUNNEL_GRACE_MINUTES: "-5" }],
      ["prod", { ...validProdEnv, APNS_ENABLED: "yes" }],
      ["prod", { ...validProdEnv, APNS_ENABLED: "" }],
      ["prod", { ...validProdEnv, APNS_ENVIRONMENT: "staging" }],
      [
        "prod",
        {
          ...validProdEnv,
          APNS_ENABLED: "true",
          APNS_ENVIRONMENT: "invalid",
          APNS_TEAM_ID: "TEAM",
          APNS_KEY_ID: "KEY",
          APNS_BUNDLE_ID: "ai.papilot",
          APNS_PRIVATE_KEY: "key-fixture",
        },
      ],
    ];

    for (const [stage, env] of invalidCases) {
      expect(validateRelayDeployConfig(stage, env).ok).toBe(false);
    }
  });

  it("fails closed on empty/malformed plans, count mismatches, and billed or destructive database/dataset/Hyperdrive mutations", () => {
    // Valid plan with matching counts, binding change, task, and allowed ApiToken deletion.
    const safePlan = [
      "[00:00:01] INFO: Plan ready (10s)",
      "[00:00:01] INFO: Plan: 3 to update, 1 to delete, 1 binding changes, 1 tasks",
      "[00:00:01] INFO: [RelayPostgresDatabase] noop",
      "[00:00:01] INFO: [RelayPostgresLogicalDatabase] update",
      "[00:00:01] INFO: [RelayHyperdrive] update",
      "[00:00:01] INFO: [Api] update",
      "[00:00:01] INFO: [Api/RelayHyperdrive] update",
      "[00:00:01] INFO: [RelayMobileAxiomIngestToken] delete",
      "[00:00:01] INFO: [PublishClientConfig] run [action]",
    ].join("\n");
    expect(checkRelayAlchemyPlan(safePlan).ok).toBe(true);

    // Valid no-changes plan with parsed noop entries.
    const noChangesPlan = [
      "[00:00:01] INFO: Plan ready (4s)",
      "[00:00:01] INFO: Plan: no changes",
      "[00:00:01] INFO: [RelayPostgresDatabase] noop",
      "[00:00:01] INFO: [Api] noop",
    ].join("\n");
    expect(checkRelayAlchemyPlan(noChangesPlan).ok).toBe(true);

    // Fail-closed: Plan ready alone with no summary or entries MUST fail.
    expect(checkRelayAlchemyPlan("[00:00:01] INFO: Plan ready (10s)").ok).toBe(false);

    // Fail-closed: Summary with 0 parsed entries MUST fail.
    expect(
      checkRelayAlchemyPlan(
        ["[00:00:01] INFO: Plan ready (10s)", "[00:00:01] INFO: Plan: no changes"].join("\n"),
      ).ok,
    ).toBe(false);

    // Fail-closed: Summary reporting 1 create followed by an unrecognized entry line MUST fail.
    expect(
      checkRelayAlchemyPlan(
        [
          "[00:00:01] INFO: Plan ready (10s)",
          "[00:00:01] INFO: Plan: 1 to create",
          "[00:00:01] INFO: something unexpected happened here",
        ].join("\n"),
      ).ok,
    ).toBe(false);

    // Fail-closed: Summary count mismatch MUST fail.
    expect(
      checkRelayAlchemyPlan(
        [
          "[00:00:01] INFO: Plan ready (10s)",
          "[00:00:01] INFO: Plan: 1 to update",
          "[00:00:01] INFO: [Api] update",
          "[00:00:01] INFO: [RelayHyperdrive] update",
        ].join("\n"),
      ).ok,
    ).toBe(false);

    // Disallowed billed PlanetScale & Axiom dataset mutations and destructive DB/Hyperdrive actions.
    const disallowedPlans = [
      ["[00:00:01] INFO: Plan: 1 to create", "[00:00:01] INFO: [RelayPostgresBranch] create"].join(
        "\n",
      ),
      [
        "[00:00:01] INFO: Plan: 1 to update",
        "[00:00:01] INFO: [RelayPostgresDatabase] update",
      ].join("\n"),
      ["[00:00:01] INFO: Plan: 1 to create", "[00:00:01] INFO: [RelayTracesDataset] create"].join(
        "\n",
      ),
      ["[00:00:01] INFO: Plan: 1 to delete", "[00:00:01] INFO: [MobileLogsDataset] delete"].join(
        "\n",
      ),
      ["[00:00:01] INFO: Plan: 1 to delete", "[00:00:01] INFO: [RelayHyperdrive] delete"].join(
        "\n",
      ),
      ["[00:00:01] INFO: Plan: 1 to replace", "[00:00:01] INFO: [RelayHyperdrive] replace"].join(
        "\n",
      ),
      [
        "[00:00:01] INFO: Plan: 1 to delete",
        "[00:00:01] INFO: [RelayPostgresLogicalDatabase] delete",
      ].join("\n"),
      [
        "[00:00:01] INFO: Plan: 1 to replace",
        "[00:00:01] INFO: [RelayPostgresLogicalDatabase] replace",
      ].join("\n"),
    ];
    for (const plan of disallowedPlans) {
      expect(checkRelayAlchemyPlan(plan).ok).toBe(false);
    }

    // Explicit allowlist overrides a specifically named resource:action when counts match.
    const resizeDbPlan = [
      "[00:00:01] INFO: Plan: 1 to update",
      "[00:00:01] INFO: [RelayPostgresDatabase] update",
    ].join("\n");
    expect(
      checkRelayAlchemyPlan(resizeDbPlan, {
        allowlist: new Set(["RelayPostgresDatabase:update"]),
      }).ok,
    ).toBe(true);
  });
});

describe("end-to-end workflow, stack, and worker wiring invariants", () => {
  it("keeps deploy guards wired in papilot-relay-deploy.yml with shared concurrency and matching plan/deploy flags (no --force)", () => {
    const workflow = readFileSync(
      path.join(REPO_ROOT, ".github/workflows/papilot-relay-deploy.yml"),
      "utf8",
    );

    // 1. No force input and no --force flag anywhere in the workflow.
    expect(workflow).not.toMatch(/^\s+force:/m);
    expect(workflow).not.toContain("--force");

    // 2. Single shared concurrency group across prod and staging.
    expect(workflow).toMatch(/concurrency:\s*\n\s+group:\s*papilot-relay\s*\n/);

    // 3. validate-config -> plan + check-plan -> deploy in strict order.
    const validateIdx = workflow.indexOf("papilot/scripts/relay-deploy-guards.ts validate-config");
    const planIdx = workflow.indexOf("./node_modules/.bin/alchemy plan ");
    const checkPlanIdx = workflow.indexOf("papilot/scripts/relay-deploy-guards.ts check-plan");
    const deployIdx = workflow.indexOf("./node_modules/.bin/alchemy deploy ");

    expect(validateIdx).toBeGreaterThan(0);
    expect(planIdx).toBeGreaterThan(validateIdx);
    expect(checkPlanIdx).toBeGreaterThan(planIdx);
    expect(deployIdx).toBeGreaterThan(checkPlanIdx);

    // 4. Plan and deploy invocations pass the exact same non-confirmation flags.
    const planMatch = /\.\/node_modules\/\.bin\/alchemy plan\s+([^\n)]+)/.exec(workflow);
    const deployMatch = /\.\/node_modules\/\.bin\/alchemy deploy\s+([^\n)]+)/.exec(workflow);
    expect(planMatch?.[1]).toBeDefined();
    expect(deployMatch?.[1]).toBeDefined();
    const normalizeFlags = (raw: string) =>
      raw
        .replace(/\s+--yes\b/g, "")
        .trim()
        .replace(/\s+/g, " ");
    expect(normalizeFlags(deployMatch![1]!)).toBe(normalizeFlags(planMatch![1]!));
  });

  it("registers PostgresLogicalDatabaseProvider and gates direct client tracing in alchemy.run.ts", () => {
    const stackSource = readFileSync(path.join(RELAY_DIR, "alchemy.run.ts"), "utf8");
    expect(stackSource).toContain("PostgresLogicalDatabaseProvider");
    expect(stackSource).toMatch(
      /providers:\s*Layer\.mergeAll\([\s\S]*PostgresLogicalDatabaseProvider\(\)/,
    );
    expect(stackSource).toContain("observability.mobileIngestToken !== undefined");
    expect(stackSource).toContain("observability.clientIngestToken !== undefined");
  });

  it("wires sharedDatasetStage telemetry stamping and placement/cleanup config into worker.ts", () => {
    const workerSource = readFileSync(path.join(RELAY_DIR, "src/worker.ts"), "utf8");
    expect(workerSource).toContain("deploymentEnvironment: observability.sharedDatasetStage");
    const stampMatches = workerSource.match(
      /Observability\.withDeploymentEnvironmentSpanAttribute\(observability\.sharedDatasetStage\)/g,
    );
    // Covers APNs consumer, FCM consumer, cron handler, and HTTP fetch pipeline (router + request tracer).
    expect(stampMatches?.length ?? 0).toBeGreaterThanOrEqual(4);
    expect(workerSource).toContain("relayWorkerPlacementRegionConfig");
  });
});
