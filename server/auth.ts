import { randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import type { Db } from './db.ts';
import { HttpError } from './errors.ts';

export interface User { id: string; email: string; name: string; role: 'fan' | 'admin' }
const kdf = promisify(scrypt) as (pw: string, salt: string, len: number) => Promise<Buffer>;

export async function hashPassword(pw: string): Promise<string> {
  const salt = randomBytes(16).toString('hex');
  return `${salt}:${(await kdf(pw, salt, 64)).toString('hex')}`;
}
export async function checkPassword(pw: string, stored: string): Promise<boolean> {
  const [salt, hash] = stored.split(':') as [string, string];
  return timingSafeEqual(await kdf(pw, salt, 64), Buffer.from(hash, 'hex'));
}

const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

export function createAuth(db: Db, secret: string) {
  // Failed logins per address and account, so passwords cannot be guessed quickly.
  const fails = new Map<string, { n: number; until: number }>();
  const decoy = hashPassword('decoy');
  const issue = (user: User) => ({
    token: jwt.sign({}, secret, { subject: user.id, expiresIn: '7d', algorithm: 'HS256' }),
    user: { id: user.id, email: user.email, name: user.name, role: user.role },
  });

  return {
    async signup(body: any) {
      const email = text(body?.email).toLowerCase();
      const name = text(body?.name).slice(0, 40);
      const password = body?.password;
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) throw new HttpError(400, 'invalid_email', 'Enter a valid email address.');
      if (typeof password !== 'string' || password.length < 6 || password.length > 128) throw new HttpError(400, 'weak_password', 'Password must be 6 to 128 characters.');
      if (!name) throw new HttpError(400, 'invalid_name', 'Enter your name.');
      // The role always comes from the default: a role in the request body is ignored.
      const [user] = await db.query<User>(
        `INSERT INTO users (id, email, name, password_hash) VALUES ($1,$2,$3,$4)
         ON CONFLICT (email) DO NOTHING RETURNING id, email, name, role`,
        [randomUUID(), email, name, await hashPassword(password)]);
      if (!user) throw new HttpError(409, 'email_taken', 'That email already has an account. Log in instead.');
      return issue(user);
    },

    async login(body: any, ip: string) {
      const email = text(body?.email).toLowerCase();
      const password = body?.password;
      if (!email || typeof password !== 'string' || password.length > 128) throw new HttpError(400, 'invalid_input', 'Enter your email and password.');
      const key = `${ip}|${email}`;
      const now = Date.now();
      if (fails.size > 10_000) for (const [k, v] of fails) if (v.until < now) fails.delete(k);
      const f = fails.get(key);
      if (f && f.until > now && f.n >= 10) throw new HttpError(429, 'too_many_attempts', 'Too many failed logins. Try again in a few minutes.');
      const [row] = await db.query<User & { password_hash: string }>('SELECT * FROM users WHERE email=$1', [email]);
      // Hash even for an unknown email, so timing does not reveal who has an account.
      const ok = await checkPassword(password, row?.password_hash ?? (await decoy));
      if (!row || !ok) {
        fails.set(key, { n: f && f.until > now ? f.n + 1 : 1, until: now + 300_000 });
        throw new HttpError(401, 'bad_credentials', 'Email or password is incorrect.');
      }
      fails.delete(key);
      return issue(row);
    },

    async seed(email: string, password: string, name: string, role: User['role']) {
      await db.query(
        `INSERT INTO users (id, email, name, password_hash, role) VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (email) DO UPDATE SET password_hash=$4, role=$5`,
        [randomUUID(), email.toLowerCase(), name, await hashPassword(password), role]);
    },

    /** Reads the user from the database, so a role change applies at once and is never trusted from the token. */
    require: (role?: 'admin') => async (req: Request, res: Response, next: NextFunction) => {
      const token = /^Bearer (.+)$/i.exec(req.headers.authorization ?? '')?.[1];
      let id: string | undefined;
      try {
        if (token) id = (jwt.verify(token, secret, { algorithms: ['HS256'] }) as jwt.JwtPayload).sub;
      } catch { /* handled as missing below */ }
      const [user] = id ? await db.query<User>('SELECT id, email, name, role FROM users WHERE id=$1', [id]) : [];
      if (!user) throw new HttpError(401, 'unauthenticated', 'Log in to do that.');
      if (role && user.role !== role) throw new HttpError(403, 'forbidden', 'Only an admin can do that.');
      res.locals.user = user;
      next();
    },
  };
}
