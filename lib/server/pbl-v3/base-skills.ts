import 'server-only';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { StageDefinition } from '@/lib/pbl/v3/domain/project/project-schema';

/**
 * The platform's own teaching Skills, shared by every project. They live as Markdown under
 * `skills/pbl/<name>/SKILL.md` so the people who write and review teaching guidance read the
 * same text the model does. Course packages carry only their project's content.
 *
 * The tutor and step Skills load when a run starts. A board read can supply the explanation guide.
 */
export type BaseSkill =
  /** Who the tutor is and how a turn works. Every request of every step. */
  | 'pbl-tutor'
  /** Teaching at the whiteboard. Available on demand when the whiteboard is enabled. */
  | 'pbl-explanation'
  /** One per learning step; see {@link stepSkill}. */
  | 'pbl-teach'
  | 'pbl-decide'
  | 'pbl-project-opening'
  | 'pbl-plan'
  | 'pbl-code'
  | 'pbl-check'
  | 'pbl-repair'
  | 'pbl-recap';

const loaded = new Map<BaseSkill, string>();

export function baseSkill(name: BaseSkill): string {
  let text = loaded.get(name);
  if (text === undefined) {
    text = readFileSync(path.join(process.cwd(), 'skills/pbl', name, 'SKILL.md'), 'utf8')
      .replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '')
      .trim();
    loaded.set(name, text);
  }
  return text;
}

/** The platform Skill for the step a role is working in. */
export function stepSkill(stage: StageDefinition, repairing: boolean): BaseSkill {
  if (stage.kind === 'mentor_say') return stage.agent === 'discussion' ? 'pbl-teach' : 'pbl-recap';
  if (stage.kind === 'produce') return stage.writes === 'plan' ? 'pbl-plan' : 'pbl-code';
  if (stage.kind === 'dialogue') return 'pbl-decide';
  return repairing ? 'pbl-repair' : 'pbl-check';
}
