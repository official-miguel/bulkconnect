// Platform admin panel for the BulkConnect owner: overview, customers, manual credit, price, suspend, audit log.
// Everything here needs users.is_admin (granted only with `npm run make-admin`); anyone else gets 404.
import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { pool, withTx, type Tx } from '../../db.js';
import { requireAdmin } from '../session.js';
import { invalidateAccount } from '../../services/accounts.js';
import { credit, removeCredit, InsufficientBalanceError } from '../../services/wallet.js';
import { provider } from '../../providers/index.js';
import { bulkQueue, retryQueue, webhookQueue } from '../../queues.js';
import { kesToCents, normalizePaymentRef } from '../../lib/money.js';
import { normalizeKenyanMsisdn } from '../../lib/phone.js';

const TODAY_EAT = `(date_trunc('day', now() AT TIME ZONE 'Africa/Nairobi') AT TIME ZONE 'Africa/Nairobi')`;
/** Messages still in queued/sending this long are "stuck" (the safety net handles them every 2 min). */
const STUCK_MINUTES = 10;

const uuid = z.string().uuid();
const reason = z.string().trim().min(3, 'Write a short reason (at least 3 characters)').max(500);
const idempotencyKey = z.string().min(8).max(100);
/** A KES amount as typed ("500", "0.80"); parsed straight to integer cents. */
const kesAmount = (max: number) =>
  z.union([z.string(), z.number()]).transform((v, ctx) => {
    const cents = kesToCents(v);
    if (cents === null || cents > max * 100) {
      ctx.addIssue({ code: 'custom', message: `Enter an amount between KES 0.01 and KES ${max.toLocaleString('en-KE')} (at most 2 decimals)` });
      return z.NEVER;
    }
    return cents;
  });

const creditBody = z.object({
  amount_kes: kesAmount(1_000_000),
  /** mpesa = the customer paid (ledger kind 'topup', reference required); bonus = free credit ('adjustment') */
  kind: z.enum(['mpesa', 'bonus']),
  payment_ref: z.string().trim().max(40).optional(),
  reason,
  idempotency_key: idempotencyKey,
});
const debitBody = z.object({
  amount_kes: kesAmount(1_000_000),
  /** set when undoing an M-Pesa credit given to the wrong customer: frees that code for the right one */
  reverses_ref: z.string().trim().max(40).optional(),
  reason,
  idempotency_key: idempotencyKey,
});
const priceBody = z.object({ price_kes: kesAmount(100), reason, idempotency_key: idempotencyKey.optional() });
const statusBody = z.object({ status: z.enum(['active', 'suspended']), reason, idempotency_key: idempotencyKey.optional() });

class AdminError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string) {
    super(message);
  }
}

interface LockedAccount {
  id: string;
  name: string;
  status: 'active' | 'suspended';
  price_per_segment_cents: number;
  balance_cents: number;
}

/** Locks the account row, so all admin actions on one customer happen one after another. */
async function lockAccount(tx: Tx, id: string): Promise<LockedAccount> {
  const { rows } = await tx.query<LockedAccount>(
    `SELECT a.id, a.name, a.status, a.price_per_segment_cents, COALESCE(w.balance_cents, 0) AS balance_cents
       FROM accounts a LEFT JOIN wallets w ON w.account_id = a.id
      WHERE a.id = $1 FOR UPDATE OF a`,
    [id],
  );
  if (!rows[0]) throw new AdminError(404, 'NOT_FOUND', 'Customer not found');
  return rows[0];
}

/** Same-code M-Pesa credits/reversals run one at a time, even on different customers (no unique index can express "unless reversed"). */
async function lockPaymentRef(tx: Tx, ref: string) {
  await tx.query(`SELECT pg_advisory_xact_lock(hashtext('mpesa-ref:' || $1))`, [ref]);
}

/** If this idempotency key was already used, returns that earlier action (the double click case). */
async function findReplay(tx: Tx, key: string | undefined, accountId: string, action: string) {
  if (!key) return null;
  const { rows } = await tx.query('SELECT * FROM admin_actions WHERE idempotency_key = $1', [key]);
  const prev = rows[0];
  if (!prev) return null;
  if (prev.account_id !== accountId || (prev.action !== action && !(action === 'status' && ['suspend', 'reactivate'].includes(prev.action)))) {
    throw new AdminError(409, 'KEY_REUSED', 'This request id was already used for a different action. Reload the page and try again.');
  }
  return prev;
}

interface ActionRow {
  id: string;
  adminUserId: string;
  adminEmail: string;
  accountId: string;
  action: 'credit' | 'debit' | 'price' | 'suspend' | 'reactivate';
  amountCents?: number;
  paymentRef?: string | null;
  oldValue: unknown;
  newValue: unknown;
  reason: string;
  idempotencyKey?: string;
}

async function recordAction(tx: Tx, a: ActionRow) {
  const { rows } = await tx.query(
    `INSERT INTO admin_actions (id, admin_user_id, admin_email, account_id, action, amount_cents, payment_ref, old_value, new_value, reason, idempotency_key)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *`,
    [a.id, a.adminUserId, a.adminEmail, a.accountId, a.action, a.amountCents ?? null, a.paymentRef ?? null,
      JSON.stringify(a.oldValue), JSON.stringify(a.newValue), a.reason, a.idempotencyKey ?? null],
  );
  return rows[0];
}

function sendAdminError(err: unknown, reply: FastifyReply) {
  if (err instanceof AdminError) return reply.code(err.status).send({ error: { code: err.code, message: err.message } });
  // a unique index caught a race the checks above didn't (same key or M-Pesa code at the same instant)
  if ((err as { code?: string }).code === '23505') {
    return reply.code(409).send({ error: { code: 'DUPLICATE', message: 'This was already recorded. Reload the page to see the latest state.' } });
  }
  throw err;
}

const withTimeout = <T>(p: Promise<T>, ms: number) =>
  Promise.race([p, new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`no answer within ${ms / 1000} s`)), ms))]);

function likePattern(s: string) {
  return `%${s.replace(/[\\%_]/g, (c) => '\\' + c)}%`;
}

export async function adminRoutes(app: FastifyInstance) {
  app.addHook('preHandler', requireAdmin);

  // ---- overview
  app.get('/admin/overview', async () => {
    const [customers, today, week, revenue, open, queues, balance] = await Promise.all([
      pool.query<{ total: number; active: number; suspended: number; new_7d: number }>(
        `SELECT count(*)::int total, count(*) FILTER (WHERE status = 'active')::int active,
                count(*) FILTER (WHERE status = 'suspended')::int suspended,
                count(*) FILTER (WHERE created_at >= now() - interval '7 days')::int new_7d
           FROM accounts`),
      pool.query<{ status: string; n: number }>(
        `SELECT status, count(*)::int n FROM messages WHERE created_at >= ${TODAY_EAT} GROUP BY status`),
      pool.query<{ status: string; n: number }>(
        `SELECT status, count(*)::int n FROM messages WHERE created_at >= ${TODAY_EAT} - interval '6 days' GROUP BY status`),
      pool.query<{ debits: number; refunds: number }>(
        `SELECT COALESCE(sum(-amount_cents) FILTER (WHERE kind = 'debit'), 0)::bigint debits,
                COALESCE(sum(amount_cents) FILTER (WHERE kind = 'refund'), 0)::bigint refunds
           FROM ledger_entries WHERE created_at >= ${TODAY_EAT}`),
      pool.query<{ open: number; stuck: number }>(
        `SELECT count(*)::int open,
                count(*) FILTER (WHERE status IN ('queued', 'sending') AND created_at < now() - make_interval(mins => $1))::int stuck
           FROM messages WHERE status IN ('queued', 'sending', 'submitted')`, [STUCK_MINUTES]),
      Promise.all([
        retryQueue.getJobCounts('waiting', 'active', 'delayed'),
        bulkQueue.getJobCounts('waiting', 'active', 'delayed'),
        webhookQueue.getJobCounts('waiting', 'active', 'delayed'),
      ]).catch(() => null),
      withTimeout(provider.getBalance(), 5000).then(
        (units) => ({ units, error: null as string | null }),
        (err: Error) => ({ units: null as number | null, error: err.message }),
      ),
    ]);
    const byStatus = (rows: { status: string; n: number }[]) => ({
      total: rows.reduce((s, r) => s + r.n, 0),
      counts: Object.fromEntries(rows.map((r) => [r.status, r.n])),
    });
    const rev = revenue.rows[0]!;
    return {
      customers: customers.rows[0],
      messages_today: byStatus(today.rows),
      messages_7d: byStatus(week.rows),
      revenue_today_cents: rev.debits - rev.refunds,
      revenue_today: { charged_cents: rev.debits, refunded_cents: rev.refunds },
      provider_balance: balance,
      queues: queues && { retry: queues[0], bulk: queues[1], webhooks: queues[2] },
      open_messages: open.rows[0]!.open,
      stuck_messages: open.rows[0]!.stuck,
      stuck_minutes: STUCK_MINUTES,
    };
  });

  // ---- customers
  app.get('/admin/customers', async (req) => {
    const q = z.object({ search: z.string().trim().max(100).optional() }).parse(req.query);
    const params: unknown[] = [];
    let where = 'true';
    if (q.search) {
      params.push(likePattern(q.search));
      const p = `$${params.length}`;
      const conds = [`a.name ILIKE ${p}`, `a.email ILIKE ${p}`, `EXISTS (SELECT 1 FROM users u WHERE u.account_id = a.id AND (u.email ILIKE ${p} OR u.name ILIKE ${p}))`];
      const phone = normalizeKenyanMsisdn(q.search) ?? (q.search.replace(/\D/g, '').length >= 4 ? q.search.replace(/\D/g, '') : null);
      if (phone) {
        params.push(likePattern(phone));
        conds.push(`a.phone LIKE $${params.length}`, `EXISTS (SELECT 1 FROM users u WHERE u.account_id = a.id AND u.phone LIKE $${params.length})`);
      }
      where = `(${conds.join(' OR ')})`;
    }
    const { rows } = await pool.query(
      `SELECT a.id, a.name, a.email, a.phone, a.status, a.price_per_segment_cents, a.created_at,
              COALESCE(w.balance_cents, 0) AS balance_cents,
              (SELECT count(*) FROM messages m WHERE m.account_id = a.id AND m.created_at >= ${TODAY_EAT})::int AS sent_today,
              (SELECT count(*) FROM messages m WHERE m.account_id = a.id AND m.created_at >= now() - interval '30 days')::int AS sent_30d
         FROM accounts a LEFT JOIN wallets w ON w.account_id = a.id
        WHERE ${where}
        ORDER BY a.created_at DESC LIMIT 101`, params);
    return { customers: rows.slice(0, 100), has_more: rows.length > 100 };
  });

  app.get<{ Params: { id: string } }>('/admin/customers/:id', async (req, reply) => {
    if (!uuid.safeParse(req.params.id).success) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Customer not found' } });
    const id = req.params.id;
    const { rows: acc } = await pool.query(
      `SELECT a.id, a.name, a.email, a.phone, a.status, a.price_per_segment_cents, a.default_sender_id, a.webhook_url, a.created_at,
              COALESCE(w.balance_cents, 0) AS balance_cents
         FROM accounts a LEFT JOIN wallets w ON w.account_id = a.id WHERE a.id = $1`, [id]);
    if (!acc[0]) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Customer not found' } });
    const [users, ledger, ledgerSum, messages, campaigns, keys, stats, actions] = await Promise.all([
      pool.query(`SELECT id, name, email, phone, role, is_admin, created_at, last_login_at FROM users WHERE account_id = $1 ORDER BY created_at`, [id]),
      pool.query(
        `SELECT id, amount_cents, balance_after_cents, kind, ref_type, ref_id, note, created_at
           FROM ledger_entries WHERE account_id = $1 ORDER BY created_at DESC, id DESC LIMIT 50`, [id]),
      pool.query<{ sum: number }>(`SELECT COALESCE(sum(amount_cents), 0)::bigint AS sum FROM ledger_entries WHERE account_id = $1`, [id]),
      pool.query(
        `SELECT id, to_number AS to, sender_id, body, status, segments, cost_cents, error_message, campaign_id, created_at
           FROM messages WHERE account_id = $1 ORDER BY created_at DESC LIMIT 20`, [id]),
      pool.query(
        `SELECT id, name, kind, total, cost_cents, status, scheduled_for, created_at
           FROM campaigns WHERE account_id = $1 ORDER BY created_at DESC LIMIT 10`, [id]),
      pool.query<{ n: number }>(`SELECT count(*)::int n FROM api_keys WHERE account_id = $1 AND revoked_at IS NULL`, [id]),
      pool.query<{ today: number; d30: number }>(
        `SELECT count(*) FILTER (WHERE created_at >= ${TODAY_EAT})::int today, count(*)::int d30
           FROM messages WHERE account_id = $1 AND created_at >= now() - interval '30 days'`, [id]),
      pool.query(
        `SELECT id, admin_email, action, amount_cents, payment_ref, old_value, new_value, reason, created_at
           FROM admin_actions WHERE account_id = $1 ORDER BY created_at DESC LIMIT 50`, [id]),
    ]);
    return {
      customer: acc[0],
      users: users.rows,
      ledger: ledger.rows,
      ledger_matches_balance: Number(ledgerSum.rows[0]!.sum) === Number(acc[0].balance_cents),
      messages: messages.rows,
      campaigns: campaigns.rows,
      active_api_keys: keys.rows[0]!.n,
      sent_today: stats.rows[0]!.today,
      sent_30d: stats.rows[0]!.d30,
      actions: actions.rows,
    };
  });

  // ---- actions on a customer
  app.post<{ Params: { id: string } }>('/admin/customers/:id/credit', async (req, reply) => {
    if (!uuid.safeParse(req.params.id).success) return reply.code(404).send();
    const body = creditBody.parse(req.body);
    const ref = body.payment_ref ? normalizePaymentRef(body.payment_ref) : null;
    if (body.kind === 'mpesa' && !ref) {
      return reply.code(400).send({ error: { code: 'INVALID_REQUEST', message: 'Enter the M-Pesa code (e.g. QJK3H5XY2Z) for this payment' } });
    }
    try {
      const result = await withTx(async (tx) => {
        const acc = await lockAccount(tx, req.params.id);
        const prev = await findReplay(tx, body.idempotency_key, acc.id, 'credit');
        if (prev) return { already_done: true, balance_cents: acc.balance_cents, action: prev };
        if (ref) {
          // An M-Pesa code is one payment, so it is checked across ALL customers, unless the earlier credit was
          // reversed (Remove credit with that code). A free-credit reference only has to be unique for this customer.
          await lockPaymentRef(tx, ref);
          const { rows: dup } = await tx.query<{ created_at: Date; admin_email: string; amount_cents: number; account_name: string; same: boolean }>(
            `SELECT x.created_at, x.admin_email, x.amount_cents, a.name AS account_name, x.account_id = $1 AS same
               FROM admin_actions x JOIN accounts a ON a.id = x.account_id
              WHERE x.action = 'credit' AND x.payment_ref = $2
                AND (x.account_id = $1 OR ($3 AND x.new_value->>'kind' = 'mpesa' AND NOT EXISTS (
                      SELECT 1 FROM admin_actions r
                       WHERE r.action = 'debit' AND r.account_id = x.account_id AND r.payment_ref = x.payment_ref)))
              ORDER BY x.created_at LIMIT 1`, [acc.id, ref, body.kind === 'mpesa']);
          if (dup[0]) {
            const d = dup[0];
            const when = d.created_at.toLocaleString('en-KE', { timeZone: 'Africa/Nairobi', dateStyle: 'medium', timeStyle: 'short' });
            throw new AdminError(409, 'PAYMENT_REF_USED',
              `Reference ${ref} was already credited to ${d.same ? acc.name : `another customer, ${d.account_name}`} on ${when} ` +
              `(KES ${(d.amount_cents / 100).toFixed(2)} by ${d.admin_email}). Nothing was added.` +
              (d.same ? '' : ` If it went to the wrong customer by mistake: open ${d.account_name}, use Remove credit with this M-Pesa code, then add it here.`));
          }
        }
        const actionId = randomUUID();
        const note = [body.kind === 'mpesa' ? `M-Pesa ${ref}` : ref ? `Bonus credit · ref ${ref}` : 'Bonus credit', body.reason].join(' · ');
        const balance = await credit(tx, acc.id, body.amount_kes, body.kind === 'mpesa' ? 'topup' : 'adjustment',
          { refType: 'admin', refId: actionId, note });
        const action = await recordAction(tx, {
          id: actionId, adminUserId: req.user.id, adminEmail: req.user.email, accountId: acc.id, action: 'credit',
          amountCents: body.amount_kes, paymentRef: ref, oldValue: { balance_cents: acc.balance_cents },
          newValue: { balance_cents: balance, kind: body.kind }, reason: body.reason, idempotencyKey: body.idempotency_key,
        });
        return { already_done: false, balance_cents: balance, action };
      });
      return result;
    } catch (err) {
      return sendAdminError(err, reply);
    }
  });

  app.post<{ Params: { id: string } }>('/admin/customers/:id/debit', async (req, reply) => {
    if (!uuid.safeParse(req.params.id).success) return reply.code(404).send();
    const body = debitBody.parse(req.body);
    try {
      return await withTx(async (tx) => {
        const acc = await lockAccount(tx, req.params.id);
        const prev = await findReplay(tx, body.idempotency_key, acc.id, 'debit');
        if (prev) return { already_done: true, balance_cents: acc.balance_cents, action: prev };
        if (body.amount_kes > acc.balance_cents) {
          throw new AdminError(422, 'BALANCE_TOO_LOW',
            `${acc.name} only has KES ${(acc.balance_cents / 100).toFixed(2)}. You can remove at most that; the balance can't go below zero.`);
        }
        const reverses = body.reverses_ref ? normalizePaymentRef(body.reverses_ref) : null;
        if (reverses) {
          await lockPaymentRef(tx, reverses);
          const { rows: orig } = await tx.query<{ amount_cents: number }>(
            `SELECT x.amount_cents FROM admin_actions x
              WHERE x.account_id = $1 AND x.action = 'credit' AND x.payment_ref = $2 AND x.new_value->>'kind' = 'mpesa'
                AND NOT EXISTS (SELECT 1 FROM admin_actions r WHERE r.action = 'debit' AND r.account_id = $1 AND r.payment_ref = $2)`,
            [acc.id, reverses]);
          if (!orig[0]) {
            throw new AdminError(422, 'NOTHING_TO_REVERSE', `${acc.name} has no M-Pesa credit with code ${reverses}, or it was already reversed.`);
          }
          if (orig[0].amount_cents !== body.amount_kes) {
            throw new AdminError(422, 'PARTIAL_REVERSAL',
              `To reverse M-Pesa ${reverses}, remove the full KES ${(orig[0].amount_cents / 100).toFixed(2)} that was credited with it.`);
          }
        }
        const actionId = randomUUID();
        let balance: number;
        try {
          const note = reverses ? `Reversal of M-Pesa ${reverses} · ${body.reason}` : `Correction · ${body.reason}`;
          balance = await removeCredit(tx, acc.id, body.amount_kes, { refType: 'admin', refId: actionId, note });
        } catch (err) {
          if (err instanceof InsufficientBalanceError) throw new AdminError(422, 'BALANCE_TOO_LOW', 'The balance changed and is now too low for this. Reload and try again.');
          throw err;
        }
        const action = await recordAction(tx, {
          id: actionId, adminUserId: req.user.id, adminEmail: req.user.email, accountId: acc.id, action: 'debit',
          amountCents: body.amount_kes, paymentRef: reverses, oldValue: { balance_cents: acc.balance_cents },
          newValue: { balance_cents: balance, ...(reverses ? { reverses_mpesa: reverses } : {}) },
          reason: body.reason, idempotencyKey: body.idempotency_key,
        });
        return { already_done: false, balance_cents: balance, action };
      });
    } catch (err) {
      return sendAdminError(err, reply);
    }
  });

  app.post<{ Params: { id: string } }>('/admin/customers/:id/price', async (req, reply) => {
    if (!uuid.safeParse(req.params.id).success) return reply.code(404).send();
    const body = priceBody.parse(req.body);
    try {
      const result = await withTx(async (tx) => {
        const acc = await lockAccount(tx, req.params.id);
        const prev = await findReplay(tx, body.idempotency_key, acc.id, 'price');
        if (prev) return { already_done: true, price_per_segment_cents: acc.price_per_segment_cents, action: prev };
        if (body.price_kes === acc.price_per_segment_cents) throw new AdminError(422, 'NO_CHANGE', 'That is already the price for this customer.');
        await tx.query('UPDATE accounts SET price_per_segment_cents = $2 WHERE id = $1', [acc.id, body.price_kes]);
        const action = await recordAction(tx, {
          id: randomUUID(), adminUserId: req.user.id, adminEmail: req.user.email, accountId: acc.id, action: 'price',
          oldValue: { price_per_segment_cents: acc.price_per_segment_cents }, newValue: { price_per_segment_cents: body.price_kes },
          reason: body.reason, idempotencyKey: body.idempotency_key,
        });
        return { already_done: false, price_per_segment_cents: body.price_kes, action };
      });
      invalidateAccount(req.params.id);
      return result;
    } catch (err) {
      return sendAdminError(err, reply);
    }
  });

  app.post<{ Params: { id: string } }>('/admin/customers/:id/status', async (req, reply) => {
    if (!uuid.safeParse(req.params.id).success) return reply.code(404).send();
    const body = statusBody.parse(req.body);
    try {
      const result = await withTx(async (tx) => {
        const acc = await lockAccount(tx, req.params.id);
        const prev = await findReplay(tx, body.idempotency_key, acc.id, 'status');
        if (prev) return { already_done: true, status: acc.status, action: prev };
        if (body.status === acc.status) throw new AdminError(422, 'NO_CHANGE', `This customer is already ${acc.status}.`);
        await tx.query('UPDATE accounts SET status = $2 WHERE id = $1', [acc.id, body.status]);
        const action = await recordAction(tx, {
          id: randomUUID(), adminUserId: req.user.id, adminEmail: req.user.email, accountId: acc.id,
          action: body.status === 'suspended' ? 'suspend' : 'reactivate',
          oldValue: { status: acc.status }, newValue: { status: body.status }, reason: body.reason, idempotencyKey: body.idempotency_key,
        });
        return { already_done: false, status: body.status, action };
      });
      invalidateAccount(req.params.id);
      return result;
    } catch (err) {
      return sendAdminError(err, reply);
    }
  });

  // ---- audit log
  app.get('/admin/actions', async (req) => {
    const q = z.object({
      account_id: uuid.optional(),
      before: z.string().datetime({ offset: true }).optional(),
    }).parse(req.query);
    const params: unknown[] = [];
    const where: string[] = [];
    if (q.account_id) { params.push(q.account_id); where.push(`x.account_id = $${params.length}`); }
    if (q.before) { params.push(q.before); where.push(`x.created_at < $${params.length}::timestamptz`); }
    const { rows } = await pool.query(
      `SELECT x.id, x.admin_email, x.account_id, a.name AS account_name, x.action, x.amount_cents, x.payment_ref,
              x.old_value, x.new_value, x.reason, x.created_at
         FROM admin_actions x JOIN accounts a ON a.id = x.account_id
        ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
        ORDER BY x.created_at DESC LIMIT 101`, params);
    return { actions: rows.slice(0, 100), has_more: rows.length > 100 };
  });
}
