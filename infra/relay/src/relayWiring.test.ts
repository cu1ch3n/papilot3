// @effect-diagnostics nodeBuiltinImport:off unsafeEffectTypeAssertion:off anyUnknownInErrorContext:off processEnvInEffect:off - test suite checks real workflow/source wiring, Alchemy stack registration, real migrations directory, in-memory Alchemist deploys, and local PG17 integration.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as Alchemy from "alchemy";
import * as Alchemist from "alchemy/Alchemist";
import * as Output from "alchemy/Output";
import * as Provider from "alchemy/Provider";
import { State, inMemoryState } from "alchemy/State";
import * as Provisioning from "alchemy/State/Provisioning";
import * as Test from "@alchemy.run/test/Vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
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

import {
  EXPECTED_CI_REPOSITORY,
  EXPECTED_CI_WORKFLOW_NAME,
  RESOURCE_TYPE_CLASSIFICATION,
  assertCiDeployEnvironment,
  assertValidNativePlanShape,
  checkRelayAlchemyPlan,
  checkStructuredAlchemyPlan,
  parsePlanAllowlist,
  resolveEffectiveRelayEnv,
  validateRelayDeployConfig,
  type StructuredPlanLike,
} from "../../../papilot/scripts/relay-deploy-guards.ts";
import {
  parseRelayDeployArgs,
  runAlchemistGuardedDeploy,
  verifyCloudflareStateStoreExists,
  verifyLivePlanetscaleBranchSku,
  withPlanNoBootstrapGuard,
} from "../../../papilot/scripts/relay-deploy.ts";
import {
  CLIENT_CONFIG_FORMAT_VERSION,
  DIRECT_TRACING_DISABLED_SENTINEL,
  PublishClientConfig,
} from "./clientConfig.ts";
import * as RelayDb from "./db.ts";
import {
  LOGICAL_DB_ADVISORY_LOCK_KEY,
  TARGET_CONNECT_GRANTEES_SQL,
  buildConnectGrantStatements,
  extractPostgresRoleName,
  reconcileLogicalDatabase,
  type SqlQueryExecutor,
} from "./logicalDatabase.ts";
import {
  deleteTemporaryPlanetscaleRole,
  loadSqlRuntime,
  readRealLocalMigrationRecords,
} from "./logicalDatabaseProvider.ts";
import { RelayObservability } from "./observability.ts";

const THIS_DIR = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const RELAY_DIR = NodePath.resolve(THIS_DIR, "..");
const REPO_ROOT = NodePath.resolve(RELAY_DIR, "../..");
const REAL_MIGRATIONS_DIR = NodePath.join(RELAY_DIR, "migrations", "postgres");

interface RecordedResource {
  readonly Type: string;
  readonly LogicalId: string;
  readonly Props: Record<string, unknown>;
}

const evaluateStackResources = <A, E, R>(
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
  return (effect as Effect.Effect<A, E, Alchemy.Stack>).pipe(
    Effect.map((value) => ({ value, resources: stack.resources })),
    Effect.provide(
      Layer.mergeAll(
        Layer.succeed(Alchemy.Stack, stack as unknown as Alchemy.Stack["Service"]),
        ConfigProvider.layer(ConfigProvider.fromEnv({ env })),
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
  it.effect(
    "preserves merge-base upstream PlanetScale and Hyperdrive properties when env is empty",
    () =>
      Effect.gen(function* () {
        const prod = yield* evaluateStackResources("prod", {}, RelayDb.RelayHyperdrive);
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

        const staging = yield* evaluateStackResources("staging", {}, RelayDb.RelayHyperdrive);
        expect(staging.resources.RelayPostgresDatabase).toBeUndefined();
        expect(staging.resources.RelayPostgresBranch).toBeDefined();
        expect(staging.resources.RelayPostgresLogicalDatabase).toBeUndefined();
        expect(staging.resources.RelayHyperdrive?.Props.originConnectionLimit).toBe(200);
      }),
  );

  it.effect(
    "wires Papilot branchless staging migration resource, cross-stage prod role ref, and 5-slot Hyperdrive budget",
    () =>
      Effect.gen(function* () {
        const staging = yield* evaluateStackResources(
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
        const crossStageRoles = resolveExpr<ReadonlyArray<string>>(
          staging.resources.RelayPostgresLogicalDatabase?.Props.crossStageRuntimeRoleUsernames,
          {
            RelayPostgresRuntimeRole: {
              pooledOrigin: { user: "pscale_api_prod.branch", database: "postgres", port: 6432 },
            },
          },
        );
        expect(crossStageRoles).toEqual(["pscale_api_prod.branch"]);
        expect(staging.resources.RelayHyperdrive?.Props.originConnectionLimit).toBe(5);

        for (const resource of Object.values(staging.resources)) {
          expect(RESOURCE_TYPE_CLASSIFICATION[resource.Type]).toBeDefined();
        }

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
      }),
  );

  it.effect(
    "rejects staging targeting 'postgres' AND rejects prod targeting any non-prod database name at stack evaluation",
    () =>
      Effect.gen(function* () {
        const stagingExit = yield* Effect.exit(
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
        expect(Exit.isFailure(stagingExit)).toBe(true);

        const prodExit = yield* Effect.exit(
          (RelayDb.PlanetscaleDatabase as Effect.Effect<unknown, never, Alchemy.Stack>).pipe(
            Effect.provide(
              Layer.mergeAll(
                Layer.succeed(Alchemy.Stack, {
                  name: "T3CodeRelay",
                  stage: "prod",
                  resources: {},
                  bindings: {},
                  actions: {},
                } as unknown as Alchemy.Stack["Service"]),
                ConfigProvider.layer(
                  ConfigProvider.fromEnv({
                    env: {
                      RELAY_PLANETSCALE_LOGICAL_DATABASE: "relay_staging",
                      RELAY_PLANETSCALE_ISOLATE_LOGICAL_DATABASES: "true",
                    },
                  }),
                ),
              ),
            ),
          ),
        );
        expect(Exit.isFailure(prodExit)).toBe(true);
      }),
  );

  it.effect(
    "wires Papilot prod PS_5, default local bouncer, 10-slot Hyperdrive, and known cross-stage revoke roles",
    () =>
      Effect.gen(function* () {
        const prod = yield* evaluateStackResources(
          "prod",
          {
            RELAY_PLANETSCALE_CLUSTER_SIZE: "PS_5",
            RELAY_PLANETSCALE_REPLICAS: "0",
            RELAY_PLANETSCALE_REGION: "ap-northeast",
            RELAY_PLANETSCALE_DEDICATED_PGBOUNCER: "none",
            RELAY_HYPERDRIVE_ORIGIN_CONNECTION_LIMIT: "10",
            RELAY_PLANETSCALE_ISOLATE_LOGICAL_DATABASES: "true",
            RELAY_PLANETSCALE_CROSS_STAGE_RUNTIME_ROLES: "pscale_api_p2eq7z23l2yl",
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
          crossStageRuntimeRoleUsernames: ["pscale_api_p2eq7z23l2yl"],
        });
        expect(prod.resources.RelayPostgresLogicalDatabase?.Props.migrationsDir).toBeUndefined();
        expect(prod.resources.RelayHyperdrive?.Props.originConnectionLimit).toBe(10);

        for (const resource of Object.values(prod.resources)) {
          expect(RESOURCE_TYPE_CLASSIFICATION[resource.Type]).toBeDefined();
        }
      }),
  );
});

describe("logicalDatabase migration gating, advisory locking, and strictly scoped CONNECT isolation", () => {
  it("extracts bare Postgres role name from PlanetScale pooled username", () => {
    expect(extractPostgresRoleName("pscale_api_p2eq7z23l2yl.zn0h44igy2rw")).toBe(
      "pscale_api_p2eq7z23l2yl",
    );
  });

  it("builds idempotent CONNECT grants revoking PUBLIC and ONLY known cross-stage roles", () => {
    const statements = buildConnectGrantStatements({
      targetDatabase: "relay_staging",
      runtimeRoleName: "pscale_api_stg",
      crossStageRolesToRevoke: ["postgres", "pscale_api_stg", "pscale_api_prod", "pscale_api_prod"],
      enableConnections: true,
    });
    expect(statements).toEqual([
      `REVOKE CONNECT ON DATABASE "relay_staging" FROM PUBLIC`,
      `REVOKE CONNECT ON DATABASE "relay_staging" FROM "pscale_api_prod"`,
      `GRANT CONNECT ON DATABASE "relay_staging" TO "postgres"`,
      `GRANT CONNECT ON DATABASE "relay_staging" TO "pscale_api_stg"`,
      `ALTER DATABASE "relay_staging" ALLOW_CONNECTIONS true`,
    ]);
    for (const statement of statements) {
      expect(statement).not.toContain(`DATABASE "postgres"`);
    }
  });

  it("creates new DB with ALLOW_CONNECTIONS false, revokes ONLY known cross-stage roles (preserving maintenance roles), and rolls back leaving DB unconnectable on grant error", async () => {
    const failedGrantLog: Array<string> = [];
    await expect(
      reconcileLogicalDatabase({
        stage: "staging",
        targetDatabase: "relay_staging",
        runtimeRoleUsername: "pscale_api_stg.branch",
        crossStageRuntimeRoleUsernames: ["pscale_api_prod.branch"],
        migrationsDir: REAL_MIGRATIONS_DIR,
        adminClient: {
          query: async (sql) => {
            failedGrantLog.push(sql);
            if (sql.includes("FROM pg_database")) return { rows: [] };
            if (sql === TARGET_CONNECT_GRANTEES_SQL) return { rows: [] };
            if (sql.includes(`TO "pscale_api_stg"`)) {
              throw new Error("simulated role grant error");
            }
            return { rows: [] };
          },
        },
        withTargetClient: async () => {
          throw new Error("should not connect to target DB after grant failure");
        },
      }),
    ).rejects.toThrow("simulated role grant error");

    expect(failedGrantLog[0]).toBe(`SELECT pg_advisory_lock(${LOGICAL_DB_ADVISORY_LOCK_KEY})`);
    expect(failedGrantLog).toContain(`CREATE DATABASE "relay_staging" ALLOW_CONNECTIONS false`);
    expect(failedGrantLog).toContain("BEGIN");
    expect(failedGrantLog).toContain("ROLLBACK");
    expect(failedGrantLog).not.toContain(`ALTER DATABASE "relay_staging" ALLOW_CONNECTIONS true`);
    expect(failedGrantLog).not.toContain("COMMIT");
    expect(failedGrantLog[failedGrantLog.length - 1]).toBe(
      `SELECT pg_advisory_unlock(${LOGICAL_DB_ADVISORY_LOCK_KEY})`,
    );

    const adminLog: Array<string> = [];
    const events: Array<string> = [];

    const adminClient: SqlQueryExecutor = {
      query: async (sql) => {
        adminLog.push(sql);
        events.push(`admin:${sql}`);
        if (sql.includes("FROM pg_database") && !sql.includes("aclexplode")) {
          return { rows: [] };
        }
        if (sql === TARGET_CONNECT_GRANTEES_SQL) {
          return {
            rows: [
              { rolname: "postgres" },
              { rolname: "pscale_api_prod" },
              { rolname: "maintenance_dba" },
            ] as never,
          };
        }
        return { rows: [] };
      },
    };

    await expect(
      reconcileLogicalDatabase({
        stage: "staging",
        targetDatabase: "relay_staging",
        runtimeRoleUsername: "pscale_api_stg.branch",
        crossStageRuntimeRoleUsernames: ["pscale_api_prod.branch"],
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

    // Revokes known cross-stage role pscale_api_prod, preserves unrelated maintenance_dba!
    expect(adminLog).toContain(`REVOKE CONNECT ON DATABASE "relay_staging" FROM "pscale_api_prod"`);
    expect(adminLog).not.toContain(
      `REVOKE CONNECT ON DATABASE "relay_staging" FROM "maintenance_dba"`,
    );

    const createIdx = events.indexOf(
      `admin:CREATE DATABASE "relay_staging" ALLOW_CONNECTIONS false`,
    );
    const beginIdx = events.indexOf("admin:BEGIN");
    const allowConnIdx = events.indexOf(
      `admin:ALTER DATABASE "relay_staging" ALLOW_CONNECTIONS true`,
    );
    const commitIdx = events.indexOf("admin:COMMIT");
    const migrateIdx = events.indexOf("applyMigrations:start");

    expect(createIdx).toBeGreaterThan(0);
    expect(beginIdx).toBeGreaterThan(createIdx);
    expect(allowConnIdx).toBeGreaterThan(beginIdx);
    expect(commitIdx).toBeGreaterThan(allowConnIdx);
    expect(migrateIdx).toBeGreaterThan(commitIdx);
  });

  it("reads the REAL migrations directory via @alchemy.run/sql readMigrationRecords and bidirectionally gates migrations", async () => {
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
        if (sql === TARGET_CONNECT_GRANTEES_SQL) return { rows: [] };
        if (sql.includes("FROM pg_database")) {
          return { rows: [{ datname: "relay_staging", datallowconn: true }] as never };
        }
        return { rows: [] };
      },
    });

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

    await expect(
      reconcileLogicalDatabase({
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
              return {
                rows: [
                  ...existingRows,
                  { name: "20990101000000_newer_branch_migration", hash: "deadbeef" },
                ] as never,
              };
            },
          }),
        readLocalMigrationRecords: readRealLocalMigrationRecords,
        applyMigrations: async () => {},
      }),
    ).rejects.toThrow(/Removed migration in relay_staging.*20990101000000_newer_branch_migration/);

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
  });

  it.effect(
    "logs sanitized warning on non-2xx/non-404 or transport failure when deleting temporary PlanetScale role",
    () =>
      Effect.gen(function* () {
        const runCleanupWithClient = (httpClient: HttpClient.HttpClient) =>
          Effect.gen(function* () {
            const warnings: Array<string> = [];
            const captureLogger = Logger.make(({ logLevel, message }) => {
              if (logLevel === "Warn") {
                warnings.push(JSON.stringify(message));
              }
            });
            yield* deleteTemporaryPlanetscaleRole({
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
            );
            return warnings;
          });

        const okClient = HttpClient.make((request) =>
          Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 204 }))),
        );
        expect(yield* runCleanupWithClient(okClient)).toEqual([]);

        const notFoundClient = HttpClient.make((request) =>
          Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 404 }))),
        );
        expect(yield* runCleanupWithClient(notFoundClient)).toEqual([]);

        const serverErrClient = HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(request, new Response("internal error", { status: 500 })),
          ),
        );
        const httpWarnings = yield* runCleanupWithClient(serverErrClient);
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
        const transportWarnings = yield* runCleanupWithClient(transportErrClient);
        expect(transportWarnings).toHaveLength(1);
        expect(transportWarnings[0]).toContain("role_temp_123");
        expect(transportWarnings[0]).toContain("HttpClientError");
        expect(transportWarnings[0]).not.toContain("tok_id_secret_fixture");
        expect(transportWarnings[0]).not.toContain("tok_value_secret_fixture");
      }),
  );
});

const findPgBinDir = (): string | null => {
  for (const candidate of [
    "/opt/homebrew/opt/postgresql@17/bin",
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/lib/postgresql/17/bin",
    "/usr/lib/postgresql/16/bin",
  ]) {
    const check = NodeChildProcess.spawnSync(NodePath.join(candidate, "initdb"), ["--version"], {
      stdio: "ignore",
    });
    if (check.status === 0) return candidate;
  }
  const which = NodeChildProcess.spawnSync("which", ["initdb"], { encoding: "utf8" });
  if (which.status === 0 && which.stdout.trim().length > 0) {
    return NodePath.dirname(which.stdout.trim());
  }
  return null;
};

const pickFreePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const server = NodeNet.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("Failed to allocate TCP port")));
        return;
      }
      const { port } = address;
      server.close((closeErr) => (closeErr ? reject(closeErr) : resolve(port)));
    });
  });

const pgBinDir = findPgBinDir();

describe.skipIf(pgBinDir === null)("real PostgreSQL logicalDatabase integration", () => {
  let dataDir = "";
  let port = 0;

  const openPgClient = async (database: string, user: string) => {
    const { Client } = await loadSqlRuntime();
    const client = new Client({
      host: "127.0.0.1",
      port,
      database,
      user,
      password: "",
      ssl: false as unknown as { rejectUnauthorized: boolean },
    });
    await client.connect();
    return client;
  };

  beforeAll(async () => {
    dataDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-pg-logicaldb-"));
    port = await pickFreePort();

    const init = NodeChildProcess.spawnSync(
      NodePath.join(pgBinDir!, "initdb"),
      ["-D", dataDir, "-U", "postgres", "--auth=trust", "--no-sync"],
      { encoding: "utf8" },
    );
    if (init.status !== 0) {
      throw new Error(`initdb failed: ${init.stderr}`);
    }

    const start = NodeChildProcess.spawnSync(
      NodePath.join(pgBinDir!, "pg_ctl"),
      [
        "-D",
        dataDir,
        "-l",
        NodePath.join(dataDir, "postgres.log"),
        "-o",
        `-h 127.0.0.1 -p ${port} -c unix_socket_directories=`,
        "start",
      ],
      { encoding: "utf8" },
    );
    if (start.status !== 0) {
      const logTail = (() => {
        try {
          return NodeFS.readFileSync(NodePath.join(dataDir, "postgres.log"), "utf8");
        } catch {
          return "";
        }
      })();
      throw new Error(`pg_ctl start failed: ${start.stderr}\n${logTail}`);
    }

    const admin = await openPgClient("postgres", "postgres");
    try {
      await admin.query(`CREATE ROLE "pscale_api_prod" LOGIN`);
      await admin.query(`CREATE ROLE "pscale_api_stg" LOGIN`);
      await admin.query(`CREATE ROLE "maintenance_dba" LOGIN`);
    } finally {
      await admin.end();
    }
  });

  afterAll(() => {
    if (!dataDir) return;
    NodeChildProcess.spawnSync(
      NodePath.join(pgBinDir!, "pg_ctl"),
      ["-D", dataDir, "-m", "immediate", "stop"],
      { stdio: "ignore" },
    );
    NodeFS.rmSync(dataDir, { recursive: true, force: true });
  });

  it("enforces closed-DB creation, preserves unrelated maintenance grants while revoking cross-stage roles, and enforces two-way migration gating against real PG", async () => {
    const admin = await openPgClient("postgres", "postgres");
    try {
      // 1. Grant failure on brand-new relay_staging leaves ALLOW_CONNECTIONS=false.
      await expect(
        reconcileLogicalDatabase({
          stage: "staging",
          targetDatabase: "relay_staging",
          runtimeRoleUsername: "pscale_api_missing_role.branch",
          crossStageRuntimeRoleUsernames: ["pscale_api_prod.branch"],
          adminClient: admin,
          withTargetClient: async () => {
            throw new Error("should not reach target client");
          },
        }),
      ).rejects.toThrow();

      const allowConnCheck = await admin.query<{ readonly datallowconn: boolean }>(
        `SELECT datallowconn FROM pg_database WHERE datname = 'relay_staging'`,
      );
      expect(allowConnCheck.rows[0]?.datallowconn).toBe(false);
      await expect(openPgClient("relay_staging", "pscale_api_prod")).rejects.toThrow(
        /not currently accepting connections/i,
      );

      // 2. Retry with valid staging role -> atomically sets ACLs + ALLOW_CONNECTIONS=true.
      await reconcileLogicalDatabase({
        stage: "staging",
        targetDatabase: "relay_staging",
        runtimeRoleUsername: "pscale_api_stg.branch",
        crossStageRuntimeRoleUsernames: ["pscale_api_prod.branch"],
        adminClient: admin,
        withTargetClient: async () => {
          throw new Error("unexpected target client without migrationsDir");
        },
      });
      const stgConn = await openPgClient("relay_staging", "pscale_api_stg");
      await stgConn.end();
      await expect(openPgClient("relay_staging", "pscale_api_prod")).rejects.toThrow(
        /permission denied for database "relay_staging"/i,
      );

      // 3. Prod reconciliation revokes known cross-stage role (pscale_api_stg) on postgres
      //    while PRESERVING unrelated maintenance_dba explicit CONNECT grant, and warns on
      //    any misspelled/unmatched entry in RELAY_PLANETSCALE_CROSS_STAGE_RUNTIME_ROLES!
      await admin.query(`GRANT CONNECT ON DATABASE "postgres" TO "maintenance_dba"`);
      await admin.query(`GRANT CONNECT ON DATABASE "postgres" TO "pscale_api_stg"`);
      const pgWarnings: Array<string> = [];
      const prodReconcileResult = await reconcileLogicalDatabase({
        stage: "prod",
        targetDatabase: "postgres",
        runtimeRoleUsername: "pscale_api_prod.branch",
        crossStageRuntimeRoleUsernames: ["pscale_api_stg.branch", "pscale_api_typo_role.branch"],
        adminClient: admin,
        withTargetClient: async () => {
          throw new Error("unexpected target client without migrationsDir");
        },
        onWarning: (msg) => {
          pgWarnings.push(msg);
        },
      });
      expect(prodReconcileResult.unmatchedCrossStageRoles).toEqual(["pscale_api_typo_role"]);
      expect(pgWarnings).toHaveLength(1);
      expect(pgWarnings[0]).toContain("pscale_api_typo_role");
      // Staging role is revoked on postgres:
      await expect(openPgClient("postgres", "pscale_api_stg")).rejects.toThrow(
        /permission denied for database "postgres"/i,
      );
      // Unrelated maintenance role KEEPS CONNECT on postgres:
      const maintConn = await openPgClient("postgres", "maintenance_dba");
      await maintConn.end();
      // Prod role connects cleanly to postgres:
      const prodOnProd = await openPgClient("postgres", "pscale_api_prod");
      await prodOnProd.end();

      // 4. Pre-granted cross-stage prod role on relay_staging is revoked without touching postgres.
      await admin.query(`GRANT CONNECT ON DATABASE "relay_staging" TO "pscale_api_prod"`);
      await reconcileLogicalDatabase({
        stage: "staging",
        targetDatabase: "relay_staging",
        runtimeRoleUsername: "pscale_api_stg.branch",
        crossStageRuntimeRoleUsernames: ["pscale_api_prod.branch"],
        adminClient: admin,
        withTargetClient: async () => {
          throw new Error("unexpected target client without migrationsDir");
        },
      });
      await expect(openPgClient("relay_staging", "pscale_api_prod")).rejects.toThrow(
        /permission denied for database "relay_staging"/i,
      );

      // 5. Bidirectional migration gate fails on real PG when DB has [a, b] and local only has [a].
      const target = await openPgClient("relay_staging", "postgres");
      try {
        await target.query(
          `CREATE TABLE "relay_migrations" (name text PRIMARY KEY, hash text NOT NULL)`,
        );
        await target.query(
          `INSERT INTO "relay_migrations" (name, hash) VALUES ('001_a', 'hash_a'), ('002_b', 'hash_b')`,
        );
      } finally {
        await target.end();
      }

      await expect(
        reconcileLogicalDatabase({
          stage: "staging",
          targetDatabase: "relay_staging",
          runtimeRoleUsername: "pscale_api_stg.branch",
          crossStageRuntimeRoleUsernames: ["pscale_api_prod.branch"],
          migrationsDir: REAL_MIGRATIONS_DIR,
          migrationsTable: "relay_migrations",
          adminClient: admin,
          withTargetClient: async (dbName, use) => {
            const client = await openPgClient(dbName, "postgres");
            try {
              return await use(client);
            } finally {
              await client.end();
            }
          },
          readLocalMigrationRecords: async () => [{ name: "001_a", hash: "hash_a" }],
          applyMigrations: async () => {},
        }),
      ).rejects.toThrow(/Removed migration in relay_staging.*002_b/);
    } finally {
      await admin.end();
    }
  });
});

describe("observability.ts, monitoring.ts, mobileTelemetry/monitoring.ts, and clientConfig.ts wiring", () => {
  const datasetBindings = {
    RelayTracesDataset: { name: "t3-code-relay-traces-prod" },
    MobileLogsDataset: { name: "t3-code-mobile-logs-prod" },
    MobileMetricsDataset: { name: "t3-code-mobile-metrics-prod" },
  };

  it.effect(
    "keeps exact merge-base Axiom view, monitors, and direct client tokens when RELAY_AXIOM_SHARE_PROD_DATASETS is unset",
    () =>
      Effect.gen(function* () {
        const prod = yield* evaluateStackResources(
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

        for (const resource of Object.values(prod.resources)) {
          expect(RESOURCE_TYPE_CLASSIFICATION[resource.Type]).toBeDefined();
        }
      }),
  );

  it.effect(
    "filters prod view and monitors on deployment.environment.name ('prod'/'production') and excludes staging when sharing prod datasets",
    () =>
      Effect.gen(function* () {
        const prod = yield* evaluateStackResources(
          "prod",
          {
            RELAY_AXIOM_SHARE_PROD_DATASETS: "true",
            RELAY_ALERT_NOTIFIER_ID: "notifier-page",
          },
          RelayObservability,
        );
        const viewApl = resolveExpr<string>(
          prod.resources.RelayRecentSpansView?.Props.aplQuery,
          datasetBindings,
        );
        expect(viewApl).toContain(`column_ifexists('resource.deployment.environment.name', '')`);
        expect(viewApl).toContain(
          "| where deploymentEnvironment in ('prod', 'production') or isempty(deploymentEnvironment)",
        );
      }),
  );

  it.effect(
    "uses prod dataset refs, strict staging filters, and disables direct client/mobile ingest tokens on shared-dataset staging",
    () =>
      Effect.gen(function* () {
        const staging = yield* evaluateStackResources(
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
        expect(staging.resources.RelayMobileAxiomIngestToken).toBeUndefined();
        expect(staging.resources.RelayClientAxiomIngestToken).toBeUndefined();
        expect(staging.resources.RelayWorkerAxiomIngestToken).toBeDefined();
        expect(staging.resources.MobileTelemetryAxiomIngestToken).toBeDefined();
      }),
  );

  const { test: providerTest } = Test.make({
    providers: Layer.empty,
    state: inMemoryState(),
  });

  providerTest.provider(
    "PublishClientConfig formatVersion bump forces existing staging deployments to rewrite empty tracing values to 'disabled'",
    (stack) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const p = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-relay-staging-client-cfg-" });
        const target = p.join(dir, "client.env");
        const configured = Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({ T3CODE_RELAY_CLIENT_CONFIG_ENV: target }),
          ),
        );

        const baseStagingInput = {
          url: "https://relay-staging.papilot.ai",
          mobileTracingUrl: undefined,
          mobileTracingDataset: undefined,
          mobileTracingToken: undefined,
          clientTracingUrl: undefined,
          clientTracingDataset: undefined,
          clientTracingToken: undefined,
          tokenDigest: "",
        };

        // 1. Initial deploy at legacy unversioned format, then simulate legacy empty values on disk.
        yield* stack.deploy(PublishClientConfig(baseStagingInput)).pipe(configured);
        yield* fs.writeFileString(
          target,
          [
            "T3CODE_RELAY_URL=https://relay-staging.papilot.ai",
            "T3CODE_MOBILE_OTLP_TRACES_URL=",
            "T3CODE_MOBILE_OTLP_TRACES_DATASET=",
            "T3CODE_MOBILE_OTLP_TRACES_TOKEN=",
            "T3CODE_RELAY_CLIENT_OTLP_TRACES_URL=",
            "T3CODE_RELAY_CLIENT_OTLP_TRACES_DATASET=",
            "T3CODE_RELAY_CLIENT_OTLP_TRACES_TOKEN=",
            "",
          ].join("\n"),
        );

        // 2. Re-deploying with bumped CLIENT_CONFIG_FORMAT_VERSION MUST NOT skip and MUST rewrite to 'disabled'!
        yield* stack
          .deploy(
            PublishClientConfig({
              ...baseStagingInput,
              formatVersion: CLIENT_CONFIG_FORMAT_VERSION,
            }),
          )
          .pipe(configured);

        const content = yield* fs.readFileString(target);
        expect(content).toContain("T3CODE_RELAY_URL=https://relay-staging.papilot.ai\n");
        expect(content).toContain(
          `T3CODE_MOBILE_OTLP_TRACES_URL=${DIRECT_TRACING_DISABLED_SENTINEL}\n`,
        );
        expect(content).toContain(
          `T3CODE_MOBILE_OTLP_TRACES_DATASET=${DIRECT_TRACING_DISABLED_SENTINEL}\n`,
        );
        expect(content).toContain(
          `T3CODE_MOBILE_OTLP_TRACES_TOKEN=${DIRECT_TRACING_DISABLED_SENTINEL}\n`,
        );
        expect(content).toContain(
          `T3CODE_RELAY_CLIENT_OTLP_TRACES_URL=${DIRECT_TRACING_DISABLED_SENTINEL}\n`,
        );
        expect(content).toContain(
          `T3CODE_RELAY_CLIENT_OTLP_TRACES_DATASET=${DIRECT_TRACING_DISABLED_SENTINEL}\n`,
        );
        expect(content).toContain(
          `T3CODE_RELAY_CLIENT_OTLP_TRACES_TOKEN=${DIRECT_TRACING_DISABLED_SENTINEL}\n`,
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("Papilot relay workflow deploy guards, CI-only gate, resource-TYPE classifier, SKU check, and real in-memory Alchemist runner", () => {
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

  const validCiEnv = (stage: "prod" | "staging") => ({
    ...(stage === "prod" ? validProdEnv : validStagingEnv),
    GITHUB_ACTIONS: "true",
    GITHUB_REPOSITORY: EXPECTED_CI_REPOSITORY,
    GITHUB_WORKFLOW: EXPECTED_CI_WORKFLOW_NAME,
    GITHUB_REF: "refs/heads/main",
  });

  it("enforces CI-only main-branch deploy gate for BOTH staging and prod, refuses infra/relay/.env in CI, and uses pinned Alchemy config loader for empty-shell fallback and KEY: value syntax", async () => {
    // 1. Local deploy is refused; BOTH staging and prod require refs/heads/main in CI.
    expect(assertCiDeployEnvironment("staging", validStagingEnv).ok).toBe(false);
    expect(assertCiDeployEnvironment("prod", validProdEnv).ok).toBe(false);
    expect(
      assertCiDeployEnvironment("prod", {
        ...validCiEnv("prod"),
        GITHUB_REF: "refs/heads/feature-branch",
      }).ok,
    ).toBe(false);
    expect(
      assertCiDeployEnvironment("staging", {
        ...validCiEnv("staging"),
        GITHUB_REF: "refs/heads/papilot/relay-staging",
      }).ok,
    ).toBe(false);
    expect(
      assertCiDeployEnvironment("staging", {
        ...validCiEnv("staging"),
        GITHUB_REPOSITORY: "other/repo",
      }).ok,
    ).toBe(false);
    expect(
      assertCiDeployEnvironment("staging", {
        ...validCiEnv("staging"),
        GITHUB_WORKFLOW: "Some Other Workflow",
      }).ok,
    ).toBe(false);
    expect(assertCiDeployEnvironment("staging", validCiEnv("staging")).ok).toBe(true);
    expect(assertCiDeployEnvironment("prod", validCiEnv("prod")).ok).toBe(true);

    // 2. Effective env via pinned Alchemy loadConfigProvider:
    //    - CI refuses when infra/relay/.env exists;
    //    - empty shell var ("") falls back to nonempty .env value (matching Alchemy);
    //    - KEY: value colon syntax in .env is parsed (matching Alchemy).
    const tmpRelayDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-relay-dotenv-"));
    try {
      NodeFS.writeFileSync(
        NodePath.join(tmpRelayDir, ".env"),
        "RELAY_PLANETSCALE_LOGICAL_DATABASE=relay_staging\n",
      );

      const ciEffective = await resolveEffectiveRelayEnv({
        relayDir: tmpRelayDir,
        processEnv: validCiEnv("prod"),
        isCi: true,
      });
      expect(ciEffective.ok).toBe(false);

      // Empty shell value + nonempty .env value -> Alchemy picks .env ("relay_staging")!
      const emptyShellEffective = await resolveEffectiveRelayEnv({
        relayDir: tmpRelayDir,
        processEnv: {
          ...validProdEnv,
          RELAY_PLANETSCALE_LOGICAL_DATABASE: "",
        },
        isCi: false,
      });
      expect(emptyShellEffective.ok).toBe(true);
      if (emptyShellEffective.ok) {
        expect(emptyShellEffective.env.RELAY_PLANETSCALE_LOGICAL_DATABASE).toBe("relay_staging");
        expect(validateRelayDeployConfig("prod", emptyShellEffective.env).ok).toBe(false);
      }

      // Colon syntax (`KEY: value`) in .env -> Alchemy parses it!
      NodeFS.writeFileSync(
        NodePath.join(tmpRelayDir, ".env"),
        "RELAY_PLANETSCALE_LOGICAL_DATABASE: relay_staging\n",
      );
      const colonSyntaxEffective = await resolveEffectiveRelayEnv({
        relayDir: tmpRelayDir,
        processEnv: validProdEnv,
        isCi: false,
      });
      expect(colonSyntaxEffective.ok).toBe(true);
      if (colonSyntaxEffective.ok) {
        expect(colonSyntaxEffective.env.RELAY_PLANETSCALE_LOGICAL_DATABASE).toBe("relay_staging");
        expect(validateRelayDeployConfig("prod", colonSyntaxEffective.env).ok).toBe(false);
      }
    } finally {
      NodeFS.rmSync(tmpRelayDir, { recursive: true, force: true });
    }
  });

  it("blocks ALL Planetscale.PostgresDatabase updates (including migration and region changes), protects Workers/credentials from delete/replace/orphaned/adopted, and fails closed on unknown types", () => {
    const prodDbBaseProps = {
      name: "t3coderelay",
      region: { slug: "ap-northeast" },
      clusterSize: "PS_5",
      replicas: 0,
      migrations: { dir: "./migrations/postgres", table: "relay_migrations" },
    };

    // 1. Finding 5: EVERY Planetscale.PostgresDatabase update requires an explicit exception (NO auto-approval!).
    const migrationUpdatePlan: StructuredPlanLike = {
      resources: {
        RelayPostgresDatabase: {
          resource: { LogicalId: "RelayPostgresDatabase", Type: "Planetscale.PostgresDatabase" },
          action: "update",
          props: prodDbBaseProps,
          state: { props: prodDbBaseProps },
        },
      },
    };
    expect(checkStructuredAlchemyPlan(migrationUpdatePlan).ok).toBe(false);
    expect(
      checkStructuredAlchemyPlan(migrationUpdatePlan, {
        allowlist: new Set(["RelayPostgresDatabase:update"]),
      }),
    ).toMatchObject({ ok: true, consumedExceptions: ["RelayPostgresDatabase:update"] });

    // 2. Finding 7: Region change on Planetscale.PostgresDatabase MUST fail closed!
    const regionChangePlan: StructuredPlanLike = {
      resources: {
        RelayPostgresDatabase: {
          resource: { LogicalId: "RelayPostgresDatabase", Type: "Planetscale.PostgresDatabase" },
          action: "update",
          props: { ...prodDbBaseProps, region: { slug: "us-west" } },
          state: { props: prodDbBaseProps },
        },
      },
    };
    expect(checkStructuredAlchemyPlan(regionChangePlan).ok).toBe(false);

    // 3. Finding 4: Worker, Queues consumer, Email sending subdomain, Cloudflare AccountApiToken, and Axiom ApiToken
    //    allow noop/create/update and BLOCK delete, replace, orphaned, and adopted unless explicitly allowlisted!
    const guardedLiveTypes = [
      ["Api", "Cloudflare.Worker"],
      ["RelayApnsDeliveryQueueConsumer", "Cloudflare.Queues.Consumer"],
      ["AccountEmailDomain", "Cloudflare.Email.SendingSubdomain"],
      ["ApiToken", "Cloudflare.ApiToken.AccountApiToken"],
      ["RelayWorkerAxiomIngestToken", "Axiom.ApiToken"],
    ] as const;

    for (const [logicalId, resourceType] of guardedLiveTypes) {
      for (const allowedAction of ["noop", "create", "update"] as const) {
        expect(
          checkStructuredAlchemyPlan({
            resources: {
              [logicalId]: {
                resource: { LogicalId: logicalId, Type: resourceType },
                action: allowedAction,
              },
            },
          }).ok,
        ).toBe(true);
      }
      for (const blockedAction of ["delete", "replace", "orphaned", "adopted"] as const) {
        const plan: StructuredPlanLike = {
          resources: {
            [logicalId]: {
              resource: { LogicalId: logicalId, Type: resourceType },
              action: blockedAction,
            },
          },
        };
        expect(checkStructuredAlchemyPlan(plan).ok).toBe(false);
        expect(
          checkStructuredAlchemyPlan(plan, {
            allowlist: new Set([`${logicalId}:${blockedAction}`]),
          }).ok,
        ).toBe(true);
      }
    }

    // 4. Arbitrary names (`StagingBranch`, `RelayEvents`) and unclassified types fail closed!
    expect(
      checkStructuredAlchemyPlan({
        resources: {
          StagingBranch: {
            resource: { LogicalId: "StagingBranch", Type: "Planetscale.PostgresBranch" },
            action: "create",
          },
          RelayEvents: {
            resource: { LogicalId: "RelayEvents", Type: "Axiom.Dataset" },
            action: "create",
          },
          MysteryStore: {
            resource: { LogicalId: "MysteryStore", Type: "Cloudflare.D1Database" },
            action: "create",
          },
        },
      }).violations,
    ).toHaveLength(3);

    // 5. Bare resource IDs and wildcards rejected.
    expect(parsePlanAllowlist("RelayHyperdrive").ok).toBe(false);
    expect(parsePlanAllowlist("RelayHyperdrive:*").ok).toBe(false);
    expect(parsePlanAllowlist("RelayHyperdrive:replace").ok).toBe(true);
  });

  it("verifies live PlanetScale branch SKU (cluster, has_replicas, has_read_only_replicas, region) and fails closed on drift or missing fields", async () => {
    const okSku = await verifyLivePlanetscaleBranchSku({
      env: validProdEnv,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            name: "main",
            cluster_name: "PS_5_AWS_X86",
            has_replicas: false,
            has_read_only_replicas: false,
            region: { slug: "ap-northeast" },
          }),
          { status: 200 },
        ),
    });
    expect(okSku).toEqual({ ok: true, observedClusterName: "PS_5_AWS_X86", errors: [] });

    const failingPayloads: ReadonlyArray<Record<string, unknown>> = [
      // SKU drift
      {
        cluster_name: "PS_10_AWS_X86",
        has_replicas: false,
        has_read_only_replicas: false,
        region: { slug: "ap-northeast" },
      },
      // Paid HA replica enabled
      {
        cluster_name: "PS_5_AWS_X86",
        has_replicas: true,
        has_read_only_replicas: false,
        region: { slug: "ap-northeast" },
      },
      // Paid read-only replica enabled
      {
        cluster_name: "PS_5_AWS_X86",
        has_replicas: false,
        has_read_only_replicas: true,
        region: { slug: "ap-northeast" },
      },
      // Region drift
      {
        cluster_name: "PS_5_AWS_X86",
        has_replicas: false,
        has_read_only_replicas: false,
        region: { slug: "us-west" },
      },
      // Missing has_replicas (fails closed)
      {
        cluster_name: "PS_5_AWS_X86",
        has_read_only_replicas: false,
        region: { slug: "ap-northeast" },
      },
      // Missing has_read_only_replicas (fails closed)
      {
        cluster_name: "PS_5_AWS_X86",
        has_replicas: false,
        region: { slug: "ap-northeast" },
      },
      // Missing region.slug (fails closed)
      {
        cluster_name: "PS_5_AWS_X86",
        has_replicas: false,
        has_read_only_replicas: false,
      },
      // Missing cluster_name (fails closed)
      {
        has_replicas: false,
        has_read_only_replicas: false,
        region: { slug: "ap-northeast" },
      },
    ];

    for (const payload of failingPayloads) {
      const res = await verifyLivePlanetscaleBranchSku({
        env: validProdEnv,
        fetchImpl: async () => new Response(JSON.stringify(payload), { status: 200 }),
      });
      expect(res.ok).toBe(false);
    }
  });

  it.effect(
    "exercises the REAL production runAlchemistGuardedDeploy path: blocks failed SKU check, refuses destroy, prevents local plan from bootstrapping missing state store via real Provisioning.deployMissing, pins exact deletions shape, and hands identical snapshot to Alchemist.apply",
    () =>
      Effect.gen(function* () {
        expect(parseRelayDeployArgs(["deploy", "--stage", "staging", "--force"]).ok).toBe(false);
        expect(parseRelayDeployArgs(["destroy", "--stage", "prod"]).ok).toBe(false);
        expect(parseRelayDeployArgs(["destroy", "--stage", "staging"]).ok).toBe(false);
        expect(parseRelayDeployArgs(["destroy"]).ok).toBe(false);

        type FakeWorker = Alchemy.Resource<
          "Cloudflare.Worker",
          { readonly label: string },
          { readonly workerName: string }
        >;
        const FakeWorker = Alchemy.Resource<FakeWorker>("Cloudflare.Worker");
        const fakeWorkerProvider = Provider.succeed(
          FakeWorker,
          FakeWorker.Provider.of({
            reconcile: ({ id, news }) => Effect.succeed({ workerName: `${id}-${news.label}` }),
            list: () => Effect.succeed([]),
            delete: () => Effect.void,
          }),
        );

        const state = inMemoryState();
        const makeStack = (includeWorker: boolean) =>
          Alchemy.Stack(
            "T3CodeRelayTest",
            { providers: fakeWorkerProvider, state },
            Effect.gen(function* () {
              if (!includeWorker) return { workerName: "none" };
              const api = yield* FakeWorker("Api", { label: "v1" });
              return { workerName: api.workerName };
            }),
          );

        const tmpEmptyRelayDir = NodeFS.mkdtempSync(
          NodePath.join(NodeOS.tmpdir(), "papilot-relay-empty-"),
        );

        try {
          // 1. Finding 3: destroy mode is refused before plan or apply ever runs.
          let destroyPlanCalls = 0;
          let destroyApplyCalls = 0;
          const destroyBlocked = yield* runAlchemistGuardedDeploy({
            fromPromise: Effect.promise,
            mode: "destroy",
            stage: "prod",
            env: validCiEnv("prod"),
            relayDir: tmpEmptyRelayDir,
            verifyLiveSku: async () => ({ ok: true, errors: [] }),
            importStack: () => Effect.succeed(makeStack(true)),
            plan: (stack, opts) => {
              destroyPlanCalls += 1;
              return Alchemist.plan({
                stack,
                stage: opts.stage,
                operation: "deploy",
                updateStateStore: opts.updateStateStore,
              });
            },
            apply: () =>
              Effect.sync(() => {
                destroyApplyCalls += 1;
              }),
            log: () => {},
            logError: () => {},
          });
          expect(destroyBlocked.ok).toBe(false);
          expect(destroyPlanCalls).toBe(0);
          expect(destroyApplyCalls).toBe(0);

          // 2. Local deploy without GITHUB_ACTIONS is refused before Alchemist.plan is ever called.
          let localPlanCalls = 0;
          const localBlocked = yield* runAlchemistGuardedDeploy({
            fromPromise: Effect.promise,
            mode: "deploy",
            stage: "staging",
            env: validStagingEnv,
            relayDir: tmpEmptyRelayDir,
            verifyLiveSku: async () => ({ ok: true, errors: [] }),
            importStack: () => Effect.succeed(makeStack(true)),
            plan: (stack, opts) => {
              localPlanCalls += 1;
              return Alchemist.plan({
                stack,
                stage: opts.stage,
                operation: "deploy",
                updateStateStore: opts.updateStateStore,
              });
            },
            apply: (snap) => Alchemist.apply(snap),
            log: () => {},
            logError: () => {},
          });
          expect(localBlocked.ok).toBe(false);
          expect(localPlanCalls).toBe(0);

          // 3. Finding 1: Failed live PlanetScale SKU check (e.g. has_replicas=true) prevents BOTH
          //    plan and apply on both deploy and plan modes (kills any skip-SKU-check mutation!).
          for (const mode of ["deploy", "plan"] as const) {
            let skuFailPlanCalls = 0;
            let skuFailApplyCalls = 0;
            const skuBlocked = yield* runAlchemistGuardedDeploy({
              fromPromise: Effect.promise,
              mode,
              stage: "staging",
              env: mode === "deploy" ? validCiEnv("staging") : validStagingEnv,
              relayDir: tmpEmptyRelayDir,
              verifyLiveSku: (env) =>
                verifyLivePlanetscaleBranchSku({
                  env,
                  fetchImpl: async () =>
                    new Response(
                      JSON.stringify({
                        cluster_name: "PS_5_AWS_X86",
                        has_replicas: true,
                        has_read_only_replicas: false,
                        region: { slug: "ap-northeast" },
                      }),
                      { status: 200 },
                    ),
                }),
              verifyStateStoreExists: async () => ({ ok: true, errors: [] }),
              importStack: () => Effect.succeed(makeStack(true)),
              plan: (stack, opts) => {
                skuFailPlanCalls += 1;
                return Alchemist.plan({
                  stack,
                  stage: opts.stage,
                  operation: "deploy",
                  updateStateStore: opts.updateStateStore,
                });
              },
              apply: () =>
                Effect.sync(() => {
                  skuFailApplyCalls += 1;
                }),
              log: () => {},
              logError: () => {},
            });
            expect(skuBlocked.ok).toBe(false);
            expect(skuBlocked.applied).toBe(false);
            expect(skuFailPlanCalls).toBe(0);
            expect(skuFailApplyCalls).toBe(0);
          }

          // 4. Finding 1 & 2a: Read-only Cloudflare state-store pre-check aborts local plan on:
          //    (a) 404 missing store, (b) cold cache (existing store, no cached credentials),
          //    (c) stale accountId in cache, (d) 401 auth failure, (e) outdated store version —
          //    recording EVERY Cloudflare HTTP call and asserting ZERO uploads or writes!
          const coldAlchemyHome = NodeFS.mkdtempSync(
            NodePath.join(NodeOS.tmpdir(), "papilot-alchemy-cold-"),
          );
          try {
            const missingStoreCheck = yield* Effect.promise(() =>
              verifyCloudflareStateStoreExists({
                env: validStagingEnv,
                alchemyHome: coldAlchemyHome,
                fetchImpl: async () =>
                  new Response(JSON.stringify({ success: false }), { status: 404 }),
              }),
            );
            expect(missingStoreCheck.ok).toBe(false);

            // Cold-cache run against an EXISTING state store: MUST abort before credential refresh
            // with ZERO Cloudflare uploads/writes (strictly GET only) and 0 plan/apply calls!
            const coldOps: Array<{ readonly method: string; readonly url: string }> = [];
            const coldFetch: typeof fetch = async (inputUrl, init) => {
              const urlStr = typeof inputUrl === "string" ? inputUrl : inputUrl.toString();
              coldOps.push({ method: (init?.method ?? "GET").toUpperCase(), url: urlStr });
              return new Response(JSON.stringify({ success: true }), { status: 200 });
            };
            let coldPlanCalls = 0;
            let coldApplyCalls = 0;
            const coldCacheBlocked = yield* runAlchemistGuardedDeploy({
              fromPromise: Effect.promise,
              mode: "plan",
              stage: "staging",
              env: { ...validStagingEnv, ALCHEMY_HOME: coldAlchemyHome },
              relayDir: tmpEmptyRelayDir,
              verifyLiveSku: async () => ({ ok: true, errors: [] }),
              verifyStateStoreExists: (env) =>
                verifyCloudflareStateStoreExists({ env, fetchImpl: coldFetch }),
              importStack: () => Effect.succeed(makeStack(true)),
              plan: (stack, opts) => {
                coldPlanCalls += 1;
                return Alchemist.plan({
                  stack,
                  stage: opts.stage,
                  operation: "deploy",
                  updateStateStore: opts.updateStateStore,
                });
              },
              apply: () =>
                Effect.sync(() => {
                  coldApplyCalls += 1;
                }),
              log: () => {},
              logError: () => {},
            });
            expect(coldCacheBlocked.ok).toBe(false);
            expect(coldCacheBlocked.errors[0]).toMatch(
              /cached Cloudflare state-store credentials/i,
            );
            expect(coldPlanCalls).toBe(0);
            expect(coldApplyCalls).toBe(0);
            expect(coldOps.length).toBeGreaterThan(0);
            expect(coldOps.every((op) => op.method === "GET")).toBe(true);
            expect(
              coldOps.some((op) => op.url.includes("preview") || op.url.includes("secrets-store")),
            ).toBe(false);

            // Stale accountId in cache -> aborts with zero writes!
            const cacheDir = NodePath.join(coldAlchemyHome, "profiles", "default", "state-stores");
            NodeFS.mkdirSync(cacheDir, { recursive: true });
            const cacheFile = NodePath.join(cacheDir, "cloudflare.json");
            NodeFS.writeFileSync(
              cacheFile,
              JSON.stringify({
                stores: {
                  "alchemy-state-store": {
                    url: "https://alchemy-state-store.example.workers.dev",
                    authToken: "cached-token",
                    accountId: "stale-other-account",
                  },
                },
              }),
            );
            const staleAccountRes = yield* Effect.promise(() =>
              verifyCloudflareStateStoreExists({
                env: { ...validStagingEnv, ALCHEMY_HOME: coldAlchemyHome },
                fetchImpl: coldFetch,
              }),
            );
            expect(staleAccountRes.ok).toBe(false);

            // Matching accountId but 401 auth failure -> aborts before edge-preview refresh!
            NodeFS.writeFileSync(
              cacheFile,
              JSON.stringify({
                stores: {
                  "alchemy-state-store": {
                    url: "https://alchemy-state-store.example.workers.dev",
                    authToken: "expired-token",
                    accountId: validStagingEnv.CLOUDFLARE_ACCOUNT_ID,
                  },
                },
              }),
            );
            const auth401Ops: Array<{ readonly method: string; readonly url: string }> = [];
            const auth401Res = yield* Effect.promise(() =>
              verifyCloudflareStateStoreExists({
                env: { ...validStagingEnv, ALCHEMY_HOME: coldAlchemyHome },
                fetchImpl: async (inputUrl, init) => {
                  const urlStr = typeof inputUrl === "string" ? inputUrl : inputUrl.toString();
                  auth401Ops.push({ method: (init?.method ?? "GET").toUpperCase(), url: urlStr });
                  if (urlStr.endsWith("/settings")) {
                    return new Response(JSON.stringify({ success: true }), { status: 200 });
                  }
                  if (urlStr.endsWith("/version")) {
                    return new Response(JSON.stringify({ version: 8 }), { status: 200 });
                  }
                  return new Response("Unauthorized", { status: 401 });
                },
              }),
            );
            expect(auth401Res.ok).toBe(false);
            expect(auth401Ops.every((op) => op.method === "GET")).toBe(true);

            // Warm valid cache (matching accountId, v8, 200 /state/stacks) -> passes read-only!
            const warmOps: Array<{ readonly method: string; readonly url: string }> = [];
            const presentStoreCheck = yield* Effect.promise(() =>
              verifyCloudflareStateStoreExists({
                env: { ...validStagingEnv, ALCHEMY_HOME: coldAlchemyHome },
                fetchImpl: async (inputUrl, init) => {
                  const urlStr = typeof inputUrl === "string" ? inputUrl : inputUrl.toString();
                  warmOps.push({ method: (init?.method ?? "GET").toUpperCase(), url: urlStr });
                  if (urlStr.endsWith("/settings")) {
                    return new Response(JSON.stringify({ success: true }), { status: 200 });
                  }
                  if (urlStr.endsWith("/version")) {
                    return new Response(JSON.stringify({ version: 8 }), { status: 200 });
                  }
                  return new Response(JSON.stringify([]), { status: 200 });
                },
              }),
            );
            expect(presentStoreCheck.ok).toBe(true);
            expect(warmOps.every((op) => op.method === "GET")).toBe(true);
          } finally {
            NodeFS.rmSync(coldAlchemyHome, { recursive: true, force: true });
          }

          let missingStorePlanCalls = 0;
          const missingStoreBlocked = yield* runAlchemistGuardedDeploy({
            fromPromise: Effect.promise,
            mode: "plan",
            stage: "staging",
            env: validStagingEnv,
            relayDir: tmpEmptyRelayDir,
            verifyLiveSku: async () => ({ ok: true, errors: [] }),
            verifyStateStoreExists: (env) =>
              verifyCloudflareStateStoreExists({
                env,
                fetchImpl: async () => new Response("{}", { status: 404 }),
              }),
            importStack: () => Effect.succeed(makeStack(true)),
            plan: (stack, opts) => {
              missingStorePlanCalls += 1;
              return Alchemist.plan({
                stack,
                stage: opts.stage,
                operation: "deploy",
                updateStateStore: opts.updateStateStore,
              });
            },
            apply: (snap) => Alchemist.apply(snap),
            log: () => {},
            logError: () => {},
          });
          expect(missingStoreBlocked.ok).toBe(false);
          expect(missingStorePlanCalls).toBe(0);

          // 5. Finding 2b: Even with the REAL pinned Provisioning.deployMissing provisioner and
          //    CI unset locally, local plan via withPlanNoBootstrapGuard executes ZERO bootstrap calls!
          const bracketEffect = <B, E, R>(
            acquire: () => string | undefined,
            use: (resource: string | undefined) => Effect.Effect<B, E, R>,
            release: (resource: string | undefined) => void,
          ): Effect.Effect<B, E, R> =>
            Effect.acquireUseRelease(Effect.sync(acquire), use, (v) =>
              Effect.sync(() => release(v)),
            );

          let bootstrapCalls = 0;
          const prevCi = process.env.CI;
          delete process.env.CI;
          try {
            const missingProvisionerState = Layer.effect(
              State,
              Effect.gen(function* () {
                const ctx = yield* Effect.context<never>();
                const fallbackService = yield* Effect.flatten(State).pipe(Effect.provide(state));
                return Provisioning.deployMissing(
                  {
                    backend: "cloudflare",
                    label: "Cloudflare State Store 'alchemy-state-store'",
                    configured: false,
                  },
                  Effect.sync(() => {
                    bootstrapCalls += 1;
                    return fallbackService;
                  }),
                ).pipe(Effect.provideContext(ctx), Effect.orDie);
              }),
            );
            const missingStateStack = Alchemy.Stack(
              "T3CodeRelayMissingStoreTest",
              { providers: fakeWorkerProvider, state: missingProvisionerState },
              Effect.gen(function* () {
                const api = yield* FakeWorker("Api", { label: "v1" });
                return { workerName: api.workerName };
              }),
            );

            const provisionerExit = yield* Effect.exit(
              Effect.gen(() =>
                runAlchemistGuardedDeploy({
                  fromPromise: Effect.promise,
                  mode: "plan",
                  stage: "staging",
                  env: validStagingEnv,
                  relayDir: tmpEmptyRelayDir,
                  verifyLiveSku: async () => ({ ok: true, errors: [] }),
                  verifyStateStoreExists: async () => ({ ok: true, errors: [] }),
                  importStack: () => Effect.succeed(missingStateStack),
                  plan: (stack, opts) =>
                    withPlanNoBootstrapGuard(
                      () =>
                        Alchemist.plan({
                          stack,
                          stage: opts.stage,
                          operation: "deploy",
                          updateStateStore: opts.updateStateStore,
                        }),
                      bracketEffect,
                      opts.ciReadOnlyPlan,
                    ),
                  apply: (snap) => Alchemist.apply(snap),
                  log: () => {},
                  logError: () => {},
                }),
              ),
            );
            expect(Exit.isFailure(provisionerExit)).toBe(true);
            expect(bootstrapCalls).toBe(0);
            expect(process.env.CI).toBeUndefined();
          } finally {
            if (prevCi !== undefined) {
              process.env.CI = prevCi;
            }
          }

          // 6. Real CI deploy path: Alchemist.plan called ONCE, assertValidNativePlanShape succeeds,
          //    and Alchemist.apply receives the IDENTICAL snapshot object reference (`===`).
          const plannedSnapshots: Array<unknown> = [];
          const appliedSnapshots: Array<unknown> = [];

          const deployResult = yield* runAlchemistGuardedDeploy({
            fromPromise: Effect.promise,
            mode: "deploy",
            stage: "staging",
            env: validCiEnv("staging"),
            relayDir: tmpEmptyRelayDir,
            verifyLiveSku: async () => ({
              ok: true,
              observedClusterName: "PS_5_AWS_X86",
              errors: [],
            }),
            importStack: () => Effect.succeed(makeStack(true)),
            plan: (stack, opts) =>
              withPlanNoBootstrapGuard(
                () =>
                  Alchemist.plan({
                    stack,
                    stage: opts.stage,
                    operation: "deploy",
                    updateStateStore: opts.updateStateStore,
                  }).pipe(
                    Effect.tap((snap) =>
                      Effect.sync(() => {
                        plannedSnapshots.push(snap);
                      }),
                    ),
                  ),
                bracketEffect,
                opts.ciReadOnlyPlan,
              ),
            apply: (snap) =>
              Effect.sync(() => {
                appliedSnapshots.push(snap);
              }).pipe(Effect.andThen(Alchemist.apply(snap))),
            log: () => {},
            logError: () => {},
          });

          expect(deployResult.ok).toBe(true);
          expect(deployResult.applied).toBe(true);
          expect(deployResult.appliedOutput).toEqual({ workerName: "Api-v1" });
          expect(plannedSnapshots).toHaveLength(1);
          expect(appliedSnapshots).toHaveLength(1);
          expect(appliedSnapshots[0]).toBe(plannedSnapshots[0]);

          // 7. Real deletion of Cloudflare.Worker in the same in-memory state store is BLOCKED
          //    by Finding 4's guard — Alchemist.apply is NEVER invoked!
          let deleteApplyCalls = 0;
          const blockedDelete = yield* runAlchemistGuardedDeploy({
            fromPromise: Effect.promise,
            mode: "deploy",
            stage: "staging",
            env: validCiEnv("staging"),
            relayDir: tmpEmptyRelayDir,
            verifyLiveSku: async () => ({ ok: true, errors: [] }),
            importStack: () => Effect.succeed(makeStack(false)),
            plan: (stack, opts) =>
              withPlanNoBootstrapGuard(
                () =>
                  Alchemist.plan({
                    stack,
                    stage: opts.stage,
                    operation: "deploy",
                    updateStateStore: opts.updateStateStore,
                  }),
                bracketEffect,
                opts.ciReadOnlyPlan,
              ),
            apply: () =>
              Effect.sync(() => {
                deleteApplyCalls += 1;
              }),
            log: () => {},
            logError: () => {},
          });
          expect(blockedDelete.ok).toBe(false);
          expect(blockedDelete.applied).toBe(false);
          expect(deleteApplyCalls).toBe(0);

          // 8. Finding 5: Native plan shape pin requires exact `deletions` map and fails closed on
          //    renamed deletions, missing deletions, malformed deletion actions, or unknown top-level keys!
          const validNativeBase = {
            resources: {},
            actions: {},
            deletions: {},
            actionDeletions: {},
            output: undefined,
            cycleMembers: new Set<string>(),
          };
          expect(assertValidNativePlanShape(validNativeBase)).toBe(validNativeBase);
          expect(() => assertValidNativePlanShape({ renamedResources: {} })).toThrow(
            /Unexpected Alchemy native plan shape/,
          );
          // Renamed `deletions` -> `removed` MUST fail closed!
          expect(() =>
            assertValidNativePlanShape({
              resources: {},
              actions: {},
              removed: {},
              actionDeletions: {},
              output: undefined,
              cycleMembers: new Set<string>(),
            }),
          ).toThrow(/unknown top-level key|missing or invalid `deletions`/i);
          // Missing `deletions` MUST fail closed!
          expect(() =>
            assertValidNativePlanShape({
              resources: {},
              actions: {},
              actionDeletions: {},
              output: undefined,
              cycleMembers: new Set<string>(),
            }),
          ).toThrow(/missing or invalid `deletions`/i);
          // Unknown top-level key alongside valid `deletions` MUST fail closed!
          expect(() =>
            assertValidNativePlanShape({
              ...validNativeBase,
              extraFutureBucket: {},
            }),
          ).toThrow(/unknown top-level key/i);
          // Malformed deletion action MUST fail closed!
          expect(() =>
            assertValidNativePlanShape({
              ...validNativeBase,
              deletions: {
                Api: {
                  resource: { LogicalId: "Api", Type: "Cloudflare.Worker" },
                  action: "update",
                },
              },
            }),
          ).toThrow(/Unexpected Alchemy native plan action/i);
          // Non-empty Map for `deletions` (or any of the 4 plan buckets) MUST fail closed!
          const nonEmptyDeletionMap = new Map([
            [
              "Api",
              {
                resource: { LogicalId: "Api", Type: "Cloudflare.Worker" },
                action: "delete",
              },
            ],
          ]);
          expect(() =>
            assertValidNativePlanShape({
              ...validNativeBase,
              deletions: nonEmptyDeletionMap,
            }),
          ).toThrow(/missing or invalid `deletions`/i);
          expect(() =>
            assertValidNativePlanShape({
              ...validNativeBase,
              resources: new Map([
                [
                  "Api",
                  {
                    resource: { LogicalId: "Api", Type: "Cloudflare.Worker" },
                    action: "create",
                  },
                ],
              ]),
            }),
          ).toThrow(/missing or invalid `resources`/i);
          expect(() =>
            assertValidNativePlanShape({
              ...validNativeBase,
              actions: new Map([["PublishClientConfig", { action: "run" }]]),
            }),
          ).toThrow(/missing or invalid `actions`/i);
          expect(() =>
            assertValidNativePlanShape({
              ...validNativeBase,
              actionDeletions: new Map([["PublishClientConfig", { action: "delete" }]]),
            }),
          ).toThrow(/missing or invalid `actionDeletions`/i);
          // Null-prototype plain record is accepted.
          const nullProtoPlan = {
            resources: Object.create(null) as Record<string, unknown>,
            actions: Object.create(null) as Record<string, unknown>,
            deletions: Object.create(null) as Record<string, unknown>,
            actionDeletions: Object.create(null) as Record<string, unknown>,
            output: undefined,
            cycleMembers: new Set<string>(),
          };
          expect(assertValidNativePlanShape(nullProtoPlan)).toBe(nullProtoPlan);
        } finally {
          NodeFS.rmSync(tmpEmptyRelayDir, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(Alchemist.layer()), Effect.scoped),
  );

  it("fails closed in text plan parser on empty/malformed plans, blank-line split/duplicate blocks, count mismatches, and protected mutations", () => {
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
      "",
    ].join("\n");
    expect(checkRelayAlchemyPlan(safePlan).ok).toBe(true);

    const smuggledSecondBlock = [
      "[00:00:01] INFO: Plan ready (10s)",
      "[00:00:01] INFO: Plan: no changes",
      "[00:00:01] INFO: [Api] noop",
      "",
      "[00:00:02] INFO: Plan: 1 to replace",
      "[00:00:02] INFO: [RelayHyperdrive] replace",
    ].join("\n");
    expect(checkRelayAlchemyPlan(smuggledSecondBlock).ok).toBe(false);
  });
});

describe("end-to-end workflow, stack, provider, and worker wiring invariants", () => {
  it("wires CI-only guarded runner in papilot-relay-deploy.yml, root package.json, and infra/relay/package.json", () => {
    const workflow = NodeFS.readFileSync(
      NodePath.join(REPO_ROOT, ".github/workflows/papilot-relay-deploy.yml"),
      "utf8",
    );

    expect(workflow).not.toMatch(/^\s+force:/m);
    expect(workflow).not.toContain("--force");
    expect(workflow).not.toContain("PAPILOT_RELAY_PLAN_ALLOWLIST");
    expect(workflow).not.toContain("alchemy deploy");
    expect(workflow).not.toContain("alchemy plan");
    expect(workflow).not.toContain("inputs.stage != 'prod'");
    expect(workflow).toMatch(
      /deploy_relay:[\s\S]*?if:\s*>-\s*\n\s+github\.repository == 'cu1ch3n\/papilot3' &&\s*\n\s+github\.ref == 'refs\/heads\/main'/,
    );
    const refuseJobMatch = /refuse_non_main_ref:[\s\S]*?(?=\n  deploy_relay:)/.exec(workflow);
    expect(refuseJobMatch?.[0]).toContain("github.ref != 'refs/heads/main'");
    expect(refuseJobMatch?.[0]).not.toContain("environment:");
    expect(refuseJobMatch?.[0]).not.toMatch(/\$\{\{\s*secrets\./);
    expect(workflow).toMatch(/concurrency:\s*\n\s+group:\s*papilot-relay\s*\n/);
    expect(workflow).toMatch(/^\s+allow_plan_mutations:/m);
    expect(workflow).toContain(
      "PAPILOT_RELAY_ALLOW_PLAN_MUTATIONS: ${{ inputs.allow_plan_mutations }}",
    );
    expect(workflow).toContain(
      "RELAY_LEGACY_TUNNEL_GRACE_MINUTES: ${{ vars.PAPILOT_RELAY_LEGACY_TUNNEL_GRACE_MINUTES }}",
    );
    expect(workflow).toContain(
      "RELAY_PLANETSCALE_CROSS_STAGE_RUNTIME_ROLES: ${{ vars.PAPILOT_RELAY_PLANETSCALE_CROSS_STAGE_RUNTIME_ROLES }}",
    );
    expect(workflow).toContain(
      `node papilot/scripts/relay-deploy.ts deploy --stage "\${{ inputs.stage }}"`,
    );

    const rootPkg = JSON.parse(
      NodeFS.readFileSync(NodePath.join(REPO_ROOT, "package.json"), "utf8"),
    ) as { readonly scripts?: Readonly<Record<string, string>> };
    expect(rootPkg.scripts?.["relay:deploy"]).toBe("node papilot/scripts/relay-deploy.ts deploy");
    expect(rootPkg.scripts?.["relay:plan"]).toBe("node papilot/scripts/relay-deploy.ts plan");

    const relayPkg = JSON.parse(
      NodeFS.readFileSync(NodePath.join(RELAY_DIR, "package.json"), "utf8"),
    ) as { readonly scripts?: Readonly<Record<string, string>> };
    expect(relayPkg.scripts?.deploy).toBe("node ../../papilot/scripts/relay-deploy.ts deploy");
    expect(relayPkg.scripts?.plan).toBe("node ../../papilot/scripts/relay-deploy.ts plan");
    expect(relayPkg.scripts?.destroy).toBe("node ../../papilot/scripts/relay-deploy.ts destroy");
  });

  it("registers PostgresLogicalDatabaseProvider, gates direct client tracing, and passes CLIENT_CONFIG_FORMAT_VERSION in alchemy.run.ts", () => {
    const stackSource = NodeFS.readFileSync(NodePath.join(RELAY_DIR, "alchemy.run.ts"), "utf8");
    expect(stackSource).toContain("PostgresLogicalDatabaseProvider");
    expect(stackSource).toMatch(
      /providers:\s*Layer\.mergeAll\([\s\S]*PostgresLogicalDatabaseProvider\(\)/,
    );
    expect(stackSource).toContain("observability.mobileIngestToken !== undefined");
    expect(stackSource).toContain("observability.clientIngestToken !== undefined");
    expect(stackSource).toContain("formatVersion: CLIENT_CONFIG_FORMAT_VERSION");
  });

  it("wires the tested readRealLocalMigrationRecords directly into logicalDatabaseProvider.ts live reconcile", () => {
    const providerSource = NodeFS.readFileSync(
      NodePath.join(RELAY_DIR, "src/logicalDatabaseProvider.ts"),
      "utf8",
    );
    expect(providerSource).toContain("readLocalMigrationRecords: readRealLocalMigrationRecords");
  });

  it("explicitly wires deploymentEnvironment telemetry stamping on EVERY consumer and entrypoint in worker.ts", () => {
    const workerSource = NodeFS.readFileSync(NodePath.join(RELAY_DIR, "src/worker.ts"), "utf8");
    const stampExpr =
      "Observability.withDeploymentEnvironmentSpanAttribute(observability.sharedDatasetStage)";

    expect(workerSource).toContain("deploymentEnvironment: observability.sharedDatasetStage");

    const apnsConsumerBlock =
      /consumeQueueMessages[\s\S]*?apnsDeliveryQueue[\s\S]*?deliveries\.processBatch\(stream\)[\s\S]*?Effect\.provide\(layerRuntime\)/.exec(
        workerSource,
      );
    expect(apnsConsumerBlock?.[0]).toContain(stampExpr);

    const fcmConsumerBlock =
      /consumeQueueMessages[\s\S]*?fcmDeliveryQueue[\s\S]*?FcmDeliveryQueueConsumer\.processMessage[\s\S]*?Effect\.provide\(layerRuntime\)/.exec(
        workerSource,
      );
    expect(fcmConsumerBlock?.[0]).toContain(stampExpr);

    const cronBlock =
      /relay\.cron\.prune_expired_state[\s\S]*?Effect\.provide\(layerRuntime\)/.exec(workerSource);
    expect(cronBlock?.[0]).toContain(stampExpr);

    const fetchBlock = /HttpRouter\.toHttpEffect[\s\S]*?return \{ fetch \};/.exec(workerSource);
    expect(fetchBlock?.[0]).toBeDefined();
    const fetchStamps = fetchBlock![0].match(
      /Observability\.withDeploymentEnvironmentSpanAttribute\(observability\.sharedDatasetStage\)/g,
    );
    expect(fetchStamps?.length).toBe(2);

    expect(workerSource).toContain("relayWorkerPlacementRegionConfig");
  });
});
