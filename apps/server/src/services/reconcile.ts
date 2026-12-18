// Safety net: finds messages that got stuck (crash, restart, lost queue job, missing delivery report)
// and moves each one to a correct final state. Runs every few minutes from the worker.
import { pool, withTx } from '../db.js';
import { config } from '../config.js';
import { bulkQueue, retryQueue } from '../queues.js';
import { credit } from './wallet.js';
import { failAndRefund } from './dispatch.js';
import { notifyStatus } from './notify.js';

const STUCK_SENDING_MIN = 10; // longer than any send + BullMQ stalled-job recovery
const ORPHAN_QUEUED_MIN = 15;
const NO_REPORT_HOURS = 48; // networks give up on delivery well before this
const LOOKBACK_DAYS = 7; // keeps every query on the last couple of monthly partitions
const LIMIT = 5000; // per rule per run; the next run picks up the rest

export interface ReconcileResult {
  stuckSendingRefunded: number;
  orphansRequeued: number;
  expiredNoReport: number;
}

export async function reconcile(): Promise<ReconcileResult> {
  return {
    stuckSendingRefunded: await refundStuckSending(),
    orphansRequeued: await requeueOrphans(),
    expiredNoReport: await expireMissingReports(),
  };
}

/** 'sending' for too long: the send was interrupted before we learned the result. Fail + refund. */
async function refundStuckSending(): Promise<number> {
  const { rows } = await pool.query<{ id: string; created_at: Date }>(
    `SELECT id, created_at FROM messages
      WHERE status = 'sending'
        AND created_at > now() - make_interval(days => $1)
        AND created_at < now() - make_interval(mins => $2)
      LIMIT $3`,
    [LOOKBACK_DAYS, STUCK_SENDING_MIN, LIMIT],
  );
  // failAndRefund looks within ±60 s of one created_at (partition pruning), so group by minute
  for (const group of byMinute(rows)) {
    await failAndRefund(
      group.ids.map((id) => ({ id, code: 'INTERRUPTED', message: 'Sending was interrupted before reaching the network; you were refunded' })),
      group.center,
    );
  }
  return rows.length;
}

/**
 * 'queued' long after it should have gone, while no send jobs are waiting at all: its queue job was lost
 * (e.g. Redis was wiped). Put it back on the bulk queue. Scheduled campaigns are left alone.
 */
async function requeueOrphans(): Promise<number> {
  const [bulk, retry, soonestBulk, soonestRetry] = await Promise.all([
    bulkQueue.getJobCounts('waiting', 'active', 'prioritized', 'paused'),
    retryQueue.getJobCounts('waiting', 'active', 'prioritized', 'paused'),
    bulkQueue.getDelayed(0, 0),
    retryQueue.getDelayed(0, 0),
  ]);
  const pending = [...Object.values(bulk), ...Object.values(retry)].reduce((s, n) => s + n, 0);
  if (pending > 0) return 0; // jobs still in flight: anything queued may simply be waiting its turn
  // Delayed jobs due soon are retry back-offs whose messages look 'queued'; don't double-send them.
  // Delayed jobs due much later are scheduled campaigns, which the SQL below already skips.
  const soon = Date.now() + 30 * 60_000;
  if ([...soonestBulk, ...soonestRetry].some((j) => j.timestamp + (j.delay ?? 0) < soon)) return 0;

  const { rows } = await pool.query<{ id: string; created_at: Date }>(
    `SELECT m.id, m.created_at FROM messages m
       LEFT JOIN campaigns c ON c.id = m.campaign_id
      WHERE m.status = 'queued'
        AND m.created_at > now() - make_interval(days => $1)
        AND m.created_at < now() - make_interval(mins => $2)
        AND (c.scheduled_for IS NULL OR c.scheduled_for < now() - make_interval(mins => $2))
      ORDER BY m.created_at
      LIMIT $3`,
    [LOOKBACK_DAYS, ORPHAN_QUEUED_MIN, LIMIT],
  );
  const jobs = [];
  for (const group of byMinute(rows)) {
    for (let i = 0; i < group.ids.length; i += config.MOBIVAS_BULK_BATCH_SIZE) {
      jobs.push({
        name: 'batch',
        data: { messageIds: group.ids.slice(i, i + config.MOBIVAS_BULK_BATCH_SIZE), createdAt: group.center.toISOString() },
      });
    }
  }
  if (jobs.length) await bulkQueue.addBulk(jobs);
  return rows.length;
}

/** Accepted by SMSMobivas but no delivery report for 48 h: the network never confirmed it. Mark expired. */
async function expireMissingReports(): Promise<number> {
  const refundOn = config.REFUND_ON_DLR_FAILURE;
  const rows = await withTx(async (tx) => {
    const { rows } = await tx.query<{ id: string; account_id: string; to_number: string; client_ref: string | null; cost_cents: number }>(
      `UPDATE messages m
          SET status = 'expired', done_at = now(), error_code = 'NO_REPORT',
              error_message = 'No delivery report from the network', refunded = m.refunded OR $4
        WHERE m.id IN (
                SELECT id FROM messages
                 WHERE status = 'submitted'
                   AND created_at > now() - make_interval(days => $1)
                   AND created_at < now() - make_interval(hours => $2)
                 LIMIT $3)
          AND m.created_at > now() - make_interval(days => $1)
          AND m.status = 'submitted'
        RETURNING m.id, m.account_id, m.to_number, m.client_ref, m.cost_cents`,
      [LOOKBACK_DAYS + 3, NO_REPORT_HOURS, LIMIT, refundOn],
    );
    if (refundOn) {
      const perAccount = new Map<string, number>();
      for (const r of rows) perAccount.set(r.account_id, (perAccount.get(r.account_id) ?? 0) + r.cost_cents);
      for (const [accountId, cents] of perAccount) {
        await credit(tx, accountId, cents, 'refund', { refType: 'reconcile', refId: `${rows.length} messages`, note: 'Refund: no delivery report' });
      }
    }
    return rows;
  });
  await notifyStatus(
    rows.map((r) => ({
      id: r.id,
      accountId: r.account_id,
      to: r.to_number,
      status: 'expired',
      clientRef: r.client_ref,
      errorCode: 'NO_REPORT',
      errorMessage: 'No delivery report from the network',
    })),
  );
  return rows.length;
}

function byMinute(rows: { id: string; created_at: Date }[]): { ids: string[]; center: Date }[] {
  const groups = new Map<number, string[]>();
  for (const r of rows) {
    const minute = Math.floor(r.created_at.getTime() / 60_000);
    const g = groups.get(minute) ?? [];
    g.push(r.id);
    groups.set(minute, g);
  }
  return [...groups].map(([minute, ids]) => ({ ids, center: new Date(minute * 60_000 + 30_000) }));
}
