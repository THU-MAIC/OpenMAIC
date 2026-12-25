import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { load } from 'js-yaml';
import { expect, it } from 'vitest';

interface Workflow {
  jobs: Record<
    string,
    {
      needs?: string[];
      steps: Array<{ name?: string; run?: string; env?: Record<string, string> }>;
    }
  >;
}

/** Suites that start real servers, so they run in the CLI smoke job instead. */
const CLI_SMOKE_SUITES = [
  'tests/cli/cli-smoke.pg.test.ts',
  'tests/server/runtime-forward/forwarding.pg.test.ts',
];

const LOCAL_SUITES = ['instance', 'migration', 'supervisor', 'selection', 'checkpoints'].map(
  (name) => 'tests/launcher/' + name + '.pg.test.ts',
);

it('runs the local lifecycle separately with the runner binaries and no shared database', () => {
  const job = readWorkflow('storage-pg-contract.yml').jobs['local-postgres'];
  expect(job.needs).toBeUndefined();
  const step = job.steps.find((candidate) => candidate.name === 'Local PostgreSQL lifecycle');
  expect(step?.run).toContain('pnpm exec vitest run ');
  for (const suite of LOCAL_SUITES) expect(step?.run).toContain(suite);
  expect(step?.env?.OPENMAIC_TEST_PG_BIN).toBeTruthy();
  expect(step?.env?.PG_CONTRACT_URL).toBe('');
});

const readWorkflow = (file: string) =>
  load(readFileSync(resolve(process.cwd(), '.github/workflows', file), 'utf8')) as Workflow;

it('runs the CLI smoke in a job of its own, which gates the merge', () => {
  const { jobs } = readWorkflow('ci.yml');
  const step = jobs['cli-smoke']!.steps.find((candidate) => candidate.name === 'CLI smoke');
  expect(step?.run?.split(/\s+/)).toEqual(expect.arrayContaining(CLI_SMOKE_SUITES));
  expect(step?.env?.PG_CONTRACT_URL).toBeTruthy();
  expect(jobs.check!.needs).toContain('cli-smoke');
});

it('runs every other tracked app PostgreSQL suite with bounded file parallelism in the database-backed CI step', () => {
  const root = process.cwd();
  const workflow = readWorkflow('storage-pg-contract.yml');
  const step = workflow.jobs['storage-pg-contract'].steps.find(
    (candidate) => candidate.name === 'App-domain PostgreSQL contracts',
  );
  expect(step?.run, 'The app PostgreSQL contract step must run its suites').toBeDefined();

  const command = step!
    .run!.replace(/\\\r?\n/g, ' ')
    .trim()
    .split(/\s+/);
  expect(command.slice(0, 4)).toEqual(['pnpm', 'exec', 'vitest', 'run']);
  expect(command[4]).toBe('--maxWorkers=2');

  const suites = execFileSync('git', ['ls-files', '-z', '--', 'tests/**/*.pg.test.ts'], {
    cwd: root,
    encoding: 'utf8',
  })
    .split('\0')
    .filter((suite) => suite && !LOCAL_SUITES.includes(suite) && !CLI_SMOKE_SUITES.includes(suite))
    .sort();
  expect(suites.length).toBeGreaterThan(0);
  // Only the timeout options may accompany the suite paths; any other option
  // (such as --exclude) stays in the list and fails the comparison.
  const timeoutOption = /^--(testTimeout|hookTimeout)=\d+$/;
  const listed = command.slice(5).filter((arg) => !timeoutOption.test(arg));
  expect(listed.sort()).toEqual(suites);
});
