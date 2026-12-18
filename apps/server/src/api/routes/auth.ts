import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { redis } from '../../queues.js';
import { AuthError, createSession, destroySession, login, signup, SESSION_COOKIE } from '../../services/auth.js';
import { clearSessionCookie, readCookie, setSessionCookie } from '../session.js';

const signupBody = z.object({
  name: z.string().trim().min(2, 'Enter your name').max(100),
  business_name: z.string().trim().max(100).optional(),
  email: z.string().trim().email('Enter a valid email'),
  phone: z.string().min(9, 'Enter your phone number').max(20),
  password: z.string().min(8, 'Password must be at least 8 characters').max(200),
});

const loginBody = z.object({ email: z.string().trim().min(3), password: z.string().min(1).max(200) });

/** Max 10 attempts per IP per 15 minutes (login and signup), to slow down password guessing and spam signups. */
async function throttle(kind: string, ip: string): Promise<boolean> {
  const key = `auth:${kind}:${ip}`;
  const n = await redis.incr(key);
  if (n === 1) await redis.expire(key, 15 * 60);
  return n <= 10;
}

export async function authRoutes(app: FastifyInstance) {
  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof AuthError) return reply.code(err.status).send({ error: { code: err.code, message: err.message } });
    throw err;
  });

  app.post('/auth/signup', async (req, reply) => {
    if (!(await throttle('signup', req.ip))) return reply.code(429).send({ error: { code: 'TOO_MANY_ATTEMPTS', message: 'Too many attempts. Try again in 15 minutes.' } });
    const body = signupBody.parse(req.body);
    const { userId } = await signup({ name: body.name, businessName: body.business_name, email: body.email, phone: body.phone, password: body.password });
    setSessionCookie(reply, await createSession(userId));
    return reply.code(201).send({ ok: true });
  });

  app.post('/auth/login', async (req, reply) => {
    if (!(await throttle('login', req.ip))) return reply.code(429).send({ error: { code: 'TOO_MANY_ATTEMPTS', message: 'Too many attempts. Try again in 15 minutes.' } });
    const body = loginBody.parse(req.body);
    const userId = await login(body.email, body.password);
    setSessionCookie(reply, await createSession(userId));
    return { ok: true };
  });

  app.post('/auth/logout', async (req, reply) => {
    const token = readCookie(req, SESSION_COOKIE);
    if (token) await destroySession(token);
    clearSessionCookie(reply);
    return { ok: true };
  });
}
