import { createHmac } from 'node:crypto';
import { request } from 'undici';
import { getAccount } from './accounts.js';
import type { WebhookJob } from '../queues.js';

/**
 * Signs and POSTs a webhook to a customer.
 * Header: X-BulkConnect-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>" with the webhook secret>
 */
export async function deliverWebhook(job: WebhookJob): Promise<void> {
  const account = await getAccount(job.accountId);
  if (!account?.webhookUrl) return; // webhook removed since the job was queued
  const body = JSON.stringify(job.payload);
  const t = Math.floor(Date.now() / 1000);
  const headers: Record<string, string> = { 'content-type': 'application/json', 'user-agent': 'BulkConnect-Webhooks/1.0' };
  if (account.webhookSecret) {
    const sig = createHmac('sha256', account.webhookSecret).update(`${t}.${body}`).digest('hex');
    headers['x-bulkconnect-signature'] = `t=${t},v1=${sig}`;
  }
  const res = await request(account.webhookUrl, { method: 'POST', headers, body, headersTimeout: 10_000, bodyTimeout: 10_000 });
  await res.body.dump();
  if (res.statusCode >= 300) throw new Error(`Customer webhook answered HTTP ${res.statusCode}`); // queue retries with backoff
}
