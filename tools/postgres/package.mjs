import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, lstatSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { manifest, paths } from './targets.mjs';

const pkg = manifest(`${process.platform}-${process.arch}`);
const source = 'postgresql-16.16';
const hash = (data) => createHash('sha256').update(data).digest('hex');
const read = (file) => readFileSync(join(source, file), 'utf8');
const write = (file, value) => writeFileSync(join('package', file), value);
const json = (file, value) => write(file, JSON.stringify(value, null, 2) + '\n');

// Keep complete upstream grants and disclaimers, including conditional port code.
// Use the release sources, not the build host's installed licenses.
const sections = [];
function notice(label, text) {
  assert(text.trim(), `Missing notice for ${label}`);
  sections.push(`===== ${label} =====\n\n${text.trim()}\n`);
}
notice('PostgreSQL', read('COPYRIGHT'));
notice('Regular expressions', read('src/backend/regex/COPYRIGHT'));
notice('Ryu (Boost Software License)', read('src/common/f2s.c').split('#ifndef FRONTEND')[0]);
// Nine GEQO files carry the Genitor grant. Five more only credit the adaptation.
const genitor = { grants: 0, credits: 0 };
for (const dir of [
  'common',
  'port',
  'backend',
  'include',
  'interfaces/libpq',
  'pl/plpgsql',
  'timezone',
  'fe_utils',
  'bin/initdb',
  'bin/pg_ctl',
]) {
  const root = `src/${dir}`;
  for (const path of paths(join(source, root))) {
    if (!/\.[ch]$/.test(path) || path.startsWith('regex/')) continue;
    const file = `${root}/${path}`;
    // Generated header links can point inside the Linux builder. Scan their originals.
    if (lstatSync(join(source, file)).isSymbolicLink()) continue;
    const text = read(file);
    if (text.startsWith('/* A Bison parser')) {
      if (file.endsWith('.h')) continue;
      const header = text.match(/^[\s\S]+?version 2\.2 of Bison\.\s*\*\//)?.[0];
      assert(header?.includes('As a special exception'));
      notice(file, header);
      continue;
    }
    if (text.includes('Whitley')) {
      const header = text.split('#include')[0];
      assert(header.includes('Whitley'));
      genitor[header.includes('for free distribution') ? 'grants' : 'credits']++;
      notice(file, header);
      continue;
    }
    for (const [comment] of text.matchAll(/\/\*[\s\S]*?\*\//g)) {
      if (
        /copyright/i.test(comment) &&
        /redistribution|permission (is|to)|license terms|all rights reserved/i.test(comment)
      ) {
        notice(file, comment);
      }
    }
  }
}
assert.deepEqual(genitor, { grants: 9, credits: 5 });
for (const map of ['euc-jis-2004-std.txt', 'sjis-0213-2004-std.txt']) {
  notice(map, read('src/backend/utils/mb/Unicode/' + map).split('## Note:')[0]);
}
for (const component of ['Snowball', 'Unicode', 'Boost']) {
  notice(component, readFileSync(join(import.meta.dirname, component + '.LICENSE'), 'utf8'));
}
const tz = read('src/timezone/data/tzdata.zi').split('\n');
notice('IANA time zone data', tz.slice(0, 3).join('\n'));
write('LICENSE', read('COPYRIGHT'));
write('THIRD_PARTY_NOTICES.txt', sections.join('\n'));
json('package.json', pkg);
write('README.md', readFileSync(join(import.meta.dirname, 'PACKAGE.md')));

const sha = hash(readFileSync(source + '.tar.bz2'));
json('sbom.cdx.json', {
  bomFormat: 'CycloneDX',
  specVersion: '1.6',
  version: 1,
  metadata: { component: { type: 'application', name: pkg.name, version: pkg.version } },
  components: [
    {
      type: 'application',
      name: 'PostgreSQL',
      version: '16.16',
      hashes: [{ alg: 'SHA-256', content: sha }],
      licenses: [{ license: { id: 'PostgreSQL' } }],
      externalReferences: [
        {
          type: 'distribution',
          url: `https://ftp.postgresql.org/pub/source/v16.16/${source}.tar.bz2`,
        },
      ],
      pedigree: {
        notes: 'Unmodified source. The euc_tw_and_big5 conversion module is not included.',
      },
    },
    { type: 'library', name: 'Snowball', version: '2.2.0' },
    { type: 'library', name: 'Ryu', licenses: [{ license: { id: 'BSL-1.0' } }] },
    {
      type: 'library',
      name: 'GEQO routines derived from Genitor',
      copyright: 'Copyright (c) 1990 Darrell L. Whitley',
    },
    { type: 'data', name: 'Unicode Character Database', version: '15.0.0' },
    { type: 'data', name: 'IANA tzdata', version: tz[0].split(' ')[2] },
    { type: 'library', name: 'PostgreSQL regex (Henry Spencer)' },
    { type: 'library', name: 'Bison parser skeleton', version: '3.8.2' },
    ...(process.platform === 'win32'
      ? [
          {
            type: 'library',
            name: 'Microsoft Visual C++ runtime, statically linked',
            version: readFileSync('msvc-version', 'utf8'),
          },
        ]
      : []),
  ],
});

const rows = [];
for (const path of paths('package')) {
  const file = join('package', path);
  const stat = lstatSync(file);
  if (stat.isDirectory() || path === 'SHA256SUMS') continue;
  assert(stat.isFile(), `Unexpected link or special file: ${path}`);
  // zic uses hard links for zone aliases. Keep every path independently packable by npm.
  if (stat.nlink > 1) {
    copyFileSync(file, file + '.copy');
    renameSync(file + '.copy', file);
  }
  rows.push(`${hash(readFileSync(file))}  ${path}\n`);
}
write('SHA256SUMS', rows.join(''));
execFileSync('tar', ['-czf', 'postgres.tgz', 'package'], {
  env: { ...process.env, COPYFILE_DISABLE: '1' },
});
console.log(pkg.name, rows.length, 'files plus manifest');
