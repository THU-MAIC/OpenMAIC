import type { ClaimedAgentSession } from '@openmaic/storage';
import type { Queryable } from '@openmaic/storage/document/pg';
import { agentToolBudgetRemainingMs } from '@/lib/agent/runtime/tool-timeout';
import { sniffAudioContainer } from '@/lib/media/sniff-audio-container';
import { generateImage } from '@/lib/server/media/image-registry';
import { authorizeMediaModel, serverMediaConnection } from '@/lib/server/model-config/media';
import {
  assertCourseTaskAuthorized,
  courseTaskMediaAllowed,
} from '@/lib/server/sessions/course-task-policy';
import { CourseTaskError } from '@/lib/server/sessions/course-task-types';
import { storeGeneratedAssetOrThrow } from '@/lib/server/store-generated-asset';
import { base64ImageMimeType } from '@/lib/utils/base64';
import { canonicalArchiveMedia } from '@/lib/video-export/archive-media';
import type { CourseToolDeps } from './course-tools';
import {
  hasConfiguredImageGeneration,
  imageBytes,
  type GenerateImageToolDeps,
} from './generate-image';
import { hasConfiguredTtsCapability, synthesizeSceneNarration } from './scene-tts';
import { agentSessionStoreIn } from './store';

export const COURSE_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const;

type Capability = 'image' | 'tts';
type AssetKind = 'image' | 'audio';

export interface CourseTaskMedia {
  deps: Partial<GenerateImageToolDeps> & Pick<CourseToolDeps, 'synthesizeTts'>;
  tools: ReadonlySet<string>;
  generated: ReadonlyMap<string, AssetKind>;
  check(kind: Capability, inTransaction?: boolean): Promise<void>;
  recheck(): Promise<void>;
}

/** Per-claim capabilities. Only server slots may supply a credential or a voice. */
export async function courseTaskMedia(
  meta: ClaimedAgentSession,
  authorize: () => Promise<void>,
): Promise<CourseTaskMedia> {
  const { ownerId, stageId, lease } = meta;
  if (!lease) throw new CourseTaskError('TASK_FORBIDDEN');
  const { workerId } = lease;
  const resolve = async (kind: Capability) => {
    if (!(await courseTaskMediaAllowed(meta, kind))) return null;
    try {
      const slot = await serverMediaConnection(kind);
      return slot && slot !== 'off' && slot.managed ? slot : null;
    } catch {
      // An unavailable optional slot must not block the other tools.
      return null;
    }
  };
  const [image, tts] = await Promise.all([resolve('image'), resolve('tts')]);
  // Recheck advertised capabilities even before the first provider call.
  const granted = new Set<Capability>();
  if (hasConfiguredImageGeneration(image)) granted.add('image');
  if (hasConfiguredTtsCapability(tts)) granted.add('tts');
  const tools = new Set([...granted].map((kind) => 'generate_' + kind));
  // IDs come only from a successful allocation, never the model or a tool argument.
  const generated = new Map<string, AssetKind>();

  // The shared tools can turn errors into tool results. Keep a denial fatal,
  // including when a retry could otherwise see an active grant again.
  const denied = new AbortController();
  function forbidden(): never {
    const error = new CourseTaskError('TASK_FORBIDDEN');
    denied.abort(error);
    throw error;
  }
  async function check(kind: Capability, inTransaction = false) {
    denied.signal.throwIfAborted();
    try {
      if (!inTransaction) await authorize();
      granted.add(kind);
      if (!(await courseTaskMediaAllowed(meta, kind))) throw new CourseTaskError('TASK_FORBIDDEN');
    } catch (error) {
      denied.abort(error);
      throw error;
    }
  }

  async function persist(
    kind: AssetKind,
    bytes: Uint8Array,
    mimeType: string,
    signal?: AbortSignal,
  ) {
    const capability = kind === 'image' ? 'image' : 'tts';
    const fence = async (tx: Queryable) => {
      signal?.throwIfAborted();
      await agentSessionStoreIn(tx).assertActiveLease(meta.id, workerId, meta.attempt, tx);
      await assertCourseTaskAuthorized(meta, tx);
      await check(capability, true);
      signal?.throwIfAborted();
    };
    try {
      await check(capability);
      signal?.throwIfAborted();
      const id = await storeGeneratedAssetOrThrow({
        ownerId,
        stageId,
        bytes,
        mimeType,
        kind,
        fence,
        afterPut: fence,
      });
      await check(capability);
      signal?.throwIfAborted();
      generated.set(id, kind);
      return id;
    } catch (error) {
      denied.abort(error);
      throw error;
    }
  }

  const deps: CourseTaskMedia['deps'] = {
    imageConnection: image,
    async generateConfiguredImage(config, options) {
      const { fetchImpl } = config;
      if (!image || !fetchImpl || options.stageId !== stageId || !tools.has('generate_image'))
        forbidden();
      await check('image');
      authorizeMediaModel(image, 'image', config.model);
      return generateImage(
        {
          ...config,
          async fetchImpl(url, init) {
            await check('image');
            return fetchImpl(url, init);
          },
        },
        options,
      );
    },
    async persistGeneratedImage(input) {
      if (input.ownerId !== ownerId || input.stageId !== stageId || !tools.has('generate_image'))
        forbidden();
      await check('image');
      const { bytes } = await imageBytes(input.result, input.signal);
      // A provider-controlled content type must not make active content an asset.
      const mime = base64ImageMimeType(bytes.subarray(0, 24).toString('base64'));
      if (!mime || !COURSE_IMAGE_TYPES.some((type) => type === mime)) forbidden();
      return persist('image', bytes, mime, input.signal);
    },
    async synthesizeTts(input) {
      if (
        !tts ||
        input.ownerId !== ownerId ||
        input.scene.stageId !== stageId ||
        !tools.has('generate_tts')
      )
        forbidden();
      const signal = input.signal ? AbortSignal.any([input.signal, denied.signal]) : denied.signal;
      return synthesizeSceneNarration({
        ...input,
        signal,
        budgetMs: agentToolBudgetRemainingMs(input.signal) ?? input.budgetMs,
        roster: null,
        media: {
          connection: tts,
          authorize: () => check('tts'),
          async persist(bytes) {
            const extension = sniffAudioContainer(bytes);
            if (!extension) forbidden();
            return persist(
              'audio',
              bytes,
              canonicalArchiveMedia('audio', { extension }).mimeType,
              signal,
            );
          },
        },
      }).catch((error: unknown) => {
        // The shared retry loop translates an aborted attempt to AbortError.
        denied.signal.throwIfAborted();
        throw error;
      });
    },
  };
  return {
    deps,
    tools,
    generated,
    check,
    async recheck() {
      for (const kind of granted) await check(kind, true);
    },
  };
}
