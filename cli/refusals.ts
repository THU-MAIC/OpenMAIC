/** What the user is told when the runtime refuses a request, and what to do next. */
import type { RuntimeApiError } from '../runtime/contract/generated/sdk';

import { plain } from './output';

/** What a command works on. */
export type Resource =
  | 'generation'
  | 'course'
  | 'folder'
  | 'session'
  | 'study'
  | 'material'
  | 'export'
  | 'model-setting'
  | 'skill'
  | 'profile';

export const LIST_COMMAND: Record<Resource, string> = {
  generation: 'openmaic runs list',
  course: 'openmaic courses list',
  folder: 'openmaic folders list',
  session: 'openmaic sessions list',
  study: 'openmaic studies show <id>',
  material: 'openmaic materials list',
  'model-setting': 'openmaic models list',
  skill: 'openmaic skills list',
  profile: 'openmaic profile show',
  export: 'openmaic courses list',
};

type Explanation = readonly [problem: string, nextStep?: string];

const NO_MATERIAL: Explanation = [
  'There is no such material in this library',
  `See the ids with: ${LIST_COMMAND.material}`,
];

const NO_COURSE: Explanation = [
  'There is no such course in this library',
  `See the ids with: ${LIST_COMMAND.course}`,
];

const EXPORT_FAILED: Explanation = [
  'The course could not be exported',
  'Try again. If it keeps failing, the log of the runtime says why.',
];

const NOT_FOUND: Record<Resource, Explanation> = {
  generation: ['There is no such generation'],
  course: [
    'There is no such course in this library',
    `See the ids with: ${LIST_COMMAND.course} (one marked read-only cannot be changed)`,
  ],
  folder: ['There is no such folder in this library', `See the ids with: ${LIST_COMMAND.folder}`],
  study: ['This study or its course is unavailable to this owner'],
  session: ['There is no such conversation', `See the ids with: ${LIST_COMMAND.session}`],
  material: NO_MATERIAL,
  'model-setting': ['There are no such settings'],
  skill: ['There is no such skill', `See the skills with: ${LIST_COMMAND.skill}`],
  profile: [
    'This installation keeps the profile in each browser',
    'Change it there: several people share this installation as one user.',
  ],
  export: NO_COURSE,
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
  COURSE_NOT_FOUND: NO_COURSE,
  ACTIVE_EXPORT_LIMIT: [
    'Another course of this library is still being exported',
    'Try again when that is over.',
  ],
  EXPORT_QUEUE_FULL: [
    'The runtime has too many exports to make already',
    'Try again in a few minutes.',
  ],
  EXPORT_TOO_LARGE: [
    'The course is too large to export',
    'A course package can have up to 1 GB, with up to 200 MB for each image, audio or video. ' +
      'The slides of a PowerPoint file can have up to 400 MB of media. ' +
      'An offline page is smaller without --narration.',
  ],
  EXPORT_EMPTY: ['The course has nothing to put into a file of this format'],
  EXPORT_PROJECT_UNAVAILABLE: [
    'A project in this course is no longer available, so the course cannot be exported',
  ],
  EXPORT_FAILED,
  MATERIAL_NOT_FOUND: NO_MATERIAL,
  MATERIAL_QUOTA_EXCEEDED: [
    'This library has as many materials as it can hold',
    'Delete one first: openmaic materials delete <id>',
  ],
  SKILL_DUPLICATE: [
    'You already have a skill with this name, and it is not overwritten',
    'Remove that one first: openmaic skills remove <name>',
  ],
  SKILL_LIMIT_REACHED: [
    'You have as many skills as the runtime keeps for one owner',
    'Remove one first: openmaic skills remove <name>',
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
  START_CHECK_FAILED: [
    'The runtime could not check whether this course may be started, so nothing was started',
    'Start it again. If it keeps failing, the log of the runtime says why.',
  ],
  UPLOAD_CHECK_FAILED: [
    'The runtime could not check whether this file may be uploaded, so nothing was uploaded',
    'Upload it again. If it keeps failing, the log of the runtime says why.',
  ],
  SLOT_LOCKED: [
    'The deployment fixed this slot, so it was not changed',
    `See what is locked with: ${LIST_COMMAND['model-setting']}`,
  ],
  UNKNOWN_SLOT: ['There is no such slot', `See them with: ${LIST_COMMAND['model-setting']}`],
  CONFLICT: [
    'The profile was changed somewhere else at the same moment, so nothing was saved',
    'Run the command again.',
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

/** A name the contract itself does not allow: the runtime says only which field it is. */
const NAME_NOT_ALLOWED: Partial<Record<Resource, Explanation>> = {
  course: ['The course name is too long', 'It may have up to 120 characters.'],
  folder: FOLDER_NAME_TOO_LONG,
  session: ['The title is too long', 'It may have up to 120 characters.'],
  material: ['The name is too long', 'It may have up to 255 characters.'],
  profile: ['The nickname or the bio is too long', 'Each may have up to 2,000 characters.'],
};

function explanation({ code, message }: RuntimeApiError, resource: Resource): Explanation {
  if (code === 'NOT_FOUND') return NOT_FOUND[resource];
  if (code === 'CONFLICT' && resource === 'model-setting') {
    return ['The settings were changed elsewhere meanwhile, so nothing was changed', 'Try again.'];
  }
  const known = Object.hasOwn(EXPLANATIONS, code)
    ? EXPLANATIONS[code]
    : code === 'INVALID_REQUEST' && / at \/(name|title|nickname|bio)$/.test(message)
      ? NAME_NOT_ALLOWED[resource]
      : undefined;
  return known ?? ['The runtime refused this', `Details: ${plain(message)}`];
}

const text = ([problem, nextStep]: Explanation, code: string) =>
  `${problem} (${plain(code)})${nextStep ? `\n${nextStep}` : ''}`;

export const refusalText = (error: RuntimeApiError, resource: Resource): string =>
  text(explanation(error, resource), error.code);

/** What the user is told about an export that failed. */
export const exportProblem = (code = 'EXPORT_FAILED'): string =>
  text(Object.hasOwn(EXPLANATIONS, code) ? EXPLANATIONS[code]! : EXPORT_FAILED, code);
