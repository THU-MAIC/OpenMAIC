import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildPptxBlob, buildResourcePackZip } from '@/lib/export/use-export-pptx';
import { buildClassroomExportZip } from '@/lib/export/use-export-classroom';
import { buildStandaloneHtmlExport } from '@/lib/export/standalone-html/build-standalone-html';
import { STANDALONE_PLAYER_STRING_KEYS } from '@/lib/export/standalone-html/contract';
import type { StandalonePlayerStrings } from '@/lib/export/standalone-html/contract';
import { StandaloneHtmlTooLargeError } from '@/lib/export/standalone-html/limits';
import { isExporterSdkEnabled } from '@/lib/config/feature-flags';
import { standaloneFixtureStage } from '../fixtures/standalone-html-classroom';
import type { Scene } from '@/lib/types/stage';

vi.mock('@openmaic/exporter/pptx', { spy: true });
vi.mock('@openmaic/exporter/html', { spy: true });
vi.mock('@openmaic/exporter/zip', { spy: true });
vi.mock('@/lib/document-store', () => ({ accessDocument: async () => ({}) }));
vi.mock('@/lib/media/asset-manifest', () => ({
  buildStageAssetManifest: async () => ({ entries: [] }),
}));
vi.mock('@/lib/pbl/v2/runtime/document-persistence', () => ({
  preparePBLScenesForDocumentPersistence: async (_id: string, scenes: Scene[]) => scenes,
}));
vi.mock('@/lib/pbl/v3/package-client', () => ({ attachClassroomProjects: async () => {} }));

import { exportPptx } from '@openmaic/exporter/pptx';
import {
  buildStandaloneZip,
  exportStandaloneHtml,
  inlineHtmlAssets,
} from '@openmaic/exporter/html';
import { createClassroomManifest, exportClassroomZip } from '@openmaic/exporter/zip';

const stage = standaloneFixtureStage('exporter-rollout');
const scenes: Scene[] = [
  {
    id: 'widget',
    stageId: stage.id,
    title: 'Widget',
    type: 'interactive',
    order: 0,
    content: { type: 'interactive', html: '<p>Widget</p>', url: '' },
  },
];
const strings = Object.fromEntries(
  STANDALONE_PLAYER_STRING_KEYS.map((key) => [key, key]),
) as StandalonePlayerStrings;

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe('exporter SDK rollout', () => {
  it.each([undefined, 'false', 'true', '1'])('reads deployment value %s at runtime', (value) => {
    vi.stubEnv('OPENMAIC_ENABLE_EXPORTER_SDK', value);
    expect(isExporterSdkEnabled()).toBe(value === 'true' || value === '1');
  });

  it.each([undefined, false, true])(
    'routes all classroom formats with useExporterSdk=%s',
    async (useExporterSdk) => {
      const pptx = await buildPptxBlob(
        [],
        [],
        9 / 16,
        960,
        96,
        96 / 72,
        undefined,
        undefined,
        useExporterSdk,
      );
      const classroom = await buildClassroomExportZip(stage, scenes, {}, useExporterSdk);
      const resourcePack = await buildResourcePackZip(scenes, {
        viewportRatio: 9 / 16,
        viewportSize: 960,
        ratioPx2Inch: 96,
        ratioPx2Pt: 96 / 72,
        fileName: 'course',
        getPptxBlob: async () => pptx,
        useExporterSdk,
      });
      const options = { strings, lang: 'en', fetchAsset: async () => '', useExporterSdk };
      const html = await buildStandaloneHtmlExport(stage, scenes, options);
      const offline = await buildStandaloneHtmlExport(stage, scenes, { ...options, format: 'zip' });

      expect(pptx.size).toBeGreaterThan(0);
      expect(classroom.zip.size).toBeGreaterThan(0);
      expect(resourcePack.blob?.size).toBeGreaterThan(0);
      expect(await html.blob.text()).toContain('openmaic-classroom');
      expect(offline.format).toBe('zip');
      expect(exportPptx).toHaveBeenCalledTimes(useExporterSdk ? 1 : 0);
      expect(createClassroomManifest).toHaveBeenCalledTimes(useExporterSdk ? 3 : 0);
      expect(exportClassroomZip).toHaveBeenCalledTimes(useExporterSdk ? 1 : 0);
      expect(inlineHtmlAssets).toHaveBeenCalledTimes(useExporterSdk ? 4 : 0);
      expect(exportStandaloneHtml).toHaveBeenCalledTimes(useExporterSdk ? 1 : 0);
      expect(buildStandaloneZip).toHaveBeenCalledTimes(useExporterSdk ? 1 : 0);
    },
  );

  it('preserves the app error for an oversized SDK HTML archive', async () => {
    await expect(
      buildStandaloneHtmlExport(stage, scenes, {
        strings,
        lang: 'en',
        fetchAsset: async () => '',
        useExporterSdk: true,
        format: 'zip',
        maxBytes: 1,
      }),
    ).rejects.toBeInstanceOf(StandaloneHtmlTooLargeError);
  });
});
