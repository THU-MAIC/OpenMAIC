import type { Scene } from '@/lib/types/stage';
import { isPBLV3Reference } from '@openmaic/dsl';
import { hasPBLProjectV2Containers } from '../types';
import { resolvePBLContent, upgradeLegacyPBLConfigToProjectV2 } from '@/lib/pbl/legacy/read';
import { applyLearnerState, extractLearnerState, stripToDesignTemplate } from './learner-state';

/** The scene as document persistence stores it: learner state stripped from a v2 project. */
export function pblSceneAsPersisted(scene: Scene): Scene {
  const content = scene.content;
  if (content.type !== 'pbl') return scene;
  const resolved = resolvePBLContent(content);
  if (resolved.kind !== 'v2') return scene;
  const designTemplate = stripToDesignTemplate(resolved.projectV2);
  return {
    ...scene,
    content: {
      ...content,
      projectV2: designTemplate,
    },
  } as Scene;
}

/** A duplicate or portable archive starts a new study. In contrast to saving
 * the original course, even a legacy mirror may not carry the learner's chat. */
export function projectDesignForCopy(scene: Scene): Scene {
  const content = scene.content;
  if (content.type !== 'pbl') return scene;
  if (isPBLV3Reference(content.projectV3)) {
    return {
      ...scene,
      type: 'pbl',
      content: { type: 'pbl', projectV3: structuredClone(content.projectV3) },
    };
  }
  const source = resolvePBLContent(content);
  const project =
    source.kind === 'legacy'
      ? upgradeLegacyPBLConfigToProjectV2(source.projectConfig)
      : content.projectV2;
  // Preserve unfinished authoring shells too. An unreadable payload cannot be
  // safely separated into design and learner work, so do not copy its bytes.
  if (!project || !hasPBLProjectV2Containers(project)) {
    return { ...scene, type: 'pbl', content: { type: 'pbl' } };
  }
  const projectV2 = stripToDesignTemplate(project);
  if (project.status === 'designing' || project.status === 'review')
    projectV2.status = project.status;
  return { ...scene, type: 'pbl', content: { type: 'pbl', projectV2 } };
}

/**
 * `target`'s design with `current`'s learner state: what undoing a change to a v2
 * project's design should land on. Learner work is not on the timeline, so a step
 * must not take back what a learner did since.
 */
export function withLearnerStateOf(target: Scene, current: Scene): Scene {
  if (target.content.type !== 'pbl' || current.content.type !== 'pbl') return target;
  const next = resolvePBLContent(target.content);
  const now = resolvePBLContent(current.content);
  if (next.kind !== 'v2' || now.kind !== 'v2') return target;
  return {
    ...target,
    content: {
      ...target.content,
      projectV2: applyLearnerState(next.projectV2, extractLearnerState(now.projectV2)),
    },
  } as Scene;
}
