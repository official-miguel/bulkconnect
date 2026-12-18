import { createHash, randomBytes } from 'node:crypto';
import { pool } from '../db.js';
import { config } from '../config.js';

export interface Account {
  id: string;
  name: string;
  status: 'active' | 'suspended';
  pricePerSegmentCents: number;
  defaultSenderId: string | null;
  webhookUrl: string | null;
  webhookSecret: string | null;
}

// Small in-process caches keep the OTP fast lane from hitting the database for every auth check.
const TTL_MS = 30_000;
const keyCache = new Map<string, { accountId: string; keyId: string; expires: number }>();
const accountCache = new Map<string, { account: Account; expires: number }>();

export function hashApiKey(key: string): string {
  return createHash('sha256').update(key).digest('hex');
}

export function generateApiKey(): { key: string; prefix: string; hash: string } {
  const key = 'bc_live_' + randomBytes(24).toString('base64url');
  return { key, prefix: key.slice(0, 14), hash: hashApiKey(key) };
}

export async function resolveApiKey(key: string): Promise<{ accountId: string; keyId: string } | null> {
  const hash = hashApiKey(key);
  const hit = keyCache.get(hash);
  if (hit && hit.expires > Date.now()) return hit;

  const { rows } = await pool.query<{ id: string; account_id: string }>(
    'SELECT id, account_id FROM api_keys WHERE key_hash = $1 AND revoked_at IS NULL',
    [hash],
  );
  const row = rows[0];
  if (!row) return null;
  const entry = { accountId: row.account_id, keyId: row.id, expires: Date.now() + TTL_MS };
  keyCache.set(hash, entry);
  // record usage without slowing the request
  pool.query('UPDATE api_keys SET last_used_at = now() WHERE id = $1', [row.id]).catch(() => {});
  return entry;
}

export async function getAccount(id: string): Promise<Account | null> {
  const hit = accountCache.get(id);
  if (hit && hit.expires > Date.now()) return hit.account;

  const { rows } = await pool.query(
    `SELECT id, name, status, price_per_segment_cents, default_sender_id, webhook_url, webhook_secret
       FROM accounts WHERE id = $1`,
    [id],
  );
  const r = rows[0];
  if (!r) return null;
  const account: Account = {
    id: r.id,
    name: r.name,
    status: r.status,
    pricePerSegmentCents: r.price_per_segment_cents,
    defaultSenderId: r.default_sender_id,
    webhookUrl: r.webhook_url,
    webhookSecret: r.webhook_secret,
  };
  accountCache.set(id, { account, expires: Date.now() + TTL_MS });
  return account;
}

const INVALIDATE_CHANNEL = 'bc:account-invalidate';

/**
 * Call after changing an account so the next request sees the new values. With API_WORKERS > 1 each
 * process has its own cache, so the change is also announced over Redis to every other process
 * (see listenForAccountChanges). Redis is loaded lazily so scripts that only use helpers don't open it.
 */
export function invalidateAccount(id: string): void {
  accountCache.delete(id);
  import('../queues.js')
    .then(({ redis }) => redis.publish(INVALIDATE_CHANNEL, id))
    .catch((err) => console.error('[accounts] could not announce account change:', err));
}

/** Drops cached accounts when another process changes them. Call once per API/worker process. */
export async function listenForAccountChanges(): Promise<{ disconnect(): void }> {
  const { createRedis } = await import('../queues.js');
  const sub = createRedis();
  sub.on('message', (_channel, id: string) => accountCache.delete(id));
  await sub.subscribe(INVALIDATE_CHANNEL);
  return sub;
}

/** Which sender ID to use: the requested one if the account may use it, else its default, else the shared one. */
export async function resolveSenderId(account: Account, requested?: string): Promise<string | null> {
  const fallback = account.defaultSenderId ?? config.DEFAULT_SENDER_ID;
  if (!requested || requested === fallback || requested === config.DEFAULT_SENDER_ID) return requested ?? fallback;
  const { rowCount } = await pool.query(
    `SELECT 1 FROM sender_ids WHERE account_id = $1 AND name = $2 AND status = 'approved'`,
    [account.id, requested],
  );
  return rowCount ? requested : null;
}
