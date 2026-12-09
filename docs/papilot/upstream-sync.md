# Upstream sync

Papilot follows `pingdotgg/t3code` (`upstream`) by merging, never rebasing. Every upstream file
Papilot changes is listed in `papilot/UPSTREAM_PATCHES.md`, and CI fails on an unlisted one.

## Daily check

`.github/workflows/papilot-upstream-sync-check.yml` runs daily (and on demand from the Actions
tab). It trial-merges upstream `main` into `main` with `git merge-tree`, runs
`pnpm run check:upstream-diff` on the merged tree, and fails when the merge conflicts or the guard
fails. The job summary lists upstream commits not yet merged, conflicting files, the guard output,
the upstream diff size now and after the merge, upstream relay changes and new upstream workflows.
The trial merge commit stays on the runner; the job never pushes, opens PRs or edits `main`.

## Merging

```sh
git fetch origin && git fetch upstream
git checkout -b papilot/upstream-sync origin/main
git merge upstream/main          # a merge commit; never rebase main
```

Resolve conflicts by keeping upstream's behaviour and then re-applying the Papilot seam with the
smallest change. Seams stay generic, and Papilot logic lives under `papilot/`.

- **Web catalogs** (`apps/web/src/i18n/translations/*.json`) are always upstream's:
  `git checkout --theirs -- 'apps/web/src/i18n/translations/*.json'`. Papilot strings live in
  `papilot/web/src/i18n/translations/`.
- **Ledger:** add, update or drop rows in `papilot/UPSTREAM_PATCHES.md` so they match what the
  merge left behind.
- **Codemod-only files** in the areas not yet branded at build time (mobile, Nitro, relay and
  marketing): take upstream's side, then run `pnpm rebrand`. Everywhere else upstream bytes stay
  as they are, and Papilot builds brand them through `papilot/branding/rewrite/table.json`.
- **Lockfile:** if `pnpm install --frozen-lockfile` fails after the merge, run `pnpm install` once
  and commit the lockfile with the merge.

Verify, push the branch, and merge it to `main` once `Papilot CI` is green:

```sh
node papilot/scripts/check-upstream-diff.ts
pnpm rebrand --check
node papilot/branding/rewrite/generate-table.ts --check
node papilot/scripts/check-identity.ts --verify-generated
pnpm i18n:check && pnpm --filter @papilot/web run i18n:check
pnpm check:changed
```

## After merging

- **New upstream workflows** start enabled once they reach `main`. The daily check lists them;
  disable each one with `gh workflow disable <file> -R cu1ch3n/papilot3`.
- **Relay changes** under `infra/relay/` deploy to `staging` first through **Papilot Relay
  Deploy** (`docs/papilot/relay.md`).
