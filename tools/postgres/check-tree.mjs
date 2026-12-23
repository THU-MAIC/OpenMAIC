import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { manifest, paths } from './targets.mjs';

const [root, build] = process.argv.slice(2);
const linux = process.platform === 'linux';
const windows = process.platform === 'win32';
const run = (cmd, ...args) => execFileSync(cmd, args, { encoding: 'utf8' });
const arch = process.arch === 'arm64' ? (linux ? 'aarch64' : 'arm64') : 'x86_64';
assert.equal(run('uname', '-m').trim(), arch);
const pkg = JSON.parse(readFileSync(join(root, 'package.json')));
assert.deepEqual(pkg, manifest(`${process.platform}-${process.arch}`));

const linuxLibraries = new Set([
  'libc.so.6',
  'libpthread.so.0',
  'libdl.so.2',
  'librt.so.1',
  'libm.so.6',
  arch === 'aarch64' ? 'ld-linux-aarch64.so.1' : 'ld-linux-x86-64.so.2',
]);
// All of these belong to Windows 10 and later. The api-ms-win-crt names are its C runtime.
const windowsLibraries =
  /^((advapi32|kernel32|secur32|shell32|ws2_32)\.dll|api-ms-win-crt-[a-z]+-l1-1-0\.dll|libpq\.dll|postgres\.exe)$/i;
function windowsImports(bytes) {
  const pe = bytes.readUInt32LE(0x3c);
  assert.equal(bytes.toString('latin1', pe, pe + 4), 'PE\0\0');
  assert.equal(bytes.readUInt16LE(pe + 4), 0x8664, 'Not an x64 file');
  const optional = pe + 24;
  const sections = optional + bytes.readUInt16LE(pe + 20);
  const offset = (address) => {
    for (let i = 0; i < bytes.readUInt16LE(pe + 6); i++) {
      const [start, size, raw] = [12, 16, 20].map((n) => bytes.readUInt32LE(sections + i * 40 + n));
      if (address >= start && address < start + size) return address - start + raw;
    }
    throw new Error('Address outside every section');
  };
  // Data directory 13 lists libraries that would load only on first use.
  assert.equal(bytes.readUInt32LE(optional + 112 + 13 * 8), 0, 'Delayed imports');
  const names = [];
  for (let entry = offset(bytes.readUInt32LE(optional + 112 + 8)); ; entry += 20) {
    const name = bytes.readUInt32LE(entry + 12);
    if (!name) return names;
    names.push(bytes.toString('latin1', offset(name), bytes.indexOf(0, offset(name))));
  }
}
function inspect(file) {
  if (windows) {
    const bytes = readFileSync(file);
    const names = windowsImports(bytes);
    assert(names.length, file);
    for (const name of names) assert.match(name, windowsLibraries, file);
    if (file.endsWith('.exe')) assert(bytes.includes('>UTF-8</activeCodePage>'), file);
    return;
  }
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
  'runneradmin',
  resolve(build),
  resolve(build).replaceAll('\\', '/'),
];
const rows = [];
let modules = 0;
assert.deepEqual(
  readdirSync(join(root, 'bin')).sort(),
  windows
    ? ['initdb.exe', 'libpq.dll', 'pg_ctl.exe', 'postgres.exe']
    : ['initdb', 'pg_ctl', 'postgres'],
);
for (const path of paths(root)) {
  const file = join(root, path);
  const stat = lstatSync(file);
  if (stat.isDirectory() || path === 'SHA256SUMS') continue;
  assert(stat.isFile(), path);
  assert.equal(stat.nlink, 1, path);
  const bytes = readFileSync(file);
  for (const prefix of blocked) assert(!bytes.includes(prefix), `${file} includes ${prefix}`);
  // The stock catalog data names this module, but its file must not be in the package.
  assert(!path.includes('euc_tw_and_big5'), `${path}: omitted module`);
  if (path.startsWith('bin/') || path.startsWith('lib/')) {
    inspect(file);
    if (path.startsWith('lib/')) modules++;
  }
  rows.push(`${createHash('sha256').update(bytes).digest('hex')}  ${path}\n`);
}
assert.equal(modules, 25);
assert.equal(rows.join(''), readFileSync(join(root, 'SHA256SUMS'), 'utf8'));
console.log('Verified file hashes, architecture, dynamic dependencies and paths.');
