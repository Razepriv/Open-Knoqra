# Running on a live Telnyx account

The fake provider covers development and tests. A self-hosted install hasn't been tested from start to finish against a live Telnyx account. This page lists what doesn't work yet, what only a real account can verify, and the steps before your first real call. Deploying is covered in the [self-host guide](self-host.md). A new self-hosted install also needs a [license key](licensing.md), and none are being issued yet.

## What doesn't work on a live line yet

- **Answering an incoming call.** Telnyx won't deliver a call made to your number to the kind of login the Desk uses (an on-demand credential). It works with the fake provider.
- **Voicemail, call recording and live transcription** on a real line aren't part of this edition.

KNOQRA also refuses emergency numbers. It cannot call 911 or other emergency services.

## What needs a live Telnyx account

These can't be verified with the fake provider. Check each one before you rely on it:

- **The mid-call spend cut-off:** it hasn't been checked on a live call.
- **Buying numbers:** in-app purchase is built but not verified against a live account. Check these API requests before using it with real money:
  - `GET /available_phone_numbers` with `filter[country_code]`, `filter[national_destination_code]`, `filter[locality]`, `filter[administrative_area]`, `filter[features][]` and `filter[limit]`, and the quote lookup with `filter[phone_number][contains]`.
  - `POST /number_orders` with `phone_numbers[].phone_number` and an optional `connection_id`, and the order status mapping.
  - The field mapping (`cost_information` upfront and monthly cost and currency, `region_information`, `features`) is hand-written from fixtures, not from live responses.
  - **Ambiguous answers stay pending:** a network error, timeout, 5xx or unreadable 2xx from `POST /number_orders` leaves the order `pending` (`failureCode` `unconfirmed`) with its hold open; only a 4xx or an explicit failed status releases it. When a later sync (after a purchase, on Sync numbers, or from the 30-minute balance-poll cron) lists the number active, the hold is captured once and the number assigned. An order Telnyx took and later reports as failed is closed and refunded. Confirm on a live account which Telnyx errors really mean the order was refused.
  - **Orders stuck as pending:** an unconfirmed order (or a Worker crash between the hold and the settle) whose number never shows up keeps its hold, and nothing releases it automatically. Match it by hand against Telnyx orders and the synced numbers. The purchase does not send a `customer_reference` yet, which would make that match easier.
- **REST field names:** the balance, `phone_numbers`, 10DLC phone-number campaigns and `detail_records` fixtures are hand-written from Telnyx's documentation (see `packages/providers/test/fixtures/telnyx/README.md`). Check each against a live account before relying on them.
- **10DLC registration:** KNOQRA registers the brand, campaign and number through your own Telnyx account, from the Inbox. Carriers decide the approval. This flow has not been run against a live account.
- **WhatsApp:** connect a WhatsApp Business number in the Telnyx portal. KNOQRA reads its status from Telnyx, and it needs Meta's approval before it can send.
- **Webhooks:** Telnyx deliveries are verified with your account's webhook public key. Without it they are refused. The Setup page reports it as missing.
- **Real usage for reconciliation:** the fake provider mirrors the ledger, so drift handling is only proven on fixtures. Run a reconciliation against real `detail_records` and compare costs before trusting auto-adjust.

## Before live Telnyx

Calling is built and tested against the fake provider. Before any real call goes through Telnyx:

- [ ] In the Telnyx portal, create a **credential connection** (WebRTC) and note its connection id.
- [ ] Confirm `CREDENTIALS_MASTER_KEY` is set for that environment and backed up.
- [ ] Make sure the API runs with `PROVIDER=connectors` (`pnpm knoqra deploy` sets it).
- [ ] Sign in as the workspace owner and save your **Telnyx API key**, connection id and caller id in **Settings › Connectors**. KNOQRA checks with Telnyx that the connection belongs to the key before it saves.
- [ ] Give KNOQRA your account's webhook **public key**: paste it into the same form, or set `TELNYX_PUBLIC_KEY` with `pnpm knoqra setup` and redeploy.
- [ ] Set the connection's **webhook URL** to the one the Desk shows under Settings › Connectors. It is on the API's address, not the web one: the web Worker does not forward `/webhooks/*`.
- [ ] **Number ownership.** Sync the numbers and assign the calls number on the Numbers page. A number is routed to your workspace only once a sync shows your Telnyx account owns it, because anyone could otherwise claim a number they don't own.
- [ ] Record the credit you hold with Telnyx under Wallet (`POST /api/v1/wallet/credits`), then place a test call to a number you control.
- [ ] Live SMS to US numbers needs 10DLC registration: press Enable next to SMS in the Inbox. Live WhatsApp needs a WhatsApp Business number connected in the Telnyx portal: press Enable next to WhatsApp, then Check again. Both switch on by themselves when approved.

Also good to know:

- **The WebRTC token lasts 24 hours.** The Desk gets a new one before the next dial when it is close to expiry, so a long session needs no reload.
- **A call that skips KNOQRA is hung up, not blocked in advance.** A call made with the Desk's login but without KNOQRA's approval is hung up when Telnyx reports it starting, so this depends on your webhooks arriving. Also limit the connection and the account balance on the Telnyx side.
