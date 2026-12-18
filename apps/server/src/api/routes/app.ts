// Routes used by the BulkConnect web dashboard (session-cookie auth).
import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { pool, withTx } from '../../db.js';
import { config, testFeatures } from '../../config.js';
import { requireSession } from '../session.js';
import { sendSms } from '../../services/sms.js';
import { generateApiKey, invalidateAccount } from '../../services/accounts.js';
import { credit } from '../../services/wallet.js';
import { countSegments } from '../../lib/segments.js';
import { normalizeKenyanMsisdn } from '../../lib/phone.js';

const TODAY_EAT = `(date_trunc('day', now() AT TIME ZONE 'Africa/Nairobi') AT TIME ZONE 'Africa/Nairobi')`;

const sendBody = z.object({
  to: z.array(z.string().min(1)).min(1).max(100_000),
  message: z.string().trim().min(1, 'Type a message').max(1000),
  sender_id: z.string().max(11).optional(),
  type: z.enum(['transactional', 'promotional']).default('transactional'),
  name: z.string().max(100).optional(),
});

export async function appRoutes(app: FastifyInstance) {
  app.addHook('preHandler', requireSession);

  app.get('/app/me', async (req) => {
    const { rows } = await pool.query<{ balance_cents: number }>('SELECT balance_cents FROM wallets WHERE account_id = $1', [req.account.id]);
    return {
      user: { name: req.user.name, email: req.user.email, role: req.user.role, is_admin: req.user.isAdmin },
      account: {
        id: req.account.id,
        name: req.account.name,
        price_per_sms_cents: req.account.pricePerSegmentCents,
        sender_id: req.account.defaultSenderId ?? config.DEFAULT_SENDER_ID,
      },
      balance_cents: rows[0]?.balance_cents ?? 0,
      dev_mode: testFeatures,
      test_mode: config.TEST_MODE,
    };
  });

  app.get('/app/overview', async (req) => {
    const id = req.account.id;
    const [wallet, today, yesterday, recent] = await Promise.all([
      pool.query<{ balance_cents: number }>('SELECT balance_cents FROM wallets WHERE account_id = $1', [id]),
      pool.query<{ status: string; n: number }>(
        `SELECT status, count(*)::int AS n FROM messages WHERE account_id = $1 AND created_at >= ${TODAY_EAT} GROUP BY status`, [id]),
      pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM messages WHERE account_id = $1 AND created_at >= ${TODAY_EAT} - interval '1 day' AND created_at < ${TODAY_EAT}`, [id]),
      pool.query(
        `SELECT id, to_number AS to, body, status, segments, cost_cents, created_at, campaign_id
           FROM messages WHERE account_id = $1 ORDER BY created_at DESC LIMIT 8`, [id]),
    ]);
    const counts = Object.fromEntries(today.rows.map((r) => [r.status, r.n]));
    const sent = today.rows.reduce((s, r) => s + r.n, 0);
    const finished = (counts.delivered ?? 0) + (counts.undelivered ?? 0) + (counts.rejected ?? 0) + (counts.expired ?? 0);
    return {
      balance_cents: wallet.rows[0]?.balance_cents ?? 0,
      price_per_sms_cents: req.account.pricePerSegmentCents,
      today: { sent, counts, delivered_pct: finished ? Math.round(((counts.delivered ?? 0) / finished) * 1000) / 10 : null },
      yesterday_sent: yesterday.rows[0]?.n ?? 0,
      recent: recent.rows,
    };
  });

  app.post('/app/estimate', async (req) => {
    const body = z.object({ message: z.string(), recipients: z.number().int().min(0).default(1) }).parse(req.body);
    const seg = countSegments(body.message);
    return {
      encoding: seg.encoding,
      characters: seg.length,
      segments: seg.segments,
      remaining_in_segment: seg.remainingInSegment,
      cost_cents: seg.segments * req.account.pricePerSegmentCents * body.recipients,
    };
  });

  app.post('/app/send', async (req, reply) => {
    const body = sendBody.parse(req.body);
    const result = await sendSms(req.account, {
      items: body.to.map((to) => ({ to, message: body.message })),
      senderId: body.sender_id,
      kind: body.type,
      campaignName: body.name,
    });
    if (result.lane === 'fast') {
      const { timing: _t, ...rest } = result;
      return reply.code(201).send(rest);
    }
    return reply.code(202).send(result);
  });

  app.get('/app/messages', async (req) => {
    const q = z.object({
      status: z.enum(['all', 'queued', 'sending', 'submitted', 'delivered', 'undelivered', 'rejected', 'expired', 'failed']).default('all'),
      search: z.string().max(30).optional(),
      // cursor = "<created_at>|<id>" of the last row shown; bulk sends share one created_at, so the id breaks ties
      before: z.string().regex(/^[^|]+\|[0-9a-f-]{36}$/).optional(),
      campaign_id: z.string().uuid().optional(),
    }).parse(req.query);
    const params: unknown[] = [req.account.id];
    let where = 'account_id = $1';
    if (q.status !== 'all') { params.push(q.status); where += ` AND status = $${params.length}`; }
    if (q.campaign_id) { params.push(q.campaign_id); where += ` AND campaign_id = $${params.length}`; }
    if (q.search) {
      const n = normalizeKenyanMsisdn(q.search) ?? q.search.replace(/\D/g, '');
      if (n) { params.push(`%${n}%`); where += ` AND to_number LIKE $${params.length}`; }
    }
    if (q.before) {
      const [ts, id] = q.before.split('|') as [string, string];
      if (!/^\d{4}-\d{2}-\d{2}[ T][\d:.]+([+-]\d{2}(:?\d{2})?|Z)?$/.test(ts)) throw Object.assign(new Error('Invalid cursor'), { statusCode: 400 });
      params.push(ts, id);
      where += ` AND (created_at, id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`;
    }
    const { rows } = await pool.query<{ id: string; cursor_ts: string }>(
      `SELECT id, to_number AS to, sender_id, body, status, segments, cost_cents, error_code, error_message,
              campaign_id, created_at, submitted_at, done_at, created_at::text AS cursor_ts
         FROM messages WHERE ${where} ORDER BY created_at DESC, id DESC LIMIT 51`, params);
    const page = rows.slice(0, 50);
    const last = page[page.length - 1];
    return {
      messages: page.map(({ cursor_ts: _c, ...m }) => m),
      has_more: rows.length > 50,
      next_cursor: rows.length > 50 && last ? `${last.cursor_ts}|${last.id}` : null,
    };
  });

  app.get('/app/campaigns', async (req) => {
    const { rows } = await pool.query(
      `SELECT c.id, c.name, c.sender_id, c.kind, c.total, c.cost_cents, c.status, c.scheduled_for, c.created_at,
              left(m.body, 120) AS preview,
              (SELECT json_object_agg(status, n) FROM (SELECT status, count(*)::int n FROM messages WHERE campaign_id = c.id GROUP BY status) s) AS counts
         FROM campaigns c
         LEFT JOIN LATERAL (SELECT body FROM messages WHERE campaign_id = c.id LIMIT 1) m ON true
        WHERE c.account_id = $1 ORDER BY c.created_at DESC LIMIT 30`, [req.account.id]);
    return { campaigns: rows };
  });

  app.get('/app/wallet', async (req) => {
    const [w, l] = await Promise.all([
      pool.query<{ balance_cents: number }>('SELECT balance_cents FROM wallets WHERE account_id = $1', [req.account.id]),
      pool.query(
        `SELECT id, amount_cents, balance_after_cents, kind, ref_type, note, created_at
           FROM ledger_entries WHERE account_id = $1 ORDER BY created_at DESC, id DESC LIMIT 50`, [req.account.id]),
    ]);
    return { balance_cents: w.rows[0]?.balance_cents ?? 0, price_per_sms_cents: req.account.pricePerSegmentCents, entries: l.rows };
  });

  // Local testing only, until M-Pesa top-ups are built. Disabled in production.
  app.post('/app/dev/topup', async (req, reply) => {
    if (!testFeatures) return reply.code(404).send();
    const { amount_kes } = z.object({ amount_kes: z.number().int().min(1).max(100_000) }).parse(req.body);
    const balance = await withTx((tx) => credit(tx, req.account.id, amount_kes * 100, 'adjustment', { refType: 'admin', refId: 'dev', note: 'Test credit (development only)' }));
    return { balance_cents: balance };
  });

  // ---- developers: API keys + webhook
  app.get('/app/api-keys', async (req) => {
    const { rows } = await pool.query(
      `SELECT id, name, prefix, created_at, last_used_at FROM api_keys
        WHERE account_id = $1 AND revoked_at IS NULL ORDER BY created_at DESC`, [req.account.id]);
    return { keys: rows };
  });

  app.post('/app/api-keys', async (req, reply) => {
    const { name } = z.object({ name: z.string().trim().min(1, 'Give the key a name').max(60) }).parse(req.body);
    const { rows: count } = await pool.query<{ n: number }>('SELECT count(*)::int n FROM api_keys WHERE account_id = $1 AND revoked_at IS NULL', [req.account.id]);
    if ((count[0]?.n ?? 0) >= 10) return reply.code(422).send({ error: { code: 'TOO_MANY_KEYS', message: 'You can have up to 10 active keys. Revoke one first.' } });
    const { key, prefix, hash } = generateApiKey();
    const { rows } = await pool.query(
      `INSERT INTO api_keys (account_id, name, prefix, key_hash) VALUES ($1, $2, $3, $4) RETURNING id, name, prefix, created_at`,
      [req.account.id, name, prefix, hash]);
    return reply.code(201).send({ ...rows[0], key }); // the full key is shown once, never again
  });

  app.delete<{ Params: { id: string } }>('/app/api-keys/:id', async (req, reply) => {
    if (!z.string().uuid().safeParse(req.params.id).success) return reply.code(404).send();
    await pool.query('UPDATE api_keys SET revoked_at = now() WHERE id = $1 AND account_id = $2 AND revoked_at IS NULL', [req.params.id, req.account.id]);
    return { ok: true };
  });

  app.get('/app/settings', async (req) => {
    const { rows } = await pool.query(
      `SELECT name, email, phone, webhook_url, webhook_secret, price_per_segment_cents FROM accounts WHERE id = $1`, [req.account.id]);
    return { ...rows[0], sender_id: req.account.defaultSenderId ?? config.DEFAULT_SENDER_ID };
  });

  app.put('/app/settings', async (req) => {
    const body = z.object({
      name: z.string().trim().min(2).max(100).optional(),
      webhook_url: z.union([z.literal(''), z.string().url('Enter a full URL starting with https://').max(500)]).optional(),
    }).parse(req.body);
    if (body.webhook_url && config.NODE_ENV === 'production' && !body.webhook_url.startsWith('https://')) {
      throw Object.assign(new Error('Webhook URL must use https://'), { statusCode: 422 });
    }
    await pool.query(
      `UPDATE accounts SET name = COALESCE($2, name), webhook_url = CASE WHEN $3::text IS NULL THEN webhook_url ELSE NULLIF($3, '') END WHERE id = $1`,
      [req.account.id, body.name ?? null, body.webhook_url ?? null]);
    invalidateAccount(req.account.id);
    return { ok: true };
  });

  app.post('/app/settings/rotate-webhook-secret', async (req) => {
    const secret = randomBytes(24).toString('hex');
    await pool.query('UPDATE accounts SET webhook_secret = $2 WHERE id = $1', [req.account.id, secret]);
    invalidateAccount(req.account.id);
    return { webhook_secret: secret };
  });
}
