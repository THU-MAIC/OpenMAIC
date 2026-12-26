/** Store state snapshot sent with each classroom chat request */
export interface AgentLoopStoreState {
  stage: unknown;
  scenes: unknown[];
  outlines?: unknown[];
  currentSceneId: string | null;
  mode: string;
  whiteboardOpen: boolean;
  whiteboardManualVisibilityRevision?: number;
  /**
   * Post-submit quiz state for the current scene. Read from the Runtime
   * client-side; absent when the active scene is not a graded quiz or the
   * student has not submitted yet.
   */
  quizResults?: {
    sceneId: string;
    answers: Record<string, string | string[]>;
    results: Array<{
      questionId: string;
      correct: boolean | null;
      status: 'correct' | 'incorrect' | 'ungraded';
      earned: number;
      aiComment?: string;
    }>;
  };
}

/** The panel is sampled once per classroom request, even across agent handoffs. */
export function requestStartVisibility(open: unknown): 'open' | 'closed' | 'unknown' {
  if (typeof open !== 'boolean') return 'unknown';
  return open ? 'open' : 'closed';
}
