import { enumerateAssetManifest } from '@openmaic/dsl';
import type { OwnerScopedDocumentStore } from './owner-scoped-documents';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { Type, type TObject } from 'typebox';
import { Check } from 'typebox/value';
import { CourseTaskError } from '@/lib/server/sessions/course-task-types';
import { buildDslCourseToolset } from './course-tools';
import { courseTaskStore, forbidden, type CourseTaskScope } from './course-task-store';

const finish = Type.Object(
  { total: Type.Integer({ minimum: 1 }) },
  { additionalProperties: false },
);

// The workbench schema also advertises project and scripted widget
// settings. Describe only the formats this session is allowed to write.
const pageFields = {
  type: Type.Union([Type.Literal('slide'), Type.Literal('quiz'), Type.Literal('interactive')]),
  content: Type.Object(
    {},
    {
      description:
        'Required for insert. Slide: {canvas:{elements,background?:{type:"solid",color:"#ffffff"}}}. Quiz: {questions}. Interactive: a choice fieldset with feedback or a details disclosure, with html as the only field.',
    },
  ),
};

const allowed = new Set(['read_stage', 'grep_stage', 'list_scenes', 'edit_deck', 'patch_stage']);

/** Use the direct authoring path. No dynamic loaders, nested generators,
 * projects, materials, unscoped stores or user skills enter this session. */
export async function courseTaskTools(scope: CourseTaskScope) {
  const { meta, media, writes, authorize, signal } = scope;
  const { stageId } = meta;
  const { store, validate } = courseTaskStore(scope);
  // Validate existing references before even the first provider call. This
  // also restores the asset allowlist if a replacement worker finishes first.
  await store.loadDocument(stageId);
  let planned: number | undefined;
  const assembled = buildDslCourseToolset({
    store,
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
  const tools: AgentTool[] = assembled
    .filter((tool) => allowed.has(tool.name) || media.tools.has(tool.name))
    .map((tool) => ({
      ...tool,
      parameters: {
        ...tool.parameters,
        additionalProperties: false,
        properties: {
          ...(tool.parameters as TObject).properties,
          ...(tool.name === 'edit_deck' ? pageFields : {}),
          stageId: Type.Literal(stageId),
        },
      },
      async execute(id, input, signal, update) {
        const params = input as Record<string, unknown>;
        if (params.stageId !== stageId || params.type === 'pbl') forbidden();
        if (tool.name === 'edit_deck' && params.op === 'insert' && !params.content) forbidden();
        const kind =
          tool.name === 'generate_tts'
            ? 'tts'
            : tool.name === 'generate_image'
              ? 'image'
              : undefined;
        if (kind) await media.check(kind);
        const result = await tool.execute(id, input, signal, update);
        if (kind) await media.check(kind);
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
  return { tools, complete };
}
