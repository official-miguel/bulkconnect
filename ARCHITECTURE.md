# BulkConnect: SMS Reseller SaaS: Research & Architecture (Draft v1)

Status: **v1, approved direction. Building Phase 1 (OTP fast lane first).** Decisions marked ❓ still need your input.

---

## 1. What we learned from SMSMobivas (your upstream)

I explored your dashboard (read-only) on 17-Dec-2026.

| Finding | What it means for us |
|---|---|
| Your account is a **Reseller** account (user management, rate templates, site branding, sub-users) | We could create sub-accounts on Mobivas, but there's no API for that. **We'll keep our own users and billing** and send everything through your one Mobivas account. That's simpler, and customers never see Mobivas. |
| **REST API v2**: `SendSMS` (one message to many numbers), `SendBulkSMS` (a different message per number), Balance, SenderId, Template, Group, MessageStatus, Campaign stats | Covers everything we need. We'll use `SendBulkSMS` (POST JSON) for campaigns and `SendSMS` for single/OTP messages. |
| API works over **HTTPS at `https://user.smsmobivas.co.ke/api/v2/...`** (the docs only show plain `http://94.72.97.10`) | We'll **always use HTTPS** so your API key is never sent in clear text. |
| Auth = `ApiKey` + `ClientId`; error `011 Unauthorized IP address` exists | Mobivas probably supports **IP whitelisting**. We'll send from fixed server IPs and ask them to lock the key to those IPs. |
| **Webhooks**: DLR (delivery reports) and MO (incoming SMS), GET/POST, JSON/form/XML, custom `##system variables##` | We receive delivery reports in real time and don't have to keep polling. MO lets us add 2-way SMS/keywords later. |
| Rate plan: **1 unit per SMS, any network** (Safaricom/Airtel/Telkom) | Pricing is easy to model. ❓ What is 1 unit in KES for you? That's our cost basis. |
| **No sender IDs registered yet** | ⚠️ **Blocker for going live**: we need at least one approved sender ID (your platform brand, e.g. `BULKCONNECT`) to use as the shared default for individuals. |
| "LOW UNITS" alert on your account | Fine for now. The platform will watch your Mobivas balance and alert you before it runs out. |
| Error codes we must handle: `042` max numbers per request, `1025` insufficient credits, `1044` spam detected, `015/1029` invalid sender ID, `033/034` queue issues | Handled in the worker with retries/backoff and clear error messages to customers. |
| Not documented: **throughput (messages/sec)**, max numbers per bulk call, DLR payload format | ❓ We need to ask Mobivas (questions in §9). |

## 2. Market research (Kenya)

- Typical retail price: **KES 0.25–1.00 per SMS**, with lower prices for higher volume. Margin = retail minus your Mobivas cost per unit.
- **Sender IDs**: registration goes through the provider, mostly needed for Safaricom. Quoted fees are about **KES 6,500–8,700 per network**, taking 2–5 days. Competitors charge customers for this, so we will too.
- **Compliance**: promotional SMS only between **7 AM and 7 PM**, opt-in required, STOP/opt-out must work. Transactional/OTP messages can go any time. The **Kenya Data Protection Act 2019** requires registering with the ODPC because we store people's phone numbers.
- What competitors offer (Celcom Africa, Mobile Sasa, Africa's Talking, Lineserve): M-Pesa top-up, Excel/CSV upload, personalised messages, scheduling, contact groups, delivery reports, REST API + webhooks, sender ID requests. That's the minimum we need to match. **How we stand out:** instant self-service signup (send within 2 minutes using the shared sender ID), clear pricing, fast OTP lane, a clean developer API.

## 3. Product: who uses it

1. **Individuals / small businesses (web app):** sign up with phone + email, top up with M-Pesa, send right away using the shared sender ID, upload contacts, send campaigns, see delivery reports. No integration or rebranding needed.
2. **Developers / businesses with systems (API):** create API keys and send from their website/app/ERP (OTPs, alerts, receipts). They receive delivery reports via webhook.
3. **You (super admin):** pricing tiers, customer management, sender ID approvals, top-up/ledger views, upstream balance, spam/fraud controls, revenue reports.
4. *(Later, optional)* **Mobile app** for (1), using the same API.

## 4. High-level architecture

```
                 ┌──────────────── Clients ────────────────┐
                 │ Website + Dashboard (Next.js)           │
                 │ Mobile app (later, React Native)        │
                 │ Customer systems via REST API           │
                 └──────────────┬──────────────────────────┘
                                │ HTTPS
                       ┌────────▼────────┐
                       │  API service     │  stateless, scale horizontally
                       │  (auth, validate,│  - JWT for dashboard users
                       │   price, debit,  │  - API keys for developers
                       │   enqueue)       │  - rate limiting per account
                       └───┬─────────┬───┘
                 writes    │         │ enqueue jobs
             ┌─────────────▼──┐   ┌──▼──────────────────────┐
             │ PostgreSQL     │   │ Redis (BullMQ queues)    │
             │ users, wallet  │   │  q:priority  (OTP/single)│
             │ ledger, msgs   │   │  q:bulk      (campaigns) │
             │ (partitioned)  │   │  q:dlr, q:webhooks       │
             └─────────────▲──┘   └──┬──────────────────────┘
                           │         │
                    ┌──────┴─────────▼──────┐
                    │   Workers (N copies)   │
                    │  send-worker ──────────┼──► SMSMobivas API (HTTPS)
                    │  dlr-worker            │◄── Mobivas DLR webhook
                    │  webhook-worker ───────┼──► Customer webhooks (signed)
                    │  scheduler / reconciler│
                    └────────────────────────┘
        Also: M-Pesa Daraja (STK push + C2B callbacks) → wallet top-up
```

### How a message goes out immediately
1. **Accept:** API checks the request, normalises numbers to `2547XXXXXXXX`, counts segments (GSM-7: 160/153 chars, Unicode: 70/67), works out the cost, and **charges the wallet in one database transaction**.
2. **OTP fast lane (single / small sends):** no queue. The API sends to Mobivas **in the same request** over a **kept-open HTTPS connection** (saves ~0.3–0.4 s per send; measured 17-Dec-2026: ~0.6 s with a new connection) and returns Mobivas's message ID. The queue is used only for retries if Mobivas has a temporary error.
3. **Bulk lane:** campaigns are split into batches on `q:bulk`, processed by separate workers with a rate limit set **below** Mobivas's max speed, so there's always spare capacity for OTPs.
4. **Fair sharing:** each batch's queue priority = its position in its campaign (batch 1, 2, 3…). Batch 1 of every campaign goes before batch 2 of any campaign, so one big customer can't block everyone else.
4. **Send:** workers call Mobivas while respecting a shared rate limit (a token bucket in Redis, set to Mobivas's allowed speed). Mobivas `MessageId`s are saved against our messages.
5. **Retry:** temporary errors (`006`, `033`, `034`, timeouts) are retried with backoff. Permanent errors (`013`, `015`, `1044`) fail the message and **refund** the customer's wallet.
6. **Delivery report:** Mobivas calls our secret DLR webhook URL. We update the message status (`delivered` / `failed` / `expired`) and forward it to the customer's webhook with an HMAC signature, retrying for up to 24 h.
7. **Reconcile:** a background job polls `MessageStatus` for messages with no delivery report after N minutes, and checks our Mobivas balance every few minutes.

### Built for many users
- API and workers are **stateless**, so we add copies to handle more load.
- `messages` table is **partitioned by month**. Bulk inserts use `COPY`/multi-row inserts, so a 100k campaign is saved in seconds.
- Wallet uses an **append-only ledger** plus a cached balance, with an atomic `UPDATE … WHERE balance >= cost`. No double-spending, even with heavy parallel API calls.
- **Idempotency keys** on the send API: a customer retrying a request never pays twice.
- **Provider adapter interface:** Mobivas is the first adapter. Later we can add a second provider (e.g. Africa's Talking) for **failover** or cheaper routes without changing the rest of the system.
- **Realistic ceiling:** our side can handle thousands of messages/sec. The real limit is **Mobivas's throughput (TPS)**, which we need to confirm with them.

## 5. Core data model (simplified)

- `accounts` (customer org/individual, tier, status, KYC) ↔ `users` (team members, roles)
- `api_keys` (hashed, prefix shown, scopes, IP allowlist)
- `wallets`, `ledger_entries` (topup / debit / refund / adjustment, with references)
- `payments` (M-Pesa STK/C2B, receipt numbers, status)
- `pricing_tiers` (price per segment by monthly volume or by package)
- `sender_ids` (name, account, status: pending → submitted → approved/rejected, docs)
- `contacts`, `groups`, `opt_outs`
- `campaigns` (message template, sender, schedule, type: promo/transactional, stats)
- `messages` (partitioned; to, segments, cost, status, provider_msg_id, timestamps)
- `webhook_endpoints`, `webhook_deliveries`
- `audit_logs`

## 6. Proposed tech stack (recommendation)

| Layer | Choice | Why |
|---|---|---|
| Language | **TypeScript** everywhere | One language for API, workers, web and the future mobile app |
| API | **Node.js + Fastify** | Very fast, good OpenAPI support for our developer docs |
| Queue | **Redis + BullMQ** | Proven job queue with priorities, retries, rate limiting and delayed (scheduled) jobs |
| DB | **PostgreSQL 16** + Prisma/Drizzle | Reliable transactions for money, partitioning for message volume |
| Web | **Next.js** (marketing site + dashboard) | Good for SEO on the public site, fast dashboard |
| Mobile (later) | **React Native (Expo)** | Shares code and types with the web app |
| Payments | **M-Pesa Daraja** (STK Push + Paybill/Till C2B) | What Kenyan customers expect. Cards (Paystack) later |
| Infra (start) | **Always-on server, free:** build locally in Docker → Oracle Cloud Always-Free VM (region picked by lowest latency to Mobivas) + Cloudflare free (DNS/SSL). **Paid later:** ~$5–15/mo VPS, then 2 servers for redundancy | Kept-open connections and future SMPP need an always-running process (serverless can't do this). Starts at $0 |
| Monitoring | Sentry, Grafana/Prometheus, uptime alerts | Know about failures before customers do |



## 7. Security & compliance

- Mobivas credentials kept only on the server (encrypted env/secret store), HTTPS only, IP-whitelisted.
- Customer API keys are hashed; webhooks are HMAC-signed; per-account rate limits.
- 2FA for admin; audit log of all money and sender ID actions.
- Spam/fraud guardrails: new accounts get limits until verified, keyword filters, and blocking of mass sends of phishing-style links.
- Automatic STOP/opt-out list; promotional quiet hours enforced (queued until 7 AM).
- ODPC registration, privacy policy, terms of service, data retention policy.

## 8. Delivery plan (you'll review each phase)

**Phase 0: Foundations (you + me)**: answer the ❓ items, register shared sender ID, Daraja sandbox keys, pick name/domain.

**Phase 1: MVP (launchable)**
- Public website: landing, pricing, signup/login (phone OTP + email)
- Wallet + M-Pesa STK top-up, ledger, invoices/receipts
- Send SMS: quick send, paste numbers, CSV/Excel upload, live segment/cost counter
- Contacts & groups, opt-outs
- Delivery reports & message history, CSV export
- Developer: API keys, `POST /v1/sms/send`, DLR webhooks, docs page
- Admin: customers, pricing tiers, top-ups, upstream balance alert
- Queue + workers + Mobivas adapter with priority lanes

**Phase 2**: scheduling, personalised messages (`{name}` from Excel), saved templates, custom sender ID request flow, team members/roles, usage analytics, SDKs (PHP, JS, Python).

**Phase 3**: mobile app, 2-way SMS / keywords (MO), second provider for failover, optional reseller/white-label tier, WhatsApp/voice channels.

## 9. Questions to ask SMSMobivas (please ask your account manager)

1. What's our **max throughput (messages per second)**, and can it be raised? Is **SMPP** available?
2. **Max numbers per `SendBulkSMS` request** (error `042`)?
3. Can they **whitelist our server IPs** on the API key?
4. **DLR webhook payload**: which `##variables##` are available (message ID, status, error code, done date)?
5. Can **sender IDs registered under our account be used for our customers' brands**? What does each cost and how long does it take?
6. What is **1 unit in KES**, and what are the volume discounts?
7. Do they **refund rejected/undelivered** messages?
8. Is there a **sandbox/test mode**?

## 10. Decisions
✅ Tech stack: **TypeScript** (17-Dec-2026)
✅ Payments at launch: **M-Pesa only** (17-Dec-2026)
✅ Hosting: **always-on server on free tiers** (Oracle Always-Free + Cloudflare), move to paid once there are paying customers
✅ Theme: **A · Fresh Mint** (see §11)
✅ Build order: **OTP fast lane first**, then dashboard, M-Pesa, contacts, bulk campaigns

Still open ❓
1. Brand name + domain (working name "BulkConnect"?)
5. Reseller/white-label tier: never, or Phase 3?
6. Your Mobivas cost per unit and target retail prices (we'll build tiered pricing)

## 11. Theme: A · Fresh Mint

| Token | Value | Use |
|---|---|---|
| green-700 (primary) | #0B7350 | buttons, links, logo "Connect" |
| green-800 | #085A3F | hover, text on mint |
| mint-50 (page bg) | #F5FAF7 | page background |
| mint-100 | #E3F3EC | badges, soft fills, success pills |
| border | #DCEBE3 / #CFE3D9 | card borders / inputs |
| ink | #10221A | main text |
| muted | #4F6359 | secondary text |
| yellow (bead) | #F2B705 | M-Pesa / top-up actions (dark text on it) |
| red (bead) | #D21034 | errors, failed status (use sparingly) |
| Fonts | Space Grotesk 500/700 (headings, numbers), Inter 400/500/600 (body) | |
| Radius | 12–14 px buttons/inputs, 18–24 px cards | |
