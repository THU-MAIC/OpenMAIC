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
            // Stored courses only guarantee the outer array. A malformed quiz
            // must not prevent a turn on another page from starting.
            questions: scene.content.questions
              .filter(
                (q) =>
                  typeof q?.id === 'string' &&
                  typeof q.question === 'string' &&
                  (q.type === 'single' || q.type === 'multiple' || q.type === 'short_answer'),
              )
              .map((q) => ({
                id: q.id,
                type: q.type,
                question: q.question,
                ...(Array.isArray(q.options)
                  ? {
                      options: q.options
                        .filter((o) => typeof o?.value === 'string' && typeof o.label === 'string')
                        .map(({ value, label }) => ({ value, label })),
                    }
                  : {}),
                ...(Number.isFinite(q.points) ? { points: q.points } : {}),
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
