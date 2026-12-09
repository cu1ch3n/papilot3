// @effect-diagnostics nodeBuiltinImport:off -- Disposable PDF and SyncTeX files for HTTP route tests.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";
import { AuthOrchestrationReadScope, AuthSettingsWriteScope } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpServerRequest, HttpServerResponse } from "effect/http";

import { PapilotSqlite } from "../persistence/PapilotSqlite.ts";
import { ManuscriptService } from "../services/ManuscriptService.ts";
import { createTestWorkspace, makePapilotTestLayer } from "../testHelpers.ts";
import { handleManuscriptArtifactRequest } from "./manuscriptRoutes.ts";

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
    "enforces auth/scope, streams PDF and SyncTeX with ETag/304 and byte ranges 206/416, and refuses deleted projects",
    () => {
      const workspace = createTestWorkspace("papilot-http-");
      const pdfPath = NodePath.join(workspace.stateDir, "sample.pdf");
      const synctexPath = NodePath.join(workspace.stateDir, "sample.synctex.gz");
      // Multi-chunk payload (>128 KiB) to verify streaming backpressure path.
      const pdfBytes = Buffer.concat([
        Buffer.from("%PDF-1.4\n"),
        Buffer.alloc(150 * 1024, 0x41),
        Buffer.from("\n%%EOF\n"),
      ]);
      const synctexBytes = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00]);
      NodeFS.writeFileSync(pdfPath, pdfBytes);
      NodeFS.writeFileSync(synctexPath, synctexBytes);
      const project = workspace.addProject("proj-http", workspace.stateDir);

      const testLayer = makePapilotTestLayer(workspace);

      const seedBuild = Effect.gen(function* () {
        const sql = yield* PapilotSqlite;
        yield* sql`
          INSERT INTO paper_projects (
            project_id, main, engine, source_dir, halt_on_error, latexmkrc, created_at, updated_at
          )
          VALUES (
            'proj-http', 'main.tex', 'pdflatex', '', 0, NULL, 1000, 1000
          )
        `;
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

        // Authorized full PDF -> 200 streaming response
        workspace.authScopes.current = [AuthOrchestrationReadScope];
        const ok = yield* invoke("/api/papilot/projects/proj-http/builds/latest/pdf");
        expect(ok.status).toBe(200);
        expect(ok.body._tag).toBe("Stream");
        expect(ok.headers["content-type"]).toContain("application/pdf");
        expect(ok.headers["accept-ranges"]).toBe("bytes");
        expect(ok.headers["x-papilot-build-key"]).toBe("build123");
        const fullArrayBuffer = yield* Effect.promise(() =>
          HttpServerResponse.toWeb(ok).arrayBuffer(),
        );
        expect(fullArrayBuffer.byteLength).toBe(pdfBytes.byteLength);
        const etag = ok.headers.etag;
        expect(etag).toBeDefined();

        // Conditional ETag -> 304
        const notModified = yield* invoke("/api/papilot/projects/proj-http/builds/latest/pdf", {
          headers: { "if-none-match": etag! },
        });
        expect(notModified.status).toBe(304);

        // Byte range -> 206 streaming response
        const partial = yield* invoke("/api/papilot/projects/proj-http/builds/build123/pdf", {
          headers: { range: "bytes=0-7" },
        });
        expect(partial.status).toBe(206);
        expect(partial.body._tag).toBe("Stream");
        expect(partial.headers["content-range"]).toBe(`bytes 0-7/${pdfBytes.byteLength}`);
        const partialText = yield* Effect.promise(() => HttpServerResponse.toWeb(partial).text());
        expect(partialText).toBe("%PDF-1.4");

        // Unsatisfiable range -> 416
        const unsatisfiable = yield* invoke("/api/papilot/projects/proj-http/builds/build123/pdf", {
          headers: { range: "bytes=999999-1000000" },
        });
        expect(unsatisfiable.status).toBe(416);

        // HEAD -> 200 with Content-Length
        const head = yield* invoke("/api/papilot/projects/proj-http/builds/latest/pdf", {
          method: "HEAD",
        });
        expect(head.status).toBe(200);
        expect(head.headers["content-length"]).toBe(String(pdfBytes.byteLength));

        // SyncTeX -> 200 gzip stream
        const synctex = yield* invoke("/api/papilot/projects/proj-http/builds/latest/synctex");
        expect(synctex.status).toBe(200);
        expect(synctex.body._tag).toBe("Stream");
        expect(synctex.headers["content-type"]).toContain("application/gzip");

        // Unknown build -> 404
        const missing = yield* invoke("/api/papilot/projects/proj-http/builds/unknown/pdf");
        expect(missing.status).toBe(404);

        // Switching active document to an unbuilt file makes `latest` return 404 (never serves previous doc).
        const sql = yield* PapilotSqlite;
        yield* sql`UPDATE paper_projects SET main = 'unbuilt.tex' WHERE project_id = 'proj-http'`;
        const unbuiltLatest = yield* invoke("/api/papilot/projects/proj-http/builds/latest/pdf");
        expect(unbuiltLatest.status).toBe(404);
        const explicitOld = yield* invoke("/api/papilot/projects/proj-http/builds/build123/pdf");
        expect(explicitOld.status).toBe(200);

        // Deleted project -> 404 even while build row/file remain on disk.
        workspace.projects.delete(project.projectId);
        const afterDelete = yield* invoke("/api/papilot/projects/proj-http/builds/latest/pdf");
        expect(afterDelete.status).toBe(404);
      }).pipe(Effect.provide(testLayer), Effect.ensuring(Effect.sync(() => workspace.cleanup())));
    },
  );

  it.effect("serves `latest` across a build switch that prunes the key it first resolved", () => {
    const workspace = createTestWorkspace("papilot-http-switch-");
    const project = workspace.addProject("proj-switch", workspace.stateDir);
    const prunedPdf = NodePath.join(workspace.stateDir, "old", "main.pdf");
    const currentPdf = NodePath.join(workspace.stateDir, "new", "main.pdf");
    NodeFS.mkdirSync(NodePath.dirname(currentPdf), { recursive: true });
    NodeFS.writeFileSync(currentPdf, "%PDF-1.4\nnew\n%%EOF\n");
    let resolves = 0;
    // The first resolve returns the key a concurrent build has just pruned.
    const switchingLayer = Layer.effect(
      ManuscriptService,
      Effect.gen(function* () {
        const real = yield* ManuscriptService;
        return ManuscriptService.of({
          ...real,
          resolveBuildArtifact: (projectId, buildKey) =>
            Effect.succeed({
              projectId,
              buildKey: buildKey === "latest" && resolves++ > 0 ? "new" : "old",
              root: workspace.stateDir,
              document: "main.tex",
              pdfPath: buildKey === "latest" && resolves > 1 ? currentPdf : prunedPdf,
              synctexPath: null,
              logPath: null,
              pages: [],
            }),
        });
      }),
    ).pipe(Layer.provideMerge(makePapilotTestLayer(workspace)));
    const invoke = (url: string) =>
      handleManuscriptArtifactRequest().pipe(
        Effect.provide(Layer.succeed(HttpServerRequest.HttpServerRequest, makeRequest(url))),
      );

    return Effect.gen(function* () {
      workspace.authScopes.current = [AuthOrchestrationReadScope];
      const latest = yield* invoke(`/api/papilot/projects/${project.projectId}/builds/latest/pdf`);
      expect(latest.status).toBe(200);
      expect(latest.headers["x-papilot-build-key"]).toBe("new");
      expect(yield* Effect.promise(() => HttpServerResponse.toWeb(latest).text())).toContain("new");
      // An explicit key that was pruned stays gone.
      const stale = yield* invoke(`/api/papilot/projects/${project.projectId}/builds/old/pdf`);
      expect(stale.status).toBe(404);
    }).pipe(
      Effect.provide(switchingLayer),
      Effect.ensuring(Effect.sync(() => workspace.cleanup())),
    );
  });
});
