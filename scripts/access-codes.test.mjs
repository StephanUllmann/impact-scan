import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { accessCodes } from './access-codes.mjs';

const NOW = new Date('2026-12-20T12:00:00Z');

function fixture(t) {
  const output = [];
  t.mock.method(console, 'log', (text) => output.push(text));
  t.mock.method(console, 'table', (rows) => output.push(rows));
  const db = new DatabaseSync(':memory:');
  for (const file of ['0001_init.sql', '0008_users.sql'])
    db.exec(
      readFileSync(new URL(`../packages/worker/migrations/${file}`, import.meta.url), 'utf8')
    );
  const calls = [];
  const command = (args) => {
    calls.push(args);
    if (args.includes('list')) return [{ name: 'impact-scan-db', uuid: databaseId }];
    return args[args.indexOf('--command') + 1]
      .split(';\n')
      .map((sql) => ({ results: db.prepare(sql).all() }));
  };
  const exec = (...args) => accessCodes(args, { command, now: NOW });
  return { db, calls, output, exec, command };
}
const databaseId = '11223344-5566-7788-99aa-bbccddeeff00';

test('creates a code once, stores only its hash and keeps the person on renewal', async (t) => {
  const f = fixture(t);
  await f.exec('create', "Test O'Person", '--local');
  const code = f.output[0].match(/Zugangscode: ([a-f0-9]{32})\n/)[1];
  assert.match(f.output[0], /Neue Person: Test O'Person \(friend\)/);
  const row = f.db.prepare('SELECT * FROM access_codes').get();
  assert.equal(row.code_hash, createHash('sha256').update(code).digest('hex'));
  assert.equal(row.expires_at, '2027-12-20T12:00:00.000Z');
  assert.ok(!JSON.stringify([f.calls, row]).includes(code));

  await f.exec('create', "test o'person", '--local');
  assert.match(f.output[1], /vorhandene Person/);
  assert.notEqual(f.output[1].match(/Zugangscode: (\S+)/)[1], code);
  await f.exec('create', 'Admin', '--local');
  assert.match(f.output[2], /vorhandene Person: Admin \(admin\)/);
  assert.deepEqual(
    f.db
      .prepare('SELECT COUNT(*) AS codes, COUNT(DISTINCT user_id) AS people FROM access_codes')
      .get(),
    Object.assign(Object.create(null), { codes: 3, people: 2 })
  );
});

test('revokes a single code and lists every state', async (t) => {
  const f = fixture(t);
  await f.exec('create', 'Testperson', '--local');
  await f.exec('create', 'Testperson', '--local');
  const id = f.output[0].match(/Kennung: ([a-f0-9]{12})/)[1];
  await f.exec('revoke', id, '--local');
  await assert.rejects(f.exec('revoke', id, '--local'), /Kein aktiver Code/);
  await f.exec('list', '--local');
  assert.deepEqual(
    f.output
      .at(-1)
      .map((row) => row.Status)
      .toSorted(),
    ['gesperrt', 'gültig', 'kein Code']
  );
});

test('runs remote commands only against the checked production database', async (t) => {
  const f = fixture(t);
  const dir = mkdtempSync(join(tmpdir(), 'impact-codes-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const save = (id) =>
    writeFileSync(
      join(dir, 'production.local.json'),
      JSON.stringify({ accountId: '1'.repeat(32), databaseId: id })
    );
  const exec = () => accessCodes(['list', '--remote'], { dir, command: f.command, now: NOW });
  await assert.rejects(exec(), /setup:production/);
  save('99999999-5566-7788-99aa-bbccddeeff00');
  await assert.rejects(exec(), /D1-ID/);
  assert.ok(!f.calls.some((args) => args.includes('execute')));
  save(databaseId);
  await exec();
  assert.ok(f.calls.at(-1).includes('--remote') && f.calls.at(-1).includes('--config'));
  assert.deepEqual(readdirSync(dir), ['production.local.json']);
});

test('requires an explicit database and valid arguments', async (t) => {
  const f = fixture(t);
  for (const args of [
    [],
    ['list'],
    ['list', '--local', '--remote'],
    ['create', '--local'],
    ['create', '--admin', '--local'],
    ['create', 'Zwei', 'Namen', '--local'],
    ['revoke', "' OR 1=1 --", '--local'],
    ['constructor', '--local'],
  ])
    await assert.rejects(f.exec(...args), /Zugangscodes verwalten/, args.join(' '));
  assert.deepEqual(f.calls, []);
});
