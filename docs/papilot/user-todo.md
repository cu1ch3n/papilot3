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

## Rebrand release dependencies (see `docs/papilot/rebrand-design.md` §5 step 9)

Each item below needs an account, a signing identity or a hosted file, so code cannot create it.
A release surface that depends on one waits for it: the feature is kept, not dropped. Each item names
its identity value (design §1.2). The value stays `null` until the item exists, and the release
workflow refuses to ship a surface whose value is `null`. The Apple, Google, Expo and Windows
accounts above are prerequisites and are not repeated here.

- [ ] Hosted app origin `app.papilot.ai` (`hosts.app`). Thread links and the HTTPS app
      associations use it.
- [ ] `https://app.papilot.ai/.well-known/apple-app-site-association`, listing `TEAMID.bundleId`
      for each Expo variant and the Nitro app. Needs the Apple Team ID (`mobile.appleTeamId`).
- [ ] `https://app.papilot.ai/.well-known/assetlinks.json`, listing the SHA-256 fingerprint of
      each Android signing certificate, Nitro included (`mobile.androidCertSha256`,
      `nitro.androidCertSha256`).
- [ ] App Store Connect app record. Its ID replaces upstream's `ascAppId` in
      `apps/mobile/eas.json` (`mobile.ascAppId`).
- [ ] Once the EAS project above exists: its owner, project ID and update URL
      `https://u.expo.dev/<projectId>` (`mobile.{expoOwner,easProjectId,updatesUrl}`). OTA updates
      stay off until then.
- [ ] Clerk production instance for release builds, with redirect URLs and allowed origins for
      `https://app.papilot.ai` and every mobile scheme.
- [ ] **Account linking ("more tunnels").** A Papilot plan service that implements the link
      contract the relay calls (the link page and the link/unlink API), its base URL and shared
      link secret on the relay, and the plan names, tunnel caps and subscription URL users see
      (`plans.*`). Until it exists, the relay reports linking as unavailable.
- [ ] Replacements for T3-hosted services, or a decision to turn each one off in Papilot builds:
  - product analytics ingest host and key (`analytics.*`);
  - the model manifest URL (`urls.modelManifest`);
  - a mirror of the upstream audio runtime release assets, pinned by sha256 (local speech);
  - the CLI and desktop release repository and update feed;
  - the nightly hosted app origin (`hosts.nightlyApp`);
  - the mobile traces (OTLP) endpoint.
- [ ] Legal pages on `papilot.ai` (privacy policy, terms, security policy), with the legal entity
      name and postal address (`legal.*`). Upstream's legal text cannot become Papilot's by string
      replacement.
- [ ] Brand images served from `papilot.ai`, for example the icon in the account-deletion email
      (`urls.emailIcon`).
- [ ] Mailboxes `security@papilot.ai` and `privacy@papilot.ai`, monitored. Do not write their
      forwarding destination anywhere in the repository.
- [ ] GitHub private vulnerability reporting enabled on `cu1ch3n/papilot3`. Its advisory URL is the
      second security contact, after `security@papilot.ai`.
- [ ] Store listings for the App Store and Google Play: Papilot name, description, screenshots and
      the privacy policy URL.
- [ ] Nitro app (`apps/mobile-nitro` ships, decision 14): app IDs for the app and its extensions,
      the `group.ai.papilot.mobile.nitro` app group, an App Store Connect record (`nitro.ascAppId`)
      and a Play Console record with its signing fingerprint (`nitro.*`).
- [ ] Push for every mobile app: an APNs key, and a Firebase project with the `google-services`
      files for each Android package. The relay's APNs and FCM queues send with them.

The npm package name (Product decisions below) also gates the CLI launcher.

## Self-hosted relay (see `docs/papilot/relay.md`)

- [x] Identity provider: Clerk (decided 2026-12-08).
- [x] Domains (decided 2026-12-08): relay API on `papilot.ai` (`relay.papilot.ai`, staging
      `relay-staging.papilot.ai`), environment tunnels on `papilot.app`. Both zones are on the
      Papilot Cloudflare account (`4c6ec5924f0493e8bcd335d8e08b3828`, `cf --profile papilot`).
- [x] PlanetScale sizing & region (decided 2026-12-08): single **`PS_5` single-node** (`replicas: 0`,
      $5/mo) in **`ap-northeast`** (Tokyo, matched with Worker placement `aws:ap-northeast-1`),
      direct Hyperdrive origin (no PgBouncer, revised 2026-12-09), Hyperdrive `originConnectionLimit=10`,
      reaper concurrency `2`, and no separate billed staging branch (`RELAY_PLANETSCALE_STAGE_BRANCH=false`
      with logical database `relay_staging`, $0 extra).
- [x] PlanetScale & Axiom orgs/tokens created and stored in 1Password vault `Agent` (`papilot`,
      `papilot-zskz`).
- [x] Clerk Backend API setup (done 2026-12-08 on dev instance `ins_3NBwmY0aRXZYvASWj65j51OMp9E`):
      JWT template `papilot-relay`, CLI OAuth app `Papilot CLI` (`aJXB0SVP1IIK8VfH`) with device
      authorization grant enabled (verified live), redirect URLs `papilot://app/` and
      `papilot-dev://app/`, and `allowed_origins` `["papilot://app", "papilot-dev://app"]`.
- [x] GitHub `relay-staging` and `relay-prod` environments on `cu1ch3n/papilot3`: all required vars
      and secrets configured (`relay-prod`: 14 vars + 5 secrets; `relay-staging`: 16 vars + 5
      secrets), including `PAPILOT_RELAY_CLOUDFLARE_API_TOKEN`.
- [x] Cloudflare Dashboard (account `4c6ec5924f0493e8bcd335d8e08b3828`): R2 enabled, Workers Paid
      ($5/mo) enabled, scoped token `papilot-relay-alchemy` created and stored in 1Password,
      `papilot.workers.dev` registered, `alchemy-state-store` bootstrapped, and all `prod`
      Cloudflare base resources created (zones adopted, `mail.papilot.ai`, R2 bucket, 4 queues, 2
      runtime API tokens).
- [x] PlanetScale `PS_5` single-node database provisioned & verified (done 2026-12-08): org
      `papilot`, database `t3coderelay` (`otlq4ohxt49h`), branch `main` (`zn0h44igy2rw`,
      `PS_5_AWS_X86`, `replicas: 0`, `ap-northeast`, `0` dedicated PgBouncers, PostgreSQL `18.7`,
      `SHOW max_connections = 25`), all 13 relay tables migrated, runtime role `ywx1q47hoqri`, and
      Cloudflare Hyperdrive `f913051bda984cec8f469504669abfee` (`origin_connection_limit: 10`,
      port `6432`, caching disabled). Spend alerts ($20) enabled; Clerk Native API enabled.
- [x] **Axiom Personal Access Token (org `papilot-zskz`) & Clerk `user.deleted` webhooks** (done
      2026-12-08): Axiom PAT (`xapt-...`) updated in 1Password and GitHub environments; Clerk
      `user.deleted` webhooks configured for both `prod` and `staging` with signing secrets in
      1Password and GitHub environments.
- [x] **`prod` relay deployed & verified (`https://relay.papilot.ai`)** (done 2026-12-08): Worker
      `t3coderelay-api-prod-bq5etnddn4qhnz2l` live with Hyperdrive (`f913051bda984cec8f469504669abfee`),
      4 Axiom ingest tokens + view, and queue consumers; verified `GET /health` (`200`),
      authenticated `GET /v1/environments` with a Clerk `papilot-relay` JWT (`200`), and unsigned
      `POST /v1/webhooks/clerk` (`401`). Logical database `relay_staging` created on the same `main`
      branch and migrated (19 Drizzle migrations / 13 tables); all 12 non-Axiom `staging` resources
      (runtime role `p2eq7z23l2yl`, Hyperdrive `fa4a2a00eea04f91aabcd6a4a975a472`, R2 bucket, 4
      queues, 2 scoped API tokens) created with 0 extra PlanetScale clusters/branches.
- [x] **`staging` relay deployed & verified (`https://relay-staging.papilot.ai`) + post-review hardening** (done
      2026-12-08): added env-gated `RELAY_AXIOM_SHARE_PROD_DATASETS=true` on both `prod` and
      `staging` (prod owns the 3 Axiom datasets and filters its own views/monitors/dashboards to
      exclude staging; untaggable mobile payloads are dropped with `400`), enforced Postgres
      `CONNECT` isolation (`PUBLIC` revoked on `postgres` and `relay_staging`; each stage role
      limited to its own DB; verified rejected connect on `postgres`), wired schema-version-gated
      branchless `relay_staging` migrations, tightened Hyperdrive budget (`prod 10 + staging 5 = 15`
      of 22 usable slots), restored exact merge-base upstream defaults when seams are unset, and
      added fail-closed workflow config + `alchemy plan` billed-resource guards.
- [x] GitHub `relay-staging` and `relay-prod` environment protection (`cu1ch3n/papilot3` → Settings →
      Environments, done 2026-12-09): **deployment branches** restricted to `main` only (custom
      branch policy `main`) on **both** `relay-staging` and `relay-prod`, enforced by GitHub in
      addition to the workflow's own `main`-ref checks. Required reviewers are intentionally **not**
      enabled (no manual approval step). (Optional follow-up: set
      `PAPILOT_RELAY_PLANETSCALE_CROSS_STAGE_RUNTIME_ROLES=pscale_api_p2eq7z23l2yl` on `relay-prod`
      if explicit cross-stage revoke assertion on `postgres` is desired.)
- [ ] APNs key from the Apple Developer account for `ai.papilot.app`, and a Firebase project with an
      FCM service account for Android (currently `APNS_ENABLED=false`, no FCM).
- [ ] Delete the unused `PAPILOT_RELAY_PLANETSCALE_DEDICATED_PGBOUNCER` variable from `relay-prod`
      and `relay-staging`, then redeploy `staging` and `prod` from `main` (Hyperdrive now connects
      directly to Postgres, 2026-12-09).

## CI

- [x] Make the repository public as `cu1ch3n/papilot3`, enable GitHub Actions and disable the 29
      upstream workflows that target T3's runners and infrastructure (done 2026-12-08).
- [ ] Delete the `PAPILOT_SYNC_TOKEN` repository secret if it was added. The weekly sync workflow
      that pushed `sync/upstream-*` branches is gone; the daily
      `papilot-upstream-sync-check.yml` only reads, so it needs no token (2026-12-09).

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
| 14  | `apps/mobile-nitro`                                                             | **Decided 2026-12-09 (rebrand review):** brand and ship it alongside `apps/mobile`; its store items are release gates above    |
| 15  | Mobile v1 surfaces                                                              | Manuscript PDF with annotations, task review accept/reject/comment, AI review, library and citations, Overleaf status          |
| 16  | Distribution channels and updater                                               | Take over Homebrew, Scoop, WinGet, APT, AUR, Nix and npm; use T3's Electron updater instead of Papilot's tarball layer updater |

## Product decisions

- [ ] Cutover plan for existing Papilot users: data migration from the old data directory, and
      moving the desktop update channel (app ID `ai.papilot.desktop`) to the new app.
- [ ] Provide a vector (SVG) Papilot logo if the branding agent cannot find one.
- [ ] Decide the future npm package name for `papilot3` (the unscoped `papilot` name on npm belongs to Papilot 0.15; until decided and published, `urls.npmPackageName` stays `null` and CLI/triage messages print the installed `papilot` command rather than `npx`).
