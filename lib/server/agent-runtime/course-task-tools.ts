import { isDeepStrictEqual } from 'node:util';
import { enumerateAssetManifest } from '@openmaic/dsl';
import type { OwnerScopedDocumentStore } from './owner-scoped-documents';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { Type, type TObject } from 'typebox';
import { Check } from 'typebox/value';
import { CourseTaskError } from '@/lib/server/sessions/course-task-types';
import { checkScriptedHtml } from './course-task-scripted';
import { collectStringFields } from './course-edit/apply';
import { sameContent } from './document-writes';
import { resolveCoursePath } from './dsl-tools';
import { buildDslCourseToolset } from './course-tools';
import {
  courseTaskStore,
  forbidden,
  widgetActions,
  type CourseTaskScope,
} from './course-task-store';

const finish = Type.Object(
  { total: Type.Integer({ minimum: 1 }) },
  { additionalProperties: false },
);

// The workbench schema also advertises project and scripted widget
// settings. Describe only the formats this session is allowed to write.
const pageFields = (scripted: boolean) => ({
  type: Type.Union([
    Type.Literal('slide'),
    Type.Literal('quiz'),
    ...(scripted ? [Type.Literal('interactive')] : []),
  ]),
  actions: Type.Optional(
    Type.Array(
      Type.Object({
        type: Type.Union(
          ['speech', 'spotlight', 'laser', ...(scripted ? widgetActions : [])].map((name) =>
            Type.Literal(name),
          ),
        ),
      }),
      {
        description:
          'Insert playback actions. Use speech on any page, spotlight and laser only on slides. Omit action ids for automatic assignment.' +
          (scripted ? ' Widget actions are for interactive pages only.' : ''),
      },
    ),
  ),
  content: Type.Object(
    {},
    {
      description:
        'Required for insert. Slide: {canvas:{elements,background?:{type:"solid",color:"#ffffff"}}}. Quiz: {questions}.' +
        (scripted
          ? ' Interactive: a self-contained HTML document with inline CSS and JavaScript in html as the only field.'
          : ''),
    },
  ),
});

const allowed = new Set(['read_stage', 'grep_stage', 'list_scenes', 'edit_deck', 'patch_stage']);

/** Use the direct authoring path. No dynamic loaders, nested generators,
 * projects, materials, unscoped stores or user skills enter this session. */
export async function courseTaskTools(scope: CourseTaskScope) {
  const { meta, media, writes, authorize, signal } = scope;
  const { stageId } = meta;
  const { store, validate, checkInput, draftWrite, checkInteractiveRuntime } =
    courseTaskStore(scope);
  // Validate existing references before even the first provider call. This
  // also restores the asset allowlist if a replacement worker finishes first.
  await store.loadDocument(stageId);
  let planned: number | undefined;
  const assembled = buildDslCourseToolset({
    store,
    checkInteractiveRuntime,
    ...media.deps,
    directPageAuthoring: true,
    ownerId: meta.ownerId,
    sessionId: meta.id,
    abortSignal: signal,
    videoConnection: 'off',
    async stageAccess(target) {
      if (target !== stageId) forbidden();
      await authorize();
      return { kind: 'owned' };
    },
    // The durable checkpoint is part of the document transaction.
    onCheckpoint: () => {},
  }) as unknown as AgentTool[];
  // Only the immediately preceding successful patch can prove an exact
  // repeat. Compare the full page again through the authorized store.
  let replacements: unknown[] = [];
  function clearPatch() {
    replacements = [];
    writes.scene = undefined;
  }
  const tools: AgentTool[] = assembled
    .filter((tool) => allowed.has(tool.name) || media.tools.has(tool.name))
    .map((tool) => ({
      ...tool,
      parameters: {
        ...tool.parameters,
        required: [...new Set([...((tool.parameters as TObject).required ?? []), 'stageId'])],
        additionalProperties: false,
        properties: {
          ...(tool.parameters as TObject).properties,
          ...(tool.name === 'edit_deck' ? pageFields(scope.scripted) : {}),
          stageId: Type.Literal(stageId),
        },
      },
      async execute(id, input, signal, update) {
        const params = input as Record<string, unknown>;
        if (params.stageId !== stageId || params.type === 'pbl') forbidden();
        if (tool.name === 'edit_deck' && params.op === 'insert' && !params.content) forbidden();
        const ops = tool.name === 'patch_stage' && Array.isArray(params.ops) ? params.ops : [];
        const previous = writes.scene;
        const repeated =
          ops.length === 1 && replacements.some((op) => isDeepStrictEqual(op, ops[0]));
        clearPatch();
        if (repeated && previous && typeof params.target === 'string') {
          const doc = await store.loadDocument(stageId);
          const current = doc && resolveCoursePath(doc, params.target);
          if (
            current &&
            typeof current === 'object' &&
            'kind' in current &&
            current.kind === 'scene' &&
            sameContent(current.scene, previous) &&
            collectStringFields(current.scene).some(
              (field) => field.path === ops[0].path && !field.value.includes(ops[0].oldText),
            )
          )
            return {
              content: [
                {
                  type: 'text' as const,
                  text: 'The preceding patch already applied this replacement.',
                },
              ],
              details: { alreadyApplied: true },
            };
        }
        const kind =
          tool.name === 'generate_tts'
            ? 'tts'
            : tool.name === 'generate_image'
              ? 'image'
              : undefined;
        if (kind) await media.check(kind);
        const result = await tool.execute(id, input, signal, update);
        if (kind) await media.check(kind);
        if (
          !('isError' in result && result.isError) &&
          result.details?.updated?.sceneId &&
          ops.every(
            (op, index) =>
              op.op === 'str_replace' && op.path && op.path === result.details.ops?.[index]?.path,
          ) &&
          new Set(ops.map((op) => op.path)).size === ops.length
        )
          replacements = ops;
        return result;
      },
    }));
  tools.push(
    {
      name: 'finish_course',
      label: 'Finish course',
      description:
        'Confirm all planned pages were written, with the total page count including unchanged pages.',
      parameters: finish,
      async execute(_id, input) {
        if (!Check(finish, input)) forbidden();
        planned = input.total;
        return { content: [{ type: 'text', text: 'Ready to verify.' }], details: input };
      },
    },
    {
      name: 'clarification_required',
      label: 'Missing information',
      description: 'Fail this task if clarification is essential.',
      parameters: Type.Object({}, { additionalProperties: false }),
      async execute() {
        throw new CourseTaskError('CLARIFICATION_REQUIRED');
      },
    },
  );
  // Run only after the agent stops, inside the terminal receipt transaction.
  async function complete(documents: OwnerScopedDocumentStore) {
    const total = planned;
    if (!total) throw new CourseTaskError('COURSE_TASK_INCOMPLETE');
    const saved = await documents.changeDocument(stageId, (course) => {
      validate(course);
      if (!writes.recorded || course.scenes.length !== total)
        throw new CourseTaskError('COURSE_TASK_INCOMPLETE');
      const outline = course.outline ?? { outlines: [], createdAt: Date.now() };
      if (typeof outline !== 'object' || Array.isArray(outline)) forbidden();
      return {
        ...course,
        stage: {
          ...course.stage,
          name: course.scenes[0]!.title,
          updatedAt: Date.now(),
        },
        outline: { ...outline, generationComplete: true, updatedAt: Date.now() },
      };
    });
    if (!saved) forbidden();
    const speech = saved.scenes
      .flatMap((scene) => scene.actions ?? [])
      .filter((action) => action.type === 'speech');
    return {
      total,
      summary: {
        slides: saved.scenes.filter((scene) => scene.type === 'slide').length,
        quizzes: saved.scenes.filter((scene) => scene.type === 'quiz').length,
        interactive: saved.scenes.filter((scene) => scene.type === 'interactive').length,
        images: enumerateAssetManifest(saved).entries.filter((entry) => entry.kind === 'image')
          .length,
        speech: speech.length,
        voiced: speech.filter((line) => line.audioId).length,
        imageEnabled: media.tools.has('generate_image'),
        ttsEnabled: media.tools.has('generate_tts'),
      },
    };
  }
  // Validate original arguments before Pi coerces them or executes siblings.
  // Only authoring tools can receive feedback. Never infer a target or capability.
  function preflight(tool: AgentTool, args: Record<string, unknown>) {
    const input = (tool.prepareArguments ? tool.prepareArguments(args) : args) as Record<
      string,
      unknown
    >;
    if (tool.name !== 'edit_deck' && tool.name !== 'patch_stage') {
      if (!Check(tool.parameters, input)) forbidden();
      return;
    }
    const unknownAction = checkInput(input);
    const { properties: fields, required } = tool.parameters as TObject;
    if (Object.keys(input).some((key) => !Object.hasOwn(fields, key))) forbidden();
    if (tool.name === 'edit_deck') {
      if (input.op !== undefined && !Check(fields.op!, input.op)) forbidden();
      if (input.type !== undefined && !Check(fields.type!, input.type)) forbidden();
      if (input.content && typeof input.content === 'object' && 'html' in input.content) {
        if (input.type !== 'interactive' || !scope.scripted) forbidden();
        const issue = checkScriptedHtml(input.content.html);
        if (issue) return { issue };
      }
      if ((input.op === 'insert' || input.op === undefined) && !input.content)
        return { issue: 'arguments' as const, field: 'content' };
    }
    if (unknownAction) return { issue: 'action-type' as const, field: unknownAction };
    if (!Check(tool.parameters, input)) {
      const field = Object.keys(fields).find(
        (key) => (key in input || required?.includes(key)) && !Check(fields[key]!, input[key]),
      );
      return { issue: 'arguments' as const, field };
    }
  }
  return { tools, complete, preflight, draftWrite, clearPatch };
}
