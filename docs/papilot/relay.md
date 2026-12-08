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

## Approach: deploy upstream's relay unchanged

To keep upstream merges routine, we deploy `infra/relay` as it is and configure it only through
environment variables and secrets. The apps point at it through build-time public config:

```dotenv
PAPILOT_CLERK_PUBLISHABLE_KEY=<our Clerk publishable key>
PAPILOT_CLERK_JWT_TEMPLATE=papilot-relay
PAPILOT_CLERK_CLI_OAUTH_CLIENT_ID=<our Clerk CLI OAuth client ID>
PAPILOT_RELAY_URL=https://relay.<our domain>
```

Relay-side configuration (Alchemy stage `prod`, plus a `staging` stage):

| Setting                                                                                           | Purpose                                                                             |
| ------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `RELAY_API_ZONE_NAME`                                                                             | Cloudflare zone for the relay API hostname and the email sending subdomain          |
| `RELAY_TUNNEL_ZONE_NAME`                                                                          | Cloudflare zone for managed environment tunnel hostnames (can be a separate domain) |
| `CLERK_SECRET_KEY`, `CLERK_PUBLISHABLE_KEY`, `CLERK_JWT_AUDIENCE`, `CLERK_WEBHOOK_SIGNING_SECRET` | Identity                                                                            |
| `APNS_ENVIRONMENT`, `APNS_TEAM_ID`, `APNS_KEY_ID`, `APNS_BUNDLE_ID`, `APNS_PRIVATE_KEY`           | iOS push and Live Activities for `ai.papilot.app`                                   |
| `FCM_SERVICE_ACCOUNT`                                                                             | Android push                                                                        |
| PlanetScale and Axiom credentials                                                                 | Database and observability, as Alchemy providers expect                             |

Upstream code changes needed for the relay: none expected. The user-visible product name for the
feature ("T3 Connect" in the apps) changes through `papilot/branding`, proposed name "Papilot
Connect". Clerk redirect schemes use `papilot://` and `papilot-dev://` instead of `t3code://`.
Internal monitor and trace names in `infra/relay` mention T3 but are only visible to us in Axiom,
so they stay unchanged.

## Deployment

- Deploy from this repository with Alchemy into our Cloudflare account, from a new
  `.github/workflows/papilot-relay-deploy.yml` (manual dispatch per stage) or from a maintainer's
  machine. Upstream's `deploy-relay.yml`, `relay-preview.yml` and `relay-preview-cleanup.yml`
  stay disabled.
- Stages: `staging` for development builds, `prod` for release builds. Each app variant embeds
  the matching relay URL and Clerk keys.
- Upstream relay changes arrive with each upstream sync. Relay migrations run as part of the
  Alchemy deploy, so deploy `staging` first after every sync that touches `infra/relay`.

## Open decision: identity provider

Papilot Cloud (`PapilotAI/cloud`) already has its own accounts (passkeys, email OTP, Google and
GitHub OAuth). The relay expects Clerk.

- **Recommended now: use Clerk.** No relay code changes, so upstream merges stay clean. Users get a
  separate Papilot Connect sign-in.
- **Later, if needed: unify with Papilot Cloud accounts.** Either federate Clerk with Papilot Cloud as
  an OAuth/OIDC provider, or add a generic identity seam to `infra/relay` and register a Papilot
  Cloud verifier. The second option touches upstream relay code and goes in the ledger.

## Region note

Managed tunnels and the relay run on Cloudflare's network, and sign-in runs on Clerk. Test both from
mainland China early, because some Papilot users connect from there; LAN and Tailscale access keep
working without the relay.
