import { describe, expect, it } from 'vitest';
import type { SpeechAction } from '@/lib/types/action';
import type { Scene } from '@/lib/types/stage';
import type { WorkbenchEvent } from '@/lib/workbench/session-store';
import {
  applyGenerateTtsResultToScenes,
  didRegisterVoiceToolSucceed,
} from '@/lib/workbench/tts-stage-sync';

function scene(id: string, actions: SpeechAction[]): Scene {
  return {
    id,
    stageId: 'stage-1',
    order: 1,
    title: id,
    type: 'slide',
    content: { type: 'slide', canvas: { id: `canvas-${id}`, elements: [] } },
    actions,
  } as unknown as Scene;
}

function toolEnd(overrides: Record<string, unknown> = {}): WorkbenchEvent {
  return {
    id: 10,
    ts: 100,
    attempt: 1,
    type: 'tool_execution_end',
    data: {
      toolName: 'generate_tts',
      result: {
        details: {
          stageId: 'stage-1',
          sceneId: 'scene-1',
          sceneActions: [
            {
              id: 'speech-1_tts_1',
              type: 'speech',
              text: 'fresh narration',
              audioId: 'tts_s1_speech-1_tts_1',
              audioUrl: '/api/classroom-media/stage-1/audio/fresh.mp3',
            },
          ],
        },
      },
      ...overrides,
    },
  };
}

function apply(
  scenes: readonly Scene[],
  event: WorkbenchEvent = toolEnd(),
  loadedStageId = 'stage-1',
  sceneHasUnsavedEdit?: (sceneId: string) => boolean,
) {
  return applyGenerateTtsResultToScenes(scenes, event, loadedStageId, sceneHasUnsavedEdit);
}

describe('generate_tts live stage synchronization', () => {
  it('replaces the matching scene actions with the persisted post-synthesis actions', () => {
    const original = [
      scene('scene-1', [{ id: 'speech-1', type: 'speech', text: 'stale narration' }]),
      scene('scene-2', [{ id: 'speech-2', type: 'speech', text: 'untouched' }]),
    ];

    const next = apply(original);

    expect(next).not.toBe(original);
    expect(next[0]?.actions).toEqual([
      expect.objectContaining({
        id: 'speech-1_tts_1',
        audioId: 'tts_s1_speech-1_tts_1',
        audioUrl: '/api/classroom-media/stage-1/audio/fresh.mp3',
      }),
    ]);
    expect(next[1]).toBe(original[1]);
  });

  it('ignores failed, unrelated, and malformed completion events', () => {
    const original = [scene('scene-1', [{ id: 'speech-1', type: 'speech', text: 'original' }])];

    expect(apply(original, toolEnd({ isError: true }))).toBe(original);
    expect(apply(original, toolEnd({ toolName: 'edit_actions' }))).toBe(original);
    expect(apply(original, toolEnd({ result: { details: { sceneId: 'scene-1' } } }))).toBe(
      original,
    );
    expect(
      apply(
        original,
        toolEnd({
          result: {
            details: {
              sceneId: 'scene-1',
              sceneActions: [{ id: 'speech-1', type: 'speech', text: 'foreign' }],
            },
          },
        }),
      ),
    ).toBe(original);
  });

  it('does not overwrite a loaded course when generate_tts targeted another course with the same sceneId', () => {
    const original = [
      scene('scene-p1', [{ id: 'speech-a', type: 'speech', text: 'course A narration' }]),
    ];
    const foreign = toolEnd({
      result: {
        details: {
          stageId: 'stage-B',
          sceneId: 'scene-p1',
          sceneActions: [
            {
              id: 'speech-b',
              type: 'speech',
              text: 'course B narration',
              audioId: 'tts-b',
              audioUrl: '/api/classroom-media/stage-B/audio/b.mp3',
            },
          ],
        },
      },
    });

    expect(apply(original, foreign, 'stage-1')).toBe(original);
  });

  it('does not replace live scene actions with a replayed backlog TTS snapshot', () => {
    const original = [
      scene('scene-1', [
        { id: 'speech-edited', type: 'speech', text: 'later patch_stage rewrite' },
      ]),
    ];
    const backlog = { ...toolEnd(), phase: 'backlog' } as WorkbenchEvent;

    expect(apply(original, backlog)).toBe(original);
  });

  it('still folds a live generate_tts completion after reconnect tagging', () => {
    const original = [
      scene('scene-1', [{ id: 'speech-1', type: 'speech', text: 'stale narration' }]),
    ];
    const live = { ...toolEnd(), phase: 'live' } as WorkbenchEvent;

    const next = apply(original, live);

    expect(next).not.toBe(original);
    expect(next[0]?.actions).toEqual([
      expect.objectContaining({
        id: 'speech-1_tts_1',
        audioId: 'tts_s1_speech-1_tts_1',
      }),
    ]);
  });

  it('keeps pending local action edits on a dirty scene instead of replacing them', () => {
    const original = [
      scene('scene-1', [
        { id: 'speech-1', type: 'speech', text: 'pending local rewrite' },
        { id: 'speech-local', type: 'speech', text: 'queued extra line' },
      ]),
    ];

    const next = apply(original, toolEnd(), 'stage-1', (sceneId) => sceneId === 'scene-1');

    expect(next[0]?.actions).toEqual([
      expect.objectContaining({ id: 'speech-1', text: 'pending local rewrite' }),
      expect.objectContaining({ id: 'speech-local', text: 'queued extra line' }),
    ]);
  });

  it('stamps matching narration audio onto a dirty scene without dropping pending local actions', () => {
    const original = [
      scene('scene-1', [
        { id: 'speech-1', type: 'speech', text: 'Hello there' },
        { id: 'speech-local', type: 'speech', text: 'queued extra line' },
      ]),
    ];
    const event = toolEnd({
      result: {
        details: {
          stageId: 'stage-1',
          sceneId: 'scene-1',
          sceneActions: [
            {
              id: 'speech-1',
              type: 'speech',
              text: 'Hello there',
              audioId: 'tts-new',
              audioUrl: '/api/classroom-media/stage-1/audio/fresh.mp3',
            },
          ],
        },
      },
    });

    const next = apply(original, event, 'stage-1', (sceneId) => sceneId === 'scene-1');

    expect(next[0]?.actions).toEqual([
      expect.objectContaining({
        id: 'speech-1',
        text: 'Hello there',
        audioId: 'tts-new',
        audioUrl: '/api/classroom-media/stage-1/audio/fresh.mp3',
      }),
      expect.objectContaining({ id: 'speech-local', text: 'queued extra line' }),
    ]);
  });
});

describe('register_voice live completion detection', () => {
  const registerEnd = (overrides: Record<string, unknown> = {}): WorkbenchEvent =>
    toolEnd({
      toolName: 'register_voice',
      result: {
        details: {
          providerId: 'elevenlabs-tts',
          voiceId: 'clone-123',
          name: 'Professor',
        },
      },
      ...overrides,
    });

  it('recognizes a completed register_voice tool result', () => {
    expect(didRegisterVoiceToolSucceed(registerEnd())).toBe(true);
  });

  it('ignores errors, verification-pending responses, and unrelated tools', () => {
    expect(didRegisterVoiceToolSucceed(registerEnd({ isError: true }))).toBe(false);
    expect(
      didRegisterVoiceToolSucceed(
        registerEnd({
          result: {
            details: {
              providerId: 'elevenlabs-tts',
              voiceId: 'clone-123',
              registered: false,
              requiresVerification: true,
            },
          },
        }),
      ),
    ).toBe(false);
    expect(didRegisterVoiceToolSucceed(registerEnd({ result: { details: {} } }))).toBe(false);
    expect(didRegisterVoiceToolSucceed(toolEnd())).toBe(false);
  });
});
