import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import type {
  ConfirmScanObservationResponse,
  LookupResponse,
  PersonalDecision,
  ScanJobResponse,
} from '@impact-scan/shared';
import { createApp } from '../src/app.js';
import { FIXED_NOW, LOCAL_SEEDS, makeEnv, MIGRATIONS } from './helpers/research.js';
import { createTestD1 } from './helpers/sqliteD1.js';

const GTIN = '2000000000107';
const DECISION = `/api/decisions/override-product-${GTIN}`;
const COOKIE = '__Host-impact-scan-code';

async function setup() {
  const db = createTestD1([...MIGRATIONS, ...LOCAL_SEEDS]);
  await db.exec("INSERT INTO users(id, name, role) VALUES ('friend', 'Testperson', 'friend')");
  const addCode = (code: string, userId: string, expiresAt = '2027-12-20T12:00:00.000Z') =>
    db
      .prepare('INSERT INTO access_codes VALUES (?, ?, ?, ?, NULL)')
      .bind(
        createHash('sha256').update(code).digest('hex'),
        userId,
        '2026-12-20T12:00:00.000Z',
        expiresAt
      )
      .run();
  await addCode('admin-code', 'admin');
  await addCode('friend-code', 'friend');
  const app = createApp({
    now: () => FIXED_NOW,
    fetchFn: async () => Response.json({}, { status: 404 }),
  });
  const env = makeEnv(db, { ALLOW_DEV_AUTH: 'false' });
  const send = (
    code: string | null,
    path: string,
    method = 'GET',
    body?: unknown,
    headers: Record<string, string> = {}
  ) =>
    app.request(
      path,
      {
        method,
        headers: {
          'Content-Type': 'application/json',
          ...(code ? { Cookie: `${COOKIE}=${code}` } : {}),
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
      env
    );
  const login = (code: unknown, deviceUserId: string | null = null) =>
    send(null, '/api/login', 'POST', { code, deviceUserId });
  return { db, addCode, send, login };
}

const override = (overrideStatus: string, note: string) => ({
  targetType: 'product',
  targetId: GTIN,
  decisionKind: 'override_status',
  overrideStatus,
  note,
});

it('signs in with a valid code and rejects missing, wrong, expired and revoked codes', async () => {
  const { db, addCode, send, login } = await setup();
  await addCode('expired-code', 'friend', FIXED_NOW.toISOString());
  await addCode('revoked-code', 'friend');
  const revoke = (code: string) =>
    db
      .prepare('UPDATE access_codes SET revoked_at = ? WHERE code_hash = ?')
      .bind(FIXED_NOW.toISOString(), createHash('sha256').update(code).digest('hex'))
      .run();
  await revoke('revoked-code');

  const ok = await login(' friend-code ');
  expect(ok.status).toBe(200);
  expect(await ok.json()).toEqual({ user: { id: 'friend', role: 'friend' }, signedIn: true });
  const cookie = ok.headers.get('Set-Cookie')!;
  expect(cookie).toContain(`${COOKIE}=friend-code;`);
  for (const attribute of ['HttpOnly', 'Secure', 'SameSite=Strict', 'Path=/'])
    expect(cookie).toContain(attribute);
  expect(cookie).toContain('Expires=Mon, 20 Dec 2027 12:00:00 GMT');
  expect(await (await send('friend-code', '/api/me')).json()).toEqual({
    id: 'friend',
    role: 'friend',
  });

  for (const code of ['wrong-code', 'expired-code', 'revoked-code', '', undefined]) {
    const rejected = await login(code);
    expect(rejected.status, String(code)).toBe(401);
    expect(rejected.headers.get('Set-Cookie')).toBeNull();
    expect((await send(code ?? null, '/api/snapshot/meta')).status, String(code)).toBe(401);
  }

  // A revocation takes effect on the next request, on every device.
  await revoke('friend-code');
  expect((await send('friend-code', '/api/me')).status).toBe(401);
  expect((await send('admin-code', '/api/me')).status).toBe(200);
});

it('limits the development login to loopback hosts even if the flag is misconfigured', async () => {
  const { db } = await setup();
  const app = createApp();
  const env = makeEnv(db, { ALLOW_DEV_AUTH: 'true' });
  for (const host of ['localhost', '127.0.0.1', '[::1]']) {
    const response = await app.request(`http://${host}:8787/api/me`, {}, env);
    expect(await response.json()).toEqual({ id: 'admin', role: 'admin' });
  }
  const remote = await app.request('https://impact-scan.example.test/api/me', {}, env);
  expect(remote.status).toBe(401);
});

it('keeps only health and login public, and refuses a login form posted by another site', async () => {
  const { send } = await setup();
  expect((await send(null, '/api/health')).status).toBe(200);
  expect((await send(null, '/api/login')).headers.get('Location')).toBe('/');
  for (const path of ['/api/me', '/api/snapshot', '/api/decisions', '/api/ai/usage', '/api/x'])
    expect((await send(null, path)).status, path).toBe(401);
  const forged = await send(
    null,
    '/api/login',
    'POST',
    { code: 'friend-code', deviceUserId: null },
    { 'Content-Type': 'text/plain', Origin: 'https://other.example' }
  );
  expect(forged.status).toBe(403);
});

it('does not sign in another person before the device is cleared, and binds requests to a person', async () => {
  const { login, send } = await setup();
  const other = await login('friend-code', 'admin');
  expect(await other.json()).toEqual({
    user: { id: 'friend', role: 'friend' },
    signedIn: false,
  });
  expect(other.headers.get('Set-Cookie')).toBeNull();
  expect((await login('friend-code', 'friend')).headers.get('Set-Cookie')).toContain(COOKIE);

  const late = await send('friend-code', DECISION, 'PUT', override('avoid', 'spät'), {
    'X-Impact-Scan-User': 'admin',
  });
  expect(late.status).toBe(401);
  expect(await (await send('friend-code', '/api/decisions')).json()).toEqual({ decisions: [] });
});

it('refuses every admin route to friends', async () => {
  const { send } = await setup();
  const routes = [
    ['GET', '/api/imports'],
    ['POST', '/api/imports/dip-donations'],
    ['POST', '/api/imports/prtr'],
    ['POST', '/api/imports/incidents'],
    ['POST', '/api/imports/ownership'],
    ['GET', '/api/review/pending'],
    ['POST', '/api/review/statements'],
    ['POST', '/api/research/extract-document'],
    ['POST', '/api/research/actors/actor-1'],
  ] as const;
  for (const [method, path] of routes) {
    const body = method === 'POST' ? {} : undefined;
    const refused = await send('friend-code', path, method, body);
    expect(refused.status, path).toBe(403);
    expect(await refused.json()).toMatchObject({ error: 'forbidden' });
    expect([401, 403], path).not.toContain((await send('admin-code', path, method, body)).status);
  }
});

it('never runs an admin handler for a friend on alternate paths', async () => {
  const { send } = await setup();
  for (const path of ['/api/Imports', '/api/imports/', '/api/%69mports', '/api//imports']) {
    expect([403, 404], path).toContain((await send('friend-code', path)).status);
  }
});

it('keeps decisions with the same id apart in storage and in every evaluation', async () => {
  const { send } = await setup();
  const decisions = async (code: string) =>
    ((await (await send(code, '/api/decisions')).json()) as { decisions: PersonalDecision[] })
      .decisions;
  await send('admin-code', DECISION, 'PUT', override('avoid', 'privat'));
  expect(await decisions('friend-code')).toEqual([]);
  expect((await send('friend-code', DECISION, 'DELETE')).status).toBe(404);
  await send('friend-code', DECISION, 'PUT', override('clear', 'meins'));
  expect(await decisions('admin-code')).toMatchObject([{ overrideStatus: 'avoid' }]);
  expect(await decisions('friend-code')).toMatchObject([{ overrideStatus: 'clear' }]);

  // A shared scan id must not reveal the evaluation of the person who scanned.
  const scan = {
    id: 'shared-scan-0001',
    gtin: GTIN,
    scannedAt: FIXED_NOW.toISOString(),
    readMethod: 'barcode_only',
  };
  const answers = {
    lookup: async (code: string) =>
      ((await (await send(code, `/api/lookup?gtin=${GTIN}`)).json()) as LookupResponse).evaluation,
    scan: async (code: string) =>
      ((await (await send(code, '/api/scans', 'POST', scan)).json()) as ScanJobResponse).evaluation,
    status: async (code: string) =>
      ((await (await send(code, `/api/scans/${scan.id}`)).json()) as ScanJobResponse).evaluation,
    observation: async (code: string) =>
      (
        (await (
          await send(code, `/api/scans/${scan.id}/observation`, 'PATCH', {
            gtin: GTIN,
            action: 'reject',
            readMethod: 'manual_mark',
          })
        ).json()) as ConfirmScanObservationResponse
      ).scan.evaluation,
    statusAfterObservation: async (code: string) => answers.status(code),
    research: async (code: string) =>
      (
        (await (
          await send(code, `/api/research/products/${GTIN}`, 'POST', {})
        ).json()) as LookupResponse
      ).evaluation,
  };
  for (const [name, answer] of Object.entries(answers)) {
    expect((await answer('admin-code'))?.effectiveStatus, name).toBe('avoid');
    const friend = await answer('friend-code');
    expect(friend?.effectiveStatus, name).toBe('clear');
    expect(JSON.stringify(friend), name).not.toContain('privat');
  }

  expect((await send('friend-code', DECISION, 'DELETE')).status).toBe(200);
  expect(await decisions('admin-code')).toHaveLength(1);
});

it('never returns an evaluation stored before decisions had an owner', async () => {
  const { db, send } = await setup();
  await db.exec(`INSERT INTO scan_jobs(id, gtin, scanned_at, status, result_json, created_at, updated_at)
    VALUES ('old-scan', '${GTIN}', '2026-12-01', 'completed', '{"evaluation":{"note":"privat"}}', '2026-12-01', '2026-12-01')`);
  await send('friend-code', DECISION, 'PUT', override('clear', 'meins'));
  for (const response of [
    await send('friend-code', '/api/scans/old-scan'),
    await send('friend-code', '/api/scans', 'POST', {
      id: 'old-scan',
      gtin: GTIN,
      scannedAt: FIXED_NOW.toISOString(),
    }),
  ]) {
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toContain('no-store');
    const result = await response.json();
    expect(result).toMatchObject({ status: 'completed', evaluation: { effectiveStatus: 'clear' } });
    expect(JSON.stringify(result)).not.toContain('privat');
  }
});

it('migrates existing decisions to the admin', async () => {
  const db = createTestD1(MIGRATIONS.slice(0, -1));
  await db.exec(`INSERT INTO personal_decisions VALUES
    ('exclude-donation-1', 'rule', 'r1', 'exclusion_donation', NULL, '{"id":"r1"}', 'eins', '2026-01-01', '2026-01-02'),
    ('override-product-1', 'product', '1', 'override_status', 'avoid', NULL, 'zwei', '2026-02-01', '2026-02-02')`);
  const read = async (columns: string) =>
    (await db.prepare(`SELECT ${columns} FROM personal_decisions ORDER BY id`).all()).results;
  const columns =
    'id, target_type, target_id, decision_kind, override_status, donation_rule_json, note, created_at, updated_at';
  const before = await read(columns);
  await db.exec(readFileSync(MIGRATIONS.at(-1)!, 'utf8'));
  expect(before).toHaveLength(2);
  expect(await read(columns)).toEqual(before);
  expect(await read('user_id')).toEqual([{ user_id: 'admin' }, { user_id: 'admin' }]);
  expect(await db.prepare('SELECT id, role FROM users').all()).toMatchObject({
    results: [{ id: 'admin', role: 'admin' }],
  });
});
