import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const read = (file) => readFileSync(resolve(root, file), 'utf8');
const json = (file) => JSON.parse(read(file));
const prod = (obj) => ({ ...obj.dependencies, ...obj.optionalDependencies });
const rows = new Map();
function record(name, version, path, license, integrity) {
  if (!name || !version) throw Error('Incomplete identity at ' + path);
  rows.set(JSON.stringify([name, version, path]), { name, version, path, license, integrity });
}

// Let pnpm resolve aliases, peer variants and optional packages for every platform.
// Its JSON tree omits integrity, so join the selected versions to the v9 package records.
const lock = read('pnpm-lock.yaml');
if (!/^lockfileVersion: '9\.0'\r?$/m.test(lock)) throw Error('Unsupported pnpm lock format');
const hashes = new Map();
for (const [, id, hash] of lock.matchAll(
  /^  '?([^'\r\n]+?)'?:\r?\n    resolution: \{integrity: ([^,}\s]+)/gm,
)) {
  hashes.set(id, hash);
}
const projects = JSON.parse(
  execSync('pnpm list --recursive --prod --lockfile-only --depth Infinity --json', {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 128 * 1024 * 1024,
  }),
);
if (!projects.some((project) => resolve(project.path) === resolve(root)))
  throw Error('Missing workspace root');
function visit(tree) {
  for (const pkg of Object.values(prod(tree))) {
    if (pkg.version.startsWith('link:')) continue;
    const id = pkg.from + '@' + pkg.version;
    const hash = hashes.get(id);
    if (!hash) throw Error('Missing locked integrity for ' + id);
    record(pkg.from, pkg.version, 'pnpm-lock.yaml', undefined, hash);
    visit(pkg);
  }
}
const manifests = new Map();
for (const project of projects) {
  const path = relative(root, project.path).split(sep).join('/') || '.';
  const manifest = json(path + '/package.json');
  manifests.set(path, manifest);
  record(manifest.name, manifest.version, path, manifest.license);
  for (const name of Object.keys(prod(manifest))) {
    if (!Object.hasOwn(prod(project), name))
      throw Error('Missing production dependency ' + name + ' in ' + path);
  }
  visit(project);
}
const names = new Set([...rows.values()].map((row) => row.name));
for (const [path, manifest] of manifests) {
  for (const peer of Object.keys(manifest.peerDependencies || {})) {
    if (!manifest.peerDependenciesMeta?.[peer]?.optional && !names.has(peer))
      throw Error('Missing production peer ' + peer + ' in ' + path);
  }
}

const npm = json('render-service/package-lock.json');
if (npm.lockfileVersion !== 3) throw Error('Unsupported npm lock format');
if (!npm.packages?.['']) throw Error('Missing npm root');
for (const [name, spec] of Object.entries(prod(json('render-service/package.json')))) {
  if (prod(npm.packages[''])[name] !== spec || !npm.packages['node_modules/' + name])
    throw Error('Stale npm lock for ' + name);
}
for (const [path, pkg] of Object.entries(npm.packages)) {
  if (!path || pkg.dev === true) continue;
  record(
    pkg.name || path.split('node_modules/').at(-1),
    pkg.version,
    'render-service/' + path,
    pkg.license,
  );
}

// pnpm omits licenses. Verify exact registry metadata against the locked artifact identity.
async function lookup(row) {
  const { name, version, integrity } = row;
  for (let i = 0; i < 4; i++) {
    try {
      const res = await fetch(
        'https://registry.npmjs.org/' +
          encodeURIComponent(name) +
          '/' +
          encodeURIComponent(version),
        { signal: AbortSignal.timeout(15000) },
      );
      if (!res.ok) throw Error('HTTP ' + res.status);
      const data = await res.json();
      if (data.name !== name || data.version !== version || data.dist?.integrity !== integrity)
        throw Error('Identity mismatch');
      row.license = data.license;
      return;
    } catch (e) {
      if (i === 3) row.error = e.message;
      else await new Promise((done) => setTimeout(done, 500 * 2 ** i));
    }
  }
}
const queue = [...rows.values()].filter((r) => r.integrity);
await Promise.all(
  Array.from({ length: 12 }, async () => {
    while (queue.length) await lookup(queue.pop());
  }),
);
const policy = json('scripts/license-policy.json');

// Parse both branches even when one decides the result. Unsupported expressions
// and malformed alternatives must never grant an exception.
function allowed(expression) {
  const tokens = expression.match(/[^\s()]+|[()]/g) || [];
  let i = 0;
  function atom() {
    const id = tokens[i++];
    if (id === '(') {
      const result = or();
      if (tokens[i++] !== ')') throw Error();
      return result;
    }
    if (!id || ['OR', 'AND', 'WITH'].includes(id) || !/^[a-zA-Z0-9][a-zA-Z0-9.-]*\+?$/.test(id))
      throw Error();
    if (tokens[i] === 'WITH') {
      i++;
      if (!tokens[i] || ['OR', 'AND', 'WITH'].includes(tokens[i]) || !/^[\w.-]+$/.test(tokens[i++]))
        throw Error();
      return false;
    }
    return policy.allowed.includes(id);
  }
  function and() {
    let ok = atom();
    while (tokens[i] === 'AND') {
      i++;
      ok = atom() && ok;
    }
    return ok;
  }
  function or() {
    let ok = and();
    while (tokens[i] === 'OR') {
      i++;
      ok = and() || ok;
    }
    return ok;
  }
  try {
    return or() && i === tokens.length;
  } catch {
    return false;
  }
}

function evaluate(row) {
  if (row.error) return ['BLOCK', row.error];
  if (typeof row.license !== 'string' || !row.license.trim())
    return ['BLOCK', 'Missing or invalid license'];
  if (allowed(row.license)) return ['PASS', ''];
  if (
    row.license === 'OFL-1.1' &&
    policy.fontPackages.some((name) =>
      name.endsWith('/') ? row.name.startsWith(name) : row.name === name,
    )
  )
    return ['PASS', ''];
  const rule = policy.exceptions.find(
    (item) =>
      item.reason?.trim() &&
      ['name', 'version', 'license', 'path'].every((key) => item[key] === row[key]),
  );
  return rule ? ['EXCEPTION', rule.reason] : ['BLOCK', 'Outside policy'];
}

const result = [...rows.values()]
  .map((row) => {
    const [status, reason] = evaluate(row);
    return { ...row, status, reason };
  })
  .sort(
    (a, b) =>
      a.name.localeCompare(b.name, 'en') ||
      a.version.localeCompare(b.version, 'en') ||
      a.path.localeCompare(b.path, 'en'),
  );
const blocked = result.filter((x) => x.status === 'BLOCK');
const exceptions = result.filter((x) => x.status === 'EXCEPTION');

console.log('Production licenses (including optional dependencies and linked workspaces)');
console.log(
  `Total ${result.length} | Passed ${result.length - blocked.length - exceptions.length} | Exceptions ${exceptions.length} | Blocked ${blocked.length}`,
);
for (const row of [...exceptions, ...blocked]) {
  console.log(
    `${row.status} ${row.name}@${row.version} [${row.license ?? 'missing'}] ${row.path} — ${row.reason}`,
  );
}
if (blocked.length) process.exitCode = 1;
