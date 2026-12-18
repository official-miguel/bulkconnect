import type { FastifyReply, FastifyRequest } from 'fastify';
import { config } from '../config.js';
import { getAccount } from '../services/accounts.js';
import { getSessionUser, SESSION_COOKIE, SESSION_DAYS, type SessionUser } from '../services/auth.js';

declare module 'fastify' {
  interface FastifyRequest {
    user: SessionUser;
  }
}

export function readCookie(req: FastifyRequest, name: string): string | undefined {
  const header = req.headers.cookie;
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return undefined;
}

export function setSessionCookie(reply: FastifyReply, token: string) {
  const secure = config.NODE_ENV === 'production' ? '; Secure' : '';
  reply.header('set-cookie', `${SESSION_COOKIE}=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}${secure}`);
}

export function clearSessionCookie(reply: FastifyReply) {
  reply.header('set-cookie', `${SESSION_COOKIE}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0`);
}

/**
 * Dashboard auth: session cookie. Changes must be sent as JSON, which a page on another site can't do
 * without our permission (CORS), so together with SameSite=Lax cookies this blocks CSRF.
 */
export async function requireSession(req: FastifyRequest, reply: FastifyReply) {
  if (req.method !== 'GET' && !String(req.headers['content-type'] ?? '').startsWith('application/json')) {
    return reply.code(415).send({ error: { code: 'JSON_REQUIRED', message: 'Send requests as application/json' } });
  }
  const token = readCookie(req, SESSION_COOKIE);
  const user = token ? await getSessionUser(token) : null;
  if (!user) return reply.code(401).send({ error: { code: 'NOT_LOGGED_IN', message: 'Please log in' } });
  const account = await getAccount(user.accountId);
  if (!account) return reply.code(401).send({ error: { code: 'NOT_LOGGED_IN', message: 'Please log in' } });
  req.user = user;
  req.account = account;
}

/**
 * Platform admin pages: same JSON-only rule as requireSession, plus users.is_admin.
 * Anyone else (not logged in, or a normal customer) gets a plain 404, so the admin area doesn't
 * even show that it exists.
 */
export async function requireAdmin(req: FastifyRequest, reply: FastifyReply) {
  if (req.method !== 'GET' && !String(req.headers['content-type'] ?? '').startsWith('application/json')) {
    return reply.code(415).send({ error: { code: 'JSON_REQUIRED', message: 'Send requests as application/json' } });
  }
  const token = readCookie(req, SESSION_COOKIE);
  const user = token ? await getSessionUser(token) : null;
  if (!user?.isAdmin) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Not found' } });
  req.user = user;
}
