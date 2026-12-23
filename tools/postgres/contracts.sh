#!/usr/bin/env bash
set -euo pipefail
lab=$1
PG_CONTRACT_URL="postgresql://pgtest:$(cat "$lab/password")@localhost:5467/postgres?host=${lab//\//%2F}%2Fsocket&sslmode=disable"
export PG_CONTRACT_URL STORAGE_PG_CONTRACT_REQUIRED=1
node --input-type=module - "$2" <<'JS'
import assert from 'node:assert/strict';
import pg from 'pg';
const client = new pg.Client({ connectionString: process.env.PG_CONTRACT_URL });
await client.connect();
try {
  const { rows } = await client.query(`
    SELECT datcollate, datctype, current_setting('data_checksums') AS checksums,
           current_setting('listen_addresses') AS listens, inet_server_addr() AS tcp,
           'École' ILIKE 'é%' AS accent, 'Москва' ILIKE 'моск%' AS russian,
           (SELECT bool_and(auth_method = 'scram-sha-256')
              FROM pg_hba_file_rules WHERE type = 'local') AS scram
    FROM pg_database WHERE datname = current_database()`);
  assert.deepEqual(rows, [{ datcollate: 'C', datctype: process.argv[2], checksums: 'on',
    listens: '', tcp: null, accent: true, russian: true, scram: true }]);
  // remove-euc-tw-big5.patch: a distinct catalog version, no dangling references,
  // and the UTF8 conversions for both encodings still work in each direction.
  const { rows: catalog } = await client.query(`
    SELECT catalog_version_no AS version,
      (SELECT count(*)::int FROM pg_conversion c LEFT JOIN pg_proc p ON p.oid = c.conproc
        WHERE p.oid IS NULL) AS dangling,
      (SELECT count(*)::int FROM pg_conversion
        WHERE ARRAY[conforencoding, contoencoding] <@ ARRAY[pg_char_to_encoding('BIG5'),
          pg_char_to_encoding('EUC_TW'), pg_char_to_encoding('MULE_INTERNAL')]) AS direct,
      encode(convert_to('中文', 'BIG5'), 'hex') AS big5,
      convert_from('\\xa4a4a4e5', 'BIG5') AS from_big5,
      encode(convert_to('中文', 'EUC_TW'), 'hex') AS euc_tw,
      convert_from('\\xc4e3c5c6', 'EUC_TW') AS from_euc_tw
    FROM pg_control_system()`);
  assert.deepEqual(catalog, [{ version: 202307079, dangling: 0, direct: 0,
    big5: 'a4a4a4e5', from_big5: '中文', euc_tw: 'c4e3c5c6', from_euc_tw: '中文' }]);
  // The validator loads the library and resolves the symbol of every C function.
  const { rows: [{ validated }] } = await client.query(`
    SELECT count(fmgr_c_validator(p.oid))::int AS validated
    FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang WHERE l.lanname = 'c'`);
  assert(validated > 0);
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
  const result = testResults.find(({ name }) => name.endsWith('/' + suite));
  assert(result?.assertionResults.length && result.assertionResults.every(t => t.status === 'passed'),
    `Missing or skipped contracts: ${suite}`);
}
JS
