import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getVideoExportCoverLabels } from '@/lib/video-export-app/cover-config';
import { measureSlideElementGeometry } from '@openmaic/renderer/snapshot';

const mocks = vi.hoisted(() => ({
  compile: vi.fn(() => ({ scenes: [], assets: { entries: [] }, subtitles: [] })),
  quiz: vi.fn(),
  emit: vi.fn(),
  collect: vi.fn(),
  zip: vi.fn(),
}));
vi.mock('@/lib/video-export', () => ({
  compileVideoTimeline: mocks.compile,
  emitHyperframes: mocks.emit,
  toSrt: () => 'srt',
  toVtt: () => 'vtt',
}));
vi.mock('@/lib/video-export-app/quiz-layout', () => ({ createQuizLayoutProbe: mocks.quiz }));
vi.mock('@/lib/video-export-app/asset-collector', () => ({ collectVideoAssets: mocks.collect }));
vi.mock('@/lib/video-export-app/project-files', () => ({ projectFiles: mocks.zip }));
vi.mock('@openmaic/renderer/snapshot', () => ({
  measureSlideElementGeometry: vi.fn(async () => new Map()),
}));

const quizLayout = { measureQuestionList: vi.fn() };
const page = {} as { compile: (input: File[]) => Promise<{ text?: string; skipped: number }> };
beforeEach(async () => {
  vi.stubGlobal('window', page);
  vi.stubGlobal('document', {
    fonts: { ready: Promise.resolve() },
    documentElement: {},
    body: { style: {} },
    styleSheets: [],
  });
  await import('@/lib/video-export-app/compile-page');
  mocks.quiz.mockResolvedValue(quizLayout);
  mocks.collect.mockResolvedValue({ blobs: new Map(), missing: [] });
  mocks.zip.mockResolvedValue(new Map());
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function compile(options: Record<string, unknown> = {}) {
  const source = {
    stage: { id: 'stage', name: 'Course' },
    scenes: [
      {
        id: 'slide',
        type: 'slide',
        content: { type: 'slide', canvas: { elements: [] } },
        actions: [{ type: 'spotlight', elementId: 'text' }],
      },
    ],
    media: {},
    interactive: {},
    format: 'video-project',
    resolution: '720p',
    language: 'en-US',
    ...options,
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (path: string) =>
      path === '/source.json' ? Response.json(source) : new Response(null, { status: 404 }),
    ),
  );
  return page.compile([]);
}

describe('compile page', () => {
  it.each(['subtitles-srt', 'subtitles-vtt'])(
    'uses the selected quiz layout without measuring slides for %s',
    async (format) => {
      const { text } = await compile({ format, resolution: '1080p' });
      expect(text).toBe(format.slice(-3));
      expect(measureSlideElementGeometry).not.toHaveBeenCalled();
      expect(mocks.quiz).toHaveBeenCalledWith(
        expect.objectContaining({ width: 1920, height: 1080, locale: 'en-US' }),
      );
      expect(mocks.compile).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ quizLayout }),
      );
      expect(mocks.collect).not.toHaveBeenCalled();
    },
  );
  it('uses the package name, resolution, localized labels and CTA for the project', async () => {
    const result = await compile({
      resolution: '4k',
      language: 'zh-CN',
      cta: 'https://Courses.Example.com/start/',
      burnInSubtitles: true,
    });
    const labels = getVideoExportCoverLabels('zh-CN');
    expect(mocks.quiz).toHaveBeenCalledWith(
      expect.objectContaining({ width: 3840, height: 2160, locale: 'zh-CN', labels }),
    );
    expect(mocks.compile).toHaveBeenCalledWith(
      expect.objectContaining({ stage: { id: 'stage', name: 'Course' } }),
      expect.objectContaining({ quizLayout }),
    );
    expect(measureSlideElementGeometry).toHaveBeenCalledOnce();
    expect(mocks.emit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        cta: { destination: 'courses.example.com/start' },
        labels,
        locale: 'zh-CN',
        burnInSubtitles: true,
      }),
    );
    expect(mocks.collect).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      { frameWidth: 3840 },
    );
    expect(result).not.toHaveProperty('runtimeDiagnosticsPath');
  });
  it.each([' OFF ', 'ftp://unsafe.example'])(
    'omits CTA for %s and falls back for an unnamed stage',
    async (cta) => {
      await compile({ stage: { id: 'stage', name: '' }, cta });
      expect(mocks.compile).toHaveBeenCalledWith(
        expect.objectContaining({ stage: { id: 'stage', name: 'classroom' } }),
        expect.anything(),
      );
      expect(mocks.emit).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ cta: null }),
      );
    },
  );
  it('rejects a package that declares a file it does not contain', async () => {
    await expect(
      compile({ media: { clip: { path: 'media/1', mime: 'video/mp4', kind: 'video' } } }),
    ).rejects.toThrow('Missing package file');
  });
});
