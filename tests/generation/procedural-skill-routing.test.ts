import { describe, expect, test } from 'vitest';

import { generateSceneContent, generateWidgetContent, type AICallFn } from '@openmaic/generation';
import type { SceneOutline } from '@/lib/types/generation';

describe('procedural-skill widget content routing', () => {
  test('refuses procedural-skill content generation without calling the model', async () => {
    const aiCall: AICallFn = async () => {
      throw new Error('procedural-skill prompt should not be called');
    };

    const outline = createProceduralSkillOutline();

    await expect(generateWidgetContent(outline, aiCall)).resolves.toBeNull();
    await expect(generateSceneContent(outline, aiCall)).resolves.toBeNull();
  });
});

function createProceduralSkillOutline(): SceneOutline {
  return {
    id: 'scene-procedural-skill',
    type: 'interactive',
    title: 'Device Calibration Practice',
    description: 'Practice a generic calibration procedure with step feedback.',
    keyPoints: ['Follow steps in order', 'Check each success criterion'],
    order: 1,
    widgetType: 'procedural-skill',
    widgetOutline: {
      concept: 'calibration procedure',
      procedureType: 'operation',
      task: 'Calibrate a training device',
      tools: ['multimeter', 'checklist'],
      steps: ['Inspect the device', 'Connect the tool', 'Confirm the reading'],
      successCriteria: ['No visible damage', 'Reading is within range'],
      errorConsequences: ['Unsafe readings require stopping and rechecking'],
    },
  };
}
