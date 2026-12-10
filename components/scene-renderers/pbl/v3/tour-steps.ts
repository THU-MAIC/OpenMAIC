import type { TourStep } from '@/components/workbench/workspace/tour-steps';

/** The same tour follows the surface the learner is using, without moving their conversation. */
export function projectTourSteps({
  paneOpen,
  waitingToStart,
  showPaneComposer,
  fourStage = false,
}: {
  paneOpen: boolean;
  waitingToStart: boolean;
  showPaneComposer: boolean;
  fourStage?: boolean;
}): readonly TourStep[] {
  const avatar = '[data-testid="pbl-companion-avatar"]';
  const avatarComposer = showPaneComposer ? ['[data-testid="pbl-avatar-composer"]'] : [];
  return [
    { id: 'welcome', target: null },
    {
      id: 'preview',
      target: [['[data-testid="pbl-application-panel"]'], ['[data-testid="pbl-workbench-split"]']],
    },
    paneOpen
      ? {
          id: fourStage && showPaneComposer ? 'assistantPane' : 'conversationPane',
          target: [['[data-pbl-tour="conversation"] > header']],
        }
      : {
          id: fourStage ? (waitingToStart ? 'compactIntro' : 'compactCompanion') : 'companion',
          target: fourStage
            ? [[avatar, '[data-pbl-tour="companion-handle"]', ...avatarComposer]]
            : [[avatar, '[data-testid="pbl-companion-speech"]']],
        },
    paneOpen
      ? { id: 'learningPath', target: [['[data-pbl-tour="learning-path"]']] }
      : {
          id: fourStage ? 'compactProgress' : 'progress',
          target: fourStage
            ? [['[data-testid="pbl-companion-progress"]', '[data-pbl-tour="stage-name"]']]
            : [[avatar]],
        },
    paneOpen
      ? showPaneComposer
        ? { id: 'reply', target: [['[data-pbl-tour="composer"]']] }
        : {
            id: fourStage ? 'collapseAssistant' : 'collapsePane',
            target: [['[data-testid="pbl-assistant-close"]']],
          }
      : {
          id: fourStage ? (showPaneComposer ? 'compactControls' : 'compactAudio') : 'controls',
          target: fourStage
            ? [
                [
                  avatar,
                  '[data-pbl-tour="companion-handle"]',
                  '[data-pbl-tour="companion-audio"]',
                  ...avatarComposer,
                ],
              ]
            : [
                [
                  avatar,
                  '[data-testid="pbl-companion-mute"]',
                  '[data-testid="pbl-companion-speed"]',
                  '[data-testid="pbl-companion-input"]',
                ],
              ],
        },
    { id: 'layout', target: [['[data-pbl-tour="layout"]']] },
    waitingToStart
      ? fourStage
        ? { id: 'overviewAfterGuide', target: null }
        : {
            id: 'start',
            target: [
              [
                paneOpen
                  ? '[data-pbl-tour="conversation"] [data-pbl-tour="start"]'
                  : '[data-testid="pbl-companion-speech"] [data-pbl-tour="start"]',
              ],
            ],
          }
      : { id: 'replay', target: [['[data-pbl-tour="replay"]']] },
  ];
}
