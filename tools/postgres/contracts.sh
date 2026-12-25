#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "$0")/server.sh"
lab=$1
PG_CONTRACT_URL=$(server_url "$lab" postgres)
export PG_CONTRACT_URL STORAGE_PG_CONTRACT_REQUIRED=1
# The assessment script compares resolved paths, so a short name like RUNNER~1 must not appear.
if [[ -n $windows ]]; then
  TEMP=$(cygpath -l -w /tmp)
  export TEMP TMP=$TEMP
fi
node --input-type=module - "$2" <<'JS'
import assert from 'node:assert/strict';
import pg from 'pg';
const tcp = process.platform === 'win32';
const client = new pg.Client({ connectionString: process.env.PG_CONTRACT_URL });
await client.connect();
try {
  const { rows } = await client.query(`
    SELECT datcollate, datctype, current_setting('data_checksums') AS checksums,
           current_setting('listen_addresses') AS listens, inet_server_addr() AS tcp,
           'École' ILIKE 'é%' AS accent, 'Москва' ILIKE 'моск%' AS russian,
           (SELECT bool_and(auth_method = CASE type WHEN $1 THEN 'scram-sha-256' ELSE 'reject' END)
              FROM pg_hba_file_rules) AS rules
    FROM pg_database WHERE datname = current_database()`, [tcp ? 'host' : 'local']);
  assert.deepEqual(rows, [{ datcollate: 'C', datctype: process.argv[2], checksums: 'on',
    listens: tcp ? '127.0.0.1' : '', tcp: tcp ? '127.0.0.1' : null,
    accent: true, russian: true, rules: true }]);
  // Stock catalogs, so official PostgreSQL 16 servers accept the data directory.
  const { rows: catalog } = await client.query(`
    SELECT catalog_version_no AS version,
      encode(convert_to('中文', 'BIG5'), 'hex') AS big5,
      convert_from('\\xa4a4a4e5', 'BIG5') AS from_big5,
      encode(convert_to('中文', 'EUC_TW'), 'hex') AS euc_tw,
      convert_from('\\xc4e3c5c6', 'EUC_TW') AS from_euc_tw
    FROM pg_control_system()`);
  assert.deepEqual(catalog, [{ version: 202307071,
    big5: 'a4a4a4e5', from_big5: '中文', euc_tw: 'c4e3c5c6', from_euc_tw: '中文' }]);
  // The validator loads the library and resolves the symbol of every C function.
  // Only the module we leave out may be missing, and only for its six functions.
  const { rows: functions } = await client.query(`
    SELECT p.oid, p.proname, p.probin FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang
    WHERE l.lanname = 'c' ORDER BY p.proname`);
  const missing = [];
  for (const { oid, proname, probin } of functions) {
    try {
      await client.query('SELECT fmgr_c_validator($1::oid)', [oid]);
    } catch (error) {
      assert.equal(probin, '$libdir/euc_tw_and_big5', `${proname}: ${error.message}`);
      assert.equal(error.code, '58P01', `${proname}: ${error.message}`);
      missing.push(proname);
    }
  }
  assert.deepEqual(missing, ['big5_to_euc_tw', 'big5_to_mic', 'euc_tw_to_big5', 'euc_tw_to_mic',
    'mic_to_big5', 'mic_to_euc_tw']);
  assert(functions.length > missing.length);
  // Calling one fails that statement. The transaction can roll back to a savepoint.
  await client.query('BEGIN');
  await client.query('CREATE TEMP TABLE kept AS SELECT 1 AS id');
  await client.query('SAVEPOINT before_conversion');
  await assert.rejects(client.query(`SELECT convert('\\xa4a4a4e5', 'BIG5', 'EUC_TW')`),
    { code: '58P01' });
  await client.query('ROLLBACK TO before_conversion');
  await client.query('COMMIT');
  assert.deepEqual((await client.query('SELECT id FROM kept')).rows, [{ id: 1 }]);
} finally {
  await client.end();
}
JS

node scripts/assert-pg-contract-suites.mjs --capture-baseline "$lab/baseline.json"
pnpm --filter @openmaic/storage exec vitest run '.pg.test.ts' --maxWorkers=2 \
  --testTimeout=30000 --hookTimeout=30000 --reporter=default --reporter=json \
  --outputFile.json="$lab/storage.json"
node scripts/assert-pg-contract-suites.mjs "$lab/storage.json" --baseline "$lab/baseline.json"
pnpm exec vitest run --maxWorkers=2 --testTimeout=30000 --hookTimeout=30000 \
  tests/persistence/schema-bootstrap-all.pg.test.ts tests/pbl/v3/runtime.pg.test.ts \
  --reporter=default --reporter=json --outputFile.json="$lab/app.json"
node --input-type=module - "$lab/app.json" <<'JS'
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const { testResults } = JSON.parse(readFileSync(process.argv[2]));
for (const suite of ['schema-bootstrap-all.pg.test.ts', 'pbl/v3/runtime.pg.test.ts']) {
  const tests = testResults.find(({ name }) => name.endsWith('/' + suite))?.assertionResults ?? [];
  const others = tests.filter(({ status }) => status !== 'passed');
  // Two PBL tests need directory handles, which Python on Windows lacks.
  const allowed = process.platform === 'win32' && suite.startsWith('pbl/') ? 2 : 0;
  assert(tests.length && others.length <= allowed && !others.some(t => t.status === 'failed'),
    `Missing or skipped contracts: ${suite}`);
}
JS
