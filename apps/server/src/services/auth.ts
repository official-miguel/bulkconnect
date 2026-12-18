import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { pool, withTx } from '../db.js';
import { config } from '../config.js';
import { normalizeKenyanMsisdn } from '../lib/phone.js';

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;

export const SESSION_COOKIE = 'bc_session';
export const SESSION_DAYS = 30;

export class AuthError extends Error {
  constructor(public readonly code: string, message: string, public readonly status = 400) {
    super(message);
  }
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await scrypt(password, salt, 64);
  return `scrypt$${salt.toString('base64')}$${hash.toString('base64')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [algo, saltB64, hashB64] = stored.split('$');
  if (algo !== 'scrypt' || !saltB64 || !hashB64) return false;
  const expected = Buffer.from(hashB64, 'base64');
  const actual = await scrypt(password, Buffer.from(saltB64, 'base64'), expected.length);
  return timingSafeEqual(actual, expected);
}

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

export async function createSession(userId: string): Promise<string> {
  const token = randomBytes(32).toString('base64url');
  await pool.query(
    `INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, now() + make_interval(days => $3))`,
    [sha256(token), userId, SESSION_DAYS],
  );
  return token;
}

export async function destroySession(token: string): Promise<void> {
  await pool.query('DELETE FROM sessions WHERE token_hash = $1', [sha256(token)]);
}

export interface SessionUser {
  id: string;
  accountId: string;
  name: string;
  email: string;
  role: string;
  /** platform admin (the BulkConnect owner), not an account role */
  isAdmin: boolean;
}

export async function getSessionUser(token: string): Promise<SessionUser | null> {
  const { rows } = await pool.query<SessionUser>(
    `SELECT u.id, u.account_id AS "accountId", u.name, u.email, u.role, u.is_admin AS "isAdmin"
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = $1 AND s.expires_at > now()`,
    [sha256(token)],
  );
  const user = rows[0];
  if (!user) return null;
  // Admin needs both the database flag and the one allowed email
  user.isAdmin = user.isAdmin && user.email.trim().toLowerCase() === config.ADMIN_EMAIL;
  return user;
}

export interface SignupInput {
  name: string;
  businessName?: string;
  email: string;
  phone: string;
  password: string;
}

/** Creates an account, its wallet and its owner user in one transaction. */
export async function signup(input: SignupInput): Promise<{ userId: string; accountId: string }> {
  const email = input.email.trim().toLowerCase();
  const phone = normalizeKenyanMsisdn(input.phone);
  if (!phone) throw new AuthError('INVALID_PHONE', 'Enter a valid Kenyan mobile number, e.g. 0712 345 678');
  if (input.password.length < 8) throw new AuthError('WEAK_PASSWORD', 'Password must be at least 8 characters');

  const passwordHash = await hashPassword(input.password);
  try {
    return await withTx(async (tx) => {
      const { rows: a } = await tx.query<{ id: string }>(
        `INSERT INTO accounts (name, email, phone, price_per_segment_cents, webhook_secret)
         VALUES ($1, $2, $3, $4, $5) RETURNING id`,
        [input.businessName?.trim() || input.name.trim(), email, phone, config.DEFAULT_PRICE_PER_SEGMENT_CENTS, randomBytes(24).toString('hex')],
      );
      const accountId = a[0]!.id;
      await tx.query('INSERT INTO wallets (account_id) VALUES ($1)', [accountId]);
      const { rows: u } = await tx.query<{ id: string }>(
        `INSERT INTO users (account_id, name, email, phone, password_hash, role) VALUES ($1, $2, $3, $4, $5, 'owner') RETURNING id`,
        [accountId, input.name.trim(), email, phone, passwordHash],
      );
      return { userId: u[0]!.id, accountId };
    });
  } catch (err) {
    if ((err as { code?: string }).code === '23505') throw new AuthError('EMAIL_TAKEN', 'An account with this email already exists', 409);
    throw err;
  }
}

export async function login(email: string, password: string): Promise<string> {
  const { rows } = await pool.query<{ id: string; password_hash: string }>(
    'SELECT id, password_hash FROM users WHERE email = $1',
    [email.trim().toLowerCase()],
  );
  const user = rows[0];
  // run scrypt even for unknown emails so response time doesn't reveal which emails exist
  const ok = await verifyPassword(password, user?.password_hash ?? 'scrypt$AAAAAAAAAAAAAAAAAAAAAA==$' + 'A'.repeat(86) + '==');
  if (!user || !ok) throw new AuthError('INVALID_LOGIN', 'Wrong email or password', 401);
  await pool.query('UPDATE users SET last_login_at = now() WHERE id = $1', [user.id]);
  return user.id;
}
