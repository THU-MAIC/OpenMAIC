import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { load } from 'js-yaml';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkPublished, inspect, plan, release } from '../../tools/postgres/release.mjs';
import { PLATFORMS, VERSION, manifest } from '../../tools/postgres/targets.mjs';

interface Job {
  if?: string;
  needs?: string | string[];
  environment?: string;
  permissions?: Record<string, string>;
  outputs?: Record<string, string>;
  strategy?: { matrix: { include: { platform: string }[] } };
  steps?: { uses?: string; run?: string }[];
}
interface Workflow {
  on: Record<string, { branches?: string[]; tags?: string[]; inputs?: Record<string, unknown> }>;
  permissions: Record<string, string>;
  jobs: Record<string, Job>;
}
const source = (name: string) => readFileSync(`.github/workflows/${name}.yml`, 'utf8');
const workflow = load(source('publish-postgres')) as Workflow;
const sha = (data: Buffer | string, algorithm = 'sha256') =>
  createHash(algorithm).update(data).digest('hex');

describe('publish-postgres workflow', () => {
  it('publishes only from an approved manual run on main', () => {
    expect(Object.keys(workflow.on).sort()).toEqual(['pull_request', 'push', 'workflow_dispatch']);
    expect(workflow.on.push).toMatchObject({ branches: ['main'] });
    expect(workflow.on.push.tags).toBeUndefined();
    expect(workflow.on.workflow_dispatch.inputs).toMatchObject({ dry_run: { default: true } });

    const { publish } = workflow.jobs;
    expect(publish.if).toBe(
      "github.event_name == 'workflow_dispatch' && !inputs.dry_run && github.ref == 'refs/heads/main'",
    );
    expect(publish.environment).toBe('release-postgres');
    expect(publish.needs).toEqual(['approval-setup', 'build', 'rehearse']);
    expect(publish.steps?.[0].run).toContain('/approvals');
  });

  it('gives only the publish job an identity', () => {
    expect(workflow.permissions).toEqual({ contents: 'read' });
    const artifacts = load(source('postgres-artifacts')) as Workflow;
    expect(artifacts.permissions).toEqual({ contents: 'read' });
    const others = [
      ...Object.values(artifacts.jobs),
      ...Object.entries(workflow.jobs).flatMap(([name, job]) => (name === 'publish' ? [] : [job])),
    ];
    for (const job of others) {
      expect(Object.values(job.permissions ?? {})).not.toContain('write');
      expect(job.environment).toBeUndefined();
      for (const { run } of job.steps ?? []) expect(run ?? '').not.toContain('--publish');
    }
    expect(workflow.jobs.publish.permissions?.['id-token']).toBe('write');
  });

  it.each([
    ['is missing', null, '', 'does not exist'],
    ['has no reviewers', [], 'main', 'no required reviewers'],
    ['allows any branch', ['maintainer'], '', 'does not limit deployments to main'],
    ['allows another branch', ['maintainer'], 'main dev', 'does not limit deployments to main'],
    ['is protected', ['maintainer'], 'main', null],
  ])('checks for approval when the environment %s', (_name, reviewers, branches, problem) => {
    const bin = mkdtempSync(join(tmpdir(), 'pg-approval-test-'));
    try {
      const rules = reviewers?.length ? [{ type: 'required_reviewers', reviewers }] : [];
      const policies = branches.split(' ').filter(Boolean);
      const branch_policies = policies.map((name) => ({ type: 'branch', name }));
      writeFileSync(join(bin, 'environment'), JSON.stringify({ protection_rules: rules }));
      writeFileSync(join(bin, 'branches'), JSON.stringify({ branch_policies }));
      // Stands in for `gh api <path> --jq <filter>`.
      const gh = `#!/bin/sh
case "$2" in */deployment-branch-policies) file=branches ;; *) file=environment ;; esac
${reviewers ? '' : 'echo Not Found; exit 1'}
jq -r "$4" "${bin}/$file"
`;
      writeFileSync(join(bin, 'gh'), gh, { mode: 0o755 });
      const run = (publishing: boolean) =>
        spawnSync('bash', ['-e', '-c', workflow.jobs['approval-setup'].steps![0].run!], {
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${bin}${delimiter}${process.env.PATH}`,
            GITHUB_REPOSITORY: 'owner/repo',
            PUBLISHING: String(publishing),
          },
        });
      expect(run(false).status).toBe(0);
      const release = run(true);
      expect(release.status).toBe(problem ? 1 : 0);
      expect(release.stdout).toContain(problem ?? 'has reviewers and allows only main');
    } finally {
      rmSync(bin, { recursive: true });
    }
  });

  it('builds every package of the release', () => {
    const { build } = (load(source('postgres-artifacts')) as Workflow).jobs;
    expect(build.strategy?.matrix.include.map(({ platform }) => platform)).toEqual(PLATFORMS);
    expect(Object.keys(build.outputs ?? {})).toEqual(PLATFORMS);
  });

  it('pins every action to a commit', () => {
    for (const name of ['publish-postgres', 'postgres-artifacts', 'postgres-windows']) {
      for (const [, action] of source(name).matchAll(/uses: (\S+)/g)) {
        expect(action).toMatch(/^\.\/\.github\/workflows\/postgres-artifacts\.yml$|@[0-9a-f]{40}$/);
      }
    }
  });
});

// The archives are packed and checked on Linux and macOS runners.
describe.skipIf(process.platform === 'win32')('release archives', () => {
  const platform = 'linux-x64';
  let directory: string;
  let root: string;
  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'pg-release-test-'));
    root = join(directory, 'package');
    for (const path of ['bin', 'lib', 'share']) mkdirSync(join(root, path), { recursive: true });
    const { name, version } = manifest(platform);
    const postgres = { hashes: [{ content: 'source' }] };
    const sbom = { metadata: { component: { name, version } }, components: [postgres] };
    writeFileSync(join(root, 'package.json'), JSON.stringify(manifest(platform)));
    writeFileSync(join(root, 'sbom.cdx.json'), JSON.stringify(sbom));
    for (const path of ['bin/postgres', 'LICENSE', 'README.md', 'THIRD_PARTY_NOTICES.txt']) {
      writeFileSync(join(root, path), path);
    }
  });
  afterEach(() => rmSync(directory, { recursive: true }));

  function record() {
    const rows = (readdirSync(root, { recursive: true }) as string[])
      .filter((path) => path !== 'SHA256SUMS' && lstatSync(join(root, path)).isFile())
      .sort()
      .map((path) => `${sha(readFileSync(join(root, path)))}  ${path}\n`);
    writeFileSync(join(root, 'SHA256SUMS'), rows.join(''));
  }
  function pack(...members: string[]) {
    const archive = join(directory, 'postgres.tgz');
    execFileSync('tar', ['-czf', archive, '-C', directory, 'package', ...members], {
      env: { ...process.env, COPYFILE_DISABLE: '1' },
    });
    return [archive, platform, sha(readFileSync(archive))] as const;
  }

  it('accepts a complete archive and only its recorded bytes', () => {
    record();
    const [archive, , digest] = pack();
    expect(inspect(archive, platform, digest)).toMatchObject({
      sha256: digest,
      version: VERSION,
    });
    expect(() => inspect(archive, platform, sha('other'))).toThrow('archive digest');
    expect(() => inspect(archive, 'linux-arm64', digest)).toThrow();
  });

  it('rejects the module we leave out', () => {
    writeFileSync(join(root, 'lib/euc_tw_and_big5.so'), 'module');
    record();
    expect(() => inspect(...pack())).toThrow('omitted module');
  });

  it('rejects links, repeated paths, extra files, changed files and lifecycle scripts', () => {
    record();
    // GNU tar stores the repeated file as a link to the first copy.
    expect(() => inspect(...pack('package/LICENSE'))).toThrow(/duplicate paths|not a regular file/);
    writeFileSync(join(root, 'bin/postgres'), 'changed');
    expect(() => inspect(...pack())).toThrow('file digests');
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ ...manifest(platform), scripts: { postinstall: 'x' } }),
    );
    record();
    expect(() => inspect(...pack())).toThrow('postinstall');
    writeFileSync(join(root, '.npmrc'), '');
    record();
    expect(() => inspect(...pack())).toThrow('.npmrc');
    symlinkSync('/etc/passwd', join(root, 'share/link'));
    expect(() => inspect(...pack())).toThrow('not a regular file');
  });
});

describe('release plan', () => {
  const packages = ['a', 'b'].map((name) => ({ name, version: '1.0.0', integrity: `sri-${name}` }));
  const published = (integrity: string) => ({ versions: { '1.0.0': { dist: { integrity } } } });

  it('resumes a partial release with the same bytes', () => {
    expect(plan(packages, [published('sri-a'), { versions: {} }])).toEqual({
      missing: [packages[1]],
      problems: [],
    });
  });

  // Like npm 11, refuses a version that exists even for a dry run.
  function fakeRegistry(existing: Record<string, string>, failOn?: string) {
    const calls: string[] = [];
    type Pkg = (typeof packages)[number];
    return {
      calls,
      lookUp: async ({ name }: Pkg) =>
        name in existing ? published(existing[name]) : { versions: {} },
      npmPublish({ name, integrity }: Pkg, option: string) {
        if (name in existing)
          throw new Error('cannot publish over the previously published versions');
        calls.push(`${option} ${name}`);
        if (option === '--dry-run') return JSON.stringify({ integrity });
        if (name === failOn) throw new Error('network');
        existing[name] = integrity;
        return '';
      },
      confirm: async ({ name }: Pkg) => void calls.push(`confirm ${name}`),
    };
  }

  it('finishes a release that stopped partway', async () => {
    const existing = {};
    await expect(release(packages, true, fakeRegistry(existing, 'b'))).rejects.toThrow('network');
    expect(existing).toEqual({ a: 'sri-a' });
    const retry = fakeRegistry(existing);
    await release(packages, true, retry);
    expect(retry.calls).toEqual(['--dry-run b', '--provenance b', 'confirm a', 'confirm b']);
  });

  it('sends nothing in a rehearsal or when any version has other bytes', async () => {
    const rehearsal = fakeRegistry({ a: 'other' });
    await release(packages, false, rehearsal);
    expect(rehearsal.calls).toEqual(['--dry-run b']);
    const conflict = fakeRegistry({ b: 'other' });
    await expect(release(packages, true, conflict)).rejects.toThrow('other bytes');
    expect(conflict.calls).toEqual([]);
  });

  it('reports a missing package and a version with other bytes', () => {
    const { problems } = plan(packages, [published('other'), null]);
    expect(problems).toEqual([
      expect.stringContaining('a@1.0.0 is already published with other bytes'),
      'b does not exist on npm yet',
    ]);
  });

  it('confirms the registry copy against the archive and this commit', () => {
    const tarball = Buffer.from('archive');
    const digest = createHash('sha512').update(tarball);
    const integrity = `sha512-${digest.copy().digest('base64')}`;
    const statement = {
      subject: [{ digest: { sha512: digest.digest('hex') } }],
      predicate: {
        buildDefinition: {
          externalParameters: {
            workflow: {
              ref: 'refs/heads/main',
              repository: 'https://github.com/THU-MAIC/OpenMAIC',
              path: '.github/workflows/publish-postgres.yml',
            },
          },
          resolvedDependencies: [{ digest: { gitCommit: 'commit' } }],
        },
      },
    };
    const check = (bytes: Buffer, commit: string) => () =>
      checkPublished({ integrity }, { integrity }, bytes, statement, commit);
    expect(check(tarball, 'commit')).not.toThrow();
    expect(check(Buffer.from('other'), 'commit')).toThrow();
    expect(check(tarball, 'another')).toThrow();
  });
});
