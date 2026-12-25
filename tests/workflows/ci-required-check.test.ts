/**
 * The required check of ci.yml, run as its own script for each kind of event:
 * a job that its rule leaves out passes, one that should have run and did not
 * fails.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { load } from 'js-yaml';
import { describe, expect, it } from 'vitest';

interface Job {
  if?: string;
  needs?: string[];
  steps?: Array<{ run?: string; env?: Record<string, string> }>;
}
const { jobs } = load(readFileSync(resolve(process.cwd(), '.github/workflows/ci.yml'), 'utf8')) as {
  jobs: Record<string, Job>;
};
const step = jobs.check!.steps![0]!;

interface Event {
  name: string;
  labels?: string[];
}

/** A rule's value. Its syntax is JavaScript's except for `labels.*.name`. */
function evaluate(rule: string, { name, labels = [] }: Event): boolean {
  const expression = rule.replace(/^\$\{\{|\}\}$/g, '').replace('.labels.*.name', '.labels');
  const github = { event_name: name, event: { pull_request: { labels } } };
  const contains = (list: string[], item: string) => list.includes(item);
  return new Function('github', 'contains', `return ${expression}`)(github, contains);
}

/** What each job of the check ends with when nothing goes wrong. */
const resultsOf = (event: Event): Record<string, string> =>
  Object.fromEntries(
    jobs.check!.needs!.map((name) => {
      const rule = jobs[name]!.if;
      return [name, !rule || evaluate(rule, event) ? 'success' : 'skipped'];
    }),
  );

function passes(event: Event, results: Record<string, string>): boolean {
  const { NEEDS: _, ...rules } = step.env!;
  const { status, error } = spawnSync('bash', ['-c', step.run!], {
    env: {
      ...process.env,
      ...Object.fromEntries(
        Object.entries(rules).map(([name, rule]) => [name, String(evaluate(rule, event))]),
      ),
      NEEDS: JSON.stringify(
        Object.fromEntries(Object.entries(results).map(([name, result]) => [name, { result }])),
      ),
    },
  });
  if (error) throw error;
  return status === 0;
}

const WINDOWS = ['windows-runtime', 'windows-unit'];
const EVENTS: Array<[string, Event, string[]]> = [
  ['a pull request', { name: 'pull_request', labels: ['bug'] }, ['windows-runtime']],
  ['a pull request with the label', { name: 'pull_request', labels: ['bug', 'windows'] }, WINDOWS],
  ['the merge queue', { name: 'merge_group' }, WINDOWS],
  ['a push', { name: 'push' }, ['windows-unit']],
];

// It needs bash and jq, which the check itself has on Linux.
describe.skipIf(process.platform === 'win32')('the required check', () => {
  it.each(EVENTS)('for %s, tells what does not run from what did not pass', (_, event, runs) => {
    const results = resultsOf(event);
    expect(WINDOWS.filter((name) => results[name] === 'success')).toEqual(runs);
    expect(passes(event, results)).toBe(true);

    for (const name of Object.keys(results)) {
      const bad = results[name] === 'success' ? ['skipped', 'failure', 'cancelled'] : ['failure'];
      for (const result of bad) {
        expect(passes(event, { ...results, [name]: result }), `${name}: ${result}`).toBe(false);
      }
    }
  });
});
