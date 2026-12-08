# `@papilot/library`

Pure, dependency-injected literature library, bibliography verification, Zotero sync, citation-check, and evidence-mark package ported from Papilot 0.15.

All algorithms, network policies (timeouts, per-host pacing, `User-Agent`, `backoff`/`retry-after`, and SSRF rules), and data shapes are preserved from 0.15 without coupling to Fastify, the old `Store`/`Workspace`, or `@papilot/contracts`.

## Package Layout

| Subpath                             | Contents                                                                                                                                                                                                    |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@papilot/library` (`src/index.ts`) | Full public API (types, interfaces, core modules, default Node adapters)                                                                                                                                    |
| `@papilot/library/bib`              | BibTeX parser (`parseBib`), `entryChanges`, `entrySpans`, `uncomment`, `citations`, `citingSentences`, `uncitedSentences`, `documentFiles`, `bibliographyEntries`, `referenceChanges`, `bibliographyReport` |
| `@papilot/library/verify`           | LaTeX-to-plain text, author/title matching, DOI/arXiv extraction, guarded & paced `Http` client, `checkEntry` (doi.org / Crossref / DBLP / arXiv), `ReferenceChecker` (with `onChange`), `Confirmations`    |
| `@papilot/library/zotero`           | Local Zotero `prefs.js` discovery (`findZotero`, using `process.env` by default on Windows), WAL-consistent SQLite reader (`readZotero`, Better BibTeX keys, `itemFacts`)                                   |
| `@papilot/library/zotero-web`       | Zotero Web API v3 client (`checkKey`, incremental `syncAccount`, `webItems`, `webCounts`, `AccountStore`)                                                                                                   |
| `@papilot/library/library`          | Content-addressed PDF store (`Library`, with `onChange`), OpenAlex/arXiv open-access discovery, HTML `citation_pdf_url` extraction, SSRF guard (`publicUrl`, `publicAddress`), PDF text indexing cache      |
| `@papilot/library/net`              | Shared SSRF-guarded, DNS-pinning transport (`guardedFetch`, `publicUrl`, `publicAddress`) used by both `Library` and `Http` on initial requests and every redirect hop                                      |
| `@papilot/library/citations`        | `CitationChecks` persistence, `citingReport`, `recordCitation`                                                                                                                                              |
| `@papilot/library/citation-support` | Uncited-sentence passage index (`shelfIndex`, `candidates`), `sentenceIds`, `quote`, `CitationSuggestions`                                                                                                  |
| `@papilot/library/citation-check`   | `terms`, `passagesFor`, `parseResults`, `classifyAgentError`, `QuickCitationChecks` runner                                                                                                                  |
| `@papilot/library/evidence-marks`   | `pdfText`, `locateSentence`, `evidenceMarks`, `suggestionMarks`                                                                                                                                             |
| `@papilot/library/references`       | `PaperReferences` per-paper coordinator (realpath-contained `.tex`/`.bib` reading), `searchPdfSnapshot`, `searchLibraryPdfs`                                                                                |
| `@papilot/library/node`             | Default Node.js adapters (`createPinnedNodeFetch`/`nodeFetch`, `nodeDnsLookup`, `nodePlatform`, `nodeProcessEnv`, `nodeClock`, `nodeFileSystem`, `FileJsonStore`, `SqliteLibraryStore`, `noopLogger`)       |

## Injected Interfaces (`src/deps.ts`)

| Interface                   | Role                                                                                                                                      | Default Node Adapter (`@papilot/library/node`)                                               |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `FetchLike` (`PinnedFetch`) | Branded pinned HTTP transport used by `Http` and `Library` (plain `fetch` is rejected at compile time)                                    | `nodeFetch` (`createPinnedNodeFetch()`, `agent: false`, gzip/deflate/br decoding)            |
| `DnsLookup`                 | DNS resolution checked on every redirect hop by the SSRF guard (`publicAddress`) before fetching                                          | `nodeDnsLookup` (`node:dns` `lookup(..., { all: true, verbatim: true })`)                    |
| `Clock`                     | `now()`, `sleep(ms)`, `setTimeout`, `clearTimeout`, `yieldImmediate()` for pacing, backoff, TTLs, and batch progress throttling           | `nodeClock()`                                                                                |
| `FileSystem`                | Sync/async file I/O, streaming reads/writes, `realpathSync`, `homedir()`, `randomId()`                                                    | `nodeFileSystem()`                                                                           |
| `Logger`                    | Structured `debug`/`info`/`warn`/`error` sink (never logs API keys such as Zotero Web API keys)                                           | `noopLogger`                                                                                 |
| `PdfTextExtractor`          | `extract(pdfPath, key?) => Promise<PdfSnapshot>` extracting page/line text and bounding rects for PDF indexing and title/DOI verification | Provided by host (`PdfWorkerService` / host PDF worker)                                      |
| `AgentInvoker`              | `(request: AgentInvokeRequest) => Promise<{ reply, model }>` running read-only quick-model prompts for `QuickCitationChecks`              | Provided by host (T3 provider adapter)                                                       |
| `JsonStore<T>`              | `read() / write(value) / remove?()` persistence for `ReferenceChecker`, `Confirmations`, `CitationChecks`, `CitationSuggestions`          | `FileJsonStore<T>` (atomic temp-file + rename)                                               |
| `LibraryStore`              | Persistence for `Library` tables (`pdfs`, `links`, `rejected`, `misses`, `files`, `settings`)                                             | `SqliteLibraryStore` (`library.sqlite`, WAL, `busy_timeout=5000`)                            |
| `ZoteroAccountPersistence`  | Persistence for Zotero Web API credentials (`account`) and incremental sync cache (`cache`)                                               | `AccountStore` (`zotero-account.json` with `0o600` mode, `zotero-account-items.json`)        |
| `ZoteroReader`              | Local Zotero discovery (`find()`) and read-only item reading (`read(location)`)                                                           | `createNodeZoteroReader()` (`zotero.sqlite?immutable=1`, `better-bibtex.sqlite?immutable=1`) |
| `PaperProjectReader`        | Per-paper `resolveMainDocument(root)`, `resolveStateDir(root)`, and `buildOutline(read, main)` for `PaperReferences`                      | Provided by host (`@papilot/latex` + `ManuscriptService`)                                    |

## Wiring Needed by Future `LibraryService` (`papilot/server`)

`LibraryService` (`papilot/server/src/services/LibraryService.ts`, Effect service per `docs/papilot/architecture.md`) should compose `@papilot/library` as follows:

1. **Storage & persistence:**
   - Content-addressed PDF blobs and extracted text JSON live under `<ServerConfig.stateDir>/papilot/library/{files,text}` (shared across all papers).
   - Back `LibraryStore`, `JsonStore<StoredReferenceChecks>`, `JsonStore<StoredConfirmations>`, `JsonStore<StoredCitationChecks>`, `JsonStore<StoredCitationSuggestions>`, and `ZoteroAccountPersistence` on `papilot.sqlite` (`library_works`, `library_pdfs`, `library_misses`, `citation_findings`, `citation_suggestions`, `reference_confirmations`, plus secret/safe-storage for the Zotero Web API key) — or start with `SqliteLibraryStore` / `FileJsonStore` under `<ServerConfig.stateDir>/papilot/` while migrating tables.
   - Never log the Zotero Web API key in Effect logs, spans, or error messages.
2. **PDF text extraction (`PdfTextExtractor`):**
   - Implement `extract(pdfPath, key)` by delegating to `PdfWorkerService` (the host's PDF worker running off the main event loop).
3. **Paper project metadata (`PaperProjectReader`):**
   - `resolveMainDocument(root)`: read the registered paper's active root `.tex` file from `ManuscriptService` / `paper_projects`.
   - `resolveStateDir(root)`: map to per-project state under `<ServerConfig.stateDir>/papilot/projects/<projectId>` (or `papilot.sqlite` row scope via `confirmationsFor`, `citationChecksFor`, `citationSuggestionsFor`).
   - `buildOutline(read, main)`: delegate to `@papilot/latex`'s `buildOutline(read, main).nodes`.
4. **Quick-model invocation (`AgentInvoker`):**
   - Wrap T3's `ProviderAdapterRegistry` (respecting the chosen helper/quick model or thread model selection, streaming deltas to `onText`, and propagating `signal` cancellation).
5. **Lifecycle & subscriptions:**
   - Construct one process-wide `ReferenceChecker`, `Library`, `PaperReferences`, and `QuickCitationChecks` inside `Layer.scoped`, calling `library.stop()` and `quickChecks.stopAll()` in the finalizer.
   - Subscribe to `checker.onChange(...)` (`ReferenceCheckChangeEvent`), `library.onChange(...)` (`LibraryChangeEvent`), and `QuickCitationChecks`'s `source.onState` callbacks to publish `papilot.library.subscribe({ projectId })` deltas as each background verification, PDF download, text index, or Zotero sync finishes.
   - Hook into `ProjectService`'s `onProjectDeleted` seam to clear per-project confirmations, citation checks, and suggestions without deleting shared library PDFs still referenced by other papers.
   - Wire `PapilotToolkit` MCP tools (`library_list`, `library_search`, `library_read`, `library_add`, `citations_list`, `citation_record`) directly to `LibraryService` methods.

## Old Papilot 0.15 Route List to Expose

The future `LibraryService` RPC group (`papilot.library.*`), authenticated HTTP binary route (`/api/papilot/library/:hash/pdf`), and MCP tools replace the following Papilot 0.15 HTTP routes:

### Library & Bibliography

| Method & Path                               | Query / Body                                               | Responsibility                                                                                                                                     |
| ------------------------------------------- | ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/projects/:id/library`             | `?online=0\|1&retry=0\|1&poll=0\|1`                        | Return `LibraryReport` (`PaperReferences.libraryReport`) and enqueue missing verification/PDF lookups                                              |
| `POST /api/projects/:id/library/pdf`        | `?entry=<id>`, binary `application/pdf` body               | Upload author PDF (`Library.add`) to a specific entry or auto-match from first pages                                                               |
| `POST /api/projects/:id/library/remove`     | `{ entry: string }`                                        | Unlink and reject PDF for an entry (`Library.remove`)                                                                                              |
| `GET /api/projects/:id/library/search`      | `?q=<query>&cursor=<work:line>`                            | Paginated full-text search across the paper's cited PDFs (`searchLibraryPdfs`)                                                                     |
| `GET /api/projects/:id/library/pdfs/:hash`  | —                                                          | Stream cited PDF (`application/pdf`, `Cache-Control: private, max-age=31536000, immutable`) after verifying membership in the paper's bibliography |
| `POST /api/projects/:id/references/confirm` | `{ id: string, confirmed: boolean }`, `?online&retry&poll` | Toggle manual reference confirmation (`PaperReferences.confirmEntry`) and return updated `LibraryReport`                                           |

### Zotero (Global Across Papers)

| Method & Path                             | Query / Body                  | Responsibility                                                                               |
| ----------------------------------------- | ----------------------------- | -------------------------------------------------------------------------------------------- |
| `GET /api/library/zotero`                 | `?sync=0\|1`                  | Return `ZoteroStatus` (`Library.zoteroStatus`) and optionally trigger account sync           |
| `POST /api/library/zotero/account`        | `{ key: string }`             | Validate and store Zotero Web API key (`Library.connectZotero`) and return `ZoteroStatus`    |
| `POST /api/library/zotero/account/remove` | —                             | Disconnect Zotero Web account and purge downloaded account PDFs (`Library.disconnectZotero`) |
| `POST /api/library/zotero/location`       | `{ dataDir: string \| null }` | Override or clear local Zotero data directory (`Library.setZoteroDir`)                       |
| `POST /api/library/zotero/use`            | `{ use: boolean }`            | Enable or disable Zotero PDF matching globally (`Library.setUseZotero`)                      |

### Citation Checks, Suggestions & Evidence Marks

| Method & Path                                          | Query / Body                                         | Responsibility                                                                                                          |
| ------------------------------------------------------ | ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `POST /api/citation-checks`                            | `{ id, projectId, agent?, model?, effort?, title? }` | Create and start a citation-check thread/run (`QuickCitationChecks.start`)                                              |
| `POST /api/tasks/:id/citations/stop`                   | —                                                    | Abort an in-progress citation check (`QuickCitationChecks.stop`)                                                        |
| `POST /api/tasks/:id/citations/rerun`                  | `{ agent?, model?, effort? }`                        | Re-run a citation check with an optional model override                                                                 |
| `POST /api/tasks/:id/citations/show`                   | `{ show: boolean }`                                  | Toggle whether a citation check's findings/suggestions appear as margin marks on the manuscript PDF                     |
| `POST /api/projects/:id/citations/forget`              | `{ id: string, key: string }`, `?online&retry&poll`  | Forget a citation verdict (`PaperReferences.forgetFinding`) and return updated `LibraryReport`                          |
| `POST /api/projects/:id/citations/suggestions/dismiss` | `{ id: string }`, `?online&retry&poll`               | Permanently dismiss an uncited-sentence suggestion (`CitationSuggestions.dismiss`) and return updated `LibraryReport`   |
| `GET /api/projects/:id/manuscript/evidence`            | `?key=<buildKey>`                                    | Project active citation findings and uncited suggestions onto manuscript PDF lines (`evidenceMarks`, `suggestionMarks`) |

### Review-Round Reference Routes (Engine 0.15)

| Method & Path                                             | Responsibility                                                                                                                          |
| --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/tasks/:name/rounds/:number/references`          | Return `ReferenceChecks` + `Confirmations` for a review round's added/modified bibliography entries (`referenceChanges`, `checkInputs`) |
| `POST /api/tasks/:name/rounds/:number/references/confirm` | Confirm or unconfirm a review-round reference entry                                                                                     |
