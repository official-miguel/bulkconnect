import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { pool } from '../../db.js';
import { redis } from '../../queues.js';
import { requireApiKey } from '../auth.js';
import { sendSms, type SendItem } from '../../services/sms.js';
import { countSegments } from '../../lib/segments.js';

const sendBody = z.object({
  to: z.union([z.string().min(1), z.array(z.string().min(1)).min(1).max(100_000)]),
  message: z.string().min(1).max(1000),
  sender_id: z.string().min(1).max(11).optional(),
  client_ref: z.string().max(100).optional(),
  type: z.enum(['transactional', 'promotional']).default('transactional'),
  name: z.string().max(100).optional(),
});

const bulkBody = z.object({
  messages: z
    .array(z.object({ to: z.string().min(1), message: z.string().min(1).max(1000), client_ref: z.string().max(100).optional() }))
    .min(1)
    .max(100_000),
  sender_id: z.string().min(1).max(11).optional(),
  type: z.enum(['transactional', 'promotional']).default('promotional'),
  name: z.string().max(100).optional(),
});

/**
 * Idempotency-Key header: if a customer retries the same request (e.g. after a network drop),
 * they get the first response back instead of being charged twice.
 */
async function idempotent(
  req: FastifyRequest,
  reply: FastifyReply,
  run: () => Promise<{ status: number; body: unknown }>,
) {
  const key = req.headers['idempotency-key'];
  if (typeof key !== 'string' || key.length === 0) {
    const r = await run();
    return reply.code(r.status).send(r.body);
  }
  const redisKey = `idem:${req.account.id}:${key.slice(0, 200)}`;
  const claimed = await redis.set(redisKey, 'pending', 'EX', 86_400, 'NX');
  if (!claimed) {
    const existing = await redis.get(redisKey);
    if (!existing || existing === 'pending') {
      return reply.code(409).send({ error: { code: 'REQUEST_IN_PROGRESS', message: 'A request with this Idempotency-Key is still being processed' } });
    }
    const saved = JSON.parse(existing) as { status: number; body: unknown };
    return reply.code(saved.status).header('idempotent-replay', 'true').send(saved.body);
  }
  try {
    const r = await run();
    await redis.set(redisKey, JSON.stringify(r), 'EX', 86_400);
    return reply.code(r.status).send(r.body);
  } catch (err) {
    await redis.del(redisKey); // let them retry after an error
    throw err;
  }
}

export async function smsRoutes(app: FastifyInstance) {
  app.addHook('preHandler', requireApiKey);

  // Send one message to one or more numbers. Transactional sends of up to FAST_LANE_MAX_RECIPIENTS
  // numbers go out instantly (OTP fast lane); larger or promotional sends become a campaign.
  app.post('/v1/sms/send', async (req, reply) => {
    const body = sendBody.parse(req.body);
    const recipients = Array.isArray(body.to) ? body.to : body.to.split(',');
    const items: SendItem[] = recipients.map((to) => ({ to: to.trim(), message: body.message, clientRef: body.client_ref }));
    return idempotent(req, reply, async () => {
      const result = await sendSms(req.account, { items, senderId: body.sender_id, kind: body.type, campaignName: body.name });
      if (result.lane === 'fast') {
        const allFailed = result.messages.every((m) => m.status === 'failed');
        const anyQueued = result.messages.some((m) => m.status === 'queued');
        if (result.timing) {
          const t = result.timing;
          reply.header('server-timing', `pool;dur=${t.queueMs.toFixed(1)}, db;dur=${t.dbMs.toFixed(1)}, provider;dur=${t.providerMs.toFixed(1)}, save;dur=${t.saveMs.toFixed(1)}`);
        }
        return {
          status: allFailed ? 422 : anyQueued ? 202 : 201,
          body: {
            lane: 'fast',
            cost_cents: result.costCents,
            balance_cents: result.balanceCents,
            messages: result.messages,
            invalid_numbers: result.invalid,
          },
        };
      }
      return { status: 202, body: bulkResponse(result) };
    });
  });

  // Personalised campaign: a different text per number.
  app.post('/v1/sms/bulk', async (req, reply) => {
    const body = bulkBody.parse(req.body);
    const items: SendItem[] = body.messages.map((m) => ({ to: m.to, message: m.message, clientRef: m.client_ref }));
    return idempotent(req, reply, async () => {
      const result = await sendSms(req.account, { items, senderId: body.sender_id, kind: body.type, campaignName: body.name });
      if (result.lane === 'fast') return { status: 201, body: { lane: 'fast', cost_cents: result.costCents, balance_cents: result.balanceCents, messages: result.messages, invalid_numbers: result.invalid } };
      return { status: 202, body: bulkResponse(result) };
    });
  });

  app.get<{ Params: { id: string } }>('/v1/sms/:id', async (req, reply) => {
    if (!z.string().uuid().safeParse(req.params.id).success) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Message not found' } });
    const { rows } = await pool.query(
      `SELECT id, to_number AS to, sender_id, status, segments, cost_cents, client_ref, error_code, error_message,
              created_at, submitted_at, done_at
         FROM messages WHERE id = $1 AND account_id = $2`,
      [req.params.id, req.account.id],
    );
    if (!rows[0]) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Message not found' } });
    return rows[0];
  });

  app.get<{ Params: { id: string } }>('/v1/campaigns/:id', async (req, reply) => {
    if (!z.string().uuid().safeParse(req.params.id).success) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Campaign not found' } });
    const { rows } = await pool.query(
      `SELECT c.id, c.name, c.sender_id, c.kind, c.total, c.cost_cents, c.status, c.scheduled_for, c.created_at,
              (SELECT json_object_agg(status, n) FROM (SELECT status, count(*) n FROM messages WHERE campaign_id = c.id GROUP BY status) s) AS counts
         FROM campaigns c WHERE c.id = $1 AND c.account_id = $2`,
      [req.params.id, req.account.id],
    );
    if (!rows[0]) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Campaign not found' } });
    return rows[0];
  });

  app.get('/v1/balance', async (req) => {
    const { rows } = await pool.query<{ balance_cents: number }>('SELECT balance_cents FROM wallets WHERE account_id = $1', [req.account.id]);
    const balance = rows[0]?.balance_cents ?? 0;
    return {
      balance_cents: balance,
      price_per_sms_cents: req.account.pricePerSegmentCents,
      sms_available: Math.floor(balance / req.account.pricePerSegmentCents),
    };
  });

  // Lets apps show a live "1 SMS / 2 SMS" counter and price before sending.
  app.post('/v1/sms/estimate', async (req) => {
    const body = z.object({ message: z.string(), recipients: z.number().int().min(1).default(1) }).parse(req.body);
    const seg = countSegments(body.message);
    return {
      encoding: seg.encoding,
      characters: seg.length,
      segments: seg.segments,
      remaining_in_segment: seg.remainingInSegment,
      cost_cents: seg.segments * req.account.pricePerSegmentCents * body.recipients,
    };
  });
}

function bulkResponse(r: Extract<Awaited<ReturnType<typeof sendSms>>, { lane: 'bulk' }>) {
  return {
    lane: 'bulk',
    campaign_id: r.campaignId,
    accepted: r.accepted,
    skipped_opt_out: r.skippedOptOut,
    invalid_numbers: r.invalid,
    cost_cents: r.costCents,
    balance_cents: r.balanceCents,
    scheduled_for: r.scheduledFor,
  };
}
