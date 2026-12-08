# Maintainer TODO

Tasks only the maintainer can do. Agents append to this list; the integrator keeps it current.

## Now

- [ ] Free disk space on the Mac (about 3 GB free on 2026-12-08). Each agent worktree of this repo
      needs several GB, so parallel agents are blocked until more space is free. Candidates:
      `pnpm store prune` (store is 8 GB), `~/Library/Caches` (8 GB), `~/.cache` (2.3 GB), unavailable
      iOS simulators (`xcrun simctl delete unavailable`), and finished T3 worktrees under
      `~/.t3/worktrees` (some still have uncommitted changes; check before removing).
- [ ] Commit or branch the uncommitted workspace redesign in `/Users/chen/papilot` (command palette,
      sidebar tree, context menu, task unread, composer queue, locale updates). It is input to the
      parity inventory and is easy to lose.
- [ ] Confirm the repository name `PapilotAI/papilot-next` (GitHub renames keep redirects).
- [ ] Review `docs/papilot/parity.md` and `docs/papilot/architecture.md` once they land, and answer
      their open questions.

## Accounts and signing (needed before desktop and mobile builds ship)

- [ ] Apple Developer Program: macOS signing and notarization, iOS bundle IDs `ai.papilot.app`
      (plus dev/preview variants), push notification key if notifications are kept.
- [ ] Google Play Console account and Android package `ai.papilot.app`.
- [ ] Expo account and EAS project for `apps/mobile`.
- [ ] Windows code signing certificate (reuse the old Papilot one if it exists).
- [ ] Add the signing and store secrets to the repository's GitHub Actions secrets when CI is ready.

## CI

- [ ] Enable GitHub Actions on `PapilotAI/papilot-next` after the trimmed workflows land (the CI agent
      lists the exact commands).
- [ ] Decide on the Actions budget: the Free plan's private-repo minutes are limited and macOS
      minutes count 10x. Options: upgrade the organization plan, or build desktop/mobile releases
      locally.

## Product decisions

- [ ] Remote access and push notifications: T3 Connect and its relay are T3's hosted services and are
      disabled in the fork. Decide whether Papilot needs its own relay or relies on LAN/Tailscale.
- [ ] Cutover plan for existing Papilot users: data migration from the old data directory, and
      moving the desktop update channel (app ID `ai.papilot.desktop`) to the new app.
- [ ] Provide a vector (SVG) Papilot logo if the branding agent cannot find one.
