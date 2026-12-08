# `@papilot/overleaf`

Pure, dependency-injected Overleaf live-sync library ported from Papilot 0.15 (`src/server/overleaf/*`). It owns operational transformation (`sharejs-text-ot` and `history-ot`), three-way merging, file filtering and atomic local I/O, author attribution and coauthor presence, the Socket.IO 0.9 / HTTP Overleaf protocol, local browser cookie discovery, file-backed persistence, the per-paper `PaperSync` engine, and the multi-paper `OverleafCoordinator`.

Fastify routes and application-level Effect service wiring are intentionally excluded; they belong in `papilot/server` as an Effect `OverleafService`.

## Injected interfaces

All external boundaries are defined in [`src/types.ts`](./src/types.ts) with default Node implementations so callers and tests can substitute them:

| Interface                  | Role                                                                                                                                         | Default implementation                                                               |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `OverleafFileSystem`       | Synchronous file reads/writes, directory scans, symlink/realpath verification, renames, and `platform` for Windows filename rules            | `nodeFileSystem` (`node:fs`)                                                         |
| `OverleafClock`            | Wall-clock timestamps (`now`) and timer scheduling (`setTimeout` / `clearTimeout` / `setInterval` / `clearInterval`)                         | `systemClock`                                                                        |
| `OverleafPersistence`      | Accounts (session cookies), links, content-addressed base snapshots, author spans, conflicts, and binary backups                             | `OverleafStore` / `FileOverleafStore` (`src/store.ts`, `0o700` dirs / `0o600` files) |
| `OverleafLogger`           | Non-fatal sync diagnostics (`warn`, optional `debug`); never receives cookie values                                                          | `noopLogger`                                                                         |
| `OverleafHttpTransport`    | Low-level HTTP/HTTPS request execution with byte-limit, timeout, `AbortSignal`, `onHeaders` (header-time cookie rotation), and proxy `Agent` | `nodeHttpTransport` (`node:http` / `node:https`)                                     |
| `OverleafWebSocketFactory` | Creates an `OverleafWebSocket` for Socket.IO 0.9 with `perMessageDeflate: false`                                                             | `defaultWebSocketFactory` (`ws`)                                                     |
| `OverleafRepositoryProbe`  | `isBusy(root)` (Git merge/rebase/cherry-pick/revert check) and `ignored(root, files)` (`git check-ignore`)                                   | Caller-supplied (no default `git` spawn)                                             |
| `OverleafProjectLookup`    | `getPath(projectId)` and `listIds()` mapping Papilot/T3 project IDs to local folders                                                         | Caller-supplied                                                                      |
| `OverleafBrowserProvider`  | `sessions(origin)`, `cookies(origin, browserId, signal)`, and `cleanupCopies()`                                                              | `createBrowserProvider()` (`src/browsers.ts`)                                        |
| `SyncHooks`                | Per-`PaperSync` callbacks (`changed`, `busy`, `ignored`, `status`, `presence`)                                                               | Caller-supplied (wired automatically by `OverleafCoordinator`)                       |

Additional transport hooks on `PaperSyncDeps` / `OverleafCoordinatorDeps`: `proxyForUrl?: (url: string) => string` (defaults to `getProxyForUrl` reading `HTTPS_PROXY`/`HTTP_PROXY`/`ALL_PROXY`/`NO_PROXY`).

## Wiring the future `OverleafService` in `papilot/server`

The future Effect `OverleafService` (`papilot/server/src/services/OverleafService.ts`) should be a thin Effect layer around `OverleafCoordinator` (or directly around `PaperSync` fibers if timers are replaced with Effect schedules):

1. **Persistence (`OverleafPersistence`)**:
   - Either instantiate `new OverleafStore(path.join(papilotDataDir, "overleaf"))` (preserving `0o700`/`0o600` permissions on `accounts.json` and per-link snapshots) or back `OverleafPersistence` with `papilot.sqlite` tables while keeping session cookies encrypted/user-only.
2. **Project lookup (`OverleafProjectLookup`)**:
   - Resolve `getPath(projectId)` and `listIds()` from T3's project registry (`ProjectService` / workspace root) so Overleaf links refer to T3 projects by ID.
   - Hook T3's `onProjectDeleted(projectId)` extension seam to call `coordinator.removed(projectId)` (and `coordinator.moved(projectId)` if a workspace folder moves).
3. **Repository probe (`OverleafRepositoryProbe`)**:
   - Implement `isBusy(root)` by checking `.git` (handling `.git` gitdir worktree pointer files) for `MERGE_HEAD`, `rebase-merge`, `rebase-apply`, `CHERRY_PICK_HEAD`, or `REVERT_HEAD`.
   - Implement `ignored(root, files)` via `git check-ignore --stdin -z` with NUL-separated paths.
4. **Browser cookie discovery (`OverleafBrowserProvider`)**:
   - Wire `createBrowserProvider()` for local desktop/host sessions.
   - **Security invariant (must be preserved at the server boundary):** `coordinator.browsers(origin, { local })` and `coordinator.signInWithBrowser(origin, browser, { local, signal })` enforce the local-host access policy in the package (returning `[]` and rejecting with `403` when `local` is `false` without touching browser cookie stores or Keychain). The server boundary in `papilot/server` **must** compute `local` strictly from the incoming connection/request origin (never from client-supplied headers or RPC payloads) and preserve both responses (`sessions: []` and `403`) for remote/relay/Tailscale callers.
   - Forward request cancellation (`AbortSignal` / Effect fiber interruption) into `signInWithBrowser(origin, browser, { local, signal })` so closing the sign-in dialog cancels any waiting Keychain prompt.
   - Call `removeCookieCopies()` on server startup (already invoked by `coordinator.start()`).
   - Never log cookies or include raw cookie values in errors, traces, or telemetry.
5. **Reactive events & streams**:
   - Wire `onStatusChange` and `onPresence` into Effect `PubSub` / `Stream` backing `papilot.overleaf.subscribe({ projectId? })`.
   - Wire `onFilesChanged(projectId)` to trigger manuscript rebuild/file-change invalidation in `papilot/server`.
   - Expose `coordinator.authors(projectId, file, text)` to the LaTeX source editor RPC (`papilot.source.*`) and `coordinator.cursors()` to presence subscriptions.
6. **Lifecycle**:
   - Start inside `Effect.acquireRelease`: call `coordinator.start(isPendingImport)` on acquire and `Effect.promise(() => coordinator.stop())` on release so base snapshots flush cleanly on shutdown.
   - Coordinate import reservations with the future `PaperImport` service via `download(url, root)`, `finishImport(linkId, register)`, `attach(linkId, projectId)`, and `discard(linkId)`.
7. **Error mapping**:
   - Any error carrying `{ signIn: origin }` (or `SignInError` on authenticated endpoints) must return an auth-required error (`401` with `{ error, signIn: origin }`) so the UI can prompt in-place sign-in for that origin.
   - Other client-facing `4xx` errors (`statusCode < 500`) return their `statusCode`; generic validation/domain errors return `400`.

## Old Fastify routes to expose

From Papilot 0.15 `src/server/overleaf/routes.ts` (to be exposed as `papilot.overleaf.*` RPCs and/or HTTP endpoints in `papilot/server`):

| Method | Path                                                      | Behavior & notes                                                                                                                                                                                                                                                                                                                                                                          |
| ------ | --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET`  | `/api/overleaf`                                           | Returns `OverleafState` (`{ accounts, syncs }`).                                                                                                                                                                                                                                                                                                                                          |
| `POST` | `/api/overleaf/sign-in`                                   | Body `{ origin?, cookies?, browser?, fresh? }`. Without `browser`: calls `signIn(origin, cookies, fresh)` (`fresh: true` for isolated desktop sign-in window; otherwise shared browser cookie). With `browser`: **local-host only** (`403` for remote callers), cancels Keychain prompt if client closes connection, calls `signInWithBrowser(origin, browser, { local: true, signal })`. |
| `POST` | `/api/overleaf/browsers`                                  | Body `{ origin? }`. `POST` (not `GET`) so CSRF protection applies before copying cookie DBs. **Local-host only**: calls `browsers(origin, { local })`, returning `{ sessions: [] }` for remote callers and `{ sessions }` locally.                                                                                                                                                        |
| `POST` | `/api/overleaf/sign-out`                                  | Body `{ origin? }`. Calls `signOut(origin)`; only posts `/logout` to Overleaf when `!account.shared`. Returns updated `OverleafState`.                                                                                                                                                                                                                                                    |
| `GET`  | `/api/overleaf/projects`                                  | Query `?origin=`. Lists non-archived, non-trashed projects (`POST /api/project` with fallback to `GET /user/projects`). Returns `{ projects }`; `401` + `{ signIn }` if signed out.                                                                                                                                                                                                       |
| `POST` | `/api/projects/:id/overleaf/compare`                      | Body `{ url, replace? }`. Validates target, joins invitation/token link if needed, compares local folder vs Overleaf without modifying files. Returns `OverleafComparison & { origin, overleafId }`.                                                                                                                                                                                      |
| `POST` | `/api/projects/:id/overleaf/link`                         | Body `{ url, choice: "overleaf" \| "local", replace? }`. Links paper (optionally replacing an existing link) and starts `PaperSync`. Returns `OverleafState`.                                                                                                                                                                                                                             |
| `POST` | `/api/projects/:id/overleaf/unlink`                       | Stops sync, removes link metadata, leaves local and remote files untouched. Returns `OverleafState`.                                                                                                                                                                                                                                                                                      |
| `POST` | `/api/projects/:id/overleaf/retry`                        | Wakes a paused/offline/signed-out/no-access sync immediately. Returns `OverleafState`.                                                                                                                                                                                                                                                                                                    |
| `POST` | `/api/projects/:id/overleaf/conflicts/:conflict/use-mine` | Restores the local text passage or backed-up binary for `:conflict` and dismisses it. Returns `OverleafState`.                                                                                                                                                                                                                                                                            |
| `POST` | `/api/projects/:id/overleaf/conflicts/:conflict/dismiss`  | Discards `:conflict` and removes any stored backup. Returns `OverleafState`.                                                                                                                                                                                                                                                                                                              |

## Security & trust boundaries

- **Atomic writes & ancestor symlink races (`src/files.ts`):** `write()` validates path containment and symlink-free ancestors, creates temp siblings with `O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW`, re-verifies parent containment before write and before rename, cleans up partial temp files on write failure (e.g., `ENOSPC`), and verifies after rename that `realpathSync(target)` stays inside `realpathSync(root)` (removing the redirected file and failing if not). Because Node.js does not expose `openat(2)`/`renameat(2)`, a tiny residual TOCTOU window remains if an ancestor directory is concurrently replaced between verification and the syscall; exploiting it requires an attacker who already has local write access to the project tree.
- **Session cookies (`src/http.ts`, `src/store.ts`, `src/browsers.ts`):** Cookie values are never logged or embedded in error messages. Rotated `Set-Cookie` headers are persisted immediately when headers arrive via read-merge-write deltas so concurrent syncs never clobber newer sessions, and persistence errors route through the request/socket error path rather than escaping async callbacks.
- **Local-only browser discovery (`src/coordinator.ts`):** `browsers(origin, { local })` and `signInWithBrowser(origin, browser, { local, signal })` enforce the local-caller requirement inside the library (`[]` and `403` when `local` is `false`); `papilot/server` must derive `local` strictly from the transport origin.
