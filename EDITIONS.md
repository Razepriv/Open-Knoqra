# KNOQRA editions

KNOQRA comes in two editions built from one codebase.

| | Open source (this repository) | KNOQRA Cloud (hosted at [knoqra.app](https://knoqra.app)) |
| --- | --- | --- |
| License | [AGPL-3.0](LICENSE) with [additional terms](ADDITIONAL-TERMS.md) | Hosted service |
| Who runs it | You, on your own Cloudflare account and Postgres ([self-host guide](docs/self-host.md)) | KNOQRA |
| Source | [github.com/Razepriv/Open-Knoqra](https://github.com/Razepriv/Open-Knoqra) | Private |
| Telephony | Your own Telnyx or Plivo account, connected in the Desk | KNOQRA's account, or your own |
| License key | Free, but none are being issued yet, so a new install can't be unlocked ([licensing](docs/licensing.md)) | Not needed |

## What the open-source edition includes

Calls, messages and contacts for one person, which is Phase 1 on the [roadmap](ROADMAP.md):

- **Calls:** the dialer and outbound calls, with consent and spend checks on the server before anything dials, call outcomes, and a spend cut-off during a call. A power dialer shows one contact at a time and you press Call. Incoming calls work with the fake provider. On a real Telnyx line, answering them doesn't work yet.
- **Contacts:** a timeline per contact, consent per channel, duplicate merge and CSV import.
- **Inbox:** SMS and WhatsApp threads, with the messaging policy enforced on the server. SMS to US numbers needs 10DLC approval first.
- **Numbers and usage:** sync, assign and buy numbers on your own provider account, the setup wizard, the usage page and daily reconciliation.
- **Wallet:** an append-only ledger with warn and stop caps. It tracks your own provider spend: calls are estimated at a flat $0.01 a billed minute and reconciled against what the provider billed.
- **Today:** the week grid, streak, focus timer, tasks, notifications and the command palette.
- **Otto:** the assistant that drafts messages, writes contact briefs and summarizes what you missed, with every output labelled a draft and citing its sources. You connect your own model: each workspace pastes its OpenAI API key in Settings (stored encrypted), or the server uses one OpenAI-compatible key for everyone. "Sign in with ChatGPT" is built behind a flag, for when OpenAI admits the app to its partner program. The recommendation and personalization layer is the same in every edition.
- **AI agents:** a built-in MCP server lets an AI agent import contacts, add notes and tasks and prepare call lists. It can't place a call or send a message ([Connect an AI agent](docs/connect-ai-agents.md)).
- **Connectors:** Telnyx (calls, SMS and WhatsApp) or Plivo (calls and numbers only, not yet tested on a live account).
- **Self-host tooling:** `pnpm knoqra setup` and `pnpm knoqra deploy`, and the self-host license key check.

Automated tests use a fake provider. A self-hosted install hasn't been tested from start to finish against a live Telnyx or Plivo account. The [README](README.md#not-proven-or-not-built-yet) lists what is unproven or missing.

## What KNOQRA Cloud adds

These are not part of this repository:

- payments, top-ups and subscription plans;
- per-destination call prices and a per-minute platform fee;
- numbers bought on KNOQRA's own telephony account, identity verification and the purchase gate;
- call recording and live call transcription;
- the service that issues self-host license keys, which is switched off today;
- the iPhone and Android apps and their push notifications;
- team features from Phase 2 (seats, a shared inbox and a CRM), which are not on sale yet.

The AI go-to-market toolkit (Phase 3) is planned, not built.

## How the editions fit together

The open-source core runs on its own. KNOQRA Cloud adds to it through fixed extension points, and core code never depends on what is added.

| Where | Extension point | What an extension can add |
| --- | --- | --- |
| API | `ApiExtension` in [`apps/api/src/extensions.ts`](apps/api/src/extensions.ts), passed to `createApp` and `createWorker` | Webhook routes, session-free pages, Better Auth plugins (added after the core's; one that creates a session keeps two-factor), session routes under `/api/v1/*`, the call pricing policy (`apps/api/src/lib/pricing.ts`), included usage drawn before the wallet (`apps/api/src/lib/included-usage.ts`), a check on every outbound call (`apps/api/src/lib/outbound-call-guard.ts`), the call legs an edition places to ring one workspace's login for an inbound call (`apps/api/src/lib/ring-leg.ts`), whether a workspace's connection is one the edition manages, whose key and balance are never shown to it (`apps/api/src/lib/credential-source.ts`), and the welcome email's plan line and getting-started steps (`apps/api/src/email/welcome.ts`) |
| Desk | `DeskExtension` in [`apps/web/src/extensions.ts`](apps/web/src/extensions.ts) | Pages under the signed-in shell, pages outside it beside the sign-in page, Settings sections, wallet funding buttons, a destination price line in the dialer, extra lines on the Usage page, a panel on the Numbers page with its loading outline, and a flag saying the edition provides numbers itself (the setup wizard's connect and number steps then hand over to that panel, and a workspace without a provider account of its own is pointed to getting a number instead of connecting one) |
| Database | A second migration sequence with its own tracking table ([`packages/db/src/migrate.ts`](packages/db/src/migrate.ts)) | Its own tables, never columns on core tables |
| API client | A second OpenAPI document beside `packages/api-client/openapi.json` | Typed access to the extension's routes |

In the private repository, extension code lives in folders named `pro/`. This repository is produced from the private one by an export that leaves out every `pro/` folder and other private files, then installs, lints, typechecks and tests the result on its own. `pnpm check:editions` fails if a core file imports anything from a `pro/` folder.

## Contributing

Contributions to this repository go into the core and ship in both editions. A change must work with no extensions installed: if a feature needs an extension point that does not exist yet, propose the extension point. See [CONTRIBUTING.md](CONTRIBUTING.md).

The KNOQRA name, logo and Otto are trademarks, in every edition ([TRADEMARKS.md](TRADEMARKS.md)).
