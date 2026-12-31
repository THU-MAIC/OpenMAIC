import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_TIMELINE_SCRIPT_PATH,
  NATIVE_TIMELINE_SCRIPT,
  type EmittedProject,
} from '@/lib/video-export';
import { projectFiles } from '@/lib/video-export-app/project-files';

function project(vendorAssets: EmittedProject['vendorAssets']): EmittedProject {
  return {
    files: [
      { path: 'index.html', content: '<!doctype html>' },
      { path: DEFAULT_TIMELINE_SCRIPT_PATH, content: NATIVE_TIMELINE_SCRIPT },
    ],
    width: 1280,
    height: 720,
    compositionId: 'openmaic',
    totalDurationMs: 1000,
    timelineScriptPath: DEFAULT_TIMELINE_SCRIPT_PATH,
    vendorAssets,
  };
}

describe('projectFiles — interactive HTML', () => {
  it('writes the prepared page and emitted timeline runtime in the self-contained ZIP', async () => {
    const files = await projectFiles(
      {
        ...project([]),
        files: [
          { path: 'index.html', content: '<!doctype html><main>composition</main>' },
          { path: DEFAULT_TIMELINE_SCRIPT_PATH, content: NATIVE_TIMELINE_SCRIPT },
        ],
      },
      new Map([
        [
          'interactive/001-widget.html',
          new Blob(['<!doctype html><h1>Frozen widget</h1>'], { type: 'text/html' }),
        ],
      ]),
    );

    expect(await files.get('assets/interactive/001-widget.html')?.text()).toContain(
      'Frozen widget',
    );
    expect(await files.get('index.html')?.text()).toContain('composition');
    expect(await files.get(DEFAULT_TIMELINE_SCRIPT_PATH)?.text()).toContain('__openmaicTimeline');
  });
});

describe('video-export ZIP vendor assets', () => {
  it('fetches and packages only the binary assets declared by the emitted project', async () => {
    const loadVendorAsset = vi.fn(async (sourceUrl: string) => {
      expect(sourceUrl).toBe('/vendor/video-export/fonts/quiz-font.woff2');
      return new Blob([new Uint8Array([1, 2, 3])], { type: 'font/woff2' });
    });

    const files = await projectFiles(
      project([
        {
          path: 'assets/fonts/quiz-font.woff2',
          sourceUrl: '/vendor/video-export/fonts/quiz-font.woff2',
        },
      ]),
      new Map(),
      { loadVendorAsset },
    );

    expect(loadVendorAsset).toHaveBeenCalledTimes(1);
    expect(await files.get('assets/fonts/quiz-font.woff2')!.bytes()).toEqual(
      new Uint8Array([1, 2, 3]),
    );
  });

  it('does not fetch font assets for a project that declares none', async () => {
    const loadVendorAsset = vi.fn();

    await projectFiles(project([]), new Map(), {
      loadVendorAsset,
    });

    expect(loadVendorAsset).not.toHaveBeenCalled();
  });
});
