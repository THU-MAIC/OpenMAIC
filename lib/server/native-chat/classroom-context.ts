import { QUIZ_SUBMISSION_UNKNOWN } from '@/lib/orchestration/summarizers/state-context';
import type { PreparedTurn } from './execute-turn';
import type { Material } from './turn-material';

// No trustworthy per-question grading or question version yet. Quizzes keep
// only stems and options: no answers, analysis, grading guidance or results.
export function classroomState(material: Material) {
  const scenes = material.document.scenes.map((scene) =>
    scene.type !== 'quiz'
      ? scene
      : {
          ...scene,
          content: {
            type: 'quiz' as const,
            questions: scene.content.questions.map((q) => ({
              id: q.id,
              type: q.type,
              question: q.question,
              ...(q.options
                ? { options: q.options.map(({ value, label }) => ({ value, label })) }
                : {}),
              ...(q.points !== undefined ? { points: q.points } : {}),
            })),
          },
        },
  );
  return {
    stage: material.document.stage,
    scenes,
    currentSceneId: material.selection.sceneId,
    mode: 'playback',
    whiteboardOpen: false,
    [QUIZ_SUBMISSION_UNKNOWN]: true,
  } satisfies PreparedTurn['storeState'] & { [QUIZ_SUBMISSION_UNKNOWN]: true };
}
