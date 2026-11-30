import { describe, expect, it, vi } from 'vitest';
import type { AgentSessionMaterial } from '@openmaic/storage';

const mocks = vi.hoisted(() => ({
  persist: vi.fn(async () => '/api/classroom-media/stage-a/media/image.png'),
}));

vi.mock('@/lib/server/classroom-media-bytes', () => ({
  persistClassroomMediaBytes: mocks.persist,
}));

import { buildMaterialMediaTool } from '@/lib/server/agent-runtime/material-media';
import { buildScenePreviewTools } from '@/lib/server/agent-runtime/scene-preview';
import { toModelMessages } from '@/lib/agent/runtime/stream-fn';
import type { CourseStore } from '@/lib/server/agent-runtime/course-tools';

function textOf(result: unknown): string {
  return (result as { content: Array<{ text: string }> }).content[0]!.text;
}

describe('generation media tools', () => {
  it('copies session-scoped media bytes into a new pool entry of the run owner', async () => {
    const readRawBytes = vi.fn(async () => ({
      bytes: Buffer.from([1, 2, 3]),
      mime: 'image/png',
    }));
    const material = {
      id: 'mat_image',
      sessionId: 'session-a',
      kind: 'image',
      title: 'Image',
      sourceUrl: null,
      textAssetId: null,
      rawAssetId: 'ast_session_media',
      textChars: 0,
      derivedFrom: null,
      extraction: { status: 'done', attempts: 0 },
      createdAt: new Date(0).toISOString(),
    } satisfies AgentSessionMaterial;
    const storeAsset = vi.fn(async () => ({
      status: 'stored' as const,
      assetId: 'ast_course_copy',
    }));
    const tool = buildMaterialMediaTool({
      sessionId: 'session-a',
      ownerId: 'owner-a',
      storeAsset,
      getMaterial: vi.fn(async (sessionId) => (sessionId === 'session-a' ? material : null)),
      readRawBytes,
    });
    const response = await tool.execute('promote', {
      materialId: material.id,
      stageId: 'stage-a',
    } as never);
    expect(readRawBytes).toHaveBeenCalledWith('session-a', 'ast_session_media');
    expect(storeAsset).toHaveBeenCalledWith({
      ownerId: 'owner-a',
      stageId: 'stage-a',
      bytes: Buffer.from([1, 2, 3]),
      mimeType: 'image/png',
      kind: 'image',
    });
    expect(mocks.persist).not.toHaveBeenCalled();
    expect(response.details).toMatchObject({ src: 'ast_course_copy', mimeType: 'image/png' });
  });

  it('renders only a page visible through the bound course store', async () => {
    const fetchPreview = vi.fn(async () => new Response(new Uint8Array([137, 80, 78, 71])));
    const ownedStore = {
      loadDocument: vi.fn(async () => ({
        stage: { id: 'stage-a', name: 'Stage A' },
        scenes: [
          {
            id: 'scene-a',
            stageId: 'stage-a',
            order: 1,
            title: 'A',
            type: 'slide',
            content: { type: 'slide' },
            actions: [],
          },
        ],
      })),
    } as unknown as CourseStore;
    const [owned] = buildScenePreviewTools({
      store: ownedStore,
      stageAccess: async () => ({ kind: 'owned' as const }),
      ownerId: 'user:u1',
      renderService: { url: 'http://render.test' },
      fetchPreview: fetchPreview as typeof fetch,
    });
    const rendered = await owned!.execute('preview', {
      stageId: 'stage-a',
      sceneId: 'scene-a',
    } as never);
    expect(rendered.content[0]).toMatchObject({ type: 'image', mimeType: 'image/png' });
    // A successful render must remain visible after the shared LLM adapter,
    // not become an empty tool receipt on the next agent turn.
    const modelMessages = toModelMessages(
      [
        {
          role: 'toolResult',
          toolCallId: 'preview',
          toolName: owned!.name,
          content: rendered.content,
          isError: false,
          timestamp: 0,
        },
      ],
      { includeToolImages: true },
    );
    expect(modelMessages[0]).toMatchObject({
      role: 'tool',
      content: [{ type: 'tool-result', toolCallId: 'preview' }],
    });
    expect(modelMessages[1]).toMatchObject({
      role: 'user',
      content: [
        { type: 'text', text: expect.stringContaining('render_scene_preview') },
        { type: 'image', image: 'iVBORw==', mediaType: 'image/png' },
      ],
    });

    const foreignStore = { loadDocument: vi.fn(async () => null) } as unknown as CourseStore;
    const [foreign] = buildScenePreviewTools({
      store: foreignStore,
      stageAccess: async () => ({ kind: 'foreign' as const }),
      ownerId: 'user:u1',
      renderService: { url: 'http://render.test' },
      fetchPreview: fetchPreview as typeof fetch,
    });
    const refused = await foreign!.execute('foreign', {
      stageId: 'stage-b',
      sceneId: 'scene-a',
    } as never);
    expect(refused).toMatchObject({ isError: true });
    expect(textOf(refused)).toContain('course not found or not owned');
    // The owner probe refuses BEFORE the store is touched: the foreign call
    // added no render request beyond the successful owned call above.
    expect(fetchPreview).toHaveBeenCalledTimes(1);
  });

  it.each([
    [undefined, '找不到这份媒体资料，或它没有可用的媒体文件。'],
    ['en-US', 'Media material not found or has no media bytes.'],
  ] as const)(
    'turns an ast_ asset id into a pointer without copying, and localizes missing materials (locale=%s)',
    async (locale, missingText) => {
      const storeAsset = vi.fn();
      const resolveMaterial = vi.fn(async () => null);
      const tool = buildMaterialMediaTool({
        sessionId: 'session-a',
        ownerId: 'owner-a',
        storeAsset,
        resolveMaterial,
        ...(locale ? { locale: () => locale } : {}),
      });
      const response = await tool.execute('asset', {
        materialId: 'ast_generated_image',
        stageId: 'stage-a',
      } as never);
      expect(response).toMatchObject({
        isError: true,
        details: { materialId: 'ast_generated_image', error: 'asset-id-not-material' },
      });
      expect(textOf(response)).toContain('already a usable src');
      expect(textOf(response)).toContain('patch_stage');
      expect(storeAsset).not.toHaveBeenCalled();

      // Asset-ID recovery stays in English; unknown materials use the current locale.
      const missing = await tool.execute('missing', {
        materialId: 'mat_gone',
        stageId: 'stage-a',
      } as never);
      expect(textOf(missing)).toBe(missingText);
    },
  );

  it('resolves a preview by page order or read_stage path and lists pages on a miss', async () => {
    const bodies: Array<{ scene: { id: string }; viewport: Record<string, number> }> = [];
    const fetchPreview = vi.fn(async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return new Response(new Uint8Array([137, 80, 78, 71]));
    });
    const page = (id: string, order: number) => ({
      id,
      stageId: 'stage-a',
      order,
      title: id,
      type: 'slide',
      content: { type: 'slide' },
      actions: [],
    });
    const store = {
      loadDocument: vi.fn(async () => ({
        stage: { id: 'stage-a', name: 'Stage A' },
        scenes: [page('scene-dup-1', 2), page('scene-a', 1)],
      })),
    } as unknown as CourseStore;
    const [tool] = buildScenePreviewTools({
      store,
      stageAccess: async () => ({ kind: 'owned' as const }),
      ownerId: 'user:u1',
      renderService: { url: 'http://render.test' },
      fetchPreview: fetchPreview as unknown as typeof fetch,
    });

    const byOrder = await tool!.execute('order', { stageId: 'stage-a', sceneId: '2' } as never);
    expect(byOrder.details).toMatchObject({ sceneId: 'scene-dup-1', order: 2 });
    const byPath = await tool!.execute('path', {
      stageId: 'stage-a',
      sceneId: '/scenes/scene-a',
    } as never);
    expect(byPath.details).toMatchObject({ sceneId: 'scene-a', order: 1 });
    expect(bodies.map((body) => body.scene.id)).toEqual(['scene-dup-1', 'scene-a']);

    const miss = await tool!.execute('miss', { stageId: 'stage-a', sceneId: 'stage-a' } as never);
    expect(miss).toMatchObject({ isError: true });
    expect(textOf(miss)).toContain('pages (order=id): 1=scene-a, 2=scene-dup-1');
    expect(fetchPreview).toHaveBeenCalledTimes(2);
  });

  it('previews an imported course, whose orders start at 0, by 1-based page', async () => {
    const bodies: Array<{ scene: { id: string } }> = [];
    const fetchPreview = vi.fn(async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return new Response(new Uint8Array([137, 80, 78, 71]));
    });
    const page = (id: string, order: number) => ({
      id,
      stageId: 'stage-a',
      order,
      title: id,
      type: 'slide',
      content: { type: 'slide' },
      actions: [],
    });
    const store = {
      loadDocument: vi.fn(async () => ({
        stage: { id: 'stage-a', name: 'Stage A' },
        scenes: [page('imported-1', 0), page('imported-2', 1)],
      })),
    } as unknown as CourseStore;
    const [tool] = buildScenePreviewTools({
      store,
      stageAccess: async () => ({ kind: 'owned' as const }),
      ownerId: 'user:u1',
      renderService: { url: 'http://render.test' },
      fetchPreview: fetchPreview as unknown as typeof fetch,
    });

    const first = await tool!.execute('page-1', { stageId: 'stage-a', sceneId: '1' } as never);
    expect(first.details).toMatchObject({ sceneId: 'imported-1', order: 1 });
    const second = await tool!.execute('page-2', {
      stageId: 'stage-a',
      sceneId: '/scenes/2',
    } as never);
    expect(second.details).toMatchObject({ sceneId: 'imported-2', order: 2 });
    expect(bodies.map((body) => body.scene.id)).toEqual(['imported-1', 'imported-2']);

    const miss = await tool!.execute('page-3', { stageId: 'stage-a', sceneId: '3' } as never);
    expect(miss).toMatchObject({ isError: true });
    expect(textOf(miss)).toContain('pages (order=id): 1=imported-1, 2=imported-2');
  });

  it('always renders previews at device scale 1, whatever the call passes', async () => {
    const bodies: Array<{ viewport: Record<string, number> }> = [];
    const fetchPreview = vi.fn(async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return new Response(new Uint8Array([137, 80, 78, 71]));
    });
    const store = {
      loadDocument: vi.fn(async () => ({
        stage: { id: 'stage-a', name: 'Stage A' },
        scenes: [
          {
            id: 'scene-a',
            stageId: 'stage-a',
            order: 1,
            title: 'A',
            type: 'slide',
            content: { type: 'slide' },
            actions: [],
          },
        ],
      })),
    } as unknown as CourseStore;
    const [tool] = buildScenePreviewTools({
      store,
      stageAccess: async () => ({ kind: 'owned' as const }),
      ownerId: 'user:u1',
      renderService: { url: 'http://render.test' },
      fetchPreview: fetchPreview as unknown as typeof fetch,
    });
    // The agent-facing schema no longer offers a scale factor.
    expect(JSON.stringify(tool!.parameters)).not.toContain('deviceScaleFactor');
    await tool!.execute('scaled', {
      stageId: 'stage-a',
      sceneId: 'scene-a',
      viewport: { width: 1280, height: 720, deviceScaleFactor: 2 },
    } as never);
    expect(bodies[0]!.viewport).toEqual({ width: 1280, height: 720, deviceScaleFactor: 1 });
  });

  it('omits preview when the render service is not configured', () => {
    expect(
      buildScenePreviewTools({
        store: {} as CourseStore,
        stageAccess: async () => ({ kind: 'owned' as const }),
        ownerId: 'user:u1',
        renderService: { error: 'not_configured' },
      }),
    ).toEqual([]);
  });
});
