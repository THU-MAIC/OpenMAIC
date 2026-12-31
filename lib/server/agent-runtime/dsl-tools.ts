import { isDeepStrictEqual } from 'node:util';
import { nanoid } from 'nanoid';
import { Type, type Static } from 'typebox';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import type { Action } from '@/lib/types/action';
import type { Scene, SlideContent } from '@/lib/types/stage';
import { validateAppScene } from '@/lib/document-store/validators';
import { collectServerCourseIssues } from './course-issues';
import type { CourseDocument, CourseToolDeps } from './course-tools';
import { changeScene, sameContent } from './document-writes';
import { runStageMutation } from './mutation-fence';
import {
  applyJsonPointerEdit,
  applySlideEdit,
  applyStrReplace,
  anchorNotFoundHint,
  closestExcerpt,
  collectStringFields,
  describeStringFieldsNear,
  finalizeSlideContent,
  formatAddedElementNote,
  inventoryScene,
  textSlide,
  type SlideEditOp,
} from './course-edit/apply';
import {
  containsReadSceneMediaPlaceholder,
  omitReadSceneMediaBytes,
} from './course-edit/media-byte-omission';
import { COURSE_STAGE_ID_DESCRIPTION, courseUrl } from './course-stage';
import { validateSlideCanvas } from './course-edit/element-schema';
import { reconcileSettledSlideVideoPlaceholders, reconcileWrittenVideos } from './generate-video';
import {
  findInteractiveScriptSyntaxFailure,
  installInteractivePublisher,
} from '@openmaic/generation';
import { interactiveRuntimeFeedback } from './interactive-runtime';
import { sceneMediaPlaceholders } from '@/lib/media/generated-media-references';

function invalidateStaleOverflow(
  previousCanvas: SlideContent['canvas'],
  reconciledCanvas: SlideContent['canvas'],
) {
  // Only the host may discard stale results, after checking the entire
  // model batch. Keep the original immutable even for shared elements.

  const layout = ({
    left: _left,
    top: _top,
    defaultColor: _color,
    fill: _fill,
    ...rest
  }: Record<string, unknown>) => rest;
  const originals = new Map(previousCanvas.elements.map((el) => [el.id, el]));
  return reconciledCanvas.elements.map((el) => {
    if (!('textOverflow' in el) || !el.textOverflow) return el;
    const original = originals.get(el.id);
    if (
      original &&
      isDeepStrictEqual(previousCanvas.theme, reconciledCanvas.theme) &&
      previousCanvas.viewportSize === reconciledCanvas.viewportSize &&
      previousCanvas.viewportRatio === reconciledCanvas.viewportRatio &&
      isDeepStrictEqual(layout({ ...original }), layout({ ...el }))
    )
      return el;
    const copy = { ...el };
    delete copy.textOverflow;
    return copy;
  });
}

const READ_PAGE_CHARS = 12_000;
const SEARCH_CONTEXT_CHARS = 200;
const MAX_SEARCH_SNIPPET_CHARS = SEARCH_CONTEXT_CHARS * 2;
const MAX_SEARCH_HITS_PER_SCENE = 10;
const MAX_SEARCH_HITS_TOTAL = 30;
const MAX_SEARCH_CHARS_PER_EXEC = 1_000_000;
const SEARCH_TIME_BUDGET_MS = 100;
const LEGAL_PATHS =
  'Legal paths: "" (whole stage), /outline, /scenes/<1-based order|scene_id>, /scenes/<...>/actions.';

export const READ_COURSE_SCHEMA = Type.Object({
  stageId: Type.String({ description: COURSE_STAGE_ID_DESCRIPTION }),
  path: Type.Optional(
    Type.String({
      description:
        'Stage path: "", /outline, /scenes/<1-based order|scene id>, or /scenes/<...>/actions.',
    }),
  ),
  detail: Type.Optional(
    Type.Union([Type.Literal('tree'), Type.Literal('source'), Type.Literal('text')], {
      description:
        "'tree' (default) is a compact structure inventory; 'source' is exact JSON; 'text' is a visible-text projection.",
    }),
  ),
  offset: Type.Optional(
    Type.Integer({ minimum: 0, description: 'Character offset for source/text pagination.' }),
  ),
});

const PATCH_OP_NAMES = ['set', 'remove', 'add_element', 'delete_element', 'str_replace'] as const;
type PatchOpName = (typeof PATCH_OP_NAMES)[number];

const PATCH_OP_SCHEMA = Type.Object({
  op: Type.Optional(
    Type.Union(
      [
        Type.Literal('set'),
        Type.Literal('remove'),
        Type.Literal('add_element'),
        Type.Literal('delete_element'),
        Type.Literal('str_replace'),
      ],
      { description: 'Operation; inferred from the other fields when omitted and unambiguous.' },
    ),
  ),
  path: Type.Optional(
    Type.String({
      description:
        'For set/remove/str_replace: JSON Pointer rooted at the exact scene source returned by read_stage. str_replace may omit it to search every string field of the scene for oldText.',
    }),
  ),
  value: Type.Optional(Type.Unknown({ description: 'For set only: exact JSON value to store.' })),
  oldText: Type.Optional(
    Type.String({
      minLength: 1,
      description:
        'For str_replace: exact text in the decoded string field, not its JSON-escaped representation. Preserve actual newlines versus literal backslash+n and keep HTML tags exactly as stored.',
    }),
  ),
  newText: Type.Optional(
    Type.String({
      description: 'For str_replace: replacement text (empty string deletes the anchor).',
    }),
  ),
  replaceAll: Type.Optional(
    Type.Boolean({
      description:
        'For str_replace: replace every occurrence (default false, which requires exactly one).',
    }),
  ),
  element: Type.Optional(
    Type.Unknown({ description: 'For add_element: complete id-less slide element JSON.' }),
  ),
  elementId: Type.Optional(
    Type.String({ description: 'For delete_element: persisted element id.' }),
  ),
  afterId: Type.Optional(Type.String()),
  index: Type.Optional(Type.Integer({ minimum: 0 })),
});

export const PATCH_COURSE_SCHEMA = Type.Object({
  stageId: Type.String({ description: COURSE_STAGE_ID_DESCRIPTION }),
  target: Type.String({
    minLength: 1,
    description:
      'Scene target /scenes/<1-based order|scene id>. Stage/deck writes remain on edit_deck.',
  }),
  intent: Type.String({
    minLength: 1,
    description: 'One-sentence human summary of the intended change, shown in the UI.',
  }),
  ops: Type.Array(PATCH_OP_SCHEMA, {
    minItems: 1,
    description: 'Atomic operations: every op succeeds or the scene is not persisted.',
  }),
});

export const GREP_COURSE_SCHEMA = Type.Object({
  query: Type.String({
    minLength: 1,
    maxLength: 200,
    description: 'Case-insensitive NFKC-normalized literal text. Not a regular expression.',
  }),
  stageId: Type.String({ description: COURSE_STAGE_ID_DESCRIPTION }),
  scope: Type.Optional(
    Type.Union([Type.Literal('text'), Type.Literal('source')], {
      description:
        "'text' (default) searches visible text; 'source' searches serialized scene JSON.",
    }),
  ),
  cursor: Type.Optional(
    Type.String({ description: 'Opaque continuation cursor returned by a truncated search.' }),
  ),
});

type ReadParams = Static<typeof READ_COURSE_SCHEMA>;
type PatchParams = Static<typeof PATCH_COURSE_SCHEMA>;
type GrepParams = Static<typeof GREP_COURSE_SCHEMA>;

export const LIST_COURSE_ISSUES_TOOL_NAME = 'list_course_issues';
const MAX_LISTED_ISSUES = 50;

export const LIST_COURSE_ISSUES_SCHEMA = Type.Object({
  stageId: Type.String({ description: COURSE_STAGE_ID_DESCRIPTION }),
  sceneId: Type.Optional(
    Type.String({
      description: 'List one page only: its scene id, as read_stage or list_scenes report it.',
    }),
  ),
});

type ListIssuesParams = Static<typeof LIST_COURSE_ISSUES_SCHEMA>;

function toolResult(text: string, details: Record<string, unknown>, isError = false) {
  return {
    content: [{ type: 'text' as const, text }],
    details,
    ...(isError ? { isError: true } : {}),
  };
}

async function loadCourse(
  deps: CourseToolDeps,
  stageId: string,
): Promise<{ stageId: string; doc: CourseDocument } | { error: string }> {
  try {
    const doc = await deps.store.loadDocument(stageId);
    if (!doc)
      return { error: `Stage ${JSON.stringify(stageId)} was not found or is not accessible.` };
    return { stageId, doc };
  } catch (error) {
    return {
      error: `Stage is not accessible: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

type ResolvedPath =
  | { kind: 'course'; path: '' }
  | { kind: 'outline'; path: '/outline' }
  | { kind: 'scene'; path: string; scene: Scene }
  | { kind: 'actions'; path: string; scene: Scene };

function decodePathToken(token: string): string | null {
  if (/~(?:[^01]|$)/.test(token)) return null;
  return token.replace(/~1/g, '/').replace(/~0/g, '~');
}

export function resolveCoursePath(
  doc: Pick<CourseDocument, 'scenes'>,
  rawPath?: string,
): ResolvedPath | string | { error: 'scene-not-found'; message: string } {
  const path = rawPath ?? '';
  if (path === '') return { kind: 'course', path: '' };
  if (path === '/outline') return { kind: 'outline', path };
  const match = /^\/scenes\/([^/]+)(\/actions)?$/.exec(path);
  if (!match) return `Invalid stage path ${JSON.stringify(path)}. ${LEGAL_PATHS}`;
  const token = decodePathToken(match[1]!);
  if (!token) return `Invalid JSON Pointer escape in ${JSON.stringify(path)}. ${LEGAL_PATHS}`;
  let scene: Scene | undefined;
  if (/^[1-9]\d*$/.test(token)) {
    scene = doc.scenes.find((item) => item.order === Number(token));
  } else {
    // Accept any existing scene id directly — a scene added in the editor
    // can carry a plain nanoid that does not start with scene_/scene-.
    // The existing promise in LEGAL_PATHS and skill docs already says
    // "/scenes/<scene_id>" works; this makes the resolver match it.
    scene = doc.scenes.find((item) => item.id === token);
  }
  if (!scene)
    return {
      error: 'scene-not-found',
      message: `Scene ${JSON.stringify(token)} was not found. ${LEGAL_PATHS}`,
    };
  return match[2] ? { kind: 'actions', path, scene } : { kind: 'scene', path, scene };
}

function actionTypeCounts(actions: readonly Action[]) {
  const counts: Record<string, number> = {};
  for (const action of actions) counts[action.type] = (counts[action.type] ?? 0) + 1;
  return counts;
}

function sceneTree(scene: Scene) {
  const inventory = inventoryScene(scene) as Record<string, unknown>;
  const summary: Record<string, unknown> = {
    id: scene.id,
    order: scene.order,
    type: scene.type,
    title: scene.title,
  };
  if (scene.content.type === 'slide') {
    const counts: Record<string, number> = {};
    for (const element of scene.content.canvas.elements) {
      counts[element.type] = (counts[element.type] ?? 0) + 1;
    }
    summary.elements = { total: scene.content.canvas.elements.length, types: counts };
  } else if (scene.content.type === 'quiz') {
    summary.questions = scene.content.questions.length;
  } else if (scene.content.type === 'interactive') {
    summary.widgetType = scene.content.widgetConfig?.type ?? scene.content.widgetType ?? null;
    summary.htmlChars = typeof scene.content.html === 'string' ? scene.content.html.length : 0;
  } else if (scene.content.type === 'pbl') {
    const project = scene.content.projectV2;
    summary.project = scene.content.projectV3
      ? { mode: 'coding', authoringGuide: 'stage-dsl/references/coding-project.md' }
      : project
        ? {
            roles: project.roles.length,
            milestones: project.milestones.length,
            microtasks: project.milestones.reduce((sum, item) => sum + item.microtasks.length, 0),
          }
        : null;
  } else {
    Object.assign(summary, inventory);
  }
  const actions = (scene.actions ?? []) as Action[];
  summary.actions = { total: actions.length, types: actionTypeCounts(actions) };
  return summary;
}

function treeAt(doc: CourseDocument, resolved: ResolvedPath): unknown {
  if (resolved.kind === 'course') {
    return {
      stage: {
        id: doc.stage.id,
        name: doc.stage.name,
        url: courseUrl(doc.stage.id),
        description: doc.stage.description,
      },
      outline: doc.outline
        ? {
            present: true,
            entries: Array.isArray((doc.outline as { outlines?: unknown[] }).outlines)
              ? ((doc.outline as { outlines: unknown[] }).outlines.length ?? 0)
              : undefined,
          }
        : { present: false },
      scenes: [...doc.scenes].sort((a, b) => a.order - b.order).map(sceneTree),
    };
  }
  if (resolved.kind === 'outline') {
    const outline = doc.outline as { outlines?: Array<Record<string, unknown>> } | undefined;
    return {
      entries: (outline?.outlines ?? []).map((item) => ({
        id: item.id,
        order: item.order,
        type: item.type,
        title: item.title,
      })),
    };
  }
  if (resolved.kind === 'actions') {
    const actions = (resolved.scene.actions ?? []) as Action[];
    return { sceneId: resolved.scene.id, total: actions.length, types: actionTypeCounts(actions) };
  }
  return sceneTree(resolved.scene);
}

function sourceAt(doc: CourseDocument, resolved: ResolvedPath): unknown {
  if (resolved.kind === 'course') return doc;
  if (resolved.kind === 'outline') return doc.outline ?? null;
  if (resolved.kind === 'actions') return resolved.scene.actions ?? [];
  return resolved.scene;
}

function stripHtml(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Visible string fields of an action, by their real field name. */
function visibleActionFields(action: Action): string[] {
  const common = ['title', 'description'];
  switch (action.type) {
    case 'speech':
      return [...common, 'text'];
    case 'discussion':
      return [...common, 'topic', 'prompt'];
    case 'wb_draw_text':
      return [...common, 'content'];
    case 'wb_draw_code':
      return [...common, 'code', 'fileName'];
    case 'widget_highlight':
    case 'widget_annotation':
    case 'widget_reveal':
      return [...common, 'target', 'content'];
    case 'widget_setState':
      return [...common, 'content'];
    default:
      return common;
  }
}

/** Scene-rooted pointers (/actions/<i>/<field>) for every visible action string. */
function actionTextEntries(actions: readonly Action[]): Array<{ path: string; text: string }> {
  return actions.flatMap((action, index) =>
    visibleActionFields(action).flatMap((field) => {
      const value = (action as unknown as Record<string, unknown>)[field];
      return typeof value === 'string' && value.trim()
        ? [{ path: `/actions/${index}/${field}`, text: value }]
        : [];
    }),
  );
}

function textScene(scene: Scene) {
  const entries: Array<{ path: string; text: string; html?: true }> = [];
  const add = (path: string, value: unknown, html = false) => {
    if (typeof value === 'string' && value.trim()) {
      entries.push({ path, text: value, ...(html ? { html: true as const } : {}) });
    }
  };
  add('/title', scene.title);
  if (scene.content.type === 'slide') {
    for (const entry of textSlide(scene.content as SlideContent).elements) {
      add(`/content${entry.path}`, entry.text, entry.html === true);
    }
  } else if (scene.content.type === 'quiz') {
    scene.content.questions.forEach((question, questionIndex) => {
      const base = `/content/questions/${questionIndex}`;
      add(`${base}/question`, question.question);
      question.options?.forEach((option, optionIndex) =>
        add(`${base}/options/${optionIndex}/label`, option.label),
      );
      add(`${base}/analysis`, question.analysis);
      add(`${base}/commentPrompt`, question.commentPrompt);
    });
  } else if (scene.content.type === 'interactive') {
    add('/content/html', scene.content.html ? stripHtml(scene.content.html) : undefined, true);
    const config = scene.content.widgetConfig as Record<string, unknown> | undefined;
    if (config) {
      for (const field of ['title', 'label', 'description', 'concept', 'task'] as const) {
        add(`/content/widgetConfig/${field}`, config[field]);
      }
      for (const field of ['hints', 'successCriteria'] as const) {
        const values = config[field];
        if (Array.isArray(values)) {
          values.forEach((value, index) => add(`/content/widgetConfig/${field}/${index}`, value));
        }
      }
    }
  } else if (scene.content.type === 'pbl' && scene.content.projectV2) {
    const project = scene.content.projectV2;
    for (const field of ['title', 'description', 'learningObjective'] as const) {
      add(`/content/projectV2/${field}`, project[field]);
    }
    project.gains?.forEach((value, index) => add(`/content/projectV2/gains/${index}`, value));
    project.roles.forEach((role, index) => {
      add(`/content/projectV2/roles/${index}/name`, role.name);
      add(`/content/projectV2/roles/${index}/description`, role.description);
    });
    project.milestones.forEach((milestone, milestoneIndex) => {
      const base = `/content/projectV2/milestones/${milestoneIndex}`;
      for (const field of ['title', 'description', 'briefing', 'debrief'] as const) {
        add(`${base}/${field}`, milestone[field]);
      }
      milestone.microtasks.forEach((task, taskIndex) => {
        const taskBase = `${base}/microtasks/${taskIndex}`;
        for (const field of ['title', 'description', 'learnerBrief'] as const) {
          add(`${taskBase}/${field}`, task[field]);
        }
        task.hints.forEach((hint, hintIndex) => add(`${taskBase}/hints/${hintIndex}`, hint));
      });
    });
  }
  entries.push(...actionTextEntries((scene.actions ?? []) as Action[]));
  return { entries, combinedText: entries.map((entry) => entry.text).join('\n') };
}

function textAt(doc: CourseDocument, resolved: ResolvedPath): unknown {
  if (resolved.kind === 'scene') return textScene(resolved.scene);
  if (resolved.kind === 'actions') {
    const entries = actionTextEntries((resolved.scene.actions ?? []) as Action[]);
    return { entries, combinedText: entries.map((entry) => entry.text).join('\n') };
  }
  if (resolved.kind === 'outline') {
    const outlines =
      (doc.outline as { outlines?: Array<Record<string, unknown>> } | undefined)?.outlines ?? [];
    const entries = outlines.flatMap((item, index) =>
      ['title', 'description', 'teachingObjective'].flatMap((field) =>
        typeof item[field] === 'string'
          ? [{ path: `/outlines/${index}/${field}`, text: item[field] as string }]
          : [],
      ),
    );
    return { entries, combinedText: entries.map((entry) => entry.text).join('\n') };
  }
  const scenes = [...doc.scenes]
    .sort((a, b) => a.order - b.order)
    .map((scene) => ({
      scenePath: `/scenes/${scene.id}`,
      order: scene.order,
      ...textScene(scene),
    }));
  return { scenes, combinedText: scenes.map((scene) => scene.combinedText).join('\n') };
}

function pagedResult(value: unknown, path: string, detail: 'tree' | 'source' | 'text', offset = 0) {
  const projected = detail === 'source' ? omitReadSceneMediaBytes(value).value : value;
  const serialized = JSON.stringify(projected, null, 2);
  if (detail === 'tree') {
    return toolResult(serialized, { path, detail, totalChars: serialized.length });
  }
  if (offset > serialized.length) {
    return toolResult(
      `offset ${offset} is beyond totalChars ${serialized.length}`,
      { path, detail, totalChars: serialized.length },
      true,
    );
  }
  const text = serialized.slice(offset, offset + READ_PAGE_CHARS);
  const nextOffset = offset + text.length < serialized.length ? offset + text.length : undefined;
  const truncatedText =
    nextOffset === undefined
      ? text
      : `${text}\n\nOutput truncated at ${READ_PAGE_CHARS} chars (${serialized.length} total). Continue with offset=${nextOffset}, jump to a specific string with grep_stage, or narrow the path (e.g. /scenes/3/actions).`;
  return toolResult(truncatedText, {
    path,
    detail,
    totalChars: serialized.length,
    ...(nextOffset !== undefined ? { nextOffset } : {}),
  });
}

export function validationError(scene: Scene, previous?: Scene): string | null {
  const validation = validateAppScene(scene);
  if (!validation.valid) {
    return validation.errors.map((issue) => `${issue.path}: ${issue.message}`).join('; ');
  }
  const previousRef = previous?.content.type === 'pbl' ? previous.content.projectV3 : undefined;
  const nextRef = scene.content.type === 'pbl' ? scene.content.projectV3 : undefined;
  if (!isDeepStrictEqual(previousRef, nextRef)) {
    return '/content/projectV3: project references are read-only. Read stage-dsl/references/coding-project.md to edit the source.';
  }
  if (scene.content.type === 'quiz') {
    const content = scene.content as unknown as Record<string, unknown>;
    const unknownContent = Object.keys(content).filter(
      (key) => !['type', 'questions'].includes(key),
    );
    if (unknownContent.length) return `/content: unknown field(s) ${unknownContent.join(', ')}`;
    for (let index = 0; index < scene.content.questions.length; index += 1) {
      const question = scene.content.questions[index] as unknown as Record<string, unknown>;
      const allowed = [
        'id',
        'type',
        'question',
        'options',
        'answer',
        'analysis',
        'commentPrompt',
        'hasAnswer',
        'points',
      ];
      const unknown = Object.keys(question).filter((key) => !allowed.includes(key));
      if (unknown.length)
        return `/content/questions/${index}: unknown field(s) ${unknown.join(', ')}`;
      if (!['single', 'multiple', 'short_answer'].includes(String(question.type))) {
        return `/content/questions/${index}/type: unknown quiz question type`;
      }
      if (typeof question.id !== 'string' || typeof question.question !== 'string') {
        return `/content/questions/${index}: id and question must be strings`;
      }
      if (question.options !== undefined) {
        if (!Array.isArray(question.options))
          return `/content/questions/${index}/options: expected array`;
        for (let optionIndex = 0; optionIndex < question.options.length; optionIndex += 1) {
          const option = question.options[optionIndex];
          if (option === null || typeof option !== 'object' || Array.isArray(option)) {
            return `/content/questions/${index}/options/${optionIndex}: expected object`;
          }
          const record = option as Record<string, unknown>;
          const unknownOption = Object.keys(record).filter(
            (key) => !['label', 'value'].includes(key),
          );
          if (unknownOption.length) {
            return `/content/questions/${index}/options/${optionIndex}: unknown field(s) ${unknownOption.join(', ')}`;
          }
          if (typeof record.label !== 'string' || typeof record.value !== 'string') {
            return `/content/questions/${index}/options/${optionIndex}: label and value must be strings`;
          }
        }
      }
      if (
        question.answer !== undefined &&
        (!Array.isArray(question.answer) ||
          question.answer.some((answer) => typeof answer !== 'string'))
      ) {
        return `/content/questions/${index}/answer: expected string array`;
      }
      for (const field of ['analysis', 'commentPrompt'] as const) {
        if (question[field] !== undefined && typeof question[field] !== 'string') {
          return `/content/questions/${index}/${field}: expected string`;
        }
      }
      if (question.hasAnswer !== undefined && typeof question.hasAnswer !== 'boolean') {
        return `/content/questions/${index}/hasAnswer: expected boolean`;
      }
      if (question.points !== undefined && typeof question.points !== 'number') {
        return `/content/questions/${index}/points: expected number`;
      }
    }
  }
  if (scene.content.type === 'interactive') {
    const unknown = Object.keys(scene.content).filter(
      (key) => !['type', 'url', 'html', 'widgetType', 'widgetConfig'].includes(key),
    );
    if (unknown.length) return `/content: unknown field(s) ${unknown.join(', ')}`;
  }
  if (scene.content.type === 'pbl') {
    const legacy = previous?.content.type === 'pbl' ? previous.content.projectConfig : undefined;
    if (!isDeepStrictEqual(scene.content.projectConfig, legacy)) {
      return '/content/projectConfig: historical projects are read-only. Use projectV2 for new designs.';
    }
    const unknown = Object.keys(scene.content).filter(
      (key) => !['type', 'projectConfig', 'projectV2', 'projectV3'].includes(key),
    );
    if (unknown.length) return `/content: unknown field(s) ${unknown.join(', ')}`;
  }
  return null;
}

function clearStaleSpeechAudio(before: Scene, after: Scene): void {
  const beforeById = new Map(
    ((before.actions ?? []) as Array<Action | null>)
      .filter((action): action is Extract<Action, { type: 'speech' }> => action?.type === 'speech')
      .map((action) => [action.id, action]),
  );
  // Actions are not validated until the end of the batch: tolerate junk here.
  for (const action of (after.actions ?? []) as Array<Action | null>) {
    if (action?.type !== 'speech') continue;
    const previous = beforeById.get(action.id);
    if (!previous || previous.text === action.text) continue;
    const legacy = action as typeof action & { audioUrl?: string };
    delete legacy.audioId;
    delete legacy.audioUrl;
  }
}

type RawPatchOp = PatchParams['ops'][number];
type ResolvedPatchOp = Omit<RawPatchOp, 'op'> & { op: PatchOpName };

/**
 * Resolve a missing `op` from the fields that are present, but only when
 * exactly one operation fits; ambiguous ops (and `remove`, which is
 * destructive) are never guessed.
 */
function resolveOpName(op: RawPatchOp): { op: PatchOpName; inferred: boolean } | string {
  if (op.op) return { op: op.op, inferred: false };
  const candidates: PatchOpName[] = [];
  if (op.oldText !== undefined) candidates.push('str_replace');
  if (op.element !== undefined) candidates.push('add_element');
  if (op.path !== undefined && op.value !== undefined) candidates.push('set');
  if (
    op.elementId !== undefined &&
    op.path === undefined &&
    op.value === undefined &&
    op.oldText === undefined &&
    op.element === undefined
  ) {
    candidates.push('delete_element');
  }
  if (candidates.length === 1) return { op: candidates[0]!, inferred: true };
  const fields = Object.keys(op).join(', ') || 'none';
  return `op is missing and cannot be inferred from the given fields (${fields}); set op to one of ${PATCH_OP_NAMES.join(', ')}`;
}

/** Slide content lives under /content/canvas; /content/elements has no other meaning. */
function canonicalSlidePath(scene: Scene, path: string | undefined): string | undefined {
  if (scene.content.type !== 'slide' || path === undefined) return path;
  if (path === '/content/elements' || path.startsWith('/content/elements/')) {
    return `/content/canvas${path.slice('/content'.length)}`;
  }
  return path;
}

function slideOperation(op: ResolvedPatchOp): SlideEditOp | string {
  if (op.op === 'add_element') {
    if (op.element === undefined) return 'add_element needs element';
    if (containsReadSceneMediaPlaceholder(op.element))
      return 'add_element rejected: media placeholder cannot be written back';
    return {
      op: 'add_element',
      element: op.element as Record<string, unknown>,
      afterId: op.afterId,
      index: op.index,
    };
  }
  if (op.op === 'delete_element') {
    return op.elementId
      ? { op: 'delete_element', elementId: op.elementId }
      : 'delete_element needs elementId';
  }
  if (op.op === 'str_replace') {
    return 'str_replace is a generic string-field op; it is not routed through the slide canvas';
  }
  if (!op.path) return `${op.op} needs path`;
  if (!op.path.startsWith('/content/canvas/')) {
    return `slide content pointer must start /content/canvas/ (actions use /actions/...)`;
  }
  return {
    op: 'patch',
    action: op.op,
    path: op.path.slice('/content'.length),
    value: op.value,
  };
}

export interface PatchOpDetails {
  op: string;
  path?: string;
  occurrences?: number;
  assignedElementId?: string;
  elementType?: string;
  index?: number;
  preview?: string;
  /** Human-readable notes about how the op was interpreted. */
  notes?: string[];
}

type PatchOpResult =
  | { ok: true; value: Scene; details: PatchOpDetails }
  | { ok: false; error: string };

function isWritableScenePath(path: string): boolean {
  return path.startsWith('/content/') || path === '/actions' || path.startsWith('/actions/');
}

/**
 * The stored strings behind the read_stage text view: the only fields a
 * path-less str_replace may target or a diagnostic may point at. Structural
 * strings (ids, types, src, colors, element references) are never candidates.
 */
function textViewFields(scene: Scene) {
  const visible = new Set(textScene(scene).entries.map((entry) => entry.path));
  return [
    ...collectStringFields(scene.content, '/content'),
    ...collectStringFields(scene.actions ?? [], '/actions'),
  ].filter((field) => visible.has(field.path));
}

const MAX_CANDIDATE_POINTERS = 10;

function listPointers(paths: string[]): string {
  const shown = paths.slice(0, MAX_CANDIDATE_POINTERS).join(', ');
  return paths.length > MAX_CANDIDATE_POINTERS
    ? `${shown} (+${paths.length - MAX_CANDIDATE_POINTERS} more)`
    : shown;
}

/** Closest text across every string field, for an anchor found nowhere. */
function closestInScene(scene: Scene, anchor: string): string {
  let best: { path: string; excerpt: string; score: number } | null = null;
  const hints: string[] = [];
  for (const field of textViewFields(scene)) {
    if (field.value.startsWith('data:')) continue;
    if (anchor.includes('\\n') && field.value.includes(anchor.replaceAll('\\n', '\n'))) {
      hints.push(
        `; possible newline escaping mismatch in ${field.path}${anchorNotFoundHint(field.value, anchor)}`,
      );
    }
    const found = closestExcerpt(field.value, anchor);
    if (found && (!best || found.score > best.score)) best = { path: field.path, ...found };
  }
  return hints.length
    ? hints.join('')
    : best && best.score >= 0.3
      ? `; closest stored text is in ${best.path}: ${JSON.stringify(best.excerpt)}`
      : '';
}

function applyStrReplaceOp(scene: Scene, op: ResolvedPatchOp): PatchOpResult {
  if (!op.oldText) return { ok: false as const, error: 'str_replace needs oldText' };
  if (op.newText === undefined) return { ok: false as const, error: 'str_replace needs newText' };
  const notes: string[] = [];
  let path = op.path;
  if (!path) {
    const oldText = op.oldText;
    const matches = textViewFields(scene).filter((field) => field.value.includes(oldText));
    if (matches.length === 0) {
      return {
        ok: false as const,
        error: `str_replace without path: anchor text not found in any string field of this scene${closestInScene(scene, oldText)}`,
      };
    }
    if (matches.length > 1) {
      return {
        ok: false as const,
        error: `str_replace without path: anchor text occurs in ${matches.length} fields (${listPointers(matches.map((field) => field.path))}); pass path to choose one`,
      };
    }
    path = matches[0]!.path;
    notes.push(`str_replace path resolved to ${path}`);
  }
  if (!isWritableScenePath(path)) {
    return {
      ok: false as const,
      error: 'str_replace path must start /content/ or /actions/; use edit_deck for scene metadata',
    };
  }
  const applied = applyStrReplace(scene, {
    path,
    oldText: op.oldText,
    newText: op.newText,
    replaceAll: op.replaceAll ?? false,
  });
  if (!applied.ok) {
    let error = applied.error;
    if (error.startsWith('str_replace requires a string field')) {
      const near = describeStringFieldsNear(scene, path);
      if (near) error += `. ${near}`;
    } else if (error.startsWith('anchor text not found')) {
      const oldText = op.oldText;
      const elsewhere = textViewFields(scene)
        .filter((field) => field.path !== path && field.value.includes(oldText))
        .map((field) => field.path);
      if (elsewhere.length > 0) {
        error += `; the anchor occurs verbatim in ${listPointers(elsewhere)}`;
      }
    }
    return { ok: false as const, error };
  }
  const next = applied.value as Scene;
  if (scene.content.type === 'slide' && path.startsWith('/content/')) {
    // A string edit must not slip past the identity/schema checks every other
    // slide write gets (e.g. rewriting an element id or type).
    const checked = finalizeSlideContent(scene.content, next.content as SlideContent);
    if (!checked.ok) return checked;
  }
  clearStaleSpeechAudio(scene, next);
  return {
    ok: true as const,
    value: next,
    details: {
      op: 'str_replace',
      path,
      occurrences: applied.occurrences,
      ...(notes.length ? { notes } : {}),
    },
  };
}

function applyPatchOp(scene: Scene, raw: RawPatchOp): PatchOpResult {
  const resolvedName = resolveOpName(raw);
  if (typeof resolvedName === 'string') return { ok: false as const, error: resolvedName };
  const notes: string[] = [];
  if (resolvedName.inferred) notes.push(`op inferred as ${resolvedName.op}`);
  const path = canonicalSlidePath(scene, raw.path);
  if (path !== raw.path) notes.push(`path ${raw.path} read as ${path} (canonical form)`);
  const op: ResolvedPatchOp = { ...raw, op: resolvedName.op, path };
  const withNotes = (result: PatchOpResult): PatchOpResult => {
    if (!result.ok || notes.length === 0) return result;
    const merged = [...notes, ...(result.details.notes ?? [])];
    return { ...result, details: { ...result.details, notes: merged } };
  };
  const baseDetails: PatchOpDetails = {
    op: op.op,
    ...(typeof op.path === 'string' ? { path: op.path } : {}),
  };
  if (op.op === 'add_element' || op.op === 'delete_element') {
    if (scene.content.type !== 'slide')
      return { ok: false as const, error: `${op.op} is only valid for slide scenes` };
    const parsed = slideOperation(op);
    if (typeof parsed === 'string') return { ok: false as const, error: parsed };
    const applied = applySlideEdit(scene.content, parsed);
    if (!applied.ok) return applied;
    const added = applied.addedElement;
    const details: PatchOpDetails = added
      ? {
          ...baseDetails,
          assignedElementId: added.id,
          elementType: added.type,
          index: added.index,
          ...(added.preview ? { preview: added.preview } : {}),
          notes: [formatAddedElementNote(added)],
        }
      : baseDetails;
    return withNotes({
      ok: true as const,
      value: { ...scene, content: applied.value } as Scene,
      details,
    });
  }
  if (op.op === 'str_replace') return withNotes(applyStrReplaceOp(scene, op));
  if (!op.path) return { ok: false as const, error: `${op.op} needs path` };
  if (op.op === 'set' && op.value === undefined) {
    return {
      ok: false as const,
      error: 'set needs value; to clear a field use op:"remove" with the same path',
    };
  }
  if (!isWritableScenePath(op.path)) {
    return {
      ok: false as const,
      error: 'set/remove path must start /content/ or /actions/; use edit_deck for scene metadata',
    };
  }
  if (op.op === 'set') {
    const appended = appendedLength(scene, op.path);
    if (appended !== null) {
      notes.push(`appended at index ${appended} (array had ${appended} items)`);
    }
  }
  if (scene.content.type === 'slide' && op.path.startsWith('/content/')) {
    const parsed = slideOperation(op);
    if (typeof parsed === 'string') return { ok: false as const, error: parsed };
    const applied = applySlideEdit(scene.content, parsed);
    return applied.ok
      ? withNotes({
          ok: true as const,
          value: { ...scene, content: applied.value } as Scene,
          details: baseDetails,
        })
      : applied;
  }
  const kept = keepActionIdentity(scene, op.op, op.path, op.value);
  if ('error' in kept) return { ok: false as const, error: kept.error };
  const applied = applyJsonPointerEdit(scene, {
    action: op.op,
    path: op.path,
    value: kept.value,
  });
  if (!applied.ok) return applied;
  clearStaleSpeechAudio(scene, applied.value as Scene);
  return withNotes({ ok: true as const, value: applied.value as Scene, details: baseDetails });
}

/**
 * Action ids are server-owned like element ids. A whole-action `set` at an
 * existing index that omits the id and keeps the type replaces that action, so
 * it keeps the existing id — which also lets stale-audio cleanup match it to
 * the previous action. Carrying another existing action's id is rejected.
 */
function keepActionIdentity(
  scene: Scene,
  op: 'set' | 'remove',
  path: string,
  value: unknown,
): { value: unknown } | { error: string } {
  const match = /^\/actions\/(0|[1-9]\d*)$/.exec(path);
  if (op !== 'set' || !match || !value || typeof value !== 'object' || Array.isArray(value)) {
    return { value };
  }
  const actions = (scene.actions ?? []) as Array<Action | null>;
  const index = Number(match[1]);
  const existing = actions[index];
  if (!existing) return { value };
  const record = value as Record<string, unknown>;
  if (record.id === undefined) {
    return { value: record.type === existing.type ? { ...record, id: existing.id } : value };
  }
  const other = actions.findIndex((action, at) => at !== index && action?.id === record.id);
  if (other >= 0) {
    return {
      error: `set /actions/${index} carries id ${JSON.stringify(record.id)} of the action at index ${other}; actions cannot be reordered or swapped with set. Edit each action's fields in place, or set the whole /actions array`,
    };
  }
  return { value };
}

/** Array length when `set` at `path` appends (index == length or `-`), else null. */
function appendedLength(scene: Scene, path: string): number | null {
  const tokens = path
    .slice(1)
    .split('/')
    .map((token) => token.replace(/~1/g, '/').replace(/~0/g, '~'));
  const key = tokens.pop();
  let node: unknown = scene;
  for (const token of tokens) {
    if (Array.isArray(node)) node = node[Number(token)];
    else if (node && typeof node === 'object') node = (node as Record<string, unknown>)[token];
    else return null;
  }
  if (!Array.isArray(node)) return null;
  return key === '-' || key === String(node.length) ? node.length : null;
}

/** True when an op removes array items, shifting the indices of later items. */
function removesArrayItems(op: string, path: string | undefined): boolean {
  if (op === 'delete_element') return true;
  return op === 'remove' && typeof path === 'string' && /\/\d+$/.test(path);
}

/** Current index→id listing for the collection an out-of-bounds path points into. */
function currentIndexListing(scene: Scene, path: string | undefined): string {
  const list = (items: readonly unknown[]) =>
    items
      .map((item, index) => {
        const id = (item as { id?: unknown } | null)?.id;
        return `${index}=${typeof id === 'string' ? id : '?'}`;
      })
      .join(', ') || '(empty)';
  const canonical = canonicalSlidePath(scene, path) ?? '';
  if (scene.content.type === 'slide' && canonical.startsWith('/content/canvas/elements/')) {
    return `; current element indices: ${list(scene.content.canvas.elements)}`;
  }
  if (canonical.startsWith('/actions/')) {
    return `; current action indices: ${list(scene.actions ?? [])}`;
  }
  return '';
}

/**
 * Final audio rule for the whole batch: a speech action keeps its audio only
 * when an action with the same id existed at batch start as a speech action
 * with the same text and audio reference. A new or missing id (including an id reused after a
 * delete in this batch with different text) or changed text drops
 * audioId/audioUrl, since that audio was not generated for the current text.
 * Runs before missing ids are minted.
 */
export function clearUnverifiedSpeechAudio(start: Scene, after: Scene): void {
  if (!Array.isArray(after.actions)) return;
  const startById = new Map(
    ((start.actions ?? []) as Array<Action | null>).map((action) => [action?.id, action]),
  );
  for (const action of after.actions as Array<Action | null>) {
    if (action?.type !== 'speech') continue;
    const original = typeof action.id === 'string' ? startById.get(action.id) : undefined;
    const legacy = action as typeof action & { audioUrl?: string };
    if (
      original?.type === 'speech' &&
      original.text === action.text &&
      original.audioId === action.audioId &&
      (original as typeof legacy).audioUrl === legacy.audioUrl
    )
      continue;
    delete legacy.audioId;
    delete legacy.audioUrl;
  }
}

/** Actions are server-identified like elements: fill a missing id. */
export function assignMissingActionIds(scene: Scene): void {
  if (!Array.isArray(scene.actions)) return;
  for (const action of scene.actions as unknown[]) {
    if (!action || typeof action !== 'object' || Array.isArray(action)) continue;
    const record = action as Record<string, unknown>;
    if (typeof record.id === 'string' && record.id) continue;
    let id = `action-${nanoid(8)}`;
    while ((scene.actions as Array<Action | null>).some((item) => item?.id === id)) {
      id = `action-${nanoid(8)}`;
    }
    record.id = id;
  }
}

export function findDuplicateActionIds(scene: Scene): string[] {
  const actionIds = (Array.isArray(scene.actions) ? (scene.actions as Array<Action | null>) : [])
    .map((action) => action?.id)
    .filter((id): id is string => typeof id === 'string');
  return [...new Set(actionIds.filter((id, index) => actionIds.indexOf(id) !== index))];
}

export function isIncompleteInteractiveContent(content: { html?: string; url?: string }): boolean {
  const html = content.html?.trim() ?? '';
  return (
    (!html && !content.url?.trim()) ||
    /^__[A-Za-z0-9_]+__$/.test(html) ||
    /^<!doctype\s+html\s*>$/i.test(html)
  );
}

export function interactiveScriptSyntaxError(content: { html?: string }): string | null {
  const html = content.html?.trim();
  if (!html) return null;
  const failure = findInteractiveScriptSyntaxFailure(html);
  if (!failure) return null;
  return `invalid inline JavaScript syntax in <script> #${failure.scriptIndex}: ${failure.message}`;
}

interface FoldedText {
  value: string;
  originalStarts: number[];
  originalEnds: number[];
}

/**
 * Grapheme segmentation is what makes NFKC folding compose: normalization and
 * case folding apply to a whole user-perceived character, so splitting the
 * input by code point first would break a combining sequence (e.g. decomposed
 * `e\u0301` never becomes precomposed `é`) and canonically-equivalent text
 * would not search. `'und'` = language-neutral segmentation.
 */
const graphemeSegmenter = new Intl.Segmenter('und', { granularity: 'grapheme' });

/**
 * Case-fold a cluster to the SEARCH-CANONICAL form (Unicode case folding
 * semantics): Σ (U+03A3), ς (U+03C2) and σ (U+03C3) must all fold to σ, so
 * `"ΟΣ"` and `"ος"` search as the same literal. Per-cluster `toLowerCase()`
 * alone cannot do this — Greek final sigma ς is only produced by lowercasing
 * a whole word, and a single grapheme never sees its word-final context, so
 * the per-cluster fold keeps the ς of an uppercase input as-is and the query's
 * ς never matches. Normalizing ς → σ after the per-cluster lowercase folds
 * both sides identically, independent of word context.
 */
function caseFoldCluster(cluster: string): string {
  return cluster
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\u03c2/g, '\u03c3');
}

/**
 * NFKC + case fold with a source UTF-16 span for every resulting code unit.
 *
 * Folding is per GRAPHEME CLUSTER, not per code point: a cluster is
 * normalized as a whole, so decomposed and precomposed forms fold to the same
 * value. When a cluster expands or contracts under folding, every folded code
 * unit maps to the span of the WHOLE original cluster, so an offset-based hit
 * in `value` always slices the original text at cluster boundaries.
 */
export function foldNfkcCaseWithOffsets(text: string): FoldedText {
  let value = '';
  const originalStarts: number[] = [];
  const originalEnds: number[] = [];
  let originalIndex = 0;
  for (const segment of graphemeSegmenter.segment(text)) {
    const cluster = segment.segment;
    const originalEnd = originalIndex + cluster.length;
    const folded = caseFoldCluster(cluster);
    value += folded;
    for (let index = 0; index < folded.length; index += 1) {
      originalStarts.push(originalIndex);
      originalEnds.push(originalEnd);
    }
    originalIndex = originalEnd;
  }
  return { value, originalStarts, originalEnds };
}

function boundedSnippet(text: string, start: number, end: number) {
  const desiredStart = Math.max(0, start - SEARCH_CONTEXT_CHARS);
  const desiredEnd = Math.min(text.length, end + SEARCH_CONTEXT_CHARS);
  if (desiredEnd - desiredStart <= MAX_SEARCH_SNIPPET_CHARS) {
    return { snippetStart: desiredStart, snippetEnd: desiredEnd };
  }
  const midpoint = start + (end - start) / 2;
  const snippetStart = Math.min(
    Math.max(0, text.length - MAX_SEARCH_SNIPPET_CHARS),
    Math.max(0, Math.floor(midpoint - MAX_SEARCH_SNIPPET_CHARS / 2)),
  );
  return { snippetStart, snippetEnd: snippetStart + MAX_SEARCH_SNIPPET_CHARS };
}

interface SearchCursor {
  v: 1;
  stageId: string;
  query: string;
  scope: 'text' | 'source';
  sceneIndex: number;
  offset: number;
}

function encodeCursor(cursor: SearchCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

function decodeCursor(raw: string): SearchCursor | null {
  try {
    const value = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as SearchCursor;
    return value.v === 1 && Number.isInteger(value.sceneIndex) && Number.isInteger(value.offset)
      ? value
      : null;
  } catch {
    return null;
  }
}

function grepText(scene: Scene, scope: 'text' | 'source'): string {
  // Source searches run over the SAME bounded projection `read_stage
  // detail:"source"` serves — large inline media bytes replaced by their
  // placeholder BEFORE serialization. Serializing the raw scene first would
  // materialize every inline data-URL (historical/imported pages carry tens
  // of MB) before any time/char budget could apply, blocking the event loop
  // on a string the budget then throws away (cr#6 R6-P2-6). Searching the
  // projection also matches what the model actually reads back.
  return scope === 'source'
    ? JSON.stringify(omitReadSceneMediaBytes(scene).value)
    : textScene(scene).combinedText;
}

export function buildDslCourseTools(deps: CourseToolDeps): AgentTool<never, never>[] {
  const readCourse: AgentTool<typeof READ_COURSE_SCHEMA, unknown> = {
    name: 'read_stage',
    label: 'Read stage',
    description:
      'Read a stage or one addressable subtree. Prefer tree first; paths are "", /outline, /scenes/<order|sceneId>, and /scenes/<...>/actions. tree is compact; source is exact JSON with large media bytes omitted; text is visible text. Source/text paginate after 12000 characters with nextOffset.',
    parameters: READ_COURSE_SCHEMA,
    async execute(_id, params: ReadParams) {
      const loaded = await loadCourse(deps, params.stageId);
      if ('error' in loaded) return toolResult(loaded.error, {}, true);
      const resolved = resolveCoursePath(loaded.doc, params.path);
      if (typeof resolved === 'string') return toolResult(resolved, {}, true);
      if ('error' in resolved) return toolResult(resolved.message, { error: resolved.error }, true);
      const detail = params.detail ?? 'tree';
      const value =
        detail === 'tree'
          ? treeAt(loaded.doc, resolved)
          : detail === 'source'
            ? sourceAt(loaded.doc, resolved)
            : textAt(loaded.doc, resolved);
      return pagedResult(value, resolved.path, detail, params.offset ?? 0);
    },
  };

  const patchCourse: AgentTool<typeof PATCH_COURSE_SCHEMA, unknown> = {
    name: 'patch_stage',
    label: 'Patch stage',
    description:
      'Atomically patch ONE scene at /scenes/<order|sceneId>. Read source first. set/remove use JSON Pointers rooted at that exact scene source (/content/... or /actions/...); str_replace swaps one exact occurrence of oldText inside a string field at a pointer (all occurrences with replaceAll; without path it searches every string field of the scene); add_element/delete_element preserve server-owned slide element identity. Any failed op or resulting validation error rejects the whole batch. Stage/page-list operations remain on edit_deck.',
    parameters: PATCH_COURSE_SCHEMA,
    async execute(_id, params: PatchParams, signal) {
      if (!params.intent.trim()) return toolResult('intent must not be blank', {}, true);
      const loaded = await loadCourse(deps, params.stageId);
      if ('error' in loaded) return toolResult(loaded.error, {}, true);
      const resolved = resolveCoursePath(loaded.doc, params.target);
      if (typeof resolved === 'string')
        return toolResult(resolved, { intent: params.intent }, true);
      if ('error' in resolved)
        return toolResult(resolved.message, { intent: params.intent, error: resolved.error }, true);
      if (resolved.kind !== 'scene') {
        return toolResult(
          `patch_stage target must be /scenes/<order|sceneId>. ${LEGAL_PATHS}`,
          { intent: params.intent },
          true,
        );
      }
      let next = structuredClone(resolved.scene);
      const opDetails: PatchOpDetails[] = [];
      let shiftedIndices = false;
      for (let index = 0; index < params.ops.length; index += 1) {
        const op = params.ops[index]!;
        const applied = applyPatchOp(next, op);
        if (!applied.ok) {
          let error = applied.error;
          if (shiftedIndices && error.includes('out of bounds')) {
            error += `; an earlier op in this batch removed items, so later indices have shifted${currentIndexListing(next, op.path)}`;
          }
          return toolResult(
            `patch_stage rejected at op ${index + 1}: ${error}`,
            { intent: params.intent, failedOp: index + 1 },
            true,
          );
        }
        next = applied.value;
        if (removesArrayItems(applied.details.op, op.path)) {
          shiftedIndices = true;
        }
        opDetails.push(applied.details);
      }
      clearUnverifiedSpeechAudio(resolved.scene, next);
      assignMissingActionIds(next);
      // Non-array actions are reported by the structure validation below.
      const duplicateIds = findDuplicateActionIds(next);
      if (duplicateIds.length > 0) {
        return toolResult(
          `patch_stage rejected after op ${params.ops.length}: duplicate action ids ${duplicateIds.map((id) => JSON.stringify(id)).join(', ')}; every action needs a unique id (omit id on a new action and the server assigns one)`,
          { intent: params.intent, failedOp: params.ops.length },
          true,
        );
      }
      // Each op is checked against the previous op's output; re-check the
      // final canvas against the BATCH START so an earlier op cannot launder
      // a violation into "pre-existing" data for a later one.
      if (resolved.scene.content.type === 'slide' && next.content.type === 'slide') {
        const issues = validateSlideCanvas(
          next.content.canvas,
          (resolved.scene.content as SlideContent).canvas,
        );
        if (issues.length > 0) {
          return toolResult(
            `patch_stage rejected after op ${params.ops.length}: ${issues.join('; ')}`,
            { intent: params.intent, failedOp: params.ops.length },
            true,
          );
        }
        const reconciledCanvas = reconcileSettledSlideVideoPlaceholders(
          loaded.stageId,
          next.content.canvas,
          (await deps.readVideos?.(loaded.stageId, [...sceneMediaPlaceholders(next)])) ?? new Map(),
        );
        const finalElements = invalidateStaleOverflow(
          resolved.scene.content.canvas,
          reconciledCanvas,
        );
        next = {
          ...next,
          content: { ...next.content, canvas: { ...reconciledCanvas, elements: finalElements } },
        } as Scene;
        for (const detail of opDetails) {
          if (!detail.assignedElementId || detail.elementType === undefined) continue;
          const finalIndex = finalElements.findIndex(
            (element) => element.id === detail.assignedElementId,
          );
          if (finalIndex >= 0 && finalIndex !== detail.index) {
            const previousNote = formatAddedElementNote({
              id: detail.assignedElementId,
              type: detail.elementType,
              index: detail.index ?? finalIndex,
              preview: detail.preview,
            });
            const updatedNote = formatAddedElementNote({
              id: detail.assignedElementId,
              type: detail.elementType,
              index: finalIndex,
              preview: detail.preview,
            });
            detail.index = finalIndex;
            if (detail.notes) {
              detail.notes = detail.notes.map((note) =>
                note === previousNote ? updatedNote : note,
              );
            }
          }
        }
      }
      // Final-state placeholder guard. The per-op checks above are the friendly
      // errors for a model that copies a placeholder verbatim, but they inspect
      // each op's payload in ISOLATION — a batch can assemble a complete
      // read-only placeholder across several ops (e.g. two str_replace calls
      // that each carry only a fragment). That bypasses every per-op check, so
      // the whole batch is re-checked HERE, against the SERIALIZED final scene,
      // before anything is persisted. This is the primary guard: a hit rejects
      // the entire batch and never reaches putScene.
      const finalSerialized = JSON.stringify(next);
      if (containsReadSceneMediaPlaceholder(finalSerialized)) {
        return toolResult(
          `patch_stage rejected: the resulting scene still contains a read-only media placeholder (it was assembled across ops); write a real media src/URL instead`,
          { intent: params.intent, failedOp: params.ops.length },
          true,
        );
      }
      const issue = validationError(next, resolved.scene);
      if (issue) {
        return toolResult(
          `patch_stage rejected after op ${params.ops.length}: resulting scene fails structure validation (${issue})`,
          { intent: params.intent, failedOp: params.ops.length },
          true,
        );
      }
      if (
        resolved.scene.content.type === 'interactive' &&
        next.content.type === 'interactive' &&
        next.content.html !== resolved.scene.content.html
      ) {
        // Inspect the final batch, so temporary markers within one atomic edit are allowed.
        if (resolved.scene.content.html?.trim() && isIncompleteInteractiveContent(next.content)) {
          return toolResult(
            'patch_stage rejected: do not replace an existing interactive page with an empty value, placeholder, or DOCTYPE alone. Submit the complete replacement in one patch_stage call, or edit exact anchors in the existing HTML. The original page was unchanged.',
            { intent: params.intent, failedOp: params.ops.length },
            true,
          );
        }
        const syntaxError = interactiveScriptSyntaxError(next.content);
        if (syntaxError) {
          return toolResult(
            `patch_stage rejected: interactive HTML has ${syntaxError}. Fix the script syntax and patch again. The original page was unchanged.`,
            { intent: params.intent, failedOp: params.ops.length },
            true,
          );
        }
      }
      if (
        resolved.scene.type === 'interactive' &&
        next.type === 'interactive' &&
        next.content.html &&
        next.content.html !== resolved.scene.content.html
      ) {
        next.content.html = installInteractivePublisher(
          next.content.html,
          resolved.scene.content.html,
        );
      }
      const previous = resolved.scene;
      const checkRuntime =
        deps.checkInteractiveRuntime &&
        next.type === 'interactive' &&
        previous.type === 'interactive' &&
        (next.content.html !== previous.content.html ||
          !isDeepStrictEqual(next.actions, previous.actions));
      const runtimeFeedback = checkRuntime
        ? await interactiveRuntimeFeedback(
            deps.checkInteractiveRuntime,
            next,
            loaded.doc.stage,
            signal ?? deps.abortSignal,
          )
        : '';
      try {
        // The place of the page is the user's to change meanwhile, its content not.
        const written = await runStageMutation(signal, () =>
          changeScene(deps.store, loaded.stageId, next.id, (latest) => {
            if (!latest || !sameContent(latest, previous)) return null;
            return next.order === previous.order ? { ...next, order: latest.order } : next;
          }),
        );
        if (!written) {
          return toolResult(
            'patch_stage wrote nothing: this page was changed or deleted by someone else while the patch was prepared. Read it again with read_stage and patch what it holds now.',
            { intent: params.intent, error: 'scene-changed' },
            true,
          );
        }
      } catch (error) {
        return toolResult(
          `patch_stage could not persist the scene: ${error instanceof Error ? error.message : String(error)}`,
          { intent: params.intent },
          true,
        );
      }
      await reconcileWrittenVideos(deps, loaded.stageId, [...sceneMediaPlaceholders(next)], signal);
      deps.onCheckpoint({
        tool: 'patch_stage',
        stageId: loaded.stageId,
        sceneId: next.id,
        order: next.order,
        title: next.title,
        sceneType: next.type,
        detail: params.intent,
      });
      const notes = opDetails.flatMap((detail, index) =>
        (detail.notes ?? []).map((note) => `op ${index + 1}: ${note}`),
      );
      const summary = `Updated scene "${next.title}": ${params.intent}`;
      return toolResult(
        `${summary}${notes.length ? `\nNotes: ${notes.join('; ')}` : ''}${runtimeFeedback}`,
        {
          intent: params.intent,
          updated: { sceneId: next.id, order: next.order, type: next.type, ops: params.ops.length },
          ops: opDetails,
          tree: sceneTree(next),
        },
      );
    },
  };

  const grepCourse: AgentTool<typeof GREP_COURSE_SCHEMA, unknown> = {
    name: 'grep_stage',
    label: 'Search stage',
    description:
      'Search case-insensitive, NFKC-normalized literal text across stage scenes. text searches the visible-text projection; source searches serialized scene JSON. Returns at most 10 hits per scene and 30 total; truncated results always include a continuation cursor.',
    parameters: GREP_COURSE_SCHEMA,
    async execute(_id, params: GrepParams) {
      const loaded = await loadCourse(deps, params.stageId);
      if ('error' in loaded) return toolResult(loaded.error, {}, true);
      const scope = params.scope ?? 'text';
      const scenes = [...loaded.doc.scenes].sort((a, b) => a.order - b.order);
      let sceneIndex = 0;
      let offset = 0;
      if (params.cursor) {
        const cursor = decodeCursor(params.cursor);
        if (
          !cursor ||
          cursor.stageId !== loaded.stageId ||
          cursor.query !== params.query ||
          cursor.scope !== scope ||
          cursor.sceneIndex < 0 ||
          cursor.sceneIndex > scenes.length ||
          cursor.offset < 0
        ) {
          return toolResult('Invalid or mismatched grep_stage cursor.', {}, true);
        }
        sceneIndex = cursor.sceneIndex;
        offset = cursor.offset;
      }
      const needle = foldNfkcCaseWithOffsets(params.query).value;
      const deadline = performance.now() + SEARCH_TIME_BUDGET_MS;
      let scannedChars = 0;
      const hits: Array<{
        scenePath: string;
        order: number;
        start: number;
        end: number;
        snippet: string;
      }> = [];
      let continuation: SearchCursor | undefined;

      for (; sceneIndex < scenes.length; sceneIndex += 1, offset = 0) {
        const scene = scenes[sceneIndex]!;
        const source = grepText(scene, scope);
        if (offset > source.length)
          return toolResult('grep_stage cursor offset is out of range.', {}, true);
        if (performance.now() >= deadline || scannedChars >= MAX_SEARCH_CHARS_PER_EXEC) {
          continuation = {
            v: 1,
            stageId: loaded.stageId,
            query: params.query,
            scope,
            sceneIndex,
            offset,
          };
          break;
        }
        const remaining = MAX_SEARCH_CHARS_PER_EXEC - scannedChars;
        const bodyEnd = Math.min(source.length, offset + remaining);
        const overlapEnd = Math.min(source.length, bodyEnd + params.query.length * 4);
        const folded = foldNfkcCaseWithOffsets(source.slice(offset, overlapEnd));
        let fromIndex = 0;
        let sceneHits = 0;
        let resumeOffset = offset;
        for (;;) {
          const local = folded.value.indexOf(needle, fromIndex);
          if (local < 0) break;
          const start = offset + folded.originalStarts[local]!;
          if (start >= bodyEnd) break;
          const endFolded = local + needle.length - 1;
          const end = offset + folded.originalEnds[endFolded]!;
          const { snippetStart, snippetEnd } = boundedSnippet(source, start, end);
          hits.push({
            scenePath: `/scenes/${scene.id}`,
            order: scene.order,
            start,
            end,
            snippet: source.slice(snippetStart, snippetEnd),
          });
          sceneHits += 1;
          resumeOffset = Math.max(end, start + 1);
          fromIndex = local + Math.max(needle.length, 1);
          if (
            sceneHits >= MAX_SEARCH_HITS_PER_SCENE ||
            hits.length >= MAX_SEARCH_HITS_TOTAL ||
            performance.now() >= deadline
          ) {
            continuation = {
              v: 1,
              stageId: loaded.stageId,
              query: params.query,
              scope,
              sceneIndex,
              offset: resumeOffset,
            };
            break;
          }
        }
        scannedChars += bodyEnd - offset;
        if (continuation) break;
        if (bodyEnd < source.length) {
          continuation = {
            v: 1,
            stageId: loaded.stageId,
            query: params.query,
            scope,
            sceneIndex,
            offset: bodyEnd,
          };
          break;
        }
      }
      const truncated = continuation !== undefined;
      const cursor = continuation ? encodeCursor(continuation) : undefined;
      const details = {
        query: params.query,
        scope,
        hits,
        scannedChars,
        truncated,
        ...(cursor ? { cursor } : {}),
      };
      return toolResult(JSON.stringify(details, null, 2), details);
    },
  };

  /**
   * The course's current problems, derived by `collectServerCourseIssues`,
   * which the editor's issues list reads too (RFC #1899), so a fixed cause is
   * gone from both. Read-only.
   *
   * What the server cannot see is said, not guessed: narration a browser may
   * still hold on the owner's device is listed and marked "possibly local
   * audio", where the editor's list checks that device and leaves out what
   * still plays there. An interactive page's runtime errors are not listed
   * here: where the deployment checks interactive pages, generate_scene and
   * patch_stage report them when they write the page.
   */
  const emptyActionsHint = deps.directPageAuthoring
    ? 'write /actions with patch_stage'
    : 'generate_actions';
  const interactiveWriterHint = deps.directPageAuthoring
    ? 'edit_deck and patch_stage'
    : 'generate_scene and patch_stage';
  const listIssues: AgentTool<typeof LIST_COURSE_ISSUES_SCHEMA, unknown> = {
    name: LIST_COURSE_ISSUES_TOOL_NAME,
    label: 'List course issues',
    description: `List what is currently wrong in a stage, page by page, at most 50: speech-without-audio (narration text with no generated audio; generate_tts), media-not-generated (an image or video slot still holding a generation placeholder; generate_image or generate_video — do not regenerate media whose note is 'generating', as a job is already running), dangling-cue (a spotlight, laser or play_video cue bound to an element that is gone, or play_video bound to a non-video; rebind or remove with patch_stage), empty-actions (a page with no playback actions; ${emptyActionsHint}), and empty-speech, unbound-cue, empty-discussion (an action missing its text, element or topic; patch_stage). Each issue carries its page's 1-based \`page\` (matching the editor's issues list) plus its \`scenePath\` (pass it as read_stage's path or patch_stage's target), and the actionId or elementId it is about. An issue marked 'possibly local audio' may still play from the owner's device. An issue marked 'generating' has an in-progress generation job; wait for it to finish before acting. Interactive runtime errors are not listed: where the deployment checks interactive pages, ${interactiveWriterHint} report them when they write one. Call it again after fixing to confirm the issue is gone.`,
    parameters: LIST_COURSE_ISSUES_SCHEMA,
    async execute(_id, params: ListIssuesParams) {
      const loaded = await loadCourse(deps, params.stageId);
      if ('error' in loaded) return toolResult(loaded.error, {}, true);
      const scenes = [...loaded.doc.scenes].sort((a, b) => a.order - b.order);
      const target =
        params.sceneId === undefined
          ? scenes
          : scenes.filter((scene) => scene.id === params.sceneId);
      if (target.length === 0 && params.sceneId !== undefined)
        return toolResult(`Scene ${JSON.stringify(params.sceneId)} was not found.`, {}, true);
      const issues = collectServerCourseIssues(target, deps.capabilities);
      const byId = new Map(target.map((scene) => [scene.id, scene]));
      const videos = await deps.readVideos?.(
        loaded.stageId,
        target.flatMap((scene) => [...sceneMediaPlaceholders(scene)]),
      );
      const listed = issues.slice(0, MAX_LISTED_ISSUES).map((issue, _i, _arr) => {
        const scene = byId.get(issue.sceneId)!;
        // `page` is the 1-based position in the sorted scene list so the agent
        // can say "page 3" and match what the editor's list shows, independent
        // of non-contiguous `order` values after deletions.
        const page = scenes.indexOf(scene) + 1;
        let note: string | undefined;
        if (issue.kind === 'media-not-generated' && issue.elementId) {
          const canvas = scene.content.type === 'slide' ? scene.content.canvas : null;
          const el = canvas?.elements.find((e) => e.id === issue.elementId) as
            | { src?: string; mediaRef?: string }
            | undefined;
          const ref = el?.mediaRef ?? el?.src;
          if (ref && videos?.get(ref) === 'generating') {
            note = 'generating';
          }
        }
        if (!note && issue.evidence === 'local-audio-unchecked') note = 'possibly local audio';
        return {
          kind: issue.kind,
          severity: issue.severity,
          scenePath: `/scenes/${scene.id}`,
          page,
          order: scene.order,
          title: scene.title,
          ...(issue.actionId ? { actionId: issue.actionId } : {}),
          ...(issue.elementId ? { elementId: issue.elementId } : {}),
          ...(note ? { note } : {}),
        };
      });
      const details = {
        stageId: loaded.stageId,
        total: issues.length,
        truncated: listed.length < issues.length,
        issues: listed,
      };
      return toolResult(JSON.stringify(details, null, 2), details);
    },
  };

  return [readCourse, patchCourse, grepCourse, listIssues] as unknown as AgentTool<never, never>[];
}

export const DSL_COURSE_TOOL_NAMES = [
  'read_stage',
  'patch_stage',
  'grep_stage',
  LIST_COURSE_ISSUES_TOOL_NAME,
] as const;
export const DSL_COURSE_WRITE_TOOLS = ['patch_stage'] as const;
