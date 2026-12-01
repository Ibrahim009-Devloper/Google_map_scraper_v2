import crypto from 'crypto';
import dns from 'dns/promises';
import bcrypt from 'bcryptjs';
import type { Request } from 'express';
import { store } from './store.ts';
import {
  cloudGetUser,
  cloudUpsertUser,
  getAuthClient,
  getServiceClient,
} from './supabase.ts';
import type { UserRecord } from './types.ts';

export const ANONYMOUS_LEAD_LIMIT = Number(process.env.ANONYMOUS_LEAD_LIMIT || '200');
export const ANONYMOUS_JOB_LIMIT = Number(process.env.ANONYMOUS_JOB_LIMIT || '1000000');
export const PRIMARY_ADMIN_EMAIL = (process.env.ADMIN_EMAIL || 'ibrahim009.developer@gmail.com').trim().toLowerCase();
export const ADMIN_USERNAME = (process.env.ADMIN_USERNAME || PRIMARY_ADMIN_EMAIL).trim().toLowerCase();
export const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';

const DISPOSABLE_EMAIL_DOMAINS = new Set([
  '10minutemail.com', '10minutemail.net', 'guerrillamail.com', 'guerrillamail.net',
  'guerrillamail.org', 'guerrillamail.biz', 'yopmail.com', 'yopmail.net', 'yopmail.fr',
  'mailinator.com', 'mailinator.net', 'sharklasers.com', 'tempmail.com', 'tempmail.net',
  'temp-mail.org', 'temp-mail.io', 'throwawaymail.com', 'getairmail.com', 'dispostable.com',
  'trashmail.com', 'trashmail.net', 'mytemp.email', 'fakeinbox.com', 'burnermail.io',
  'crazymailing.com', 'maildrop.cc', 'getnada.com', 'mohmal.com', 'emailondeck.com',
  'mintemail.com', 'tempail.com', 'tempr.email', 'discard.email', 'example.com',
  'example.org', 'example.net', 'test.com', 'fake.com', 'invalid.com', 'localhost',
]);

const WEAK_PASSWORDS = new Set([
  '123456', '1234567', '12345678', '123456789', '1234567890', 'password',
  'password1', 'qwerty', 'qwerty123', 'abc123', '111111', '000000', 'abcdef',
  'admin123', 'letmein', 'welcome', 'iloveyou', 'test123',
]);

const adminFailures = new Map<string, { count: number; lockedUntil: number }>();

export function isDisposableEmail(email: string): boolean {
  if (!email || !email.includes('@')) return true;
  const domain = email.trim().toLowerCase().split('@').pop() || '';
  if (!domain || !domain.includes('.')) return true;
  return DISPOSABLE_EMAIL_DOMAINS.has(domain);
}

export function isWeakPassword(password: string): boolean {
  const clean = (password || '').trim().toLowerCase();
  if (clean.length < 6) return true;
  if (WEAK_PASSWORDS.has(clean)) return true;
  if (/^(.)\1+$/.test(clean)) return true; // all identical chars e.g. aaaaaa
  return false;
}

const domainMxCache = new Map<string, { valid: boolean; checkedAt: number }>();

export async function verifyRealEmailDomain(email: string): Promise<{ valid: boolean; reason?: string }> {
  const clean = email.trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]{2,}$/.test(clean)) {
    return { valid: false, reason: 'Please enter a valid email address.' };
  }
  if (isDisposableEmail(clean)) {
    return { valid: false, reason: 'Temporary or disposable email domains are not permitted.' };
  }
  const domain = clean.split('@')[1];
  const cached = domainMxCache.get(domain);
  if (cached && Date.now() - cached.checkedAt < 10 * 60 * 1000) {
    return cached.valid
      ? { valid: true }
      : { valid: false, reason: 'This email domain has no valid mail server (MX record). Use a real email address.' };
  }
  try {
    const mx = await Promise.race([
      dns.resolveMx(domain),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error('DNS timeout')), 3000)),
    ]);
    const ok = Array.isArray(mx) && mx.length > 0;
    domainMxCache.set(domain, { valid: ok, checkedAt: Date.now() });
    if (!ok) {
      return { valid: false, reason: 'This email domain cannot receive emails (no MX record found).' };
    }
    return { valid: true };
  } catch {
    return {
      valid: false,
      reason: 'Could not verify mail server for this email domain. Please use a valid email address.',
    };
  }
}

export function generateUserUid(email: string): string {
  const hash = crypto.createHash('sha256').update(email.trim().toLowerCase()).digest('hex').slice(0, 20);
  return `usr_${hash}`;
}

export function getClientIdentifier(req: Request): string {
  const xff = req.headers['x-forwarded-for'];
  let clientIp = '127.0.0.1';
  if (typeof xff === 'string' && xff.trim()) {
    clientIp = xff.split(',')[0].trim();
  } else if (req.ip) {
    clientIp = req.ip;
  }
  const fp = req.headers['x-device-fingerprint'];
  if (typeof fp === 'string' && fp.trim()) {
    return `anon_${fp.trim()}`;
  }
  return `anon_ip_${clientIp.replace(/[:.]/g, '_')}`;
}

export function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf-8');
  const bufB = Buffer.from(b, 'utf-8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function adminLoginAllowed(clientIp: string): { allowed: boolean; retryAfter: number } {
  const entry = adminFailures.get(clientIp);
  if (!entry) return { allowed: true, retryAfter: 0 };
  if (entry.lockedUntil > Date.now()) {
    return { allowed: false, retryAfter: Math.ceil((entry.lockedUntil - Date.now()) / 1000) };
  }
  return { allowed: true, retryAfter: 0 };
}

export function recordAdminLoginFailure(clientIp: string): void {
  const entry = adminFailures.get(clientIp) || { count: 0, lockedUntil: 0 };
  entry.count += 1;
  if (entry.count >= 5) {
    entry.lockedUntil = Date.now() + 5 * 60 * 1000;
  }
  adminFailures.set(clientIp, entry);
}

export function clearAdminLoginFailures(clientIp: string): void {
  adminFailures.delete(clientIp);
}

export function isAdminPasswordConfigured(): boolean {
  return Boolean(ADMIN_PASSWORD || store.getAdminPasswordHash());
}

export function bootstrapAdminPassword(password: string): { ok: boolean; status?: number; message?: string } {
  if (ADMIN_PASSWORD || store.getAdminPasswordHash()) {
    return { ok: false, status: 409, message: 'Admin password is already configured.' };
  }
  if (!password || password.length < 8) {
    return { ok: false, status: 400, message: 'Admin password must be at least 8 characters.' };
  }
  if (isWeakPassword(password)) {
    return { ok: false, status: 400, message: 'Please choose a stronger admin password.' };
  }
  const hash = bcrypt.hashSync(password, 10);
  const saved = store.setAdminPasswordHashOnce(hash);
  if (!saved) {
    return { ok: false, status: 409, message: 'Admin password is already configured.' };
  }
  return { ok: true };
}

export function verifyAdminCredentials(username: string, password: string): boolean {
  const userOk = constantTimeEquals(username.trim().toLowerCase(), ADMIN_USERNAME);
  if (!userOk) return false;
  // process.env.ADMIN_PASSWORD always takes precedence over any claimed fallback hash
  if (ADMIN_PASSWORD) {
    return constantTimeEquals(password, ADMIN_PASSWORD);
  }
  const storedHash = store.getAdminPasswordHash();
  if (!storedHash) return false;
  return bcrypt.compareSync(password, storedHash);
}

export function issueAdminToken(): string {
  const token = `adm_${crypto.randomBytes(24).toString('hex')}`;
  store.saveSession(token, ADMIN_USERNAME, 'admin', 7 * 24 * 60 * 60 * 1000);
  return token;
}

export function requireAdminUser(authHeader?: string): string {
  const token = extractBearer(authHeader);
  if (!token) throw new AuthError(401, 'Admin authentication required.');
  const subject = store.getSessionSubject(token, 'admin');
  if (!subject) throw new AuthError(403, 'Admin session expired or invalid.');
  return subject;
}

function verifyPasswordHash(password: string, storedHash: string): boolean {
  if (!storedHash || storedHash.startsWith('external_auth$')) return false;
  // Support bcrypt ($2a$/$2b$/$2y$)
  if (storedHash.startsWith('$2')) {
    return bcrypt.compareSync(password, storedHash);
  }
  // Support Python PBKDF2 format: pbkdf2_sha256$<iterations>$<salt_hex>$<hash_hex>
  if (storedHash.startsWith('pbkdf2_sha256$')) {
    const parts = storedHash.split('$');
    if (parts.length === 4) {
      const iterations = parseInt(parts[1], 10);
      const salt = parts[2];
      const expectedHex = parts[3];
      if (Number.isFinite(iterations) && salt && expectedHex) {
        const derived = crypto.pbkdf2Sync(password, salt, iterations, 32, 'sha256').toString('hex');
        return constantTimeEquals(derived, expectedHex);
      }
    }
  }
  return false;
}

export async function registerUserAccount(
  name: string,
  email: string,
  password: string
): Promise<{ ok: boolean; status?: number; message?: string; user?: UserRecord }> {
  const cleanEmail = email.trim().toLowerCase();
  const domainCheck = await verifyRealEmailDomain(cleanEmail);
  if (!domainCheck.valid) {
    return { ok: false, status: 400, message: domainCheck.reason };
  }
  if (isWeakPassword(password)) {
    return {
      ok: false,
      status: 400,
      message: 'Please choose a stronger password (avoid common passwords like 123456 or password).',
    };
  }

  const existingCloud = await cloudGetUser(cleanEmail);
  const existingLocal = store.getUser(cleanEmail);
  if (existingCloud || existingLocal) {
    return { ok: false, status: 409, message: 'Email already registered. Please sign in.' };
  }

  const authClient = getAuthClient();
  let externalId = generateUserUid(cleanEmail);

  if (authClient) {
    const { data, error } = await authClient.auth.signUp({
      email: cleanEmail,
      password,
      options: {
        data: { full_name: name.trim() || cleanEmail.split('@')[0] },
      },
    });
    if (error) {
      const msg = error.message || 'Registration failed.';
      if (/already registered|already exists/i.test(msg)) {
        return { ok: false, status: 409, message: 'Email already registered. Please sign in.' };
      }
      return { ok: false, status: 400, message: msg };
    }
    if (data.user?.id) {
      externalId = data.user.id;
    }
  }

  const user: UserRecord = {
    id: externalId,
    name: name.trim() || cleanEmail.split('@')[0],
    full_name: name.trim() || cleanEmail.split('@')[0],
    email: cleanEmail,
    password_hash: bcrypt.hashSync(password, 10),
    approved: false,
    approval_requested: true,
    daily_limit: 200,
    role: cleanEmail === PRIMARY_ADMIN_EMAIL ? 'admin' : 'user',
    created_at: new Date().toISOString(),
  };

  store.createUser(user);
  await cloudUpsertUser(user);
  return { ok: true, user };
}

export async function loginUserAccount(
  email: string,
  password: string
): Promise<{ ok: boolean; status?: number; message?: string; token?: string; user?: UserRecord }> {
  const cleanEmail = email.trim().toLowerCase();
  if (!cleanEmail || !password) {
    return { ok: false, status: 401, message: 'Invalid email or password.' };
  }

  const domainCheck = await verifyRealEmailDomain(cleanEmail);
  if (!domainCheck.valid) {
    return { ok: false, status: 401, message: 'Invalid email or password.' };
  }

  const authClient = getAuthClient();
  let cloudUser = await cloudGetUser(cleanEmail);
  let localUser = store.getUser(cleanEmail);
  let verifiedViaSupabaseAuth = false;
  let supabaseAccessToken: string | null = null;

  if (authClient) {
    const { data, error } = await authClient.auth.signInWithPassword({
      email: cleanEmail,
      password,
    });
    if (error) {
      if (/email not confirmed/i.test(error.message)) {
        return {
          ok: false,
          status: 403,
          message: 'Email not verified. Please check your inbox and confirm your email address before signing in.',
        };
      }
      // Fall through only if user already exists with a verified hash in app_users (legacy migration)
    } else if (data.user && data.session) {
      verifiedViaSupabaseAuth = true;
      supabaseAccessToken = data.session.access_token;
      if (!cloudUser && !localUser) {
        const metaName = String(data.user.user_metadata?.full_name || cleanEmail.split('@')[0]);
        const newUser: UserRecord = {
          id: data.user.id,
          name: metaName,
          full_name: metaName,
          email: cleanEmail,
          password_hash: bcrypt.hashSync(password, 10),
          approved: false,
          approval_requested: true,
          daily_limit: 200,
          role: cleanEmail === PRIMARY_ADMIN_EMAIL ? 'admin' : 'user',
          created_at: new Date().toISOString(),
        };
        store.createUser(newUser);
        await cloudUpsertUser(newUser);
        cloudUser = newUser;
      }
    }
  }

  const user = cloudUser || localUser;
  if (!user) {
    return { ok: false, status: 401, message: 'Invalid email or password.' };
  }

  if (!verifiedViaSupabaseAuth) {
    const hashOk = verifyPasswordHash(password, user.password_hash);
    if (!hashOk) {
      return { ok: false, status: 401, message: 'Invalid email or password.' };
    }
  }

  // Keep local mirror synchronized with cloud approval/limit state
  if (cloudUser) {
    if (!localUser) {
      store.createUser(cloudUser);
    } else {
      store.updateUser(cleanEmail, {
        approved: cloudUser.approved,
        daily_limit: cloudUser.daily_limit,
        approval_requested: cloudUser.approval_requested,
      });
    }
  }

  const token = supabaseAccessToken || `loc_${crypto.randomBytes(24).toString('hex')}`;
  store.saveSession(token, cleanEmail, 'user', 30 * 24 * 60 * 60 * 1000);
  return { ok: true, token, user: cloudUser || user };
}

export interface AuthUserContext {
  id: string;
  user_uid: string;
  email: string;
  full_name: string;
  role: string;
  approved: boolean;
  daily_limit: number;
}

export async function getCurrentUserOptional(authHeader?: string): Promise<AuthUserContext | null> {
  const token = extractBearer(authHeader);
  if (!token) return null;

  let email = store.getSessionSubject(token, 'user');

  // If not in local session map (e.g., after server restart), verify Supabase JWT directly!
  if (!email && !token.startsWith('loc_') && !token.startsWith('adm_')) {
    const sb = getServiceClient() || getAuthClient();
    if (sb) {
      try {
        const { data, error } = await sb.auth.getUser(token);
        if (!error && data.user?.email) {
          email = data.user.email.trim().toLowerCase();
          store.saveSession(token, email, 'user', 24 * 60 * 60 * 1000);
        }
      } catch {
        // invalid token
      }
    }
  }

  if (!email) return null;

  const cloudUser = await cloudGetUser(email);
  const localUser = store.getUser(email);
  const user = cloudUser || localUser;
  if (!user) return null;

  if (cloudUser && localUser) {
    store.updateUser(email, {
      approved: cloudUser.approved,
      daily_limit: cloudUser.daily_limit,
      approval_requested: cloudUser.approval_requested,
    });
  }

  return {
    id: user.id,
    user_uid: user.id,
    email: user.email,
    full_name: user.full_name || user.name,
    role: user.role,
    approved: Boolean(user.approved),
    daily_limit: Number(user.daily_limit || 200),
  };
}

export function publicUser(user: UserRecord): Omit<UserRecord, 'password_hash'> {
  const { password_hash: _ignored, ...rest } = user;
  return rest;
}

function extractBearer(header?: string): string | null {
  if (!header) return null;
  const trimmed = header.trim();
  const token = trimmed.toLowerCase().startsWith('bearer ') ? trimmed.slice(7).trim() : trimmed;
  if (!token || token === 'null' || token === 'undefined') return null;
  return token;
}

export class AuthError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
