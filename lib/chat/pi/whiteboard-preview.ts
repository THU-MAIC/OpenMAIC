import type { ImageContent } from '@earendil-works/pi-ai';
import type { AgentStepKey, ToolActor } from '@/lib/agent/runtime/tool-observer';
import { createLogger } from '@/lib/logger';
import { resolveOwnedAsset } from '@/lib/persistence/resolve-server-asset';
import { prepareScenePreview } from '@/lib/server/agent-runtime/scene-preview-content';
import { proxyFetch } from '@/lib/server/proxy-fetch';
import { resolveRenderServiceUrl } from '@/lib/server/render-service';
import type { Scene } from '@/lib/types/stage';
import type { FoldedWhiteboardRuntimeState } from '@/lib/whiteboard/runtime/types';
import { normalizeWhiteboardViewportRatio } from '@/lib/whiteboard/viewport';

import {
  readTableMeasurements,
  TABLE_BOUNDS_HEADER,
  TABLE_RENDERER,
  type TableMeasurements,
} from './whiteboard-table-bounds';
import {
  readTextMeasurements,
  TEXT_BOUNDS_HEADER,
  TEXT_RENDERER,
  type TextMeasurements,
} from './whiteboard-text-bounds';

const log = createLogger('WhiteboardPreview');

type PreviewResult = {
  image: ImageContent;
  bytes: number;
  notes: string[];
  tables?: TableMeasurements;
  textBounds?: TextMeasurements;
};

/** The agent model step whose context a preview is prepared for. */
export type WhiteboardPreviewContext = ToolActor & {
  /** Present when the agent run assigns step keys (see `buildAgent`'s `toolObserver`). */
  readonly stepKey?: AgentStepKey;
  /**
   * True when the whiteboard is read again after context compaction in the same
   * step. That preview replaces the step's earlier one, which was used only to
   * budget the compaction, in the context the model receives.
   */
  readonly afterCompaction: boolean;
};

export type WhiteboardPreviewMissReason =
  /** The whiteboard could not be read, so the model step has no board image. */
  | 'read_failed'
  | 'timeout'
  | 'aborted'
  | 'http_error'
  | 'render_failed'
  /** An earlier preview in this request failed, so later previews are skipped. */
  | 'disabled_after_failure';

type WhiteboardPreviewStatus =
  | { status: 'ok' }
  /** The board has no elements, so there is nothing to preview. */
  | { status: 'skipped_empty' }
  /** The model step continues without an image. */
  | { status: 'miss'; reason: WhiteboardPreviewMissReason };

export type WhiteboardPreviewOutcome = WhiteboardPreviewContext & {
  /** Whiteboard version of the snapshot the preview was requested for. */
  boardLastSeq: number | null;
  durationMs: number;
} & WhiteboardPreviewStatus;

/**
 * Observes each preview request after it settles. A request cancelled by its
 * caller reports nothing, matching an interrupted tool attempt.
 */
export type WhiteboardPreviewObserver = (outcome: WhiteboardPreviewOutcome) => void | Promise<void>;

export type WhiteboardPreview = (
  /** The board snapshot, or `undefined` when reading the board failed. */
  state: FoldedWhiteboardRuntimeState | undefined,
  context: WhiteboardPreviewContext,
  signal?: AbortSignal,
) => Promise<PreviewResult | undefined>;

type RenderOutcome =
  | { ok: true; preview: PreviewResult }
  | {
      ok: false;
      reason: Exclude<WhiteboardPreviewMissReason, 'read_failed' | 'disabled_after_failure'>;
    };

function notify(onOutcome: WhiteboardPreviewObserver, outcome: WhiteboardPreviewOutcome) {
  // Observation must never change what the model receives or fail the step.
  const warn = () => log.warn('Whiteboard preview observer failed');
  try {
    void Promise.resolve(onOutcome(Object.freeze(outcome))).catch(warn);
  } catch {
    warn();
  }
}

/** One chat request owns this cache and failure state, shared by Director and Children. */
export function createWhiteboardPreview(
  ownerId: string,
  stageId: string,
  opts: { onOutcome?: WhiteboardPreviewObserver } = {},
): WhiteboardPreview | undefined {
  const service = resolveRenderServiceUrl();
  if ('error' in service) return undefined;
  let failed = false;
  let cached: { key: string; result: Promise<RenderOutcome> } | undefined;
  const render = async (
    state: FoldedWhiteboardRuntimeState,
    signal?: AbortSignal,
  ): Promise<RenderOutcome> => {
    const started = performance.now();
    const deadline = new AbortController();
    const timer = setTimeout(
      () => deadline.abort(new DOMException('Preview deadline exceeded', 'TimeoutError')),
      5_000,
    );
    const previewSignal = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
    try {
      previewSignal.throwIfAborted();
      const board = state.whiteboard;
      const width = board?.viewportSize ?? 1000;
      const ratio = normalizeWhiteboardViewportRatio(board?.viewportRatio ?? 0.5625);
      const scene: Scene = {
        id: board?.id ?? 'whiteboard-preview',
        stageId,
        title: 'Whiteboard',
        order: 1,
        type: 'slide',
        content: {
          type: 'slide',
          canvas: {
            id: board?.id ?? 'whiteboard-preview',
            viewportSize: width,
            viewportRatio: ratio,
            elements: board?.elements ?? [],
            // Match the whiteboard's white surface, including an empty cleared board.
            background: { type: 'solid', color: '#ffffff' },
            theme: {
              backgroundColor: '#ffffff',
              themeColors: [],
              fontColor: '#333333',
              fontName: 'Microsoft YaHei',
            },
          },
        },
      };
      const prepared = await prepareScenePreview(scene, {
        readAsset: (assetId, maxBytes) =>
          resolveOwnedAsset(assetId, ownerId, process.env.DATABASE_URL ?? '', maxBytes),
        signal: previewSignal,
      });
      if (!prepared.ok) throw new Error(prepared.reason);
      previewSignal.throwIfAborted();
      // Preserve the whole logical board while respecting the existing preview viewport limits.
      const pixelWidth = Math.max(160, Math.min(4096, Math.round(width)));
      const tables = board?.elements.some((e) => e.type === 'table' && !e.rotate);
      const texts = board?.elements.some((e) => e.type === 'text' && !e.rotate && !e.vertical);
      const response = await proxyFetch(`${service.url}/preview`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-openmaic-client': ownerId,
          ...(tables ? { [TABLE_BOUNDS_HEADER]: 'v1' } : {}),
          ...(texts ? { [TEXT_BOUNDS_HEADER]: 'v1' } : {}),
        },
        body: JSON.stringify({
          version: 1,
          scene: prepared.scene,
          stage: { id: stageId, name: 'Whiteboard' },
          viewport: {
            width: pixelWidth,
            height: Math.round(pixelWidth * ratio),
            deviceScaleFactor: 1,
          },
        }),
        signal: previewSignal,
      });
      if (!response.ok) throw new Error(`Preview HTTP ${response.status}`);
      const bytes = Buffer.from(await response.arrayBuffer());
      previewSignal.throwIfAborted();
      if (!bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
        throw new Error('Preview did not return a PNG');
      }
      return {
        ok: true,
        preview: {
          image: { type: 'image', data: bytes.toString('base64'), mimeType: 'image/png' },
          bytes: bytes.length,
          notes: prepared.notes,
          tables:
            tables && board
              ? readTableMeasurements(response.headers.get(TABLE_BOUNDS_HEADER), board.elements)
              : undefined,
          textBounds:
            texts && board
              ? readTextMeasurements(response.headers.get(TEXT_BOUNDS_HEADER), board.elements)
              : undefined,
        },
      };
    } catch (error) {
      cached = undefined;
      // A Child may exhaust its tool budget while the enclosing chat continues.
      // Its cancellation must not disable previews for subsequent callers.
      if (signal?.aborted && !deadline.signal.aborted) signal.throwIfAborted();
      failed = true;
      // Only fixed categories: exception text and names may contain private URLs.
      const category =
        deadline.signal.aborted || (error instanceof Error && error.name === 'TimeoutError')
          ? 'timeout'
          : error instanceof Error && error.name === 'AbortError'
            ? 'aborted'
            : error instanceof Error && /^Preview HTTP [1-5][0-9]{2}$/.test(error.message)
              ? 'http_error'
              : 'render_failed';
      if (!signal?.aborted) {
        log.warn({
          event: 'whiteboard_preview_failed',
          category,
          durationMs: performance.now() - started,
        });
      }
      signal?.throwIfAborted();
      return { ok: false, reason: category };
    } finally {
      clearTimeout(timer);
    }
  };
  return async (state, context, signal) => {
    signal?.throwIfAborted();
    const started = performance.now();
    const report = (outcome: WhiteboardPreviewStatus) => {
      if (!opts.onOutcome) return;
      notify(opts.onOutcome, {
        ...context,
        boardLastSeq: state?.lastSeq ?? null,
        durationMs: performance.now() - started,
        ...outcome,
      });
    };
    // Reported so a failed read after compaction replaces the step's budget preview.
    if (!state) {
      report({ status: 'miss', reason: 'read_failed' });
      return undefined;
    }
    if (state.lastSeq === null || !state.whiteboard?.elements.length) {
      cached = undefined;
      report({ status: 'skipped_empty' });
      return undefined;
    }
    if (failed) {
      report({ status: 'miss', reason: 'disabled_after_failure' });
      return undefined;
    }
    const key = JSON.stringify([
      stageId,
      state.sessionId,
      state.whiteboard.id,
      state.lastSeq,
      TABLE_RENDERER,
      TEXT_RENDERER,
    ]);
    if (cached?.key !== key) cached = { key, result: render(state, signal) };
    const result = await cached.result;
    signal?.throwIfAborted();
    if (!result.ok) {
      report({ status: 'miss', reason: result.reason });
      return undefined;
    }
    // A concurrent failure also disables observations for the rest of this request.
    if (failed) {
      report({ status: 'miss', reason: 'disabled_after_failure' });
      return undefined;
    }
    report({ status: 'ok' });
    return result.preview;
  };
}
