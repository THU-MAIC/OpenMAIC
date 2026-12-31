import { findPackageJSON } from 'node:module';
import { tmpdir } from 'node:os';
import { readFile, mkdtemp, mkdir, symlink, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { Check } from 'typebox/value';
import { courseTaskReferences } from '@/lib/server/agent-runtime/course-task-references';

vi.mock('node:module', { spy: true });

it('reads the shipped course references independently of the personal and mounted catalogs', async () => {
  vi.stubEnv('OPENMAIC_AGENT_SKILLS_DIR', '/unavailable');
  try {
    const {
      tools: [read],
      guide,
    } = await courseTaskReferences(true);
    expect(read!.name).toBe('read');
    for (const path of [
      'stage-design/SKILL.md',
      'stage-dsl/SKILL.md',
      'stage-dsl/references/actions.md',
      'slide-dsl/SKILL.md',
      'slide-craft/SKILL.md',
      'slide-dsl/references/specialized-elements.md',
      'slide-dsl/references/export-and-parity.md',
      'stage-dsl/references/quiz.md',
      'stage-dsl/references/widget.md',
    ]) {
      expect(guide).toContain(path);
      expect(Check(read!.parameters, { path })).toBe(true);
      const text = await readFile(join('skills/agent-runtime', path), 'utf8');
      if (path === 'slide-craft/SKILL.md')
        expect(guide).toContain(text.split('description: ')[1]!.split('\n')[0]!);
      expect((await read!.execute('id', { path })).content).toEqual([{ type: 'text', text }]);
    }
  } finally {
    vi.unstubAllEnvs();
  }
});

it('rejects unlisted, aliased, personal and ungranted paths before reading', async () => {
  const {
    tools: [read],
    guide,
  } = await courseTaskReferences(false);
  expect(guide).not.toContain('stage-dsl/references/widget.md');
  for (const input of [
    { path: 'stage-dsl/references/widget.md' },
    { path: 'stage-dsl/references/coding-project.md' },
    { path: 'stage-dsl/../slide-dsl/SKILL.md' },
    { path: 'stage-design\\SKILL.md' },
    { path: '/user-skills/usk_owner/SKILL.md' },
    { path: join(process.cwd(), 'skills/agent-runtime/stage-design/SKILL.md') },
    { path: 'stage-design/SKILL.md', offset: 1 },
  ]) {
    expect(Check(read!.parameters, input)).toBe(false);
    await expect(read!.execute('id', input)).rejects.toMatchObject({ code: 'TASK_FORBIDDEN' });
  }
});

it('does not follow a packaged reference directory outside the application', async () => {
  const root = await mkdtemp(join(tmpdir(), 'references-'));
  vi.mocked(findPackageJSON).mockReturnValueOnce(join(root, 'package.json'));
  try {
    await mkdir(join(root, 'skills'));
    await symlink(
      join(process.cwd(), 'skills/agent-runtime'),
      join(root, 'skills/agent-runtime'),
      'junction',
    );
    await expect(courseTaskReferences(false)).rejects.toMatchObject({ code: 'TASK_FORBIDDEN' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
