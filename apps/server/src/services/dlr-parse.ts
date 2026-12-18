import type { DlrJob } from '../queues.js';

/** Pulls the fields we need out of a provider webhook (field names vary, so we accept common spellings). */
export function parseDlrPayload(input: Record<string, unknown>): DlrJob | null {
  const lower = new Map(Object.entries(input).map(([k, v]) => [k.toLowerCase().replace(/[_-]/g, ''), v]));
  const pick = (...keys: string[]) => {
    for (const k of keys) {
      const v = lower.get(k);
      if (v !== undefined && v !== null && String(v).trim() !== '') return String(v).trim();
    }
    return undefined;
  };
  const providerMessageId = pick('messageid', 'msgid', 'id', 'smsid', 'transactionid');
  const status = pick('status', 'dlrstatus', 'deliverystatus', 'stat');
  if (!providerMessageId || !status) return null;
  return {
    providerMessageId,
    status: status.toUpperCase(),
    errorCode: pick('errorcode', 'err', 'error'),
    doneAt: pick('donedate', 'donetime', 'deliveredat', 'deliverydate'),
  };
}
