/**
 * The Edit tour's steps, in order: the first time an owner switches a course
 * to Edit, `WorkspaceClassroomPane` plays these with the same engine and look
 * as the first-run tour (`WorkspaceTour`, see `tour-steps.tsx` for the step
 * fields). No step navigates, opens a menu or changes the course; the last one
 * is the exception in one respect: the host brings the conversation into view
 * as it is entered, since a step about the chat has to have it on screen to
 * point at. Copy is `workspace.tour.edit.<id>.title` / `.body`.
 */

import type { TourStep } from './tour-steps';

const PANE = '[data-testid="workspace-classroom-pane"]';

export const EDIT_TOUR_STEPS: readonly TourStep[] = [
  { id: 'edit.canvas', target: [[`${PANE} [data-maic-stage-card]`]] },
  {
    id: 'edit.pages',
    target: [
      [`${PANE} [data-testid="edit-rail-toggle"]`, `${PANE} [data-testid="edit-page-indicator"]`],
    ],
  },
  {
    id: 'edit.bar',
    target: [[`${PANE} [data-testid="edit-bar-pill"]`, `${PANE} [data-testid="element-ref-arm"]`]],
  },
  { id: 'edit.timeline', target: [[`${PANE} [data-testid="edit-dock-timeline"]`]] },
  {
    id: 'edit.dock',
    target: [[`${PANE} [data-testid="dock-resize"]`, `${PANE} [data-testid="dock-fold"]`]],
  },
  { id: 'edit.learn', target: [[`${PANE} [data-testid="workbench-mode-learning"]`]] },
  { id: 'edit.chat', target: [['[data-testid="workspace-chat-pane"]']] },
];

/**
 * Where the conversation is not beside the course there is nothing to point
 * at: full screen has no conversation at all, and a window too narrow for both
 * columns folds it to its reopen tab, a 30px strip whose label is for screen
 * readers — a step lit on that says nothing. So the step about the chat is
 * left out rather than said in the middle of the screen about nothing.
 */
const WITHOUT_CHAT_STEPS: readonly TourStep[] = EDIT_TOUR_STEPS.filter(
  (step) => step.id !== 'edit.chat',
);

/** The Edit tour for the pane as it is laid out now. */
export function editTourSteps(chatBeside: boolean): readonly TourStep[] {
  return chatBeside ? EDIT_TOUR_STEPS : WITHOUT_CHAT_STEPS;
}
