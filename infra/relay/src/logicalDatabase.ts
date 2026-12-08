import { Resource } from "alchemy";
import * as Effect from "effect/Effect";

import { assertValidLogicalDatabaseName } from "./dbConfig.ts";

const POSTGRES_IDENTIFIER_PATTERN = /^[a-z_][a-z0-9_]{0,62}$/i;
export const POSTGRES_ADMIN_ROLE = "postgres";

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
  readonly otherDatabases: ReadonlyArray<string>;
}

/**
 * Builds idempotent CONNECT privilege statements so each stage's runtime role can connect
 * only to its own database, PUBLIC loses CONNECT on all app databases, and the `postgres`
 * owner/migration role retains access everywhere.
 */
export const buildConnectGrantStatements = ({
  targetDatabase,
  runtimeRoleName,
  otherDatabases,
}: ConnectGrantPlan): ReadonlyArray<string> => {
  const roleIdent = quotePgIdent(runtimeRoleName);
  const targetIdent = quotePgIdent(targetDatabase);
  const adminIdent = quotePgIdent(POSTGRES_ADMIN_ROLE);
  const statements: Array<string> = [
    `REVOKE CONNECT ON DATABASE ${targetIdent} FROM PUBLIC`,
    `GRANT CONNECT ON DATABASE ${targetIdent} TO ${adminIdent}`,
    `GRANT CONNECT ON DATABASE ${targetIdent} TO ${roleIdent}`,
  ];
  const seen = new Set<string>([targetDatabase.toLowerCase()]);
  for (const other of otherDatabases) {
    const normalized = other.toLowerCase();
    if (seen.has(normalized) || normalized === "template0" || normalized === "template1") {
      continue;
    }
    seen.add(normalized);
    const otherIdent = quotePgIdent(other);
    statements.push(
      `REVOKE CONNECT ON DATABASE ${otherIdent} FROM PUBLIC`,
      `GRANT CONNECT ON DATABASE ${otherIdent} TO ${adminIdent}`,
      `REVOKE CONNECT ON DATABASE ${otherIdent} FROM ${roleIdent}`,
    );
  }
  return statements;
};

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
  readonly readLocalMigrationHashes?:
    | ((migrationsDir: string) => Promise<Readonly<Record<string, string>>>)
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

/**
 * Pure, testable reconciliation logic for branchless logical databases and per-database CONNECT
 * isolation: verifies target DB identity, gates migrations on a schema-version check against
 * `relay_migrations`, and idempotently enforces CONNECT grants.
 */
export const reconcileLogicalDatabase = async (
  input: ReconcileLogicalDatabaseInput,
): Promise<ReconcileLogicalDatabaseResult> => {
  await Effect.runPromise(assertValidLogicalDatabaseName(input.stage, input.targetDatabase));
  const runtimeRoleName = extractPostgresRoleName(input.runtimeRoleUsername);

  const existingDbsResult = await input.adminClient.query<{ readonly datname: string }>(
    "SELECT datname FROM pg_database WHERE NOT datistemplate ORDER BY datname",
  );
  const existingDbs = existingDbsResult.rows.map((row) => row.datname);
  if (!existingDbs.includes(input.targetDatabase)) {
    if (input.stage === "prod") {
      throw new Error(
        `Expected production database ${JSON.stringify(input.targetDatabase)} to exist before grant enforcement.`,
      );
    }
    await input.adminClient.query(`CREATE DATABASE ${quotePgIdent(input.targetDatabase)}`);
    existingDbs.push(input.targetDatabase);
  }

  let migrationsApplied = false;
  let appliedMigrationCount = 0;

  if (input.migrationsDir !== undefined) {
    const migrationsTable = input.migrationsTable ?? "relay_migrations";
    const localHashes = input.readLocalMigrationHashes
      ? await input.readLocalMigrationHashes(input.migrationsDir)
      : {};
    const expectedEntries = Object.entries(localHashes);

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
        return true;
      }

      const appliedResult = await client.query<{
        readonly id?: string;
        readonly name?: string;
        readonly hash?: string;
      }>(`SELECT * FROM ${quotePgIdent(migrationsTable)}`);
      const appliedByKey = new Map<string, string | undefined>();
      for (const row of appliedResult.rows) {
        if (!isRecord(row)) continue;
        const key =
          typeof row.id === "string" ? row.id : typeof row.name === "string" ? row.name : undefined;
        if (key !== undefined) {
          appliedByKey.set(key, typeof row.hash === "string" ? row.hash : undefined);
        }
      }
      appliedMigrationCount = appliedByKey.size;

      if (expectedEntries.length === 0) {
        return false;
      }
      for (const [id, hash] of expectedEntries) {
        if (!appliedByKey.has(id)) return true;
        const appliedHash = appliedByKey.get(id);
        if (appliedHash !== undefined && hash !== "" && appliedHash !== hash) {
          throw new Error(
            `Schema drift in ${input.targetDatabase}: migration ${id} hash mismatch (expected ${hash}, found ${appliedHash}).`,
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
      appliedMigrationCount = expectedEntries.length;
    }
  }

  const otherDatabases = existingDbs.filter((name) => name !== input.targetDatabase);
  if (input.targetDatabase.toLowerCase() !== "postgres" && !otherDatabases.includes("postgres")) {
    otherDatabases.push("postgres");
  }
  const grantStatements = buildConnectGrantStatements({
    targetDatabase: input.targetDatabase,
    runtimeRoleName,
    otherDatabases,
  });
  for (const sql of grantStatements) {
    await input.adminClient.query(sql);
  }

  return {
    databaseName: input.targetDatabase,
    runtimeRoleName,
    migrationsApplied,
    appliedMigrationCount,
  };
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
