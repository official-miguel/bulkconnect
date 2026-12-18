# BulkConnect

SMS reseller platform for Kenya: web app + developer API, sending through SMSMobivas.
Design and decisions: [ARCHITECTURE.md](ARCHITECTURE.md). Theme: Fresh Mint (see §11 there).

## What's built so far (Phase 1, step 1: OTP fast lane)

- `POST /v1/sms/send`: send one text to one or more numbers. Transactional sends with up to 20 numbers go out **instantly in the same request** (OTP fast lane); bigger or promotional sends become a campaign.
- `POST /v1/sms/bulk`: personalised campaign (a different text per number), fair-queued and rate-limited.
- `GET /v1/sms/:id`, `GET /v1/campaigns/:id`, `GET /v1/balance`, `POST /v1/sms/estimate`
- Prepaid wallet with an append-only ledger; automatic refunds when a message can't be sent.
- SMSMobivas delivery-report webhook → message status → signed webhook to the customer.
- Promotional quiet hours (07:00–19:00 EAT) and opt-out filtering.
- Mock SMSMobivas server for testing without spending credit.
- **Customer dashboard** (`apps/web`, Next.js, Fresh Mint theme): sign up / log in, overview, send SMS (paste numbers or upload CSV, live part + cost counter), message history, campaigns with live progress, wallet and history, API keys, webhook settings. Works on phones.

## Test results (local, mock SMSMobivas with 150 ms simulated latency, 18-Dec-2026)

| Check | Result |
|---|---|
| OTP API response (charge + send + reply) | median **183 ms**, of which 150 ms is simulated SMSMobivas time |
| 1,000-message campaign | accepted in ~120 ms; all sent and all delivery reports processed in **3.5 s** |
| 5,000-message campaign | all sent in 14.2 s (bulk speed limit 5 requests/s × 100 numbers); reports processed in real time |
| Invalid number → failed + refund, temporary error → retry → delivered, duplicate request → charged once, night promo → held to 07:00 | all pass |
| Wallet balance = sum of ledger entries | matches to the cent (23 accounts, ~63,000 messages) |

### Load test (18-Dec-2026, everything on one Windows laptop)

20 customer accounts sending OTPs at the same time (`src/scripts/loadtest-setup.ts` + a load script):

| OTPs per second | Median reply | Notes |
|---|---|---|
| 100 (≈ 8.6 million a day) | **~0.2 s** (0.15 s of it is SMSMobivas) | no errors |
| 200+ | slows down | limited by this laptop, not the code: Docker Desktop's disk manages only ~46 crash-safe saves/s and its network bridge adds delay |

The real ceiling must be measured on the Linux server. What was changed to get here:
charge + save is now **one database statement** (was ~5 round trips), "accepted by SMSMobivas" updates skip the slow disk flush,
per-request logging is off by default (`LOG_LEVEL=info` to turn it on), and the API can use several CPU cores (`API_WORKERS=4`).
Each reply carries a `Server-Timing` header showing where its time went (database, SMSMobivas, saving).

### Safety net (runs every 2 minutes)

- Stuck in "sending" 10+ min (crash/restart mid-send) → failed and refunded automatically
- Stuck in "queued" with no queue job (e.g. Redis wiped) → put back in the queue and sent
- Sent but no delivery report after 48 h → marked expired ("No delivery report from the network")

## Run it locally

Needs Node 22+ and Docker Desktop.

```powershell
copy .env.example .env      # then edit .env
npm install
npm run db:up               # Postgres + Redis in Docker
npm run migrate
npm run seed                # test account with KES 1,000 + prints a test API key
```

Then, in four terminals:

```powershell
npm run dev:mock            # fake SMSMobivas on :4100
npm run dev:worker
npm run dev:api             # API on :4000
npm run dev:web             # dashboard on http://localhost:3000
```

Open http://localhost:3000, create an account, then use **Wallet › Add test credit** (only shown in development) to try sending.

Send a test OTP:

```powershell
curl.exe -X POST http://localhost:4000/v1/sms/send -H "Authorization: Bearer <test key>" -H "Content-Type: application/json" -d '{\"to\":\"0712345678\",\"message\":\"Your code is 482913\"}'
```

Tests: `npm test` · Typecheck: `npm run typecheck`

## Admin panel (for the BulkConnect owner)

Until M-Pesa top-ups are built, customers pay you on M-Pesa and you add their credit by hand here.

**Become admin** (there is no way to do this from the website):

1. Sign up in the dashboard like a normal customer.
2. Run `npm run make-admin -- you@example.com` (unknown emails are refused).
   To take it away again: `npm run make-admin -- you@example.com --remove`.
   On the live server: `docker compose -f docker-compose.prod.yml --env-file .env.production exec api node dist/scripts/make-admin.js you@example.com`.
3. Log in again: an **Admin** link appears in the sidebar. Everyone else gets "Page not found" at `/admin`.

**What it does** (`/admin`):

- **Overview**: number of customers, messages today and in the last 7 days by status, today's revenue
  (SMS charges minus refunds), your SMSMobivas balance, queue backlog, and stuck messages.
- **Customers**: search by name, email or phone; see balance, price per SMS, messages sent today / 30 days, status, signup date.
- **Customer page**: people on the account, wallet and history (with a check that the balance matches the history),
  recent messages and campaigns, number of active API keys.
- **Actions** (each needs a reason, and shows a confirm box first):
  - *Add credit*: an M-Pesa payment (amount + M-Pesa code) or free credit. A double click, or pressing Confirm again
    after a network error, adds it only once. An M-Pesa code can be credited only once on the whole platform
    (not to two customers), and the error says which customer already has it.
  - *Remove credit*: for corrections; can never take the balance below zero. If an M-Pesa payment went to the wrong
    customer, remove the full amount there **with its M-Pesa code**; that frees the code so you can credit the right customer.
  - *Change price per SMS*: applies to messages sent from then on.
  - *Suspend / reactivate*: a suspended customer can't send from the dashboard or the API. Their balance is kept.
- **Audit log**: every admin change with who, when, which customer, and the value before and after. Entries can't be edited.

Price and suspension changes take effect immediately in every API process (they are announced over Redis).

## Switching to real SMSMobivas

In `.env`: set `MOBIVAS_BASE_URL=https://user.smsmobivas.co.ke/api/v2` and your own `MOBIVAS_API_KEY` / `MOBIVAS_CLIENT_ID`
(SMSMobivas > Developer API). Type them in yourself; never share them in chat or commit `.env`.
Register the delivery-report webhook in SMSMobivas > WebHooks (handler **DLR**):
`{PUBLIC_BASE_URL}/webhooks/mobivas/dlr/{MOBIVAS_DLR_TOKEN}`.
