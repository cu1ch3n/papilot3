# Papilot on T3 Code: migration guide

This repository is a private, unofficial fork of the MIT-licensed T3 Code source
(`upstream` = https://github.com/pingdotgg/t3code). We are rebuilding Papilot
(`/Users/chen/papilot`, https://github.com/PapilotAI/papilot) on top of it.

## Goals

- **Full rewrite, full parity.** Every feature of Papilot 0.15 is ported into this codebase's own
  architecture: Effect services on the server, Effect/Schema contracts in `packages/contracts`,
  orchestration-v2 for thread and task state, Tailwind with `components/ui` primitives in the web
  app, and `gt-react` for translations. No sidecar running the old Fastify server.
- **Stay close to upstream.** We merge `upstream/main` regularly. Keep the diff against upstream thin:
  - Put Papilot code in new files and packages (`packages/papilot-*`, `apps/server/src/papilot/`,
    `apps/web/src/papilot/`, new right-panel surfaces, new routes and settings pages).
  - When an upstream file must change, make the smallest hook possible (a registry entry, a flag
    check, an extra union member) and keep it easy to rebase.
  - Hide upstream features instead of deleting them.
- **Product scope.** Keep terminals and worktrees. Pull requests and issues are hidden by default and
  can be turned back on in Settings.
- **Platforms.** Web, desktop (Electron) and mobile (`apps/mobile`) all ship.
- **Branding.** Follow `TRADEMARK.md`: nothing we distribute may use the T3 Code name, logos,
  icons or domains, and distributed builds say they are an unofficial fork of the T3 Code source.

## Plan documents

| File                           | Contents                                                                      |
| ------------------------------ | ----------------------------------------------------------------------------- |
| `docs/papilot/parity.md`       | Every Papilot feature, where it lives in the old repo, and where it goes here |
| `docs/papilot/architecture.md` | Target architecture: packages, services, contracts, persistence, surfaces     |
| `docs/papilot/development.md`  | Toolchain, local dev isolation, checks, CI                                    |
| `docs/papilot/user-todo.md`    | Tasks only the maintainer can do (accounts, signing, decisions)               |

## Working rules for agents

- Toolchain: Node 26.14.0 and pnpm 12.26.0.
  `source ~/.nvm/nvm.sh && nvm use 26.14.0` before any `pnpm` or `node` command.
- **Never touch the maintainer's live T3 Code data.** When you start a server or dev instance, set
  `T3CODE_HOME` to a fresh directory under your worktree or the system temp dir, set
  `T3CODE_DEV_SEED=0`, and use a `T3CODE_PORT_OFFSET` other than 0. Stop every server you start.
- `/Users/chen/papilot` is read-only source material. Never edit, commit to or run its dev server.
- Follow `AGENTS.md`, `CLAUDE.md` and `docs/internals/*` in this repo for code conventions.
- Commit on your own branch with short imperative subjects, push the branch to `origin`, and do not
  open pull requests or merge to `main`; the integrator merges.
- Report what you changed, which checks you ran with their results, and anything blocked or skipped.
  Add anything only the maintainer can do to your report so it can go into `user-todo.md`.
