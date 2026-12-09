import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";

import Migration0001 from "./Migrations/001_InitialSchema.ts";
import Migration0003 from "./Migrations/003_LatexmkrcDisabled.ts";
import Migration0004 from "./Migrations/004_Annotations.ts";
import Migration0005 from "./Migrations/005_BuildWorkspaces.ts";
import Migration0006 from "./Migrations/006_AnnotationDocuments.ts";

const migrationEntries = [
  [1, "InitialSchema", Migration0001],
  [3, "LatexmkrcDisabled", Migration0003],
  [4, "Annotations", Migration0004],
  [5, "BuildWorkspaces", Migration0005],
  [6, "AnnotationDocuments", Migration0006],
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
