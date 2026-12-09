// @effect-diagnostics nodeBuiltinImport:off -- Streams PDF/SyncTeX files with backpressure via node:fs ReadStream.
import * as NodeFS from "node:fs";

import * as NodeStream from "@effect/platform-node/NodeStream";
import { AuthOrchestrationReadScope, type ProjectId } from "@t3tools/contracts";
import * as ServerExtensions from "@t3tools/shared/serverExtensions";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import { ManuscriptService } from "../services/ManuscriptService.ts";

const MANUSCRIPT_ARTIFACT_PATTERN =
  /^\/api\/papilot\/projects\/([^/]+)\/builds\/([^/]+)\/(pdf|synctex)$/;

const ARTIFACT_STREAM_CHUNK_BYTES = 64 * 1024;

interface ParsedByteRange {
  readonly _tag: "Range";
  readonly start: number;
  readonly end: number;
}

interface UnsatisfiableByteRange {
  readonly _tag: "Unsatisfiable";
}

function parseByteRange(
  header: string,
  totalSize: number,
): ParsedByteRange | UnsatisfiableByteRange | null {
  const trimmed = header.trim();
  if (!trimmed.startsWith("bytes=")) return null;
  const spec = trimmed.slice("bytes=".length).trim();
  if (spec.includes(",")) return null;
  const dash = spec.indexOf("-");
  if (dash < 0) return null;
  const startRaw = spec.slice(0, dash).trim();
  const endRaw = spec.slice(dash + 1).trim();

  if (totalSize <= 0) return { _tag: "Unsatisfiable" };

  if (startRaw === "") {
    const suffix = Number(endRaw);
    if (!Number.isInteger(suffix) || suffix <= 0) return { _tag: "Unsatisfiable" };
    const start = Math.max(0, totalSize - suffix);
    return { _tag: "Range", start, end: totalSize - 1 };
  }

  const start = Number(startRaw);
  const end = endRaw === "" ? totalSize - 1 : Number(endRaw);
  if (
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 0 ||
    start >= totalSize ||
    end < start
  ) {
    return { _tag: "Unsatisfiable" };
  }
  return { _tag: "Range", start, end: Math.min(end, totalSize - 1) };
}

function matchesIfNoneMatch(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  if (header.trim() === "*") return true;
  const normalize = (value: string) => value.trim().replace(/^W\//, "");
  const expected = normalize(etag);
  return header.split(",").some((candidate) => normalize(candidate) === expected);
}

function weakEtag(stat: NodeFS.Stats): string {
  return `W/"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
}

function decodeSegment(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

function parseRequestPathname(rawUrl: string): string | null {
  try {
    return new URL(rawUrl, "http://localhost").pathname;
  } catch {
    return null;
  }
}

// Streams from the handle that was stat'ed, so size and bytes always come from the same file.
function streamFileSlice(
  handle: NodeFS.promises.FileHandle,
  range?: { readonly start: number; readonly end: number },
) {
  return NodeStream.fromReadable<Uint8Array, Error>({
    evaluate: () =>
      handle.createReadStream({
        autoClose: false,
        highWaterMark: ARTIFACT_STREAM_CHUNK_BYTES,
        ...(range !== undefined ? { start: range.start, end: range.end } : {}),
      }),
    onError: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  }).pipe(Stream.ensuring(closeHandle(handle)));
}

const closeHandle = (handle: NodeFS.promises.FileHandle) =>
  Effect.promise(() => handle.close().catch(() => undefined));

export const handleManuscriptArtifactRequest = Effect.fn(
  "PapilotHttp.handleManuscriptArtifactRequest",
)(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (request.method !== "GET" && request.method !== "HEAD") {
    return HttpServerResponse.empty({ status: 405, headers: { Allow: "GET, HEAD" } });
  }

  const host = yield* ServerExtensions.ServerExtensionHost;
  const manuscripts = yield* ManuscriptService;

  const auth = yield* host.authenticateHttpRequest(AuthOrchestrationReadScope).pipe(Effect.result);
  if (Result.isFailure(auth)) {
    return auth.failure;
  }

  const pathname = parseRequestPathname(request.url);
  if (pathname === null) {
    return HttpServerResponse.text("Bad Request", { status: 400 });
  }

  const match = MANUSCRIPT_ARTIFACT_PATTERN.exec(pathname);
  if (!match?.[1] || !match[2] || !match[3]) {
    return HttpServerResponse.text("Not Found", { status: 404 });
  }

  const rawProjectId = decodeSegment(match[1]);
  const buildKey = decodeSegment(match[2]);
  const kind = match[3] as "pdf" | "synctex";
  if (!rawProjectId || !buildKey) {
    return HttpServerResponse.text("Bad Request", { status: 400 });
  }

  // A build that commits between resolving and opening prunes the key just resolved, so
  // `latest` resolves again once and opens the new current key.
  const resolveAndOpen = Effect.fn("PapilotHttp.resolveAndOpenArtifact")(function* () {
    const artifact = yield* manuscripts
      .resolveBuildArtifact(rawProjectId as ProjectId, buildKey)
      .pipe(Effect.orElseSucceed(() => null));
    const path = artifact ? (kind === "pdf" ? artifact.pdfPath : artifact.synctexPath) : null;
    if (!artifact || !path) return null;
    const opened = yield* Effect.promise(() => NodeFS.promises.open(path, "r").catch(() => null));
    return opened ? { artifact, filePath: path, handle: opened } : null;
  });
  const opened =
    (yield* resolveAndOpen()) ?? (buildKey === "latest" ? yield* resolveAndOpen() : null);
  if (!opened) {
    return HttpServerResponse.text("Not Found", { status: 404 });
  }
  const { artifact, filePath, handle } = opened;
  const stat = yield* Effect.promise(() => handle.stat().catch(() => null));
  if (!stat || !stat.isFile()) {
    yield* closeHandle(handle);
    return HttpServerResponse.text("Not Found", { status: 404 });
  }

  const etag = weakEtag(stat);
  const isGzipSynctex = kind === "synctex" && filePath.endsWith(".gz");
  const contentType =
    kind === "pdf"
      ? "application/pdf"
      : isGzipSynctex
        ? "application/gzip"
        : "text/plain; charset=utf-8";

  const baseHeaders: Record<string, string> = {
    "Cache-Control":
      buildKey === "latest" ? "private, no-cache" : "private, max-age=31536000, immutable",
    ETag: etag,
    "Accept-Ranges": "bytes",
    "X-Content-Type-Options": "nosniff",
    "X-Papilot-Build-Key": artifact.buildKey,
  };

  if (matchesIfNoneMatch(request.headers["if-none-match"], etag)) {
    yield* closeHandle(handle);
    return HttpServerResponse.empty({
      status: 304,
      headers: baseHeaders,
    });
  }

  if (request.method === "HEAD") {
    yield* closeHandle(handle);
    return HttpServerResponse.empty({
      status: 200,
      headers: {
        ...baseHeaders,
        "Content-Type": contentType,
        "Content-Length": String(stat.size),
      },
    });
  }

  const rangeHeader = request.headers.range;
  if (rangeHeader) {
    const parsed = parseByteRange(rangeHeader, stat.size);
    if (parsed?._tag === "Unsatisfiable") {
      yield* closeHandle(handle);
      return HttpServerResponse.empty({
        status: 416,
        headers: {
          ...baseHeaders,
          "Content-Range": `bytes */${stat.size}`,
        },
      });
    }
    if (parsed?._tag === "Range") {
      const length = parsed.end - parsed.start + 1;
      return HttpServerResponse.stream(
        streamFileSlice(handle, { start: parsed.start, end: parsed.end }),
        {
          status: 206,
          contentType,
          contentLength: length,
          headers: {
            ...baseHeaders,
            "Content-Range": `bytes ${parsed.start}-${parsed.end}/${stat.size}`,
          },
        },
      );
    }
  }

  return HttpServerResponse.stream(streamFileSlice(handle), {
    status: 200,
    contentType,
    contentLength: stat.size,
    headers: baseHeaders,
  });
});

export const layerManuscriptRoutes = Layer.mergeAll(
  HttpRouter.add(
    "*",
    "/api/papilot/projects/:projectId/builds/:buildKey/pdf",
    handleManuscriptArtifactRequest(),
  ),
  HttpRouter.add(
    "*",
    "/api/papilot/projects/:projectId/builds/:buildKey/synctex",
    handleManuscriptArtifactRequest(),
  ),
);
