import type { PgClient } from "@effect/sql-pg/PgClient";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Drizzle from "@alchemy.run/drizzle";
import * as Planetscale from "@alchemy.run/planetscale";
import * as Alchemy from "alchemy";
import * as Output from "alchemy/Output";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { relayDatabaseConfig } from "./dbConfig.ts";

export class RelayDb extends Context.Service<
  RelayDb,
  EffectPgDatabase & {
    readonly $client: PgClient;
  }
>()("t3code-relay/db/RelayDb") {}

export class RelayTransactions extends Context.Service<
  RelayTransactions,
  {
    readonly withTransaction: RelayDb["Service"]["$client"]["withTransaction"];
  }
>()("t3code-relay/db/RelayTransactions") {
  static readonly layer = Layer.effect(
    RelayTransactions,
    Effect.gen(function* () {
      const db = yield* RelayDb;
      return RelayTransactions.of({
        withTransaction: db.$client.withTransaction,
      });
    }),
  );
}

export const PlanetscaleDatabase = Effect.gen(function* () {
  const { stage } = yield* Alchemy.Stack;
  const schema = yield* Drizzle.Schema("RelaySchema", {
    schema: "./src/persistence/schema.ts",
    out: "./migrations/postgres",
    dialect: "postgres",
  });

  const dbConfig = yield* relayDatabaseConfig(stage).pipe(Effect.orDie);
  const database =
    dbConfig.mode === "shared-database"
      ? yield* Planetscale.PostgresDatabase("RelayPostgresDatabase", {
          name: "t3coderelay",
          region: { slug: dbConfig.region },
          clusterSize: dbConfig.clusterSize,
          migrations: { dir: schema.out, table: "relay_migrations" },
          replicas: dbConfig.replicas,
        }).pipe(RemovalPolicy.retain())
      : yield* Planetscale.PostgresDatabase.ref("RelayPostgresDatabase", {
          stage: "prod",
        });
  const branch =
    dbConfig.mode === "stage-branch" && dbConfig.createStageBranch
      ? yield* Planetscale.PostgresBranch("RelayPostgresBranch", {
          database,
          migrations: { dir: schema.out, table: "relay_migrations" },
        })
      : undefined;

  const runtimeRole = yield* Planetscale.PostgresRole("RelayPostgresRuntimeRole", {
    database,
    ...(branch ? { branch } : {}),
    inheritedRoles: ["pg_read_all_data", "pg_write_all_data"],
  });

  return { branch, database, runtimeRole };
});

export const RelayHyperdrive = Effect.gen(function* () {
  const { stage } = yield* Alchemy.Stack;
  const dbConfig = yield* relayDatabaseConfig(stage).pipe(Effect.orDie);
  const { runtimeRole } = yield* PlanetscaleDatabase;
  const useDedicatedPgbouncer =
    dbConfig.mode === "shared-database" && dbConfig.dedicatedPgbouncer !== undefined;
  return yield* Cloudflare.Hyperdrive.Connection("RelayHyperdrive", {
    // Through PgBouncer on port 6432: when RELAY_PLANETSCALE_DEDICATED_PGBOUNCER is set,
    // PlanetScale routes `user|bouncer` to that dedicated bouncer; unset uses the default bouncer.
    origin:
      useDedicatedPgbouncer || dbConfig.logicalDatabase !== undefined
        ? Output.map(runtimeRole.pooledOrigin, (origin) => ({
            ...origin,
            ...(useDedicatedPgbouncer
              ? { user: `${origin.user}|${dbConfig.dedicatedPgbouncer}` }
              : {}),
            ...(dbConfig.logicalDatabase !== undefined
              ? { database: dbConfig.logicalDatabase }
              : {}),
          }))
        : runtimeRole.pooledOrigin,
    caching: {
      disabled: true,
    },
    originConnectionLimit: dbConfig.originConnectionLimit,
  });
});
