import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';

const [root, build] = process.argv.slice(2);
const linux = process.platform === 'linux';
const run = (cmd, ...args) => execFileSync(cmd, args, { encoding: 'utf8' });
const arch = process.arch === 'arm64' ? (linux ? 'aarch64' : 'arm64') : 'x86_64';
assert.equal(run('uname', '-m').trim(), arch);
const pkg = JSON.parse(readFileSync(join(root, 'package.json')));
assert.deepEqual(pkg.os, [process.platform]);
assert.deepEqual(pkg.cpu, [process.arch]);
assert.deepEqual(pkg.libc, linux ? ['glibc'] : undefined);
assert.equal(pkg.scripts, undefined);
assert.equal(pkg.private, true);

const linuxLibraries = new Set([
  'libc.so.6',
  'libpthread.so.0',
  'libdl.so.2',
  'librt.so.1',
  'libm.so.6',
  arch === 'aarch64' ? 'ld-linux-aarch64.so.1' : 'ld-linux-x86-64.so.2',
]);
function inspect(file) {
  if (!linux) {
    assert.equal(run('lipo', '-archs', file).trim(), arch);
    assert.doesNotMatch(run('otool', '-l', file), /LC_RPATH/);
    for (const line of run('otool', '-L', file).trim().split('\n').slice(1)) {
      assert.equal(line.trim().split(' ')[0], '/usr/lib/libSystem.B.dylib', file);
    }
    return;
  }
  const elf = run('readelf', '-W', '-h', '-d', '-V', file);
  assert.match(
    elf,
    arch === 'aarch64' ? /Machine:\s+AArch64/ : /Machine:\s+Advanced Micro Devices X86-64/,
  );
  assert.doesNotMatch(elf, /\((RPATH|RUNPATH)\)/);
  for (const [, lib] of elf.matchAll(/\(NEEDED\).*?\[(.*?)\]/g)) {
    assert(linuxLibraries.has(lib), `${file}: unexpected dependency ${lib}`);
  }
  for (const [, version] of elf.matchAll(/Name: GLIBC_([^\s]+)/g)) {
    const [major, minor, patch = 0] = version.split('.').map(Number);
    assert(
      major === 2 && (minor < 28 || (minor === 28 && patch === 0)),
      `${file}: GLIBC_${version}`,
    );
  }
}

const blocked = [
  realpathSync(build),
  build,
  process.cwd(),
  '/build/postgresql-',
  '/home/runner/',
  '/Users/runner/',
  '/opt/homebrew/',
  '/Library/Developer/',
  '/Applications/Xcode',
];
const rows = [];
let modules = 0;
assert.deepEqual(readdirSync(join(root, 'bin')).sort(), ['initdb', 'pg_ctl', 'postgres']);
for (const path of readdirSync(root, { recursive: true }).sort()) {
  const file = join(root, path);
  const stat = lstatSync(file);
  if (stat.isDirectory() || path === 'SHA256SUMS') continue;
  assert(stat.isFile(), path);
  assert.equal(stat.nlink, 1, path);
  const bytes = readFileSync(file);
  for (const prefix of blocked) assert(!bytes.includes(prefix), `${file} includes ${prefix}`);
  // The SBOM quotes the source patch. Nothing else may mention the removed module.
  assert(path === 'sbom.cdx.json' || !bytes.includes('euc_tw_and_big5'), `${file}: removed module`);
  if (path.startsWith('bin/') || path.startsWith('lib/')) {
    inspect(file);
    if (path.startsWith('lib/')) modules++;
  }
  rows.push(`${createHash('sha256').update(bytes).digest('hex')}  ${path}\n`);
}
assert.equal(modules, 25);
assert.equal(rows.join(''), readFileSync(join(root, 'SHA256SUMS'), 'utf8'));
console.log('Verified file hashes, architecture, dynamic dependencies and paths.');
