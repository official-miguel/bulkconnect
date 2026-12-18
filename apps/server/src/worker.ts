import { Worker, type Job } from 'bullmq';
import { config } from './config.js';
import { pool, relaxedPool } from './db.js';
import { createRedis, QUEUE, maintenanceQueue, retryQueue, bulkQueue, type SendJob, type WebhookJob } from './queues.js';
import { provider } from './providers/index.js';
import { dispatch, loadMessages } from './services/dispatch.js';
import { startDlrPump } from './services/dlr.js';
import { deliverWebhook } from './services/webhooks.js';
import { reconcile } from './services/reconcile.js';
import { listenForAccountChanges } from './services/accounts.js';

await provider.warmUp();

/** Shared by the retry and bulk lanes: send what's still pending, re-throw so BullMQ retries temporary failures. */
async function runSendJob(job: Job<SendJob>, lane: string) {
  const attempts = job.opts.attempts ?? 1;
  const finalAttempt = job.attemptsMade + 1 >= attempts;
  const rows = await loadMessages(job.data.messageIds, new Date(job.data.createdAt), ['queued', 'sending']);
  if (rows.length === 0) return { sent: 0 };

  if (lane === 'bulk') {
    await pool.query(
      `UPDATE messages SET status = 'sending' WHERE id = ANY($1::uuid[]) AND created_at BETWEEN $2 AND $3 AND status = 'queued'`,
      [rows.map((r) => r.id), new Date(rows[0]!.created_at.getTime() - 60_000), new Date(rows[0]!.created_at.getTime() + 60_000)],
    );
  }

  const outcome = await dispatch(rows, { finalAttempt });
  if (outcome.retry.length) {
    // keep only the ones still needing a retry, then let BullMQ back off and run this job again
    await job.updateData({ ...job.data, messageIds: outcome.retry });
    throw new Error(`${outcome.retry.length} message(s) hit a temporary provider error; retrying`);
  }
  return { sent: outcome.submitted.size, failed: outcome.failed.size };
}

const connection = createRedis();

const workers = [
  // Fast-lane retries: small and urgent (OTPs), high concurrency.
  new Worker<SendJob>(QUEUE.retry, (job) => runSendJob(job, 'retry'), { connection, concurrency: 20 }),

  // Bulk campaigns: rate-limited below the provider's max speed so OTPs always have room.
  new Worker<SendJob>(QUEUE.bulk, (job) => runSendJob(job, 'bulk'), {
    connection,
    concurrency: 10,
    limiter: { max: config.BULK_MAX_REQUESTS_PER_SEC, duration: 1000 },
  }),

  new Worker<WebhookJob>(QUEUE.webhooks, (job) => deliverWebhook(job.data), { connection, concurrency: 50 }),

  new Worker(
    QUEUE.maintenance,
    async (job) => {
      if (job.name === 'partitions') {
        await pool.query('SELECT ensure_message_partitions(current_date, 4)');
      } else if (job.name === 'provider-balance') {
        const units = await provider.getBalance();
        if (units < config.MOBIVAS_LOW_BALANCE_UNITS) {
          console.error(`[ALERT] SMSMobivas balance is low: ${units} units (threshold ${config.MOBIVAS_LOW_BALANCE_UNITS}). Buy more credit.`);
        }
        return { units };
      } else if (job.name === 'reconcile') {
        const r = await reconcile();
        if (r.stuckSendingRefunded || r.orphansRequeued || r.expiredNoReport) console.log('[reconcile]', JSON.stringify(r));
        return r;
      } else if (job.name === 'queue-depth') {
        const [retry, bulk] = await Promise.all([retryQueue.getWaitingCount(), bulkQueue.getWaitingCount()]);
        return { retry, bulk };
      }
    },
    { connection, concurrency: 1 },
  ),
];

for (const w of workers) {
  w.on('failed', (job, err) => {
    if (job && job.attemptsMade >= (job.opts.attempts ?? 1)) console.error(`[${w.name}] job ${job.id} gave up: ${err.message}`);
  });
  w.on('error', (err) => console.error(`[${w.name}] worker error`, err));
}

// Housekeeping schedules (idempotent: safe on every start)
await maintenanceQueue.upsertJobScheduler('partitions', { pattern: '0 3 * * *' }, { name: 'partitions' });
await maintenanceQueue.upsertJobScheduler('provider-balance', { every: 5 * 60_000 }, { name: 'provider-balance' });
await maintenanceQueue.upsertJobScheduler('reconcile', { every: 2 * 60_000 }, { name: 'reconcile' });
await maintenanceQueue.add('partitions', {}); // run once now

// Delivery reports: batched pump on its own blocking connection
const dlrPump = startDlrPump(createRedis());
// webhook URL/secret or status changes made in the API reach this process's account cache at once
const accountSub = await listenForAccountChanges();

console.log('worker started: retry, bulk, dlr (batched), webhooks, maintenance');

async function shutdown() {
  await dlrPump.stop();
  await Promise.all(workers.map((w) => w.close()));
  await provider.close();
  await Promise.all([pool.end(), relaxedPool.end()]);
  connection.disconnect();
  accountSub.disconnect();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
