import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { production } from './production.mjs';

const settings = {
  accountId: '1'.repeat(32),
  databaseId: '11223344-5566-7788-99aa-bbccddeeff00',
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
    if (state.publicPath === pathname) return new Response('public');
    const team = state.team ?? settings.CF_ACCESS_TEAM_DOMAIN;
    return Response.redirect(
      `https://${team}/cdn-cgi/access/login/impact-scan.account.workers.dev`
    );
  }
  return state;
}

test('setup creates a missing EU database once and preserves edited settings', async (t) => {
  const f = fixture(t);
  f.databases = [];
  await f.exec('setup:production');
  assert.deepEqual(f.load(), { ...settings, CF_ACCESS_TEAM_DOMAIN: '', CF_ACCESS_AUD: '' });
  f.save();
  await f.exec('setup:production');
  assert.deepEqual(f.load(), settings);
  assert.deepEqual(
    f.calls.filter((c) => c.includes('d1 create')),
    ['wrangler d1 create impact-scan-db --jurisdiction eu --update-config=false']
  );
});

test('missing settings, invalid Access values, local DB and unknown flags stop before any command', async (t) => {
  const f = fixture(t);
  await assert.rejects(f.exec('deploy'), /setup:production/);
  for (const changes of [
    { CF_ACCESS_AUD: '' },
    { CF_ACCESS_TEAM_DOMAIN: 'example.com' },
    { databaseId: '00000000-0000-0000-0000-000000000000' },
  ]) {
    f.save({ ...settings, ...changes });
    await assert.rejects(f.exec('deploy'), /CF_ACCESS|D1/);
  }
  f.save();
  await assert.rejects(f.exec('deploy', '--dryrun'), /Option/);
  assert.deepEqual(f.calls, []);
});

test('dry run builds with production bindings and never contacts the account', async (t) => {
  const f = fixture(t);
  f.save({ ...settings, ALLOW_DEV_AUTH: 'true', name: 'other' });
  await f.exec('deploy', '--dry-run');
  assert.deepEqual(f.calls, [
    'run test',
    'run typecheck',
    'run build',
    'wrangler deploy --dry-run',
  ]);
  assert.equal(f.config.name, 'impact-scan');
  assert.equal(f.config.vars.ALLOW_DEV_AUTH, 'false');
  assert.equal(f.config.vars.CF_ACCESS_AUD, settings.CF_ACCESS_AUD);
  assert.equal(f.config.d1_databases[0].database_id, settings.databaseId);
  assert.equal(f.config.preview_urls, false);
  assert.deepEqual(f.files(), ['production.local.json']);
});

test('account mismatch, exposed API and wrong Access team stop before remote writes', async (t) => {
  for (const changes of [
    { databases: [] },
    { publicPath: '/api/health' },
    { team: 'other.cloudflareaccess.com' },
  ]) {
    const f = Object.assign(fixture(t), changes);
    f.save();
    await assert.rejects(f.exec('deploy'), /D1-ID|Access-Login/);
    assert.ok(!f.calls.some((c) => c.includes('--remote') || c === 'wrangler deploy'));
    assert.deepEqual(f.files(), ['production.local.json']);
  }
});

test('deployment stops on failed checks or migrations and never imports sample data', async (t) => {
  const migrations = 'wrangler d1 migrations apply DB --remote -y';
  for (const fail of ['run test', migrations, null]) {
    const f = fixture(t);
    f.save();
    f.fail = fail;
    if (fail) {
      await assert.rejects(f.exec('deploy'), /test failure/);
      assert.equal(f.calls.at(-1), fail);
    } else {
      await f.exec('deploy');
      assert.deepEqual(f.paths, ['/', '/api/health', '/api/snapshot/meta']);
      assert.deepEqual(f.calls.slice(-2), [migrations, 'wrangler deploy']);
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
