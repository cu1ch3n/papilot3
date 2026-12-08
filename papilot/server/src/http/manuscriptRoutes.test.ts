// @effect-diagnostics nodeBuiltinImport:off -- Disposable PDF and SyncTeX files for HTTP route tests.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";
import { AuthOrchestrationReadScope, AuthSettingsWriteScope } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpServerRequest, HttpServerResponse } from "effect/http";

import { handleManuscriptArtifactRequest } from "./manuscriptRoutes.ts";
import { PapilotSqlite } from "../persistence/PapilotSqlite.ts";
import { createTestWorkspace, makePapilotTestLayer } from "../testHelpers.ts";

function makeRequest(
  url: string,
  options: { method?: string; headers?: Record<string, string> } = {},
) {
  return HttpServerRequest.fromWeb(
    new Request(`http://localhost${url}`, {
      method: options.method ?? "GET",
      ...(options.headers !== undefined ? { headers: options.headers } : {}),
    }),
  );
}

describe("manuscriptRoutes authenticated PDF & SyncTeX serving", () => {
  it.effect(
    "enforces authentication/scope, serves PDF and SyncTeX with ETag/304 and byte ranges 206/416",
    () => {
      const workspace = createTestWorkspace("papilot-http-");
      const pdfPath = NodePath.join(workspace.stateDir, "sample.pdf");
      const synctexPath = NodePath.join(workspace.stateDir, "sample.synctex.gz");
      const pdfBytes = Buffer.from("%PDF-1.4\n0123456789ABCDEF\n%%EOF\n");
      const synctexBytes = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00]);
      NodeFS.writeFileSync(pdfPath, pdfBytes);
      NodeFS.writeFileSync(synctexPath, synctexBytes);
      workspace.addProject("proj-http", workspace.stateDir);

      const testLayer = makePapilotTestLayer(workspace);

      const seedBuild = Effect.gen(function* () {
        const sql = yield* PapilotSqlite;
        yield* sql`
          INSERT INTO manuscript_builds (
            project_id, document, build_key, status, pdf_path, synctex_path, pages_json, problems_json, built_at, updated_at
          )
          VALUES (
            'proj-http', 'main.tex', 'build123', 'ready', ${pdfPath}, ${synctexPath}, '[[612,792]]', '[]', 1000, 1000
          )
        `;
      });

      const invoke = (
        url: string,
        options?: { method?: string; headers?: Record<string, string> },
      ) =>
        handleManuscriptArtifactRequest().pipe(
          Effect.provide(
            Layer.succeed(HttpServerRequest.HttpServerRequest, makeRequest(url, options)),
          ),
        );

      return Effect.gen(function* () {
        yield* seedBuild;

        // Unauthenticated -> 401
        workspace.authScopes.current = null;
        const unauth = yield* invoke("/api/papilot/projects/proj-http/builds/latest/pdf");
        expect(unauth.status).toBe(401);

        // Missing orchestration:read -> 403
        workspace.authScopes.current = [AuthSettingsWriteScope];
        const forbidden = yield* invoke("/api/papilot/projects/proj-http/builds/latest/pdf");
        expect(forbidden.status).toBe(403);

        // Authorized full PDF -> 200
        workspace.authScopes.current = [AuthOrchestrationReadScope];
        const ok = yield* invoke("/api/papilot/projects/proj-http/builds/latest/pdf");
        expect(ok.status).toBe(200);
        expect(ok.headers["content-type"]).toContain("application/pdf");
        expect(ok.headers["accept-ranges"]).toBe("bytes");
        expect(ok.headers["x-papilot-build-key"]).toBe("build123");
        const etag = ok.headers.etag;
        expect(etag).toBeDefined();

        // Conditional ETag -> 304
        const notModified = yield* invoke("/api/papilot/projects/proj-http/builds/latest/pdf", {
          headers: { "if-none-match": etag! },
        });
        expect(notModified.status).toBe(304);

        // Byte range -> 206
        const partial = yield* invoke("/api/papilot/projects/proj-http/builds/build123/pdf", {
          headers: { range: "bytes=0-7" },
        });
        expect(partial.status).toBe(206);
        expect(partial.headers["content-range"]).toBe(`bytes 0-7/${pdfBytes.byteLength}`);
        const partialText = yield* Effect.promise(() => HttpServerResponse.toWeb(partial).text());
        expect(partialText).toBe("%PDF-1.4");

        // Unsatisfiable range -> 416
        const unsatisfiable = yield* invoke("/api/papilot/projects/proj-http/builds/build123/pdf", {
          headers: { range: "bytes=9999-10000" },
        });
        expect(unsatisfiable.status).toBe(416);

        // HEAD -> 200 with Content-Length
        const head = yield* invoke("/api/papilot/projects/proj-http/builds/latest/pdf", {
          method: "HEAD",
        });
        expect(head.status).toBe(200);
        expect(head.headers["content-length"]).toBe(String(pdfBytes.byteLength));

        // SyncTeX -> 200 gzip
        const synctex = yield* invoke("/api/papilot/projects/proj-http/builds/latest/synctex");
        expect(synctex.status).toBe(200);
        expect(synctex.headers["content-type"]).toContain("application/gzip");

        // Unknown build -> 404
        const missing = yield* invoke("/api/papilot/projects/proj-http/builds/unknown/pdf");
        expect(missing.status).toBe(404);
      }).pipe(Effect.provide(testLayer), Effect.ensuring(Effect.sync(() => workspace.cleanup())));
    },
  );
});
