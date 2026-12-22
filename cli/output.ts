/**
 * What the CLI prints. Results go to stdout: text for people, or with
 * `--json` one JSON value per line and nothing else. Everything said about
 * the work (progress of the connection, next steps, errors) goes to stderr.
 */
import type {
  GenerationEvent,
  GenerationListItem,
  GenerationSnapshot,
  GenerationState,
} from '../runtime/contract/generated/sdk';

import { fitted } from './text-width';

export interface Writer {
  write(text: string): unknown;
}

export class Output {
  constructor(
    private readonly stdout: Writer,
    private readonly stderr: Writer,
    readonly json: boolean,
  ) {}

  result(value: unknown, text: string): void {
    this.stdout.write(`${this.json ? JSON.stringify(value) : text}\n`);
  }

  notice(text: string): void {
    this.stderr.write(`${text}\n`);
  }
}

/** Text a model, a user or a provider wrote: on one line, without terminal control codes. */
export function plain(text: unknown): string {
  return String(text ?? '')
    .replace(/[\p{Cc}\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]+/gu, ' ')
    .trim();
}

/** The same, cut to `max` columns of the terminal. */
export const shortened = (text: string, max: number): string => fitted(plain(text), max);

const STATES: Record<GenerationState, string> = {
  preparing: 'preparing',
  outlining: 'writing the outline',
  awaiting_outline_confirmation: 'waiting for the outline to be confirmed',
  generating: 'generating the scenes',
  paused: 'paused',
  completed: 'completed',
  ended: 'ended',
};
const stateText = (state: unknown) => STATES[state as GenerationState] ?? plain(state);

const titleOf = ({ outline, input }: GenerationListItem) =>
  outline?.courseTitle ?? input.requirement;

/** One line for each event of a generation. */
export function eventText({ seq, type, data }: GenerationEvent): string {
  return `${String(seq).padStart(4)}  ${eventDescription(type, data)}`;
}

function eventDescription(type: GenerationEvent['type'], data: GenerationEvent['data']): string {
  const step = plain(data.step);
  const count = (list: unknown) => (Array.isArray(list) ? list.length : 0);
  switch (type) {
    case 'state':
      return `Now ${stateText(data.state)}`;
    case 'step_started':
      return `Started ${step}`;
    case 'step_completed':
      return `Finished ${step}`;
    case 'step_retry':
      return `Trying ${step} again (${data.attempt} of ${data.maxAttempts}): ${plain(data.reason)}`;
    case 'step_failed':
      return `Failed ${step}: ${plain(data.message)}`;
    case 'research_sources':
      return `Found ${count(data.sources)} sources`;
    case 'outline_reset':
      return 'Starting the outline over';
    case 'outline_language_directive':
      return `Language: ${plain(data.data)}`;
    case 'outline_course_title':
      return `Title: ${plain(data.data)}`;
    case 'outline_item': {
      const outline = data.outline as { title?: unknown; type?: unknown } | undefined;
      return `Outline ${Number(data.index) + 1}: ${plain(outline?.title)} (${plain(outline?.type)})`;
    }
    case 'outline_ready': {
      const outline = data.outline as { outlines?: unknown } | undefined;
      return `Outline ready: ${count(outline?.outlines)} scenes, revision ${data.revision}`;
    }
    case 'outline_confirmed':
      return `Outline confirmed: revision ${data.revision}${data.edited ? ', edited' : ''}${data.automatic ? ', automatically' : ''}`;
    case 'outline_review':
      return data.outlineReview === 'wait'
        ? 'The outline now waits for confirmation'
        : `Outline review: ${plain(data.outlineReview)}`;
    case 'agents':
      return `Agents: ${(Array.isArray(data.agents) ? data.agents : []).map((agent: { name?: unknown }) => plain(agent?.name)).join(', ')}`;
    case 'course_created':
      return `Course created: ${plain(data.stageId)}`;
    case 'scene_ready':
      return `Scene ${Number(data.index) + 1} is ready`;
    case 'media':
      return `${plain(data.mediaType)} ${plain(data.elementId)}: ${plain(data.status)}`;
    case 'completed':
      return `Course finished: ${plain(data.stageId)}`;
    case 'ended':
      return 'Generation ended';
    default:
      // material_kinds, material_truncated, and types a newer runtime adds.
      return plain(type).replaceAll('_', ' ');
  }
}

export function listText(generations: readonly GenerationListItem[]): string {
  return generations
    .map(
      (item) =>
        `${item.id}  ${stateText(item.state)}, ${progressText(item)}  ${shortened(titleOf(item), 60)}`,
    )
    .join('\n');
}

const progressText = ({ progress }: GenerationListItem) =>
  `${progress.scenesCompleted}/${progress.scenesTotal} scenes`;

export function outlineText({ outline }: GenerationSnapshot): string {
  if (!outline) return '';
  return [
    `Outline, revision ${outline.revision}: ${plain(outline.courseTitle)}`,
    ...outline.outlines.map(
      (scene, index) =>
        `  ${index + 1}. ${plain(scene.title)} (${scene.type})\n     ${plain(scene.description)}`,
    ),
  ].join('\n');
}

export function snapshotText(snapshot: GenerationSnapshot): string {
  const { error } = snapshot;
  return [
    `${snapshot.id}  ${shortened(titleOf(snapshot), 100)}`,
    `State: ${stateText(snapshot.state)}${snapshot.step ? ` (${plain(snapshot.step)})` : ''}, ${progressText(snapshot)}, event ${snapshot.seq}`,
    ...(error ? [`Error: ${plain(error.message)}`] : []),
    ...(snapshot.stageId ? [`Course: ${snapshot.stageId}`] : []),
    ...(snapshot.outline ? [outlineText(snapshot)] : []),
  ].join('\n');
}

/** What the user has to do for a generation that waits for them, or null. */
export function nextStep(snapshot: GenerationSnapshot): string | null {
  const { id, state, outline, error } = snapshot;
  if (state === 'awaiting_outline_confirmation' && !snapshot.outlineAutoConfirmAt) {
    return [
      'The outline waits for your confirmation.',
      `  Read it:    openmaic runs show ${id}`,
      `  Confirm it: openmaic runs confirm ${id} --revision ${outline?.revision}`,
    ].join('\n');
  }
  if (state === 'paused') {
    return [
      `The generation paused${error?.step ? ` at ${plain(error.step)}` : ''}: ${plain(error?.message)}`,
      `  Try that step again: openmaic runs retry ${id}`,
    ].join('\n');
  }
  return null;
}
