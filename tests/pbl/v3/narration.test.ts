import { expect, it } from 'vitest';
import { deduplicateHandoffs, type LearningConversationEntry } from '@/lib/pbl/v3/conversation';
import {
  acknowledgeSilentCompletion,
  boardAt,
  boardWrites,
  continuationSteps,
  hasUnreadOpeningText,
  narrationSegments,
  narrationSteps,
  pointerAt,
  recoveredReviewSpeech,
  replyDisplayCursor,
  settledBoardCue,
  spokenText,
  synthesisText,
  suggestedReplies,
  toldConversation,
  unspokenReceipt,
  visibleThroughCursor,
  withAdjacentThinking,
} from '@/lib/pbl/v3/narration';

type Part = LearningConversationEntry['parts'][number];
const text = (id: string, value: string, extra: object = {}) =>
  ({ kind: 'text', id, text: value, ...extra }) as Part;
const board = (id: string, ids: string[]) =>
  ({
    kind: 'tool',
    id,
    action: 'board',
    name: 'wb_draw_text',
    status: 'succeeded',
    display: { op: 'text', label: '', seq: 1, ids },
  }) as Part;
const point = (id: string, target: object = { path: 'a.ts', line: 3, pointer: 'laser' }) =>
  ({
    kind: 'tool',
    id,
    action: 'board',
    name: 'point_at_code',
    status: 'succeeded',
    display: {
      op: 'point',
      label: '',
      seq: null,
      target,
    },
  }) as Part;
const read = (id: string) =>
  ({ kind: 'tool', id, action: 'read', name: 'read_file', status: 'succeeded' }) as Part;

const entry = (parts: Part[]): LearningConversationEntry => ({
  id: 'r',
  speaker: 'mentor',
  status: 'succeeded',
  inputId: 1,
  parts,
});

it('restores the last completed board after a question or re-entry without revealing a live drawing early', () => {
  const opening = entry([
    text('intro', 'Start with the list.'),
    board('table', ['list']),
    text('explain', 'There are two possible orders.'),
  ]);
  const question: LearningConversationEntry = { id: 'question', speaker: 'user', parts: [] };
  const followup = { ...entry([board('next', ['example'])]), id: 'followup', inputId: 2 };
  expect(settledBoardCue([opening], opening.id)).toBeUndefined();
  const previousBoard = { key: 'r/table', show: true };
  expect(settledBoardCue([opening, question])).toEqual(previousBoard);
  expect(settledBoardCue([opening, question, followup], followup.id)).toEqual(previousBoard);
  expect(settledBoardCue([opening, question, followup])).toEqual({
    key: 'followup/next',
    show: true,
  });
  expect(settledBoardCue([followup], 'unloaded-attempt')).toBeUndefined();
});

it('respects a recorded close and leaves the last reachable target uncovered', () => {
  const close: Part = {
    kind: 'tool',
    id: 'close',
    action: 'board',
    status: 'succeeded',
    display: { op: 'close' },
  };
  const readBoard: Part = { ...close, id: 'read', display: { op: 'read' } };
  const failedDraw: Part = { ...close, id: 'error', status: 'failed', display: { op: 'table' } };
  expect(settledBoardCue([entry([point('spot'), readBoard, failedDraw])])).toEqual({
    key: 'r/spot',
    show: false,
  });
  expect(
    settledBoardCue([entry([board('example', ['list']), close, readBoard, failedDraw])]),
  ).toEqual({ key: 'r/close', show: false });
});

it('waits for opening prose after a tool or in a recovered reply, only in the current stage', () => {
  const opening = {
    ...entry([text('first', 'Choose a plan.'), read('lookup')]),
    currentStage: true as const,
    stageOpening: true as const,
  };
  const progress = { id: opening.id, part: 0, said: 1 };
  const hasUnread = (rows: LearningConversationEntry[]) =>
    hasUnreadOpeningText(rows, toldConversation(rows, progress));
  expect(hasUnread([opening])).toBe(false);
  const tail = text('second', 'You can also refine it together.');
  const longer = { ...opening, parts: [...opening.parts, tail] };
  expect(hasUnread([longer])).toBe(true);
  expect(hasUnread([{ ...longer, currentStage: undefined }])).toBe(false);
  expect(hasUnread([{ ...longer, stageOpening: undefined }])).toBe(false);
  expect(hasUnread([opening, { ...opening, id: 'recovered', parts: [tail] }])).toBe(true);
});

it('tells a reply as the conversation stream lists it', () => {
  const steps = narrationSteps(
    entry([
      text('a', 'Start with the overview.'),
      read('b'),
      board('c', ['title']),
      board('d', ['table']),
      text('e', 'Compare the **two paths** in the [file](#pbl-file=a.ts).'),
      point('f'),
      text('g', 'Look at this line.'),
      board('h', ['note']),
      text('q', 'Which step would you try first?', { canonical: true }),
    ]),
  );
  expect(steps.map((step) => step.kind)).toEqual([
    'say',
    'tool',
    'board',
    'board',
    'say',
    'point',
    'say',
    'board',
    'say',
  ]);
  expect(steps[4]).toMatchObject({ text: 'Compare the two paths in the file.' });
  // Parts locate each step in the current transcript; their IDs follow it across snapshots.
  expect(steps.map((step) => step.part)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
  // The pointer is held through the sentence after it and leaves when the board is written.
  expect(pointerAt(steps, 4)).toBeUndefined();
  expect(pointerAt(steps, 6)).toMatchObject({ id: 'f' });
  expect(pointerAt(steps, 7)).toBeUndefined();
});

it('keeps a displaced live draft visible and reveals the retry only when its turn comes', () => {
  const source = {
    ...entry([text('receipt', 'Only the formal answer remains.')]),
    id: 'pbl-role-a:1',
    inputId: 6,
  };
  const retry = { ...source, id: 'pbl-role-a:2' };
  const another = { ...source, id: 'pbl-role-b:1' };
  const conversation = [source, retry, another];
  const [heard, held, differentSession] = toldConversation(conversation, {
    id: source.id,
    part: -1,
    said: 1,
    displaced: 'Still speaking.',
  });
  expect(heard.parts).toMatchObject([{ kind: 'text', text: 'Still speaking.' }]);
  expect(held.parts).toEqual([]);
  expect(differentSession).toBe(another);
  expect(toldConversation(conversation, null)).toBe(conversation);
});

it('shows the conversation only as far as it has been told', () => {
  const thinking = { kind: 'thinking', id: 't', text: '…' } as Part;
  const reply = entry([
    thinking,
    text('a', 'Read **both**.'),
    board('c', ['title']),
    text('e', 'The table compares two paths.'),
  ]);
  const earlier = { ...entry([text('x', 'Earlier reply.')]), id: 'earlier' };
  const conversation = [earlier, reply];
  // Nothing is being told: the conversation is as the stream has it.
  expect(toldConversation(conversation, null)).toBe(conversation);
  // Half way through the first piece of text: nothing after the playhead is there yet, and
  // the text keeps its own marks rather than the plain words that are read out.
  const [before, half] = toldConversation(conversation, { id: 'r', part: 1, said: 0.5 });
  expect(before).toBe(earlier);
  expect(half.parts.map((part) => part.id)).toEqual(['t', 'a']);
  expect(half.parts[1]).toMatchObject({
    text: 'Read **both**.'.slice(0, 7),
    streaming: true,
  });
  // On a tool call: everything up to it, the text before it whole.
  const [, onBoard] = toldConversation(conversation, { id: 'r', part: 2, said: 0 });
  expect(onBoard.parts.map((part) => part.id)).toEqual(['t', 'a', 'c']);
  expect(onBoard.parts[1]).toBe(reply.parts[1]);
  // Before anything has been told the reply is there with nothing said.
  const [, unsaid] = toldConversation(conversation, { id: 'r', part: -1, said: 0 });
  expect(unsaid.parts).toEqual([]);
});

it('reveals consecutive cards only up to the next unread speech or action', () => {
  const first = { kind: 'thinking', id: 'first', text: '#', streaming: true } as const;
  const next = {
    kind: 'thinking',
    id: 'next',
    text: 'A',
  } as const;
  const reply = entry([
    first,
    next,
    text('a', 'Wait.'),
    { ...first, id: 'second' },
    board('draw', ['item']),
    { ...first, id: 'third' },
  ]);
  const start = { replyId: reply.id, partId: null };
  const through = withAdjacentThinking(reply, start);
  expect(through).toEqual({ replyId: reply.id, partId: 'next', offset: 1 });
  expect(visibleThroughCursor(reply, through, true).parts).toMatchObject([
    first,
    { ...next, streaming: false },
  ]);
  expect(
    visibleThroughCursor(reply, { replyId: reply.id, partId: 'first', offset: 1 }).parts[0],
  ).toMatchObject({ streaming: false });
  for (const cursor of [
    { ...start, partId: 'missing' },
    { ...start, partId: 'a', offset: 4 },
    { ...start, replyId: 'other' },
  ])
    expect(withAdjacentThinking(reply, cursor)).toBe(cursor);
  expect(withAdjacentThinking(reply, { ...start, partId: 'a', offset: 5 }).partId).toBe('second');
  const draw = { ...start, partId: 'draw' };
  expect(withAdjacentThinking(reply, draw).partId).toBe('third');
  const tool = reply.parts[4]!;
  if (tool.kind !== 'tool') throw new Error('Expected board tool');
  tool.status = 'running';
  expect(withAdjacentThinking(reply, draw)).toBe(draw);
  expect(narrationSteps(reply).map((step) => step.id)).toEqual(['a', 'draw']);
});

it('skips blank separators between cards without crossing pending board calls', () => {
  const first = { kind: 'thinking', id: 'first', text: 'Read' } as const;
  const reply = entry([
    text('leading', '\n'),
    first,
    text('between', '  \n'),
    { ...first, id: 'second' },
    text('waiting', '\n', { afterBoardCalls: ['pending'] }),
    { ...first, id: 'last' },
  ]);
  reply.status = 'running';
  const cursor = withAdjacentThinking(reply, { replyId: reply.id, partId: null });
  expect(cursor).toEqual({ replyId: reply.id, partId: 'second', offset: 4 });
  expect(narrationSteps(reply)).toEqual([]);
});

it('reveals thinking across a blank separator once its board call has been shown', () => {
  const reply = entry([
    board('shown', ['item']),
    text('separator', '\n', { afterBoardCalls: ['shown'] }),
    { kind: 'thinking', id: 'next', text: 'New thought', streaming: true },
  ]);
  reply.status = 'running';
  const cursor = { replyId: reply.id, partId: 'shown' };
  expect(withAdjacentThinking(reply, cursor).partId).toBe('next');
  expect(narrationSteps(reply).map((step) => step.id)).toEqual(['shown']);
});

it('holds the clicked Markdown offset when the reply grows before the stop receipt arrives', () => {
  const markdown = 'Read **both**.';
  const reply = entry([text('body', markdown)]);
  const progress = { id: reply.id, part: 0, said: 0.5 };
  const cursor = replyDisplayCursor(reply, progress);
  expect(cursor).toEqual({ replyId: reply.id, partId: 'body', offset: 7 });
  const later = entry([text('body', markdown + ' Another sentence.'), board('table', ['item'])]);
  const [shown] = toldConversation([later], { ...progress, cursor });
  expect(shown.parts).toMatchObject([{ text: markdown.slice(0, 7) }]);
  expect(later.parts).toHaveLength(2);
  expect(visibleThroughCursor(later, { ...cursor, replyId: 'another-reply' })).toBe(later);
  expect(visibleThroughCursor(later, { ...cursor, partId: null }).parts).toEqual([]);
});

it('resumes unread prose in order without replaying a saved pointer or board', () => {
  const original = entry([
    text('first', 'First part. Unread ending.'),
    point('target'),
    board('table', ['item']),
    text('second', 'Another saved sentence.'),
    text('next', 'New sentence.'),
  ]);
  const resume = {
    ...original,
    continuationStart: 4,
    displayCursor: {
      replyId: original.id,
      partId: 'first',
      offset: 'First part. '.length,
    },
  };
  const steps = narrationSteps(resume);
  expect(continuationSteps(resume, steps).map((step) => step.kind === 'say' && step.text)).toEqual([
    'Unread ending.',
    'Another saved sentence.',
    'New sentence.',
  ]);
  expect(
    continuationSteps(
      { ...resume, displayCursor: { replyId: original.id, partId: 'table' } },
      steps,
    ).map((step) => step.id),
  ).toEqual(['second', 'next']);
  expect(
    continuationSteps({ ...resume, displayCursor: undefined }, steps).map((step) => step.id),
  ).toEqual(['next']);
});

it('keeps Markdown meaning when a saved reply resumes inside a link or before a command', () => {
  const markdown = '请读[这里](#pbl-file=src/a.ts)，然后在终端运行 **`sync_db`**。';
  const cut = (offset: number) => {
    const reply = {
      ...entry([text('first', markdown)]),
      continuationStart: 1,
      displayCursor: { replyId: 'r', partId: 'first', offset },
    };
    return continuationSteps(reply, narrationSteps(reply), { locale: 'zh-CN' });
  };
  expect(cut(markdown.indexOf('src/'))[0]).toMatchObject({ text: '，然后在终端运行 sync_db。' });
  expect(cut(markdown.indexOf('**'))[0]).toMatchObject({ text: 'sync_db。' });
});

it.each([
  ['A &amp; B, then read the ending.', 'then', 'then read the ending.'],
  [String.raw`A \*literal\*; continue.`, 'continue', 'continue.'],
  ['A &#38; B &#x1F642; C &NotEqualTilde; finish.', 'C', 'C ≂̸ finish.'],
  ['A &amp; B, continue.', 'amp;', '& B, continue.'],
  ['A &notAnEntity; B.', 'Entity;', 'Entity; B.'],
  [String.raw`A \*literal\*; continue.`, '*literal', '*literal*; continue.'],
  ['> A &amp; B\n> &gt; 3 表示大于三。', '&gt;', '> 3 表示大于三。'],
  ['> A &amp; B\n> \\> 3 表示大于三。', '\\>', '> 3 表示大于三。'],
  ['| 含义 |\n| --- |\n| A \\| B &amp; C |', 'B &amp;', 'B & C'],
  ['**A &amp; B**. Plain 🙂 ending.', 'Plain', 'Plain 🙂 ending.'],
  ['Plain 🙂 ending.', 'ending', 'ending.'],
  ['🙂 ends.', '\uDE42', '🙂 ends.'],
])('resumes the rendered text at the saved Markdown offset in %s', (markdown, marker, expected) => {
  const reply = {
    ...entry([text('first', markdown)]),
    continuationStart: 1,
    displayCursor: { replyId: 'r', partId: 'first', offset: markdown.indexOf(marker) },
  };
  expect(continuationSteps(reply, narrationSteps(reply))[0]).toMatchObject({ text: expected });
});

it('keeps what the role said between board calls beside the recorded closing', () => {
  const [kept] = deduplicateHandoffs([
    entry([
      text('a', 'Start with the overview.', { messageId: 1 }),
      board('c', ['title']),
      text('e', 'The table compares two paths.', { messageId: 2 }),
      text('question-1', 'Which step would you try first?', { canonical: true }),
    ]),
  ]);
  expect(kept.parts.filter((part) => part.kind === 'text').map((part) => part.id)).toEqual([
    'a',
    'e',
    'question-1',
  ]);
  // The spoken introduction stays before the board action; only the new question follows it.
  const [echoed] = deduplicateHandoffs([
    entry([
      text('a', 'Start with the overview.', { messageId: 1 }),
      board('c', ['title']),
      text('question-1', 'Start with the overview.\n\nWhich step would you try first?', {
        canonical: true,
      }),
    ]),
  ]);
  expect(
    narrationSteps(echoed).map((step) => (step.kind === 'say' ? step.text : step.kind)),
  ).toEqual(['Start with the overview.', 'board', 'Which step would you try first?']);
});

it('maps a reply onto bubbles: each piece of text with the tool calls that follow it', () => {
  const steps = narrationSteps(
    entry([
      read('r'),
      text('a', 'Start with the overview.'),
      board('c', ['title']),
      board('d', ['table']),
      text('e', 'The table compares two paths.'),
      point('f'),
      text('q', 'Which step would you try first?', { canonical: true }),
    ]),
  );
  const segments = narrationSegments(steps);
  // Tool calls made before any text open the reply as a segment with nothing said yet.
  expect(
    segments.map((segment) => [segment.say?.id, segment.tools.map((tool) => tool.id)]),
  ).toEqual([
    [undefined, ['r']],
    ['a', ['c', 'd']],
    ['e', ['f']],
    ['q', []],
  ]);
  expect(segments.map((segment) => [segment.from, segment.to])).toEqual([
    [0, 0],
    [1, 3],
    [4, 5],
    [6, 6],
  ]);
  // Whiteboard changes are written one at a time, in the order they were made.
  expect(boardWrites(steps)).toEqual([
    { index: 2, ids: ['title'], clear: false },
    { index: 3, ids: ['table'], clear: false },
  ]);
});

const firstPoint = point('first', { path: 'a.ts', line: 2, end: 4, pointer: 'spotlight' });
const secondPoint = point('next', { path: 'b.ts', line: 7, end: 9, pointer: 'spotlight' });
const firstLink = '[setup](#pbl-file=a.ts&line=2&end=4)';
const secondLink = '[work](#pbl-file=b.ts&line=7&end=9)';
const close = {
  kind: 'tool',
  id: 'close',
  name: 'wb_close',
  action: 'board',
  status: 'succeeded',
  display: { op: 'close', label: '', seq: null },
} as const;

it('voices each passage with its own previously issued cue, retaining the original transcript', () => {
  const words = `Inspect ${firstLink}.\n\nWhich step would you change?`;
  const reply = entry([
    firstPoint,
    read('read'),
    secondPoint,
    text('ask', words, { canonical: true }),
  ]);
  const steps = narrationSteps(reply);
  expect(steps.slice(3).map((s) => s.kind === 'say' && s.text)).toEqual([
    'Inspect setup.',
    'Which step would you change?',
  ]);
  expect(pointerAt(steps, 2)?.id).toBe('first');
  expect(pointerAt(steps, 3)?.id).toBe('first');
  const silent = entry([firstPoint, secondPoint]);
  expect(pointerAt(narrationSteps({ ...silent, status: 'running' }), 1)?.id).toBe('first');
  expect(pointerAt(narrationSteps(silent), 1)?.id).toBe('next');
  expect(pointerAt(steps, 4)?.id).toBe('next');
  for (const step of steps.slice(3)) {
    if (step.kind !== 'say' || !step.passage) throw new Error('Missing passage');
    const [partial] = toldConversation([reply], {
      id: reply.id,
      part: step.part,
      said: step.passage.to,
    });
    expect(partial.parts.at(-1)).toMatchObject({
      text: step === steps[3] ? words.split('\n')[0] : words,
    });
  }
  // A partial Markdown link must not be spoken, or change an already queued paragraph.
  const streamed = (body: string) =>
    narrationSteps(entry([firstPoint, secondPoint, text('live', body, { streaming: true })]));
  expect(streamed('Inspect [setup](#pbl').map((s) => s.kind)).toEqual(['point', 'point']);
  const prefix = streamed(`Inspect ${firstLink}.\n\nWh`);
  expect(prefix[2]).toMatchObject({ part: 2, text: 'Inspect setup.', streaming: false });
  expect(pointerAt(prefix, 2)?.id).toBe('first');
});

it('matches a cited subrange only to an unambiguous issued code cue', () => {
  const cue = (id: string, line: number, end: number) =>
    point(id, { path: 'PLAN.md', line, end, pointer: 'spotlight' });
  const first = cue('choice', 13, 19);
  const second = cue('steps', 35, 41);
  const paragraph = text(
    'explain',
    '[choice](PLAN.md#pbl-file=PLAN.md&line=13&end=18)\n\n[steps](PLAN.md#pbl-file=PLAN.md&line=35&end=41)',
  );
  const steps = narrationSteps(entry([first, second, paragraph]));
  expect(pointerAt(steps, 2)?.id).toBe('choice');
  expect(pointerAt(steps, 3)?.id).toBe('steps');
  const ambiguous = narrationSteps(entry([first, cue('overlap', 12, 18), second, paragraph]));
  expect(pointerAt(ambiguous, 3)).toBeUndefined();
});

it('adds one spoken next action after confirmed completion, never on failure, review or final recap', () => {
  const instruction = 'Click Enter discussion.';
  const complete = {
    kind: 'tool',
    id: 'done',
    action: 'complete',
    status: 'succeeded',
    readyForStudentConfirmation: true,
  } as const;
  const reply = entry([
    text('summary', 'Keep this explanation.'),
    { ...complete, id: 'try', status: 'failed' },
    complete,
    { ...complete, id: 'retry' },
  ]);
  const spoken = (e: LearningConversationEntry, next?: string) =>
    narrationSteps(e, next).flatMap((s) => (s.kind === 'say' ? [s.text] : []));
  const afterMention = { label: 'Enter discussion', confirmation: 'This step is complete.' };
  for (const closing of [
    'Click **Enter discussion**.',
    'Wait until you can click Enter discussion.',
    'Enter discussion later.\n\nFirst, compare both options.',
  ]) {
    expect(
      narrationSteps(entry([text('summary', closing), complete]), instruction, afterMention).at(-1),
    ).toMatchObject({ kind: 'say', text: afterMention.confirmation });
  }
  for (const closing of ['Let us discuss this.', 'Go on when you are ready.']) {
    expect(
      narrationSteps(entry([text('summary', closing), complete]), instruction, afterMention).at(-1),
    ).toMatchObject({ kind: 'say', text: instruction });
  }
  expect(spoken(reply, instruction)).toEqual(['Keep this explanation.', instruction]);
  expect(
    spoken(entry([{ ...complete, readyForStudentConfirmation: undefined }]), instruction),
  ).toEqual([]);
  expect(spoken(reply)).toEqual(['Keep this explanation.']);
  expect(spoken(entry([{ ...complete, projectCompleted: true }]), instruction)).toEqual([]);
  expect(spoken(entry([{ ...complete, action: 'read' }]), instruction)).toEqual([]);
});

it('acknowledges a silent successful completion once for its actual learner reply', () => {
  const learner: LearningConversationEntry = {
    ...entry([text('answer', 'Use the recorded value.')]),
    id: 'user-1',
    speaker: 'user',
  };
  const receipt = {
    kind: 'tool',
    id: 'receipt',
    action: 'complete',
    status: 'succeeded',
    readyForStudentConfirmation: true,
  } as const;
  const response = 'Thanks, we have what we need for this step.';
  const next = 'Continue to the next step.';
  const visible = (entries: LearningConversationEntry[]) => {
    const turn = deduplicateHandoffs(entries).at(-1)!;
    const spoken = acknowledgeSilentCompletion(narrationSteps(turn, next), response).flatMap((s) =>
      s.kind === 'say' ? [s.text] : [],
    );
    return {
      acknowledged: turn.parts.some((p) => p.kind === 'tool' && p.acknowledgeResponse),
      spoken,
    };
  };
  const silent = entry([{ kind: 'thinking', id: 'thinking', text: 'Internal evidence.' }, receipt]);
  expect(visible([learner, silent])).toEqual({
    acknowledged: true,
    spoken: [response + ' ' + next],
  });
  expect(
    visible([
      learner,
      entry([{ ...receipt, readyForStudentConfirmation: false, projectCompleted: true }]),
    ]),
  ).toEqual({ acknowledged: true, spoken: [response] });
  expect(visible([learner, entry([{ ...receipt, status: 'failed' }])])).toEqual({
    acknowledged: false,
    spoken: [],
  });
  expect(visible([learner, entry([text('authored', 'You found the source.'), receipt])])).toEqual({
    acknowledged: false,
    spoken: ['You found the source.', next],
  });
  // A page starting mid-turn is inconclusive. A prior attempt can already own the response.
  expect(visible([silent])).toEqual({ acknowledged: false, spoken: [next] });
  expect(visible([learner, entry([text('previous', 'You found the source.')]), silent])).toEqual({
    acknowledged: false,
    spoken: [next],
  });
});

it('never navigates from a file link alone and avoids guessing between competing ranges', () => {
  const during = (parts: Part[], words: string) => {
    const steps = narrationSteps(entry([...parts, text('speech', words)]));
    return pointerAt(steps, steps.length - 1)?.id;
  };
  expect(during([], firstLink)).toBeUndefined();
  expect(during([firstPoint, secondPoint], `${firstLink} and ${secondLink}`)).toBeUndefined();
  expect(during([firstPoint, secondPoint], `\`${firstLink}\``)).toBe('next');
  expect(during([firstPoint, secondPoint], '[a file](#pbl-file=z.ts&line=2)')).toBeUndefined();
  expect(during([firstPoint, board('note', ['item']), secondPoint], firstLink)).toBe('next');
  expect(
    during([firstPoint, point('preview', { selector: '.item', pointer: 'laser' })], firstLink),
  ).toBe('preview');
});

it('matches each text part or list item to its own issued location', () => {
  const a = `Read ${firstLink}.`;
  const b = `Check ${secondLink}.`;
  for (const parts of [
    [text('a', a), read('file'), text('b', b)],
    [text('list', `1. ${a}\n2. ${b}`)],
    [text('list', `- ${a}\n- ${b}`)],
  ]) {
    const steps = narrationSteps(entry([firstPoint, secondPoint, ...parts]));
    expect(
      steps.flatMap((s, i) => (s.kind === 'say' ? [[s.text, pointerAt(steps, i)?.id]] : [])),
    ).toEqual([
      [expect.stringContaining('Read setup.'), 'first'],
      [expect.stringContaining('Check work.'), 'next'],
    ]);
  }
});

it('only queues complete list items and maps them back to the original transcript', () => {
  const lead = `1. Read ${firstLink}.`;
  const tail = `2. Check ${secondLink}.`;
  const partial = narrationSteps(
    entry([firstPoint, secondPoint, text('list', `${lead}\n2. Check [wo`, { streaming: true })]),
  );
  const reply = entry([firstPoint, secondPoint, text('list', `${lead}\n${tail}`)]);
  const steps = narrationSteps(reply);
  expect(partial.length).toBe(3);
  expect(steps.length).toBe(4);
  expect(partial[2]).toMatchObject({ id: steps[2].id, text: '1. Read setup.' });
  for (const [index, prefix] of [
    [2, lead],
    [3, `${lead}\n${tail}`],
  ] as const) {
    const step = steps[index];
    if (step.kind !== 'say' || !step.passage) throw Error('Expected a passage');
    const [shown] = toldConversation([reply], {
      id: reply.id,
      part: step.part,
      said: step.passage.to,
    });
    expect(shown.parts.at(-1)).toMatchObject({ text: prefix });
  }
});

it('retires the previous explanation when a new point or board action takes over', () => {
  const steps = (parts: Part[]) =>
    narrationSteps(
      entry([
        firstPoint,
        secondPoint,
        text('first words', firstLink),
        ...parts,
        text('after', firstLink),
      ]),
    );
  for (const [parts, id] of [
    [[point('third', { path: 'c.ts', line: 1 })], 'third'],
    [[board('draw', ['one'])], undefined],
    [[point('app', { selector: '.app' })], 'app'],
    [[close, text('unissued', '[missing](#pbl-file=c.ts&line=1)')], 'first'],
  ] as const) {
    const result = steps([...parts]);
    expect(pointerAt(result, result.length - 1)?.id).toBe(id);
    if (id === 'first') expect(pointerAt(result, result.length - 2)).toBeUndefined();
  }
});

it('keeps the active code cue through board close and clears it for a real board action', () => {
  const steps = (parts: Part[]) => narrationSteps(entry(parts));
  const code = steps([
    firstPoint,
    close,
    read('review'),
    text('ask', 'Which line receives the answer?'),
  ]);
  expect(pointerAt(code, 3)?.id).toBe('first');
  expect(boardAt(code, 3)?.show).toBe(false);
  expect(pointerAt(steps([close]), 0)).toBeUndefined();
  expect(pointerAt(steps([firstPoint, board('draw', ['item']), close]), 2)).toBeUndefined();
  expect(
    pointerAt(
      steps([
        firstPoint,
        { ...close, name: 'wb_open', display: { op: 'open', label: '', seq: null } },
      ]),
      1,
    ),
  ).toBeUndefined();
  expect(pointerAt(steps([firstPoint, { ...close, status: 'failed' }]), 1)?.id).toBe('first');
  expect(
    pointerAt(steps([point('preview', { selector: '.item', pointer: 'laser' }), close]), 1),
  ).toBeUndefined();
});

it('reveals a file hint and its entire review question as a Markdown link arrives in chunks', () => {
  const prefix = 'Read ';
  const link = '[PLAN.md](#pbl-file=PLAN.md&line=12)';
  const question = ' before answering. Which step will you change?';
  let delivered = '';
  const source = prefix + link + question;
  for (let end = 1; end <= source.length; end++) {
    const steps = narrationSteps(
      entry([text('reply', source.slice(0, end), { streaming: end < source.length })]),
    );
    const words = steps[0]?.kind === 'say' ? steps[0].text : '';
    expect(words.startsWith(delivered)).toBe(true);
    expect(words).not.toContain('#pbl-file');
    delivered = words;
  }
  expect(delivered).toBe(prefix + 'PLAN.md' + question);
  const literal = narrationSteps(entry([text('reply', 'Inspect array[0]')]));
  expect(literal[0]).toMatchObject({ text: 'Inspect array[0]' });
});

it('retains literal brackets on seal and never reopens a link inside a finished destination', () => {
  for (const source of [
    'Inspect array[0]',
    'Review an unfinished [reference',
    'Great! Inspect ![diagram](guide.png) then choose.',
    'Read [sample](#pbl-file=src/[id].ts&line=2), then [notes](#pbl-file=b.md).',
  ]) {
    let revealed = '';
    for (let end = 1; end <= source.length; end++) {
      const next = spokenText(source.slice(0, end), end < source.length);
      expect(next.startsWith(revealed)).toBe(true);
      revealed = next;
    }
    expect(revealed).toBe(spokenText(source));
  }
});

it('synthesizes code literally, links by label, and diagrams by their accessible text', () => {
  const markdown = [
    'Call `format_greeting(names[0], n > 0)` in the **example**, or return to the [current task](#task).',
    '3. Inspect `a | b`.\n4. Call choose_name.',
    '```mermaid\nflowchart TD\naccDescr: Two steps.\nA --> B\n```',
  ].join('\n\n');
  expect(synthesisText(markdown)).toBe(
    'Call format_greeting(names[0], n > 0) in the example, or return to the current task.\n\n' +
      '3. Inspect a | b.\n4. Call choose_name.\n\nTwo steps.',
  );
});

it('restores a previously spoken receipt without queuing it when the source page is absent', () => {
  const words = 'Read [the plan](#pbl-file=PLAN.md). Which branch?';
  const source = text('message-1', words, { spokenAt: 5 });
  const receipt = text('question-2-review', words, { spokenAt: 5 });
  const snapshot = entry([text('other', 'Earlier hint.'), receipt]);
  expect(narrationSteps(snapshot).map((step) => step.id)).toEqual(['other']);
  expect(recoveredReviewSpeech(snapshot)?.text).toBe('Read the plan. Which branch?');
  expect(recoveredReviewSpeech({ ...snapshot, status: undefined })?.text).toBe(
    'Read the plan. Which branch?',
  );
  expect(recoveredReviewSpeech(entry([receipt, source]))).toBeUndefined();
  expect(narrationSteps(entry([source])).map((step) => step.kind)).toEqual(['say']);
  expect(
    narrationSteps(entry([text('question-tool-only', words)])).map((step) => step.kind),
  ).toEqual(['say']);
});

it('voices the rest of a legacy receipt after the source has played', () => {
  expect(unspokenReceipt('浏览器发送问题。请打开 PLAN.md 第七行。', ['浏览器发送问题。'])).toBe(
    '请打开 PLAN.md 第七行。',
  );
  expect(unspokenReceipt('First. Second. A new direction.', ['First.', 'Second.'])).toBe(
    'A new direction.',
  );
  expect(unspokenReceipt('First. New direction.', ['First. Old direction.'])).toBe(
    'New direction.',
  );
  expect(unspokenReceipt('First.', ['First.'])).toBe('');
  expect(unspokenReceipt('42 records returned.', ['4'])).toBe('42 records returned.');
  expect(unspokenReceipt('Open main.ts.', ['Open main.'])).toBe('Open main.ts.');
  expect(
    unspokenReceipt('Open the shell. Run `echo "A. C"`.', ['Open the shell. Run `echo "A. B"`.']),
  ).toBe('Run `echo "A. C"`.');
});

// A reply under the host-driven protocol: the tutor's own text and the tools that do real
// work, with no tool that registers what was said or completes the step.
const cue = (id: string, options: unknown, status = 'succeeded') =>
  ({ kind: 'tool', id, action: 'tool', name: 'cue_user', status, args: { options } }) as Part;
const write = (id: string) =>
  ({ kind: 'tool', id, action: 'write', name: 'write_file', status: 'succeeded' }) as Part;

it('tells a reply of text and content tools, and adds nothing at its end', () => {
  const instruction = 'Click Enter discussion.';
  const afterMention = { label: 'Enter discussion', confirmation: 'This step is complete.' };
  const reply = entry([
    { kind: 'thinking', id: 't', text: 'Start from the goal.' } as Part,
    text('a', 'First, look at what this step does.', { messageId: 4, spokenAt: 40 }),
    board('b', ['goal']),
    text('c', 'Then find the corresponding line in the code.', { messageId: 7, spokenAt: 70 }),
    read('d'),
    point('e'),
    // The tutor may name the exit button; saying so completes nothing.
    text('f', 'This line adds the name to the greeting. When ready, select **Enter discussion**.', {
      messageId: 13,
      spokenAt: 130,
      reviewStop: true,
    }),
  ]);
  const steps = narrationSteps(reply, instruction, afterMention);
  expect(steps.map((step) => step.kind)).toEqual(['say', 'board', 'say', 'tool', 'point', 'say']);
  // Thinking keeps its place among the parts and is never told.
  expect(steps.map((step) => step.part)).toEqual([1, 2, 3, 4, 5, 6]);
  expect(steps.at(-1)).toMatchObject({
    kind: 'say',
    id: 'f',
    text: 'This line adds the name to the greeting. When ready, select Enter discussion.',
  });
  expect(pointerAt(steps, 5)).toMatchObject({ id: 'e' });
  // With no completed step in the reply, the next-step sentence has nowhere to go.
  expect(narrationSteps(reply)).toEqual(steps);
  expect(steps.some((step) => step.id.endsWith(':continue'))).toBe(false);
  expect(acknowledgeSilentCompletion(steps, 'Thanks, noted.')).toBe(steps);
  // The bubble rests on the reply itself: there is no recorded question to restore.
  expect(recoveredReviewSpeech(reply)).toBeUndefined();
});

it('leaves a reply of text and content tools as it is when history is folded', () => {
  const learner: LearningConversationEntry = {
    id: 'user-1',
    speaker: 'user',
    inputId: 1,
    parts: [text('1', 'I am ready.')],
  };
  const reply = entry([
    text('a', 'First, the goal.', { messageId: 4 }),
    board('b', ['goal']),
    // Saying the same sentence twice in one reply is the tutor's choice, not an echo to fold.
    text('c', 'First, the goal.', { messageId: 7 }),
    write('w'),
    text('d', 'The plan is in PLAN.md.', { messageId: 9, reviewStop: true }),
  ]);
  const [, folded] = deduplicateHandoffs([learner, reply]);
  expect(folded.parts.map((part) => part.id)).toEqual(['a', 'b', 'c', 'w', 'd']);
  expect(folded.restingHandoff).toBeUndefined();
  for (const part of folded.parts)
    if (part.kind === 'tool') {
      expect(part.recovered).toBe(false);
      expect(part).not.toHaveProperty('acknowledgeResponse');
    }
  expect(
    narrationSteps(folded, 'Click Enter discussion.').map((step) =>
      step.kind === 'say' ? step.text : step.kind,
    ),
  ).toEqual(['First, the goal.', 'board', 'First, the goal.', 'tool', 'The plan is in PLAN.md.']);
});

it('shows offered replies as the last tool of the bubble they close', () => {
  const steps = narrationSteps(
    entry([
      text('a', 'There are two ways to build the greeting.'),
      board('b', ['options']),
      text('c', 'Which would you try first?'),
      cue('q', ['Formatted string', 'Concatenation']),
    ]),
  );
  expect(steps.map((step) => step.kind)).toEqual(['say', 'board', 'say', 'tool']);
  expect(
    narrationSegments(steps).map((segment) => [
      segment.say?.id,
      segment.tools.map((tool) => tool.id),
    ]),
  ).toEqual([
    ['a', ['b']],
    ['c', ['q']],
  ]);
  // Offering replies is not a board change and holds no pointer.
  expect(boardWrites(steps)).toEqual([{ index: 1, ids: ['options'], clear: false }]);
  expect(pointerAt(steps, 3)).toBeUndefined();
});

it('offers the replies a reply ended with only while it is the latest thing said', () => {
  const options = ['Formatted string', 'Concatenation'];
  const reply = entry([text('a', 'Which would you try first?'), cue('q', options)]);
  const learner: LearningConversationEntry = {
    id: 'user-2',
    speaker: 'user',
    parts: [text('u', 'Formatted string')],
  };
  expect(suggestedReplies([reply])).toEqual(options);
  expect(suggestedReplies([])).toEqual([]);
  // Once the learner has answered, or the tutor has said more, the offer is over.
  expect(suggestedReplies([reply, learner])).toEqual([]);
  expect(
    suggestedReplies([reply, { ...entry([text('b', 'One more thing.')]), id: 'later' }]),
  ).toEqual([]);
  // Nothing is offered from a reply that is still being produced or did not finish.
  for (const status of ['running', 'failed', 'cancelled', 'interrupted'] as const)
    expect(suggestedReplies([{ ...reply, status }])).toEqual([]);
});

it('reads offered replies as short labels, at most four, from the last offer that succeeded', () => {
  const offered = (options: unknown, status?: string) =>
    suggestedReplies([entry([text('a', 'Which one?'), cue('q', options, status)])]);
  expect(offered([' Yes ', '', '  ', 'No', 3, null])).toEqual(['Yes', 'No']);
  expect(offered(['1', '2', '3', '4', '5'])).toEqual(['1', '2', '3', '4']);
  expect(offered('Yes')).toEqual([]);
  expect(offered(undefined)).toEqual([]);
  expect(offered(['Yes', 'No'], 'failed')).toEqual([]);
  expect(
    suggestedReplies([
      entry([cue('first', ['A', 'B']), text('a', 'Or rather:'), cue('second', ['C', 'D'])]),
    ]),
  ).toEqual(['C', 'D']);
  expect(
    suggestedReplies([
      entry([
        cue('first', ['A', 'B']),
        text('a', 'Or rather:'),
        cue('second', ['C', 'D'], 'failed'),
      ]),
    ]),
  ).toEqual(['A', 'B']);
});

it('reads a diagram takeaway as it arrives, without voicing its notation or a partial fence label', () => {
  const source = [
    'How a task is saved.',
    '',
    '```mermaid',
    'flowchart TD',
    'accDescr: The draft becomes a saved task.',
    'A[Draft] --> B[Saved]',
    '```',
    '',
    'Try it.',
  ].join('\n');
  let previous = '';
  for (let i = 1; i <= source.length; i++) {
    const next = spokenText(source.slice(0, i), i < source.length);
    expect(next.startsWith(previous), JSON.stringify([previous, next])).toBe(true);
    previous = next;
  }
  expect(previous).toBe('How a task is saved.\n\nThe draft becomes a saved task.\n\nTry it.');
  expect(spokenText('````markdown\n```mermaid\nflowchart TD\n```\n````')).toContain('flowchart TD');
});
