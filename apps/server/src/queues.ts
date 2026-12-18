import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { config } from './config.js';

// BullMQ needs maxRetriesPerRequest: null on its connections.
export function createRedis(): Redis {
  return new Redis(config.REDIS_URL, { maxRetriesPerRequest: null });
}

export const redis = createRedis();

export const QUEUE = {
  /** fast-lane messages that hit a temporary provider error and need a retry */
  retry: 'sms-retry',
  /** bulk campaign batches */
  bulk: 'sms-bulk',
  /** webhooks we send to customers */
  webhooks: 'customer-webhooks',
  /** periodic housekeeping (balance checks, partitions, missing DLRs) */
  maintenance: 'maintenance',
} as const;

export interface SendJob {
  messageIds: string[];
  /** message created_at day, lets us hit the right partition */
  createdAt: string;
}

export interface DlrJob {
  providerMessageId: string;
  status: string;
  errorCode?: string;
  doneAt?: string;
}

export interface WebhookJob {
  accountId: string;
  payload: Record<string, unknown>;
}

const defaults = { removeOnComplete: { age: 3600, count: 10_000 }, removeOnFail: { age: 7 * 24 * 3600 } };

export const retryQueue = new Queue<SendJob>(QUEUE.retry, {
  connection: redis,
  defaultJobOptions: { ...defaults, attempts: 6, backoff: { type: 'exponential', delay: 1000 } },
});

export const bulkQueue = new Queue<SendJob>(QUEUE.bulk, {
  connection: redis,
  defaultJobOptions: { ...defaults, attempts: 8, backoff: { type: 'exponential', delay: 2000 } },
});

export const webhookQueue = new Queue<WebhookJob>(QUEUE.webhooks, {
  connection: redis,
  defaultJobOptions: { ...defaults, attempts: 10, backoff: { type: 'exponential', delay: 5000 } },
});

export const maintenanceQueue = new Queue(QUEUE.maintenance, { connection: redis, defaultJobOptions: defaults });
