# Phase 1 Backend API (`@papilot/contracts`, `@papilot/latex`, `@papilot/server`)

Integration reference for WS-1.3 (`papilot/web`) and future mobile/desktop clients consuming the core paper loop on the Papilot server.

---

## 1. Overview & Client Wiring

`@papilot/server` registers itself via the generic `ServerExtensionRegistry` (`@t3tools/shared/serverExtensions`) when `apps/server/src/binCli.ts` imports `@papilot/server`:

- **SQLite database**: `<stateDir>/papilot.sqlite` (separate from T3's `statev2.sqlite`, with its own migration ledger `effect_sql_migrations`).
- **Environment capabilities**: `ExecutionEnvironmentCapabilities.extensions` includes `{ papilot: true, "papilot.manuscript": true }`.
- **WebSocket RPC group**: `PapilotRpcGroup` (`@papilot/contracts`) is merged into the server's active WebSocket RPC group alongside `WsRpcGroup`, using the exact same WebSocket connection and `RpcScopeAuthorization` middleware.
- **Client RPC handle**: Create a typed client from an existing `RpcSession` (`@t3tools/client-runtime`) without modifying `WsRpcGroup`:

```ts
import { PAPILOT_RPC_SCOPES, PapilotRpcGroup } from "@papilot/contracts";
import { registerClientGuardedRpcScopes } from "@t3tools/contracts";

// Call once during extension bootstrap (e.g. in @papilot/web):
registerClientGuardedRpcScopes(PAPILOT_RPC_SCOPES);

// Given an active RpcSession from @t3tools/client-runtime:
const papilotClient = await session.makeExtensionClient(PapilotRpcGroup);
```

- **Project lifecycle hook**: When a T3 project is registered (`ProjectService.create`), `@papilot/server` automatically inspects `project.workspaceRoot` for a root `.tex` file (respecting `.latexmkrc` `@default_files`, preferred root names, and `\documentclass` + `\begin{document}`) and creates its `paper_projects` row in `papilot.sqlite` if found. Non-TeX projects are left untouched. Deleting a T3 project (`ProjectService.deleteProject`) cancels its compile and cleans up its `paper_projects`, `manuscript_builds`, `annotations`, `annotation_group_instructions` and `anchor_sources` rows and build files.

---

## 2. Error Contract

Every RPC method can fail with either:

- `EnvironmentAuthorizationError` (`@t3tools/contracts`) when the caller lacks the required scope, or
- `PapilotRpcError` (`@papilot/contracts`):
  ```ts
  {
    _tag: "PapilotRpcError",
    code: "not_found" | "invalid_input" | "conflict" | "build_failed" | "unavailable" | "internal_error",
    message: string,
    details?: string[],
  }
  ```

---

## 3. WebSocket RPC Methods (`PapilotRpcGroup`)

All constants live in `PAPILOT_WS_METHODS` (`@papilot/contracts`) and their scopes in `PAPILOT_RPC_SCOPES`.

### 3.1 Paper Projects

| Method                    | Scope                   | Payload                                                               | Success                                                                                            | Notes                                                                                                         |
| ------------------------- | ----------------------- | --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `papilot.paper.get`       | `orchestration:read`    | `{ projectId }`                                                       | `{ paper: PaperProject \| null }`                                                                  | Reads the `paper_projects` row (`null` for non-paper projects).                                               |
| `papilot.paper.list`      | `orchestration:read`    | `{}`                                                                  | `{ papers: PaperProject[] }`                                                                       | Lists all registered paper projects ordered by `updatedAt` desc.                                              |
| `papilot.paper.configure` | `orchestration:operate` | `{ projectId, main?, engine?, sourceDir?, haltOnError?, latexmkrc? }` | `PaperProject`                                                                                     | Creates or updates the paper row; validates `main` stays inside `workspaceRoot`; emits `paper_updated`.       |
| `papilot.paper.detect`    | `orchestration:operate` | `{ projectId }`                                                       | `{ main: string \| null, engine: LatexEngine, candidates: string[], paper: PaperProject \| null }` | Re-scans `workspaceRoot` for root `.tex` candidates and creates the paper row if missing and a root is found. |

`PaperProject`:

```ts
{
  projectId: ProjectId,
  main: string,                      // workspace-relative posix path, e.g. "main.tex"
  engine: "pdflatex" | "xelatex" | "lualatex",
  sourceDir: string,
  haltOnError: boolean,
  latexmkrc: string | null,
  createdAt: number,
  updatedAt: number,
}
```

### 3.2 Manuscript Builds, Problems, Log & Documents

`threadId` selects the checkout: a thread with its own worktree compiles, serves and SyncTeX-maps that worktree, with its own build directory and latest build; without a `threadId`, or for a thread working in the project root, the project root is used. The project's paper comes from the project root. A worktree that lacks that root document builds the one it has instead, under the project's engine and latexmkrc settings, without saving it as the project's paper, so opening a branch never changes what the project root builds. A `document` passed to compile must exist in the checkout being built.

| Method                              | Scope                   | Payload                                       | Success                                                                        | Notes                                                                                                                                                                                         |
| ----------------------------------- | ----------------------- | --------------------------------------------- | ------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `papilot.manuscript.get`            | `filesystem:read`       | `{ projectId, document?, threadId? }`         | `ManuscriptSnapshot`                                                           | One-shot snapshot: `paper`, `build`, `annotations`, `groupInstructions`, `problems` (counts), `outline`, `sequence`.                                                                          |
| `papilot.manuscript.subscribe`      | `filesystem:read`       | `{ projectId, document?, threadId? }`         | **Stream** of `ManuscriptStreamEvent`                                          | Subscribes before snapshotting; emits `{ type: "snapshot", sequence, snapshot }` then live deltas with strictly increasing `sequence`.                                                        |
| `papilot.manuscript.compile`        | `orchestration:operate` | `{ projectId, document?, threadId?, force? }` | `ManuscriptBuild`                                                              | Runs latexmk for the active document; requests during a compile coalesce into one follow-up. `force: true` is Clean rebuild (wipes the build directory first). See `compile-cache-design.md`. |
| `papilot.manuscript.cancelCompile`  | `orchestration:operate` | `{ projectId }`                               | `{ cancelled: boolean }`                                                       | Aborts an active or queued build for `projectId` and publishes a terminal `build_updated` event.                                                                                              |
| `papilot.manuscript.problems`       | `orchestration:read`    | `{ projectId, document?, threadId? }`         | `ManuscriptProblems`                                                           | Full parsed & SyncTeX-located `BuildProblem[]` list (`status`, `key?`, `failureId?`, `problems`, `log`).                                                                                      |
| `papilot.manuscript.log`            | `orchestration:read`    | `{ projectId, document?, threadId? }`         | `{ key?, log: string }`                                                        | Bounded, scrubbed TeX build log (absolute cache paths stripped).                                                                                                                              |
| `papilot.manuscript.documents`      | `filesystem:read`       | `{ projectId }`                               | `{ document: string \| null, files: Array<{ path: string, root?: true }> }`    | All `.tex` files in the workspace, marking independently buildable root documents with `root: true`.                                                                                          |
| `papilot.manuscript.chooseDocument` | `orchestration:operate` | `{ projectId, document }`                     | `PaperProject`                                                                 | Switches active root `.tex` document, re-detects engine/latexmkrc, emits `paper_updated` and `outline_updated`.                                                                               |
| `papilot.outline.get`               | `filesystem:read`       | `{ projectId, document?, threadId? }`         | `OutlineResult` (`{ document, nodes: OutlineHeading[], warnings, signature }`) | Flat section/chapter/part outline with `parent` pointers and line ranges resolved across `\input`, `\include`, `\subfile`, and `\import`.                                                     |

`ManuscriptBuild`:

```ts
{
  status: "idle" | "building" | "ready" | "failed",
  key?: string,
  pages?: Array<[widthPt: number, heightPt: number]>,
  builtAt?: number,
  error?: string,
  failureId?: string,
  current: boolean,
  problems?: { errors: number, warnings: number, minor: number },
  progress?: { step: "tex" | "bibliography" | "pdf", pass: number, pages: number, total: number | null, startedAt: number },
  document?: string,
  pdfUrl?: string,      // "/api/papilot/projects/:projectId/builds/:buildKey/pdf"
  synctexUrl?: string,  // "/api/papilot/projects/:projectId/builds/:buildKey/synctex"
}
```

### 3.3 Live Stream (`papilot.manuscript.subscribe`)

Every event carries a per-project monotonic `sequence: number`:

- `{ type: "snapshot", sequence, snapshot: ManuscriptSnapshot }` — always emitted first.
- `{ type: "paper_updated", sequence, paper: PaperProject | null }`
- `{ type: "build_updated", sequence, build: ManuscriptBuild }`
- `{ type: "build_progress", sequence, progress: BuildProgress }`
- `{ type: "problems_updated", sequence, problems: BuildProblemCounts }`
- `{ type: "outline_updated", sequence, outline: OutlineResult | null }`
- `{ type: "annotation_upserted", sequence, annotation: Annotation }`
- `{ type: "annotation_removed", sequence, annotationId: string }`
- `{ type: "annotations_replaced", sequence, annotations: Annotation[], groupInstructions: Record<string, string> }`

Notes are stored as made and placed per subscriber, on its checkout's latest build: a note made on an older build moves with its source lines (followed through the edits since its saved revision, or found again by its quote), and carries `detached: true` when its text is gone, including when the followed lines no longer read as its quote. Boxed text is typeset away from where it is written (acmart sets the abstract inside `\maketitle`), so SyncTeX points at the wrong line: a new note whose quote isn't on the SyncTeX lines takes the one place in the build's source files that holds it, and on later builds stays where it was marked while that text is still written in a file the build reads. Each ready build re-sends the notes as `annotations_replaced`.

### 3.4 Annotations & Color Groups

Annotation `kind` is `"text" | "rect" | "point" | "delete"`. Color `group` is `"yellow" | "green" | "purple" | "orange" | "red"` (legacy `"blue"` is accepted and normalized to `"yellow"`). Coordinates in `rect` / `rects` are normalized `[x0, y0, x1, y1]` in `[0, 1]` on 0-based `page`.

| Method                                     | Scope                   | Payload                                                                                                                           | Success                                                                    | Notes                                                                                                                                                                                                                                                                                                                                                   |
| ------------------------------------------ | ----------------------- | --------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `papilot.annotations.list`                 | `orchestration:read`    | `{ projectId, document?, includeDeleted? }`                                                                                       | `{ annotations: Annotation[], groupInstructions: Record<string, string> }` | Lists active (or all) annotations + color-group instructions.                                                                                                                                                                                                                                                                                           |
| `papilot.annotations.create`               | `orchestration:operate` | `{ projectId, key, document?, kind?, page, rect, rects?, comment, quote?, group?, groupInstruction?, stamp?, context?, source? }` | `Annotation`                                                               | Defaults `kind` to `"text"`; reads the source lines under the mark from the `key` build's SyncTeX and records `source` (with its revision and page place) and `document`, which defaults to the paper's root and is refused when there is no paper or the document is missing from the checkout the `key` build came from; emits `annotation_upserted`. |
| `papilot.annotations.update`               | `orchestration:operate` | `{ projectId, annotationId, comment?, group?, groupInstruction?, stamp?, rect?, rects?, quote?, source? }`                        | `Annotation`                                                               | Updates active annotation (`null` clears `group`/`groupInstruction`/`stamp`); emits `annotation_upserted`.                                                                                                                                                                                                                                              |
| `papilot.annotations.delete`               | `orchestration:operate` | `{ projectId, annotationId }`                                                                                                     | `Annotation`                                                               | Soft-deletes (`deletedAt` set); emits `annotation_removed`.                                                                                                                                                                                                                                                                                             |
| `papilot.annotations.restore`              | `orchestration:operate` | `{ projectId, annotationId }`                                                                                                     | `Annotation`                                                               | Restores soft-deleted annotation; emits `annotation_upserted`.                                                                                                                                                                                                                                                                                          |
| `papilot.annotations.regroup`              | `orchestration:operate` | `{ projectId, ids: string[], group: NoteGroup \| null, groupInstruction? }`                                                       | `AnnotationBatchResult`                                                    | Moves notes to a color group or ungroups (`null`); emits `annotations_replaced`.                                                                                                                                                                                                                                                                        |
| `papilot.annotations.batchClear`           | `orchestration:operate` | `{ projectId, document?, ids? }`                                                                                                  | `AnnotationBatchResult`                                                    | Soft-deletes selected (or all active) notes, of exactly `document` when given, under a new `batch` UUID; emits `annotations_replaced`.                                                                                                                                                                                                                  |
| `papilot.annotations.batchUndoClear`       | `orchestration:operate` | `{ projectId, batch }`                                                                                                            | `AnnotationBatchResult`                                                    | Restores every note cleared under `batch`; emits `annotations_replaced`.                                                                                                                                                                                                                                                                                |
| `papilot.annotations.setGroupInstructions` | `orchestration:operate` | `{ projectId, instructions: Record<string, string \| null> }`                                                                     | `{ groupInstructions: Record<string, string> }`                            | Upserts or clears (`null`/empty) per-color-group instructions; emits `annotations_replaced`.                                                                                                                                                                                                                                                            |

### 3.5 SyncTeX & Reading Anchors

| Method                    | Scope                   | Payload                                                          | Success                                                                                 | Notes                                                                                                                                                                                   |
| ------------------------- | ----------------------- | ---------------------------------------------------------------- | --------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `papilot.synctex.forward` | `filesystem:read`       | `{ projectId, buildKey?, file, line, endLine?, nearPage? }`      | `{ buildKey, boxes: SynctexBox[], place: SourcePlace \| null }`                         | Maps bounded positive integer source line(s) (`1..1_000_000`, max span 40) in workspace-relative `file` to PDF boxes and a normalized `SourcePlace`. Defaults `buildKey` to `"latest"`. |
| `papilot.synctex.inverse` | `filesystem:read`       | `{ projectId, buildKey?, page, x, y, normalized? }`              | `{ buildKey, hits: Array<{ file, line }>, primary: { file, lines, excerpt? } \| null }` | Maps 0-based `page` + `(x, y)` (in PDF big points, or `0..1` when `normalized: true`) to canonically-contained workspace `.tex` file and line(s).                                       |
| `papilot.anchors.capture` | `orchestration:operate` | `{ projectId, buildKey?, page, rect, quote? }`                   | `{ source: SourceAnchor \| null }`                                                      | Inverse-SyncTeX lookup + durable SHA-256 source snapshot stored in `anchor_sources`.                                                                                                    |
| `papilot.anchors.resolve` | `filesystem:read`       | `{ projectId, buildKey?, anchors: Array<{ id, source, near }> }` | `{ anchors: Array<{ id, place: SourcePlace \| null }> }`                                | Diffs stored source snapshot against current file, follows lines, maps forward via SyncTeX, and verifies return trip (`null` if deleted/commented/ambiguous).                           |

### 3.6 Settings, Quick Notes & LaTeX Environment

| Method                        | Scope                | Payload                             | Success                                                                                                                                            | Notes                                                                                                       |
| ----------------------------- | -------------------- | ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `papilot.settings.get`        | `orchestration:read` | `{}`                                | `PapilotSettings`                                                                                                                                  | `{ compiler, quickNotes, indirectChanges }`.                                                                |
| `papilot.settings.update`     | `settings:write`     | `{ quickNotes?, indirectChanges? }` | `PapilotSettings`                                                                                                                                  | Validates `quickNotes.length <= 8` and unique IDs.                                                          |
| `papilot.quickNotes.get`      | `orchestration:read` | `{}`                                | `{ quickNotes: QuickNote[] }`                                                                                                                      | Returns active quick-note stamps (defaults to 5 presets: `polish`, `tighten`, `runt`, `connect`, `verify`). |
| `papilot.quickNotes.set`      | `settings:write`     | `{ quickNotes: QuickNote[] }`       | `{ quickNotes: QuickNote[] }`                                                                                                                      | Replaces quick-note list (max 8, unique non-empty IDs).                                                     |
| `papilot.system.requirements` | `diagnostics:read`   | `{}`                                | `{ platform: string, checks: Array<{ id: "git" \| "latexmk" \| "synctex" \| "tex-engine", ok: boolean, failureReason?: "timeout" \| "failed" }> }` | Probes required binaries with timeout retry.                                                                |

---

## 4. Authenticated HTTP Artifact Routes

Served on the same origin as the T3 server (works identically across local, LAN, Tailscale, and T3 Connect relay):

| Route                                                       | Methods       | Auth Scope           | Content-Type                                                                   |
| ----------------------------------------------------------- | ------------- | -------------------- | ------------------------------------------------------------------------------ |
| `/api/papilot/projects/:projectId/builds/:buildKey/pdf`     | `GET`, `HEAD` | `orchestration:read` | `application/pdf`                                                              |
| `/api/papilot/projects/:projectId/builds/:buildKey/synctex` | `GET`, `HEAD` | `orchestration:read` | `application/gzip` (`.synctex.gz`) or `text/plain; charset=utf-8` (`.synctex`) |

Behavior:

- **Authentication**: Uses T3's standard HTTP/media session authentication (`Authorization: Bearer`/`DPoP`, browser session cookie, or `?wsTicket=` media ticket). Unauthenticated requests return `401`; missing `orchestration:read` returns `403`.
- **`buildKey`**: Pass either the exact `build.key` from `ManuscriptBuild` (returns `Cache-Control: private, max-age=31536000, immutable`) or `"latest"` (resolves the active document's latest ready build with `Cache-Control: private, no-cache`).
- **Headers & Streaming**:
  - `Accept-Ranges: bytes` + `Range: bytes=start-end` → `206 Partial Content` with `Content-Range` (or `416 Range Not Satisfiable` for out-of-bounds ranges).
  - Weak `ETag` + `If-None-Match` → `304 Not Modified`.
  - `X-Content-Type-Options: nosniff` and `X-Papilot-Build-Key: <resolvedKey>`.
  - Returns `404` if the project/build/artifact does not exist on disk.
