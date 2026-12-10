# Papilot on T3 Code: migration guide

This repository is a public, unofficial fork of the MIT-licensed T3 Code source
(`upstream` = https://github.com/pingdotgg/t3code). We are rebuilding Papilot
(`~/papilot`, https://github.com/PapilotAI/papilot) on top of it.

## Goals

- **Every feature accounted for.** Every feature of Papilot 0.x is tracked in
  `docs/papilot/parity.md` with an explicit disposition: `port` into this codebase's own
  architecture (Effect services on the server, Effect/Schema contracts in `@papilot/contracts`,
  orchestration-v2 for thread and task state, Tailwind with `components/ui` primitives in the web
  app, and `gt-react` for translations — no sidecar running the old Fastify server),
  `replaced-by-T3` where T3 Code already provides an equal or better capability, or `drop?` pending
  maintainer sign-off.
- **Keep Papilot separate from the T3 core** so we can merge `upstream/main` regularly (see
  "Separation from upstream" below).
- **Product scope.** Keep terminals and worktrees. Pull requests and issues are hidden by default and
  can be turned back on in Settings.
- **Platforms.** Web, desktop (Electron) and mobile (`apps/mobile`) all ship.
- **Remote access.** Papilot runs its own relay (upstream's `infra/relay`, deployed unchanged to our
  Cloudflare account) instead of T3 Connect. See `docs/papilot/relay.md`.
- **Branding.** Follow `TRADEMARK.md`: nothing we distribute may use the T3 Code name, logos,
  icons or domains, and distributed builds say they are an unofficial fork of the T3 Code source.

## Separation from upstream

The T3 core is a dependency we update often, not code we own. Every rule below exists so that
`git merge upstream/main` stays routine.

1. **All Papilot code lives under the top-level `papilot/` directory**, which upstream never
   touches:

   | Path                                | Contents                                                                                                                                    |
   | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
   | `papilot/packages/*`                | Domain packages: `@papilot/contracts` (Effect/Schema types and our own RPC group), the ported review engine, LaTeX, PDF and other libraries |
   | `papilot/server`                    | `@papilot/server`: Effect layers, RPC handlers, HTTP routes, MCP tools for agents, persistence                                              |
   | `papilot/web`                       | `@papilot/web`: right-panel surfaces, routes, settings pages, commands, sidebar items, feature flags, translations                          |
   | `papilot/mobile`, `papilot/desktop` | Mobile screens and Electron main-process additions                                                                                          |
   | `papilot/branding`                  | Names, icons and other brand assets consumed by the apps                                                                                    |
   | `papilot/scripts`                   | Our tooling, including the upstream-diff guard                                                                                              |

   Nothing Papilot-specific goes into `apps/*` or `packages/*`, apart from the seams in rule 2.

2. **Upstream files change only to add extension seams.** A seam is a small, generic registry or
   hook in T3 code with an empty default, for example: extra Effect layers and RPC groups on the
   server, extra HTTP routes, extra MCP tools, extra right-panel surface kinds, routes, settings
   pages, command palette and sidebar entries, feature flags that hide upstream UI, and branding
   values. Papilot registers into the seams from one entry module per app. Seams contain no Papilot
   logic or names, so they could be proposed upstream as a plugin API.
3. **Separate persistence.** Papilot keeps its own SQLite database and its own migration sequence,
   and refers to T3 projects and threads by ID. Never add migrations to upstream's numbered
   sequence or columns to upstream tables.
4. **Separate contracts.** Papilot RPC methods and schemas live in `@papilot/contracts` and are
   merged into the server and client through a seam, not added to `packages/contracts`.
5. **Hide, never delete.** Unwanted upstream features are hidden through the feature-flag seam
   (pull requests and issues are off by default and can be turned back on in Settings). To hide
   an upstream settings row, add its search id to the flag's `settingIds` instead of wrapping the
   row; the row and its search result disappear while the flag is off.
6. **Every upstream change is recorded.** `papilot/UPSTREAM_PATCHES.md` lists each modified
   upstream file with the seam it adds and why, plus the reproducible env-prefix codemod
   (`papilot/scripts/rebrand.ts`). `papilot/scripts/check-upstream-diff` compares the branch with
   its merge base on `upstream/main` and fails when an upstream file changed beyond what the
   codemod produces without a ledger row. CI runs both `pnpm rebrand --check` and
   `pnpm check:upstream-diff`.
7. **Internal identifiers stay.** Do not rename `@t3tools/*` packages, the `t3` workspace package
   name, internal `t3code:` storage keys, theme IDs, file names, or internal protocol/contract
   names. User-visible branding comes through `papilot/branding`. Papilot builds rewrite
   user-facing names, including the `PAPILOT_*` environment variable prefix, with the build-time
   brand table (`papilot/branding/rewrite/table.json`); the codemod still covers the areas not yet
   branded at build time.
8. **Regular sync.** Upstream is merged (not rebased) through a sync branch that must pass all
   checks, including the guard. A daily workflow trial-merges upstream and reports conflicts
   ([upstream-sync.md](upstream-sync.md)).

## Cutover gate

Before cutting Papilot users over from Papilot 0.x to `papilot3`, all five gates must be green:

1. Every `port` row in `docs/papilot/parity.md` is implemented with its planned tests passing.
2. Every `replaced-by-T3` row in `docs/papilot/parity.md` is verified against the named T3 Code capability.
3. Every `drop?` row in `docs/papilot/parity.md` is approved (or reclassified) by the maintainer.
4. `pnpm check:parity` is green against `PapilotAI/papilot` `main` (and locally against any uncommitted reference work).
5. A side-by-side screenshot comparison per feature area (old Papilot vs `papilot3`) is signed off by the maintainer.

## Plan documents

| File                           | Contents                                                                      |
| ------------------------------ | ----------------------------------------------------------------------------- |
| `docs/papilot/parity.md`       | Every Papilot feature, where it lives in the old repo, and where it goes here |
| `docs/papilot/architecture.md` | Target architecture: packages, services, contracts, persistence, surfaces     |
| `docs/papilot/development.md`  | Toolchain, local dev isolation, checks, CI                                    |
| `docs/papilot/user-todo.md`    | Tasks only the maintainer can do (accounts, signing, decisions)               |
| `docs/papilot/relay.md`        | Self-hosted relay for remote access and push notifications                    |

## Working rules for agents

- Toolchain: Node 26.14.0 and pnpm 12.26.0.
  `source ~/.nvm/nvm.sh && nvm use 26.14.0` before any `pnpm` or `node` command.
- **Never touch the maintainer's live T3 Code data.** When you start a server or dev instance, set
  `PAPILOT_HOME` to a fresh directory under your worktree or the system temp dir, set
  `PAPILOT_DEV_SEED=0`, and use a `PAPILOT_PORT_OFFSET` other than 0. Stop every server you start.
- `~/papilot` is read-only source material. Never edit, commit to or run its dev server.
- Follow `AGENTS.md`, `CLAUDE.md` and `docs/internals/*` in this repo for code conventions.
- Commit on your own branch with short imperative subjects, push the branch to `origin`, and do not
  open pull requests or merge to `main`; the integrator merges.
- Report what you changed, which checks you ran with their results, and anything blocked or skipped.
  Add anything only the maintainer can do to your report so it can go into `user-todo.md`.
