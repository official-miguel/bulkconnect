import type { FastifyReply, FastifyRequest } from 'fastify';
import { redis } from '../queues.js';
import { getAccount, resolveApiKey, type Account } from '../services/accounts.js';

declare module 'fastify' {
  interface FastifyRequest {
    account: Account;
  }
}

const REQUESTS_PER_SECOND = 50;

/** API key auth: `Authorization: Bearer bc_live_...` or `X-API-Key: bc_live_...` */
export async function requireApiKey(req: FastifyRequest, reply: FastifyReply) {
  const header = req.headers.authorization;
  const key = header?.startsWith('Bearer ') ? header.slice(7).trim() : (req.headers['x-api-key'] as string | undefined);
  if (!key) return reply.code(401).send({ error: { code: 'MISSING_API_KEY', message: 'Send your API key as: Authorization: Bearer <key>' } });

  const resolved = await resolveApiKey(key);
  if (!resolved) return reply.code(401).send({ error: { code: 'INVALID_API_KEY', message: 'API key is invalid or revoked' } });

  const account = await getAccount(resolved.accountId);
  if (!account) return reply.code(401).send({ error: { code: 'INVALID_API_KEY', message: 'API key is invalid or revoked' } });

  // Per-account rate limit (fixed 1-second window in Redis)
  const bucket = `rl:${account.id}:${Math.floor(Date.now() / 1000)}`;
  const count = await redis.incr(bucket);
  if (count === 1) await redis.expire(bucket, 2);
  if (count > REQUESTS_PER_SECOND) {
    return reply.code(429).header('retry-after', '1').send({ error: { code: 'RATE_LIMITED', message: `Max ${REQUESTS_PER_SECOND} requests per second` } });
  }

  req.account = account;
}
