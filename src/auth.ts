import { createHmac, timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import { TOKEN_SECRET, TOKEN_TTL_DAYS } from './config.js';
import { findUserById } from './store.js';
import type { PublicUser, User } from './types.js';

const BCRYPT_ROUNDS = 10;

function b64url(input: string | Buffer): string {
  return Buffer.from(input).toString('base64url');
}

function sign(data: string): string {
  return createHmac('sha256', TOKEN_SECRET).update(data).digest('base64url');
}

/** Hashes a password with bcrypt. The returned string contains the salt and cost. */
export function hashPassword(password: string): string {
  return bcrypt.hashSync(password, BCRYPT_ROUNDS);
}

/** Checks a password against a stored bcrypt hash. */
export function verifyPassword(password: string, expectedHash: string): boolean {
  if (!expectedHash || !expectedHash.startsWith('$2')) return false;
  try {
    return bcrypt.compareSync(password, expectedHash);
  } catch {
    return false;
  }
}

/** Simple HMAC-signed bearer token: base64url(payload).signature */
export function issueToken(userId: string): string {
  const now = Math.floor(Date.now() / 1000);
  const payload = b64url(JSON.stringify({ sub: userId, iat: now, exp: now + TOKEN_TTL_DAYS * 86400 }));
  return `${payload}.${sign(payload)}`;
}

export function verifyToken(token: string): string | null {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payload, signature] = parts;
  const expected = sign(payload);
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { sub?: string; exp?: number };
    if (!data.sub || !data.exp || data.exp < Math.floor(Date.now() / 1000)) return null;
    return data.sub;
  } catch {
    return null;
  }
}

export function publicUser(user: User): PublicUser {
  const { id, email, name, city, address, diet, allergens, budget, created_at } = user;
  return { id, email, name, city, address, diet, allergens, budget, created_at };
}

/** Resolve the user from an Authorization header (used by the MCP layer). */
export function userFromAuthHeader(header: string | undefined): User | null {
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!match) return null;
  const userId = verifyToken(match[1].trim());
  return userId ? findUserById(userId) ?? null : null;
}

export function bearerFrom(req: Request): string | null {
  const header = req.headers.authorization;
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : null;
}

/** Express middleware: requires a valid bearer token and sets res.locals.user. */
export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  const token = bearerFrom(req);
  if (!token) {
    res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Missing bearer token.' } });
    return;
  }
  const userId = verifyToken(token);
  const user = userId ? findUserById(userId) : undefined;
  if (!user) {
    res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Invalid or expired token.' } });
    return;
  }
  res.locals.user = user;
  next();
}

export function currentUser(res: Response): User {
  return res.locals.user as User;
}
