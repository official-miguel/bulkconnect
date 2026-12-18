import { randomUUID } from 'node:crypto';
import { pool, withTx, type Tx } from '../db.js';
import { config } from '../config.js';
import { normalizeKenyanMsisdn } from '../lib/phone.js';
import { countSegments, MAX_SEGMENTS, type Encoding } from '../lib/segments.js';
import { nextAllowedPromoTime } from '../lib/time.js';
import { bulkQueue, retryQueue } from '../queues.js';
import { resolveSenderId, type Account } from './accounts.js';
import { debit, InsufficientBalanceError } from './wallet.js';
import { dispatch, type MessageRow } from './dispatch.js';

export class SendError extends Error {
  constructor(public readonly code: string, message: string, public readonly status = 422, public readonly details?: unknown) {
    super(message);
  }
}

export interface SendItem {
  to: string;
  message: string;
  clientRef?: string;
}

export interface SendRequest {
  items: SendItem[];
  senderId?: string;
  /** promotional campaigns respect quiet hours and opt-outs; transactional (OTPs, receipts) go any time */
  kind: 'transactional' | 'promotional';
  campaignName?: string;
}

interface PreparedItem {
  to: string;
  body: string;
  encoding: Encoding;
  segments: number;
  costCents: number;
  clientRef: string | null;
}

export interface FastLaneResult {
  lane: 'fast';
  costCents: number;
  balanceCents: number;
  messages: { id: string; to: string; status: string; segments: number; cost_cents: number; client_ref: string | null; error?: { code: string; message: string } }[];
  invalid: string[];
  /** where the time went, in ms; sent back as a Server-Timing header, not in the body */
  timing?: { queueMs: number; dbMs: number; providerMs: number; saveMs: number };
}

export interface BulkLaneResult {
  lane: 'bulk';
  campaignId: string;
  costCents: number;
  balanceCents: number;
  accepted: number;
  skippedOptOut: number;
  invalid: string[];
  scheduledFor: string | null;
}

function prepare(account: Account, items: SendItem[]): { prepared: PreparedItem[]; invalid: string[] } {
  const prepared: PreparedItem[] = [];
  const invalid: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const to = normalizeKenyanMsisdn(item.to);
    if (!to) {
      invalid.push(item.to);
      continue;
    }
    const body = item.message.trim();
    const seg = countSegments(body);
    if (seg.segments === 0) throw new SendError('EMPTY_MESSAGE', 'Message cannot be empty');
    if (seg.segments > MAX_SEGMENTS) {
      throw new SendError('MESSAGE_TOO_LONG', `Message needs ${seg.segments} SMS parts; the maximum is ${MAX_SEGMENTS}`);
    }
    // same number + same text twice in one request is almost always a mistake: send once
    const dedupeKey = `${to}|${body}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    prepared.push({
      to,
      body,
      encoding: seg.encoding,
      segments: seg.segments,
      costCents: seg.segments * account.pricePerSegmentCents,
      clientRef: item.clientRef ?? null,
    });
  }
  return { prepared, invalid };
}

export async function sendSms(account: Account, req: SendRequest): Promise<FastLaneResult | BulkLaneResult> {
  if (account.status !== 'active') throw new SendError('ACCOUNT_SUSPENDED', 'This account is suspended', 403);
  const senderId = await resolveSenderId(account, req.senderId);
  if (!senderId) throw new SendError('SENDER_ID_NOT_ALLOWED', `Sender ID "${req.senderId}" is not approved for this account`);

  const { prepared, invalid } = prepare(account, req.items);
  if (prepared.length === 0) throw new SendError('NO_VALID_RECIPIENTS', 'No valid Kenyan mobile numbers', 422, { invalid });

  if (prepared.length <= config.FAST_LANE_MAX_RECIPIENTS && req.kind === 'transactional') {
    return fastLane(account, senderId, prepared, invalid);
  }
  return bulkLane(account, senderId, prepared, invalid, req);
}

// ---------------------------------------------------------------- fast lane

async function fastLane(account: Account, senderId: string, items: PreparedItem[], invalid: string[]): Promise<FastLaneResult> {
  const costCents = items.reduce((s, i) => s + i.costCents, 0);

  // 1. charge + save in ONE atomic statement (1 round trip, 1 commit). If the balance is too low
  //    the wallet UPDATE matches nothing, so no message or ledger row is written either.
  const t0 = performance.now();
  const tConnected = t0;
  const { rows, balanceCents } = await chargeAndInsertFast(account, senderId, items, costCents);

  // 2. send right now, in this request, over the kept-open provider connection
  const t1 = performance.now();
  const outcome = await dispatch(rows, { finalAttempt: false });
  const t2 = performance.now();

  // 3. temporary provider errors: hand to the retry queue (the customer still gets a message id now)
  if (outcome.retry.length) {
    await retryQueue.add('retry', { messageIds: outcome.retry, createdAt: rows[0]!.created_at.toISOString() });
  }

  let refunded = 0;
  for (const r of rows) if (outcome.failed.has(r.id)) refunded += items.find((i) => i.to === r.to_number && i.body === r.body)!.costCents;

  return {
    lane: 'fast',
    timing: { queueMs: tConnected - t0, dbMs: t1 - tConnected, providerMs: outcome.providerMs, saveMs: t2 - t1 - outcome.providerMs },
    costCents: costCents - refunded,
    balanceCents: balanceCents + refunded,
    invalid,
    messages: rows.map((r) => {
      const item = items.find((i) => i.to === r.to_number && i.body === r.body)!;
      const failed = outcome.failed.get(r.id);
      return {
        id: r.id,
        to: r.to_number,
        status: outcome.submitted.has(r.id) ? 'submitted' : failed ? 'failed' : 'queued',
        segments: item.segments,
        cost_cents: failed ? 0 : item.costCents,
        client_ref: r.client_ref,
        ...(failed ? { error: failed } : {}),
      };
    }),
  };
}

// ---------------------------------------------------------------- bulk lane

async function bulkLane(
  account: Account,
  senderId: string,
  items: PreparedItem[],
  invalid: string[],
  req: SendRequest,
): Promise<BulkLaneResult> {
  const scheduledFor = req.kind === 'promotional' ? nextAllowedPromoTime(new Date()) : null;

  const result = await withTx(async (tx) => {
    let list = items;
    let skippedOptOut = 0;
    if (req.kind === 'promotional') {
      const { rows } = await tx.query<{ phone: string }>(
        'SELECT phone FROM opt_outs WHERE account_id = $1 AND phone = ANY($2::text[])',
        [account.id, items.map((i) => i.to)],
      );
      if (rows.length) {
        const out = new Set(rows.map((r) => r.phone));
        list = items.filter((i) => !out.has(i.to));
        skippedOptOut = items.length - list.length;
      }
    }
    if (list.length === 0) throw new SendError('ALL_OPTED_OUT', 'Every recipient has opted out of promotional messages');

    const costCents = list.reduce((s, i) => s + i.costCents, 0);
    const { rows: c } = await tx.query<{ id: string }>(
      `INSERT INTO campaigns (account_id, name, sender_id, kind, total, cost_cents, status, scheduled_for)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [account.id, req.campaignName ?? null, senderId, req.kind, list.length, costCents, scheduledFor ? 'scheduled' : 'queued', scheduledFor],
    );
    const campaignId = c[0]!.id;
    const balanceCents = await debit(tx, account.id, costCents, { refType: 'campaign', refId: campaignId, note: `${list.length} SMS campaign` });
    const rows = await insertMessages(tx, account.id, campaignId, senderId, list, 'bulk', 'queued');
    return { campaignId, costCents, balanceCents, rows, skippedOptOut };
  });

  // Fairness: batch N of every campaign gets priority N, so batch 1 of a new small campaign
  // goes before batch 50 of someone's huge campaign.
  const createdAt = result.rows[0]!.created_at.toISOString();
  const delay = scheduledFor ? Math.max(0, scheduledFor.getTime() - Date.now()) : 0;
  const size = config.MOBIVAS_BULK_BATCH_SIZE;
  const jobs = [];
  for (let i = 0, n = 1; i < result.rows.length; i += size, n++) {
    jobs.push({
      name: 'batch',
      data: { messageIds: result.rows.slice(i, i + size).map((r) => r.id), createdAt },
      opts: { priority: Math.min(n, 2_000_000), delay },
    });
  }
  for (let i = 0; i < jobs.length; i += 1000) await bulkQueue.addBulk(jobs.slice(i, i + 1000));

  return {
    lane: 'bulk',
    campaignId: result.campaignId,
    costCents: result.costCents,
    balanceCents: result.balanceCents,
    accepted: result.rows.length,
    skippedOptOut: result.skippedOptOut,
    invalid,
    scheduledFor: scheduledFor?.toISOString() ?? null,
  };
}

// ---------------------------------------------------------------- storage

async function insertMessages(
  tx: Tx,
  accountId: string,
  campaignId: string | null,
  senderId: string,
  items: PreparedItem[],
  lane: 'fast' | 'bulk',
  status: 'sending' | 'queued',
): Promise<MessageRow[]> {
  const out: MessageRow[] = [];
  // unnest() inserts thousands of rows per statement; chunks keep each statement a sane size
  for (let i = 0; i < items.length; i += 5000) {
    const chunk = items.slice(i, i + 5000);
    const { rows } = await tx.query<MessageRow>(
      `INSERT INTO messages (account_id, campaign_id, to_number, sender_id, body, encoding, segments, cost_cents, lane, status, client_ref)
       SELECT $1, $2, t.to_number, $3, t.body, t.encoding, t.segments, t.cost, $4, $5, t.client_ref
         FROM unnest($6::text[], $7::text[], $8::text[], $9::smallint[], $10::int[], $11::text[])
              AS t(to_number, body, encoding, segments, cost, client_ref)
       RETURNING id, account_id, to_number, sender_id, body, encoding, client_ref, created_at`,
      [
        accountId, campaignId, senderId, lane, status,
        chunk.map((c) => c.to), chunk.map((c) => c.body), chunk.map((c) => c.encoding),
        chunk.map((c) => c.segments), chunk.map((c) => c.costCents), chunk.map((c) => c.clientRef),
      ],
    );
    out.push(...rows);
  }
  return out;
}

/** Fast lane: wallet debit + ledger entry + message rows in a single statement. */
async function chargeAndInsertFast(
  account: Account,
  senderId: string,
  items: PreparedItem[],
  costCents: number,
): Promise<{ rows: MessageRow[]; balanceCents: number }> {
  const ids = items.map(() => randomUUID());
  const { rows } = await pool.query<MessageRow & { balance_cents: number }>(
    `WITH w AS (
       UPDATE wallets SET balance_cents = balance_cents - $2, updated_at = now()
        WHERE account_id = $1 AND balance_cents >= $2
        RETURNING balance_cents
     ), l AS (
       INSERT INTO ledger_entries (account_id, amount_cents, balance_after_cents, kind, ref_type, ref_id, note)
       SELECT $1, -$2::bigint, w.balance_cents, 'debit', 'message', $3, $4 FROM w
     ), m AS (
       INSERT INTO messages (id, account_id, to_number, sender_id, body, encoding, segments, cost_cents, lane, status, client_ref)
       SELECT t.id, $1, t.to_number, $5, t.body, t.encoding, t.segments, t.cost, 'fast', 'sending', t.client_ref
         FROM unnest($6::uuid[], $7::text[], $8::text[], $9::text[], $10::smallint[], $11::int[], $12::text[])
              AS t(id, to_number, body, encoding, segments, cost, client_ref)
        CROSS JOIN w
       RETURNING id, account_id, to_number, sender_id, body, encoding, client_ref, created_at
     )
     SELECT m.*, w.balance_cents FROM m CROSS JOIN w`,
    [
      account.id, costCents,
      ids.length === 1 ? ids[0] : `${ids[0]} +${ids.length - 1}`, `${items.length} SMS`,
      senderId,
      ids, items.map((c) => c.to), items.map((c) => c.body), items.map((c) => c.encoding),
      items.map((c) => c.segments), items.map((c) => c.costCents), items.map((c) => c.clientRef),
    ],
  );
  if (rows.length === 0) {
    const { rows: b } = await pool.query<{ balance_cents: number }>('SELECT balance_cents FROM wallets WHERE account_id = $1', [account.id]);
    throw new InsufficientBalanceError(costCents, b[0]?.balance_cents ?? 0);
  }
  return { rows: rows.map(({ balance_cents: _b, ...r }) => r), balanceCents: rows[0]!.balance_cents };
}
