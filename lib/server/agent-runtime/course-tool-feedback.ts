import type { Scene } from '@/lib/types/stage';
import type { SceneTtsSummary } from './scene-tts';

/** Model-visible data. Only construct this from authorized, persisted course state. */
type Page = Pick<Scene, 'id' | 'order' | 'type' | 'title'>;
type Narration = {
  generated: number;
  skipped: number;
  failed: number;
  status?: 'complete' | 'partial' | 'failed' | 'unavailable' | 'no-speech';
  total?: number;
};

export function narrationFeedback(scene: Scene, summary: SceneTtsSummary): Narration {
  const { generated, skipped, available } = summary;
  const failed = summary.failed.length;
  const total = available
    ? generated + skipped + failed
    : (scene.actions ?? []).filter((action) => action.type === 'speech' && action.text).length;
  const status = !available
    ? 'unavailable'
    : !total
      ? 'no-speech'
      : !failed
        ? 'complete'
        : failed === total
          ? 'failed'
          : 'partial';
  return { generated, skipped, failed, total, status };
}

const PAGE_LIMIT = 50;
function pageWindow(pages: readonly Page[], offset = 0) {
  const end = offset + PAGE_LIMIT;
  return {
    pageCount: pages.length,
    pages: pages.slice(offset, end).map(page),
    ...(end < pages.length
      ? {
          nextOffset: end,
          continuation: 'Call list_scenes with the same stageId and offset=nextOffset.',
        }
      : {}),
  };
}
type Operation =
  | 'list_scenes'
  | 'generate_scene'
  | 'duplicate_scene'
  | 'edit_deck'
  | 'generate_actions'
  | 'generate_tts'
  | 'patch_stage';

type Success =
  | { operation: 'list_scenes'; pages: readonly Page[]; offset?: number }
  | { operation: 'generate_scene'; scene: Page; actionCount: number; pendingMedia: number }
  | { operation: 'duplicate_scene'; scene: Page }
  | { operation: 'edit_deck'; op: 'insert' | 'retitle'; scene: Page }
  | { operation: 'edit_deck'; op: 'delete'; deletedId: string; pageCount: number }
  | { operation: 'edit_deck'; op: 'reorder'; pages: readonly Page[] }
  | { operation: 'generate_actions'; scene: Page; actionCount: number; audio?: Narration }
  | { operation: 'generate_tts'; scene: Page; audio: Narration }
  | { operation: 'patch_stage'; scene: Page; appliedOps: number };

// Guidance identifies the next safe step. It never schedules a retry.
const guidance = {
  'course-generating': 'Wait until generation completes before editing.',
  'write-refused': 'Stop this edit and check course access.',
  'narration-failed': 'Check the reported failure codes before requesting missing narration again.',
  'no-actions': 'Read the page before revising the action request.',
  'invalid-order-list': 'Call list_scenes and use each selected page id only once.',
  'page-not-found': 'Call list_scenes and use a current sceneId.',
  'ambiguous-order': 'Call list_scenes and disambiguate the pages by id.',
  'invalid-arguments': 'Check the tool schema and correct the arguments.',
  'anchor-not-found': 'Read the scene with read_stage before editing the exact text.',
  'write-unconfirmed': 'Read the persisted state before considering another write.',
  unavailable: 'Stop this operation and report the unavailable capability.',
} as const;

export type CourseToolFeedback =
  | ({ success: true } & Success)
  | {
      success: false;
      operation: Operation;
      code: keyof typeof guidance;
      scene?: Page;
      audio?: Narration;
      failedOp?: number;
      path?: string;
    };

// Select fields at runtime too: a Scene is structurally assignable to Page.
function page({ id, order, type, title }: Page) {
  // Keep every id intact even when the display label is unusually long.
  const label = Array.from(title);
  return label.length > 120
    ? { id, order, type, title: label.slice(0, 120).join(''), titleTruncated: true }
    : { id, order, type, title };
}

export function quotedPageTitle(scene: Page) {
  return JSON.stringify(page(scene).title);
}

function narration({ generated, skipped, failed, status, total }: Narration) {
  return { generated, skipped, failed, status, total };
}

function payload(result: Success) {
  switch (result.operation) {
    case 'list_scenes':
      return pageWindow(result.pages, result.offset);
    case 'edit_deck': {
      const { op } = result;
      if (op === 'delete') return { op, deletedId: result.deletedId, pageCount: result.pageCount };
      if (op === 'reorder') return { op, ...pageWindow(result.pages) };
      return { op, scene: page(result.scene) };
    }
    case 'generate_scene':
      return {
        scene: page(result.scene),
        actionCount: result.actionCount,
        pendingMedia: result.pendingMedia,
      };
    case 'duplicate_scene':
      return { scene: page(result.scene) };
    case 'generate_actions':
      return {
        scene: page(result.scene),
        actionCount: result.actionCount,
        audio: result.audio && narration(result.audio),
      };
    case 'generate_tts':
      return { scene: page(result.scene), audio: narration(result.audio) };
    case 'patch_stage':
      return { scene: page(result.scene), appliedOps: result.appliedOps };
  }
}

/** Build the text block separately from internal details. Callers keep existing notes and images. */
export function courseToolFeedback(result: CourseToolFeedback, notice?: string) {
  const { success, operation } = result;
  const data = success
    ? payload(result)
    : {
        scene: result.scene && page(result.scene),
        audio: result.audio && narration(result.audio),
        error: {
          code: result.code,
          failedOp: result.failedOp,
          path: result.path && result.path.length <= 256 ? result.path : undefined,
          suggestedAction: guidance[result.code],
        },
      };
  return {
    content: [
      ...(notice ? [{ type: 'text' as const, text: notice }] : []),
      {
        type: 'text' as const,
        text: (notice ? '\n' : '') + JSON.stringify({ success, operation, ...data }),
      },
    ],
    isError: !success,
  };
}

// The adapter joins text blocks without separators. Keep existing notices first
// and put the compact payload on its own line, without serializing details.
export function courseToolResult(
  feedback: CourseToolFeedback,
  details: Record<string, unknown>,
  notice?: string,
) {
  const { content, isError } = courseToolFeedback(feedback, notice);
  return { content, details, ...(isError ? { isError: true } : {}) };
}
