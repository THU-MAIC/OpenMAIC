// Usage: DIGESTS='{"darwin-arm64":"<sha256>",...}' node tools/postgres/release.mjs <artifacts> [--publish]
// Checks the four accepted archives as one set. Without --publish it stops at npm's dry run.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { PLATFORMS, VERSION, manifest, packageName } from './targets.mjs';

const REGISTRY = 'https://registry.npmjs.org';
const hash = (data, algorithm = 'sha256', encoding = 'hex') =>
  createHash(algorithm).update(data).digest(encoding);
const integrityOf = (data) => `sha512-${hash(data, 'sha512', 'base64')}`;
const lines = (cmd, ...args) => execFileSync(cmd, args, { encoding: 'utf8' }).trim().split('\n');

/** Accept only the exact bytes the build job recorded, holding only the files we expect. */
export function inspect(archive, platform, digest) {
  const bytes = readFileSync(archive);
  assert.equal(hash(bytes), digest, `${platform}: archive digest`);
  // Reject links and escaping names before extracting anything.
  for (const line of lines('tar', '-tvzf', archive)) {
    assert.match(line, /^[-d]/, `${platform}: not a regular file: ${line}`);
  }
  const names = lines('tar', '-tzf', archive);
  assert.equal(new Set(names).size, names.length, `${platform}: duplicate paths`);
  for (const name of names) {
    assert(name.startsWith('package/') && !name.split('/').includes('..'), `${platform}: ${name}`);
  }

  const temporary = mkdtempSync(join(tmpdir(), 'pg-release-'));
  try {
    execFileSync('tar', ['-xzf', archive, '-C', temporary]);
    const root = join(temporary, 'package');
    const text = (path) => readFileSync(join(root, path), 'utf8');
    assert.deepEqual(readdirSync(root).sort(), [
      'LICENSE',
      'README.md',
      'SHA256SUMS',
      'THIRD_PARTY_NOTICES.txt',
      'bin',
      'lib',
      'package.json',
      'sbom.cdx.json',
      'share',
    ]);
    const rows = [];
    for (const path of readdirSync(root, { recursive: true }).sort()) {
      const stat = lstatSync(join(root, path));
      if (stat.isDirectory() || path === 'SHA256SUMS') continue;
      assert(stat.isFile() && stat.nlink === 1, `${platform}: ${path}`);
      rows.push(`${hash(readFileSync(join(root, path)))}  ${path}\n`);
    }
    assert.equal(rows.join(''), text('SHA256SUMS'), `${platform}: file digests`);
    assert.deepEqual(JSON.parse(text('package.json')), manifest(platform));
    const sbom = JSON.parse(text('sbom.cdx.json'));
    const { name, version } = sbom.metadata.component;
    assert.deepEqual([name, version], [packageName(platform), VERSION]);
    const [postgres] = sbom.components;
    const patch = readFileSync(join(import.meta.dirname, 'remove-euc-tw-big5.patch'), 'utf8');
    assert.equal(postgres.pedigree.patches[0].diff.text.content, patch, `${platform}: patch`);
    return {
      name,
      version,
      archive,
      bytes: bytes.length,
      sha256: digest,
      integrity: integrityOf(bytes),
      sourceSha256: postgres.hashes[0].content,
      patchSha256: hash(patch),
    };
  } finally {
    rmSync(temporary, { recursive: true });
  }
}

/** Judge all four packages before publishing any. `documents` are registry responses or null. */
export function plan(packages, documents) {
  const problems = [];
  const missing = packages.filter(({ name, version, integrity }, index) => {
    const document = documents[index];
    if (!document) problems.push(`${name} does not exist on npm yet`);
    const published = document?.versions[version];
    if (published && published.dist.integrity !== integrity) {
      problems.push(`${name}@${version} is already published with other bytes. Bump VERSION`);
    }
    return !published;
  });
  return { missing, problems };
}

/** Compare what the registry serves, and what its provenance claims, with our archive. */
export function checkPublished(pkg, dist, tarball, statement, commit) {
  assert.equal(dist.integrity, pkg.integrity);
  assert.equal(integrityOf(tarball), pkg.integrity);
  assert.equal(statement.subject[0].digest.sha512, hash(tarball, 'sha512'));
  const { externalParameters, resolvedDependencies } = statement.predicate.buildDefinition;
  assert.deepEqual(externalParameters.workflow, {
    ref: 'refs/heads/main',
    repository: 'https://github.com/THU-MAIC/OpenMAIC',
    path: '.github/workflows/publish-postgres.yml',
  });
  assert.equal(resolvedDependencies[0].digest.gitCommit, commit);
}

async function get(url) {
  const response = await fetch(url);
  if (response.status === 404) return null;
  assert(response.ok, `${url}: HTTP ${response.status}`);
  return response;
}

async function lookUp({ name }) {
  const response = await get(`${REGISTRY}/${name.replace('/', '%2F')}`);
  return response && response.json();
}

async function confirm(pkg, commit) {
  for (let attempt = 1; ; attempt++) {
    try {
      const dist = (await lookUp(pkg))?.versions[pkg.version]?.dist;
      assert(dist?.attestations, 'Not visible yet');
      const tarball = Buffer.from(await (await get(dist.tarball)).arrayBuffer());
      const { attestations } = await (await get(dist.attestations.url)).json();
      const provenance = attestations.find(
        ({ predicateType }) => predicateType === 'https://slsa.dev/provenance/v1',
      );
      const payload = Buffer.from(provenance.bundle.dsseEnvelope.payload, 'base64');
      checkPublished(pkg, dist, tarball, JSON.parse(payload.toString()), commit);
      return;
    } catch (error) {
      if (attempt === 20) throw new Error(`Could not confirm ${pkg.name}`, { cause: error });
      await sleep(15_000);
    }
  }
}

function npmPublish({ archive }, ...extra) {
  // `candidate` keeps `latest` where it is until a maintainer has accepted all four.
  const args = ['publish', archive, '--access', 'public', '--tag', 'candidate', '--ignore-scripts'];
  return execFileSync('npm', [...args, ...extra], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
  });
}

/** Publish what the registry still needs, or stop at the dry run. */
export async function release(packages, publish, registry) {
  const { missing, problems } = plan(packages, await Promise.all(packages.map(registry.lookUp)));
  if (publish) assert.equal(problems.length, 0, problems.join('\n'));
  // npm refuses even a dry run of a version that exists, so ask only about the missing ones.
  for (const pkg of missing) {
    // npm must send these bytes, not a repacked copy.
    const report = JSON.parse(registry.npmPublish(pkg, '--dry-run', '--json'));
    assert.equal(report.integrity, pkg.integrity, `${pkg.name}: npm changed the archive`);
  }
  if (!publish) {
    for (const problem of problems) console.log(`::notice::A release would stop here: ${problem}`);
    console.log('Rehearsal complete. Nothing was published.');
    return;
  }
  for (const pkg of missing) {
    registry.npmPublish(pkg, '--provenance');
    console.log(`Published ${pkg.name}@${pkg.version}`);
  }
  for (const pkg of packages) await registry.confirm(pkg);
  console.log('All four packages are published and match this run.');
}

async function main(directory, mode) {
  assert(mode === undefined || mode === '--publish', `Unknown option ${mode}`);
  // Only a job that was granted an OIDC identity gets past this line.
  if (mode) assert(process.env.ACTIONS_ID_TOKEN_REQUEST_URL, 'Publishing runs only in CI');
  const digests = JSON.parse(process.env.DIGESTS);
  assert.deepEqual(readdirSync(directory).sort(), PLATFORMS.map((p) => `pg16-${p}`).sort());
  const packages = PLATFORMS.map((platform) =>
    inspect(join(directory, `pg16-${platform}`, 'postgres.tgz'), platform, digests[platform]),
  );
  const commit = process.env.GITHUB_SHA;
  const record = { commit, packages: packages.map(({ archive: _, ...pkg }) => pkg) };
  writeFileSync('release.json', JSON.stringify(record, null, 2) + '\n');
  const table = [
    '| Package | Bytes | SHA-256 |',
    '|---|---:|---|',
    ...packages.map((p) => `| ${p.name}@${p.version} | ${p.bytes} | \`${p.sha256}\` |`),
  ].join('\n');
  console.log(table);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${table}\n`);
  }

  await release(packages, Boolean(mode), {
    lookUp,
    npmPublish,
    confirm: (pkg) => confirm(pkg, commit),
  });
}

if (import.meta.main) await main(...process.argv.slice(2));
