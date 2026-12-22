import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Check } from 'typebox/value';
import { validateToolArguments } from '@earendil-works/pi-ai';

import {
  buildCourseAllowlist,
  buildDslCourseToolset,
} from '@/lib/server/agent-runtime/course-tools';
import { liveVideoOptions } from '@/lib/server/media/video-registry';
import { MAX_GENERATED_VIDEO_BYTES } from '@/lib/server/agent-runtime/generate-video';
import {
  clearPendingMediaTasks,
  getPendingMediaTask,
  listPendingMediaTasks,
} from '@/lib/server/agent-runtime/pending-media';
import type { MediaReadyLifecycleData } from '@/lib/agent-runtime/lifecycle';

const mocks = vi.hoisted(() => ({
  recordGenerationUsage: vi.fn().mockResolvedValue(undefined),
  mkdir: vi.fn().mockResolvedValue(undefined),
  writeFile: vi.fn().mockResolvedValue(undefined),
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('@/lib/server/usage-storage', () => ({
  recordGenerationUsage: mocks.recordGenerationUsage,
}));
vi.mock('node:fs', () => ({ promises: { mkdir: mocks.mkdir, writeFile: mocks.writeFile } }));
vi.mock('@/lib/server/ssrf-guard', () => ({ validateUrlForSSRF: async () => null }));
// These tests cover storage and lifecycle; the provider-URL download policy
// (HTTPS, strict public addresses, pinned transport) is covered in
// tests/server/provider-result-fetch.test.ts. Delegate to the stubbed fetch.
vi.mock('@/lib/server/provider-result-fetch', () => ({
  fetchProviderResultUrl: (url: string, init?: { signal?: AbortSignal }) =>
    globalThis.fetch(url, init),
}));
vi.mock('@/lib/logger', () => ({ createLogger: () => mocks.log }));

import {
  buildGenerateVideoTool,
  defaultPersistGeneratedVideo,
  GenerateVideoParams,
  type GenerateVideoToolDeps,
  patchStageVideoPlaceholder,
} from '@/lib/server/agent-runtime/generate-video';
import { createFakeAssetStore } from './_fake-asset-store';
import { makeDocument, makeSlideScene } from './_stage-fixtures';
import { createFakeDocumentStore } from './_fake-document-store';
import type { AppScene } from '@/lib/types/stage';
import type { PPTVideoElement } from '@openmaic/dsl';
import { resolveVideoMediaForElement } from '@/lib/media/media-task-resolution';

const providerConfig = {
  providerId: 'seedance' as const,
  apiKey: 'test-key',
  baseUrl: 'https://ark.cn-beijing.volces.com',
  model: 'doubao-seedance-2-0-260128',
};

const configured = () => ({ seedance: { models: [providerConfig.model] } });

function courseDeps(overrides: Record<string, unknown> = {}) {
  return {
    store: {} as never,
    onCheckpoint: () => undefined,
    sessionId: 'session-owner',
    ownerId: 'user:test-owner',
    stageAccess: async () => ({ kind: 'owned' as const }),
    ...overrides,
  };
}

/** A provider promise the test settles by hand. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

type ToolResult = {
  isError?: boolean;
  content: { text: string }[];
  details: Record<string, unknown>;
};

describe('generate_video tool', () => {
  beforeEach(() => {
    clearPendingMediaTasks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    clearPendingMediaTasks();
  });

  it('validates the provider-supported request shape', () => {
    expect(
      Check(GenerateVideoParams, {
        stageId: 'stage-owner',
        prompt: 'A microscope rotating slowly',
        aspectRatio: '9:16',
        durationSec: 5,
        resolution: '720p',
      }),
    ).toBe(true);
    expect(Check(GenerateVideoParams, { stageId: 'stage-owner', prompt: '' })).toBe(false);
    expect(Check(GenerateVideoParams, { prompt: 'motion' })).toBe(false);
    expect(
      Check(GenerateVideoParams, {
        stageId: 'stage-owner',
        prompt: 'motion',
        resolution: '4k',
      }),
    ).toBe(false);
    // Values only per-model schemas offer stay out of the generic one.
    for (const resolution of ['768p', '2k']) {
      expect(
        Check(GenerateVideoParams, { stageId: 'stage-owner', prompt: 'motion', resolution }),
      ).toBe(false);
    }
    for (const aspectRatio of ['3:2', '2:3', '5:2', '4:5', '5:4', '9:21']) {
      expect(
        Check(GenerateVideoParams, { stageId: 'stage-owner', prompt: 'motion', aspectRatio }),
      ).toBe(false);
    }
  });

  it('is absent from registration and the allowlist when no provider is configured', () => {
    const deps = courseDeps({
      getConfiguredVideoProviders: () => ({}),
      resolveVideoProviderConfig: () => providerConfig,
    });
    expect(buildDslCourseToolset(deps).map((tool) => tool.name)).not.toContain('generate_video');
    expect(buildCourseAllowlist(deps)).not.toContain('generate_video');
  });

  it('registers when a configured provider has its required API key', () => {
    const deps = courseDeps({
      getConfiguredVideoProviders: configured,
      resolveVideoProviderConfig: () => providerConfig,
    });
    expect(buildDslCourseToolset(deps).map((tool) => tool.name)).toContain('generate_video');
    expect(buildCourseAllowlist(deps)).toContain('generate_video');
  });

  it('fails loud when the server resolves no model for a model-bearing provider', async () => {
    const generateConfiguredVideo = vi.fn();
    const tool = buildGenerateVideoTool({
      getConfiguredVideoProviders: () => ({ seedance: { models: [] } }),
      resolveVideoProviderConfig: () => ({
        providerId: 'seedance',
        apiKey: 'test-key',
        model: undefined,
      }),
      generateConfiguredVideo,
    });
    const result = (await tool.execute('call-1', {
      stageId: 'stage-owner',
      prompt: 'motion',
    })) as ToolResult;
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('no model is configured');
    expect(result.details.reason).toBe('missing-model');
    // Never a silent adapter default: the provider is not called, and no
    // background job is registered.
    expect(generateConfiguredVideo).not.toHaveBeenCalled();
  });

  it('returns immediately with a placeholder while the provider runs in the background', async () => {
    const providerCall = deferred<{
      url: string;
      duration: number;
      width: number;
      height: number;
    }>();
    const generateConfiguredVideo = vi.fn().mockReturnValue(providerCall.promise);
    const persistGeneratedVideo = vi.fn().mockResolvedValue({
      src: 'ast_video_1',
      mime: 'video/webm',
    });
    const emitMediaReady = vi.fn();
    const tool = buildGenerateVideoTool({
      sessionId: 'session-owner',
      ownerId: 'user:test-owner',
      getConfiguredVideoProviders: configured,
      resolveVideoProviderConfig: () => providerConfig,
      generateConfiguredVideo,
      persistGeneratedVideo,
      emitMediaReady,
    });

    const result = (await tool.execute('call-1', {
      stageId: 'stage-owner',
      prompt: 'A microscope rotating slowly',
      aspectRatio: '16:9',
      durationSec: 5,
      resolution: '720p',
    })) as ToolResult;

    // The tool call never awaited the still-pending provider promise.
    expect(result.isError).toBeUndefined();
    const ref = result.details.ref as string;
    expect(ref).toMatch(/^gen_vid_[\w-]+$/);
    expect(result.details).toEqual({ ref, stageId: 'stage-owner', status: 'generating' });
    expect(result.content[0].text).toContain('background');
    expect(result.content[0].text).toContain('patch_stage');
    // The job kicked off synchronously (provider called) and is registered.
    expect(generateConfiguredVideo).toHaveBeenCalledWith(
      providerConfig,
      expect.objectContaining({
        prompt: 'A microscope rotating slowly',
        aspectRatio: '16:9',
        duration: 5,
        resolution: '720p',
        stageId: 'stage-owner',
        signal: expect.any(AbortSignal),
      }),
    );
    expect(getPendingMediaTask(ref)).toMatchObject({
      status: 'generating',
      stageId: 'stage-owner',
      sessionId: 'session-owner',
      provider: 'seedance',
    });
    // Nothing has completed yet: no persist, no event.
    expect(persistGeneratedVideo).not.toHaveBeenCalled();
    expect(emitMediaReady).not.toHaveBeenCalled();

    providerCall.resolve({
      url: 'https://cdn.example.com/generated/lesson.webm',
      duration: 5,
      width: 1280,
      height: 720,
    });
    await vi.waitFor(() => expect(emitMediaReady).toHaveBeenCalledTimes(1));

    expect(persistGeneratedVideo).toHaveBeenCalledWith({
      result: expect.objectContaining({ url: 'https://cdn.example.com/generated/lesson.webm' }),
      stageId: 'stage-owner',
      ownerId: 'user:test-owner',
      signal: expect.any(AbortSignal),
    });
    // The completion event is provider-neutral, keyed by the placeholder ref.
    expect(emitMediaReady).toHaveBeenCalledWith('session-owner', {
      ref,
      stageId: 'stage-owner',
      status: 'done',
      src: 'ast_video_1',
      mime: 'video/webm',
      durationSec: 5,
    } satisfies MediaReadyLifecycleData);
    expect(getPendingMediaTask(ref)).toMatchObject({ status: 'done' });
    expect(mocks.recordGenerationUsage).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'video', unit: 'second', quantity: 5 }),
    );
    expect(mocks.log.info).toHaveBeenCalledWith(
      expect.stringMatching(/call-1[\s\S]*provider=seedance/),
    );
  });

  it('patches the persisted page element carrying the placeholder when the job completes', async () => {
    const fake = createFakeDocumentStore();
    const scene = makeSlideScene('scene-1', 'stage-owner', 1) as AppScene;
    (scene.content as { canvas: { elements: unknown[] } }).canvas.elements.push(
      {
        id: 'el-video',
        type: 'video',
        left: 0,
        top: 0,
        width: 400,
        height: 225,
        // The agent patches the placeholder on AFTER the tool returns; seeded
        // below once the ref is known.
        mediaRef: 'gen_vid_pending',
      },
      {
        id: 'el-other',
        type: 'video',
        left: 0,
        top: 0,
        width: 400,
        height: 225,
        src: 'https://cdn.example.com/existing.mp4',
      },
    );
    fake.docs.set('stage-owner', makeDocument('stage-owner', 'Course', [scene]));

    const providerCall = deferred<{
      url: string;
      duration: number;
      width: number;
      height: number;
    }>();
    const emitMediaReady = vi.fn();
    const tool = buildGenerateVideoTool({
      sessionId: 'session-owner',
      ownerId: 'user:test-owner',
      backgroundStore: fake.store,
      getConfiguredVideoProviders: configured,
      resolveVideoProviderConfig: () => providerConfig,
      generateConfiguredVideo: vi.fn().mockReturnValue(providerCall.promise),
      persistGeneratedVideo: vi.fn().mockResolvedValue({
        src: 'ast_video_1',
        mime: 'video/mp4',
        poster: 'ast_poster_1',
      }),
      emitMediaReady,
    });

    const result = (await tool.execute('call-1', {
      stageId: 'stage-owner',
      prompt: 'motion',
    })) as ToolResult;
    const ref = result.details.ref as string;
    // The agent's follow-up patch_stage: the element now carries the ref.
    const seeded = fake.docs.get('stage-owner')!.scenes[0]!;
    const element = (seeded.content as { canvas: { elements: { mediaRef?: string }[] } }).canvas
      .elements[0]!;
    element.mediaRef = ref;

    providerCall.resolve({
      url: 'https://cdn.example.com/generated/lesson.mp4',
      duration: 4,
      width: 1280,
      height: 720,
    });
    await vi.waitFor(() => expect(emitMediaReady).toHaveBeenCalledTimes(1));

    const persisted = await fake.store.getScene('stage-owner', 'scene-1');
    const elements = (persisted!.content as { canvas: { elements: unknown[] } }).canvas
      .elements as { id: string; src?: string; mediaRef?: string }[];
    // The placeholder element got the concrete src; the other video is untouched.
    // Both allocated ids land in the same putScene: that one write commits
    // the video entry and the poster entry together. The binding moves with
    // the bytes -- `mediaRef` carries the id too, because every resolver reads
    // it before `src` and would otherwise keep asking about a placeholder no
    // job is running for.
    expect(elements[0]).toMatchObject({
      id: 'el-video',
      mediaRef: 'ast_video_1',
      src: 'ast_video_1',
      poster: 'ast_poster_1',
    });
    expect(elements[0]?.mediaRef).not.toBe(ref);
    expect(elements[1]).toMatchObject({
      id: 'el-other',
      src: 'https://cdn.example.com/existing.mp4',
    });
    expect(emitMediaReady).toHaveBeenCalledWith(
      'session-owner',
      expect.objectContaining({ ref, status: 'done' }),
    );
  });

  it('still reports done when the document patch fails after persist', async () => {
    const fake = createFakeDocumentStore();
    const scene = makeSlideScene('scene-1', 'stage-owner', 1) as AppScene;
    (scene.content as { canvas: { elements: unknown[] } }).canvas.elements.push({
      id: 'el-video',
      type: 'video',
      mediaRef: 'gen_vid_pending',
    });
    fake.docs.set('stage-owner', makeDocument('stage-owner', 'Course', [scene]));
    vi.spyOn(fake.store, 'putScene').mockRejectedValue(new Error('write failed'));

    const providerCall = deferred<{
      url: string;
      duration: number;
      width: number;
      height: number;
    }>();
    const emitMediaReady = vi.fn();
    const tool = buildGenerateVideoTool({
      sessionId: 'session-owner',
      ownerId: 'user:test-owner',
      backgroundStore: fake.store,
      getConfiguredVideoProviders: configured,
      resolveVideoProviderConfig: () => providerConfig,
      generateConfiguredVideo: vi.fn().mockReturnValue(providerCall.promise),
      persistGeneratedVideo: vi.fn().mockResolvedValue({
        src: 'ast_video_1',
        mime: 'video/mp4',
        poster: 'ast_poster_1',
      }),
      emitMediaReady,
    });

    const result = (await tool.execute('call-1', {
      stageId: 'stage-owner',
      prompt: 'motion',
    })) as ToolResult;
    const ref = result.details.ref as string;
    // The agent's follow-up patch_stage: the element now carries the ref, so
    // the completion patch really attempts the (failing) write.
    const seeded = fake.docs.get('stage-owner')!.scenes[0]!;
    (
      seeded.content as { canvas: { elements: { mediaRef?: string }[] } }
    ).canvas.elements[0]!.mediaRef = ref;

    providerCall.resolve({
      url: 'https://cdn.example.com/generated/lesson.mp4',
      duration: 4,
      width: 1280,
      height: 720,
    });
    // The asset is persisted and downloadable: a patch failure is logged, not
    // rebranded as a generation failure.
    await vi.waitFor(() => expect(emitMediaReady).toHaveBeenCalledTimes(1));
    expect(emitMediaReady).toHaveBeenCalledWith(
      'session-owner',
      expect.objectContaining({ ref, status: 'done' }),
    );
    expect(getPendingMediaTask(ref)).toMatchObject({ status: 'done' });
    expect(mocks.log.error).toHaveBeenCalledWith(
      expect.stringContaining('Document patch failed'),
      expect.any(Error),
    );
  });

  it('skips the document patch silently when nothing references the placeholder anymore', async () => {
    const fake = createFakeDocumentStore();
    const scene = makeSlideScene('scene-1', 'stage-owner', 1) as AppScene;
    fake.docs.set('stage-owner', makeDocument('stage-owner', 'Course', [scene]));

    const providerCall = deferred<{
      url: string;
      duration: number;
      width: number;
      height: number;
    }>();
    const emitMediaReady = vi.fn();
    const tool = buildGenerateVideoTool({
      sessionId: 'session-owner',
      ownerId: 'user:test-owner',
      backgroundStore: fake.store,
      getConfiguredVideoProviders: configured,
      resolveVideoProviderConfig: () => providerConfig,
      generateConfiguredVideo: vi.fn().mockReturnValue(providerCall.promise),
      persistGeneratedVideo: vi.fn().mockResolvedValue({
        src: 'ast_video_1',
        mime: 'video/mp4',
        poster: 'ast_poster_1',
      }),
      emitMediaReady,
    });

    const result = (await tool.execute('call-1', {
      stageId: 'stage-owner',
      prompt: 'motion',
    })) as ToolResult;
    providerCall.resolve({
      url: 'https://cdn.example.com/generated/lesson.mp4',
      duration: 4,
      width: 1280,
      height: 720,
    });
    await vi.waitFor(() => expect(emitMediaReady).toHaveBeenCalledTimes(1));

    // No scene write happened, but the done event still carries the src.
    const persisted = await fake.store.getScene('stage-owner', 'scene-1');
    expect(
      (persisted!.content as { canvas: { elements: unknown[] } }).canvas.elements,
    ).toHaveLength(0);
    expect(emitMediaReady).toHaveBeenCalledWith(
      'session-owner',
      expect.objectContaining({
        ref: result.details.ref,
        status: 'done',
        src: 'ast_video_1',
      }),
    );
  });

  it('emits a failed event when the provider errors in the background', async () => {
    const generateConfiguredVideo = vi.fn().mockRejectedValue(new Error('content rejected'));
    const emitMediaReady = vi.fn();
    const tool = buildGenerateVideoTool({
      sessionId: 'session-owner',
      ownerId: 'user:test-owner',
      getConfiguredVideoProviders: configured,
      resolveVideoProviderConfig: () => providerConfig,
      generateConfiguredVideo,
      emitMediaReady,
    });
    const result = (await tool.execute('call-1', {
      stageId: 'stage-owner',
      prompt: 'motion',
    })) as ToolResult;
    // The tool call itself succeeded — the failure arrives as an event.
    expect(result.isError).toBeUndefined();
    const ref = result.details.ref as string;

    await vi.waitFor(() => expect(emitMediaReady).toHaveBeenCalledTimes(1));
    // The failure payload is provider-neutral: the raw provider message never
    // reaches the transcript; it stays in the server-side log correlated by
    // the tool-call id.
    expect(emitMediaReady).toHaveBeenCalledWith('session-owner', {
      ref,
      stageId: 'stage-owner',
      status: 'failed',
      errorCode: 'provider-or-storage-error',
    } satisfies MediaReadyLifecycleData);
    expect(getPendingMediaTask(ref)).toMatchObject({
      status: 'failed',
      errorCode: 'provider-or-storage-error',
    });
    expect(mocks.log.error).toHaveBeenCalledWith(
      expect.stringMatching(/call-1[\s\S]*provider=seedance[\s\S]*content rejected/),
      expect.any(Error),
    );
  });

  it('emits a failed timeout event when the provider exceeds the job budget', async () => {
    const emitMediaReady = vi.fn();
    const tool = buildGenerateVideoTool({
      sessionId: 'session-owner',
      ownerId: 'user:test-owner',
      getConfiguredVideoProviders: configured,
      resolveVideoProviderConfig: () => providerConfig,
      generateConfiguredVideo: () => new Promise(() => undefined),
      emitMediaReady,
      timeoutMs: 5,
    });
    const result = (await tool.execute('call-1', {
      stageId: 'stage-owner',
      prompt: 'motion',
    })) as ToolResult;
    expect(result.isError).toBeUndefined();

    await vi.waitFor(() => expect(emitMediaReady).toHaveBeenCalledTimes(1));
    expect(emitMediaReady).toHaveBeenCalledWith(
      'session-owner',
      expect.objectContaining({
        ref: result.details.ref,
        status: 'failed',
        errorCode: 'timeout',
      }),
    );
  });

  it('keeps the background job running when the caller signal aborts after the tool returned', async () => {
    const providerCall = deferred<{
      url: string;
      duration: number;
      width: number;
      height: number;
    }>();
    const emitMediaReady = vi.fn();
    const controller = new AbortController();
    const tool = buildGenerateVideoTool({
      sessionId: 'session-owner',
      ownerId: 'user:test-owner',
      getConfiguredVideoProviders: configured,
      resolveVideoProviderConfig: () => providerConfig,
      generateConfiguredVideo: vi.fn().mockReturnValue(providerCall.promise),
      persistGeneratedVideo: vi.fn().mockResolvedValue({
        src: 'ast_video_1',
        mime: 'video/mp4',
        poster: 'ast_poster_1',
      }),
      emitMediaReady,
    });

    const result = (await tool.execute(
      'call-1',
      { stageId: 'stage-owner', prompt: 'motion' },
      controller.signal,
    )) as ToolResult;
    expect(result.isError).toBeUndefined();
    // A cancelled chat must not orphan a billable provider job: the detached
    // job runs on its own timeout signal and still completes.
    controller.abort();
    providerCall.resolve({
      url: 'https://cdn.example.com/generated/lesson.mp4',
      duration: 4,
      width: 1280,
      height: 720,
    });
    await vi.waitFor(() => expect(emitMediaReady).toHaveBeenCalledTimes(1));
    expect(emitMediaReady).toHaveBeenCalledWith(
      'session-owner',
      expect.objectContaining({ ref: result.details.ref, status: 'done' }),
    );
  });

  it('still refuses to start when the caller signal is already aborted', async () => {
    const generateConfiguredVideo = vi.fn();
    const tool = buildGenerateVideoTool({
      getConfiguredVideoProviders: configured,
      resolveVideoProviderConfig: () => providerConfig,
      generateConfiguredVideo,
    });
    const controller = new AbortController();
    controller.abort();
    await expect(
      tool.execute('call-1', { stageId: 'stage-owner', prompt: 'motion' }, controller.signal),
    ).rejects.toThrow('aborted');
    expect(generateConfiguredVideo).not.toHaveBeenCalled();
  });

  it('materializes a provider download URL into the asset pool', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(Buffer.from('real-video-bytes'), {
          headers: { 'content-type': 'video/quicktime' },
        }),
      ),
    );
    const pool = createFakeAssetStore();
    await expect(
      defaultPersistGeneratedVideo(
        {
          result: {
            url: 'https://cdn.example.com/generated/lesson.mov',
            duration: 6,
            width: 1280,
            height: 720,
          },
          stageId: 'stage-owner',
          ownerId: 'user:test-owner',
          signal: new AbortController().signal,
        },
        pool.store,
      ),
    ).resolves.toEqual({ src: 'ast_fake_1', mime: 'video/quicktime' });
    expect(pool.puts).toEqual([
      {
        principalKey: 'owner:user:test-owner',
        bytes: Buffer.from('real-video-bytes'),
        type: 'video/quicktime',
        meta: { contentType: 'video/quicktime', stageId: 'stage-owner', kind: 'video' },
      },
    ]);
    expect(mocks.writeFile).not.toHaveBeenCalled();
  });

  it('stores the provider poster as its own asset alongside the video', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (url: string) =>
        url.endsWith('.jpg')
          ? new Response(Buffer.from('poster-bytes'), {
              headers: { 'content-type': 'image/jpeg' },
            })
          : new Response(Buffer.from('real-video-bytes'), {
              headers: { 'content-type': 'video/mp4' },
            }),
      ),
    );
    const pool = createFakeAssetStore();
    await expect(
      defaultPersistGeneratedVideo(
        {
          result: {
            url: 'https://cdn.example.com/generated/lesson.mp4',
            poster: 'https://cdn.example.com/generated/lesson.jpg',
            duration: 6,
            width: 1280,
            height: 720,
          },
          stageId: 'stage-owner',
          ownerId: 'user:test-owner',
          signal: new AbortController().signal,
        },
        pool.store,
      ),
    ).resolves.toEqual({ src: 'ast_fake_1', mime: 'video/mp4', poster: 'ast_fake_2' });
    expect(pool.puts.map((put) => put.meta)).toEqual([
      { contentType: 'video/mp4', stageId: 'stage-owner', kind: 'video' },
      { contentType: 'image/jpeg', stageId: 'stage-owner', kind: 'poster' },
    ]);
  });

  it('keeps the video when the poster cannot be stored', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (url: string) =>
        url.endsWith('.jpg')
          ? new Response('nope', { status: 404 })
          : new Response(Buffer.from('real-video-bytes'), {
              headers: { 'content-type': 'video/mp4' },
            }),
      ),
    );
    const pool = createFakeAssetStore();
    // A poster is an optimization; losing it costs the poster and nothing
    // else, the way the classic chain treats it.
    await expect(
      defaultPersistGeneratedVideo(
        {
          result: {
            url: 'https://cdn.example.com/generated/lesson.mp4',
            poster: 'https://cdn.example.com/generated/lesson.jpg',
            duration: 6,
            width: 1280,
            height: 720,
          },
          stageId: 'stage-owner',
          ownerId: 'user:test-owner',
          signal: new AbortController().signal,
        },
        pool.store,
      ),
    ).resolves.toEqual({ src: 'ast_fake_1', mime: 'video/mp4' });
    expect(pool.puts).toHaveLength(1);
    expect(mocks.log.warn).toHaveBeenCalledWith(expect.stringContaining('poster'));
  });

  it('fails the job with a readable error and writes nothing when the store is full', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(Buffer.from('real-video-bytes'), {
          headers: { 'content-type': 'video/mp4' },
        }),
      ),
    );
    const fake = createFakeDocumentStore();
    const scene = makeSlideScene('scene-1', 'stage-owner', 1) as AppScene;
    (scene.content as { canvas: { elements: unknown[] } }).canvas.elements.push({
      id: 'el-video',
      type: 'video',
      mediaRef: 'gen_vid_pending',
    });
    fake.docs.set('stage-owner', makeDocument('stage-owner', 'Course', [scene]));
    const pool = createFakeAssetStore({ full: true });
    const emitMediaReady = vi.fn();
    const tool = buildGenerateVideoTool({
      sessionId: 'session-owner',
      ownerId: 'user:test-owner',
      backgroundStore: fake.store,
      getConfiguredVideoProviders: configured,
      resolveVideoProviderConfig: () => providerConfig,
      generateConfiguredVideo: vi.fn().mockResolvedValue({
        url: 'https://cdn.example.com/generated/lesson.mp4',
        duration: 4,
        width: 1280,
        height: 720,
      }),
      persistGeneratedVideo: (input) => defaultPersistGeneratedVideo(input, pool.store),
      emitMediaReady,
    });

    const result = (await tool.execute('call-1', {
      stageId: 'stage-owner',
      prompt: 'motion',
    })) as ToolResult;
    const ref = result.details.ref as string;
    const seeded = fake.docs.get('stage-owner')!.scenes[0]!;
    (
      seeded.content as { canvas: { elements: { mediaRef?: string }[] } }
    ).canvas.elements[0]!.mediaRef = ref;

    await vi.waitFor(() => expect(emitMediaReady).toHaveBeenCalledTimes(1));

    // The refusal is its own outcome, in the code the browser's media-failure
    // table already understands -- not a generic provider failure.
    expect(emitMediaReady).toHaveBeenCalledWith('session-owner', {
      ref,
      stageId: 'stage-owner',
      status: 'failed',
      errorCode: 'ASSET_QUOTA_EXCEEDED',
    } satisfies MediaReadyLifecycleData);
    expect(getPendingMediaTask(ref)).toMatchObject({
      status: 'failed',
      errorCode: 'ASSET_QUOTA_EXCEEDED',
    });
    // Nothing was written anywhere: no asset, no local file, and the element
    // still carries its placeholder.
    expect(pool.puts).toEqual([]);
    expect(mocks.writeFile).not.toHaveBeenCalled();
    const persisted = await fake.store.getScene('stage-owner', 'scene-1');
    const elements = (persisted!.content as { canvas: { elements: unknown[] } }).canvas
      .elements as { src?: string; mediaRef?: string }[];
    expect(elements[0]?.src).toBeUndefined();
    expect(elements[0]?.mediaRef).toBe(ref);
  });

  it('fails loud when the generated video exceeds the byte cap', async () => {
    // The declared content-length trips the cap before any body is buffered.
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(null, {
          headers: {
            'content-type': 'video/mp4',
            'content-length': String(MAX_GENERATED_VIDEO_BYTES + 1),
          },
        }),
      ),
    );
    await expect(
      defaultPersistGeneratedVideo({
        result: {
          url: 'https://cdn.example.com/generated/lesson.mp4',
          duration: 5,
          width: 1280,
          height: 720,
        },
        stageId: 'stage-owner',
        ownerId: 'user:test-owner',
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(`Download exceeded the ${MAX_GENERATED_VIDEO_BYTES}-byte response limit`);
    expect(mocks.writeFile).not.toHaveBeenCalled();
  });

  it('does not register when the only configured provider is force-disabled', () => {
    const deps = courseDeps({
      getConfiguredVideoProviders: () => ({ seedance: { disabled: true } }),
      resolveVideoProviderConfig: () => providerConfig,
    });
    // The capability gate resolves enabledness through the resolver: a
    // force-disabled provider never registers the tool (#665).
    expect(buildDslCourseToolset(deps).map((tool) => tool.name)).not.toContain('generate_video');
    expect(buildCourseAllowlist(deps)).not.toContain('generate_video');
  });

  it('skips a force-disabled provider in the selector even when it has a key', async () => {
    const generateConfiguredVideo = vi.fn().mockResolvedValue({
      url: 'https://cdn.example.com/generated/lesson.webm',
      duration: 5,
      width: 1280,
      height: 720,
    });
    const persistGeneratedVideo = vi.fn().mockResolvedValue({
      src: 'ast_generated-video',
      mime: 'video/webm',
    });
    const emitMediaReady = vi.fn();
    const tool = buildGenerateVideoTool({
      sessionId: 'session-owner',
      ownerId: 'user:test-owner',
      // seedance is force-disabled; kling is the only enabled entry, so the
      // selector must pick kling (#665).
      getConfiguredVideoProviders: () => ({
        seedance: { disabled: true, models: ['doubao-seedance-2-0-260128'] },
        kling: { models: ['kling-v1-6'] },
      }),
      resolveVideoProviderConfig: () => ({
        providerId: 'kling',
        apiKey: 'test-key',
        baseUrl: 'https://api-beijing.klingai.com',
        model: 'kling-v1-6',
      }),
      generateConfiguredVideo,
      persistGeneratedVideo,
      emitMediaReady,
    });

    const result = (await tool.execute('call-1', {
      stageId: 'stage-owner',
      prompt: 'motion',
    })) as ToolResult;

    expect(result.isError).toBeUndefined();
    expect(generateConfiguredVideo).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: 'kling' }),
      expect.anything(),
    );
    await vi.waitFor(() => expect(emitMediaReady).toHaveBeenCalledTimes(1));
  });

  it('keeps provider identity and raw errors out of the completion event (server log only)', async () => {
    const generateConfiguredVideo = vi
      .fn()
      .mockRejectedValue(new Error('ark.cn-beijing.volces.com account suspended'));
    const emitMediaReady = vi.fn();
    const tool = buildGenerateVideoTool({
      sessionId: 'session-owner',
      ownerId: 'user:test-owner',
      getConfiguredVideoProviders: configured,
      resolveVideoProviderConfig: () => providerConfig,
      generateConfiguredVideo,
      emitMediaReady,
    });

    const result = (await tool.execute('call-1', {
      stageId: 'stage-owner',
      prompt: 'motion',
    })) as ToolResult;
    expect(result.isError).toBeUndefined();

    await vi.waitFor(() => expect(emitMediaReady).toHaveBeenCalledTimes(1));
    const payload = emitMediaReady.mock.calls[0]![1] as MediaReadyLifecycleData;
    expect(payload.status).toBe('failed');
    expect(payload.errorCode).toBe('provider-or-storage-error');
    expect(JSON.stringify(payload)).not.toContain('seedance');
    expect(JSON.stringify(payload)).not.toContain('volces');
    // The provider id and the raw exception stay in the server-side log,
    // correlated by the tool-call id.
    expect(mocks.log.error).toHaveBeenCalledWith(
      expect.stringMatching(/call-1[\s\S]*provider=seedance[\s\S]*account suspended/),
      expect.any(Error),
    );
  });
});

describe('patchStageVideoPlaceholder', () => {
  it('rewrites video elements addressing the placeholder via mediaRef or src', async () => {
    const fake = createFakeDocumentStore();
    const scene = makeSlideScene('scene-1', 'stage-owner', 1) as AppScene;
    (scene.content as { canvas: { elements: unknown[] } }).canvas.elements.push(
      { id: 'by-ref', type: 'video', mediaRef: 'gen_vid_abc' },
      { id: 'by-src', type: 'video', src: 'gen_vid_abc' },
      { id: 'other', type: 'video', src: 'https://cdn.example.com/x.mp4' },
      // The user swapped in their own concrete src while the job ran: the
      // stale mediaRef must not pull the generated video back over it.
      {
        id: 'user-swap',
        type: 'video',
        mediaRef: 'gen_vid_abc',
        src: 'https://cdn.example.com/user.mp4',
      },
      // Regeneration: the agent re-pointed mediaRef at a new job while the
      // element still carries the previous generated src — that one is
      // replaced (it would otherwise keep rendering the old video).
      {
        id: 'regenerated',
        type: 'video',
        mediaRef: 'gen_vid_abc',
        src: '/api/classroom-media/stage-owner/media/old.mp4',
      },
      // The classic pipeline persists the absolute form of the same URL.
      {
        id: 'regenerated-abs',
        type: 'video',
        mediaRef: 'gen_vid_abc',
        src: 'https://app.example.com/api/classroom-media/stage-owner/media/old.mp4',
      },
      // A user's pick copied from ANOTHER stage's generated media is theirs.
      {
        id: 'other-stage-pick',
        type: 'video',
        mediaRef: 'gen_vid_abc',
        src: '/api/classroom-media/other-stage/media/pick.mp4',
      },
      { id: 'empty-src', type: 'video', mediaRef: 'gen_vid_abc', src: '' },
      { id: 'img', type: 'image', src: 'gen_img_abc' },
    );
    fake.docs.set('stage-owner', makeDocument('stage-owner', 'Course', [scene]));

    const patched = await patchStageVideoPlaceholder(fake.store, 'stage-owner', 'gen_vid_abc', {
      src: '/api/classroom-media/stage-owner/media/v.mp4',
    });

    expect(patched).toBe(1);
    const persisted = await fake.store.getScene('stage-owner', 'scene-1');
    const elements = (persisted!.content as { canvas: { elements: unknown[] } }).canvas
      .elements as { id: string; src?: string }[];
    expect(elements[0]?.src).toBe('/api/classroom-media/stage-owner/media/v.mp4');
    expect(elements[1]?.src).toBe('/api/classroom-media/stage-owner/media/v.mp4');
    expect(elements[2]?.src).toBe('https://cdn.example.com/x.mp4');
    expect(elements[3]?.src).toBe('https://cdn.example.com/user.mp4');
    expect(elements[4]?.src).toBe('/api/classroom-media/stage-owner/media/v.mp4');
    expect(elements[5]?.src).toBe('/api/classroom-media/stage-owner/media/v.mp4');
    expect(elements[6]?.src).toBe('/api/classroom-media/other-stage/media/pick.mp4');
    expect(elements[7]?.src).toBe('/api/classroom-media/stage-owner/media/v.mp4');
    // Image placeholders belong to the (still synchronous) image flow.
    expect(elements[8]?.src).toBe('gen_img_abc');
  });

  it('moves every placeholder slot, mediaRef included, onto the allocated ids', async () => {
    const fake = createFakeDocumentStore();
    const scene = makeSlideScene('scene-1', 'stage-owner', 1) as AppScene;
    (scene.content as { canvas: { elements: unknown[] } }).canvas.elements.push(
      { id: 'by-ref', type: 'video', mediaRef: 'gen_vid_abc' },
      { id: 'by-src', type: 'video', src: 'gen_vid_abc' },
      { id: 'both-slots', type: 'video', mediaRef: 'gen_vid_abc', src: 'gen_vid_abc' },
    );
    fake.docs.set('stage-owner', makeDocument('stage-owner', 'Course', [scene]));

    const patched = await patchStageVideoPlaceholder(fake.store, 'stage-owner', 'gen_vid_abc', {
      src: 'ast_video_new',
      poster: 'ast_poster_new',
    });

    expect(patched).toBe(1);
    const persisted = await fake.store.getScene('stage-owner', 'scene-1');
    const elements = (persisted!.content as { canvas: { elements: unknown[] } }).canvas
      .elements as { id: string; src?: string; mediaRef?: string; poster?: string }[];
    // No slot is left naming a job that has finished. `mediaRef` is what every
    // resolver reads first, so leaving it behind is what made a stored,
    // committed video unrenderable.
    expect(elements[0]).toMatchObject({
      mediaRef: 'ast_video_new',
      src: 'ast_video_new',
      poster: 'ast_poster_new',
    });
    expect(elements[1]).toMatchObject({ src: 'ast_video_new', poster: 'ast_poster_new' });
    expect(elements[1]?.mediaRef).toBeUndefined();
    expect(elements[2]).toMatchObject({ mediaRef: 'ast_video_new', src: 'ast_video_new' });
    for (const element of elements.slice(0, 3)) {
      expect(JSON.stringify(element)).not.toContain('gen_vid_abc');
    }
  });

  it("keeps a user's own pick while retiring the placeholder it was bound to", async () => {
    const fake = createFakeDocumentStore();
    const scene = makeSlideScene('scene-1', 'stage-owner', 1) as AppScene;
    (scene.content as { canvas: { elements: unknown[] } }).canvas.elements.push(
      // A concrete src the user swapped in mid-job.
      {
        id: 'user-url',
        type: 'video',
        mediaRef: 'gen_vid_abc',
        src: 'https://cdn.example.com/user.mp4',
      },
      // A pick from the shared material library, or the previous generation:
      // an allocated id is a choice, not a placeholder, and the pre-#1522 rule
      // preserved exactly such a value.
      { id: 'user-pool-pick', type: 'video', mediaRef: 'gen_vid_abc', src: 'ast_user_choice' },
      // An author-chosen poster is never overwritten by a generated one.
      {
        id: 'user-poster',
        type: 'video',
        mediaRef: 'gen_vid_abc',
        poster: 'https://cdn.example.com/user.jpg',
      },
    );
    fake.docs.set('stage-owner', makeDocument('stage-owner', 'Course', [scene]));

    const patched = await patchStageVideoPlaceholder(fake.store, 'stage-owner', 'gen_vid_abc', {
      src: 'ast_video_new',
      poster: 'ast_poster_new',
    });

    expect(patched).toBe(1);
    const persisted = await fake.store.getScene('stage-owner', 'scene-1');
    const elements = (persisted!.content as { canvas: { elements: unknown[] } }).canvas
      .elements as { id: string; src?: string; mediaRef?: string; poster?: string }[];
    // Their src survives; the finished job's placeholder does not linger as a
    // reference nothing can resolve. A concrete src still wins in
    // `resolveVideoMediaForElement`, so what renders is their pick.
    expect(elements[0]?.src).toBe('https://cdn.example.com/user.mp4');
    expect(elements[0]?.mediaRef).toBe('ast_video_new');
    expect(elements[1]?.src).toBe('ast_user_choice');
    expect(elements[1]?.mediaRef).toBe('ast_video_new');
    expect(elements[2]?.poster).toBe('https://cdn.example.com/user.jpg');
    expect(elements[2]?.src).toBe('ast_video_new');
  });

  it('carries the new id on mediaRef when the agent re-points a bound element', async () => {
    // Regeneration: the element still holds the previous generation's id in
    // `src` while `mediaRef` names the new job. The id in `src` is preserved
    // (it is a concrete choice), and the new video still renders because
    // `sourceRef = concreteSrc ?? mediaRef ?? src` prefers `mediaRef` over a
    // src that is not a concrete address.
    const fake = createFakeDocumentStore();
    const scene = makeSlideScene('scene-1', 'stage-owner', 1) as AppScene;
    (scene.content as { canvas: { elements: unknown[] } }).canvas.elements.push({
      id: 'regenerated',
      type: 'video',
      mediaRef: 'gen_vid_new',
      src: 'ast_previous',
    });
    fake.docs.set('stage-owner', makeDocument('stage-owner', 'Course', [scene]));

    await patchStageVideoPlaceholder(fake.store, 'stage-owner', 'gen_vid_new', {
      src: 'ast_video_new',
    });

    const persisted = await fake.store.getScene('stage-owner', 'scene-1');
    const element = (persisted!.content as { canvas: { elements: unknown[] } }).canvas
      .elements[0] as { src?: string; mediaRef?: string };
    expect(element.mediaRef).toBe('ast_video_new');
    expect(element.src).toBe('ast_previous');
    expect(
      resolveVideoMediaForElement({}, element as PPTVideoElement, 'stage-owner').sourceRef,
    ).toBe('ast_video_new');
  });

  it('leaves an element poster alone when the provider offered none', async () => {
    const fake = createFakeDocumentStore();
    const scene = makeSlideScene('scene-1', 'stage-owner', 1) as AppScene;
    (scene.content as { canvas: { elements: unknown[] } }).canvas.elements.push({
      id: 'by-ref',
      type: 'video',
      mediaRef: 'gen_vid_abc',
      poster: 'ast_user_poster',
    });
    fake.docs.set('stage-owner', makeDocument('stage-owner', 'Course', [scene]));

    await patchStageVideoPlaceholder(fake.store, 'stage-owner', 'gen_vid_abc', {
      src: 'ast_video_new',
    });

    const persisted = await fake.store.getScene('stage-owner', 'scene-1');
    const elements = (persisted!.content as { canvas: { elements: unknown[] } }).canvas
      .elements as { poster?: string }[];
    expect(elements[0]?.poster).toBe('ast_user_poster');
  });

  it('applies the swap to the freshest scene so a concurrent edit survives', async () => {
    const fake = createFakeDocumentStore();
    const scene = makeSlideScene('scene-1', 'stage-owner', 1) as AppScene;
    (scene.content as { canvas: { elements: unknown[] } }).canvas.elements.push({
      id: 'v',
      type: 'video',
      mediaRef: 'gen_vid_abc',
    });
    fake.docs.set('stage-owner', makeDocument('stage-owner', 'Course', [scene]));

    // An unrelated edit lands after the candidate scan but before the write;
    // the patch must not resurrect the stale snapshot it was computed from.
    const originalLoad = fake.store.loadDocument.bind(fake.store);
    vi.spyOn(fake.store, 'loadDocument').mockImplementation(async (stageId: string) => {
      const doc = await originalLoad(stageId);
      const current = fake.docs.get('stage-owner');
      const edited = current?.scenes[0];
      if (current && edited) {
        fake.docs.set(
          'stage-owner',
          makeDocument('stage-owner', 'Course', [
            { ...edited, title: 'Edited meanwhile' } as AppScene,
          ]),
        );
      }
      return doc;
    });

    const patched = await patchStageVideoPlaceholder(fake.store, 'stage-owner', 'gen_vid_abc', {
      src: '/api/classroom-media/stage-owner/media/v.mp4',
    });

    expect(patched).toBe(1);
    const persisted = await fake.store.getScene('stage-owner', 'scene-1');
    expect(persisted?.title).toBe('Edited meanwhile');
    const elements = (persisted!.content as { canvas: { elements: unknown[] } }).canvas
      .elements as { id: string; src?: string }[];
    expect(elements[0]?.src).toBe('/api/classroom-media/stage-owner/media/v.mp4');
  });

  it('does not resurrect a placeholder element removed by a concurrent edit', async () => {
    const fake = createFakeDocumentStore();
    const scene = makeSlideScene('scene-1', 'stage-owner', 1) as AppScene;
    (scene.content as { canvas: { elements: unknown[] } }).canvas.elements.push({
      id: 'v',
      type: 'video',
      mediaRef: 'gen_vid_abc',
    });
    fake.docs.set('stage-owner', makeDocument('stage-owner', 'Course', [scene]));

    // The element carrying the placeholder is deleted after the candidate
    // scan but before the write; the patch must skip, not resurrect it.
    const originalLoad = fake.store.loadDocument.bind(fake.store);
    vi.spyOn(fake.store, 'loadDocument').mockImplementation(async (stageId: string) => {
      const doc = await originalLoad(stageId);
      const current = fake.docs.get('stage-owner');
      const edited = current?.scenes[0];
      if (current && edited) {
        const content = edited.content as { canvas: { elements: unknown[] } };
        fake.docs.set(
          'stage-owner',
          makeDocument('stage-owner', 'Course', [
            {
              ...edited,
              content: { ...edited.content, canvas: { ...content.canvas, elements: [] } },
            } as unknown as AppScene,
          ]),
        );
      }
      return doc;
    });

    const patched = await patchStageVideoPlaceholder(fake.store, 'stage-owner', 'gen_vid_abc', {
      src: '/api/classroom-media/stage-owner/media/v.mp4',
    });

    expect(patched).toBe(0);
    const persisted = await fake.store.getScene('stage-owner', 'scene-1');
    expect(
      (persisted!.content as { canvas: { elements: unknown[] } }).canvas.elements,
    ).toHaveLength(0);
  });

  it('returns 0 for a missing document or an unreferenced placeholder', async () => {
    const fake = createFakeDocumentStore();
    await expect(
      patchStageVideoPlaceholder(fake.store, 'missing', 'gen_vid_abc', { src: '/x.mp4' }),
    ).resolves.toBe(0);
    fake.docs.set('stage-owner', makeDocument('stage-owner', 'Course', []));
    await expect(
      patchStageVideoPlaceholder(fake.store, 'stage-owner', 'gen_vid_abc', { src: '/x.mp4' }),
    ).resolves.toBe(0);
  });
});

describe('generate_video per-model option validation', () => {
  beforeEach(() => {
    clearPendingMediaTasks();
  });

  afterEach(() => {
    vi.clearAllMocks();
    clearPendingMediaTasks();
  });

  function toolFor(model: string) {
    const generateConfiguredVideo = vi.fn().mockReturnValue(new Promise(() => undefined));
    const tool = buildGenerateVideoTool({
      sessionId: 'session-owner',
      ownerId: 'user:test-owner',
      getConfiguredVideoProviders: () => ({ seedance: { models: [model] } }),
      resolveVideoProviderConfig: () => ({ ...providerConfig, model }),
      generateConfiguredVideo,
      persistGeneratedVideo: vi.fn(),
      emitMediaReady: vi.fn(),
    });
    return { tool, generateConfiguredVideo };
  }

  it('rejects a value the model does not accept before any pending media or provider call', async () => {
    const { tool, generateConfiguredVideo } = toolFor('doubao-seedance-2-0-fast-260128');
    const result = (await tool.execute('call-1', {
      stageId: 'stage-owner',
      prompt: 'A microscope rotating slowly',
      resolution: '1080p',
    })) as ToolResult;

    expect(result.isError).toBe(true);
    expect(result.details).toEqual({ stageId: 'stage-owner', reason: 'invalid-options' });
    expect(result.content[0].text).toBe(
      'Unsupported video options: resolution "1080p" is not supported (supported: 480p, 720p).',
    );
    // The persisted tool result names neither the provider nor the model.
    expect(JSON.stringify(result)).not.toMatch(/seedance/i);
    expect(listPendingMediaTasks()).toEqual([]);
    expect(generateConfiguredVideo).not.toHaveBeenCalled();
    expect(mocks.log.warn).toHaveBeenCalledWith(
      expect.stringContaining('doubao-seedance-2-0-fast-260128'),
    );
  });

  it('sends a duration the model accepts as given, with the documented default ratio', async () => {
    const { tool, generateConfiguredVideo } = toolFor('doubao-seedance-2-0-260128');
    const result = (await tool.execute('call-1', {
      stageId: 'stage-owner',
      prompt: 'A microscope rotating slowly',
      durationSec: 15,
    })) as ToolResult;

    expect(result.isError).toBeUndefined();
    expect(generateConfiguredVideo).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'doubao-seedance-2-0-260128' }),
      expect.objectContaining({ duration: 15, aspectRatio: 'adaptive', resolution: '720p' }),
    );
  });
});

describe('generate_video parameters from the configured model', () => {
  beforeEach(() => {
    clearPendingMediaTasks();
  });

  afterEach(() => {
    vi.clearAllMocks();
    clearPendingMediaTasks();
  });

  function toolFor(
    providerId: 'seedance' | 'kling' | 'minimax-video' | 'grok-video' | 'openrouter-video',
    model: string,
    videoOptions?: GenerateVideoToolDeps['videoOptions'],
  ) {
    const generateConfiguredVideo = vi.fn().mockReturnValue(new Promise(() => undefined));
    const tool = buildGenerateVideoTool({
      sessionId: 'session-owner',
      ownerId: 'user:test-owner',
      getConfiguredVideoProviders: () => ({ [providerId]: { models: [model] } }),
      resolveVideoProviderConfig: () => ({ providerId, apiKey: 'test-key', model }),
      videoOptions,
      generateConfiguredVideo,
      persistGeneratedVideo: vi.fn(),
      emitMediaReady: vi.fn(),
    });
    return { tool, generateConfiguredVideo };
  }

  /**
   * The arguments as the agent runtime hands them to execute: pi-ai converts
   * them to the schema, then checks them, and throws when they do not match.
   * This exercises the schema only, not a whole agent loop.
   */
  function validated(tool: ReturnType<typeof toolFor>['tool'], args: Record<string, unknown>) {
    return validateToolArguments(tool, {
      type: 'toolCall',
      id: 'call-1',
      name: 'generate_video',
      arguments: { stageId: 'stage-owner', prompt: 'A river delta from above', ...args },
    }) as Record<string, unknown>;
  }

  it('offers adaptive, 4k and -1 on Seedance 2.0 and sends them as given', async () => {
    const { tool, generateConfiguredVideo } = toolFor('seedance', 'doubao-seedance-2-0-260128');
    const args = validated(tool, { aspectRatio: 'adaptive', resolution: '4k', durationSec: -1 });
    expect(args).toMatchObject({ aspectRatio: 'adaptive', resolution: '4k', durationSec: -1 });

    const result = (await tool.execute('call-1', args)) as ToolResult;
    expect(result.isError).toBeUndefined();
    expect(generateConfiguredVideo).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'doubao-seedance-2-0-260128' }),
      expect.objectContaining({ aspectRatio: 'adaptive', resolution: '4k', duration: -1 }),
    );
  });

  it('keeps whole-second durations and refuses fractions instead of rounding them', () => {
    const { tool } = toolFor('seedance', 'doubao-seedance-2-0-260128');
    for (const durationSec of [4, 7, 15, -1]) {
      expect(validated(tool, { durationSec }).durationSec).toBe(durationSec);
    }
    for (const durationSec of [7.5, 15.9, 3, 16, 0, -2]) {
      expect(() => validated(tool, { durationSec })).toThrow();
    }
  });

  it("refuses values the Fast model does not accept, and lists the model's values", () => {
    const { tool } = toolFor('seedance', 'doubao-seedance-2-0-fast-260128');
    expect(() => validated(tool, { resolution: '1080p' })).toThrow();
    expect(() => validated(tool, { resolution: '4k' })).toThrow();
    expect(() => validated(tool, { durationSec: 7.5 })).toThrow();
    expect(validated(tool, { resolution: '720p', durationSec: 8 })).toMatchObject({
      resolution: '720p',
      durationSec: 8,
    });

    const properties = (
      tool.parameters as unknown as {
        properties: Record<string, { description?: string }>;
      }
    ).properties;
    expect(properties.resolution.description).toBe(
      'Requested output resolution. The configured video model accepts: 480p, 720p. Omit for 720p.',
    );
    expect(properties.durationSec.description).toBe(
      'Requested duration in seconds. The configured video model accepts: whole seconds 4–15, or -1 (the model chooses). Omit for 5.',
    );
    expect(tool.description).toContain(
      'The configured video model accepts aspect ratio 16:9, 4:3, 1:1, 3:4, 9:16, 21:9, adaptive (the model chooses); duration whole seconds 4–15, or -1 (the model chooses); resolution 480p, 720p.',
    );
  });

  it("offers Kling V2.6's values, sends them as given, and refuses the rest", async () => {
    const { tool, generateConfiguredVideo } = toolFor('kling', 'kling-v2-6');
    for (const resolution of ['720p', '1080p']) {
      expect(validated(tool, { resolution }).resolution).toBe(resolution);
    }
    for (const aspectRatio of ['16:9', '9:16', '1:1']) {
      expect(validated(tool, { aspectRatio }).aspectRatio).toBe(aspectRatio);
    }
    for (const durationSec of [5, 10]) {
      expect(validated(tool, { durationSec }).durationSec).toBe(durationSec);
    }
    expect(() => validated(tool, { resolution: '480p' })).toThrow();
    expect(() => validated(tool, { aspectRatio: '4:3' })).toThrow();
    for (const durationSec of [7, 7.5]) {
      expect(() => validated(tool, { durationSec })).toThrow();
    }

    const properties = (
      tool.parameters as unknown as {
        properties: Record<string, { description?: string }>;
      }
    ).properties;
    expect(properties.durationSec.description).toBe(
      'Requested duration in seconds. The configured video model accepts: 5, 10 s. Omit for 5.',
    );
    expect(tool.description).toContain(
      'The configured video model accepts aspect ratio 16:9, 9:16, 1:1; duration 5, 10 s; resolution 720p, 1080p.',
    );

    const args = validated(tool, { aspectRatio: '9:16', resolution: '1080p', durationSec: 10 });
    const result = (await tool.execute('call-1', args)) as ToolResult;
    expect(result.isError).toBeUndefined();
    expect(generateConfiguredVideo).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: 'kling', model: 'kling-v2-6' }),
      expect.objectContaining({ aspectRatio: '9:16', resolution: '1080p', duration: 10 }),
    );
  });

  it("offers Hailuo's values and refuses 1080p at 10 s before any provider call", async () => {
    const { tool, generateConfiguredVideo } = toolFor('minimax-video', 'MiniMax-Hailuo-2.3');
    for (const resolution of ['768p', '1080p']) {
      expect(validated(tool, { resolution }).resolution).toBe(resolution);
    }
    for (const durationSec of [6, 10]) {
      expect(validated(tool, { durationSec }).durationSec).toBe(durationSec);
    }
    expect(() => validated(tool, { resolution: '720p' })).toThrow();
    expect(() => validated(tool, { aspectRatio: '4:3' })).toThrow();
    for (const durationSec of [7, 7.5]) {
      expect(() => validated(tool, { durationSec })).toThrow();
    }
    expect(tool.description).toContain(
      'The configured video model accepts aspect ratio 16:9; duration 6, 10 s; resolution 768p, 1080p.',
    );

    // Each value is listed on its own, so the schema takes the pair; the
    // combination is refused when the tool runs, naming the limiting value.
    const args = validated(tool, { resolution: '1080p', durationSec: 10 });
    const result = (await tool.execute('call-1', args)) as ToolResult;
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe(
      'Unsupported video options: duration 10 is not supported with resolution 1080p (supported: 6 s).',
    );
    expect(JSON.stringify(result)).not.toMatch(/minimax|hailuo/i);
    expect(generateConfiguredVideo).not.toHaveBeenCalled();
  });

  it('builds a schema from one-value lists (T2V-01) and sends them', async () => {
    const { tool, generateConfiguredVideo } = toolFor('minimax-video', 'T2V-01');
    const args = validated(tool, { resolution: '720p', aspectRatio: '16:9', durationSec: 6 });
    expect(() => validated(tool, { resolution: '1080p' })).toThrow();
    expect(() => validated(tool, { durationSec: 10 })).toThrow();
    const result = (await tool.execute('call-1', args)) as ToolResult;
    expect(result.isError).toBeUndefined();
    expect(generateConfiguredVideo).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: 'minimax-video', model: 'T2V-01' }),
      expect.objectContaining({ aspectRatio: '16:9', resolution: '720p', duration: 6 }),
    );
  });

  it('offers the Grok values, the added aspect ratios included, and sends them', async () => {
    const { tool, generateConfiguredVideo } = toolFor('grok-video', 'grok-imagine-video');
    expect(tool.description).toContain(
      'The configured video model accepts aspect ratio 16:9, 1:1, 9:16, 4:3, 3:4, 3:2, 2:3, 21:9, 5:2; duration whole seconds 1–15; resolution 480p, 720p.',
    );
    for (const args of [
      { resolution: '1080p' },
      { durationSec: 16 },
      { aspectRatio: 'adaptive' },
    ]) {
      expect(() => validated(tool, args)).toThrow();
    }
    const args = validated(tool, { aspectRatio: '5:2', resolution: '720p', durationSec: 15 });
    const result = (await tool.execute('call-1', args)) as ToolResult;
    expect(result.isError).toBeUndefined();
    expect(generateConfiguredVideo).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: 'grok-video', model: 'grok-imagine-video' }),
      expect.objectContaining({ aspectRatio: '5:2', resolution: '720p', duration: 15 }),
    );
  });

  async function gatewayTool(fetchImpl: () => Promise<Response>) {
    const config = {
      providerId: 'openrouter-video' as const,
      baseUrl: 'https://gateway.example/v1',
      apiKey: 'test-key',
      model: 'google/veo-3.1',
      fetchImpl,
    };
    const generateConfiguredVideo = vi.fn().mockReturnValue(new Promise(() => undefined));
    const tool = buildGenerateVideoTool({
      getConfiguredVideoProviders: () => ({ 'openrouter-video': {} }),
      resolveVideoProviderConfig: () => config,
      videoOptions: await liveVideoOptions(config),
      generateConfiguredVideo,
    });
    return { tool, generateConfiguredVideo };
  }

  it('rejects invalid live options before creating a placeholder and offers the catalog values', async () => {
    const { tool, generateConfiguredVideo } = await gatewayTool(async () =>
      Response.json({
        data: [
          {
            id: 'google/veo-3.1',
            supported_durations: [4, 6, 8],
            supported_resolutions: ['720p', '1080p', '4K'],
            supported_aspect_ratios: ['16:9', '9:16'],
          },
        ],
      }),
    );
    const result = (await tool.execute('call-1', {
      stageId: 'stage-owner',
      prompt: 'A river',
      durationSec: 5,
    })) as ToolResult;
    expect(result.isError).toBe(true);
    expect(generateConfiguredVideo).not.toHaveBeenCalled();
    expect(validated(tool, { resolution: '4k', durationSec: 6 })).toMatchObject({
      resolution: '4k',
    });
    expect(() => validated(tool, { durationSec: 5 })).toThrow();
  });

  it('reuses the gateway’s missing-catalog result when the agent submits a video', async () => {
    const fetchImpl = vi.fn(async () => new Response(null, { status: 404 }));
    const { tool, generateConfiguredVideo } = await gatewayTool(fetchImpl);
    await tool.execute('call-1', validated(tool, { resolution: '720p', durationSec: 7 }));
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(generateConfiguredVideo).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ resolution: '720p', duration: 4, aspectRatio: '16:9' }),
    );
  });

  it('allows automatic duration during a catalog outage', () => {
    const { tool } = toolFor('openrouter-video', 'bytedance/seedance-2.5', {
      source: 'unavailable',
      defaults: {},
    });
    expect(validated(tool, { durationSec: -1 }).durationSec).toBe(-1);
    expect(() => validated(tool, { durationSec: -2 })).toThrow();
    expect(() => validated(tool, { durationSec: 0 })).toThrow();
  });

  it('does not impose the legacy enum on fields the live catalog leaves open', () => {
    const { tool } = toolFor('openrouter-video', 'partial', { source: 'model', defaults: {} });
    const args = { resolution: '360p', aspectRatio: '2:1' };
    expect(validated(tool, args)).toMatchObject(args);
    expect(() => validated(tool, { durationSec: 1.5 })).toThrow();
  });

  it("builds the schema from a resolved video slot's model, as a run wires it", () => {
    const tool = buildGenerateVideoTool({
      videoConnection: {
        providerId: 'seedance',
        modelId: 'doubao-seedance-2-0-fast-260128',
        apiKey: 'test-key',
        managed: false,
        userEndpoint: false,
        origin: 'configuration',
      },
    });
    expect(() => validated(tool, { resolution: '1080p' })).toThrow();
    expect(validated(tool, { resolution: '480p' }).resolution).toBe('480p');
  });

  it('keeps the generic schema when no provider is configured', () => {
    const tool = buildGenerateVideoTool({
      getConfiguredVideoProviders: () => ({}),
      resolveVideoProviderConfig: () => providerConfig,
    });
    expect(tool.parameters).toBe(GenerateVideoParams);
  });

  it('no longer says provider capabilities may normalize a value', () => {
    for (const tool of [
      toolFor('seedance', 'doubao-seedance-2-0-260128').tool,
      toolFor('kling', 'kling-v2-6').tool,
    ]) {
      expect(JSON.stringify(tool.parameters)).not.toMatch(/normaliz/i);
      expect(tool.description).not.toMatch(/normaliz/i);
    }
  });
});
