import { Resource } from "alchemy";
import * as Effect from "effect/Effect";

import { assertValidLogicalDatabaseName } from "./dbConfig.ts";

const POSTGRES_IDENTIFIER_PATTERN = /^[a-z_][a-z0-9_]{0,62}$/i;
export const POSTGRES_ADMIN_ROLE = "postgres";
// Fixed session advisory lock key serializing ACL and migration reconciliation across stages.
export const LOGICAL_DB_ADVISORY_LOCK_KEY = "73420192837465";

export const quotePgIdent = (identifier: string): string => {
  if (!POSTGRES_IDENTIFIER_PATTERN.test(identifier)) {
    throw new Error(`Unsafe PostgreSQL identifier: ${JSON.stringify(identifier)}`);
  }
  return `"${identifier}"`;
};

/**
 * PlanetScale's pooled connection username appends `.<branchId>` for PgBouncer routing;
 * the underlying PostgreSQL `pg_roles.rolname` is the prefix before `.`.
 */
export const extractPostgresRoleName = (username: string): string => {
  const roleName = username.trim().split(".")[0] ?? "";
  if (!POSTGRES_IDENTIFIER_PATTERN.test(roleName)) {
    throw new Error(`Invalid PostgreSQL runtime role name: ${JSON.stringify(username)}`);
  }
  return roleName;
};

export interface ConnectGrantPlan {
  readonly targetDatabase: string;
  readonly runtimeRoleName: string;
}

/**
 * Builds idempotent CONNECT privilege statements scoped strictly to the stage's own managed
 * database so neither stage ever issues DDL against the other stage's database or any unrelated DB.
 */
export const buildConnectGrantStatements = ({
  targetDatabase,
  runtimeRoleName,
}: ConnectGrantPlan): ReadonlyArray<string> => {
  const roleIdent = quotePgIdent(runtimeRoleName);
  const targetIdent = quotePgIdent(targetDatabase);
  const adminIdent = quotePgIdent(POSTGRES_ADMIN_ROLE);
  return [
    `REVOKE CONNECT ON DATABASE ${targetIdent} FROM PUBLIC`,
    `GRANT CONNECT ON DATABASE ${targetIdent} TO ${adminIdent}`,
    `GRANT CONNECT ON DATABASE ${targetIdent} TO ${roleIdent}`,
  ];
};

export interface LocalMigrationRecord {
  readonly name: string;
  readonly hash: string;
}

export interface SqlQueryExecutor {
  readonly query: <Row extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: ReadonlyArray<unknown>,
  ) => Promise<{ readonly rows: ReadonlyArray<Row> }>;
}

export interface ReconcileLogicalDatabaseInput {
  readonly stage: string;
  readonly targetDatabase: string;
  readonly runtimeRoleUsername: string;
  readonly migrationsDir?: string | undefined;
  readonly migrationsTable?: string | undefined;
  readonly adminClient: SqlQueryExecutor;
  readonly withTargetClient: <A>(
    databaseName: string,
    use: (client: SqlQueryExecutor) => Promise<A>,
  ) => Promise<A>;
  readonly readLocalMigrationRecords?:
    | ((migrationsDir: string) => Promise<ReadonlyArray<LocalMigrationRecord>>)
    | undefined;
  readonly applyMigrations?:
    | ((databaseName: string, migrationsDir: string, migrationsTable: string) => Promise<void>)
    | undefined;
}

export interface ReconcileLogicalDatabaseResult {
  readonly databaseName: string;
  readonly runtimeRoleName: string;
  readonly migrationsApplied: boolean;
  readonly appliedMigrationCount: number;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const normalizeAppliedHash = (
  appliedByName: ReadonlyMap<string, string | undefined>,
  name: string,
): { readonly applied: boolean; readonly hash: string | undefined } => {
  if (appliedByName.has(name)) {
    return { applied: true, hash: appliedByName.get(name) };
  }
  const legacyKey = `${name}/migration.sql`;
  if (appliedByName.has(legacyKey)) {
    return { applied: true, hash: appliedByName.get(legacyKey) };
  }
  return { applied: false, hash: undefined };
};

/**
 * Pure, testable reconciliation logic for branchless logical databases and per-database CONNECT
 * isolation:
 * 1. Acquires a Postgres session advisory lock across the entire ACL + migration sequence.
 * 2. Creates the target logical DB if missing (non-prod only) and immediately revokes PUBLIC
 *    CONNECT + grants scoped stage CONNECT inside a single transaction BEFORE any migration runs.
 * 3. Strictly scopes all DDL to `targetDatabase` (never touches prod or unrelated DBs from staging).
 * 4. Verifies `current_database() === targetDatabase` and gates Drizzle migrations against
 *    `relay_migrations` using Alchemy's `MigrationRecord` (`name`, `hash`) shape.
 */
export const reconcileLogicalDatabase = async (
  input: ReconcileLogicalDatabaseInput,
): Promise<ReconcileLogicalDatabaseResult> => {
  await Effect.runPromise(assertValidLogicalDatabaseName(input.stage, input.targetDatabase));
  const runtimeRoleName = extractPostgresRoleName(input.runtimeRoleUsername);

  await input.adminClient.query(`SELECT pg_advisory_lock(${LOGICAL_DB_ADVISORY_LOCK_KEY})`);
  try {
    const existingDbResult = await input.adminClient.query<{ readonly datname: string }>(
      "SELECT datname FROM pg_database WHERE NOT datistemplate AND datname = $1",
      [input.targetDatabase],
    );
    if (existingDbResult.rows.length === 0) {
      if (input.stage === "prod") {
        throw new Error(
          `Expected production database ${JSON.stringify(input.targetDatabase)} to exist before grant enforcement.`,
        );
      }
      await input.adminClient.query(`CREATE DATABASE ${quotePgIdent(input.targetDatabase)}`);
    }

    // Apply REVOKE PUBLIC and scoped GRANTs in a single transaction right after CREATE and BEFORE migrating.
    const grantStatements = buildConnectGrantStatements({
      targetDatabase: input.targetDatabase,
      runtimeRoleName,
    });
    await input.adminClient.query("BEGIN");
    try {
      for (const sql of grantStatements) {
        await input.adminClient.query(sql);
      }
      await input.adminClient.query("COMMIT");
    } catch (error) {
      await input.adminClient.query("ROLLBACK").catch(() => {});
      throw error;
    }

    let migrationsApplied = false;
    let appliedMigrationCount = 0;

    if (input.migrationsDir !== undefined) {
      const migrationsTable = input.migrationsTable ?? "relay_migrations";
      const localRecords = input.readLocalMigrationRecords
        ? await input.readLocalMigrationRecords(input.migrationsDir)
        : [];

      const seenNames = new Set<string>();
      for (const record of localRecords) {
        if (!record.name || record.name === "undefined") {
          throw new Error(
            `Invalid migration record name read from ${JSON.stringify(input.migrationsDir)}: ${JSON.stringify(record.name)}`,
          );
        }
        if (seenNames.has(record.name)) {
          throw new Error(`Duplicate local migration name: ${JSON.stringify(record.name)}`);
        }
        seenNames.add(record.name);
      }

      const needsMigration = await input.withTargetClient(input.targetDatabase, async (client) => {
        const dbCheck = await client.query<{ readonly current_database: string }>(
          "SELECT current_database() AS current_database",
        );
        const observedDb = dbCheck.rows[0]?.current_database;
        if (observedDb !== input.targetDatabase) {
          throw new Error(
            `Migration target mismatch: expected ${JSON.stringify(input.targetDatabase)}, connected to ${JSON.stringify(observedDb)}.`,
          );
        }

        const tableCheck = await client.query<{ readonly rel: string | null }>(
          "SELECT to_regclass($1) AS rel",
          [`public.${quotePgIdent(migrationsTable)}`],
        );
        if (!tableCheck.rows[0]?.rel) {
          return localRecords.length > 0;
        }

        const appliedResult = await client.query<{
          readonly name?: string;
          readonly hash?: string;
        }>(`SELECT name, hash FROM ${quotePgIdent(migrationsTable)}`);
        const appliedByName = new Map<string, string | undefined>();
        for (const row of appliedResult.rows) {
          if (!isRecord(row) || typeof row.name !== "string") continue;
          appliedByName.set(row.name, typeof row.hash === "string" ? row.hash : undefined);
        }
        appliedMigrationCount = appliedByName.size;

        if (localRecords.length === 0) {
          return false;
        }
        for (const record of localRecords) {
          const status = normalizeAppliedHash(appliedByName, record.name);
          if (!status.applied) return true;
          if (status.hash !== undefined && record.hash !== "" && status.hash !== record.hash) {
            throw new Error(
              `Schema drift in ${input.targetDatabase}: migration ${record.name} hash mismatch (expected ${record.hash}, found ${status.hash}).`,
            );
          }
        }
        return false;
      });

      if (needsMigration) {
        if (!input.applyMigrations) {
          throw new Error("applyMigrations handler is required when pending migrations exist.");
        }
        await input.applyMigrations(input.targetDatabase, input.migrationsDir, migrationsTable);
        migrationsApplied = true;
        appliedMigrationCount = localRecords.length;
      }
    }

    return {
      databaseName: input.targetDatabase,
      runtimeRoleName,
      migrationsApplied,
      appliedMigrationCount,
    };
  } finally {
    await input.adminClient
      .query(`SELECT pg_advisory_unlock(${LOGICAL_DB_ADVISORY_LOCK_KEY})`)
      .catch(() => {});
  }
};

export interface PostgresLogicalDatabaseProps {
  readonly stage: string;
  readonly database: string;
  readonly branch: string;
  readonly logicalDatabase: string;
  readonly runtimeRoleUsername: string;
  readonly migrationsDir?: string | undefined;
  readonly migrationsTable?: string | undefined;
}

export interface PostgresLogicalDatabaseAttributes {
  readonly databaseName: string;
  readonly runtimeRoleName: string;
  readonly migrationsApplied: boolean;
  readonly appliedMigrationCount: number;
}

export type PostgresLogicalDatabase = Resource<
  "T3CodeRelay.PostgresLogicalDatabase",
  PostgresLogicalDatabaseProps,
  PostgresLogicalDatabaseAttributes
>;

export const PostgresLogicalDatabase = Resource<PostgresLogicalDatabase>(
  "T3CodeRelay.PostgresLogicalDatabase",
);
