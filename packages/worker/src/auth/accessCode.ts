import type { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { getCookie, setCookie } from 'hono/cookie';
import { csrf } from 'hono/csrf';
import { LoginRequestSchema, type LoginResponse, type User } from '@impact-scan/shared';
import { sha256Hex } from '../services/research/findingMapper.js';
import type { AppEnv } from '../types.js';

const COOKIE = 'impact-scan-code'; // Sent as __Host-impact-scan-code

const ADMIN_PATHS = [
  '/api/imports/*',
  '/api/review/*',
  '/api/research/extract-document',
  '/api/research/actors/*',
];

async function findUser(db: D1Database, code: string, now: Date) {
  const row = await db
    .prepare(
      `SELECT u.id, u.role, c.expires_at FROM access_codes c JOIN users u ON u.id = c.user_id
       WHERE c.code_hash = ? AND c.revoked_at IS NULL AND c.expires_at > ?`
    )
    .bind(await sha256Hex(code, 64), now.toISOString())
    .first<User & { expires_at: string }>();
  return row && { user: { id: row.id, role: row.role }, expires: new Date(row.expires_at) };
}

/** Registers the public login. Every /api route added after this call needs a valid code. */
export function registerAuth(app: Hono<AppEnv>, now: () => Date) {
  // Installed apps from before the change link here, and Access redirects back to it.
  app.get('/api/login', (c) => c.redirect('/'));

  app.post('/api/login', csrf(), bodyLimit({ maxSize: 1024 }), async (c) => {
    const body = LoginRequestSchema.safeParse(await c.req.json().catch(() => null));
    const login = body.success && (await findUser(c.env.DB, body.data.code, now()));
    if (!login) {
      return c.json(
        { error: 'invalid_code', message: 'Der Zugangscode ist falsch, abgelaufen oder gesperrt.' },
        401
      );
    }
    const { code, deviceUserId } = body.data;
    const signedIn = !deviceUserId || deviceUserId === login.user.id;
    if (signedIn) {
      setCookie(c, COOKIE, code, {
        prefix: 'host',
        httpOnly: true,
        secure: true,
        sameSite: 'Strict',
        expires: login.expires,
      });
    }
    return c.json({ user: login.user, signedIn } satisfies LoginResponse);
  });

  app.use('/api/*', async (c, next) => {
    let user: User | undefined;
    if (
      c.env.ALLOW_DEV_AUTH === 'true' &&
      ['localhost', '127.0.0.1', '[::1]'].includes(new URL(c.req.url).hostname)
    ) {
      user = { id: 'admin', role: 'admin' };
    } else {
      const code = getCookie(c, COOKIE, 'host');
      user = code ? (await findUser(c.env.DB, code, now()))?.user : undefined;
    }
    // The cookie can change under a running sync. Its data must not reach the next person.
    const expected = c.req.header('X-Impact-Scan-User');
    if (!user || (expected && expected !== user.id)) {
      return c.json(
        { error: 'login_required', message: 'Bitte mit deinem Zugangscode anmelden.' },
        401
      );
    }
    // A browser can change accounts without changing the URL of a personalized response.
    c.header('Cache-Control', 'private, no-store');
    c.set('user', user);
    await next();
  });

  for (const path of ADMIN_PATHS) {
    app.use(path, async (c, next) => {
      if (c.get('user').role !== 'admin') {
        return c.json({ error: 'forbidden', message: 'Dafür sind Adminrechte nötig.' }, 403);
      }
      await next();
    });
  }

  app.get('/api/me', (c) => c.json(c.get('user')));
}
