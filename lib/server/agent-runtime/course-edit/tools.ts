import { nanoid } from 'nanoid';
import { Type } from 'typebox';
import type { AgentTool } from '@earendil-works/pi-agent-core';

import type { PPTElement } from '@openmaic/dsl';
import type { AppDocumentOutline } from '@/lib/document-store/persistence-types';
import type { PBLProjectV2 } from '@/lib/pbl/v2/types';
import type { Action } from '@/lib/types/action';
import type {
  InteractiveContent,
  PBLContent,
  QuizContent,
  Scene,
  SlideContent,
} from '@/lib/types/stage';
import { matchOutlineEntries } from '../course-outline-union';
import { courseToolResult, narrationFeedback, quotedPageTitle } from '../course-tool-feedback';
import { putSceneBringingCurrent } from '../document-writes';
import {
  createBlankScene,
  elementTextPreview,
  formatAddedElementNote,
  normalizeElementInput,
  type AddedSlideElementSummary,
} from './apply';
import { validateSlideCanvas } from './element-schema';
import { containsReadSceneMediaPlaceholder } from './media-byte-omission';
import type { CourseToolDeps } from '../course-tools';
import { COURSE_STAGE_ID_DESCRIPTION } from '../course-stage';
import {
  assignMissingActionIds,
  clearUnverifiedSpeechAudio,
  findDuplicateActionIds,
  isIncompleteInteractiveContent,
  validationError,
} from '../dsl-tools';
import { reconcileSettledSlideVideoPlaceholders } from '../generate-video';
import { interactiveRuntimeFeedback } from '../interactive-runtime';
import {
  describeNarrationVoice,
  formatTtsFailureTally,
  synthesizeSceneNarration,
} from '../scene-tts';
import { runStageMutation } from '../mutation-fence';

const Target = {
  stageId: Type.String({ description: COURSE_STAGE_ID_DESCRIPTION }),
  sceneId: Type.Optional(Type.String()),
  order: Type.Optional(Type.Integer({ minimum: 1 })),
};

const GenerateTtsParams = Type.Object({
  ...Target,
  force: Type.Optional(Type.Boolean()),
});

const DeckParams = Type.Object({
  stageId: Type.String({ description: COURSE_STAGE_ID_DESCRIPTION }),
  op: Type.Union([
    Type.Literal('retitle'),
    Type.Literal('insert'),
    Type.Literal('delete'),
    Type.Literal('reorder'),
  ]),
  sceneId: Type.Optional(Type.String()),
  order: Type.Optional(Type.Integer({ minimum: 1 })),
  title: Type.Optional(Type.String()),
  type: Type.Optional(
    Type.Union([
      Type.Literal('slide'),
      Type.Literal('quiz'),
      Type.Literal('interactive'),
      Type.Literal('pbl'),
    ]),
  ),
  atOrder: Type.Optional(Type.Integer({ minimum: 1 })),
  orderedIds: Type.Optional(Type.Array(Type.String())),
  // Open object/array-of-objects (not Type.Unknown / Type.Record) so the
  // model-facing JSON Schema says `type: object` without patternProperties.
  content: Type.Optional(
    Type.Object(
      {},
      {
        description:
          'For op "insert" only: optional initial scene content matching `type` (e.g. slide `{ canvas: { elements, background, theme } }` or `{ elements, background, theme }`, quiz `{ questions }`, interactive `{ html, widgetType, widgetConfig }`, or pbl `{ projectV2 }`). Validated atomically before persisting.',
      },
    ),
  ),
  actions: Type.Optional(
    Type.Array(Type.Object({}), {
      description:
        'For op "insert" only: optional initial playback actions for the inserted page. Missing action ids are assigned by the server.',
    }),
  ),
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function buildInsertedScene(
  blank: Scene,
  stageId: string,
  rawContent: unknown,
  rawActions: unknown,
):
  | { ok: true; scene: Scene; addedElements: AddedSlideElementSummary[] }
  | { ok: false; error: string } {
  const candidate = structuredClone(blank);
  const blankBaseline = structuredClone(blank);
  const addedElements: AddedSlideElementSummary[] = [];

  if (rawContent !== undefined) {
    if (!isRecord(rawContent)) {
      return { ok: false, error: 'edit_deck insert content must be an object.' };
    }
    if (containsReadSceneMediaPlaceholder(rawContent)) {
      return {
        ok: false,
        error:
          'edit_deck insert rejected: content contains a read-time media placeholder; write a real media src/URL instead.',
      };
    }

    if (candidate.type === 'slide') {
      let rawCanvas: Record<string, unknown>;
      if ('canvas' in rawContent) {
        if (rawContent.type !== undefined && rawContent.type !== 'slide') {
          return {
            ok: false,
            error: `edit_deck insert rejected: content type ${JSON.stringify(rawContent.type)} does not match scene type "slide"`,
          };
        }
        const unknown = Object.keys(rawContent).filter((key) => key !== 'type' && key !== 'canvas');
        if (unknown.length > 0) {
          return {
            ok: false,
            error: `edit_deck insert rejected: /content: unknown field(s) ${unknown.join(', ')}`,
          };
        }
        if (!isRecord(rawContent.canvas)) {
          return {
            ok: false,
            error:
              'edit_deck insert rejected: /content/canvas: slide content requires an object canvas',
          };
        }
        rawCanvas = rawContent.canvas;
      } else if (rawContent.type !== undefined) {
        if (
          rawContent.type === 'quiz' ||
          rawContent.type === 'interactive' ||
          rawContent.type === 'pbl'
        ) {
          return {
            ok: false,
            error: `edit_deck insert rejected: content type ${JSON.stringify(rawContent.type)} does not match scene type "slide"`,
          };
        }
        if (rawContent.type === 'slide') {
          const { type: _sceneType, ...rest } = rawContent;
          rawCanvas = rest;
        } else {
          rawCanvas = rawContent;
        }
      } else {
        rawCanvas = rawContent;
      }

      const baseCanvas = (candidate.content as SlideContent).canvas;
      if (
        rawCanvas.id !== undefined &&
        (typeof rawCanvas.id !== 'string' || !rawCanvas.id.trim())
      ) {
        return {
          ok: false,
          error: 'edit_deck insert rejected: canvas/id: expected non-empty string',
        };
      }
      const canvasId = typeof rawCanvas.id === 'string' ? rawCanvas.id : baseCanvas.id;

      if (rawCanvas.elements !== undefined && !Array.isArray(rawCanvas.elements)) {
        return {
          ok: false,
          error: 'edit_deck insert rejected: canvas/elements: expected array',
        };
      }
      const rawElements = Array.isArray(rawCanvas.elements) ? rawCanvas.elements : [];
      const seenIds = new Set<string>();
      for (let index = 0; index < rawElements.length; index += 1) {
        const item = rawElements[index];
        if (!isRecord(item)) {
          return {
            ok: false,
            error: `edit_deck insert rejected: canvas/elements/${index}: expected an element object`,
          };
        }
        if ('id' in item && item.id !== undefined) {
          if (typeof item.id !== 'string' || !item.id.trim()) {
            return {
              ok: false,
              error: `edit_deck insert rejected: canvas/elements/${index}/id: element id must be a non-empty string when provided`,
            };
          }
          if (seenIds.has(item.id)) {
            return {
              ok: false,
              error: `edit_deck insert rejected: duplicate element ids: ${JSON.stringify(item.id)}`,
            };
          }
          seenIds.add(item.id);
        }
      }

      const normalizedElements: PPTElement[] = [];
      for (let index = 0; index < rawElements.length; index += 1) {
        const rawEl = rawElements[index] as Record<string, unknown>;
        const { id: rawId, ...withoutId } = rawEl;
        const normalized = normalizeElementInput(withoutId);
        let id: string;
        if (typeof rawId === 'string') {
          id = rawId;
        } else {
          id = `el-${nanoid(8)}`;
          while (seenIds.has(id)) id = `el-${nanoid(8)}`;
          seenIds.add(id);
        }
        const element = { ...structuredClone(normalized), id } as unknown as PPTElement;
        normalizedElements.push(element);
        const preview = elementTextPreview(element);
        addedElements.push({
          id,
          type: String(element.type),
          index,
          ...(preview ? { preview } : {}),
        });
      }

      const theme =
        rawCanvas.theme === undefined
          ? baseCanvas.theme
          : isRecord(rawCanvas.theme)
            ? { ...baseCanvas.theme, ...structuredClone(rawCanvas.theme) }
            : rawCanvas.theme;

      const candidateCanvas = {
        ...structuredClone(rawCanvas),
        id: canvasId,
        viewportSize: rawCanvas.viewportSize ?? baseCanvas.viewportSize,
        viewportRatio: rawCanvas.viewportRatio ?? baseCanvas.viewportRatio,
        theme,
        elements: normalizedElements,
      };
      const canvasIssues = validateSlideCanvas(candidateCanvas);
      if (canvasIssues.length > 0) {
        return {
          ok: false,
          error: `edit_deck insert rejected: ${canvasIssues.join('; ')}`,
        };
      }
      const reconciledCanvas = reconcileSettledSlideVideoPlaceholders(
        stageId,
        candidateCanvas as SlideContent['canvas'],
      );
      candidate.content = { type: 'slide', canvas: reconciledCanvas };
    } else {
      if (rawContent.type !== undefined && rawContent.type !== candidate.type) {
        return {
          ok: false,
          error: `edit_deck insert rejected: content type ${JSON.stringify(rawContent.type)} does not match scene type ${JSON.stringify(candidate.type)}`,
        };
      }
      if (candidate.type === 'quiz') {
        candidate.content = {
          ...candidate.content,
          ...structuredClone(rawContent),
          type: 'quiz',
        } as QuizContent;
      } else if (candidate.type === 'interactive') {
        candidate.content = {
          ...structuredClone(rawContent),
          type: 'interactive',
        } as unknown as InteractiveContent;
      } else {
        if (
          rawContent.projectV2 === undefined &&
          rawContent.projectConfig === undefined &&
          rawContent.projectV3 === undefined
        ) {
          return {
            ok: false,
            error:
              'edit_deck insert rejected: /content: pbl content requires projectV2 or projectConfig',
          };
        }
        const nextPbl = { ...structuredClone(rawContent), type: 'pbl' } as Record<string, unknown>;
        if (
          isRecord(nextPbl.projectV2) &&
          Array.isArray(nextPbl.projectV2.roles) &&
          Array.isArray(nextPbl.projectV2.milestones)
        ) {
          const stubProject = (blank.content as { projectV2: PBLProjectV2 }).projectV2;
          const rawProject = nextPbl.projectV2;
          const rawRoles = rawProject.roles as unknown[];
          const defaultThreads = rawRoles
            .filter(isRecord)
            .filter((role) => typeof role.id === 'string' && role.id.length > 0)
            .map((role) => ({ agentId: role.id as string, messages: [] }));
          nextPbl.projectV2 = {
            uiPhase: stubProject.uiPhase,
            title: candidate.title,
            description: stubProject.description,
            proficiency: stubProject.proficiency,
            language: stubProject.language,
            tags: stubProject.tags,
            status: stubProject.status,
            submissions: [],
            evaluations: [],
            threads: defaultThreads,
            engagementEvents: [],
            createdAt: stubProject.createdAt,
            updatedAt: stubProject.updatedAt,
            ...rawProject,
          };
        }
        candidate.content = nextPbl as unknown as PBLContent;
      }
    }
  }

  if (rawActions !== undefined) {
    if (!Array.isArray(rawActions)) {
      return { ok: false, error: 'edit_deck insert actions must be an array.' };
    }
    if (containsReadSceneMediaPlaceholder(rawActions)) {
      return {
        ok: false,
        error:
          'edit_deck insert rejected: actions contain a read-time media placeholder; write a real media src/URL instead.',
      };
    }
    candidate.actions = structuredClone(rawActions) as Action[];
    clearUnverifiedSpeechAudio(blankBaseline, candidate);
    assignMissingActionIds(candidate);
    const duplicateIds = findDuplicateActionIds(candidate);
    if (duplicateIds.length > 0) {
      return {
        ok: false,
        error: `edit_deck insert rejected: duplicate action ids ${duplicateIds.map((id) => JSON.stringify(id)).join(', ')}; every action needs a unique id (omit id on a new action and the server assigns one)`,
      };
    }
  }

  if (containsReadSceneMediaPlaceholder(JSON.stringify(candidate))) {
    return {
      ok: false,
      error:
        'edit_deck insert rejected: the resulting scene contains a read-only media placeholder; write a real media src/URL instead.',
    };
  }
  const issue = validationError(candidate);
  if (issue) {
    return {
      ok: false,
      error: `edit_deck insert rejected: resulting scene fails structure validation (${issue})`,
    };
  }
  if (
    rawContent !== undefined &&
    candidate.type === 'interactive' &&
    isIncompleteInteractiveContent(candidate.content)
  ) {
    return {
      ok: false,
      error:
        'edit_deck insert rejected: interactive content must provide complete HTML or a URL, not an empty value, placeholder, or DOCTYPE alone.',
    };
  }

  return { ok: true, scene: candidate, addedElements };
}

function result(text: string, details: Record<string, unknown>, isError = false) {
  return { content: [{ type: 'text' as const, text }], details, ...(isError ? { isError } : {}) };
}

// A stale id must never fall back to another page at the requested position.
export function resolveScene(
  scenes: readonly Scene[],
  target: { sceneId?: string; order?: number },
) {
  if (target.sceneId) {
    const scene = scenes.find((item) => item.id === target.sceneId);
    return target.order === undefined || scene?.order === target.order ? scene : undefined;
  }
  if (target.order === undefined) return undefined;
  const matches = scenes.filter((item) => item.order === target.order);
  return matches.length === 1 ? matches[0] : undefined;
}

export function shiftCourseOrders(
  scenes: readonly Scene[],
  outline: AppDocumentOutline | undefined,
  at: number,
  delta: number,
) {
  const shiftedScenes = scenes.map((scene) =>
    scene.order >= at ? { ...scene, order: scene.order + delta } : scene,
  );
  if (!outline?.outlines?.length) return { scenes: shiftedScenes, outline };
  return {
    scenes: shiftedScenes,
    outline: {
      ...outline,
      outlines: outline.outlines
        .map((entry) => (entry.order >= at ? { ...entry, order: entry.order + delta } : entry))
        .sort((a, b) => a.order - b.order),
    },
  };
}

export function renumberCourseOrders(
  scenes: readonly Scene[],
  outline: AppDocumentOutline | undefined,
) {
  const numbered = scenes.map((scene, index) => ({ ...scene, order: index + 1 }));
  if (!outline?.outlines?.length) return { scenes: numbered, outline };
  const matches = matchOutlineEntries(
    [...scenes].sort((a, b) => a.order - b.order),
    outline.outlines,
  );
  const outlines = outline.outlines.flatMap((entry, index) => {
    const scene = numbered.find((candidate) => matches.get(candidate.id) === index);
    return scene ? [{ ...entry, order: scene.order }] : [];
  });
  outlines.sort((a, b) => a.order - b.order);
  return { scenes: numbered, outline: { ...outline, outlines } };
}

export function generateTtsPromptBlock(): string {
  return 'Use generate_tts after narration edits.';
}

export function buildCourseAudioAndDeckTools(deps: CourseToolDeps): AgentTool<never, never>[] {
  const generateTts: AgentTool<typeof GenerateTtsParams> & {
    capability: 'tts';
    promptBlock: string;
  } = {
    name: 'generate_tts',
    label: 'Generate narration audio',
    description:
      'Synthesize narration for one persisted page. By default only speech actions without audio are filled; force regenerates all speech audio.',
    parameters: GenerateTtsParams,
    capability: 'tts',
    promptBlock: generateTtsPromptBlock(),
    async execute(_callId, params, signal) {
      const doc = await deps.store.loadDocument(params.stageId);
      const scene = resolveScene(doc?.scenes ?? [], params);
      if (!doc || !scene) {
        return courseToolResult(
          { success: false, operation: 'generate_tts', code: 'page-not-found' },
          { error: 'page-not-found' },
        );
      }
      const summary = await (deps.synthesizeTts ?? synthesizeSceneNarration)({
        scene,
        force: params.force ?? false,
        roster: doc.stage.generatedAgentConfigs,
        signal,
        ownerId: deps.ownerId,
      });
      const audio = narrationFeedback(scene, summary);
      if (!summary.available) {
        return courseToolResult(
          { success: false, operation: 'generate_tts', code: 'unavailable', scene, audio },
          { sceneId: scene.id },
          'No enabled server TTS capability is available. The page was unchanged.',
        );
      }
      if (summary.changed) {
        await runStageMutation(signal, () =>
          putSceneBringingCurrent(deps.store, params.stageId, scene),
        );
        deps.onCheckpoint({
          tool: 'generate_tts',
          stageId: params.stageId,
          sceneId: scene.id,
          order: scene.order,
          title: scene.title,
          sceneType: scene.type,
          detail: `narration audio persisted for ${scene.id}`,
        });
      }
      // Name the voice the new lines used, and that kept lines keep their old
      // audio: a count alone cannot show whether a roster voice change landed.
      const notes = [
        summary.voice && summary.generated > 0 ? describeNarrationVoice(summary.voice) : '',
        summary.skipped > 0 && !params.force
          ? `${summary.skipped} line(s) kept their existing audio and voice; pass force to re-synthesize them.`
          : '',
      ].filter(Boolean);
      return courseToolResult(
        audio.status === 'failed'
          ? { success: false, operation: 'generate_tts', code: 'narration-failed', scene, audio }
          : { success: true, operation: 'generate_tts', scene, audio },
        { sceneId: scene.id, ...summary },
        [
          `Narration audio: ${summary.generated} generated, ${summary.skipped} skipped, ${formatTtsFailureTally(summary.failed)}.`,
          ...notes,
        ].join(' '),
      );
    },
  };

  const editDeck: AgentTool<typeof DeckParams> = {
    name: 'edit_deck',
    label: 'Edit course pages',
    description:
      'Retitle, insert, delete, or reorder pages without regenerating their content. op "insert" optionally accepts initial `content` and `actions` so a new page can be populated atomically in one turn.',
    parameters: DeckParams,
    async execute(_callId, params, signal) {
      const doc = await deps.store.loadDocument(params.stageId);
      if (!doc) return result('No course document yet. Call create_stage first.', {}, true);
      if (
        params.op !== 'insert' &&
        (params.content !== undefined || params.actions !== undefined)
      ) {
        // Ignore a provider's empty insert defaults only for unambiguous operations.
        const emptyDefaults =
          isRecord(params.content) &&
          Object.keys(params.content).length === 0 &&
          Array.isArray(params.actions) &&
          params.actions.length === 0;
        const explicitTarget =
          (params.op === 'delete' &&
            params.sceneId &&
            params.order != null &&
            resolveScene(doc.scenes, params)?.order === params.order) ||
          params.op === 'reorder';
        if (!emptyDefaults || !explicitTarget) {
          return result(
            `edit_deck only accepts content and actions when op is "insert" (got "${params.op}").`,
            { error: 'content-requires-insert', op: params.op },
            true,
          );
        }
      }
      const scenes = [...doc.scenes].sort((a, b) => a.order - b.order);
      const outline = doc.outline as AppDocumentOutline | undefined;
      if (params.op === 'retitle') {
        const scene = resolveScene(scenes, params);
        if (!scene)
          return courseToolResult(
            { success: false, operation: 'edit_deck', code: 'page-not-found' },
            { error: 'page-not-found' },
          );
        if (!params.title?.trim()) return result('retitle needs a page and title.', {}, true);
        const next = { ...scene, title: params.title.trim() } as Scene;
        const nextOutline = outline?.outlines?.map((entry) =>
          entry.id === scene.outlineId || entry.order === scene.order
            ? { ...entry, title: next.title }
            : entry,
        );
        await runStageMutation(signal, () =>
          deps.store.saveDocument({
            ...doc,
            scenes: scenes.map((item) => (item.id === scene.id ? next : item)),
            outline: nextOutline ? { ...outline, outlines: nextOutline } : doc.outline,
          }),
        );
        deps.onCheckpoint({
          tool: 'edit_deck',
          stageId: params.stageId,
          sceneId: scene.id,
          detail: `retitled ${scene.id}`,
        });
        return courseToolResult(
          { success: true, operation: 'edit_deck', op: 'retitle', scene: next },
          { sceneId: scene.id },
        );
      }
      if (params.op === 'insert') {
        const at = Math.min(params.atOrder ?? scenes.length + 1, scenes.length + 1);
        const shifted = shiftCourseOrders(scenes, outline, at, 1);
        const blank = createBlankScene({
          id: `scene-${nanoid(12)}`,
          stageId: params.stageId,
          order: at,
          title: params.title?.trim() || `Page ${at}`,
          type: params.type ?? 'slide',
        });
        let created = blank;
        let addedElements: AddedSlideElementSummary[] = [];
        let runtimeFeedback = '';
        if (params.content !== undefined || params.actions !== undefined) {
          const built = buildInsertedScene(blank, params.stageId, params.content, params.actions);
          if (!built.ok) {
            const hint =
              blank.type === 'interactive' &&
              isRecord(params.content) &&
              !Object.keys(params.content).length
                ? ' Supply content.html or content.url. To generate interactive content from a brief, use generate_scene at an unused order and omit design.'
                : '';
            return result(built.error + hint, { error: 'invalid-insert-payload' }, true);
          }
          created = built.scene;
          addedElements = built.addedElements;
          const shouldCheckRuntime =
            deps.checkInteractiveRuntime &&
            created.type === 'interactive' &&
            ((params.content !== undefined && Boolean(created.content.html?.trim())) ||
              (created.actions?.length ?? 0) > 0);
          if (shouldCheckRuntime) {
            runtimeFeedback = await interactiveRuntimeFeedback(
              deps.checkInteractiveRuntime,
              created,
              doc.stage,
              signal ?? deps.abortSignal,
            );
          }
        }
        await runStageMutation(signal, () =>
          deps.store.saveDocument({
            ...doc,
            scenes: [...shifted.scenes, created].sort((a, b) => a.order - b.order),
            outline: shifted.outline,
          }),
        );
        deps.onCheckpoint({
          tool: 'edit_deck',
          stageId: params.stageId,
          sceneId: created.id,
          order: at,
          detail: `inserted ${created.id}`,
        });
        const elementNotes = addedElements.map(formatAddedElementNote);
        return courseToolResult(
          { success: true, operation: 'edit_deck', op: 'insert', scene: created },
          {
            sceneId: created.id,
            order: at,
            ...(addedElements.length ? { elements: addedElements } : {}),
          },
          `Inserted page ${quotedPageTitle(created)} at order ${at}.${elementNotes.length ? `\nNotes: ${elementNotes.join('; ')}` : ''}${runtimeFeedback}`,
        );
      }
      if (params.op === 'delete') {
        const scene = resolveScene(scenes, params);
        if (!scene)
          return courseToolResult(
            { success: false, operation: 'edit_deck', code: 'page-not-found' },
            { error: 'page-not-found' },
          );
        const next = renumberCourseOrders(
          scenes.filter((item) => item.id !== scene.id),
          outline,
        );
        await runStageMutation(signal, () =>
          deps.store.saveDocument({ ...doc, scenes: next.scenes, outline: next.outline }),
        );
        deps.onCheckpoint({
          tool: 'edit_deck',
          stageId: params.stageId,
          detail: `deleted ${scene.id}`,
        });
        return courseToolResult(
          {
            success: true,
            operation: 'edit_deck',
            op: 'delete',
            deletedId: scene.id,
            pageCount: next.scenes.length,
          },
          { pageCount: next.scenes.length },
        );
      }
      const byId = new Map(scenes.map((scene) => [scene.id, scene]));
      const ordered: Scene[] = [];
      for (const id of params.orderedIds ?? []) {
        const scene = byId.get(id);
        if (!scene) break;
        byId.delete(id);
        ordered.push(scene);
      }
      // Partial lists are valid, but every requested id must resolve exactly once.
      if (!ordered.length || ordered.length !== params.orderedIds?.length) {
        return courseToolResult(
          { success: false, operation: 'edit_deck', code: 'invalid-order-list' },
          { error: 'invalid-order-list' },
        );
      }
      ordered.push(...scenes.filter((scene) => byId.has(scene.id)));
      const next = renumberCourseOrders(ordered, outline);
      await runStageMutation(signal, () =>
        deps.store.saveDocument({ ...doc, scenes: next.scenes, outline: next.outline }),
      );
      deps.onCheckpoint({ tool: 'edit_deck', stageId: params.stageId, detail: 'reordered pages' });
      return courseToolResult(
        { success: true, operation: 'edit_deck', op: 'reorder', pages: next.scenes },
        {
          pages: next.scenes.map(({ id, order, title }) => ({ id, order, title })),
        },
      );
    },
  };

  return [generateTts, editDeck] as unknown as AgentTool<never, never>[];
}

export const COURSE_AUDIO_DECK_TOOL_NAMES = ['generate_tts', 'edit_deck'] as const;
