// @effect-diagnostics nodeBuiltinImport:off - deploy-time Postgres maintenance provider runs in Node, not the Worker bundle.
import { createRequire } from "node:module";

import * as Provider from "alchemy/Provider";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import type * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import {
  POSTGRES_ADMIN_ROLE,
  PostgresLogicalDatabase,
  type PostgresLogicalDatabaseProps,
  type SqlQueryExecutor,
  reconcileLogicalDatabase,
} from "./logicalDatabase.ts";

const TEMP_ROLE_TTL_SECONDS = 300;
const PLANETSCALE_API = "https://api.planetscale.com/v1";

class LogicalDatabaseReconcileError extends Schema.TaggedError<LogicalDatabaseReconcileError>()(
  "LogicalDatabaseReconcileError",
  {
    database: Schema.String,
    cause: Schema.Defect(),
  },
) {}

const PlanetscaleRoleResponse = Schema.Struct({
  id: Schema.String,
  username: Schema.String,
  password: Schema.String,
  access_host_url: Schema.String,
});

interface SqlMigrationsRuntime {
  readonly readMigrationRecords: (
    dir: string,
  ) => Effect.Effect<
    ReadonlyArray<{ readonly id: string; readonly hash: string }>,
    Error,
    FileSystem.FileSystem | Path.Path
  >;
  readonly runMigrations: (options: {
    input: { dir: string; table?: string };
    stamped: Record<string, never>;
    withExecutor: (
      apply: (executor: object) => Effect.Effect<void, Error, FileSystem.FileSystem | Path.Path>,
    ) => Effect.Effect<void, Error, FileSystem.FileSystem | Path.Path>;
  }) => Effect.Effect<object, Error, FileSystem.FileSystem | Path.Path>;
  readonly withPgExecutor: (
    options: { connectionString: string; ssl: { rejectUnauthorized: boolean } },
    apply: (executor: object) => Effect.Effect<void, Error, FileSystem.FileSystem | Path.Path>,
  ) => Effect.Effect<void, Error, FileSystem.FileSystem | Path.Path>;
}

const loadSqlRuntime = async () => {
  const requireFromHere = createRequire(import.meta.url);
  const planetscaleEntry = requireFromHere.resolve("@alchemy.run/planetscale");
  const requireFromPlanetscale = createRequire(planetscaleEntry);
  const sqlPkgJson = requireFromPlanetscale.resolve("@alchemy.run/sql/package.json");
  const sqlPkgDir = sqlPkgJson.slice(0, -"/package.json".length);
  const pgModule = createRequire(sqlPkgJson)("pg") as {
    Client: new (config: {
      host: string;
      port: number;
      database: string;
      user: string;
      password: string;
      ssl: { rejectUnauthorized: boolean };
    }) => SqlQueryExecutor & {
      connect: () => Promise<void>;
      end: () => Promise<void>;
    };
  };
  const migrationsModule = (await import(
    `${sqlPkgDir}/lib/Migrations/index.js`
  )) as SqlMigrationsRuntime;
  return { Client: pgModule.Client, migrationsModule };
};

const runLiveReconcile = Effect.fn("PostgresLogicalDatabase.reconcile")(function* (
  news: PostgresLogicalDatabaseProps,
) {
  const organization = yield* Config.String("PLANETSCALE_ORGANIZATION");
  const tokenId = yield* Config.String("PLANETSCALE_API_TOKEN_ID");
  const token = yield* Config.Redacted("PLANETSCALE_API_TOKEN");
  const authHeader = `${tokenId}:${Redacted.value(token)}`;
  const client = yield* HttpClient.HttpClient;
  const runWithNodeFs = Effect.runPromiseWith(
    yield* Effect.context<FileSystem.FileSystem | Path.Path>(),
  );

  return yield* Effect.acquireUseRelease(
    HttpClientRequest.post(
      `${PLANETSCALE_API}/organizations/${encodeURIComponent(organization)}/databases/${encodeURIComponent(news.database)}/branches/${encodeURIComponent(news.branch)}/roles`,
    ).pipe(
      HttpClientRequest.setHeader("authorization", authHeader),
      HttpClientRequest.bodyJsonUnsafe({
        ttl: TEMP_ROLE_TTL_SECONDS,
        inherited_roles: [POSTGRES_ADMIN_ROLE],
      }),
      client.execute,
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap(HttpClientResponse.schemaBodyJson(PlanetscaleRoleResponse)),
    ),
    (tempRole) =>
      Effect.tryPromise({
        try: async () => {
          const { Client, migrationsModule } = await loadSqlRuntime();
          const openClient = async (database: string) => {
            for (let attempt = 0; attempt < 4; attempt += 1) {
              const pgClient = new Client({
                host: tempRole.access_host_url,
                port: 5432,
                database,
                user: tempRole.username,
                password: tempRole.password,
                ssl: { rejectUnauthorized: true },
              });
              try {
                await pgClient.connect();
                return pgClient;
              } catch (error) {
                await pgClient.end().catch(() => {});
                if (attempt === 3) throw error;
                await runWithNodeFs(Effect.sleep("1500 millis"));
              }
            }
            throw new Error(`Failed to connect to logical database ${JSON.stringify(database)}`);
          };

          const adminClient = await openClient("postgres");
          try {
            return await reconcileLogicalDatabase({
              stage: news.stage,
              targetDatabase: news.logicalDatabase,
              runtimeRoleUsername: news.runtimeRoleUsername,
              migrationsDir: news.migrationsDir,
              migrationsTable: news.migrationsTable,
              adminClient,
              withTargetClient: async (databaseName, use) => {
                const targetClient = await openClient(databaseName);
                try {
                  return await use(targetClient);
                } finally {
                  await targetClient.end();
                }
              },
              readLocalMigrationHashes: async (dir) => {
                const records = await runWithNodeFs(migrationsModule.readMigrationRecords(dir));
                return Object.fromEntries(records.map((record) => [record.id, record.hash]));
              },
              applyMigrations: async (databaseName, dir, table) => {
                const connectionString = `postgresql://${encodeURIComponent(tempRole.username)}:${encodeURIComponent(tempRole.password)}@${tempRole.access_host_url}:5432/${encodeURIComponent(databaseName)}`;
                await runWithNodeFs(
                  migrationsModule.runMigrations({
                    input: { dir, table },
                    stamped: {},
                    withExecutor: (apply) =>
                      migrationsModule.withPgExecutor(
                        { connectionString, ssl: { rejectUnauthorized: true } },
                        apply,
                      ),
                  }),
                );
              },
            });
          } finally {
            await adminClient.end();
          }
        },
        catch: (cause) =>
          new LogicalDatabaseReconcileError({ database: news.logicalDatabase, cause }),
      }),
    (tempRole) =>
      HttpClientRequest.make("DELETE")(
        `${PLANETSCALE_API}/organizations/${encodeURIComponent(organization)}/databases/${encodeURIComponent(news.database)}/branches/${encodeURIComponent(news.branch)}/roles/${encodeURIComponent(tempRole.id)}?successor=${POSTGRES_ADMIN_ROLE}`,
      ).pipe(
        HttpClientRequest.setHeader("authorization", authHeader),
        client.execute,
        Effect.asVoid,
        Effect.ignoreCause,
      ),
  );
});

const liveReconcileLayer = Layer.mergeAll(
  FetchHttpClient.layer,
  NodeFileSystem.layer,
  NodePath.layer,
);

export const PostgresLogicalDatabaseProvider = () =>
  Provider.succeed(
    PostgresLogicalDatabase,
    PostgresLogicalDatabase.Provider.of({
      // Intentionally omit `stables: ["databaseName"]` so downstream Hyperdrive/Worker updates
      // wait until schema-version-gated migrations and CONNECT grants finish reconciling.
      diff: () => Effect.succeed({ action: "update" as const }),
      reconcile: ({ news }) => runLiveReconcile(news).pipe(Effect.provide(liveReconcileLayer)),
      list: () => Effect.succeed([]),
      // Never drop the logical database or alter prod grants during stage teardown.
      delete: () => Effect.void,
    }),
  );
