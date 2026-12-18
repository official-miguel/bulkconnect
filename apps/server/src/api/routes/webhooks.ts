import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { config } from '../../config.js';
import { parseDlrPayload } from '../../services/dlr-parse.js';
import { enqueueDlr } from '../../services/dlr.js';

function tokenOk(given: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(config.MOBIVAS_DLR_TOKEN);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function webhookRoutes(app: FastifyInstance) {
  // SMSMobivas delivery reports. Register this URL in SMSMobivas > WebHooks (handler: DLR):
  //   {PUBLIC_BASE_URL}/webhooks/mobivas/dlr/{MOBIVAS_DLR_TOKEN}
  // It answers immediately and drops the report in an inbox that the worker processes in batches.
  const handler = async (req: FastifyRequest<{ Params: { token: string } }>, reply: FastifyReply) => {
    if (!tokenOk(req.params.token)) return reply.code(404).send();
    const payload = {
      ...((req.query as Record<string, unknown>) ?? {}),
      ...(typeof req.body === 'object' && req.body ? (req.body as Record<string, unknown>) : {}),
    };
    const job = parseDlrPayload(payload);
    if (!job) {
      req.log.warn({ payload }, 'DLR webhook with unrecognised payload');
      return reply.code(200).send({ ok: false, reason: 'unrecognised payload' });
    }
    await enqueueDlr(job);
    return reply.code(200).send({ ok: true });
  };

  app.get('/webhooks/mobivas/dlr/:token', handler);
  app.post('/webhooks/mobivas/dlr/:token', handler);
}
