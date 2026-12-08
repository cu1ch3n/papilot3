# Maintainer TODO

Tasks only the maintainer can do. Agents append to this list; the integrator keeps it current.

## Now

- [ ] Free disk space on the Mac (about 3 GB free on 2026-12-08). Each agent worktree of this repo
      needs several GB, so parallel agents are blocked until more space is free. Candidates:
      `pnpm store prune` (store is 8 GB), `~/Library/Caches` (8 GB), `~/.cache` (2.3 GB), unavailable
      iOS simulators (`xcrun simctl delete unavailable`), and finished T3 worktrees under
      `~/.t3/worktrees` (some still have uncommitted changes; check before removing).
- [ ] Commit or branch the uncommitted workspace redesign in `~/papilot` (command palette,
      sidebar tree, context menu, task unread, composer queue, locale updates). It is input to the
      parity inventory and is easy to lose.
- [x] Review the **"Proposed replacements and drops"** table in `docs/papilot/parity.md`
      (done 2026-12-08: replacements accepted, four drops approved, panel docking kept).
- [ ] Review `docs/papilot/parity.md` and `docs/papilot/architecture.md` once they land, and answer
      their open questions.

## Accounts and signing (needed before desktop and mobile builds ship)

- [ ] Apple Developer Program: macOS signing and notarization, iOS bundle IDs `ai.papilot.app`
      (plus dev/preview variants), push notification key if notifications are kept.
- [ ] Google Play Console account and Android package `ai.papilot.app`.
- [ ] Expo account and EAS project for `apps/mobile`.
- [ ] Windows code signing certificate (reuse the old Papilot one if it exists).
- [ ] Add the signing and store secrets to the repository's GitHub Actions secrets when CI is ready.

## Self-hosted relay (see `docs/papilot/relay.md`)

- [ ] Decide the identity provider for Papilot Connect: Clerk now (recommended, no relay code
      changes), or Papilot Cloud accounts (needs federation or an identity seam).
- [ ] Choose domains: relay API zone (e.g. `relay.papilot.ai`) and tunnel zone for environment
      hostnames (can be a separate domain), both on the Papilot Cloudflare account.
- [ ] Cloudflare: confirm the account (`cf --profile papilot`) has Workers Paid, Durable Objects,
      Queues, Hyperdrive and Email Sending, and create an API token for Alchemy deploys.
- [ ] PlanetScale: create an organization and a Postgres database for the relay (paid).
- [ ] Clerk: create the instance, CLI OAuth application with device authorization grant, JWT
      template `papilot-relay`, redirect schemes `papilot://` and `papilot-dev://`, and the
      `user.deleted` webhook.
- [ ] APNs key from the Apple Developer account for `ai.papilot.app`, and a Firebase project with an
      FCM service account for Android.
- [ ] Axiom account for relay traces and monitors (optional but recommended).
- [ ] Store all relay secrets in GitHub Actions secrets (or Alchemy's secret store) for `staging` and
      `prod`.

## CI

- [x] Make the repository public as `cu1ch3n/papilot3`, enable GitHub Actions and disable the 29
      upstream workflows that target T3's runners and infrastructure (done 2026-12-08).
- [ ] Add the `PAPILOT_SYNC_TOKEN` repository secret (fine-grained token with contents, pull
      requests and workflows write) so the weekly upstream sync can push workflow changes and
      trigger CI on its PR.

## Decisions with proposed defaults

Collected from the open questions in `parity.md` and `architecture.md`. Work proceeds on the
proposed default unless the maintainer changes it.

Decided by the maintainer:

- **2026-12-08:** the PDF workspace is the main view for paper projects, with Papilot 0.15's top bar and
  floating tool rail kept as they are; the chat docks on the right. See "Workspace layout" in
  `architecture.md` section 7.1.
- **2026-12-08:** parity sign-off. All `replaced-by-T3` proposals accepted. Dropped: ChatGPT Pro manual
  relay, the commit graph, the WSL2 setup wizard and the VS Code extension. Kept: multi-group panel
  docking (left/right/bottom/floating) around the PDF-first workspace.

| #   | Question                                                                        | Proposed default                                                                                                               |
| --- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| 1   | Papers vs. code projects                                                        | A project is a paper when a `.tex` root is detected on add; toggle in project settings. Papilot surfaces appear only on papers |
| 2   | Extra agents (GLM, Z Code, DeepSeek harness, Qwen, Qoder, CodeBuddy, WorkBuddy) | Port all for parity, through ACP where possible and `papilot/packages/provider-*` otherwise, after the core paper loop         |
| 3   | ChatGPT Pro (web) manual relay                                                  | Port for parity, in a late phase                                                                                               |
| 4   | Writer agent and Collaboration Mode v2                                          | Port: Writer as a provider package, collaboration as a Papilot server feature                                                  |
| 5   | Panel docking and pop-out windows                                               | Port for parity, through a layout and pop-out seam, after the main surfaces work                                               |
| 6   | Windows WSL environment wizard                                                  | Port the Papilot setup checks; reuse T3 environments for the runtime where possible                                            |
| 7   | macOS Typeless dictation                                                        | Port as an optional `papilot/desktop` feature next to T3's built-in voice input                                                |
| 8   | Remote access auth                                                              | **Decided 2026-12-08:** T3 pairing only (QR/code); no Tailscale header auth seam                                               |
| 9   | Self-hosted / institutional single-paper mode                                   | Port for parity                                                                                                                |
| 10  | Locales                                                                         | Keep all 11 Papilot locales (add `zh-Hant` and `it`) plus upstream's extra locales                                             |
| 11  | Old data                                                                        | One-click, non-destructive importer; old task chats become archived threads                                                    |
| 12  | VS Code extension                                                               | Port onto the new server after web, desktop and mobile reach parity                                                            |
| 13  | Website, docs hub and `/demo` playground                                        | Keep them in the old repo until cutover, then move under `papilot/site`                                                        |
| 14  | `apps/mobile-nitro`                                                             | Leave untouched; ship `apps/mobile` only                                                                                       |
| 15  | Mobile v1 surfaces                                                              | Manuscript PDF with annotations, task review accept/reject/comment, AI review, library and citations, Overleaf status          |
| 16  | Distribution channels and updater                                               | Take over Homebrew, Scoop, WinGet, APT, AUR, Nix and npm; use T3's Electron updater instead of Papilot's tarball layer updater |

## Product decisions

- [ ] Cutover plan for existing Papilot users: data migration from the old data directory, and
      moving the desktop update channel (app ID `ai.papilot.desktop`) to the new app.
- [ ] Provide a vector (SVG) Papilot logo if the branding agent cannot find one.
- [ ] Decide the future npm package name for `papilot3` (the unscoped `papilot` name on npm belongs to Papilot 0.15; until decided and published, `urls.npmPackageName` stays `null` and CLI/triage messages print the installed `papilot` command rather than `npx`).
