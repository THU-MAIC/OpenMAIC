import { describe, expect, it, vi } from 'vitest';
import type { EmittedProject } from '@/lib/video-export';
import { projectFiles } from '@/lib/video-export-app/project-files';

function project(vendorAssets: EmittedProject['vendorAssets']): EmittedProject {
  return {
    files: [{ path: 'index.html', content: '<!doctype html>' }],
    width: 1280,
    height: 720,
    compositionId: 'openmaic',
    totalDurationMs: 1000,
    gsapVendorPath: 'assets/vendor/gsap.min.js',
    vendorAssets,
  };
}

describe('projectFiles — interactive HTML', () => {
  it('writes the prepared page under assets/interactive in the self-contained ZIP', async () => {
    const files = await projectFiles(
      {
        ...project([]),
        files: [{ path: 'index.html', content: '<!doctype html><main>composition</main>' }],
      },
      new Map([
        [
          'interactive/001-widget.html',
          new Blob(['<!doctype html><h1>Frozen widget</h1>'], { type: 'text/html' }),
        ],
      ]),
      { gsapSource: 'window.gsap={};' },
    );

    expect(await files.get('assets/interactive/001-widget.html')?.text()).toContain(
      'Frozen widget',
    );
    expect(await files.get('index.html')?.text()).toContain('composition');
    expect(await files.get('assets/vendor/gsap.min.js')?.text()).toContain('window.gsap');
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
      { gsapSource: '/* gsap */', loadVendorAsset },
    );

    expect(loadVendorAsset).toHaveBeenCalledTimes(1);
    expect(await files.get('assets/fonts/quiz-font.woff2')!.bytes()).toEqual(
      new Uint8Array([1, 2, 3]),
    );
  });

  it('does not fetch font assets for a project that declares none', async () => {
    const loadVendorAsset = vi.fn();

    await projectFiles(project([]), new Map(), {
      gsapSource: '/* gsap */',
      loadVendorAsset,
    });

    expect(loadVendorAsset).not.toHaveBeenCalled();
  });
});
