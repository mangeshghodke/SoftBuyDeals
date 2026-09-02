import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import { createSession } from '../../lib/session';
import { scryptSync, timingSafeEqual } from 'node:crypto';
import { checkRateLimit, getAccountLockout, recordFailedAttempt, clearAccountLockout } from '../../lib/rate-limit';

const RATE_LIMIT_WINDOW = 15 * 60 * 1000;
const RATE_LIMIT_MAX = 5;
const ACCOUNT_LOCKOUT_MAX = 10;
const ACCOUNT_LOCKOUT_DURATION = 30 * 60 * 1000;

// Scrypt hash of a known-invalid password. Used when the email doesn't match
// the real admin so scrypt still runs (equal-timing), preventing attackers
// from enumerating the admin email via response-time side channel.
const DUMMY_ADMIN_PASSWORD_HASH = 'scrypt:dummy-salt-000000000000:58e5a121753c29454fc1fad4fd1a728d53db408b27238aa71a989e093c5dcae7dfb21506ec80d7feb363559998609c6d83ba711c55e52328d18e4ce8f2dfe79e';

function verifyPassword(password: string, hashEnv: string): boolean {
  const parts = hashEnv.split(':');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, storedHash] = parts;
  const derivedHash = scryptSync(password, salt, 64).toString('hex');
  return timingSafeEqual(Buffer.from(derivedHash), Buffer.from(storedHash));
}

export const POST: APIRoute = async ({ request, cookies, redirect, clientAddress }) => {
  const db = env.DB;
  const ip = clientAddress || request.headers.get('x-forwarded-for') || 'unknown';
  const isJson = request.headers.get('Accept') === 'application/json';

  const limited = await checkRateLimit(db, `login:ip:${ip}`, RATE_LIMIT_MAX, RATE_LIMIT_WINDOW);
  if (limited) {
    if (isJson) {
      return new Response(JSON.stringify({ error: 'Too many attempts. Try again later.' }), {
        status: 429, headers: { 'Content-Type': 'application/json' }
      });
    }
    return new Response(null, {
      status: 429,
      headers: { 'Retry-After': '900' },
    });
  }

  const contentType = request.headers.get('Content-Type') || '';
  let email: string | undefined;
  let password: string | undefined;
  if (contentType.includes('application/json')) {
    const data = await request.json().catch(() => ({})) as Record<string, unknown>;
    email = data.email?.toString();
    password = data.password?.toString();
  } else {
    const formData = await request.formData();
    email = formData.get('email')?.toString();
    password = formData.get('password')?.toString();
  }

  if (!email || !password) {
    if (isJson) {
      return new Response(JSON.stringify({ error: 'Email and password are required' }), {
        status: 400, headers: { 'Content-Type': 'application/json' }
      });
    }
    return redirect('/admin/login/?error=Email and password are required');
  }

  const adminEmail = env.ADMIN_EMAIL as string;
  const adminPasswordHash = env.ADMIN_PASSWORD_HASH as string;
  const secret = env.SESSION_SECRET as string;

  if (!adminEmail || !adminPasswordHash) {
    console.error('ADMIN_EMAIL or ADMIN_PASSWORD_HASH not configured');
    if (isJson) {
      return new Response(JSON.stringify({ error: 'Server configuration error' }), {
        status: 500, headers: { 'Content-Type': 'application/json' }
      });
    }
    return redirect('/admin/login/?error=Server configuration error');
  }

  const isKnownEmail = email === adminEmail;

  const { locked: accountLocked } = isKnownEmail
    ? await getAccountLockout(db, email, ACCOUNT_LOCKOUT_MAX)
    : { locked: false };
  if (accountLocked) {
    if (isJson) {
      return new Response(JSON.stringify({ error: 'Account temporarily locked. Try again later.' }), {
        status: 403, headers: { 'Content-Type': 'application/json' }
      });
    }
    return redirect('/admin/login/?error=Account temporarily locked. Try again later.');
  }

  // Unknown emails run scrypt against a dummy hash so timing stays uniform
  // (no way to tell which email is the admin). Only the real admin email is
  // tracked for account lockout, so bogus emails can't fill the DB.
  const hashToCheck = isKnownEmail ? adminPasswordHash : DUMMY_ADMIN_PASSWORD_HASH;
  const isInvalid = !isKnownEmail || !verifyPassword(password, hashToCheck);

  if (isInvalid) {
    if (isKnownEmail) {
      await recordFailedAttempt(db, email, ACCOUNT_LOCKOUT_MAX, ACCOUNT_LOCKOUT_DURATION);
    }
    if (isJson) {
      return new Response(JSON.stringify({ error: 'Invalid credentials' }), {
        status: 401, headers: { 'Content-Type': 'application/json' }
      });
    }
    return redirect('/admin/login/?error=Invalid credentials');
  }

  await clearAccountLockout(db, email);

  const token = createSession(email, secret);
  cookies.set('session', token, {
    path: '/',
    httpOnly: true,
    secure: import.meta.env.PROD,
    sameSite: 'strict',
    maxAge: 60 * 60 * 24,
  });

  if (isJson) {
    return new Response(JSON.stringify({ success: true }), {
      status: 200, headers: { 'Content-Type': 'application/json' }
    });
  }

  return redirect('/admin/dashboard/');
};
