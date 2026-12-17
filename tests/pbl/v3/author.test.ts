import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import { assembleProject } from '@/lib/server/pbl-v3/generation/author';
import { evaluationCommand, evaluationFor, evaluationPassed } from '@/lib/server/pbl-v3/evaluation';
import { packagedStageSkill, projectBuildCommand } from '@/lib/server/pbl-v3/project-package';
import { alternative, javaDraft, pythonDraft } from './author-fixture';

vi.mock('server-only', () => ({}));

describe('generated project packages', () => {
  it('binds a formal decision, teaching, tests and Preview to the same task without packaging solutions', () => {
    const draft = pythonDraft();
    const { project, bundle } = assembleProject(draft);
    expect(project.coursePackage?.descriptor.runtime.offline).toBe(true);
    const milestone = project.definition.milestones[0]!;
    expect(milestone.stages.map((stage) => stage.kind)).toEqual([
      'dialogue',
      'produce',
      'produce',
      'mentor_say',
    ]);
    expect(project.definition.decisions[0]).toMatchObject({
      id: milestone.decisions[0],
      requiresRationale: true,
      responseType: 'text',
      gatesGlobs: ['blocks.py'],
    });
    expect(project.application).toMatchObject({
      argv: ['python3', 'serve.py'],
      frontendPath: 'steps.html',
    });
    expect(project.definition.protectedPaths).toEqual(['serve.py', 'steps.html']);
    expect(milestone.quiz).toEqual(draft.quiz);
    const roles = ['discussion', 'planner', 'coder', 'mentor'] as const;
    const notes = roles.map((role, i) => {
      const skill = packagedStageSkill(project, milestone.stages[i]!, `m1:${i}`, role);
      expect(skill.documents).toEqual([{ path: 'docs/brief.md', text: draft.contract }]);
      expect(skill.sections).toHaveLength(1);
      return skill.sections[0]?.text;
    });
    expect(notes).toEqual([
      draft.guidance.discussion,
      draft.guidance.plan,
      draft.guidance.implementation,
      draft.guidance.recap,
    ]);
    expect(project.files).toEqual({ ...draft.starter, 'PLAN.md': '' });
    for (const variant of [draft.reference, draft.negative])
      expect(Object.values(bundle.files).join('\n')).not.toContain(variant['blocks.py']);
    expect(assembleProject(draft).bundle.entry.checksum).toBe(bundle.entry.checksum);
  });

  it('keeps the planned expectations even if the author rewrites both solution and answer', () => {
    const draft = pythonDraft();
    const cases = structuredClone(draft.cases);
    draft.cases[0]!.stdout = '36\n';
    [draft.negative, draft.reference] = [draft.reference, draft.negative];
    const { project } = assembleProject(draft, {
      learnerTask: 'Count blocks',
      preview: 'Show total',
      acceptance: ['Sum rows'],
      cases,
    });
    expect(project.evaluations.m1!.cases[1]!.stdout).toBe('21\n');
  });

  it('allows a multi-file mistake to affect only one learner file', () => {
    const draft = pythonDraft();
    draft.starter['steps/input.py'] = 'def parse(n): return 0';
    draft.negative['steps/input.py'] = draft.reference['steps/input.py'] =
      'def parse(n): return int(n)';
    expect(assembleProject(draft).project.definition.decisions[0].gatesGlobs).toEqual([
      'blocks.py',
      'steps/input.py',
    ]);
    expect(() => assembleProject({ ...draft, negative: draft.reference })).toThrow();
  });

  it('rejects protected edits, out-of-tree patches and broken preview checks', () => {
    const draft = pythonDraft();
    for (const path of ['serve.py', 'steps.html', '../extra.py', 'other.py', 'PLAN.md'])
      expect(() =>
        assembleProject({
          ...draft,
          reference: { ...draft.reference, [path]: 'new' },
          negative: { ...draft.negative, [path]: 'wrong' },
        }),
      ).toThrow();
    for (const preview of [
      { path: '//other' },
      { method: 'POST', body: 'invalid' },
      { actions: [] },
    ])
      expect(() =>
        assembleProject({ ...draft, preview: { ...draft.preview, ...preview } }),
      ).toThrow();
    expect(() => assembleProject({ ...draft, cases: [draft.cases[0], draft.cases[0]] })).toThrow();
  });

  it('uses the Java profile for a different application, file layout and preview interaction', () => {
    const { project, preview } = assembleProject(javaDraft());
    expect(project.application).toMatchObject({
      frontendPath: 'ui/times.html',
      argv: ['java', '-cp', expect.any(String), 'App'],
      port: 8921,
    });
    expect(preview.actions).toEqual([{ selector: '[data-hour="12"]' }]);
    expect(project.evaluations.m1?.prepare).toContain('{resources}/tests/Check.java');
  });

  // Handwritten fixtures only. Generated artifacts must be run in an isolated environment.
  it.runIf(process.env.PBL_PACKAGE_TOOLCHAINS === '1').each([pythonDraft(), javaDraft()])(
    'builds and tests both $profile solutions and rejects the starter, mistake and adapter edits',
    async (draft) => {
      const { project, reference, negative } = assembleProject(draft);
      const spec = evaluationFor(project, 'm1');
      const root = await mkdtemp(join(tmpdir(), 'pbl-author-'));
      try {
        for (const [i, patch] of [
          {},
          negative,
          reference,
          alternative(draft.profile).files,
          { ...reference, [draft.application.frontendPath]: 'edited' },
        ].entries()) {
          const cwd = join(root, String(i));
          const snapshot = { ...project.files, ...patch };
          for (const [path, text] of Object.entries(snapshot)) {
            await mkdir(dirname(join(cwd, path)), { recursive: true });
            await writeFile(join(cwd, path), text);
          }
          const build = projectBuildCommand(
            draft.profile,
            project.coursePackage!.descriptor.runtime.buildSources!,
            true,
          );
          await promisify(execFile)('/bin/sh', ['-c', build], { cwd });
          const { stdout } = await promisify(execFile)(
            '/bin/sh',
            ['-c', evaluationCommand(spec, 'check', snapshot)],
            { cwd },
          );
          expect(evaluationPassed(spec, 'check', stdout)).toBe(i === 2 || i === 3);
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
    30000,
  );
});
