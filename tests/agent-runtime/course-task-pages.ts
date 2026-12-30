/** Offline driver turns, using the same direct-authoring inputs as the workbench. */
export const slide = {
  name: 'edit_deck',
  input: {
    op: 'insert',
    atOrder: 1,
    type: 'slide',
    title: 'Tides',
    content: {
      canvas: {
        background: { type: 'solid', color: '#fff8e8' },
        elements: [
          {
            type: 'text',
            id: 'heading',
            left: 50,
            top: 55,
            width: 890,
            height: 80,
            content: '<p style="font-size:42px">Why tides change</p>',
          },
          {
            type: 'text',
            id: 'moon',
            left: 50,
            top: 210,
            width: 420,
            height: 180,
            fill: '#dceef7',
            content: '<p>Lunar gravity</p>',
          },
          {
            type: 'text',
            id: 'sun',
            left: 530,
            top: 210,
            width: 420,
            height: 180,
            fill: '#ffda80',
            content: '<p>Solar gravity</p>',
          },
        ],
      },
    },
    actions: [
      { type: 'spotlight', elementId: 'moon' },
      { type: 'speech', text: "Compare the Moon's pull with the Sun's pull." },
    ],
  },
};
export const quiz = {
  name: 'edit_deck',
  input: {
    op: 'insert',
    atOrder: 2,
    type: 'quiz',
    title: 'Check your prediction',
    content: {
      questions: [
        {
          id: 'q1',
          type: 'single',
          question: 'Which has a larger tidal effect on Earth?',
          options: [
            { value: 'A', label: 'Moon' },
            { value: 'B', label: 'Sun' },
          ],
          answer: ['A'],
          analysis: 'The Moon is much closer to Earth.',
        },
      ],
    },
  },
};
export const activity = {
  name: 'edit_deck',
  input: {
    op: 'insert',
    atOrder: 3,
    type: 'interactive',
    title: 'Predict spring tides',
    content: {
      html: '<!doctype html><html><body><h1>Predict spring tides</h1><fieldset data-maic-choice><legend>How does the tidal range change when the Sun, Earth and Moon line up?</legend><label><input type="radio" name="choice-1">It decreases<span>Try again. The two tidal effects reinforce each other.</span></label><label><input type="radio" name="choice-1">It increases<span>Correct. Both tidal effects act along the same axis.</span></label></fieldset><details><summary>What about a right angle?</summary><p>The tidal range decreases.</p></details></body></html>',
    },
  },
};
export const revision = {
  name: 'patch_stage',
  input: {
    target: '/scenes/1',
    intent: 'Explain the difference in distance',
    ops: [
      {
        op: 'set',
        path: '/actions/1/text',
        value: 'The Moon is closer, so its tidal effect is stronger.',
      },
      {
        op: 'str_replace',
        path: '/content/canvas/elements/0/content',
        oldText: 'Why tides change',
        newText: 'Revised tides',
      },
    ],
  },
};
