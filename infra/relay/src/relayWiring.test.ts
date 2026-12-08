// @effect-diagnostics nodeBuiltinImport:off unsafeEffectTypeAssertion:off anyUnknownInErrorContext:off - test suite checks real workflow/source wiring, Alchemy stack registration, real migrations directory, and local PG17 integration.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as Alchemy from "alchemy";
import * as Output from "alchemy/Output";
import { inMemoryState } from "alchemy/State";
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
  RESOURCE_TYPE_CLASSIFICATION,
  checkRelayAlchemyPlan,
  checkStructuredAlchemyPlan,
  isMigrationOnlyPostgresDatabaseUpdate,
  parsePlanAllowlist,
  validateRelayDeployConfig,
  type StructuredPlanLike,
  type StructuredPlanResourceNode,
} from "../../../papilot/scripts/relay-deploy-guards.ts";
import {
  executeGuardedRelayRun,
  parseRelayDeployArgs,
} from "../../../papilot/scripts/relay-deploy.ts";
import { DIRECT_TRACING_DISABLED_SENTINEL, PublishClientConfig } from "./clientConfig.ts";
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
    "wires Papilot branchless staging migration resource, CONNECT isolation, and 5-slot Hyperdrive budget",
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

  it.effect("rejects staging targeting prod database name 'postgres' in db.ts wiring", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(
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
    }),
  );

  it.effect(
    "wires Papilot prod PS_5, default local bouncer, 10-slot Hyperdrive, and CONNECT grant resource",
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

        for (const resource of Object.values(prod.resources)) {
          expect(RESOURCE_TYPE_CLASSIFICATION[resource.Type]).toBeDefined();
        }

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
      }),
  );
});

describe("logicalDatabase migration gating, advisory locking, and strictly scoped CONNECT isolation", () => {
  it("extracts bare Postgres role name from PlanetScale pooled username", () => {
    expect(extractPostgresRoleName("pscale_api_p2eq7z23l2yl.zn0h44igy2rw")).toBe(
      "pscale_api_p2eq7z23l2yl",
    );
  });

  it("builds idempotent CONNECT grants strictly scoped to the stage's own database, revoking extra roles and optionally enabling connections", () => {
    const statements = buildConnectGrantStatements({
      targetDatabase: "relay_staging",
      runtimeRoleName: "pscale_api_stg",
      extraRolesToRevoke: ["postgres", "pscale_api_stg", "pscale_api_prod", "pscale_api_prod"],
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

  it("creates new DB with ALLOW_CONNECTIONS false, revokes extra explicit grants, commits ACLs + ALLOW_CONNECTIONS true BEFORE migrating, and rolls back leaving DB unconnectable on grant error", async () => {
    // Part A: Grant fails -> ROLLBACK, ALLOW_CONNECTIONS true is NEVER executed, advisory lock unlocked.
    const failedGrantLog: Array<string> = [];
    await expect(
      reconcileLogicalDatabase({
        stage: "staging",
        targetDatabase: "relay_staging",
        runtimeRoleUsername: "pscale_api_stg.branch",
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

    // Part B: Pre-existing prod grant is revoked, ALLOW_CONNECTIONS true commits BEFORE failed migration, never touches postgres.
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
          return { rows: [{ rolname: "postgres" }, { rolname: "pscale_api_prod" }] as never };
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

    expect(adminLog[0]).toBe(`SELECT pg_advisory_lock(${LOGICAL_DB_ADVISORY_LOCK_KEY})`);
    expect(adminLog[adminLog.length - 1]).toBe(
      `SELECT pg_advisory_unlock(${LOGICAL_DB_ADVISORY_LOCK_KEY})`,
    );

    const createIdx = events.indexOf(
      `admin:CREATE DATABASE "relay_staging" ALLOW_CONNECTIONS false`,
    );
    const beginIdx = events.indexOf("admin:BEGIN");
    const revokePublicIdx = events.indexOf(
      `admin:REVOKE CONNECT ON DATABASE "relay_staging" FROM PUBLIC`,
    );
    const revokeProdIdx = events.indexOf(
      `admin:REVOKE CONNECT ON DATABASE "relay_staging" FROM "pscale_api_prod"`,
    );
    const grantRoleIdx = events.indexOf(
      `admin:GRANT CONNECT ON DATABASE "relay_staging" TO "pscale_api_stg"`,
    );
    const allowConnIdx = events.indexOf(
      `admin:ALTER DATABASE "relay_staging" ALLOW_CONNECTIONS true`,
    );
    const commitIdx = events.indexOf("admin:COMMIT");
    const migrateIdx = events.indexOf("applyMigrations:start");

    expect(createIdx).toBeGreaterThan(0);
    expect(beginIdx).toBeGreaterThan(createIdx);
    expect(revokePublicIdx).toBeGreaterThan(beginIdx);
    expect(revokeProdIdx).toBeGreaterThan(revokePublicIdx);
    expect(grantRoleIdx).toBeGreaterThan(revokeProdIdx);
    expect(allowConnIdx).toBeGreaterThan(grantRoleIdx);
    expect(commitIdx).toBeGreaterThan(allowConnIdx);
    expect(migrateIdx).toBeGreaterThan(commitIdx);

    for (const sql of adminLog) {
      expect(sql).not.toMatch(/ON DATABASE\s+"postgres"/i);
      expect(sql).not.toMatch(/CREATE DATABASE\s+"postgres"/i);
    }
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

    // 3. Bidirectional check: applied migration missing locally -> MUST throw (never silently skip!).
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

    // 4. Wrong current_database() -> aborts before running migrations.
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

  it("leaves a newly created DB unconnectable on grant failure, strips pre-granted cross-stage roles, and rejects removed applied migrations against real PG", async () => {
    const admin = await openPgClient("postgres", "postgres");
    try {
      // Finding 1: Grant failure on brand-new relay_staging leaves ALLOW_CONNECTIONS=false.
      await expect(
        reconcileLogicalDatabase({
          stage: "staging",
          targetDatabase: "relay_staging",
          runtimeRoleUsername: "pscale_api_missing_role.branch",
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

      // Retry with valid staging role -> atomically sets ACLs + ALLOW_CONNECTIONS=true.
      await reconcileLogicalDatabase({
        stage: "staging",
        targetDatabase: "relay_staging",
        runtimeRoleUsername: "pscale_api_stg.branch",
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

      // Finding 4: Pre-granted explicit cross-stage role on relay_staging is revoked without touching postgres.
      await admin.query(`GRANT CONNECT ON DATABASE "relay_staging" TO "pscale_api_prod"`);
      const leakedConn = await openPgClient("relay_staging", "pscale_api_prod");
      await leakedConn.end();

      await reconcileLogicalDatabase({
        stage: "staging",
        targetDatabase: "relay_staging",
        runtimeRoleUsername: "pscale_api_stg.branch",
        adminClient: admin,
        withTargetClient: async () => {
          throw new Error("unexpected target client without migrationsDir");
        },
      });

      await expect(openPgClient("relay_staging", "pscale_api_prod")).rejects.toThrow(
        /permission denied for database "relay_staging"/i,
      );
      // Prod role still connects to postgres (staging never altered postgres ACLs).
      const prodOnProd = await openPgClient("postgres", "pscale_api_prod");
      await prodOnProd.end();

      // Finding 5: Bidirectional migration gate fails on real PG when DB has [a, b] and local only has [a].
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
      }),
  );

  const { test: providerTest } = Test.make({
    providers: Layer.empty,
    state: inMemoryState(),
  });

  providerTest.provider(
    "PublishClientConfig writes explicit 'disabled' sentinel for direct OTLP tracing vars on shared-dataset staging",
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
        expect(content).not.toContain("old-tok");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("Papilot relay workflow deploy guards, resource-TYPE classifier, and single-snapshot runner", () => {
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

  it("classifies mutations strictly by provider resource TYPE, fails closed on unknown types, allows migration-only prod DB updates, and requires exact LogicalId:action exceptions", () => {
    const prodDbBaseProps = {
      name: "t3coderelay",
      region: { slug: "ap-northeast" },
      clusterSize: "PS_5",
      replicas: 0,
      migrations: { dir: "./migrations/postgres", table: "relay_migrations" },
    };

    // 1. Future arbitrary names (`StagingBranch`, `RelayEvents`) are blocked strictly by resource.Type!
    const arbitraryBilledPlan: StructuredPlanLike = {
      resources: {
        StagingBranch: {
          resource: { LogicalId: "StagingBranch", Type: "Planetscale.PostgresBranch" },
          action: "create",
        },
        RelayEvents: {
          resource: { LogicalId: "RelayEvents", Type: "Axiom.Dataset" },
          action: "create",
        },
      },
    };
    const billedResult = checkStructuredAlchemyPlan(arbitraryBilledPlan);
    expect(billedResult.ok).toBe(false);
    expect(billedResult.violations).toHaveLength(2);

    // 2. Unclassified/unknown resource type MUST fail closed on mutation!
    const unknownTypePlan: StructuredPlanLike = {
      resources: {
        MysteryStore: {
          resource: { LogicalId: "MysteryStore", Type: "Cloudflare.D1Database" },
          action: "create",
        },
      },
    };
    const unknownResult = checkStructuredAlchemyPlan(unknownTypePlan);
    expect(unknownResult.ok).toBe(false);
    expect(unknownResult.violations[0]).toMatch(/Unclassified resource type/);

    // 3. Routine-mutable types + migration-only Planetscale.PostgresDatabase update pass WITHOUT exceptions!
    const migrationOnlyDbNode: StructuredPlanResourceNode = {
      resource: { LogicalId: "RelayPostgresDatabase", Type: "Planetscale.PostgresDatabase" },
      action: "update",
      props: {
        ...prodDbBaseProps,
        migrations: { dir: "./migrations/postgres", table: "relay_migrations" },
      },
      state: { props: prodDbBaseProps },
    };
    expect(isMigrationOnlyPostgresDatabaseUpdate(migrationOnlyDbNode)).toBe(true);

    const routinePlan: StructuredPlanLike = {
      resources: {
        RelayPostgresDatabase: migrationOnlyDbNode,
        RelayHyperdrive: {
          resource: { LogicalId: "RelayHyperdrive", Type: "Cloudflare.Hyperdrive" },
          action: "update",
        },
        Api: {
          resource: { LogicalId: "Api", Type: "Cloudflare.Worker" },
          action: "update",
        },
        RelayRecentSpansView: {
          resource: { LogicalId: "RelayRecentSpansView", Type: "Axiom.View" },
          action: "update",
        },
      },
      deletions: {
        RelayMobileAxiomIngestToken: {
          resource: { LogicalId: "RelayMobileAxiomIngestToken", Type: "Axiom.ApiToken" },
          action: "delete",
        },
      },
    };
    const routineResult = checkStructuredAlchemyPlan(routinePlan);
    expect(routineResult.ok).toBe(true);
    expect(routineResult.migrationOnlyDatabaseUpdates).toEqual(["RelayPostgresDatabase"]);
    expect(routineResult.consumedExceptions).toEqual([]);

    // 4. Non-migration DB update (clusterSize resize) is BLOCKED even though action is "update"!
    const resizeDbNode: StructuredPlanResourceNode = {
      resource: { LogicalId: "RelayPostgresDatabase", Type: "Planetscale.PostgresDatabase" },
      action: "update",
      props: { ...prodDbBaseProps, clusterSize: "PS_10" },
      state: { props: prodDbBaseProps },
    };
    expect(isMigrationOnlyPostgresDatabaseUpdate(resizeDbNode)).toBe(false);
    expect(
      checkStructuredAlchemyPlan({ resources: { RelayPostgresDatabase: resizeDbNode } }).ok,
    ).toBe(false);

    // 5. Destructive action on guarded type is blocked unless exact LogicalId:action pair is supplied.
    const replaceHyperdrivePlan: StructuredPlanLike = {
      resources: {
        RelayHyperdrive: {
          resource: { LogicalId: "RelayHyperdrive", Type: "Cloudflare.Hyperdrive" },
          action: "replace",
        },
      },
    };
    expect(checkStructuredAlchemyPlan(replaceHyperdrivePlan).ok).toBe(false);

    // Bare resource ID without :action MUST be rejected!
    expect(parsePlanAllowlist("RelayHyperdrive").ok).toBe(false);
    expect(parsePlanAllowlist("RelayHyperdrive:*").ok).toBe(false);
    expect(
      checkStructuredAlchemyPlan(replaceHyperdrivePlan, {
        allowlist: new Set(["RelayHyperdrive"]),
      }).ok,
    ).toBe(false);

    // Exact LogicalId:action pair passes and records consumedExceptions.
    const parsedAllow = parsePlanAllowlist("RelayHyperdrive:replace");
    expect(parsedAllow.ok).toBe(true);
    const allowedResult = checkStructuredAlchemyPlan(replaceHyperdrivePlan, {
      allowlist: parsedAllow.ok ? parsedAllow.allowlist : new Set(),
    });
    expect(allowedResult.ok).toBe(true);
    expect(allowedResult.consumedExceptions).toEqual(["RelayHyperdrive:replace"]);
  });

  it("executes guarded single-snapshot plan -> guard -> apply with zero re-plan and rejects --force", async () => {
    expect(parseRelayDeployArgs(["deploy", "--stage", "staging", "--force"]).ok).toBe(false);
    expect(parseRelayDeployArgs(["deploy", "--stage", "staging", "-f"]).ok).toBe(false);
    expect(parseRelayDeployArgs(["deploy", "--stage", "staging", "--unknown"]).ok).toBe(false);
    expect(parseRelayDeployArgs(["deploy", "--stage", "staging"])).toEqual({
      ok: true,
      args: { mode: "deploy", stage: "staging", allowRaw: undefined },
    });

    // Guard pass -> applyPlan receives the EXACT same snapshot instance computed by computePlan (called once).
    const snapshot = {
      native: {
        resources: {
          Api: {
            resource: { LogicalId: "Api", Type: "Cloudflare.Worker" },
            action: "update" as const,
          },
        },
      },
    };
    let planCalls = 0;
    const appliedSnapshots: Array<unknown> = [];
    const logs: Array<string> = [];

    const passRun = await executeGuardedRelayRun({
      mode: "deploy",
      stage: "staging",
      env: validStagingEnv,
      computePlan: async () => {
        planCalls += 1;
        return snapshot;
      },
      applyPlan: async (s) => {
        appliedSnapshots.push(s);
      },
      log: (line) => logs.push(line),
      logError: () => {},
    });
    expect(passRun.ok).toBe(true);
    expect(passRun.applied).toBe(true);
    expect(planCalls).toBe(1);
    expect(appliedSnapshots).toHaveLength(1);
    expect(appliedSnapshots[0]).toBe(snapshot);

    // Guard fail -> applyPlan is NEVER invoked.
    let blockedApplyCalls = 0;
    const blockedRun = await executeGuardedRelayRun({
      mode: "deploy",
      stage: "staging",
      env: validStagingEnv,
      computePlan: async () => ({
        native: {
          resources: {
            StagingBranch: {
              resource: { LogicalId: "StagingBranch", Type: "Planetscale.PostgresBranch" },
              action: "create" as const,
            },
          },
        },
      }),
      applyPlan: async () => {
        blockedApplyCalls += 1;
      },
      log: () => {},
      logError: () => {},
    });
    expect(blockedRun.ok).toBe(false);
    expect(blockedRun.applied).toBe(false);
    expect(blockedApplyCalls).toBe(0);

    // Consumed exception is logged explicitly.
    const exceptionLogs: Array<string> = [];
    const exceptionRun = await executeGuardedRelayRun({
      mode: "plan",
      stage: "staging",
      env: validStagingEnv,
      allowRaw: "RelayHyperdrive:replace",
      computePlan: async () => ({
        native: {
          resources: {
            RelayHyperdrive: {
              resource: { LogicalId: "RelayHyperdrive", Type: "Cloudflare.Hyperdrive" },
              action: "replace" as const,
            },
          },
        },
      }),
      applyPlan: async () => {},
      log: (line) => exceptionLogs.push(line),
      logError: () => {},
    });
    expect(exceptionRun.ok).toBe(true);
    expect(exceptionRun.applied).toBe(false);
    expect(exceptionLogs).toContain("Consumed per-run plan exception: RelayHyperdrive:replace");
  });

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

    // Finding 8: Clean block, then blank line, then second summary with Hyperdrive replace MUST FAIL!
    const smuggledSecondBlock = [
      "[00:00:01] INFO: Plan ready (10s)",
      "[00:00:01] INFO: Plan: no changes",
      "[00:00:01] INFO: [Api] noop",
      "",
      "[00:00:02] INFO: Plan: 1 to replace",
      "[00:00:02] INFO: [RelayHyperdrive] replace",
    ].join("\n");
    expect(checkRelayAlchemyPlan(smuggledSecondBlock).ok).toBe(false);

    // Finding 8: Clean block, then blank line, then stray resource line MUST FAIL!
    const smuggledTrailingEntry = [
      "[00:00:01] INFO: Plan: no changes",
      "[00:00:01] INFO: [Api] noop",
      "",
      "[00:00:02] INFO: [RelayHyperdrive] replace",
    ].join("\n");
    expect(checkRelayAlchemyPlan(smuggledTrailingEntry).ok).toBe(false);

    expect(checkRelayAlchemyPlan("[00:00:01] INFO: Plan ready (10s)").ok).toBe(false);
    expect(
      checkRelayAlchemyPlan(
        ["[00:00:01] INFO: Plan ready (10s)", "[00:00:01] INFO: Plan: no changes"].join("\n"),
      ).ok,
    ).toBe(false);
    expect(
      checkRelayAlchemyPlan(
        [
          "[00:00:01] INFO: Plan: 1 to create",
          "[00:00:01] INFO: something unexpected happened here",
        ].join("\n"),
      ).ok,
    ).toBe(false);
    expect(
      checkRelayAlchemyPlan(
        [
          "[00:00:01] INFO: Plan: 1 to update",
          "[00:00:01] INFO: [Api] update",
          "[00:00:01] INFO: [RelayHyperdrive] update",
        ].join("\n"),
      ).ok,
    ).toBe(false);

    const resizeDbPlan = [
      "[00:00:01] INFO: Plan: 1 to update",
      "[00:00:01] INFO: [RelayPostgresDatabase] update",
    ].join("\n");
    expect(checkRelayAlchemyPlan(resizeDbPlan).ok).toBe(false);
    // Bare resource ID rejected in text parser too; exact pair succeeds.
    expect(
      checkRelayAlchemyPlan(resizeDbPlan, { allowlist: new Set(["RelayPostgresDatabase"]) }).ok,
    ).toBe(false);
    expect(
      checkRelayAlchemyPlan(resizeDbPlan, {
        allowlist: new Set(["RelayPostgresDatabase:update"]),
      }).ok,
    ).toBe(true);
  });
});

describe("end-to-end workflow, stack, provider, and worker wiring invariants", () => {
  it("wires the single-plan guarded deploy runner in papilot-relay-deploy.yml and root package.json with per-dispatch exceptions and grace minutes", () => {
    const workflow = NodeFS.readFileSync(
      NodePath.join(REPO_ROOT, ".github/workflows/papilot-relay-deploy.yml"),
      "utf8",
    );

    // 1. No force input, no --force flag, no persistent PAPILOT_RELAY_PLAN_ALLOWLIST var, no raw `alchemy deploy`.
    expect(workflow).not.toMatch(/^\s+force:/m);
    expect(workflow).not.toContain("--force");
    expect(workflow).not.toContain("PAPILOT_RELAY_PLAN_ALLOWLIST");
    expect(workflow).not.toContain("alchemy deploy");
    expect(workflow).not.toContain("alchemy plan");

    // 2. Single shared concurrency group across prod and staging.
    expect(workflow).toMatch(/concurrency:\s*\n\s+group:\s*papilot-relay\s*\n/);

    // 3. Per-dispatch allow_plan_mutations input and RELAY_LEGACY_TUNNEL_GRACE_MINUTES env mapping.
    expect(workflow).toMatch(/^\s+allow_plan_mutations:/m);
    expect(workflow).toContain(
      "PAPILOT_RELAY_ALLOW_PLAN_MUTATIONS: ${{ inputs.allow_plan_mutations }}",
    );
    expect(workflow).toContain(
      "RELAY_LEGACY_TUNNEL_GRACE_MINUTES: ${{ vars.PAPILOT_RELAY_LEGACY_TUNNEL_GRACE_MINUTES }}",
    );

    // 4. Invokes the single-plan guarded runner directly.
    expect(workflow).toContain(
      `node papilot/scripts/relay-deploy.ts deploy --stage "\${{ inputs.stage }}"`,
    );

    // 5. Root package.json exposes the same guarded entry point for local maintainer deploys.
    const rootPkg = JSON.parse(
      NodeFS.readFileSync(NodePath.join(REPO_ROOT, "package.json"), "utf8"),
    ) as {
      readonly scripts?: Readonly<Record<string, string>>;
    };
    expect(rootPkg.scripts?.["relay:deploy"]).toBe("node papilot/scripts/relay-deploy.ts deploy");
    expect(rootPkg.scripts?.["relay:plan"]).toBe("node papilot/scripts/relay-deploy.ts plan");
  });

  it("registers PostgresLogicalDatabaseProvider and gates direct client tracing in alchemy.run.ts", () => {
    const stackSource = NodeFS.readFileSync(NodePath.join(RELAY_DIR, "alchemy.run.ts"), "utf8");
    expect(stackSource).toContain("PostgresLogicalDatabaseProvider");
    expect(stackSource).toMatch(
      /providers:\s*Layer\.mergeAll\([\s\S]*PostgresLogicalDatabaseProvider\(\)/,
    );
    expect(stackSource).toContain("observability.mobileIngestToken !== undefined");
    expect(stackSource).toContain("observability.clientIngestToken !== undefined");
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

    // 1. MobileTelemetrySettings receives sharedDatasetStage.
    expect(workerSource).toContain("deploymentEnvironment: observability.sharedDatasetStage");

    // 2. APNs queue consumer explicitly stamps spans (kills APNs-stamp-removal mutation).
    const apnsConsumerBlock =
      /consumeQueueMessages[\s\S]*?apnsDeliveryQueue[\s\S]*?deliveries\.processBatch\(stream\)[\s\S]*?Effect\.provide\(layerRuntime\)/.exec(
        workerSource,
      );
    expect(apnsConsumerBlock?.[0]).toContain(stampExpr);

    // 3. FCM queue consumer explicitly stamps spans.
    const fcmConsumerBlock =
      /consumeQueueMessages[\s\S]*?fcmDeliveryQueue[\s\S]*?FcmDeliveryQueueConsumer\.processMessage[\s\S]*?Effect\.provide\(layerRuntime\)/.exec(
        workerSource,
      );
    expect(fcmConsumerBlock?.[0]).toContain(stampExpr);

    // 4. Cron handler explicitly stamps spans.
    const cronBlock =
      /relay\.cron\.prune_expired_state[\s\S]*?Effect\.provide\(layerRuntime\)/.exec(workerSource);
    expect(cronBlock?.[0]).toContain(stampExpr);

    // 5. HTTP fetch router AND request tracer explicitly stamp spans.
    const fetchBlock = /HttpRouter\.toHttpEffect[\s\S]*?return \{ fetch \};/.exec(workerSource);
    expect(fetchBlock?.[0]).toBeDefined();
    const fetchStamps = fetchBlock![0].match(
      /Observability\.withDeploymentEnvironmentSpanAttribute\(observability\.sharedDatasetStage\)/g,
    );
    expect(fetchStamps?.length).toBe(2);

    // 6. Placement region config is wired.
    expect(workerSource).toContain("relayWorkerPlacementRegionConfig");
  });
});
