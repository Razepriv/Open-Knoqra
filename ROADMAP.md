# Roadmap

KNOQRA is built in phases. Each phase reuses one core: numbers, contacts, a timeline of events, consent checks and an immutable ledger. The work is written up in [docs/roadmap/issues.yml](docs/roadmap/issues.yml). It has not been turned into GitHub issues.

This roadmap lists scope, not dates.

## Product principles

- **Consent and eligibility are enforced on the server.** The client never decides whether a call or message is allowed. Do-not-call, per-channel consent, WhatsApp windows and registration gates are checked before anything leaves the system.
- **No auto-calling unverified prospects.** Outbound automation only reaches contacts whose eligibility has been verified.
- **Costs are transparent.** Spend is shown before and after it happens, recorded in an immutable ledger, and capped by warning and stop limits.
- **Tenant isolation is not optional.** Every tenant table is protected by row-level security, tested against a real database.

## Phase 1: personal communications

One person, one US number: calls, SMS and WhatsApp, contacts with a full timeline, and spend control. Every table already carries `organization_id`, so the model is multi-tenant ready.

| Milestone | Scope | Status |
| --- | --- | --- |
| M0 Foundation | Monorepo and CI, design tokens and UI kit, schema with row-level security, auth and workspaces, Hono API, webhook ingest and queue, OpenAPI client, fake provider, deploy pipeline | Done |
| M1 Desk shell and contacts | App shell (rail, header, theme), Contacts list, Contact 360 with timeline, consent and provenance, duplicate merge, CSV import, settings and two-factor | Done |
| M2 Voice | Telnyx credentials and WebRTC token, dialer states, live call panel and dock, outcomes, voicemail, realtime fan-out, ledger reserve, capture and release, spend caps | Built and tested on the fake provider. Answering on a real Telnyx line doesn't work yet, and voicemail on a real line isn't in this edition |
| M3 Inbox (SMS and WhatsApp) | Threads, composer states, delivery status chain, internal notes. Live sending stays gated behind 10DLC registration and Meta approval | Done |
| M4 Numbers and usage | Setup checks and capability tiles, balance polling, Usage page and ledger with CSV export, daily reconciliation | Done |
| M5 Today and Otto | Week grid, streak, heatmap, goal ring, focus timer, customizable widgets, tasks, notifications, command palette, the Otto assistant on a mock AI provider | Done. Otto now also runs on your own model key |
| M6 Hardening | Full E2E matrix, accessibility pass, security review, a small live telephony test on owner-authorized numbers | Done (observability, rate limits, completeness, performance). Internal security reviews have been run since; no outside firm has audited the code. No live test of a self-hosted install yet |

Added since: a power dialer that shows one contact at a time, and a built-in MCP server for AI agents. What is still unproven or missing is listed in the [README](README.md#not-proven-or-not-built-yet).

## Phase 1.2: get paid and verified

KNOQRA's hosted service: customers pay by UPI or card, verify their identity, and get a US number that KNOQRA buys on its own account. This phase is part of the hosted edition, not of the open-source core ([EDITIONS.md](EDITIONS.md)).

| Milestone | Scope | Status |
| --- | --- | --- |
| M7 Billing and price book | Top-ups and monthly plans by UPI or card, bonus credit, number rent, invoices, refunds, auto top-up, pricing toggle | Live. GST details on invoices depend on the company's GST registration |
| M8 Managed Telnyx and call safety | KNOQRA's own Telnyx account, numbers bought for each workspace, per-workspace limits, emergency numbers blocked, emergency-call notice | Live |
| M9 Identity verification | Mobile one-time code, PAN or masked Aadhaar upload, face scan with liveness, a review queue where a person checks each case, status checks, approval notification | Live |
| M10 Purchase gate and launch | Number purchase only when paid and verified, legal pages | Live |

## Later phases

These are directions, not commitments. None of them is available in this edition.

### Phase 2: teams and money

- Teams: invites, roles, seats and a workspace switcher
- Team calls that ring the person who last called, and a shared inbox with assignment
- Call recording, a call queue and an activity report per member
- A lightweight CRM: companies and deals
- Spend caps and approvals on the shared wallet
- HubSpot sync and webhooks
- Support tickets

### Phase 3: AI go-to-market

- Website intelligence
- Ideal customer profile (ICP) definition
- Prospect discovery
- Watches on accounts and signals, starting with hiring
- Call-first sequences: a call first, then email, then WhatsApp once the person agrees
- Email as a channel, sent from your own mailbox
- Permissioned AI voice, only where consent and eligibility checks allow it

### Phase 4: revenue operations

- Pipeline reporting built on recorded activity
- Attribution from first touch to closed work
- Operational controls for larger teams

### Later: Post

Physical letters that lead to a conversation, with a QR code and, once a print partner can supply it,
an NFC card. Being explored, not scheduled.

## How to take part

There are no open issues to pick from yet. Propose something with the feature request form. See [CONTRIBUTING.md](CONTRIBUTING.md).
