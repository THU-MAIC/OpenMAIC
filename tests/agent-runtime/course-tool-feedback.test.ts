import { describe, expect, it } from 'vitest';
import { toModelMessages } from '@/lib/agent/runtime/stream-fn';
import { estimateFullContextTokens } from '@/lib/agent/runtime/compaction-runtime';
import {
  courseToolFeedback,
  type CourseToolFeedback,
} from '@/lib/server/agent-runtime/course-tool-feedback';

const scene = { id: 'scene-a', order: 2, type: 'slide', title: 'Luz "azul"\n🌤️' } as const;
const audio = { generated: 2, skipped: 1, failed: 1, reason: 'PRIVATE' };
const fullScene = { ...scene, content: { html: 'PRIVATE' }, actions: ['PRIVATE'] };

function message(input: CourseToolFeedback) {
  return {
    role: 'toolResult' as const,
    toolName: input.operation,
    toolCallId: 'call-1',
    timestamp: 1,
    details: { rawProviderResponse: 'PRIVATE' },
    ...courseToolFeedback(input),
  };
}

describe('course tool feedback at the model boundary', () => {
  it('keeps both ids when positions coincide, without forwarding details or scene content', () => {
    const second = { ...scene, id: 'scene-b' };
    const result = message({ success: true, operation: 'list_scenes', pages: [fullScene, second] });
    const restored = JSON.parse(JSON.stringify(result));
    expect(restored.details).toEqual(result.details);
    const visible = toModelMessages([restored]);
    expect(visible).toMatchObject([
      {
        role: 'tool',
        content: [
          {
            toolCallId: 'call-1',
            toolName: 'list_scenes',
            output: {
              type: 'text',
              value: JSON.stringify({
                success: true,
                operation: 'list_scenes',
                pageCount: 2,
                pages: [scene, second],
              }),
            },
          },
        ],
      },
    ]);
    expect(JSON.stringify(visible)).not.toContain('PRIVATE');
  });

  it('reports a confirmed empty list without inventing a page', () => {
    const result = message({ success: true, operation: 'list_scenes', pages: [] });
    expect(JSON.parse(result.content[0]!.text)).toMatchObject({ pages: [], pageCount: 0 });
  });

  it('bounds labels by code point without changing the identifier', () => {
    const page = { ...scene, title: '🌤'.repeat(121) };
    const result = message({ success: true, operation: 'edit_deck', op: 'reorder', pages: [page] });
    expect(JSON.parse(result.content[0]!.text)).toMatchObject({
      op: 'reorder',
      pageCount: 1,
      pages: [{ id: scene.id, title: '🌤'.repeat(120), titleTruncated: true }],
    });
  });

  it.each([
    { operation: 'generate_scene', scene: fullScene, actionCount: 2, pendingMedia: 1 },
    { operation: 'duplicate_scene', scene: fullScene },
    { operation: 'edit_deck', op: 'insert', scene: fullScene },
    { operation: 'edit_deck', op: 'retitle', scene: fullScene },
    { operation: 'patch_stage', scene: fullScene, appliedOps: 2 },
    { operation: 'generate_actions', scene: fullScene, actionCount: 3, audio },
    { operation: 'generate_tts', scene: fullScene, audio },
  ] as const)('projects persisted fields for $operation', (input) => {
    const result = message({ ...input, success: true });
    expect(result.isError).toBe(false);
    const text = result.content[0]!.text;
    expect(text).not.toContain('PRIVATE');
    expect(JSON.parse(text)).toMatchObject({ success: true, operation: input.operation, scene });
    if ('audio' in input)
      expect(JSON.parse(text).audio).toEqual({ generated: 2, skipped: 1, failed: 1 });
  });

  it('distinguishes a deleted id from an active scene', () => {
    const result = message({
      success: true,
      operation: 'edit_deck',
      op: 'delete',
      deletedId: scene.id,
      pageCount: 3,
    });
    expect(JSON.parse(result.content[0]!.text)).toEqual({
      success: true,
      operation: 'edit_deck',
      op: 'delete',
      deletedId: scene.id,
      pageCount: 3,
    });
  });

  it('keeps errors on the error-text channel with safe recovery guidance', () => {
    const result = message({ success: false, operation: 'generate_tts', code: 'page-not-found' });
    expect(result.isError).toBe(true);
    const visible = toModelMessages([result]);
    expect(visible).toMatchObject([
      {
        content: [
          { output: { type: 'error-text', value: expect.stringContaining('list_scenes') } },
        ],
      },
    ]);
    expect(JSON.stringify(visible)).not.toContain('PRIVATE');
  });

  it('accounts for internal details in context budgeting even when invisible to the model', () => {
    const base = message({ success: true, operation: 'list_scenes', pages: [scene] });
    const larger = { ...base, details: { rawProviderResponse: 'x'.repeat(4096) } };
    expect(toModelMessages([larger])).toEqual(toModelMessages([base]));
    expect(estimateFullContextTokens({ messages: [larger] })).toBeGreaterThan(
      estimateFullContextTokens({ messages: [base] }),
    );
  });
});
