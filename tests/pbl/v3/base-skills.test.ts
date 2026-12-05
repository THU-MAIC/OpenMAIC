import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
vi.mock('server-only', () => ({}));
import { baseSkill, stepSkill, type BaseSkill } from '@/lib/server/pbl-v3/base-skills';
import { installedProject } from '@/lib/server/pbl-v3/catalog';
import { stageStep } from '@/lib/pbl/v3/presentation';
import type { StageDefinition } from '@/lib/pbl/v3/domain/project/project-schema';

// Mirrors the BaseSkill union, which has no runtime form to enumerate.
const SKILLS: BaseSkill[] = [
  'pbl-tutor',
  'pbl-explanation',
  'pbl-teach',
  'pbl-decide',
  'pbl-project-opening',
  'pbl-plan',
  'pbl-code',
  'pbl-check',
  'pbl-repair',
  'pbl-recap',
];
// The earlier protocol's progression tools. No model calls them any more.
const REMOVED_TOOLS = [
  'read_next_skill',
  'request_skill_review',
  'complete_stage',
  'request_learner_help',
  'respond_to_learner',
];
const ROOT = 'skills/pbl';
const source = (name: string) => readFileSync(join(ROOT, name, 'SKILL.md'), 'utf8');

describe('platform teaching Skills', () => {
  it('keeps one SKILL.md per platform Skill, and no directory the loader does not know', () => {
    const directories = readdirSync(ROOT, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
    expect(directories.sort()).toEqual([...SKILLS].sort());
    for (const name of SKILLS) expect(() => source(name)).not.toThrow();
  });

  it.each(SKILLS)('loads %s as its body, without the front matter', (name) => {
    const raw = source(name);
    const frontMatter = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(raw);
    // The front matter names the Skill for the people who author and review it.
    expect(frontMatter?.[1]).toContain(`name: ${name}`);
    const text = baseSkill(name);
    expect(text).toBe(raw.slice(frontMatter![0].length).trim());
    expect(text.length).toBeGreaterThan(0);
    expect(text).not.toContain(`name: ${name}`);
    // A second read returns the same text.
    expect(baseSkill(name)).toBe(text);
  });

  it.each(SKILLS)('does not name a removed progression tool in %s', (name) => {
    for (const tool of REMOVED_TOOLS) expect(baseSkill(name)).not.toContain(tool);
  });

  it('gives every Skill its own text', () => {
    expect(new Set(SKILLS.map(baseSkill)).size).toBe(SKILLS.length);
  });
});

describe('the platform Skill for a step', () => {
  const stages = installedProject({ id: 'greeting-python', version: '1.0.0' }).definition
    .milestones[0]!.stages;
  const expected: Record<string, BaseSkill> = {
    teaching: 'pbl-teach',
    dialogue: 'pbl-decide',
    plan: 'pbl-plan',
    code: 'pbl-code',
    tests: 'pbl-check',
    quiz: 'pbl-check',
    recap: 'pbl-recap',
  };

  it('covers the seven steps of a milestone', () => {
    expect(stages.map((stage) => stageStep(stage))).toEqual(Object.keys(expected));
    expect(stages.map((stage) => stepSkill(stage, false))).toEqual(Object.values(expected));
  });

  it('uses the repair Skill for a test step under repair, and for no tutor-led step', () => {
    const step = (name: string) => stages.find((stage) => stageStep(stage) === name)!;
    expect(stepSkill(step('tests'), true)).toBe('pbl-repair');
    for (const name of ['teaching', 'dialogue', 'plan', 'code', 'recap'])
      expect(stepSkill(step(name), true)).toBe(expected[name]);
  });

  it.each(['greeting-python-lab', 'greeting-java'])(
    'maps every step of %s by its kind, whatever the course names its guidance',
    (id) => {
      const { definition } = installedProject({ id, version: '1.2.0' });
      const all: StageDefinition[] = definition.milestones.flatMap((milestone) => milestone.stages);
      expect(all.length).toBeGreaterThan(0);
      for (const stage of all) expect(stepSkill(stage, false)).toBe(expected[stageStep(stage)]);
    },
  );
});
