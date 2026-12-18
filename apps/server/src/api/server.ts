import Fastify from 'fastify';
import { config } from '../config.js';
import { ZodError } from 'zod';
import { pool } from '../db.js';
import { redis } from '../queues.js';
import { smsRoutes } from './routes/sms.js';
import { webhookRoutes } from './routes/webhooks.js';
import { authRoutes } from './routes/auth.js';
import { appRoutes } from './routes/app.js';
import { adminRoutes } from './routes/admin.js';
import { SendError } from '../services/sms.js';
import { InsufficientBalanceError } from '../services/wallet.js';

export function buildServer() {
  const app = Fastify({
    // 'warn' by default: logging every request costs real CPU at hundreds of requests/s.
    // Slow or failed requests are still logged (hook below). Set LOG_LEVEL=info to see every request.
    logger: { level: process.env.LOG_LEVEL ?? 'warn' },
    bodyLimit: 15 * 1024 * 1024, // room for 100k-number campaigns
    // Only trust X-Forwarded-For from our own proxy hops; otherwise clients could fake their IP
    // and dodge the login/signup attempt limits.
    trustProxy: config.TRUST_PROXY_HOPS > 0 ? (_addr: string, hop: number) => hop < config.TRUST_PROXY_HOPS : false,
  });

  app.addHook('onResponse', async (req, reply) => {
    const ms = reply.elapsedTime;
    if (reply.statusCode >= 500 || ms > 1000) {
      req.log.warn({ method: req.method, url: req.routeOptions.url, status: reply.statusCode, ms: Math.round(ms) }, 'slow or failed request');
    }
  });

  // SMSMobivas webhooks may post form-encoded bodies
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, body, done) => {
    done(null, Object.fromEntries(new URLSearchParams(body as string)));
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof ZodError) {
      return reply.code(400).send({
        error: { code: 'INVALID_REQUEST', message: 'Request body is invalid', details: err.issues.map((i) => ({ field: i.path.join('.'), message: i.message })) },
      });
    }
    if (err instanceof InsufficientBalanceError) {
      return reply.code(402).send({
        error: { code: 'INSUFFICIENT_BALANCE', message: 'Not enough credit. Top up your wallet.', required_cents: err.requiredCents, balance_cents: err.balanceCents },
      });
    }
    if (err instanceof SendError) {
      return reply.code(err.status).send({ error: { code: err.code, message: err.message, details: err.details } });
    }
    const status = (err as { statusCode?: number }).statusCode;
    const message = err instanceof Error ? err.message : 'Bad request';
    if (status && status < 500) return reply.code(status).send({ error: { code: 'BAD_REQUEST', message } });
    req.log.error(err);
    return reply.code(500).send({ error: { code: 'INTERNAL', message: 'Something went wrong on our side' } });
  });

  app.get('/health', async () => {
    await pool.query('SELECT 1');
    await redis.ping();
    return { ok: true };
  });

  app.register(smsRoutes);
  app.register(webhookRoutes);
  app.register(authRoutes);
  app.register(appRoutes);
  app.register(adminRoutes);
  return app;
}
