# Self-hosted relay

Papilot runs its own relay instead of T3 Connect. The relay gives users remote access to their
Papilot environments from other devices (web and mobile) and delivers mobile push notifications and
Live Activities.

## What the relay is

The relay is upstream's `infra/relay`: a Cloudflare Worker deployed with Alchemy
(`infra/relay/alchemy.run.ts`). See `docs/internals/06_t3-connect.md`, `infra/relay/README.md` and
`docs/operations/02_connect-setup.md`.

- It is a control plane, not a proxy. It links environments to accounts, allocates managed
  Cloudflare Tunnel hostnames, and mints one-time DPoP-bound bootstrap credentials. Normal HTTP and
  WebSocket traffic goes straight from the client to the environment's tunnel hostname.
- It stores account, link, allocation and device records in Postgres (PlanetScale, reached through
  Cloudflare Hyperdrive).
- It uses Durable Objects (webhook inbox), Queues (agent activity), Cron (tunnel and account
  cleanup) and Cloudflare Email Sending (account deletion notices).
- It sends iOS push and Live Activities through APNs, and Android push through FCM HTTP v1.
- Identity comes from Clerk: desktop/mobile OAuth, CLI device authorization, and a JWT template the
  relay verifies.
- Traces and monitors go to Axiom.

## Approach: minimal env seam on upstream's relay

To keep upstream merges routine, we deploy `infra/relay` with only a minimal, upstream-compatible
environment-variable seam for sizing and cost control (recorded in `papilot/UPSTREAM_PATCHES.md`).
All defaults match upstream's behavior (`PS_320`, `replicas: 2`, `us-west`, `aws:us-west-2`,
direct Hyperdrive origin with `originConnectionLimit` `80`/`40`, reaper concurrency `8`, stage branch
enabled).

The apps point at the relay through build-time public config:

```dotenv
T3CODE_CLERK_PUBLISHABLE_KEY=<our Clerk publishable key>
T3CODE_CLERK_JWT_TEMPLATE=papilot-relay
T3CODE_CLERK_CLI_OAUTH_CLIENT_ID=aJXB0SVP1IIK8VfH
T3CODE_RELAY_URL=https://relay-staging.papilot.ai # or https://relay.papilot.ai for prod
```

Relay-side configuration (Alchemy stages `prod` and `staging`, mapped from `PAPILOT_RELAY_*` in
`.github/workflows/papilot-relay-deploy.yml`):

| Setting                                                                                                               | Purpose                                                                                                                                                                                                                                        |
| --------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `RELAY_API_ZONE_NAME`                                                                                                 | Cloudflare zone for the relay API hostname (`papilot.ai`) and email sending subdomain                                                                                                                                                          |
| `RELAY_TUNNEL_ZONE_NAME`                                                                                              | Cloudflare zone for managed environment tunnel hostnames (`papilot.app`)                                                                                                                                                                       |
| `RELAY_PLANETSCALE_CLUSTER_SIZE`, `RELAY_PLANETSCALE_REPLICAS`, `RELAY_PLANETSCALE_REGION`                            | PlanetScale Postgres sizing (`PS_5`, `0`, `ap-northeast`; unset preserves upstream `PS_320`, `2`, `us-west`)                                                                                                                                   |
| `RELAY_PLANETSCALE_DEDICATED_PGBOUNCER`                                                                               | Route Hyperdrive through PgBouncer on port 6432 (`none` = free built-in local bouncer, other values = dedicated `\|<name>` bouncer; unset preserves upstream's direct origin)                                                                  |
| `RELAY_PLANETSCALE_STAGE_BRANCH`, `RELAY_PLANETSCALE_LOGICAL_DATABASE`, `RELAY_PLANETSCALE_ISOLATE_LOGICAL_DATABASES` | Set `false` + `relay_staging` on staging (rejects `postgres`/templates on non-prod) and `ISOLATE_LOGICAL_DATABASES=true` on prod to avoid a second billed branch while enforcing per-database `CONNECT` isolation and gated staging migrations |
| `RELAY_HYPERDRIVE_ORIGIN_CONNECTION_LIMIT`                                                                            | Hyperdrive soft origin connection cap (`10` on `prod`, `5` on `staging` — Cloudflare minimum is `5`; unset preserves upstream `80` on `prod`, `40` elsewhere)                                                                                  |
| `RELAY_WORKER_PLACEMENT_REGION`                                                                                       | Cloudflare Worker targeted placement (`aws:ap-northeast-1`, co-located with `ap-northeast`; unset preserves `aws:us-west-2`)                                                                                                                   |
| `RELAY_TUNNEL_CLEANUP_CONCURRENCY`                                                                                    | Tunnel reaper delete concurrency (`2` for `PS_5`; unset preserves upstream `8`)                                                                                                                                                                |
| `RELAY_AXIOM_SHARE_PROD_DATASETS`                                                                                     | Set `true` on both `prod` and `staging` so `staging` reuses `prod`'s 3 Axiom datasets while both stages tag `deployment.environment` and filter their own views/monitors/dashboards (unset preserves upstream `false`)                         |
| `CLERK_SECRET_KEY`, `CLERK_PUBLISHABLE_KEY`, `CLERK_JWT_AUDIENCE`, `CLERK_WEBHOOK_SIGNING_SECRET`                     | Identity (`CLERK_JWT_AUDIENCE=papilot-relay`)                                                                                                                                                                                                  |
| `APNS_ENABLED`, `APNS_ENVIRONMENT`, `APNS_TEAM_ID`, `APNS_KEY_ID`, `APNS_BUNDLE_ID`, `APNS_PRIVATE_KEY`               | iOS push (`APNS_ENABLED=false` until Apple Developer push key is ready)                                                                                                                                                                        |
| `FCM_SERVICE_ACCOUNT`                                                                                                 | Optional Android push (omitted for now)                                                                                                                                                                                                        |
| `PLANETSCALE_ORGANIZATION`, `PLANETSCALE_API_TOKEN_ID`, `PLANETSCALE_API_TOKEN`, `AXIOM_ORG_ID`, `AXIOM_TOKEN`        | Database and observability, as Alchemy providers expect                                                                                                                                                                                        |

The user-visible product name for the feature ("T3 Connect" in the apps) changes through
`papilot/branding` ("Papilot Connect"). Clerk redirect schemes use `papilot://` and `papilot-dev://`
instead of `t3code://`. Internal monitor and trace names in `infra/relay` mention T3 but are only
visible to us in Axiom, so they stay unchanged.

## Sizing, region, and cost decisions (decided 2026-12-08)

- **PlanetScale Postgres:** **`PS_5` single node (`replicas: 0`)** — **$5/month** (1/16 vCPU,
  512 MiB RAM, 10 GB storage, 10 GB egress included; vs upstream's `PS_320` 3-node HA at
  ~$570/month). First upgrade path if HA is needed later: `PS_5` 3-node HA ($15/month).
- **PgBouncer & Hyperdrive connection budget:** Use the built-in local PgBouncer on port 6432
  (`RELAY_PLANETSCALE_DEDICATED_PGBOUNCER=none`, **$0 extra**, avoiding a paid dedicated PgBouncer
  add-on; leaving the var unset uses upstream's direct Postgres origin). Observed `PS_5` limits on
  `t3coderelay` are `max_connections = 25` with `superuser_reserved_connections = 3` (**22** usable
  non-superuser slots). Papilot budgets `prod` at `RELAY_HYPERDRIVE_ORIGIN_CONNECTION_LIMIT=10` and
  `staging` at `5` (Cloudflare Hyperdrive's API minimum is `5`), totaling **15** across both stages
  with caching disabled — leaving 7 slots of headroom for migrations, admin checks, and bursts.
  **Caveat:** Cloudflare Hyperdrive's `origin_connection_limit` is a **soft** cap (not a strict
  cluster-wide Postgres lock), and PlanetScale's built-in PgBouncer pools client sessions onto
  Postgres backends; monitor connection pressure if staging and prod experience concurrent spikes.
- **Tunnel reaper concurrency:** `RELAY_TUNNEL_CLEANUP_CONCURRENCY=2` (down from upstream's `8`)
  so cron sweeps never starve request handlers on a shared `PS_5` pool.
- **Region:** **`ap-northeast` (AWS Tokyo, `ap-northeast-1`)** with Worker targeted placement
  `RELAY_WORKER_PLACEMENT_REGION=aws:ap-northeast-1`.
  - `PS_5` single-node base compute is **$5/month** in `us-west`, `ap-northeast`, and `ap-southeast`
    (storage overage past 10 GB is ~$0.15/GB in Tokyo/Singapore vs ~$0.125/GB in Oregon, negligible
    for control-plane rows).
  - The Worker is pinned next to PlanetScale via Cloudflare targeted placement so sequential
    Hyperdrive queries stay local (~1–3 ms) while clients pay one hop to the relay region (normal
    traffic goes directly over Cloudflare Tunnels on `papilot.app`).
  - Tokyo gives ~45–70 ms latency for mainland China / East Asia (2–3× faster than `us-west`'s
    ~150–200 ms) while keeping ~100 ms trans-Pacific latency to North America (faster than
    Singapore's ~170+ ms to the US).
- **Staging database & role isolation (no second billed cluster):** Each PlanetScale Postgres branch
  runs as its own billed cluster (a `PS-DEV` branch adds $5/month). Papilot sets
  `RELAY_PLANETSCALE_STAGE_BRANCH=false` and `RELAY_PLANETSCALE_LOGICAL_DATABASE=relay_staging` on
  `relay-staging` (non-prod stages reject `postgres` and template DB names) and
  `RELAY_PLANETSCALE_ISOLATE_LOGICAL_DATABASES=true` on `relay-prod` (**$0 extra/month**; total
  PlanetScale cost stays **$5/month**). Every deploy runs `RelayPostgresLogicalDatabase` before
  `RelayHyperdrive` and the Worker update, serialized across stages by both the workflow's shared
  concurrency group (`papilot-relay`) and a Postgres session advisory lock
  (`pg_advisory_lock(73420192837465)`):
  - Each stage strictly scopes DDL to its own managed database (`postgres` on `prod`, `relay_staging`
    on `staging`) and never enumerates or alters another database.
  - When creating a new logical database, it runs `CREATE DATABASE ... ALLOW_CONNECTIONS false` so no
    non-superuser session can connect before ACLs commit.
  - Before any migration runs, it executes **one atomic transaction (`BEGIN` ... `COMMIT`)** that
    queries effective explicit `CONNECT` grantees on that target database via `aclexplode`, revokes
    `CONNECT` from `PUBLIC` and from **known cross-stage runtime roles only** (prod's referenced
    `RelayPostgresRuntimeRole` on staging, plus any roles listed in
    `RELAY_PLANETSCALE_CROSS_STAGE_RUNTIME_ROLES`, preserving all unrelated maintenance/DBA grants),
    grants `CONNECT` to `postgres` and that stage's runtime role, and (when newly created or left
    disabled after a failed run) runs `ALTER DATABASE ... ALLOW_CONNECTIONS true`. A failure inside
    the transaction rolls back cleanly and leaves a newly created DB unconnectable. Each role in
    `RELAY_PLANETSCALE_CROSS_STAGE_RUNTIME_ROLES` is validated against the live `CONNECT` grant list
    and emits a warning if it matches nothing (so misspelled entries do not fail silently — verify
    the role name if you expected an active grant to be revoked).
  - On `staging`, it then verifies `current_database() == 'relay_staging'` and **bidirectionally**
    gates Drizzle migrations by comparing `@alchemy.run/sql` `MigrationRecord` (`name`, `hash`)
    entries against `relay_migrations` — refusing to deploy if any applied migration is missing
    locally (older branch against newer schema) or has a mismatched hash.
- **Shared Axiom datasets & direct client tracing:** Axiom's free `personal` tier caps org
  `papilot-zskz` at `maxDatasets: 3`. Setting `RELAY_AXIOM_SHARE_PROD_DATASETS=true` on both `prod`
  and `staging` keeps `prod` as owner of the 3 datasets while `staging` references them via
  `Axiom.Dataset.ref`:
  - Both stages stamp both `deployment.environment` and `deployment.environment.name` onto Worker
    spans and forwarded mobile OTLP payloads, and reject untaggable mobile payloads (`400`) instead
    of forwarding them untagged.
  - `prod` views, monitors, and dashboards extract `deployment.environment.name` (matching
    `packages/shared/src/releaseResource.ts`), `deployment.environment`, and `alchemy.stage`, and
    filter to `deploymentEnvironment in ('prod', 'production') or isempty(deploymentEnvironment)`
    (admitting prod/production and legacy untagged prod-only records while excluding `staging` and
    `development`). `staging` views filter strictly to `deploymentEnvironment == 'staging'`.
  - Direct client/mobile ingest tokens (`RelayMobileAxiomIngestToken`, `RelayClientAxiomIngestToken`)
    are omitted on shared-dataset non-prod stages (`staging`), and `PublishClientConfig` (versioned
    via `formatVersion: 2` so upgrades rewrite existing files) writes an explicit `"disabled"`
    sentinel for `T3CODE_MOBILE_OTLP_TRACES_*` and `T3CODE_RELAY_CLIENT_OTLP_TRACES_*`. Both the
    build env resolver (`scripts/lib/public-config.ts`, clearing any earlier
    `EXPO_PUBLIC_OTLP_TRACES_*` / `VITE_RELAY_OTLP_TRACES_*` values) and the server tracing resolver
    (`apps/server/src/cloud/publicConfig.ts`, overriding compiled-in prod fallback credentials)
    honor `"disabled"` so staging builds cannot export direct client traces into
    `t3-code-relay-traces-prod`. Move staging to a separate Axiom org if direct client tracing from
    staging is ever needed.
- **Cloudflare Workers Paid & R2:**
  - **R2** is enabled for `MobileSourceMapsBucket` (first 10 GB/month free once a payment method is
    on file).
  - **Workers Paid ($5/month)** is enabled for production and staging: Workers Free caps CPU time at
    10 ms/invocation (tight for Effect + Clerk JWKS + WebCrypto + Drizzle + cron), caps Hyperdrive
    `originConnectionLimit` at 20, and restricts Cloudflare Email Sending to verified account
    addresses (`E_RECIPIENT_PLAN_RESTRICTED` on user deletion notices).
- **Estimated monthly baseline:** **$5/mo PlanetScale (`PS_5`, single node) + $5/mo Cloudflare
  Workers Paid = ~$10/month** (Axiom free tier + Clerk dev/free tier; R2 within 10 GB free tier).

## Provisioned IDs (non-secret)

| Service     | Resource                                      | Value / ID                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ----------- | --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Clerk (dev) | Instance                                      | `ins_3NBwmY0aRXZYvASWj65j51OMp9E` (`usable-toucan-1252.clerk.accounts.dev`)                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Clerk (dev) | JWT template `papilot-relay`                  | `jtmp_3NByNGd3L9YXTCN18RiQ5xDdb4I` (`{"aud":"papilot-relay"}`)                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Clerk (dev) | CLI OAuth app `Papilot CLI`                   | `oa_3NByNSdR673NsJAIR1fwDUmnCES`, client ID `aJXB0SVP1IIK8VfH` (public, PKCE + device authorization grant enabled, redirect `http://127.0.0.1:34338/callback`, scopes `openid profile email offline_access`)                                                                                                                                                                                                                                                                                                   |
| Clerk (dev) | SSO redirect allowlist                        | `papilot://app/` (`ru_3NByOKYuaANmntubsrXb1bo81DI`), `papilot-dev://app/` (`ru_3NByOSirOHB2Lr7Vb70WuqCKNEt`)                                                                                                                                                                                                                                                                                                                                                                                                   |
| Clerk (dev) | Instance `allowed_origins`                    | `["papilot://app", "papilot-dev://app"]`                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Cloudflare  | Account & `workers.dev` subdomain             | `4c6ec5924f0493e8bcd335d8e08b3828` (`papilot.workers.dev`, Workers Paid + R2 enabled)                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Cloudflare  | Alchemy state store Worker                    | `alchemy-state-store` (`https://alchemy-state-store.papilot.workers.dev`, v8)                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Cloudflare  | Adopted zones                                 | `papilot.ai` (`f634d16270b55464dd71d7151053de7e`), `papilot.app` (`b723526c616965d5941cf2a95465f1ac`)                                                                                                                                                                                                                                                                                                                                                                                                          |
| Cloudflare  | Relay API Workers (`prod` & `staging`)        | `prod`: `t3coderelay-api-prod-bq5etnddn4qhnz2l` (`https://relay.papilot.ai`); `staging`: `t3coderelay-api-staging-wsj4mhk3774mnmpb` (`https://relay-staging.papilot.ai`). Both use placement `aws:ap-northeast-1`, Durable Object `HookInboxObject`, Cron `*/5 * * * *`, and APNs & FCM queue consumers; both live & verified.                                                                                                                                                                                 |
| Cloudflare  | Email Sending subdomain (`prod`)              | `mail.papilot.ai` (`bccae104afe2456d8a211cff86689390`, enabled)                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Cloudflare  | R2 source-maps buckets                        | `prod`: `t3-code-mobile-sourcemaps-prod`; `staging`: `t3-code-mobile-sourcemaps-staging`                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Cloudflare  | Queues (`prod`)                               | APNs `t3coderelay-relayapnsdeliveryqueue-prod-35dlaovi5kyo3tki` (`810884ad1b2d45beab079c4d8cbb88cf`), APNs DLQ `t3coderelay-relayapnsdeliverydeadletteraqpf4f36chk3mtjfhdlyoiep` (`506b0e763e6e480c954da5086fe9c49f`), FCM `t3coderelay-relayfcmdeliveryqueue-prod-7hmekkpkwhtlidfz` (`a8d31666b61b4cb7a9db2cc67ef0a650`), FCM DLQ `t3coderelay-relayfcmdeliverydeadletterqdv22j5g44mfh7hrsq6ornr2p` (`9cda8dd32c2b48758573ed53270c1a09`)                                                                      |
| Cloudflare  | Queues (`staging`)                            | APNs `t3coderelay-relayapnsdeliveryqueue-staging-b6cwuta2kg6x3hq6` (`9a5e6f1fc03840eca6b10a579510f944`), APNs DLQ `t3coderelay-relayapnsdeliverydeadletternwdkojnvcac63ylw7w47qucs` (`daccb56c955c4d73a7ce72a13ba7cac8`), FCM `t3coderelay-relayfcmdeliveryqueue-staging-ewlfd2eqrwbmbicn` (`2ce8104ff7c541bd91c47c56052c5bcb`), FCM DLQ `t3coderelay-relayfcmdeliverydeadletterqggngqbiomt72jyx5jvu5uihq` (`e97d82d4a94d4346840ffa3a96281ed2`)                                                                |
| Cloudflare  | Scoped Account API tokens                     | `prod`: `t3-code-mobile-sourcemaps-upload-prod` (`7518f9cbead3a5367b00edf865444358`), `T3CodeRelay-ApiToken-prod-l5ebl67ef2lcrrni` (`58d315aee78225176d6f69a492811e79`); `staging`: `t3-code-mobile-sourcemaps-upload-staging` (`ee9ad414ff5337c577481e3d91b7bdd1`), `T3CodeRelay-ApiToken-staging-zjzarzavaukll4wv` (`25a9dafb9da731e1b38da9d829ced38f`)                                                                                                                                                      |
| Cloudflare  | Hyperdrive (`prod` & `staging`)               | `prod`: `t3coderelay-relayhyperdrive-prod-ukwlmvjdn5ip3me3` (`f913051bda984cec8f469504669abfee`, db `postgres`, `origin_connection_limit: 10`); `staging`: `t3coderelay-relayhyperdrive-staging-beo5quyav2wyra7m` (`fa4a2a00eea04f91aabcd6a4a975a472`, db `relay_staging`, `origin_connection_limit: 5`). Both target `aws-ap-northeast-1-2.pg.psdb.cloud:6432` (default local PgBouncer), `caching: { disabled: true }`                                                                                       |
| Axiom       | Organization, shared datasets, tokens & views | Org `papilot-zskz` (`personal` free tier, `maxDatasets: 3`); 3 shared datasets owned by `prod` (`t3-code-relay-traces-prod` 28d, `t3-code-mobile-logs-prod` 30d, `t3-code-mobile-metrics-prod` 30d); per-stage scoped ingest tokens (4 `prod` + 2 `staging`, with staging direct client/mobile ingest tokens disabled) and per-stage `RelayRecentSpansView` (`t3-code-relay-recent-spans-prod` filtered to `prod`/`production`/untagged, `t3-code-relay-recent-spans-staging` filtered strictly to `staging`). |
| PlanetScale | Database `t3coderelay` (org `papilot`)        | ID `otlq4ohxt49h` (`postgresql`, PostgreSQL `18.7`, `ready`), region `ap-northeast`; single branch `main` (`zn0h44igy2rw`, `PS_5_AWS_X86`, `replicas: 0`, `0` dedicated PgBouncers); logical DBs `postgres` (`prod`) and `relay_staging` (`staging`, 19 Drizzle migrations / 13 tables applied); runtime roles `ywx1q47hoqri` (`prod`) and `p2eq7z23l2yl` (`staging`), isolated via `REVOKE CONNECT FROM PUBLIC` and per-database `GRANT CONNECT`.                                                             |
| GitHub      | Environments `relay-prod`, `relay-staging`    | `cu1ch3n/papilot3`: `relay-prod` (17 vars + 6 secrets) and `relay-staging` (18 vars + 6 secrets), both restricted by GitHub custom deployment-branch policy to `main` only (no required reviewers / no manual approval step), with explicit sizing, `DEDICATED_PGBOUNCER=none`, `ISOLATE_LOGICAL_DATABASES=true` (`prod`), `AXIOM_SHARE_PROD_DATASETS=true`, `PAPILOT_RELAY_AXIOM_TOKEN` (PAT), and `PAPILOT_RELAY_CLERK_WEBHOOK_SIGNING_SECRET`.                                                              |

Observed `PS_5` (`PS_5_AWS_X86`, `ap-northeast`) connection limits (verified 2026-12-08): `SHOW max_connections = 25`, `SHOW superuser_reserved_connections = 3` (22 usable non-superuser slots; combined Hyperdrive soft budget `prod 10 + staging 5 = 15`).

Live verification (`prod` at `https://relay.papilot.ai` and `staging` at `https://relay-staging.papilot.ai`, verified 2026-12-08):

- `GET /health` -> `200 {"ok":true,"service":"relay"}` on both `prod` and `staging` (Worker + Hyperdrive `SELECT 1` -> PlanetScale PgBouncer)
- `GET /v1/environments` with a Clerk `papilot-relay` JWT (disposable test users created and deleted immediately after) -> `200 {"environments":[]}` on both `prod` and `staging` (JWKS + Hyperdrive Postgres query); unauthenticated -> `401`
- Unsigned `POST /v1/webhooks/clerk` -> `401` on both `prod` and `staging` (`CLERK_WEBHOOK_SIGNING_SECRET` active)
- Postgres `CONNECT` isolation verified live: `PUBLIC` has `CONNECT = false` on both `postgres` and `relay_staging`, `pscale_api_ywx1q47hoqri` (`prod`) can connect only to `postgres`, `pscale_api_p2eq7z23l2yl` (`staging`) can connect only to `relay_staging`, and a staging-equivalent role (`pg_read_all_data` + `pg_write_all_data` + `CONNECT` on `relay_staging` only) was rejected on `postgres` with `permission denied for database "postgres"` while succeeding on `relay_staging`
- Shared Axiom telemetry verified: both `prod` and `staging` spans land in `t3-code-relay-traces-prod` tagged with `attributes.custom['deployment.environment']` (`"prod"` / `"staging"`) and `resource.custom['alchemy.stage']`, untaggable mobile telemetry payloads are rejected with `400 {"error":"invalid_body"}` instead of forwarded untagged, and both views/monitors filter to their own stage

Clerk `user.deleted` webhook URLs:

- `prod`: `https://relay.papilot.ai/v1/webhooks/clerk`
- `staging`: `https://relay-staging.papilot.ai/v1/webhooks/clerk`

## Deployment

- **Both cloud `plan` and `deploy` are CI-only (`Papilot Relay Deploy` workflow, backed by `papilot/scripts/relay-deploy.ts`). There is no local cloud plan; raw `alchemy plan`, `alchemy deploy`, and `alchemy destroy` are forbidden, and `infra/relay/package.json`'s `plan`, `deploy`, and `destroy` scripts all route to `relay-deploy.ts`.**
  - Alchemy's Cloudflare HTTP state store (`Cloudflare.state()`) performs unconditional PUTs with
    **no cross-process state lease**, and its credential-refresh flow can upload a temporary
    edge-preview Worker on cache miss. Keeping developer machines completely out of cloud Alchemy
    runs eliminates both state overwrites and accidental local preview uploads.
  - **Both `relay-staging` and `relay-prod` run `plan` and `deploy` only from `refs/heads/main`:**
    - Dispatch `.github/workflows/papilot-relay-deploy.yml` (`workflow_dispatch`) from `main` with
      `operation: plan` (default, previews changes without applying) or `operation: deploy`
      (applies the single guarded plan), plus `stage: staging | prod`.
    - The `deploy_relay` job is gated on
      `github.repository == 'cu1ch3n/papilot3' && github.ref == 'refs/heads/main'` and carries the
      shared `concurrency.group: papilot-relay` (`cancel-in-progress: false`) directly on the job
      (not workflow-level), so a refused non-`main` dispatch cannot displace a pending `main` run.
    - Any non-`main` dispatch hits the secret-free `refuse_non_main_ref` job (no `environment:`, no
      `concurrency:`, no `secrets.*`) and fails closed. Feature branches never receive cloud
      secrets; validate them with normal offline CI (typecheck, guard/wiring tests, offline config
      validation with fakes).
    - `relay-deploy.ts` independently refuses `plan`, `deploy`, and `destroy` outside CI
      (`CI=true` and `GITHUB_ACTIONS=true` on `cu1ch3n/papilot3` / `Papilot Relay Deploy` /
      `refs/heads/main` for both `staging` and `prod`), directing operators to the CI plan job. Note
      that these CI environment variable checks are **spoofable workflow guardrails** against
      accidental local runs, not a cryptographic security boundary — actual credential isolation
      relies on keeping deploy tokens scoped to GitHub Environments with `main`-only deployment
      branch rules enforced by GitHub on **both** `relay-staging` and `relay-prod` (plus the
      workflow's own `main`-ref checks; required reviewers are intentionally not enabled, so there
      is no manual approval step).
  - **Local developer checks (offline only):** Run `pnpm --filter t3code-relay typecheck`,
    `pnpm --filter t3code-relay test`, and offline `relay-deploy-guards.ts` validation with fixture
    envs. To preview live cloud diffs, merge to `main` and dispatch `Papilot Relay Deploy` with
    `operation: plan`. Upstream's `deploy-relay.yml`, `relay-preview.yml`, and
    `relay-preview-cleanup.yml` stay disabled.
  - **`destroy` is refused outright for managed stages (`prod`, `staging`):** `infra/relay`'s
    `destroy` script routes through `relay-deploy.ts destroy` and aborts immediately so no package
    script can tear down live infrastructure. **Manual teardown procedure** (if a managed stage
    must ever be retired):
    1. Obtain explicit maintainer approval and confirm no active clients depend on the stage.
    2. Disable/pause traffic (DNS / Worker route) and back up the PlanetScale database if needed.
    3. Remove or retire resources individually via provider dashboards/CLIs (never run `alchemy destroy`
       against `prod` while `staging` still references `prod` state) and reconcile Alchemy state
       through a reviewed, temporary CI workflow change serialized under `concurrency.group: papilot-relay`.
  - **Emergency deploy procedure:** Do **not** run locally. Merge or temporarily update
    `.github/workflows/papilot-relay-deploy.yml` on `main` (and preview first with
    `operation: plan`, then dispatch `operation: deploy` with any explicit per-run
    `allow_plan_mutations` override) so every apply remains serialized under the job's shared
    concurrency group.
  - **GitHub Environment protection (configured on BOTH environments):** Both `relay-staging` and
    `relay-prod` on `cu1ch3n/papilot3` enforce a GitHub custom deployment-branch policy restricted
    to **`main` only**, paired with the workflow's own `main`-ref checks (`deploy_relay.if` and
    `refuse_non_main_ref`), so feature branches can never receive write-capable
    PlanetScale/Cloudflare secrets even if a workflow file is altered. Required reviewers are
    intentionally **not** enabled on either environment (no manual approval step).
  - **PlanetScale service token scope:** The PlanetScale service token (`PAPILOT_RELAY_PLANETSCALE_API_TOKEN`)
    is necessarily write-capable because `apply` creates and deletes short-lived temporary admin
    roles (`PostgresLogicalDatabaseProvider`) and manages per-stage runtime roles.
  - Inside CI, `relay-deploy.ts` refuses to run if `infra/relay/.env` exists, validates all required
    per-stage sizing, domain, isolation, cleanup-mode, APNs, and sharing variables using Alchemy's
    pinned `loadConfigProvider` directly, refuses `--force`, runs a **read-only pre-apply
    PlanetScale API check** requiring `cluster_name` to match `PS_5*`, `has_replicas === false`,
    `has_read_only_replicas === false`, and `region.slug === "ap-northeast"` (failing closed if any
    field is missing or drifted), computes **one** `Alchemist.plan` snapshot, verifies the exact
    pinned `snapshot.native` shape (requiring plain-record `resources`/`deletions`/`actions`/`actionDeletions`
    and failing closed on unknown top-level keys), guards every resource strictly by own-property
    provider `resource.Type`, and on `operation: deploy` passes that exact `snapshot` to
    `Alchemist.apply(snapshot)`:
    - Unclassified/unknown resource types **fail closed** on any non-`noop` mutation.
    - Billed PlanetScale DB/branch types (`Planetscale.PostgresDatabase`,
      `Planetscale.PostgresBranch`, etc.) and `Axiom.Dataset` block **every** mutation (including
      `update`). Routine `prod` deploys carrying new Drizzle migrations require dispatching with
      `allow_plan_mutations: RelayPostgresDatabase:update` after checking the live branch SKU
      (also enforced automatically by the runner's read-only pre-apply SKU check).
    - Live services, credentials, and stateful resources (`Cloudflare.Worker`,
      `Cloudflare.Queues.Consumer`, `Cloudflare.Email.SendingSubdomain`,
      `Cloudflare.ApiToken.AccountApiToken`, `Axiom.ApiToken`, `Cloudflare.Hyperdrive`,
      `T3CodeRelay.PostgresLogicalDatabase`, `Planetscale.PostgresRole`, `Cloudflare.R2.Bucket`,
      `Cloudflare.Zone.Zone`, `Cloudflare.Queues.Queue`, `Alchemy.KeyPair`, `Alchemy.Random`) allow
      only `noop`, `create`, and `update`; `delete`, `replace`, `orphaned`, and `adopted` require an
      exact per-run `LogicalId:action` override (no persistent variable, no bare IDs, no wildcards),
      and every consumed exception is logged.
- **Why `prod` must deploy once before `staging`:** Alchemy's `staging` stage calls
  `Planetscale.PostgresDatabase.ref("RelayPostgresDatabase", { stage: "prod" })`,
  `Planetscale.PostgresRole.ref("RelayPostgresRuntimeRole", { stage: "prod" })` (read-only ref used
  to revoke prod's runtime role from `relay_staging`), `Axiom.Dataset.ref(..., { stage: "prod" })`
  (when `RELAY_AXIOM_SHARE_PROD_DATASETS=true`), and `Cloudflare.Zone.Zone.ref(..., { stage: "prod" })`
  (`infra/relay/src/db.ts`, `infra/relay/src/observability.ts`, `infra/relay/src/zone.ts`), and only
  `stage === "prod"` creates the Cloudflare Email Sending subdomain `mail.papilot.ai`
  (`infra/relay/src/worker.ts`). Those state refs fail until `prod` has been deployed once into
  `Cloudflare.state()`.
- Stages: `staging` for development builds, `prod` for release builds. Each app variant embeds
  the matching relay URL and Clerk keys.
- Upstream relay changes arrive with each upstream sync. On `prod`, `Planetscale.PostgresDatabase`
  runs Drizzle migrations on `postgres`; on branchless `staging`, `RelayPostgresLogicalDatabase`
  verifies `current_database() == 'relay_staging'`, runs schema-version-gated Drizzle migrations
  against `relay_staging` before `RelayHyperdrive` and Worker updates, and idempotently re-asserts
  per-database `CONNECT` grants on both stages. Deploy `staging` first after every sync that touches
  `infra/relay`.

## Cloudflare API token scope for Alchemy

`cf --profile papilot` uses an OAuth session that cannot mint API tokens (`403 [9109]`), so create
one scoped token in the Cloudflare Dashboard (and save it to 1Password + GitHub Actions secret
`PAPILOT_RELAY_CLOUDFLARE_API_TOKEN`):

- **Account (`4c6ec5924f0493e8bcd335d8e08b3828`):** Workers Scripts (Edit), Workers Tail (Read),
  Workers R2 Storage (Edit), Queues (Edit), Hyperdrive (Edit), Cloudflare Tunnel (Edit), Secrets
  Store (Edit, required by `Cloudflare.state()`), Account API Tokens (Edit, required for Alchemy's
  runtime-scoped R2/Tunnel/DNS tokens), Account Settings (Read), Email Sending (Edit).
- **Zones (`papilot.ai` and `papilot.app` only):** Zone (Read), DNS (Edit), Workers Routes (Edit),
  SSL and Certificates (Edit), Email Routing Rules (Edit).

## Open decision: identity provider

Papilot Cloud (`PapilotAI/cloud`) already has its own accounts (passkeys, email OTP, Google and
GitHub OAuth). The relay expects Clerk.

- **Decided now: use Clerk.** No relay auth code changes, so upstream merges stay clean. Users get
  a separate Papilot Connect sign-in.
- **Later, if needed: unify with Papilot Cloud accounts.** Either federate Clerk with Papilot Cloud
  as an OAuth/OIDC provider, or add a generic identity seam to `infra/relay` and register a Papilot
  Cloud verifier. The second option touches upstream relay code and goes in the ledger.

## Region note

Managed tunnels and the relay run on Cloudflare's network, and sign-in runs on Clerk. Test both from
mainland China early, because some Papilot users connect from there; LAN and Tailscale access keep
working without the relay.
