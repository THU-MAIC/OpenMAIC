import { createHash } from 'node:crypto';
import { Type } from 'typebox';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { isActionType } from '@openmaic/dsl';
import {
  buildCompleteScene,
  generateSceneActions,
  generateSceneContent,
  PBLGenerationError,
  type AICallFn,
  type ImageMapping,
  type PdfImage,
  type SceneContentFailureCode,
  type SceneGenerationContext,
} from '@openmaic/generation';

import { putSceneBringingCurrent } from './document-writes';
import {
  buildProjectTools,
  commitProjectScene,
  draftRequired,
  pendingProjectGuard,
  projectConflict,
  projectFailure,
  projectKeyFor,
  projectKeySchema,
  projectScope,
  isProjectTool,
  PROJECT_TOOL_NAMES,
  validProjectTarget,
} from './project-tools';

import type { AppDocumentOutline } from '@/lib/document-store/persistence-types';
import type { SceneOutline } from '@/lib/types/generation';
import type { Action } from '@/lib/types/action';
import type { Scene } from '@/lib/types/stage';
import { COURSE_STAGE_ID_DESCRIPTION } from './course-stage';
import type { CourseToolDeps } from './course-tools';
import { runStageMutation } from './mutation-fence';
import { shiftCourseOrders } from './course-edit/tools';
import { createGenerationAiCallFactory, sceneContentStage } from './generation-ai-call';
import {
  describeNarrationVoice,
  formatTtsFailureTally,
  synthesizeSceneNarration,
} from './scene-tts';
import { toGenerationContent } from './generation-content';
import { skillConstraintCheck } from './skills';
import { interactiveRuntimeFeedback } from './interactive-runtime';
import { codingPageTitle } from '@/lib/server/pbl-v3/generation/title';
import { mayNameAPoolAsset } from '@/lib/media/media-placeholder';
import { isMediaPlaceholder } from '@/lib/store/media-generation';
import { createLogger } from '@/lib/logger';

const MAX_GENERATE_SCENE_MEDIA = 8;
const SUPPORTED_SCENE_TYPES = new Set(['slide', 'quiz', 'interactive', 'pbl']);
const log = createLogger('AgentGenerationTools');

export const SLIDE_DESIGN_DESCRIPTION =
  'Slide pages only: the designer brief for how this page looks, written the way a designer hands a layout to a production artist. Say (1) what the page must make obvious at a glance; (2) the visual style: background, palette with its roles (title, accent, panels), tone and density; (3) the layout: the regions with rough proportions (for example a title band across the top 15%, then a 60/40 split) and which piece of content sits in each region and in what form (table, numbered steps, cards, diagram, chart, formula, image). Refer to the content by role ("the comparison table", "the three steps"); do not restate it: the words on the page come from brief and materialFacts, and this text is never written onto the page. Write it for every slide you generate; leave it out only to let the generator design the page freely.';

const SceneParams = Type.Object({
  stageId: Type.String({ description: COURSE_STAGE_ID_DESCRIPTION }),
  order: Type.Integer({ minimum: 1 }),
  title: Type.String({ minLength: 1 }),
  type: Type.Union([
    Type.Literal('slide'),
    Type.Literal('quiz'),
    Type.Literal('interactive'),
    Type.Literal('pbl'),
  ]),
  widgetType: Type.Optional(
    Type.Union(
      [
        Type.Literal('simulation'),
        Type.Literal('diagram'),
        Type.Literal('code'),
        Type.Literal('game'),
        Type.Literal('visualization3d'),
      ],
      {
        description:
          'Interactive pages only: which widget to build. simulation = parameter explorer, diagram = flowchart/mindmap/hierarchy/system graph, code = programming challenge, game = quiz/puzzle/strategy/card/action, visualization3d = 3D scene. Defaults to simulation when omitted. procedural-skill stays gated behind task-engine mode and is not accepted here.',
      },
    ),
  ),
  // Open object (not Type.Unknown) so the model-facing schema says `type: object`.
  // No Type.Record (emits patternProperties) and no `additionalProperties: true`
  // (Google's converter then keeps an empty `properties`, which Gemini rejects).
  widgetOutline: Type.Optional(
    Type.Object(
      {},
      {
        description:
          'Interactive pages only: widget configuration object matching widgetType (e.g. { concept, keyVariables } for simulation, { diagramType, nodes } for diagram, { language } for code, { gameType, challenge } for game, { visualizationType, objects } for visualization3d). Must be a plain object. Defaults to { concept: title } when widgetType is set; when only widgetOutline is set, widgetType defaults to simulation.',
      },
    ),
  ),
  brief: Type.String({
    minLength: 1,
    description:
      'The teaching intent of this one page: what the learner should take away and how the page gets there. The generator reads it as the page description and may turn its wording into page text, so it carries content intent only, not layout, styling or narration-delivery rules (for a slide, the look goes in design). For pbl, the project description.',
  }),
  instruction: Type.Optional(Type.String()),
  materialFacts: Type.Optional(
    Type.Array(Type.String(), {
      description:
        'The content points the page must present; the generator writes each of them onto the page. Only content meant for learners belongs here; style and layout go in design, and narration constraints do not belong here. For pbl, the target skills.',
    }),
  ),
  design: Type.Optional(
    Type.String({
      description: SLIDE_DESIGN_DESCRIPTION,
    }),
  ),
  media: Type.Optional(
    Type.Array(
      Type.Object({
        src: Type.String({ minLength: 1 }),
        description: Type.String({ minLength: 1 }),
        width: Type.Optional(Type.Number({ minimum: 1 })),
        height: Type.Optional(Type.Number({ minimum: 1 })),
      }),
      {
        maxItems: 8,
        description:
          'Images this page must show. src is a use_material_media or generate_image id (ast_...), an HTTP(S) URL, or a same-origin path. description says what the figure shows and what the learner should read from it. Give width/height from the material listing when known.',
      },
    ),
  ),
});
const CodingSceneParams = Type.Object({
  ...SceneParams.properties,
  projectMode: Type.Optional(
    Type.Union([Type.Literal('coding'), Type.Literal('practice')], {
      description:
        'PBL only. Use coding for a runnable programming project. Publish it with a verified draft. Omit for an ordinary project.',
    }),
  ),
  projectKey: Type.Optional(projectKeySchema),
  projectRevision: Type.Optional(
    Type.Integer({
      minimum: 1,
      description:
        'Coding projects only. Publish the exact revision verified by check_project with scope all.',
    }),
  ),
});
const PublishProjectParams = Type.Object(
  {
    stageId: SceneParams.properties.stageId,
    order: SceneParams.properties.order,
    title: SceneParams.properties.title,
    brief: Type.String({ minLength: 1, description: 'Public project description.' }),
    projectKey: projectKeySchema,
    projectRevision: Type.Integer({ minimum: 1 }),
  },
  { additionalProperties: false },
);
const ListParams = Type.Object({
  stageId: Type.String({ description: COURSE_STAGE_ID_DESCRIPTION }),
});
const ActionsParams = Type.Object({
  stageId: Type.String({ description: COURSE_STAGE_ID_DESCRIPTION }),
  sceneId: Type.Optional(Type.String()),
  order: Type.Optional(Type.Integer({ minimum: 1 })),
  styleDirective: Type.Optional(Type.String()),
  synthesizeAudio: Type.Optional(Type.Boolean()),
});
const DuplicateParams = Type.Object({
  stageId: Type.String({ description: COURSE_STAGE_ID_DESCRIPTION }),
  templateSceneId: Type.Optional(Type.String()),
  templateOrder: Type.Optional(Type.Integer({ minimum: 1 })),
  targetOrder: Type.Integer({ minimum: 1 }),
  title: Type.Optional(Type.String()),
});

type ActionGenerator = typeof generateSceneActions;

export interface GenerationToolDeps extends CourseToolDeps {
  aiCall?: AICallFn;
  generateActions?: ActionGenerator;
}

function sceneIdFor(scenes: readonly Scene[], order: number) {
  const preferred = `scene-p${order}`;
  const taken = new Set(scenes.map((scene) => scene.id));
  if (!taken.has(preferred)) return preferred;
  let suffix = 2;
  while (taken.has(`${preferred}-${suffix}`)) suffix += 1;
  return `${preferred}-${suffix}`;
}

function duplicateId(sessionId: string | undefined, callId: string) {
  const hash = createHash('sha256')
    .update(`${sessionId ?? ''}\0${callId}`)
    .digest('hex')
    .slice(0, 16);
  return `scene-dup-${hash}`;
}

function result(text: string, details: Record<string, unknown>, isError = false) {
  return { content: [{ type: 'text' as const, text }], details, ...(isError ? { isError } : {}) };
}

function outlineFromScene(scene: Scene, snapshot: unknown): SceneOutline {
  const planned = (snapshot as AppDocumentOutline | undefined)?.outlines?.find(
    (entry) => entry.id === scene.outlineId || entry.order === scene.order,
  );
  return {
    ...planned,
    id: scene.outlineId ?? scene.id,
    order: scene.order,
    title: scene.title,
    type: scene.type as SceneOutline['type'],
    description: planned?.description ?? scene.title,
    keyPoints: planned?.keyPoints ?? [],
  };
}

function concreteMediaSrc(src: string): boolean {
  if (src.startsWith('/') && !src.startsWith('//')) return src.length > 1 && !/\s/.test(src);
  if (!/^https?:\/\//i.test(src)) return false;
  try {
    const url = new URL(src);
    return (url.protocol === 'http:' || url.protocol === 'https:') && Boolean(url.hostname);
  } catch {
    return false;
  }
}

/**
 * A media src this tool will pass through onto a page element.
 *
 * An allocated asset id counts, alongside an HTTP(S) URL and a same-origin
 * path. `generate_image` returns an id now that it stores its bytes in the
 * asset pool (#1522), and the documented flow hands that src straight to
 * `generate_scene.media`; the generation package writes a mapping value onto
 * the element verbatim (`resolveImageIds`) and the renderer leases the id from
 * the pool, so it needs no other treatment here. `isMediaPlaceholder` still
 * answers true for it — an id does need resolving before it renders — which is
 * why the id is admitted ahead of that question rather than by changing what
 * it means. What stays refused is what was always refused: a generation
 * placeholder, a data URL, and anything naming nothing.
 */
function acceptableMediaSrc(src: string): boolean {
  if (mayNameAPoolAsset(src)) return !/\s/.test(src);
  return !isMediaPlaceholder(src) && concreteMediaSrc(src);
}

export interface UnresolvedMediaPlaceholder {
  elementId: string;
  type: 'image' | 'video';
  placeholder: string;
}

/**
 * Whether a document reference would still render as a skeleton.
 *
 * An allocated asset id would not: its bytes are in the pool and the renderer
 * leases them. Only a reference nothing can resolve — a generation placeholder
 * waiting on a job — is a skeleton.
 */
function unresolvedRef(ref: string): boolean {
  return isMediaPlaceholder(ref) && !mayNameAPoolAsset(ref);
}

/** Find slide media elements that would still render as skeletons. */
export function collectUnresolvedMediaPlaceholders(scene: Scene): UnresolvedMediaPlaceholder[] {
  if (scene.type !== 'slide') return [];
  const placeholders: UnresolvedMediaPlaceholder[] = [];
  for (const element of scene.content.canvas.elements) {
    const candidate = element as unknown as {
      id?: string;
      type?: string;
      src?: string;
      mediaRef?: string;
    };
    if (!candidate.id) continue;
    if (candidate.type === 'image' && candidate.src && unresolvedRef(candidate.src)) {
      placeholders.push({
        elementId: candidate.id,
        type: 'image',
        placeholder: candidate.src,
      });
    }
    if (
      candidate.type === 'video' &&
      (!candidate.src ||
        unresolvedRef(candidate.src) ||
        (candidate.mediaRef ? unresolvedRef(candidate.mediaRef) : false))
    ) {
      placeholders.push({
        elementId: candidate.id,
        type: 'video',
        placeholder:
          (candidate.src && unresolvedRef(candidate.src) ? candidate.src : undefined) ??
          (candidate.mediaRef && unresolvedRef(candidate.mediaRef)
            ? candidate.mediaRef
            : undefined) ??
          candidate.mediaRef ??
          '',
      });
    }
  }
  return placeholders;
}

function actionContext(scenes: readonly Scene[], current: Scene): SceneGenerationContext {
  const ordered = [...scenes].sort((a, b) => a.order - b.order);
  const index = ordered.findIndex((scene) => scene.id === current.id);
  const previous = index > 0 ? ordered[index - 1] : undefined;
  return {
    pageIndex: Math.max(0, index) + 1,
    totalPages: ordered.length,
    allTitles: ordered.map((scene) => scene.title),
    previousSpeeches: (previous?.actions ?? [])
      .filter((action) => action.type === 'speech')
      .map((action) => action.text)
      .filter(Boolean)
      .slice(-3),
  };
}

/** Drop action names unknown to the current DSL before they reach persistence. */
export function filterKnownActions(actions: readonly Action[]): Action[] {
  return actions.filter((action) => isActionType(action.type));
}

export function buildGenerationTools(deps: GenerationToolDeps): AgentTool<never, never>[] {
  const routed = createGenerationAiCallFactory({
    abortSignal: deps.abortSignal,
    ownerId: deps.ownerId,
  });
  const aiCallFor = (stage: Parameters<typeof routed>[0]) => deps.aiCall ?? routed(stage);
  const actionGenerator = deps.generateActions ?? generateSceneActions;

  const generateScene: AgentTool<typeof CodingSceneParams> = {
    name: 'generate_scene',
    label: 'Generate page',
    description:
      'Generate and durably persist one page from an explicit title, type, and brief. Reusing an order replaces that page. Content and look are separate inputs: brief and materialFacts say what the page teaches; for a slide, design says how it looks (style and layout) and is rejected for other page types. Interactive pages accept widgetType (simulation/diagram/code/game/visualization3d) plus a matching widgetOutline object; both are rejected for other page types. To put a source figure, table image or generated image on the page, pass it in `media`: one { src, description, width, height } per image, where src is the id returned by use_material_media or generate_image. The content model places them; a page generated without `media` has no images.',
    parameters: CodingSceneParams,
    async execute(_callId, params, signal) {
      if (!Number.isInteger(params.order) || params.order < 1) {
        return result(
          'generate_scene needs a 1-based integer page order.',
          {
            error: 'invalid-order',
          },
          true,
        );
      }
      if (
        (params.projectMode === 'coding' ||
          params.projectRevision !== undefined ||
          params.projectKey !== undefined) &&
        !validProjectTarget(params)
      ) {
        return result(
          'A coding project needs a valid stageId and page order.',
          { error: 'invalid-order' },
          true,
        );
      }
      const doc = await deps.store.loadDocument(params.stageId);
      if (!doc) return result('No course document yet. Call create_stage first.', {}, true);
      const existing = doc.scenes.find((scene) => scene.order === params.order);
      if (existing?.content?.type === 'pbl' && existing.content.projectV3) deps.onCodingProject?.();
      const title = params.title.trim();
      const brief = params.brief.trim();
      if (!title || !brief) {
        return result(
          'generate_scene needs a non-empty title and brief.',
          {
            error: 'missing-title-or-brief',
          },
          true,
        );
      }
      if (existing && !SUPPORTED_SCENE_TYPES.has(existing.type)) {
        return result(
          `Page ${params.order} has unsupported type "${existing.type}" and was left unchanged.`,
          { blocked: 'unsupported-type', sceneId: existing.id, type: existing.type },
          true,
        );
      }
      if (existing?.type === 'pbl' && params.type !== 'pbl') {
        return result(
          'The existing page is a PBL project. Delete it first or regenerate it as pbl; changing its type here would destroy the project.',
          { blocked: 'pbl-type-change', sceneId: existing.id, type: existing.type },
          true,
        );
      }
      if (params.projectMode && params.type !== 'pbl') {
        return result('projectMode requires a PBL page.', { error: 'invalid-project-mode' }, true);
      }
      const revision = params.projectRevision;
      if (params.projectKey !== undefined && revision === undefined) {
        return result(
          'Supply projectKey and projectRevision together for a verified coding project.',
          { error: 'invalid-project-revision' },
          true,
        );
      }
      if (
        revision !== undefined &&
        (params.type !== 'pbl' ||
          params.projectMode === 'practice' ||
          !Number.isSafeInteger(revision) ||
          revision < 1)
      ) {
        return result(
          'Use a verified projectRevision only with a coding project.',
          { error: 'invalid-project-revision' },
          true,
        );
      }
      const savedMode =
        existing?.content?.type === 'pbl'
          ? existing.content.projectV3
            ? 'coding'
            : 'practice'
          : undefined;
      const projectMode = revision !== undefined ? 'coding' : (params.projectMode ?? savedMode);
      if (savedMode && projectMode !== savedMode) {
        return result(
          'Keep the existing project mode or generate a separate project page.',
          { blocked: 'pbl-mode-change', sceneId: existing?.id },
          true,
        );
      }
      if (params.instruction && params.type === 'pbl') {
        return result(
          projectMode === 'coding'
            ? 'Use write_project to change a coding draft.'
            : 'generate_scene cannot apply an instruction to a PBL page because the planner would drop it. Use patch_stage for a fine edit or regenerate without instruction.',
          { blocked: 'pbl-instruction-not-supported', sceneId: existing?.id },
          true,
        );
      }
      if (
        params.type !== 'interactive' &&
        (params.widgetType !== undefined || params.widgetOutline !== undefined)
      ) {
        return result(
          'generate_scene only accepts widgetType/widgetOutline for interactive pages.',
          { error: 'widget-requires-interactive', type: params.type },
          true,
        );
      }
      if (
        params.widgetOutline !== undefined &&
        (typeof params.widgetOutline !== 'object' ||
          params.widgetOutline === null ||
          Array.isArray(params.widgetOutline))
      ) {
        return result(
          'generate_scene needs widgetOutline to be an object matching widgetType.',
          { error: 'invalid-widget-outline' },
          true,
        );
      }
      const design = params.design?.trim();
      if (params.design !== undefined && params.type !== 'slide') {
        return result(
          'generate_scene only accepts design for slide pages.',
          { error: 'design-requires-slide', type: params.type },
          true,
        );
      }
      const requestedMedia = params.media ?? [];
      if (requestedMedia.length > MAX_GENERATE_SCENE_MEDIA) {
        return result(
          `generate_scene accepts at most ${MAX_GENERATE_SCENE_MEDIA} media items.`,
          { error: 'too-many-media', maxItems: MAX_GENERATE_SCENE_MEDIA },
          true,
        );
      }
      const outline: SceneOutline = {
        id: existing?.outlineId ?? `p${params.order}`,
        order: params.order,
        title: revision !== undefined && !existing ? codingPageTitle(title) : title,
        type: params.type,
        description: brief,
        keyPoints: params.materialFacts ?? [],
        ...(design ? { design } : {}),
        ...(params.type === 'interactive' &&
        (params.widgetType !== undefined || params.widgetOutline !== undefined)
          ? {
              widgetType: params.widgetType ?? 'simulation',
              // Mirror the generator fallback so a bare widgetType still generates.
              widgetOutline: (params.widgetOutline as
                | SceneOutline['widgetOutline']
                | undefined) ?? {
                concept: title,
              },
            }
          : {}),
        ...(params.type === 'pbl'
          ? {
              pblConfig: {
                projectTopic: params.title.trim(),
                projectDescription: params.brief.trim(),
                targetSkills: params.materialFacts ?? [],
              },
            }
          : {}),
      };
      const baseline =
        params.instruction && existing?.type === 'slide'
          ? {
              elements: existing.content.canvas.elements,
              background: existing.content.canvas.background,
            }
          : undefined;
      const assignedImages: PdfImage[] = [];
      const imageMapping: ImageMapping = {};
      for (const [index, media] of (params.media ?? []).entries()) {
        const src = media.src.trim();
        const description = media.description.trim();
        if (!description) {
          return result(
            'Every media item needs a non-empty description.',
            {
              error: 'invalid-media-description',
              index,
            },
            true,
          );
        }
        if (!acceptableMediaSrc(src)) {
          return result(
            'Every media item needs a stored-asset id from generate_image, an HTTP(S) URL, or a same-origin path — not a generation placeholder or a data URL.',
            {
              error: isMediaPlaceholder(src) ? 'media-placeholder-src' : 'invalid-media-src',
              index,
            },
            true,
          );
        }
        const id = `img_${index + 1}`;
        assignedImages.push({
          id,
          src,
          description,
          pageNumber: index + 1,
          sourceDocumentName: 'page media input',
          ...(media.width ? { width: media.width } : {}),
          ...(media.height ? { height: media.height } : {}),
        });
        imageMapping[id] = src;
      }
      const agents = doc.stage.generatedAgentConfigs;
      let content: Awaited<ReturnType<typeof generateSceneContent>>;
      let contentFailure: SceneContentFailureCode | undefined;
      let scope: ReturnType<typeof projectScope> | undefined;
      let abort: AbortSignal | undefined;
      try {
        if (revision !== undefined) {
          abort =
            signal && deps.abortSignal
              ? AbortSignal.any([signal, deps.abortSignal])
              : (signal ?? deps.abortSignal);
          scope = projectScope(deps, params, existing);
          if (params.projectKey !== projectKeyFor(scope)) return projectConflict();
          const { publishProject } = await import('@/lib/server/pbl-v3/generation/operations');
          content = {
            projectV3: await publishProject(scope, revision, abort, deps.needsProjectModel?.()),
          };
        } else {
          if (projectMode === 'coding') return draftRequired(params.order);
          if (!existing && params.type === 'pbl' && !projectMode) {
            const blocked = await pendingProjectGuard(deps, params);
            if (blocked) return blocked;
          }
          content = await generateSceneContent(outline, aiCallFor(sceneContentStage(params.type)), {
            agents,
            languageDirective: doc.stage.languageDirective ?? '',
            allowProceduralSkill: true,
            ...(assignedImages.length ? { assignedImages, imageMapping } : {}),
            ...(params.instruction ? { editDirective: params.instruction } : {}),
            ...(baseline ? { baselineContent: baseline } : {}),
            onFailure: (failure) => {
              contentFailure = failure.code;
            },
          });
        }
      } catch (error) {
        if (revision !== undefined) {
          abort?.throwIfAborted();
          return projectFailure(error);
        }
        if (error instanceof PBLGenerationError) {
          return result(
            `PBL generation failed and nothing was written. ${error.message}`,
            {
              error: 'pbl-planner-failed',
              order: params.order,
              title,
              sceneId: existing?.id,
              ...(error.statusCode !== undefined ? { statusCode: error.statusCode } : {}),
              cause: error.message,
            },
            true,
          );
        }
        throw error;
      }
      if (revision !== undefined) abort?.throwIfAborted();
      else if (signal?.aborted) throw new Error('aborted');
      if (!content) {
        const error = contentFailure ?? 'scene-content-generation-failed';
        log.warn({
          error,
          stageId: params.stageId,
          order: params.order,
          title,
          type: params.type,
          ...(existing ? { sceneId: existing.id } : {}),
        });
        const text =
          error === 'prompt-unavailable'
            ? 'Page content prompt could not be prepared; nothing was written.'
            : error === 'invalid-model-output'
              ? 'The model response could not be parsed into page content; nothing was written.'
              : 'Page content generation failed; nothing was written.';
        return result(
          text,
          {
            error,
            order: params.order,
            title,
            type: params.type,
            ...(existing ? { sceneId: existing.id } : {}),
          },
          true,
        );
      }
      const actions = scope
        ? []
        : filterKnownActions(
            await actionGenerator(outline, content, aiCallFor('scene-actions'), {
              agents,
              languageDirective: doc.stage.languageDirective ?? '',
            }),
          );
      const built = buildCompleteScene(outline, content, actions, params.stageId, {
        // Study identity outlives a deleted page. Let the builder allocate a
        // fresh ID for a new coding project. Edits keep the bound scene ID.
        sceneId: existing?.id ?? (scope ? undefined : sceneIdFor(doc.scenes, params.order)),
      });
      if (!built) return result('Page assembly failed; nothing was written.', {}, true);
      const scene = built as Scene;
      const runtimeFeedback = await interactiveRuntimeFeedback(
        deps.checkInteractiveRuntime,
        scene,
        doc.stage,
        signal ?? deps.abortSignal,
      );
      if (scope && revision !== undefined) {
        try {
          await commitProjectScene(deps, scope, revision, existing, scene, abort);
        } catch (error) {
          abort?.throwIfAborted();
          return projectFailure(error);
        }
      } else {
        await runStageMutation(signal, () =>
          putSceneBringingCurrent(deps.store, params.stageId, scene),
        );
      }
      const skill = deps.getActiveSkill?.() ?? null;
      const afterWrite = await deps.store.loadDocument(params.stageId);
      const skillCheck = skillConstraintCheck(skill, afterWrite?.scenes ?? []);
      const persisted = afterWrite?.scenes.find((item) => item.id === scene.id) ?? scene;
      const mediaPlaceholders = collectUnresolvedMediaPlaceholders(persisted);
      deps.onCheckpoint({
        tool: deps.directPageAuthoring ? 'publish_project' : 'generate_scene',
        stageId: params.stageId,
        sceneId: scene.id,
        order: scene.order,
        title: scene.title,
        sceneType: scene.type,
        ...skillCheck.details,
        detail: `page ${scene.order} persisted`,
      });
      return result(
        `Page ${scene.order} "${scene.title}" persisted.${skillCheck.text}${
          mediaPlaceholders.length
            ? ` ${mediaPlaceholders.length} media placeholder(s) still render as skeletons.`
            : ''
        }${runtimeFeedback}`,
        {
          sceneId: scene.id,
          order: scene.order,
          type: scene.type,
          actionCount: actions.length,
          ...skillCheck.details,
          ...(mediaPlaceholders.length ? { mediaPlaceholders } : {}),
        },
      );
    },
  };

  const listScenes: AgentTool<typeof ListParams> = {
    name: 'list_scenes',
    label: 'List pages',
    description: 'List the pages currently persisted in a stage.',
    parameters: ListParams,
    async execute(_callId, params) {
      const doc = await deps.store.loadDocument(params.stageId);
      if (doc?.scenes.some((scene) => scene.content?.type === 'pbl' && scene.content.projectV3)) {
        deps.onCodingProject?.();
      }
      const pages = [...(doc?.scenes ?? [])]
        .sort((a, b) => a.order - b.order)
        .map(({ id, order, title, type }) => ({ id, order, title, type }));
      return result(`Persisted pages: ${pages.length}.`, { pageCount: pages.length, pages });
    },
  };

  const generateActionsTool: AgentTool<typeof ActionsParams> = {
    name: 'generate_actions',
    label: 'Generate page actions',
    description:
      'Regenerate playback actions for one persisted page, optionally backfilling narration audio.',
    parameters: ActionsParams,
    async execute(_callId, params, signal) {
      const doc = await deps.store.loadDocument(params.stageId);
      const scene = params.sceneId
        ? doc?.scenes.find((item) => item.id === params.sceneId)
        : doc?.scenes.find((item) => item.order === params.order);
      if (!doc || !scene) return result('Page not found. Call list_scenes.', {}, true);
      const outline = outlineFromScene(scene, doc.outline);
      const actions = filterKnownActions(
        await actionGenerator(
          outline,
          toGenerationContent(scene.content),
          aiCallFor('scene-actions'),
          {
            ctx: actionContext(doc.scenes, scene),
            agents: doc.stage.generatedAgentConfigs,
            languageDirective: doc.stage.languageDirective ?? '',
            userProfile: params.styleDirective,
          },
        ),
      );
      if (!actions.length)
        return result('No known actions were generated; the page was unchanged.', {}, true);
      const next = { ...scene, actions } as Scene;
      await runStageMutation(signal, () =>
        putSceneBringingCurrent(deps.store, params.stageId, next),
      );
      deps.onCheckpoint({
        tool: 'generate_actions',
        stageId: params.stageId,
        sceneId: scene.id,
        order: scene.order,
        detail: `${actions.length} actions persisted`,
      });
      let audio;
      if (params.synthesizeAudio !== false) {
        audio = await (deps.synthesizeTts ?? synthesizeSceneNarration)({
          scene: next,
          force: false,
          roster: doc.stage.generatedAgentConfigs,
          signal,
          ownerId: deps.ownerId,
        });
        if (audio.changed) {
          await runStageMutation(signal, () =>
            putSceneBringingCurrent(deps.store, params.stageId, next),
          );
          deps.onCheckpoint({
            tool: 'generate_actions',
            stageId: params.stageId,
            sceneId: scene.id,
            order: scene.order,
            detail: 'narration audio persisted',
          });
        }
      }
      const voiceNote =
        audio?.voice && audio.generated > 0 ? ` ${describeNarrationVoice(audio.voice)}` : '';
      // Without a TTS capability the speech lines stay silent. Say so, with the
      // reason generate_tts gives, instead of reporting nothing; the actions
      // themselves were persisted, so this is a note, not an error.
      const narration =
        audio?.available === true
          ? ` Narration audio: ${audio.generated} generated, ${audio.skipped} skipped, ${formatTtsFailureTally(audio.failed)}.${voiceNote}`
          : audio?.available === false && actions.some((action) => action.type === 'speech')
            ? ' Narration audio was skipped: no enabled server TTS capability is available.'
            : '';
      return result(`Persisted ${actions.length} known actions for "${scene.title}".${narration}`, {
        sceneId: scene.id,
        actions,
        ...(audio ? { audio } : {}),
      });
    },
  };

  const duplicateScene: AgentTool<typeof DuplicateParams> = {
    name: 'duplicate_scene',
    label: 'Duplicate page',
    description:
      'Copy an existing page to a new position without actions. Replaying the same tool call is idempotent.',
    parameters: DuplicateParams,
    async execute(callId, params, signal) {
      const doc = await deps.store.loadDocument(params.stageId);
      if (!doc) return result('No course document yet. Call create_stage first.', {}, true);
      const scenes = [...doc.scenes].sort((a, b) => a.order - b.order);
      const id = duplicateId(deps.sessionId, callId);
      const replay = scenes.find((scene) => scene.id === id);
      if (replay)
        return result('This page was already duplicated. Nothing changed.', {
          sceneId: id,
          order: replay.order,
          replay: true,
        });
      const template = params.templateSceneId
        ? scenes.find((scene) => scene.id === params.templateSceneId)
        : scenes.find((scene) => scene.order === params.templateOrder);
      if (!template) return result('Template page not found.', {}, true);
      const at = Math.min(params.targetOrder, scenes.length + 1);
      const shifted = shiftCourseOrders(
        scenes,
        doc.outline as AppDocumentOutline | undefined,
        at,
        1,
      );
      const now = Date.now();
      const created = {
        ...structuredClone(template),
        id,
        outlineId: id,
        stageId: params.stageId,
        order: at,
        title: params.title?.trim() || template.title,
        actions: [],
        createdAt: now,
        updatedAt: now,
      } as Scene;
      await runStageMutation(signal, () =>
        deps.store.saveDocument({
          ...doc,
          scenes: [...shifted.scenes, created].sort((a, b) => a.order - b.order),
          outline: shifted.outline,
        }),
      );
      deps.onCheckpoint({
        tool: 'duplicate_scene',
        stageId: params.stageId,
        sceneId: id,
        order: at,
        detail: `duplicated ${template.id}`,
      });
      return result(`Duplicated "${template.title}" at order ${at}.`, { sceneId: id, order: at });
    },
  };

  // In direct mode both page generators are absent. Expose just the verified
  // publication path, which cannot call the page planner or accept raw assets.
  const publishProject: AgentTool<typeof PublishProjectParams> = {
    name: 'publish_project',
    label: 'Publish coding project',
    description:
      'Place the exact project revision verified by check_project with scope all at its original page order.',
    parameters: PublishProjectParams,
    async execute(id, { stageId, order, title, brief, projectKey, projectRevision }, signal) {
      if (!projectKey || !Number.isSafeInteger(projectRevision) || projectRevision < 1)
        return projectConflict();
      return generateScene.execute(
        id,
        {
          stageId,
          order,
          title,
          brief,
          projectKey,
          projectRevision,
          type: 'pbl',
          projectMode: 'coding',
        },
        signal,
      );
    },
  };
  const tools = [
    generateScene,
    listScenes,
    generateActionsTool,
    duplicateScene,
    ...buildProjectTools(deps),
  ];
  return (deps.directPageAuthoring
    ? [...tools.filter((tool) => !PAGE_GENERATOR_TOOL_NAMES.has(tool.name)), publishProject]
    : tools) as unknown as AgentTool<never, never>[];
}

/** Keep the existing tool order, owner checks and execution wrappers for ordinary turns. */
export function ordinaryGenerationTools(tools: readonly AgentTool[]): AgentTool[] {
  return tools
    .filter((tool) => !isProjectTool(tool.name))
    .map((tool) => (tool.name === 'generate_scene' ? { ...tool, parameters: SceneParams } : tool));
}

/** The tools that call a model to write a page; absent when the agent writes pages itself. */
export const PAGE_GENERATOR_TOOL_NAMES: ReadonlySet<string> = new Set([
  'generate_scene',
  'generate_actions',
]);

export const GENERATION_TOOL_NAMES = [
  'generate_scene',
  'list_scenes',
  'generate_actions',
  'duplicate_scene',
  ...PROJECT_TOOL_NAMES,
] as const;
