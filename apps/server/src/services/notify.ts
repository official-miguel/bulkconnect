import { webhookQueue } from '../queues.js';
import { getAccount } from './accounts.js';

export interface StatusEvent {
  id: string;
  accountId: string;
  to: string;
  status: string;
  clientRef: string | null;
  errorCode: string | null;
  errorMessage?: string | null;
}

/** Queues a delivery-status webhook to every affected customer that has a webhook URL. */
export async function notifyStatus(events: StatusEvent[]): Promise<void> {
  const jobs = [];
  for (const e of events) {
    const account = await getAccount(e.accountId);
    if (!account?.webhookUrl) continue;
    jobs.push({
      name: 'message.status',
      data: {
        accountId: e.accountId,
        payload: {
          event: 'message.status',
          data: {
            id: e.id,
            to: e.to,
            status: e.status,
            client_ref: e.clientRef,
            error_code: e.errorCode,
            error_message: e.errorMessage ?? null,
            at: new Date().toISOString(),
          },
        },
      },
    });
  }
  if (jobs.length) await webhookQueue.addBulk(jobs);
}
