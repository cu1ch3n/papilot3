import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";

import Migration0001 from "./Migrations/001_InitialSchema.ts";
import Migration0002 from "./Migrations/002_BuildDependencies.ts";
import Migration0003 from "./Migrations/003_LatexmkrcDisabled.ts";

const migrationEntries = [
  [1, "InitialSchema", Migration0001],
  [2, "BuildDependencies", Migration0002],
  [3, "LatexmkrcDisabled", Migration0003],
] as const;

const makeLoader = () =>
  Migrator.fromRecord(
    Object.fromEntries(
      migrationEntries.map(([id, name, migration]) => [`${id}_${name}`, migration]),
    ),
  );

const run = Migrator.make({});

export const runPapilotMigrations = Effect.fn("PapilotMigrations.run")(function* () {
  return yield* run({ loader: makeLoader() });
});
