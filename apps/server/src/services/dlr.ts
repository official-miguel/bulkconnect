import type { Redis } from 'ioredis';
import { pool, withTx } from '../db.js';
import { config } from '../config.js';
import { redis, type DlrJob } from '../queues.js';
import { credit } from './wallet.js';
import { notifyStatus } from './notify.js';
export { parseDlrPayload } from './dlr-parse.js';

// Delivery reports arrive in floods (one per message). Instead of one queue job + one transaction each,
// the webhook pushes them onto a Redis list (1 round trip) and the worker processes up to 500 at a time
// with ONE database update. Tested: per-report jobs managed ~100/s; batching is limited by Postgres instead.

const INBOX = 'dlr:inbox';
const RETRY = 'dlr:retry'; // sorted set, score = when to try again
const BATCH = 500;
const MAX_ATTEMPTS = 6;

// SMPP-style delivery statuses -> our statuses. Intermediate ones (ACCEPTD, ENROUTE) keep the message 'submitted'.
const FINAL: Record<string, 'delivered' | 'undelivered' | 'rejected' | 'expired'> = {
  DELIVRD: 'delivered',
  DELIVERED: 'delivered',
  UNDELIV: 'undelivered',
  UNDELIVERED: 'undelivered',
  REJECTD: 'rejected',
  REJECTED: 'rejected',
  EXPIRED: 'expired',
  DELETED: 'undelivered',
  UNKNOWN: 'undelivered',
};

interface InboxItem extends DlrJob {
  attempt: number;
}

/** Called by the webhook route: one fast Redis write, then the provider gets its 200 OK. */
export async function enqueueDlr(job: DlrJob): Promise<void> {
  await redis.rpush(INBOX, JSON.stringify({ ...job, attempt: 0 } satisfies InboxItem));
}

/** Applies a batch of delivery reports. Returns reports that matched no message yet (to retry). */
export async function processDlrBatch(items: InboxItem[]): Promise<{ updated: number; unmatched: InboxItem[] }> {
  // keep only final statuses; last report wins for a given id
  const byId = new Map<string, InboxItem & { final: string; doneDate: Date }>();
  for (const it of items) {
    const final = FINAL[it.status];
    if (!final) continue;
    const doneAt = it.doneAt && !Number.isNaN(Date.parse(it.doneAt)) ? new Date(it.doneAt) : new Date();
    byId.set(it.providerMessageId, { ...it, final, doneDate: doneAt });
  }
  if (byId.size === 0) return { updated: 0, unmatched: [] };
  const list = [...byId.values()];
  const refundOn = config.REFUND_ON_DLR_FAILURE;

  const rows = await withTx(async (tx) => {
    const { rows } = await tx.query<{
      id: string; account_id: string; to_number: string; client_ref: string | null; cost_cents: number;
      provider_message_id: string; status: string; error_code: string | null;
    }>(
      `UPDATE messages m
          SET status = v.status, done_at = v.done_at, error_code = v.err,
              refunded = m.refunded OR ($5 AND v.status <> 'delivered')
         FROM unnest($1::text[], $2::text[], $3::timestamptz[], $4::text[]) AS v(pid, status, done_at, err)
        WHERE m.provider_message_id = v.pid AND m.status IN ('submitted', 'sending', 'queued')
        RETURNING m.id, m.account_id, m.to_number, m.client_ref, m.cost_cents, m.provider_message_id, m.status, m.error_code`,
      [list.map((l) => l.providerMessageId), list.map((l) => l.final), list.map((l) => l.doneDate), list.map((l) => l.errorCode ?? null), refundOn],
    );
    if (refundOn) {
      const perAccount = new Map<string, number>();
      for (const r of rows) if (r.status !== 'delivered') perAccount.set(r.account_id, (perAccount.get(r.account_id) ?? 0) + r.cost_cents);
      for (const [accountId, cents] of perAccount) {
        await credit(tx, accountId, cents, 'refund', { refType: 'dlr', refId: `${rows.length} reports`, note: 'Refund: not delivered' });
      }
    }
    return rows;
  });

  let unmatched: InboxItem[] = [];
  if (rows.length < list.length) {
    const matched = new Set(rows.map((r) => r.provider_message_id));
    const missing = list.filter((l) => !matched.has(l.providerMessageId));
    // Drop a report only if its message is ALREADY FINAL (a duplicate report). Anything else (id not saved
    // yet, or saved a split second after our UPDATE ran) is retried shortly. Found in load testing:
    // checking mere existence dropped reports that raced the provider-id save.
    const { rows: finalRows } = await pool.query<{ provider_message_id: string }>(
      `SELECT provider_message_id FROM messages
        WHERE provider_message_id = ANY($1::text[]) AND status NOT IN ('submitted', 'sending', 'queued')`,
      [missing.map((m) => m.providerMessageId)],
    );
    const alreadyFinal = new Set(finalRows.map((e) => e.provider_message_id));
    unmatched = missing.filter((m) => !alreadyFinal.has(m.providerMessageId));
  }

  await notifyStatus(
    rows.map((r) => ({ id: r.id, accountId: r.account_id, to: r.to_number, status: r.status, clientRef: r.client_ref, errorCode: r.error_code })),
  );
  return { updated: rows.length, unmatched };
}

/**
 * Worker loop: waits for reports, drains up to BATCH at a time, and re-queues unmatched ones with backoff.
 * `blocking` must be its own Redis connection (BLPOP blocks it).
 */
export function startDlrPump(blocking: Redis): { stop: () => Promise<void> } {
  let running = true;

  const moveDueRetries = setInterval(async () => {
    try {
      const due = await redis.zrangebyscore(RETRY, 0, Date.now(), 'LIMIT', 0, 1000);
      if (due.length) {
        await redis.multi().zrem(RETRY, ...due).rpush(INBOX, ...due).exec();
      }
    } catch (err) {
      console.error('dlr retry mover error', err);
    }
  }, 1000);

  const loop = (async () => {
    while (running) {
      let raw: string[] = [];
      try {
        const first = await blocking.blpop(INBOX, 1); // wakes instantly when a report arrives
        if (!first) continue;
        const rest = (await redis.lpop(INBOX, BATCH - 1)) ?? [];
        raw = [first[1], ...rest];
        const items = raw.map((r) => JSON.parse(r) as InboxItem);
        const { unmatched } = await processDlrBatch(items);
        if (unmatched.length) {
          const multi = redis.multi();
          for (const u of unmatched) {
            if (u.attempt + 1 >= MAX_ATTEMPTS) {
              console.error(`[dlr] gave up on report for unknown provider id ${u.providerMessageId}`);
              continue;
            }
            const next = { ...u, attempt: u.attempt + 1 };
            multi.zadd(RETRY, Date.now() + 1000 * 2 ** u.attempt, JSON.stringify(next));
          }
          await multi.exec();
        }
      } catch (err) {
        console.error('dlr batch failed; returning reports to the inbox', err);
        if (raw.length) await redis.lpush(INBOX, ...raw.reverse()).catch(() => {});
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
  })();

  return {
    stop: async () => {
      running = false;
      clearInterval(moveDueRetries);
      await loop;
    },
  };
}
