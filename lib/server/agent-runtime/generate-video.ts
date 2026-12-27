import type { AgentTool } from '@earendil-works/pi-agent-core';
import { nanoid } from 'nanoid';
import { Type, type Static, type TSchema } from 'typebox';

import { VIDEO_PROVIDERS } from '@/lib/media/video-providers';
import {
  describeVideoOptionChoice,
  describeVideoOptions,
  formatVideoOptionsIssues,
  UnsupportedVideoOptionsError,
  validateVideoOptions,
  videoOptionChoices,
  type VideoOptionChoices,
  type VideoOptionField,
} from '@/lib/media/video-capabilities';
import { videoConfigForSlot } from '@/lib/server/media/video-registry';
import type { MediaConnection } from '@/lib/server/model-config/media';
import type {
  VideoAspectRatio,
  VideoGenerationConfig,
  VideoGenerationOptions,
  VideoProviderId,
  VideoResolution,
} from '@/lib/media/types';
import { enabledProviderIds, isServerProviderDisabled } from '@/lib/server/provider-config';
import { createLogger } from '@/lib/logger';
import { isGeneratedMediaPlaceholder } from '@/lib/media/media-ref';
import type { Scene } from '@/lib/types/stage';
import type { CourseStore, CourseToolDeps } from './course-tools';
import { changeScene } from './document-writes';
import { COURSE_STAGE_ID_DESCRIPTION } from './course-stage';
import { errorResult, MEDIA_TOOL_ERROR_REASONS } from './media-tool-result';
import { runStageMutation } from './mutation-fence';
const log = createLogger('AgentGenerateVideo');

export const GENERATE_VIDEO_TOOL_NAME = 'generate_video';
export const GenerateVideoParams = Type.Object({
  stageId: Type.String({ description: COURSE_STAGE_ID_DESCRIPTION }),
  prompt: Type.String({
    minLength: 1,
    description: 'A concrete visual and motion description of the video to create.',
  }),
  aspectRatio: Type.Optional(
    Type.Union(
      [
        Type.Literal('16:9'),
        Type.Literal('4:3'),
        Type.Literal('1:1'),
        Type.Literal('9:16'),
        Type.Literal('3:4'),
        Type.Literal('21:9'),
      ],
      { description: 'Requested output aspect ratio.' },
    ),
  ),
  durationSec: Type.Optional(
    Type.Number({
      minimum: 1,
      description: 'Requested duration in seconds.',
    }),
  ),
  resolution: Type.Optional(
    Type.Union([Type.Literal('480p'), Type.Literal('720p'), Type.Literal('1080p')], {
      description: 'Requested output resolution.',
    }),
  ),
});

/**
 * The parameters execute reads. The schema the agent sees is built for the
 * configured model ({@link generateVideoParamsFor}), so values such as
 * `adaptive` or `4k` arrive that the fallback schema above does not list.
 */
type GenerateVideoToolParams = Omit<
  Static<typeof GenerateVideoParams>,
  'aspectRatio' | 'resolution'
> & {
  aspectRatio?: VideoAspectRatio;
  resolution?: VideoResolution;
};

const FIELD_NAMES: Record<VideoOptionField, string> = {
  aspectRatio: 'aspect ratio',
  duration: 'duration',
  resolution: 'resolution',
};

function acceptedValues(field: VideoOptionField, choices: VideoOptionChoices): string {
  return `The configured video model accepts: ${describeVideoOptionChoice(field, choices)}.`;
}

function omittedValue(value: string | number | undefined): string {
  return value === undefined ? '' : ` Omit for ${value}.`;
}

/**
 * The parameter schema for a model that declares its capabilities: only the
 * values it accepts. Durations are whole seconds as `multipleOf: 1` rather
 * than an integer type, because the tool runtime converts arguments to the
 * schema before checking them, and an integer type would turn 7.5 into 7.
 */
function durationParam(choices: VideoOptionChoices) {
  const { durations, defaults } = choices;
  if (!durations) {
    const seconds = Type.Number({
      minimum: 1,
      multipleOf: 1,
      description: 'Requested duration in seconds.',
    });
    return Type.Optional(
      choices.source === 'unavailable'
        ? Type.Union([seconds, Type.Literal(-1)], {
            description: 'Requested duration in seconds, or -1 for automatic length if supported.',
          })
        : seconds,
    );
  }
  const description = `Requested duration in seconds. ${acceptedValues('duration', choices)}${omittedValue(defaults.duration)}`;
  if ('values' in durations) {
    return Type.Optional(
      Type.Union(
        durations.values.map((value) => Type.Literal(value)),
        { description },
      ),
    );
  }
  const range = { minimum: durations.min, maximum: durations.max, multipleOf: 1 };
  return Type.Optional(
    durations.extra?.length
      ? Type.Union([Type.Number(range), ...durations.extra.map((value) => Type.Literal(value))], {
          description,
        })
      : Type.Number({ ...range, description }),
  );
}

function modelVideoParams(choices: VideoOptionChoices): TSchema {
  const { aspectRatios, resolutions, defaults } = choices;
  const generic = GenerateVideoParams.properties;
  return Type.Object({
    stageId: generic.stageId,
    prompt: generic.prompt,
    aspectRatio: aspectRatios
      ? Type.Optional(
          Type.Union(
            aspectRatios.map((ratio) => Type.Literal(ratio)),
            {
              description: `Requested output aspect ratio. ${acceptedValues('aspectRatio', choices)}${omittedValue(defaults.aspectRatio)}`,
            },
          ),
        )
      : Type.Optional(Type.String({ minLength: 1, description: 'Requested output aspect ratio.' })),
    durationSec: durationParam(choices),
    resolution: resolutions
      ? Type.Optional(
          Type.Union(
            resolutions.map((resolution) => Type.Literal(resolution)),
            {
              description: `Requested output resolution. ${acceptedValues('resolution', choices)}${omittedValue(defaults.resolution)}`,
            },
          ),
        )
      : Type.Optional(Type.String({ minLength: 1, description: 'Requested output resolution.' })),
  });
}

/** Describe only fields for which the catalog supplied choices. */
export function generateVideoParamsFor(
  providerId: VideoProviderId | undefined,
  model: string | undefined,
  live?: VideoOptionChoices,
): { parameters: TSchema; summary?: string } {
  if (!providerId) return { parameters: GenerateVideoParams };
  const choices = live ?? videoOptionChoices(providerId, model ?? '');
  if (choices.source === 'legacy') return { parameters: GenerateVideoParams };
  const fields = (['aspectRatio', 'duration', 'resolution'] as const)
    .flatMap((field) => {
      const values = describeVideoOptionChoice(field, choices);
      return values ? [`${FIELD_NAMES[field]} ${values}`] : [];
    })
    .join('; ');
  return {
    parameters: modelVideoParams(choices),
    summary: fields ? `The configured video model accepts ${fields}.` : undefined,
  };
}

type PersistedMedia = { src: string; poster?: string };

export interface GenerateVideoToolDeps extends Pick<
  CourseToolDeps,
  'sessionId' | 'abortSignal' | 'ownerId'
> {
  startVideo?: (
    ref: string,
    options: VideoGenerationOptions & { stageId: string },
  ) => Promise<void>;
  /**
   * The video slot, resolved for the run's owner before the toolset is built
   * (serverMediaConnection): the default provider listing and config come from
   * it, and without it there is no video generation.
   */
  videoConnection?: MediaConnection | 'off' | null;
  /** The runner's catalog lookup for this slot, shared by the schema and execution. */
  videoOptions?: VideoOptionChoices;
  getConfiguredVideoProviders?: () => Record<string, { models?: string[]; disabled?: boolean }>;
  resolveVideoProviderConfig?: (providerId: VideoProviderId) => VideoGenerationConfig;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error('aborted');
}

/**
 * Enabled video provider ids from the listing: configured and not
 * force-disabled (#665). The gate and the selector both resolve enabledness
 * through {@link enabledProviderIds}, so an operator force-off is never
 * registered or selected.
 */
function configuredProviderIds(
  configured: Record<string, { models?: string[]; disabled?: boolean }>,
): VideoProviderId[] {
  return enabledProviderIds(configured).filter(
    (id): id is VideoProviderId => id in VIDEO_PROVIDERS,
  );
}

/** The one-provider listing of a resolved video slot. */
function slotVideoListing(
  connection: MediaConnection | 'off' | null | undefined,
): Record<string, { models?: string[]; disabled?: boolean }> {
  return connection && connection !== 'off' ? { [connection.providerId]: {} } : {};
}

/** The generation config of a resolved video slot. */
function slotVideoConfig(
  connection: MediaConnection | 'off' | null | undefined,
  providerId: VideoProviderId,
): VideoGenerationConfig {
  if (!connection || connection === 'off' || connection.providerId !== providerId) {
    throw new Error('the video slot does not resolve to this provider');
  }
  return videoConfigForSlot(connection);
}

function videoProviderSource(deps: Partial<GenerateVideoToolDeps>) {
  return {
    getConfigured:
      deps.getConfiguredVideoProviders ?? (() => slotVideoListing(deps.videoConnection)),
    resolveConfig:
      deps.resolveVideoProviderConfig ??
      ((providerId: VideoProviderId) => slotVideoConfig(deps.videoConnection, providerId)),
  };
}

/** The provider a call goes to: the first configured one that has its required key. */
function selectVideoProvider(
  getConfigured: () => Record<string, { models?: string[]; disabled?: boolean }>,
  resolveConfig: (providerId: VideoProviderId) => VideoGenerationConfig,
): VideoProviderId | undefined {
  return configuredProviderIds(getConfigured()).find((id) => {
    const provider = VIDEO_PROVIDERS[id];
    return !provider.requiresApiKey || !!resolveConfig(id).apiKey;
  });
}

/** Capability gate used before the tool enters a session's registered toolset. */
export function hasConfiguredVideoGeneration(
  depsOrConnection?: Partial<GenerateVideoToolDeps> | MediaConnection | 'off' | null,
): boolean {
  if (!depsOrConnection || depsOrConnection === 'off') return false;
  const isConnection =
    typeof depsOrConnection === 'object' &&
    'providerId' in depsOrConnection &&
    typeof (depsOrConnection as { providerId?: unknown }).providerId === 'string';
  const deps: Partial<GenerateVideoToolDeps> = isConnection
    ? { videoConnection: depsOrConnection as MediaConnection }
    : (depsOrConnection as Partial<GenerateVideoToolDeps>);
  if (deps.videoConnection === 'off' || deps.videoConnection === null) return false;
  const { getConfigured, resolveConfig } = videoProviderSource(deps);
  return configuredProviderIds(getConfigured()).some((providerId) => {
    const provider = VIDEO_PROVIDERS[providerId];
    const config = resolveConfig(providerId);
    return !provider.requiresApiKey || !!config.apiKey;
  });
}

/** Move the binding and its bytes together without replacing an author-selected source. */
function rewriteVideoElementPlaceholder<
  T extends { type: string; src?: string; mediaRef?: string; poster?: string },
>(
  stageId: string,
  element: T,
  ref: string,
  media: PersistedMedia,
): { element: T; changed: boolean } {
  if (element.type !== 'video') return { element, changed: false };
  if (element.mediaRef !== ref && element.src !== ref) return { element, changed: false };

  // A `src` this patch may overwrite: the placeholder itself, nothing at all,
  // or a previously generated src of THIS stage (regeneration through the
  // legacy local-disk shape, in both the relative form that flow wrote and the
  // absolute form the classic pipeline persists). Scoped to the stage's own
  // media root so a user's pick copied from another stage is preserved.
  //
  // An allocated `ast_` id is deliberately NOT replaceable. It is a concrete
  // choice — a pick from the shared library, or the previous generation — and
  // the pre-#1522 rule preserved exactly such a value. Regeneration still
  // works without overwriting it: `mediaRef` takes the new id, and
  // `sourceRef = concreteSrc ?? mediaRef ?? src` prefers `mediaRef` over a
  // non-concrete `src`, so the new video is what renders.
  const generatedPrefix = `/api/classroom-media/${stageId}/`;
  const isReplaceableSrc = (value: unknown): boolean => {
    if (value === undefined || value === '' || value === ref) return true;
    if (typeof value !== 'string') return false;
    if (value.startsWith(generatedPrefix)) return true;
    try {
      return new URL(value).pathname.startsWith(generatedPrefix);
    } catch {
      return false;
    }
  };
  // A poster this patch may write over: none of its own, or a generation
  // placeholder. An author-chosen poster and an already-allocated one are
  // never overwritten by a generated one — the same rule as the classic
  // chain's `rewriteSlideMediaReference`.
  const isReplaceablePoster = (value: unknown): boolean => {
    if (value === undefined || value === '' || value === ref) return true;
    return typeof value === 'string' && isGeneratedMediaPlaceholder(value);
  };

  // RULE 1 — every replaceable slot takes the new id (see the two
  // policies above for what that means per slot). The `mediaRef` rewrite
  // is safe even when the user has swapped in their own concrete `src`: a
  // concrete src still wins in `resolveVideoMediaForElement`, so their
  // pick renders and `mediaRef` merely stops being a dangling placeholder.
  let nextMediaRef = element.mediaRef === ref ? media.src : element.mediaRef;
  const nextSrc = isReplaceableSrc(element.src) ? media.src : element.src;
  const nextPoster =
    media.poster && isReplaceablePoster(element.poster) ? media.poster : element.poster;

  // RULE 2 — nothing may shadow the id we just wrote into `src`. Once
  // `src` holds this job's allocated id, `mediaRef` holds that same id or
  // nothing at all: whatever else sits there wins in `sourceRef` and would
  // render the previous video, another job's skeleton, or an imported URL
  // forever. It applies whether or not that value is a generated
  // reference — a concrete URL reaches `mediaRef` through the importer and
  // through `patch_stage`, and hid the finished job just as effectively.
  // The element was bound to THIS job on purpose, so its result is what
  // has to resolve. This is the classic chain's
  // `normalizeGeneratedVideoRefs`
  // (`packages/@openmaic/generation/src/scene-generator.ts:437-440`, which
  // deletes `mediaRef` whenever a non-generated `src` is set) expressed for
  // the one transition this patch performs; that function is private to the
  // generation package and keyed on outline vocabulary, so the rule is
  // mirrored rather than imported.
  if (nextSrc === media.src && nextMediaRef !== media.src) {
    nextMediaRef = undefined;
  }

  if (
    nextMediaRef === element.mediaRef &&
    nextSrc === element.src &&
    nextPoster === element.poster
  ) {
    return { element, changed: false };
  }
  const next = { ...element } as Record<string, unknown>;
  if (nextMediaRef === undefined) delete next.mediaRef;
  else next.mediaRef = nextMediaRef;
  if (nextSrc !== undefined) next.src = nextSrc;
  if (nextPoster !== undefined) next.poster = nextPoster;
  return { element: next as unknown as T, changed: true };
}

/**
 * Reconcile any video elements on a newly authored or patched slide canvas
 * against background `generate_video` tasks that already settled for `stageId`
 * before the element was written to the document.
 */
export function reconcileSettledSlideVideoPlaceholders<
  TCanvas extends {
    elements: Array<{ type: string; src?: string; mediaRef?: string; poster?: string }>;
  },
>(
  stageId: string,
  canvas: TCanvas,
  videos: ReadonlyMap<string, PersistedMedia | 'generating'>,
): TCanvas {
  let touched = false;
  const elements = canvas.elements.map((element) => {
    if (element.type !== 'video') return element;
    let current = element;
    for (const candidateRef of [element.mediaRef, element.src]) {
      if (typeof candidateRef !== 'string' || !isGeneratedMediaPlaceholder(candidateRef)) continue;
      const media = videos.get(candidateRef);
      if (!media || media === 'generating') continue;
      const rewritten = rewriteVideoElementPlaceholder(stageId, current, candidateRef, media);
      if (rewritten.changed) {
        current = rewritten.element;
        touched = true;
      }
    }
    return current;
  });
  return touched ? { ...canvas, elements } : canvas;
}

/**
 * A video can finish between preparing an edit and committing it. Once the
 * page is visible, either its writer sees the stored bytes here or the media
 * lane sees the new placeholder when it reads the course after storing them.
 */
export async function reconcileWrittenVideos(
  deps: CourseToolDeps,
  stageId: string,
  refs: string[],
  signal?: AbortSignal,
) {
  if (!refs.length || !deps.readVideos) return;
  try {
    for (const [ref, video] of await deps.readVideos(stageId, refs)) {
      if (video !== 'generating')
        await patchStageVideoPlaceholder(deps.store, stageId, ref, video, signal);
    }
  } catch (error) {
    log.warn('Could not reconcile a video after the page write', error);
  }
}

export async function patchStageVideoPlaceholder(
  store: CourseStore,
  stageId: string,
  ref: string,
  media: PersistedMedia,
  signal?: AbortSignal,
): Promise<number> {
  const doc = await store.loadDocument(stageId);
  if (!doc) return 0;
  let patched = 0;
  for (const candidate of doc.scenes) {
    if (candidate.type !== 'slide') continue;
    const written = await runStageMutation(signal, () =>
      changeScene(store, stageId, candidate.id, (scene) => {
        if (scene?.type !== 'slide' || scene.content.type !== 'slide') return null;
        const canvas = scene.content.canvas;
        const next = reconcileSettledSlideVideoPlaceholders(
          stageId,
          canvas,
          new Map([[ref, media]]),
        );
        return next === canvas
          ? null
          : ({ ...scene, content: { ...scene.content, canvas: next } } as Scene);
      }),
    );
    if (written) patched += 1;
  }
  return patched;
}

export function generateVideoPromptBlock(): string {
  return 'generate_video is asynchronous: it returns a `gen_vid_...` placeholder immediately and the video completes in the background. Patch the placeholder onto a video element with patch_stage right away; the page updates itself when the video is ready.';
}

const GENERATE_VIDEO_DESCRIPTION =
  'Start creating a new video from a prompt for the explicitly targeted course. Returns IMMEDIATELY with a placeholder ref (gen_vid_...): the video generates in the background (this can take minutes) and the page updates itself when it is ready. Right after this call, put the returned ref on a video element — patch_stage set mediaRef (or src) of an existing element, or add a new video element carrying it. Video elements also support autoplay and poster. Do not wait for the video and do not retry while a ref is pending. This tool never edits a page itself.';

/** The schema for the provider and model a call would use (see execute). */
function configuredVideoParams(
  getConfigured: () => Record<string, { models?: string[]; disabled?: boolean }>,
  resolveConfig: (providerId: VideoProviderId) => VideoGenerationConfig,
  live?: VideoOptionChoices,
): { parameters: TSchema; summary?: string } {
  try {
    const providerId = selectVideoProvider(getConfigured, resolveConfig);
    return generateVideoParamsFor(
      providerId,
      providerId ? resolveConfig(providerId).model : undefined,
      live,
    );
  } catch (error) {
    log.warn('Video tool schema falls back to the generic one:', error);
    return { parameters: GenerateVideoParams };
  }
}

export function buildGenerateVideoTool(deps: GenerateVideoToolDeps): AgentTool<TSchema, unknown> & {
  capability: 'video';
  promptBlock: string;
} {
  const { getConfigured, resolveConfig } = videoProviderSource(deps);
  const { videoOptions } = deps;
  const { parameters, summary } = configuredVideoParams(getConfigured, resolveConfig, videoOptions);

  return {
    name: GENERATE_VIDEO_TOOL_NAME,
    label: 'Generate video',
    description: summary ? `${GENERATE_VIDEO_DESCRIPTION} ${summary}` : GENERATE_VIDEO_DESCRIPTION,
    parameters,
    capability: 'video',
    promptBlock: generateVideoPromptBlock(),
    async execute(toolCallId, rawParams, signal) {
      const params = rawParams as GenerateVideoToolParams;
      throwIfAborted(signal ?? deps.abortSignal);

      const prompt = params.prompt.trim();
      if (!prompt) return errorResult('Video generation failed: prompt must not be empty.');
      const stageId = params.stageId;

      const providerId = selectVideoProvider(getConfigured, resolveConfig);
      if (!providerId) {
        log.warn(`[${toolCallId}] Video generation unavailable: no enabled server video provider`);
        return errorResult(
          'Video generation is unavailable: no server video provider is available.',
          {
            stageId,
            sessionId: deps.sessionId,
            reason: MEDIA_TOOL_ERROR_REASONS.noProvider,
          },
        );
      }

      // Defense in depth: the operator force-off is authoritative at the call
      // boundary — even if a caller explicitly selects a disabled provider id,
      // the call fails before any provider I/O (#665).
      if (isServerProviderDisabled('video', providerId)) {
        log.warn(
          `[${toolCallId}] Video generation rejected: provider ${providerId} is force-disabled`,
        );
        return errorResult('Video generation is unavailable.', {
          stageId,
          reason: MEDIA_TOOL_ERROR_REASONS.providerDisabled,
        });
      }

      const providerConfig = resolveConfig(providerId);
      const model = providerConfig.model;
      // Same fail-loud discipline as generate_image: the server-side model
      // resolution is authoritative, and a provider that expects an explicit
      // model errors here instead of silently defaulting.
      if ((VIDEO_PROVIDERS[providerId]?.models?.length ?? 0) > 0 && !model) {
        log.warn(
          `[${toolCallId}] Video generation unavailable: no model configured for provider ${providerId}`,
        );
        return errorResult(
          'Video generation is unavailable: no model is configured for the selected video provider on this server.',
          {
            stageId,
            reason: MEDIA_TOOL_ERROR_REASONS.missingModel,
          },
        );
      }
      const requested: VideoGenerationOptions = {
        prompt,
        ...(params.aspectRatio ? { aspectRatio: params.aspectRatio } : {}),
        ...(params.durationSec != null ? { duration: params.durationSec } : {}),
        ...(params.resolution ? { resolution: params.resolution } : {}),
        stageId,
      };
      let normalized: VideoGenerationOptions;
      try {
        normalized = validateVideoOptions(providerId, model ?? '', requested, videoOptions).options;
      } catch (error) {
        if (!(error instanceof UnsupportedVideoOptionsError)) throw error;
        // The provider and model stay in the server log; the agent gets the
        // fields and supported values, and can call again with valid ones.
        log.warn(`[${toolCallId}] Video generation rejected: ${error.message}`);
        return errorResult(formatVideoOptionsIssues(error.issues), {
          stageId,
          reason: MEDIA_TOOL_ERROR_REASONS.invalidOptions,
        });
      }
      log.info(
        `[${toolCallId}] Generating video: provider=${providerId}, model=${model ?? 'default'}, ` +
          `requested={${describeVideoOptions(requested)}}, resolved={${describeVideoOptions(normalized)}}`,
      );

      // Publish the ref only once the generation runner can recover it.
      const ref = `gen_vid_${nanoid(16)}`;
      try {
        if (!deps.startVideo) throw new Error('Missing video runner');
        await deps.startVideo(ref, { ...normalized, stageId });
      } catch (error) {
        log.error(`[${toolCallId}] Could not start video generation`, error);
        return errorResult('Video generation failed.', {
          stageId,
          reason: MEDIA_TOOL_ERROR_REASONS.generationFailed,
        });
      }

      return {
        content: [
          {
            type: 'text',
            text: `Video generation started in the background (ref=${ref}). Patch this ref onto a video element's mediaRef (or src) with patch_stage NOW so the page shows a placeholder; the element updates automatically when the video is ready (a media_ready event reports the outcome). Do not block on it.`,
          },
        ],
        details: {
          ref,
          stageId,
          status: 'generating',
        },
      };
    },
  };
}
