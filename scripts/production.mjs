import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const worker = join(root, 'packages/worker');
const base = JSON.parse(readFileSync(join(worker, 'wrangler.json'), 'utf8'));
const [db] = base.d1_databases;
const settingsFile = 'production.local.json';

export function run(args, accountId) {
  const wrangler = args[0] === 'wrangler';
  const json = args.includes('--json');
  const result = spawnSync('pnpm', wrangler ? ['exec', ...args] : args, {
    cwd: wrangler ? worker : root,
    encoding: 'utf8',
    env: accountId ? { ...process.env, CLOUDFLARE_ACCOUNT_ID: accountId } : process.env,
    stdio: ['inherit', json ? 'pipe' : 'inherit', 'inherit'],
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Fehler bei ${args.slice(0, 3).join(' ')}`);
  if (json) {
    // Never include captured credentials in a JSON parse error.
    try {
      return JSON.parse(result.stdout);
    } catch {
      throw new Error('Ungültige JSON-Antwort von Wrangler.');
    }
  }
}

function checkAccount(accountId) {
  if (
    !/^[a-f0-9]{32}$/.test(accountId) ||
    (process.env.CLOUDFLARE_ACCOUNT_ID && process.env.CLOUDFLARE_ACCOUNT_ID !== accountId)
  ) {
    throw new Error('Cloudflare-Konto prüfen und CLOUDFLARE_ACCOUNT_ID eindeutig setzen.');
  }
}

function checkDatabase(databaseId) {
  if (
    !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(databaseId) ||
    databaseId === db.database_id
  ) {
    throw new Error('Keine gültige D1-ID. Bitte pnpm setup:production ausführen.');
  }
}

function setup(path, command) {
  const existing = existsSync(path) && JSON.parse(readFileSync(path, 'utf8'));
  const { accounts } = command(['wrangler', 'whoami', '--json']);
  const accountId =
    existing.accountId ||
    process.env.CLOUDFLARE_ACCOUNT_ID ||
    (accounts.length === 1 && accounts[0].id);
  checkAccount(accountId);
  if (!accounts.some((account) => account.id === accountId))
    throw new Error('Kein Zugriff auf das gewählte Konto.');
  const findDb = () =>
    command(['wrangler', 'd1', 'list', '--json'], accountId).find(
      (item) => item.name === db.database_name
    );
  let database = findDb();
  if (existing) {
    if (!database || existing.databaseId !== database.uuid)
      throw new Error('Gespeicherte D1-ID passt nicht zum Konto.');
    console.log(`${settingsFile} existiert bereits und bleibt unverändert.`);
    return;
  }
  if (!database) {
    command(
      [
        'wrangler',
        'd1',
        'create',
        db.database_name,
        '--jurisdiction',
        'eu',
        '--update-config=false',
      ],
      accountId
    );
    database = findDb();
  }
  checkDatabase(database?.uuid);
  const settings = { accountId, databaseId: database.uuid };
  writeFileSync(path, JSON.stringify(settings, null, 2) + '\n', { flag: 'wx' });
  console.log(`packages/worker/${settingsFile} angelegt.`);
}

function productionConfig({ accountId, databaseId }) {
  checkAccount(accountId);
  checkDatabase(databaseId);
  return {
    ...base,
    account_id: accountId,
    workers_dev: true,
    preview_urls: false,
    d1_databases: [{ ...db, database_id: databaseId }],
    vars: { ...base.vars, ALLOW_DEV_AUTH: 'false' },
  };
}

async function checkLogin(config, command, request) {
  // Resolve the target from the same account used for migrations and deployment.
  const { token } = command(['wrangler', 'auth', 'token', '--json'], config.account_id);
  if (!token) throw new Error('Bitte mit Wrangler anmelden.');
  const response = await request(
    `https://api.cloudflare.com/client/v4/accounts/${config.account_id}/workers/subdomain`,
    {
      headers: { Authorization: `Bearer ${token}` },
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    }
  );
  const subdomain = response.ok && (await response.json()).result?.subdomain;
  if (!subdomain || !/^[a-z0-9-]+$/.test(subdomain))
    throw new Error('workers.dev-Subdomain im Cloudflare-Konto prüfen.');
  const origin = `https://${config.name}.${subdomain}.workers.dev`;
  let guard;
  for (const path of ['/api/snapshot/meta', '/api/decisions']) {
    const result = await request(origin + path, {
      headers: { Accept: 'text/html' },
      redirect: 'manual',
      signal: AbortSignal.timeout(15000),
    });
    const location = new URL(result.headers.get('location') || '/', origin);
    const access =
      [302, 303, 307].includes(result.status) &&
      location.hostname.endsWith('.cloudflareaccess.com') &&
      location.pathname.startsWith('/cdn-cgi/access/login/');
    if (!access && result.status !== 401) {
      throw new Error(
        `Anonyme Anfrage an ${origin}${path} wurde nicht abgewiesen (HTTP ${result.status}).`
      );
    }
    const currentGuard = access ? 'das vorgeschaltete Cloudflare Access' : 'den Login der App';
    if (guard && guard !== currentGuard) {
      throw new Error(
        'Uneinheitlicher Zugriffsschutz. Bitte die Access-Regeln für beide API-Pfade prüfen.'
      );
    }
    guard = currentGuard;
  }
  console.log(`${origin} weist anonyme Anfragen durch ${guard} ab.`);
}

/** Runs `work` with a Wrangler that is bound to the checked production account and database. */
export async function withProduction({ dir = worker, command = run }, work) {
  const path = join(dir, settingsFile);
  if (!existsSync(path)) throw new Error('Bitte zuerst pnpm setup:production ausführen.');
  const config = productionConfig(JSON.parse(readFileSync(path, 'utf8')));
  const file = join(dir, `wrangler.production-${randomUUID()}.json`);
  writeFileSync(file, JSON.stringify(config), { flag: 'wx' });
  try {
    const wrangler = (...args) =>
      command(['wrangler', ...args, '--config', file], config.account_id);
    const checkRemote = () => {
      const database = wrangler('d1', 'list', '--json').find(
        (row) => row.name === db.database_name
      );
      if (database?.uuid !== config.d1_databases[0].database_id)
        throw new Error('D1-ID oder Konto stimmt nicht.');
    };
    return await work({ config, wrangler, checkRemote });
  } finally {
    unlinkSync(file);
  }
}

export async function production(args, { dir = worker, command = run, request = fetch } = {}) {
  const [action, flag] = args;
  const dryRun = action === 'deploy' && flag === '--dry-run';
  if (
    !['setup:production', 'db:seed:remote', 'deploy', 'deploy:check'].includes(action) ||
    args.length > (dryRun ? 2 : 1)
  )
    throw new Error('Unbekannter Produktionsbefehl oder Option.');
  if (action === 'setup:production') return setup(join(dir, settingsFile), command);
  await withProduction({ dir, command }, async ({ config, wrangler, checkRemote }) => {
    if (action === 'deploy') {
      for (const script of ['test', 'typecheck', 'build']) command(['run', script]);
    }
    if (dryRun) return wrangler('deploy', '--dry-run');
    checkRemote();
    if (action === 'deploy') {
      wrangler('d1', 'migrations', 'apply', db.binding, '--remote', '-y');
      wrangler('deploy');
      try {
        await checkLogin(config, command, request);
      } catch (error) {
        throw new Error(
          `Worker bereits veröffentlicht! Prüfung des Zugriffsschutzes fehlgeschlagen. ${error.message}`,
          { cause: error }
        );
      }
      return;
    }
    await checkLogin(config, command, request);
    const [result] = wrangler(
      'd1',
      'execute',
      db.binding,
      '--remote',
      '--json',
      '--command',
      'SELECT (SELECT COUNT(*) FROM products) AS products, (SELECT COUNT(*) FROM catalog_checks) AS checks, (SELECT COUNT(*) FROM snapshot_meta) AS snapshots'
    );
    const { products, checks, snapshots } = result.results[0];
    if (action === 'deploy:check') {
      console.log(`D1 erreichbar, ${products} Produkte und ${checks} Katalogprüfungen.`);
      return;
    }
    if (products !== 0 || checks !== 0 || snapshots !== 0)
      throw new Error('Import nur bei leerem Katalog möglich.');
    wrangler('d1', 'execute', db.binding, '--remote', '--file=./seeds/0001_products.sql', '-y');
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  production(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
