'use client';

import { isExportBusy, setExportBusy, useExportBusy } from '@/lib/store/export-busy';
import { useCallback } from 'react';
import { saveAs } from 'file-saver';
import { toast } from 'sonner';

import { useStageStore } from '@/lib/store';
import { useCanvasStore } from '@/lib/store/canvas';
import { useI18n } from '@/lib/hooks/use-i18n';
import type { Slide } from '@openmaic/dsl';
import type { Scene, SlideContent } from '@/lib/types/stage';
import { createLogger } from '@/lib/logger';
import { inlineExportHtmlAssets, createAssetFetcher } from './inline-assets';
import type { FetchAsset } from './inline-assets';
import { createProxiedFetch } from './proxied-fetch';
import {
  listInteractivePages,
  pptxDeckScenes,
  planPptxDeck,
  type PptxDeckEntry,
} from './pptx-scene-placeholders';
import { classroomPageUrl } from '@/lib/classroom/scene-deep-link';

import { buildLegacyPptxBlob } from './legacy-pptx';
import { useExporterSdk } from './exporter-sdk-provider';

const log = createLogger('ExportPPTX');

export { assertPptxMediaReferenceParity, derivePptxMediaReferenceSet } from './legacy-pptx';
export { isPptxManifestForeignRef, resolvePptxMediaBinding } from './pptx-media-binding';

export async function buildPptxBlob(
  slides: Slide[],
  slideScenes: Scene[],
  viewportRatio: number,
  viewportSize: number,
  ratioPx2Inch: number,
  ratioPx2Pt: number,
  stageId?: string,
  deck?: readonly PptxDeckEntry[],
  useSdk = true,
): Promise<Blob> {
  const build = useSdk ? (await import('./sdk-pptx')).buildSdkPptxBlob : buildLegacyPptxBlob;
  return build(
    slides,
    slideScenes,
    viewportRatio,
    viewportSize,
    ratioPx2Inch,
    ratioPx2Pt,
    stageId,
    deck,
  );
}

// ── Resource Pack assembly (PPTX + interactive HTML pages as ZIP) ──
// Pure/async builder extracted from the hook so the assembly logic — which
// scenes make it into the ZIP, whether the PPTX builder runs — is unit-testable
// without a React/jsdom harness. The hook stays the only runtime caller.
//
// `getPptxBlob` is invoked whenever the lesson has a scene that gets a PPTX
// slide (`pptxDeckScenes`): a slide, a quiz, a PBL project or an interactive
// page, or only a slide for a slides-only export. With placeholders, every
// shipped HTML page has a placeholder slide, so a non-empty pack holds a PPTX;
// slides only, a lesson without slides ships its HTML pages alone
// (`skippedPptx`). Returns `empty: true` (and a null blob) when there is
// nothing to ship. The HTML page paths come from
// `listInteractivePages`, the same list the PPTX placeholder links use.

export interface ResourcePackResult {
  /** Generated ZIP blob, or null when there is nothing to ship. */
  blob: Blob | null;
  /** True when no scene could be exported (no PPTX slide, no HTML page). */
  empty: boolean;
  /**
   * True when the pack ships HTML pages without a PPTX: placeholder slides
   * are not wanted and the lesson has no slide scene.
   */
  skippedPptx: boolean;
  /** External asset URLs that could not be inlined into the HTML pages. */
  failedAssetUrls: string[];
}

export async function buildResourcePackZip(
  scenes: Scene[],
  opts: {
    viewportRatio: number;
    viewportSize: number;
    ratioPx2Inch: number;
    ratioPx2Pt: number;
    fileName: string;
    /** Called only when the lesson has PPTX content; produces the PPTX blob. */
    getPptxBlob: () => Promise<Blob>;
    /** Whether the PPTX includes placeholder slides (default true). */
    includePlaceholders?: boolean;
    /** Passed through to `inlineHtmlAssets`; tests inject a no-op fetcher. */
    fetcher?: FetchAsset;
    useExporterSdk?: boolean;
  },
): Promise<ResourcePackResult> {
  const JSZip = (await import('jszip')).default;
  const zip = new JSZip();
  const failedAssetUrls: string[] = [];

  const hasPptx =
    pptxDeckScenes(scenes, { includePlaceholders: opts.includePlaceholders }).length > 0;
  const pages = listInteractivePages(scenes);

  // Nothing to ship: no PPTX slide and no interactive page.
  if (!hasPptx && pages.length === 0) {
    return { blob: null, empty: true, skippedPptx: false, failedAssetUrls };
  }

  // 1. Add interactive HTML pages
  for (const page of pages) {
    const { html: inlinedHtml, report } = await inlineExportHtmlAssets(
      page.html,
      { fetcher: opts.fetcher },
      opts.useExporterSdk,
    );
    for (const f of report.failed) {
      if (!failedAssetUrls.includes(f.url)) failedAssetUrls.push(f.url);
    }
    zip.file(page.path, inlinedHtml);
  }

  // 2. Generate the PPTX (slides, plus placeholders unless slides only).
  if (hasPptx) {
    const pptxBlob = await opts.getPptxBlob();
    // Convert to ArrayBuffer so jszip stores a plain byte buffer rather than a
    // Blob (which it can't reliably round-trip outside the browser).
    zip.file(`${opts.fileName}.pptx`, await pptxBlob.arrayBuffer());
  }

  const blob = await zip.generateAsync({ type: 'blob' });
  return { blob, empty: false, skippedPptx: !hasPptx, failedAssetUrls };
}

// ── Hook ──

export interface UseExportPPTXOptions {
  /**
   * Origin the placeholder slides link to (`<origin>/classroom/<id>`).
   * Defaults to the page's own origin; hosts serving the classroom elsewhere
   * can override it.
   */
  classroomOrigin?: string;
}

/** Per-export choices, made in the export menu. */
export interface PptxExportChoice {
  /**
   * Whether the PPTX includes placeholder slides for quiz, interactive and
   * PBL scenes (default true). When false it holds the slide scenes only.
   */
  includePlaceholders?: boolean;
}

export function useExportPPTX({ classroomOrigin }: UseExportPPTXOptions = {}) {
  const exporting = useExportBusy('pptx');
  const useSdk = useExporterSdk();
  const { t } = useI18n();

  const scenes = useStageStore((s) => s.scenes);
  const stage = useStageStore((s) => s.stage);
  const slideScenes = scenes.filter((s) => s.content.type === 'slide');
  const slides = slideScenes.map((s) => (s.content as SlideContent).canvas);

  // Playback can export before the editor has loaded the lesson into its store.
  const editorSize = useCanvasStore.use.viewportSize();
  const editorRatio = useCanvasStore.use.viewportRatio();
  const viewportSize = slides[0]?.viewportSize ?? editorSize;
  const viewportRatio = slides[0]?.viewportRatio ?? editorRatio;
  const ratioPx2Inch = viewportSize / 10;
  const ratioPx2Pt = ratioPx2Inch / 72;

  // The online classroom page the placeholder slides link to (button + QR
  // code). Anyone with the link can open a classroom, so no status lookup is
  // needed; without a stage id there is nothing to link to.
  const getClassroomUrl = useCallback(
    () =>
      stage?.id ? classroomPageUrl(classroomOrigin ?? window.location.origin, stage.id) : undefined,
    [stage?.id, classroomOrigin],
  );

  // Shared guard + state wrapper for export actions.
  // `hasPptxContent` is passed by actions that need something to put in the
  // PPTX: slides, quizzes, PBL projects and interactive pages all become PPTX
  // slides (only slides when placeholders are off). The resource pack reports
  // an empty lesson itself via `result.empty`. When the guard rejects, callers
  // get a toast instead of silence.
  const withExportGuard = useCallback(
    (action: () => Promise<void>, hasPptxContent = true) => {
      if (isExportBusy('pptx')) return;
      if (!hasPptxContent) {
        toast.warning(t('export.noSlides'));
        return;
      }
      setExportBusy('pptx', true);
      setTimeout(async () => {
        try {
          await action();
        } catch (err) {
          log.error('Export failed:', err);
          toast.error(t('export.exportFailed'));
        } finally {
          setExportBusy('pptx', false);
        }
      }, 100);
    },
    [t],
  );

  // ── Export PPTX only ──
  const exportPPTX = useCallback(
    ({ includePlaceholders = true }: PptxExportChoice = {}) => {
      withExportGuard(
        async () => {
          const fileName = stage?.name || 'slides';
          // No Resource Pack next to a standalone PPTX, so placeholders link to
          // the online classroom only (no offline copy to point at).
          const deck = planPptxDeck(scenes, t, {
            linkInteractivePages: false,
            classroomUrl: getClassroomUrl(),
            includePlaceholders,
          });
          const blob = await buildPptxBlob(
            slides,
            slideScenes,
            viewportRatio,
            viewportSize,
            ratioPx2Inch,
            ratioPx2Pt,
            stage?.id,
            deck,
            useSdk,
          );
          saveAs(blob, `${fileName}.pptx`);
          toast.success(t('export.exportSuccess'));
        },
        pptxDeckScenes(scenes, { includePlaceholders }).length > 0,
      );
    },
    [
      withExportGuard,
      getClassroomUrl,
      slides,
      slideScenes,
      scenes,
      stage,
      viewportSize,
      viewportRatio,
      ratioPx2Inch,
      ratioPx2Pt,
      useSdk,
      t,
    ],
  );

  // ── Export Resource Pack (PPTX + interactive HTML pages as ZIP) ──
  // No PPTX-content check in the guard: `buildResourcePackZip` reports an
  // empty lesson itself and the hook shows "nothing to export".
  const exportResourcePack = useCallback(
    ({ includePlaceholders = true }: PptxExportChoice = {}) => {
      withExportGuard(async () => {
        const fileName = stage?.name || 'slides';
        const sharedFetcher = createAssetFetcher({ fetchImpl: createProxiedFetch() });
        const classroomUrl = getClassroomUrl();

        const result = await buildResourcePackZip(scenes, {
          viewportRatio,
          viewportSize,
          ratioPx2Inch,
          ratioPx2Pt,
          fileName,
          fetcher: sharedFetcher,
          useExporterSdk: useSdk,
          getPptxBlob: () =>
            buildPptxBlob(
              slides,
              slideScenes,
              viewportRatio,
              viewportSize,
              ratioPx2Inch,
              ratioPx2Pt,
              stage?.id,
              planPptxDeck(scenes, t, {
                linkInteractivePages: true,
                classroomUrl,
                includePlaceholders,
              }),
              useSdk,
            ),
          includePlaceholders,
        });

        if (result.empty) {
          toast.warning(t('export.nothingToExport'));
          return;
        }
        if (result.skippedPptx) {
          toast.info(t('export.noSlidesSkipped'));
        }
        saveAs(result.blob!, `${fileName}.zip`);
        toast.success(t('export.exportSuccess'));
        if (result.failedAssetUrls.length > 0) {
          log.warn(
            'Resource Pack: some interactive-scene assets could not be inlined:',
            result.failedAssetUrls,
          );
          const hosts = [
            ...new Set(
              result.failedAssetUrls.map((u) => {
                try {
                  return new URL(u).host;
                } catch {
                  return u;
                }
              }),
            ),
          ];
          toast.warning(t('export.inlinePartial', { count: result.failedAssetUrls.length }), {
            description: hosts.join(', '),
          });
        }
      });
    },
    [
      withExportGuard,
      getClassroomUrl,
      slides,
      slideScenes,
      scenes,
      stage,
      viewportSize,
      viewportRatio,
      ratioPx2Inch,
      ratioPx2Pt,
      useSdk,
      t,
    ],
  );

  return { exporting, exportPPTX, exportResourcePack };
}
