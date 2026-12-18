import { pool, relaxedPool, withTx } from '../db.js';
import { config } from '../config.js';
import { provider } from '../providers/index.js';
import type { OutboundSms, SendResult } from '../providers/types.js';
import { credit } from './wallet.js';
import { notifyStatus, type StatusEvent } from './notify.js';

export interface MessageRow {
  id: string;
  account_id: string;
  to_number: string;
  sender_id: string;
  body: string;
  encoding: 'GSM7' | 'UCS2';
  client_ref: string | null;
  created_at: Date;
}

export interface DispatchOutcome {
  submitted: Map<string, string>; // our id -> provider message id
  failed: Map<string, { code: string; message: string }>;
  retry: string[];
  /** ms spent waiting for the provider (for Server-Timing) */
  providerMs: number;
}

/** SQL window around a created_at so Postgres only touches the right monthly partition. */
function partitionWindow(createdAt: Date): [Date, Date] {
  return [new Date(createdAt.getTime() - 60_000), new Date(createdAt.getTime() + 60_000)];
}

export async function loadMessages(ids: string[], createdAt: Date, statuses: string[]): Promise<MessageRow[]> {
  const [from, to] = partitionWindow(createdAt);
  const { rows } = await pool.query<MessageRow>(
    `SELECT id, account_id, to_number, sender_id, body, encoding, client_ref, created_at
       FROM messages
      WHERE id = ANY($1::uuid[]) AND created_at BETWEEN $2 AND $3 AND status = ANY($4::text[])`,
    [ids, from, to, statuses],
  );
  return rows;
}

/**
 * Sends messages to the provider and records the outcome.
 * - accepted  -> status 'submitted' with the provider's message id
 * - permanent -> status 'failed' and the customer is refunded
 * - temporary -> status 'queued' and returned in `retry` (or failed + refunded if `finalAttempt`)
 */
export async function dispatch(rows: MessageRow[], opts: { finalAttempt: boolean }): Promise<DispatchOutcome> {
  const outcome: DispatchOutcome = { submitted: new Map(), failed: new Map(), retry: [], providerMs: 0 };
  if (rows.length === 0) return outcome;

  // Group by sender (one provider call per sender) and cap batch size.
  const groups = new Map<string, MessageRow[]>();
  for (const r of rows) {
    const g = groups.get(r.sender_id) ?? [];
    g.push(r);
    groups.set(r.sender_id, g);
  }
  const calls: Promise<SendResult[]>[] = [];
  for (const group of groups.values()) {
    for (let i = 0; i < group.length; i += config.MOBIVAS_BULK_BATCH_SIZE) {
      const batch = group.slice(i, i + config.MOBIVAS_BULK_BATCH_SIZE);
      const sms: OutboundSms[] = batch.map((r) => ({
        id: r.id,
        to: r.to_number,
        body: r.body,
        senderId: r.sender_id,
        encoding: r.encoding,
      }));
      calls.push(provider.send(sms));
    }
  }
  const tProvider = performance.now();
  const results = (await Promise.all(calls)).flat();
  outcome.providerMs = performance.now() - tProvider;

  const ok: { id: string; pid: string }[] = [];
  const toFail: { id: string; code: string; message: string }[] = [];
  const toRetry: { id: string; code: string; message: string }[] = [];

  for (const r of results) {
    if (r.ok) ok.push({ id: r.id, pid: r.providerMessageId });
    else if (r.kind === 'permanent' || opts.finalAttempt) toFail.push({ id: r.id, code: r.code, message: r.message });
    else {
      toRetry.push({ id: r.id, code: r.code, message: r.message });
      if (r.kind === 'upstream') console.error(`[ALERT] provider account problem ${r.code}: ${r.message}`);
    }
  }

  const createdAt = rows[0]!.created_at;
  const [from, to] = partitionWindow(createdAt);

  if (ok.length) {
    await relaxedPool.query(
      `UPDATE messages m SET status = 'submitted', provider_message_id = v.pid, submitted_at = now(),
              attempts = m.attempts + 1, error_code = NULL, error_message = NULL
         FROM unnest($1::uuid[], $2::text[]) AS v(id, pid)
        WHERE m.id = v.id AND m.created_at BETWEEN $3 AND $4`,
      [ok.map((o) => o.id), ok.map((o) => o.pid), from, to],
    );
    for (const o of ok) outcome.submitted.set(o.id, o.pid);
  }

  if (toRetry.length) {
    await pool.query(
      `UPDATE messages m SET status = 'queued', attempts = m.attempts + 1, error_code = v.code, error_message = v.msg
         FROM unnest($1::uuid[], $2::text[], $3::text[]) AS v(id, code, msg)
        WHERE m.id = v.id AND m.created_at BETWEEN $4 AND $5`,
      [toRetry.map((o) => o.id), toRetry.map((o) => o.code), toRetry.map((o) => o.message), from, to],
    );
    outcome.retry = toRetry.map((o) => o.id);
  }

  if (toFail.length) {
    await failAndRefund(toFail, createdAt);
    for (const f of toFail) outcome.failed.set(f.id, { code: f.code, message: f.message });
  }

  return outcome;
}

/** Marks messages failed and refunds their cost (only once per message), then notifies customers. */
export async function failAndRefund(items: { id: string; code: string; message: string }[], createdAt: Date): Promise<void> {
  const [from, to] = partitionWindow(createdAt);
  const events = await withTx(async (tx) => {
    const { rows } = await tx.query<{
      id: string; account_id: string; to_number: string; client_ref: string | null; cost_cents: number; error_code: string; error_message: string;
    }>(
      `UPDATE messages m SET status = 'failed', refunded = true, done_at = now(),
              error_code = v.code, error_message = v.msg, attempts = m.attempts + 1
         FROM unnest($1::uuid[], $2::text[], $3::text[]) AS v(id, code, msg)
        WHERE m.id = v.id AND m.created_at BETWEEN $4 AND $5 AND m.refunded = false
          AND m.status IN ('queued', 'sending')
        RETURNING m.id, m.account_id, m.to_number, m.client_ref, m.cost_cents, m.error_code, m.error_message`,
      [items.map((i) => i.id), items.map((i) => i.code), items.map((i) => i.message), from, to],
    );

    const perAccount = new Map<string, number>();
    for (const r of rows) perAccount.set(r.account_id, (perAccount.get(r.account_id) ?? 0) + r.cost_cents);
    for (const [accountId, cents] of perAccount) {
      if (cents > 0) {
        await credit(tx, accountId, cents, 'refund', {
          refType: 'message',
          refId: rows.length === 1 ? rows[0]!.id : `${rows.length} messages`,
          note: 'Refund: message could not be sent',
        });
      }
    }
    return rows.map<StatusEvent>((r) => ({
      id: r.id,
      accountId: r.account_id,
      to: r.to_number,
      status: 'failed',
      clientRef: r.client_ref,
      errorCode: r.error_code,
      errorMessage: r.error_message,
    }));
  });
  await notifyStatus(events);
}
