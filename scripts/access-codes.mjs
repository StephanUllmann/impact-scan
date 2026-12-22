import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { run, withProduction } from './production.mjs';

const USAGE = `Zugangscodes verwalten (immer mit --local oder --remote):
  pnpm codes create <Name> --remote     Neuer Code für ein Jahr, legt neue Personen als Freund an
  pnpm codes list --remote              Personen und Codes anzeigen
  pnpm codes revoke <Kennung> --remote  Code sofort sperren`;

const quote = (text) => `'${text.replaceAll("'", "''")}'`;

function createCode(execute, name, now) {
  const code = randomBytes(16).toString('hex');
  const hash = createHash('sha256').update(code).digest('hex');
  const expires = new Date(now);
  expires.setUTCFullYear(expires.getUTCFullYear() + 1);
  const newId = randomUUID();
  // The database only ever sees the hash. Names are unique, so a known person keeps their id.
  const results = execute(
    `INSERT INTO users (id, name, role) VALUES ('${newId}', ${quote(name)}, 'friend') ON CONFLICT (name) DO NOTHING;
     INSERT INTO access_codes (code_hash, user_id, created_at, expires_at)
       SELECT '${hash}', id, '${now.toISOString()}', '${expires.toISOString()}' FROM users WHERE name = ${quote(name)};
     SELECT u.id, u.name, u.role FROM access_codes c JOIN users u ON u.id = c.user_id WHERE c.code_hash = '${hash}'`
  );
  const [user] = results.at(-1).results;
  if (!user) throw new Error('Der Code wurde nicht gespeichert.');
  console.log(
    `${user.id === newId ? 'Neue Person' : 'Neuer Code für vorhandene Person'}: ${user.name} (${user.role})
Zugangscode: ${code}
Kennung: ${hash.slice(0, 12)}, gültig bis ${expires.toISOString().slice(0, 10)}
Der Code wird nur jetzt angezeigt. Frühere Codes der Person gelten weiter, bis du sie sperrst.`
  );
}

function listCodes(execute, now) {
  const [{ results }] = execute(
    `SELECT u.name, u.role, substr(c.code_hash, 1, 12) AS id, c.expires_at, c.revoked_at
     FROM users u LEFT JOIN access_codes c ON c.user_id = u.id ORDER BY u.name, c.created_at`
  );
  console.table(
    results.map((row) => ({
      Name: row.name,
      Rolle: row.role,
      Kennung: row.id ?? '–',
      'Gültig bis': row.expires_at?.slice(0, 10) ?? '–',
      Status: !row.id
        ? 'kein Code'
        : row.revoked_at
          ? 'gesperrt'
          : row.expires_at <= now.toISOString()
            ? 'abgelaufen'
            : 'gültig',
    }))
  );
}

function revokeCode(execute, id, now) {
  const [{ results }] = execute(
    `UPDATE access_codes SET revoked_at = '${now.toISOString()}'
     WHERE substr(code_hash, 1, 12) = '${id}' AND revoked_at IS NULL RETURNING code_hash`
  );
  if (!results.length) throw new Error('Kein aktiver Code mit dieser Kennung.');
  console.log(`Code ${id} ist gesperrt.`);
}

export async function accessCodes(args, { dir, command = run, now = new Date() } = {}) {
  const targets = args.filter((arg) => arg === '--local' || arg === '--remote');
  const [action, value, ...rest] = args.filter((arg) => !targets.includes(arg));
  const name = value?.trim();
  const valid = {
    create: () => name && name.length <= 60 && !name.startsWith('-') && !/\p{Cc}/u.test(name),
    list: () => value === undefined,
    revoke: () => /^[a-f0-9]{12}$/.test(value ?? ''),
  };
  if (targets.length !== 1 || rest.length || !Object.hasOwn(valid, action) || !valid[action]())
    throw new Error(USAGE);

  const manage = (execute) => {
    if (action === 'create') createCode(execute, name, now);
    else if (action === 'list') listCodes(execute, now);
    else revokeCode(execute, value, now);
  };
  const query = (sql) => ['d1', 'execute', 'DB', targets[0], '--json', '--command', sql];
  if (targets[0] === '--local') return manage((sql) => command(['wrangler', ...query(sql)]));
  await withProduction({ dir, command }, ({ wrangler, checkRemote }) => {
    checkRemote();
    manage((sql) => wrangler(...query(sql)));
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  accessCodes(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
