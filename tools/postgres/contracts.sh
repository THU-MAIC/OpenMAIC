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
