import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { production } from './production.mjs';

const settings = {
  accountId: '1'.repeat(32),
  databaseId: '11223344-5566-7788-99aa-bbccddeeff00',
};
// Files written before the app had its own login still contain these keys.
const oldSettings = {
  ...settings,
  CF_ACCESS_TEAM_DOMAIN: 'myteam.cloudflareaccess.com',
  CF_ACCESS_AUD: 'a'.repeat(64),
};

function fixture(t) {
  t.mock.method(console, 'log', () => {});
  const dir = mkdtempSync(join(tmpdir(), 'impact-deploy-'));
  const path = join(dir, 'production.local.json');
  const account = process.env.CLOUDFLARE_ACCOUNT_ID;
  delete process.env.CLOUDFLARE_ACCOUNT_ID;
  t.after(() => {
    if (account !== undefined) process.env.CLOUDFLARE_ACCOUNT_ID = account;
    rmSync(dir, { recursive: true, force: true });
  });
  const calls = [];
  const paths = [];
  const state = {
    databases: [{ name: 'impact-scan-db', uuid: settings.databaseId }],
    counts: { products: 0, checks: 0, snapshots: 0 },
    save: (values = settings) => writeFileSync(path, JSON.stringify(values)),
    load: () => JSON.parse(readFileSync(path, 'utf8')),
    files: () => readdirSync(dir),
    calls,
    paths,
    exec: (...args) => production(args, { dir, command, request }),
  };
  function command(args, accountId) {
    const index = args.indexOf('--config');
    if (index >= 0) {
      state.config = JSON.parse(readFileSync(args[index + 1], 'utf8'));
      assert.equal(accountId, settings.accountId);
    }
    const call = (index >= 0 ? args.slice(0, index) : args).join(' ');
    calls.push(call);
    if (call === state.fail) throw new Error('test failure');
    if (call === 'wrangler whoami --json') return { accounts: [{ id: settings.accountId }] };
    if (call === 'wrangler d1 list --json') return state.databases;
    if (call.startsWith('wrangler d1 create '))
      state.databases.push({ name: 'impact-scan-db', uuid: settings.databaseId });
    if (call === 'wrangler auth token --json') return { token: 'test-secret' };
    if (call.includes('--command')) return [{ results: [state.counts] }];
  }
  async function request(url, options) {
    const { origin, pathname } = new URL(url);
    if (origin === 'https://api.cloudflare.com') {
      assert.equal(options.headers.Authorization, 'Bearer test-secret');
      assert.equal(options.redirect, 'error');
      return Response.json({ result: { subdomain: 'account' } });
    }
    assert.equal(origin, 'https://impact-scan.account.workers.dev');
    assert.equal(options.redirect, 'manual');
    assert.equal(new Headers(options.headers).has('Authorization'), false);
    paths.push(pathname);
    if (state.appLoginPath === pathname) return new Response('', { status: 401 });
    if (state.publicPath === pathname) return new Response('public');
    return state.redirect ? Response.redirect(state.redirect) : new Response('', { status: 401 });
  }
  return state;
}

test('setup creates a missing EU database once and preserves edited settings', async (t) => {
  const f = fixture(t);
  f.databases = [];
  await f.exec('setup:production');
  assert.deepEqual(f.load(), settings);
  f.save(oldSettings);
  await f.exec('setup:production');
  assert.deepEqual(f.load(), oldSettings);
  assert.deepEqual(
    f.calls.filter((c) => c.includes('d1 create')),
    ['wrangler d1 create impact-scan-db --jurisdiction eu --update-config=false']
  );
});

test('missing settings, invalid account, local DB and unknown flags stop before any command', async (t) => {
  const f = fixture(t);
  await assert.rejects(f.exec('deploy'), /setup:production/);
  for (const changes of [
    { accountId: '' },
    { databaseId: '00000000-0000-0000-0000-000000000000' },
  ]) {
    f.save({ ...settings, ...changes });
    await assert.rejects(f.exec('deploy'), /Cloudflare-Konto|D1/);
  }
  f.save();
  await assert.rejects(f.exec('deploy', '--dryrun'), /Option/);
  assert.deepEqual(f.calls, []);
});

test('dry run builds with production bindings and never contacts the account', async (t) => {
  const f = fixture(t);
  f.save({ ...oldSettings, ALLOW_DEV_AUTH: 'true', name: 'other' });
  await f.exec('deploy', '--dry-run');
  assert.deepEqual(f.calls, [
    'run test',
    'run typecheck',
    'run build',
    'wrangler deploy --dry-run',
  ]);
  assert.equal(f.config.name, 'impact-scan');
  assert.equal(f.config.vars.ALLOW_DEV_AUTH, 'false');
  assert.ok(!Object.keys(f.config.vars).some((key) => key.startsWith('CF_ACCESS')));
  assert.equal(f.config.d1_databases[0].database_id, settings.databaseId);
  assert.equal(f.config.preview_urls, false);
  assert.deepEqual(f.files(), ['production.local.json']);
});

test('an account mismatch stops before remote writes', async (t) => {
  const f = Object.assign(fixture(t), { databases: [] });
  f.save();
  await assert.rejects(f.exec('deploy'), /D1-ID/);
  assert.ok(!f.calls.some((c) => c.includes('--remote') || c === 'wrangler deploy'));
  assert.deepEqual(f.files(), ['production.local.json']);
});

test('deploy and check accept the app login or Access in front, and report an open route', async (t) => {
  const access = 'https://myteam.cloudflareaccess.com/cdn-cgi/access/login/impact-scan';
  for (const action of ['deploy', 'deploy:check']) {
    for (const redirect of [undefined, access]) {
      const f = Object.assign(fixture(t), { redirect });
      f.save(oldSettings);
      await f.exec(action);
      assert.deepEqual(f.paths, ['/api/snapshot/meta', '/api/decisions']);
    }
    for (const changes of [
      { publicPath: '/api/decisions' },
      { redirect: 'https://example.com/cdn-cgi/access/login/impact-scan' },
      { redirect: 'https://impact-scan.account.workers.dev/' },
    ]) {
      const f = Object.assign(fixture(t), changes);
      f.save();
      await assert.rejects(f.exec(action), /nicht abgewiesen/);
      assert.deepEqual(f.files(), ['production.local.json']);
    }
  }
});

test('reports partial Access coverage and warns if the Worker was already published', async (t) => {
  for (const action of ['deploy', 'deploy:check']) {
    const f = fixture(t);
    f.save();
    f.redirect = 'https://myteam.cloudflareaccess.com/cdn-cgi/access/login/impact-scan';
    f.appLoginPath = '/api/decisions';
    await assert.rejects(f.exec(action), (err) => {
      assert.match(err.message, /Uneinheitlicher Zugriffsschutz/);
      assert.equal(err.message.includes('bereits veröffentlicht'), action === 'deploy');
      return true;
    });
  }
});

test('deployment stops on failed checks or migrations and never imports sample data', async (t) => {
  const migrations = 'wrangler d1 migrations apply DB --remote -y';
  for (const fail of ['run test', migrations, 'wrangler deploy', null]) {
    const f = fixture(t);
    f.save();
    f.fail = fail;
    if (fail) {
      await assert.rejects(f.exec('deploy'), /test failure/);
      assert.equal(f.calls.at(-1), fail);
    } else {
      await f.exec('deploy');
      // The login check runs against the version that was just published.
      assert.deepEqual(f.calls.slice(-3), [
        migrations,
        'wrangler deploy',
        'wrangler auth token --json',
      ]);
    }
    assert.ok(!f.calls.some((c) => c.includes('--file')));
  }
});

test('check is read-only and remote seed is restricted to an empty catalog', async (t) => {
  const f = fixture(t);
  f.save();
  await f.exec('deploy:check');
  assert.match(f.calls.at(-1), /--command SELECT/);
  f.counts.checks = 1;
  await assert.rejects(f.exec('db:seed:remote'), /leerem Katalog/);
  f.counts.checks = 0;
  await f.exec('db:seed:remote');
  assert.deepEqual(
    f.calls.filter((c) => c.includes('--file')),
    ['wrangler d1 execute DB --remote --file=./seeds/0001_products.sql -y']
  );
});
