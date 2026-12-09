# Papilot Development Guide

Local toolchain, isolated dev workflows, verification commands, upstream sync procedure, and CI policy for `cu1ch3n/papilot3`.

## Toolchain

| Tool    | Version / Source                                                   | Notes                                                                                                      |
| ------- | ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| Node.js | `26.14.0` via `nvm`                                                | Pinned in `package.json` (`engines.node`). Run `source ~/.nvm/nvm.sh && nvm use 26.14.0` before commands.  |
| pnpm    | `12.26.0` global under Node 26.14.0                                | Node 26 does not ship `corepack`; install once with `npm install -g pnpm@12.26.0` while on Node `26.14.0`. |
| Vite+   | `node_modules/.bin/vp` (workspace `vite-plus`)                     | Invoked via `pnpm <script>` or `pnpm exec vp ...` (or install global `vp` from https://vite.plus).         |
| Rust    | Stable `cargo` (optional)                                          | Needed only for `native/resource-monitor` telemetry on first dev start and desktop builds.                 |
| TeX     | TeX Live / MacTeX with `latexmk` and `synctex` (optional for core) | Required when developing or testing Papilot manuscript compilation.                                        |

## First-time setup

```sh
source ~/.nvm/nvm.sh && nvm use 26.14.0
# One-time if pnpm 12.26.0 is not installed under this Node version:
npm install -g pnpm@12.26.0

pnpm install
```

- In T3 Code worktrees, wait while `.t3/setup-running` names a live PID; do not run `pnpm install` concurrently.
- Optional heavy runtimes are fetched only when needed: Electron (`pnpm --filter @t3tools/desktop ensure:electron`, ~200 MB) and Playwright Chromium (`node apps/web/node_modules/playwright/cli.js install --only-shell chromium`, ~350 MB).
- Never point a dev server at `~/.t3/userdata` (the maintainer's live T3 Code database).

## Running dev servers (isolated state and ports)

All dev scripts go through `scripts/dev-runner.ts`:

```sh
# Full stack (contracts + web + server), clean DB, explicit port offset:
PAPILOT_DEV_SEED=0 PAPILOT_PORT_OFFSET=20 pnpm dev --home-dir /tmp/papilot-dev

# Server only:
PAPILOT_DEV_SEED=0 PAPILOT_PORT_OFFSET=20 pnpm dev:server --home-dir /tmp/papilot-dev

# Web only (single-origin Vite proxy to the backend port for the same offset):
PAPILOT_PORT_OFFSET=20 pnpm dev:web

# Electron desktop + web (requires ensure:electron first):
PAPILOT_DEV_SEED=0 PAPILOT_PORT_OFFSET=20 pnpm dev:desktop --home-dir /tmp/papilot-dev
```

How `scripts/dev-runner.ts` resolves state and ports:

- **Home directory (`--home-dir` / `PAPILOT_HOME`):**
  1. `--home-dir <dir>` always wins (runtime state is stored under `<dir>/userdata`).
  2. Inside a **linked git worktree**, `dev-runner.ts` defaults to `<worktree>/.t3` (`packages/shared/src/devHome.ts`), which **outranks** an ambient `PAPILOT_HOME` env var so worktrees never accidentally share state. Pass `--home-dir` when overriding inside a worktree.
  3. In a **main checkout or plain clone**, `PAPILOT_HOME` is used unless it resolves to `~/.papilot3`, in which case `dev-runner.ts` strips it so dev state goes to `~/.papilot3/dev` rather than `~/.papilot3/userdata`.
- **Database seeding (`PAPILOT_DEV_SEED=0` / `--no-seed`):**
  - On first start in a linked worktree using `<worktree>/.t3`, if no `statev2.sqlite` or `state.sqlite` exists yet and `~/.papilot3/userdata/statev2.sqlite` is at most 500 MiB, `dev-runner.ts` seeds a pruned read-only copy via `apps/server/scripts/migrate-dev-db.ts`.
  - Pass `PAPILOT_DEV_SEED=0` or `--no-seed` for an empty database.
- **Port selection (`PAPILOT_PORT_OFFSET`):**
  - Base ports are `13773` (server) and `5733` (web).
  - Precedence: `PAPILOT_PORT_OFFSET` (integer ≥ 0) > `PAPILOT_DEV_INSTANCE` (numeric or hashed `1..3000`) > linked worktree path hash (`1..3000`) > `0`.
  - If a port is busy or browser-blocked (`FETCH_BAD_PORTS`), `dev-runner.ts` increments the offset until a free pair is found and logs the chosen values (`[dev-runner] mode=... serverPort=... webPort=... baseDir=...`).
  - Ambient `PAPILOT_PORT`, `PAPILOT_HOST`, and `VITE_DEV_SERVER_URL` are ignored by `dev-runner.ts` (agent shells inherit them from the parent server); use `--port`, `--host`, `--dev-url`, or `PAPILOT_PORT_OFFSET` instead.
  - Never set `VITE_HTTP_URL` or `VITE_WS_URL` in browser dev: Vite proxies `/api` and `/ws` single-origin (`PAPILOT_SINGLE_ORIGIN_DEV=1`).
- Use `--dry-run` to inspect resolved ports and `baseDir` without launching anything. Stop every dev server you start.

## Running old Papilot side by side

`~/papilot` is read-only reference material for agents (never edit or run it from agent sessions). When a maintainer compares old Papilot 0.15 side by side with `papilot3`, run old Papilot with its own port and data directory (`PAPILOT_PORT` defaults to `7274`; `PAPILOT_DATA` defaults to `.papilot` in a source checkout or `~/.papilot` for the CLI):

```sh
# In ~/papilot (separate port and data directory):
PAPILOT_PORT=7276 PAPILOT_DATA="$HOME/.papilot-side-by-side" PAPILOT_PUBLIC_ORIGIN= npm run dev
```

Old Papilot (`127.0.0.1:7276`) and `papilot3` (`127.0.0.1:5733+offset` / `13773+offset`) share neither ports nor databases.

## Checks per changed scope

Avoid running repo-wide `pnpm test` or `vp check` locally unless requested; CI runs the full affected matrix.

| Scope                          | Command                                                                                                                 | Notes                                                                                      |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Any branch (default pre-push)  | `pnpm check:changed && pnpm rebrand --check && pnpm check:upstream-diff`                                                | Runs format, lint, knip, i18n, affected typechecks, adjacent tests, React Compiler, guards |
| Env-prefix rebrand codemod     | `pnpm rebrand` / `pnpm rebrand --check`                                                                                 | Deterministically rewrites env prefix to `PAPILOT_` and verifies zero drift                |
| Specific test file(s)          | `pnpm exec vp test run <path/to/file.test.ts>`                                                                          | Fast iteration from repo root                                                              |
| Single package typecheck       | `pnpm exec vp run --filter <pkg> typecheck`                                                                             | Uses `effect-tsgo tsrs --noEmit`                                                           |
| Format & lint changed files    | `pnpm exec vp fmt --check <files> && pnpm exec vp lint <files>`                                                         | Pass `vp fmt <files>` to auto-format                                                       |
| Relay (`infra/relay`)          | `pnpm --filter t3code-relay test && pnpm --filter t3code-relay typecheck`                                               | ~10 s (35 test files, 188 tests)                                                           |
| Web unit tests & build         | `(cd apps/web && pnpm exec vp test run --project unit)` and `pnpm --filter @t3tools/web build`                          | Unit suite (~1 min) avoids Chromium; `--project browser` requires Playwright Chromium      |
| Server tests                   | `pnpm test:cached -- --concurrency 2 apps/server`                                                                       | Or run individual `apps/server/**/*.test.ts` files directly                                |
| Desktop packaging script tests | `TMPDIR=/tmp pnpm --filter @t3tools/scripts exec vp test run --config ../vite.config.ts build-desktop-artifact.test.ts` | Set `TMPDIR=/tmp` if your shell's `TMPDIR` contains a dot-directory (e.g. `.t3/`)          |
| i18n & unused code             | `pnpm i18n:check && pnpm knip:check`                                                                                    | Run after changing copy, `gt.config.json`, or exports/dependencies                         |
| Parity coverage check          | `pnpm check:parity /Users/chen/papilot` (or `PAPILOT_LEGACY_DIR=/Users/chen/papilot pnpm check:parity`)                 | Fails if any old route, test, check script, setting, CLI flag, or shortcut is unmapped     |

### Parity coverage check

`papilot/scripts/check-parity.ts` (`pnpm check:parity`) mechanically enumerates routes, events, settings pages/keys, environment variables, CLI flags, keyboard shortcuts, agent tools, skills, background jobs, desktop IPC/menus, locales, user docs, tests, and check scripts from a checkout of old Papilot (`PapilotAI/papilot`) and fails if any item is missing from `docs/papilot/parity.md` (either a numbered parity row of any disposition or an entry in `## Infrastructure, not ported`).

- **In CI (`.github/workflows/papilot-ci.yml`):** the `parity` job checks out `PapilotAI/papilot` at `main` on `workflow_dispatch` and weekly on a schedule so drift in the old repo surfaces automatically.
- **Locally:** CI only sees `PapilotAI/papilot` `main` and cannot see the uncommitted workspace-redesign working tree in `/Users/chen/papilot`; run `pnpm check:parity /Users/chen/papilot` locally to cover both `main` and the uncommitted redesign.

## Upstream merge procedure

Never rebase `main` onto `upstream/main`. Always merge on a dedicated `sync/upstream-YYYYMMDD` branch (automated weekly by `.github/workflows/papilot-upstream-sync.yml`, or run manually):

```sh
git fetch origin
git fetch upstream
git checkout -b "sync/upstream-$(date -u +%Y%m%d)" origin/main
git merge --no-ff upstream/main
```

1. **Resolve conflicts:**
   - **Codemod-only files** (upstream files whose only fork diff is the `papilot/scripts/rebrand.ts` env-prefix rewrite, not listed in `papilot/UPSTREAM_PATCHES.md`): take upstream's side and re-run the codemod:
     ```sh
     git checkout --theirs -- <conflicting-codemod-only-files>
     pnpm rebrand
     pnpm rebrand --check
     ```
     Files whose only diff from upstream is what `papilot/scripts/rebrand.ts` produces do not need their own rows in `papilot/UPSTREAM_PATCHES.md` — `papilot/scripts/check-upstream-diff.ts` verifies them against the codemod output automatically.
   - **Seam files** tracked in `papilot/UPSTREAM_PATCHES.md`: resolve manually keeping seams generic and Papilot logic under `papilot/`, then run `pnpm rebrand` to catch any newly merged env vars.

### Resolving catalog conflicts during upstream sync

Papilot-only UI strings live in `papilot/web/src/i18n/translations/*.json` (with its own `papilot/web/gt.config.json`, merged at runtime via `registerExtensionTranslationLoader`), so upstream syncs never conflict on Papilot copy. Only the generic seam strings added inside `apps/web/src/` (such as the Settings `Features` section header and reset label) live in `apps/web/src/i18n/translations/*.json`.

`gt generate` rewrites catalog keys in its own file-scan order (reordering ~213 existing upstream keys when run), whereas `gt generate --check` validates only key sets and values, not key order. If `apps/web/src/i18n/translations/*.json` conflicts during an upstream sync:

1. Take upstream's catalogs:
   ```sh
   git checkout --theirs -- 'apps/web/src/i18n/translations/*.json'
   ```
2. Regenerate in `apps/web` (`pnpm --filter @t3tools/web run i18n:generate`), then keep upstream's key order with only the new seam keys appended (or accept regenerated output) and format with `pnpm exec vp fmt apps/web/src/i18n/translations/*.json`.
3. Verify both catalogs:
   ```sh
   pnpm i18n:check
   pnpm --filter @papilot/web run i18n:check
   ```
4. **Verify:**
   ```sh
   pnpm rebrand --check
   pnpm check:upstream-diff
   pnpm check:changed
   pnpm i18n:check
   ```
5. **Check for new upstream workflows:**
   ```sh
   git diff --name-only --diff-filter=A origin/main..upstream/main -- .github/workflows/
   ```
   GitHub enables newly added (or renamed) workflow files by default once merged to `main`. Disable any unwanted new upstream workflow right after merging:
   ```sh
   gh workflow disable "<new-workflow.yml>" -R cu1ch3n/papilot3
   ```
6. **Relay changes:** If `infra/relay/` changed in the sync, deploy the `staging` relay stage first via **Papilot Relay Deploy** before deploying `prod` (see `docs/papilot/relay.md`).
7. **Merge via PR:** Push `sync/upstream-YYYYMMDD` to `origin`, wait for `Papilot CI` to pass, then merge to `main`.

## CI policy

`cu1ch3n/papilot3` is a public repository, so standard GitHub-hosted runners (Linux, Windows and macOS) run without a minute quota. Jobs stay change-gated anyway to keep feedback fast.

### Upstream workflows: zero edits, disabled in GitHub

- All 30 upstream files under `.github/workflows/` stay **untouched** so upstream merges never conflict on CI files.
- Most upstream workflows target T3's paid `blacksmith-*` runners, T3's private task cache, or T3 infrastructure/secrets. All unwanted upstream workflows are disabled via `gh workflow disable` in GitHub.
- Only one upstream workflow stays enabled: `agent-context-budget.yml` (`ubuntu-24.04`, zero secrets, ~1 min/PR — guards `apps/server/src/provider/agentContextBudget.json` against prompt bloat).
- **Disabled workflow guarantees & caveats:**
  - Once disabled via `gh workflow disable`, GitHub ignores **all** triggers (`push`, `pull_request`, `pull_request_target`, `schedule`, `workflow_run`, `issues`, `issue_comment`, `workflow_dispatch`) for that workflow; pushes and PRs will not run it.
  - Disable all unwanted upstream workflows immediately after enabling GitHub Actions on the repo (before pushing or opening PRs), and verify with `gh workflow list --all`.
  - Newly added or renamed upstream workflow files default to **active** when merged into `main`; `papilot-upstream-sync.yml` lists them in every sync PR body so they can be disabled promptly.

### Papilot workflows

| Workflow                                      | Triggers                                                                    | Runner         | Purpose                                                                                                                                                                                                                                                             |
| --------------------------------------------- | --------------------------------------------------------------------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `.github/workflows/papilot-ci.yml`            | `pull_request`, `push` (`main`), weekly Monday 07:17 UTC (`parity`), manual | `ubuntu-24.04` | Change-gated CI: upstream-diff guard, `fmt`, `lint`, `knip`, `i18n`, `typecheck`, web build, package + `infra/relay` + web unit tests, cached server tests, opt-in web browser tests, plus weekly/manual `parity` coverage check against `PapilotAI/papilot` `main` |
| `.github/workflows/papilot-upstream-sync.yml` | Weekly Monday 06:17 UTC, manual                                             | `ubuntu-24.04` | Merges `pingdotgg/t3code` `main` into `sync/upstream-YYYYMMDD` (never pushes to `main`), opens PR with conflict list / clean summary and new upstream workflows                                                                                                     |
| `.github/workflows/papilot-relay-deploy.yml`  | Manual (`workflow_dispatch`, `staging`/`prod`)                              | `ubuntu-24.04` | Deploys `infra/relay` unchanged with Alchemy into Papilot's own accounts using `PAPILOT_RELAY_*` vars/secrets                                                                                                                                                       |

### Secrets and variables

#### Upstream sync (repository secret)

- `PAPILOT_SYNC_TOKEN` _(recommended)_: Fine-grained PAT or GitHub App token with `contents: write`, `pull-requests: write`, and `workflows: write`. Needed for two GitHub Actions constraints: (1) pushing sync commits whenever upstream edits `.github/workflows/*` (GitHub blocks `GITHUB_TOKEN` from touching workflow files), and (2) auto-triggering `Papilot CI` on the opened sync PR (PRs created with `GITHUB_TOKEN` suppress `pull_request` events). Falls back to `GITHUB_TOKEN` when unset.

#### Relay deploy (`relay-staging` and `relay-prod` GitHub environments)

Deploy `prod` once before creating `staging`: Alchemy's `prod` stage owns the retained Cloudflare DNS zones and PlanetScale database, and `staging` references them (`infra/relay/README.md`).

| GitHub Actions Variable (`vars.*`)                    | Mapped to `infra/relay` env                   | Required                                                                                           |
| ----------------------------------------------------- | --------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `PAPILOT_RELAY_CLOUDFLARE_ACCOUNT_ID`                 | `CLOUDFLARE_ACCOUNT_ID`                       | Yes                                                                                                |
| `PAPILOT_RELAY_PLANETSCALE_ORGANIZATION`              | `PLANETSCALE_ORGANIZATION`                    | Yes                                                                                                |
| `PAPILOT_RELAY_PLANETSCALE_CLUSTER_SIZE`              | `RELAY_PLANETSCALE_CLUSTER_SIZE`              | Yes (`PS_5`; enforced by deploy guard)                                                             |
| `PAPILOT_RELAY_PLANETSCALE_REPLICAS`                  | `RELAY_PLANETSCALE_REPLICAS`                  | Yes (`0`; enforced by deploy guard)                                                                |
| `PAPILOT_RELAY_PLANETSCALE_REGION`                    | `RELAY_PLANETSCALE_REGION`                    | Yes (`ap-northeast`; enforced by deploy guard)                                                     |
| `PAPILOT_RELAY_PLANETSCALE_STAGE_BRANCH`              | `RELAY_PLANETSCALE_STAGE_BRANCH`              | Yes on `staging` (`false`; unset on `prod`)                                                        |
| `PAPILOT_RELAY_PLANETSCALE_LOGICAL_DATABASE`          | `RELAY_PLANETSCALE_LOGICAL_DATABASE`          | Yes on `staging` (`relay_staging`; unset on `prod`)                                                |
| `PAPILOT_RELAY_PLANETSCALE_ISOLATE_LOGICAL_DATABASES` | `RELAY_PLANETSCALE_ISOLATE_LOGICAL_DATABASES` | Yes on `prod` (`true`; optional `true` or unset on `staging`)                                      |
| `PAPILOT_RELAY_PLANETSCALE_CROSS_STAGE_RUNTIME_ROLES` | `RELAY_PLANETSCALE_CROSS_STAGE_RUNTIME_ROLES` | Optional comma-separated cross-stage runtime roles to revoke from `postgres` on `prod`             |
| `PAPILOT_RELAY_HYPERDRIVE_ORIGIN_CONNECTION_LIMIT`    | `RELAY_HYPERDRIVE_ORIGIN_CONNECTION_LIMIT`    | Yes (`10` on `prod`, `5` on `staging`; enforced by deploy guard)                                   |
| `PAPILOT_RELAY_WORKER_PLACEMENT_REGION`               | `RELAY_WORKER_PLACEMENT_REGION`               | Yes (`aws:ap-northeast-1`; enforced by deploy guard)                                               |
| `PAPILOT_RELAY_AXIOM_ORG_ID`                          | `AXIOM_ORG_ID`                                | Yes                                                                                                |
| `PAPILOT_RELAY_AXIOM_SHARE_PROD_DATASETS`             | `RELAY_AXIOM_SHARE_PROD_DATASETS`             | Yes (`true`; enforced by deploy guard)                                                             |
| `PAPILOT_RELAY_API_ZONE_NAME`                         | `RELAY_API_ZONE_NAME`                         | Yes (`papilot.ai`)                                                                                 |
| `PAPILOT_RELAY_TUNNEL_ZONE_NAME`                      | `RELAY_TUNNEL_ZONE_NAME`                      | Yes (`papilot.app`)                                                                                |
| `PAPILOT_RELAY_DOMAIN`                                | `RELAY_DOMAIN`                                | Optional (`relay.papilot.ai` on `prod`, `relay-staging.papilot.ai` on `staging` if set)            |
| `PAPILOT_RELAY_TUNNEL_CLEANUP_MODE`                   | `RELAY_TUNNEL_CLEANUP_MODE`                   | Optional (`off` \| `dry-run` \| `enabled`)                                                         |
| `PAPILOT_RELAY_TUNNEL_CLEANUP_CONCURRENCY`            | `RELAY_TUNNEL_CLEANUP_CONCURRENCY`            | Yes (`2`; enforced by deploy guard)                                                                |
| `PAPILOT_RELAY_LEGACY_TUNNEL_CLEANUP_MODE`            | `RELAY_LEGACY_TUNNEL_CLEANUP_MODE`            | Optional (`off` \| `dry-run` \| `enabled`)                                                         |
| `PAPILOT_RELAY_LEGACY_TUNNEL_GRACE_MINUTES`           | `RELAY_LEGACY_TUNNEL_GRACE_MINUTES`           | Optional (positive integer; defaults to 7 days in Worker when unset)                               |
| `PAPILOT_RELAY_ALERT_NOTIFIER_ID`                     | `RELAY_ALERT_NOTIFIER_ID`                     | Optional                                                                                           |
| `PAPILOT_RELAY_WARNING_NOTIFIER_ID`                   | `RELAY_WARNING_NOTIFIER_ID`                   | Optional                                                                                           |
| `PAPILOT_RELAY_CLERK_PUBLISHABLE_KEY`                 | `CLERK_PUBLISHABLE_KEY`                       | Yes                                                                                                |
| `PAPILOT_RELAY_CLERK_JWT_AUDIENCE`                    | `CLERK_JWT_AUDIENCE`                          | Yes (`papilot-relay`)                                                                              |
| `PAPILOT_RELAY_APNS_ENABLED`                          | `APNS_ENABLED`                                | Yes (`true` or `false`; workflow defaults to `true`, Papilot sets `false` until Apple creds exist) |
| `PAPILOT_RELAY_APNS_ENVIRONMENT`                      | `APNS_ENVIRONMENT`                            | When APNs enabled (`sandbox` \| `production`)                                                      |
| `PAPILOT_RELAY_APNS_TEAM_ID`                          | `APNS_TEAM_ID`                                | When APNs enabled                                                                                  |
| `PAPILOT_RELAY_APNS_KEY_ID`                           | `APNS_KEY_ID`                                 | When APNs enabled                                                                                  |
| `PAPILOT_RELAY_APNS_BUNDLE_ID`                        | `APNS_BUNDLE_ID`                              | When APNs enabled (`ai.papilot.app`)                                                               |

| GitHub Actions Secret (`secrets.*`)          | Mapped to `infra/relay` env    | Required           |
| -------------------------------------------- | ------------------------------ | ------------------ |
| `PAPILOT_RELAY_CLOUDFLARE_API_TOKEN`         | `CLOUDFLARE_API_TOKEN`         | Yes                |
| `PAPILOT_RELAY_PLANETSCALE_API_TOKEN_ID`     | `PLANETSCALE_API_TOKEN_ID`     | Yes                |
| `PAPILOT_RELAY_PLANETSCALE_API_TOKEN`        | `PLANETSCALE_API_TOKEN`        | Yes                |
| `PAPILOT_RELAY_AXIOM_TOKEN`                  | `AXIOM_TOKEN`                  | Yes                |
| `PAPILOT_RELAY_CLERK_SECRET_KEY`             | `CLERK_SECRET_KEY`             | Yes                |
| `PAPILOT_RELAY_CLERK_WEBHOOK_SIGNING_SECRET` | `CLERK_WEBHOOK_SIGNING_SECRET` | Optional           |
| `PAPILOT_RELAY_APNS_PRIVATE_KEY`             | `APNS_PRIVATE_KEY`             | When APNs enabled  |
| `PAPILOT_RELAY_FCM_SERVICE_ACCOUNT`          | `FCM_SERVICE_ACCOUNT`          | Optional (Android) |

`T3CHAT_LINK_SECRET` is intentionally omitted so T3 Chat account linking stays off.

## New Papilot packages

Every package under `papilot/` declares `"license": "MIT"` in its `package.json` and ships a `LICENSE`
file (MIT). New code uses "Copyright (c) 2026 Papilot contributors". A package that contains code
ported from Papilot 0.15 must keep the original notice, "Copyright (c) 2026 Cui Chen", above that
line, as the MIT license requires. Ship the notices of any bundled third-party assets (for example
`synctex.wasm`) with the package as well. The web build's third-party license manifest treats only
`@t3tools/*` as first-party and fails on any bundled package without a distributable license.

Dependencies, bundled assets and WASM binaries must be permissively licensed (MIT, Apache-2.0, BSD,
ISC, zlib or similar). Do not add copyleft packages such as AGPL, GPL or LGPL, even for server-only
or optional code. MuPDF (`mupdf`, AGPL-3.0) is therefore not allowed.

The only exceptions are LGPL packages that upstream T3 Code already ships (`@breezystack/lamejs` and
`heic-to`). We keep them unmodified and comply with the LGPL: each is emitted as its own unminified
or source-mapped chunk that users can replace, its license text is included in the third-party
notices, and the notices link to the exact upstream source version.

Two shipped runtime components are also allowed, unmodified and with their notices included:
the GCC runtime library `libatomic` bundled with the Linux CLI (GPL-3.0-or-later WITH
GCC-exception-3.1, which exempts programs linked against it) and Electron's dynamically linked,
replaceable `libffmpeg` (LGPL). The copyleft guard allowlists only these four entries; adding to
that list requires an explicit maintainer decision.
