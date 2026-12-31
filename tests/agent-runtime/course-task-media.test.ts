import type { ClaimedAgentSession } from '@openmaic/storage';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { courseTaskMedia } from '@/lib/server/agent-runtime/course-task-media';
import { buildGenerateImageTool } from '@/lib/server/agent-runtime/generate-image';
import type { SceneTtsInput } from '@/lib/server/agent-runtime/scene-tts';
import { CourseTaskError } from '@/lib/server/sessions/course-task-types';
import type { StoreGeneratedAssetInput } from '@/lib/server/store-generated-asset';

const hooks = vi.hoisted(() => ({
  allowed: vi.fn(),
  execution: vi.fn(),
  lease: vi.fn(),
  connection: vi.fn(),
  generate: vi.fn(),
  voice: vi.fn(),
  store: vi.fn(),
  authorize: vi.fn(),
}));
vi.mock('@/lib/server/sessions/course-task-policy', () => ({
  courseTaskMediaAllowed: hooks.allowed,
  assertCourseTaskAuthorized: hooks.execution,
}));
vi.mock('@/lib/server/agent-runtime/store', () => ({
  agentSessionStoreIn: () => ({ assertActiveLease: hooks.lease }),
}));
vi.mock('@/lib/server/model-config/media', () => ({
  serverMediaConnection: hooks.connection,
  authorizeMediaModel: vi.fn(),
}));
vi.mock('@/lib/server/media/image-registry', () => ({ generateImage: hooks.generate }));
vi.mock('@/lib/audio/tts-providers', async (original) => ({
  ...(await original<typeof import('@/lib/audio/tts-providers')>()),
  generateTTS: hooks.voice,
}));
vi.mock('@/lib/server/store-generated-asset', async (original) => ({
  ...(await original<typeof import('@/lib/server/store-generated-asset')>()),
  storeGeneratedAssetOrThrow: hooks.store,
}));
vi.mock('@/lib/server/usage-storage', () => ({ recordGenerationUsage: vi.fn() }));

const meta = {
  id: 'session',
  ownerId: 'teacher',
  stageId: 'assigned',
  attempt: 3,
  lease: { workerId: 'worker' },
} as ClaimedAgentSession;
const media = () => courseTaskMedia(meta, hooks.authorize);
const tx = { query: vi.fn() };
const png =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const input = { stageId: meta.stageId, prompt: 'A wave' };
const read = (): SceneTtsInput => ({
  ownerId: meta.ownerId,
  force: false,
  scene: {
    id: 'scene',
    stageId: meta.stageId,
    type: 'slide',
    actions: [{ id: 'speech', type: 'speech', text: 'Notice the crest.' }],
  } as SceneTtsInput['scene'],
});
const provider = (kind: string) => ({
  providerId: kind === 'tts' ? 'openai-tts' : 'openai-image',
  managed: true,
  userEndpoint: false,
  origin: 'configuration',
  apiKey: 'fake',
});

describe('per-claim course media', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    hooks.allowed.mockResolvedValue(true);
    hooks.connection.mockImplementation(async (kind) => provider(kind));
    hooks.store.mockImplementation(async (asset: StoreGeneratedAssetInput) => {
      await asset.fence!(tx);
      const ref = 'ast_' + asset.kind;
      await asset.afterPut!(tx, ref);
      return ref;
    });
    hooks.generate.mockResolvedValue({ base64: png, width: 1, height: 1 });
    hooks.voice.mockResolvedValue({ audio: Buffer.from('RIFF0000WAVE'), format: 'mp3' });
  });

  it('does not resolve denied slots and omits unconfigured or personal providers', async () => {
    hooks.allowed.mockResolvedValue(false);
    expect((await media()).tools.size).toBe(0);
    expect(hooks.connection).not.toHaveBeenCalled();
    hooks.allowed.mockResolvedValue(true);
    hooks.connection.mockImplementation(async (kind) => ({ ...provider(kind), apiKey: '' }));
    expect((await media()).tools.size).toBe(0);
    hooks.connection.mockImplementation(async (kind) => ({ ...provider(kind), managed: false }));
    expect((await media()).tools.size).toBe(0);
    hooks.connection.mockImplementation(async (kind) => (kind === 'tts' ? provider(kind) : null));
    expect([...(await media()).tools]).toEqual(['generate_tts']);
  });

  it('binds each asset to the owner and stage, recording only committed allocations', async () => {
    const scope = await media();
    const image = buildGenerateImageTool({ ...scope.deps, ownerId: meta.ownerId });
    expect((await image.execute('img', input)).details).toMatchObject({ src: 'ast_image' });
    const speech = read();
    await scope.deps.synthesizeTts!(speech);
    expect(speech.scene.actions).toMatchObject([{ audioId: 'ast_audio' }]);
    expect(hooks.connection.mock.calls).toEqual([['image'], ['tts']]);
    expect(hooks.lease).toHaveBeenCalledTimes(4);
    expect(hooks.lease).toHaveBeenCalledWith(meta.id, 'worker', 3, tx);
    expect(hooks.execution).toHaveBeenCalledWith(meta, tx);
    for (const mimeType of ['image/png', 'audio/wav']) {
      expect(hooks.store).toHaveBeenCalledWith(
        expect.objectContaining({
          ownerId: meta.ownerId,
          stageId: meta.stageId,
          mimeType,
        }),
      );
    }
    expect([...scope.generated]).toEqual([
      ['ast_image', 'image'],
      ['ast_audio', 'audio'],
    ]);
    expect((await media()).generated.size).toBe(0);
  });

  it('refuses foreign targets even at the service boundary', async () => {
    const scope = await media();
    const speech = read();
    speech.scene.stageId = 'foreign';
    await expect(scope.deps.synthesizeTts!(speech)).rejects.toMatchObject({
      code: 'TASK_FORBIDDEN',
    });
    const image = buildGenerateImageTool({ ...(await media()).deps, ownerId: meta.ownerId });
    expect(await image.execute('img', { ...input, stageId: 'foreign' })).toMatchObject({
      isError: true,
    });
    expect(hooks.generate).not.toHaveBeenCalled();
    expect(hooks.voice).not.toHaveBeenCalled();
    expect(hooks.store).not.toHaveBeenCalled();
  });

  it.each(['<svg/>', 'BM000000'])(
    'rejects unsupported bytes posing as a PNG (%s)',
    async (payload) => {
      const scope = await media();
      hooks.generate.mockResolvedValue({
        base64: Buffer.from(payload).toString('base64'),
        mimeType: 'image/png',
      });
      const image = buildGenerateImageTool({ ...scope.deps, ownerId: meta.ownerId });
      expect(await image.execute('img', input)).toMatchObject({ isError: true });
      await expect(scope.check('image')).rejects.toMatchObject({ code: 'TASK_FORBIDDEN' });
      expect(hooks.store).not.toHaveBeenCalled();
    },
  );

  it('stops an in-flight image after revocation even if the grant later returns', async () => {
    const scope = await media();
    hooks.generate.mockImplementationOnce(async () => {
      hooks.allowed.mockResolvedValueOnce(false);
      return { base64: png };
    });
    const image = buildGenerateImageTool({ ...scope.deps, ownerId: meta.ownerId });
    expect(await image.execute('img', input)).toMatchObject({ isError: true });
    await expect(scope.check('image')).rejects.toMatchObject({ code: 'TASK_FORBIDDEN' });
    expect(hooks.store).not.toHaveBeenCalled();
  });

  it('rechecks inside a narration retry, without trying the provider again when revoked', async () => {
    const scope = await media();
    hooks.voice.mockRejectedValueOnce(new Error('temporary'));
    const speech = read();
    speech.sleep = async () => {
      hooks.allowed.mockResolvedValueOnce(false);
    };
    await expect(scope.deps.synthesizeTts!(speech)).rejects.toMatchObject({
      code: 'TASK_FORBIDDEN',
    });
    expect(hooks.voice).toHaveBeenCalledTimes(1);
    expect(hooks.store).not.toHaveBeenCalled();
  });

  it('rejects an unrecognized audio payload before allocating bytes', async () => {
    const scope = await media();
    hooks.voice.mockResolvedValue({ audio: Buffer.from('<html>'), format: 'wav' });
    await expect(scope.deps.synthesizeTts!(read())).rejects.toMatchObject({
      code: 'TASK_FORBIDDEN',
    });
    expect(hooks.store).not.toHaveBeenCalled();
  });

  it('remembers a lost lease when the image tool returns an ordinary error result', async () => {
    const scope = await media();
    const lost = new Error('lease lost');
    hooks.lease.mockRejectedValueOnce(lost);
    const image = buildGenerateImageTool({ ...scope.deps, ownerId: meta.ownerId });
    expect(await image.execute('img', input)).toMatchObject({ isError: true });
    await expect(scope.check('image', true)).rejects.toBe(lost);
    expect(scope.generated.size).toBe(0);
  });

  it('refuses a late allocation before commit on the same transaction', async () => {
    const scope = await media();
    hooks.execution
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new CourseTaskError('TASK_FORBIDDEN'));
    const speech = read();
    await expect(scope.deps.synthesizeTts!(speech)).rejects.toMatchObject({
      code: 'TASK_FORBIDDEN',
    });
    expect(hooks.lease).toHaveBeenCalledTimes(2);
    expect(scope.generated.size).toBe(0);
    expect(speech.scene.actions![0]).not.toHaveProperty('audioId');
  });
});
