import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as ServerExtensions from "@t3tools/shared/serverExtensions";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import { runPapilotMigrations } from "./PapilotMigrations.ts";

const WAL_SIZE_LIMIT_BYTES = 64 * 1024 * 1024;

export class PapilotSqlite extends Context.Service<PapilotSqlite, SqlClient.SqlClient>()(
  "@papilot/server/persistence/PapilotSqlite",
) {}

const configureAndMigrate = Effect.fn("PapilotSqlite.setup")(function* (memory: boolean) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`PRAGMA busy_timeout = 5000;`;
  yield* sql`PRAGMA foreign_keys = ON;`;
  if (!memory) {
    yield* sql`PRAGMA journal_mode = WAL;`;
    yield* sql`PRAGMA synchronous = NORMAL;`;
    yield* sql`PRAGMA temp_store = MEMORY;`;
    yield* sql.unsafe(`PRAGMA journal_size_limit = ${WAL_SIZE_LIMIT_BYTES};`);
  }
  yield* runPapilotMigrations();
  return sql;
});

// Expose SqlClient under PapilotSqlite only, never leaking SqlClient.SqlClient into the host context.
const buildIsolatedLayer = <E, R>(
  sqliteLayer: Layer.Layer<SqlClient.SqlClient, E, R>,
  memory: boolean,
) => Layer.effect(PapilotSqlite, configureAndMigrate(memory)).pipe(Layer.provide(sqliteLayer));

export const layerFromPath = (dbPath: string) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* fs.makeDirectory(path.dirname(dbPath), { recursive: true });
      return buildIsolatedLayer(
        NodeSqliteClient.layer({
          filename: dbPath,
          readerWorker: true,
          writerWorker: true,
          spanAttributes: {
            "db.name": path.basename(dbPath),
            "service.name": "papilot-server",
          },
        }),
        false,
      );
    }),
  );

export const layerMemory = buildIsolatedLayer(
  NodeSqliteClient.layer({ filename: ":memory:" }),
  true,
);

export const layerFromHost = Layer.unwrap(
  Effect.gen(function* () {
    const host = yield* ServerExtensions.ServerExtensionHost;
    const path = yield* Path.Path;
    return layerFromPath(path.join(host.stateDir, "papilot.sqlite"));
  }),
);
