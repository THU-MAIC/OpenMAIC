/** What the user is told when the runtime refuses a request, and what to do next. */
import type { RuntimeApiError } from '../runtime/contract/generated/sdk';

import { plain } from './output';

/** What a command works on. */
export type Resource =
  | 'generation'
  | 'course'
  | 'folder'
  | 'session'
  | 'material'
  | 'classroom-chat';

/** A classroom chat has none: the contract does not list them. */
export const LIST_COMMAND: Record<Exclude<Resource, 'classroom-chat'>, string> = {
  generation: 'openmaic runs list',
  course: 'openmaic courses list',
  folder: 'openmaic folders list',
  session: 'openmaic sessions list',
  material: 'openmaic materials list',
};

type Explanation = readonly [problem: string, nextStep?: string];

const NO_MATERIAL: Explanation = [
  'There is no such material in this library',
  `See the ids with: ${LIST_COMMAND.material}`,
];

const NOT_FOUND: Record<Resource, Explanation> = {
  generation: ['There is no such generation'],
  course: [
    'There is no such course in this library',
    `See the ids with: ${LIST_COMMAND.course} (one marked read-only cannot be changed)`,
  ],
  folder: ['There is no such folder in this library', `See the ids with: ${LIST_COMMAND.folder}`],
  session: ['There is no such conversation', `See the ids with: ${LIST_COMMAND.session}`],
  material: NO_MATERIAL,
  'classroom-chat': [
    'The course is not in this library any more',
    `See the ids with: ${LIST_COMMAND.course}`,
  ],
};

const FOLDER_NAME_TOO_LONG: Explanation = [
  'The folder name is too long',
  'It may take 40 columns: 40 Latin letters, or 20 Chinese characters.',
];

const EXPLANATIONS: Record<string, Explanation> = {
  COURSE_GENERATING: [
    'The course is still being generated, so it cannot be changed yet',
    `Try again when its generation is over. See how far it is with: ${LIST_COMMAND.generation}`,
  ],
  COURSE_VERSION_UNSUPPORTED: [
    'The course was written by a newer version of OpenMAIC',
    'Update OpenMAIC and restart the runtime, then try again.',
  ],
  FOLDER_NOT_FOUND: [
    'There is no such folder, so the course was not moved',
    `See the ids with: ${LIST_COMMAND.folder}`,
  ],
  FOLDER_NAME_DUPLICATE: [
    'There is already a folder with this name; upper and lower case count as the same',
    `Choose another name. See the folders with: ${LIST_COMMAND.folder}`,
  ],
  FOLDER_NAME_EMPTY: ['The folder name is empty', 'Give it at least one visible character.'],
  FOLDER_NAME_TOO_LONG,
  FOLDER_LIMIT_REACHED: [
    'This library has as many folders as it can hold',
    'Delete one first: openmaic folders delete <id>. Its courses stay in the library.',
  ],
  COURSE_NOT_FOUND: [
    'There is no such course in this library',
    `See the ids with: ${LIST_COMMAND.course}`,
  ],
  MATERIAL_NOT_FOUND: NO_MATERIAL,
  MATERIAL_QUOTA_EXCEEDED: [
    'This library has as many materials as it can hold',
    'Delete one first: openmaic materials delete <id>',
  ],
  SESSION_NOT_ACTIVE: ['The agent is not working on this conversation: there is nothing to stop'],
  QUESTION_CLOSED: [
    'There is no such open question: it was answered already, or never asked',
    'See what the agent asks now with: openmaic sessions show <id>',
  ],
  TURN_CHECK_FAILED: [
    'The runtime could not check whether this message may be sent, so nothing was sent',
    'Send it again. If it keeps failing, the log of the runtime says why.',
  ],
  OWNER_RETIRED: [
    'This anonymous identity was merged into an account, which has its work now',
    'Nothing more can be done as this identity. Continue signed in to that account.',
  ],
  OWNER_BUSY: [
    'Another change to this library is in progress, so nothing was changed',
    'Try again in a few seconds.',
  ],
};

/** Codes that say something else of a question to the classroom than of other work. */
const CLASSROOM_EXPLANATIONS: Record<string, Explanation> = {
  RUN_STATE_CONFLICT: [
    'The course changed while the question was being sent, so it is not answered',
    'Ask it again.',
  ],
  ACTIVE_RUN_LIMIT: [
    'The classroom is busy: it gives as many answers as it can at once, so the question was not asked',
    'Ask it again when one of them is done.',
  ],
  RUNTIME_UNAVAILABLE: [
    'The classroom cannot answer now',
    'Check that a model is set up for it. The log of the runtime says what is wrong.',
  ],
};

/** A name the contract itself does not allow: the runtime says only which field it is. */
const NAME_NOT_ALLOWED: Partial<Record<Resource, Explanation>> = {
  course: ['The course name is too long', 'It may have up to 120 characters.'],
  folder: FOLDER_NAME_TOO_LONG,
  session: ['The title is too long', 'It may have up to 120 characters.'],
  material: ['The name is too long', 'It may have up to 255 characters.'],
};

function explanation({ code, message }: RuntimeApiError, resource: Resource): Explanation {
  if (code === 'NOT_FOUND') return NOT_FOUND[resource];
  if (resource === 'classroom-chat' && Object.hasOwn(CLASSROOM_EXPLANATIONS, code)) {
    return CLASSROOM_EXPLANATIONS[code]!;
  }
  const known = Object.hasOwn(EXPLANATIONS, code)
    ? EXPLANATIONS[code]
    : code === 'INVALID_REQUEST' && / at \/(name|title)$/.test(message)
      ? NAME_NOT_ALLOWED[resource]
      : undefined;
  return known ?? [plain(message)];
}

export function refusalText(error: RuntimeApiError, resource: Resource): string {
  const [problem, nextStep] = explanation(error, resource);
  return `${problem} (${plain(error.code)})${nextStep ? `\n${nextStep}` : ''}`;
}
