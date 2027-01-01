// @vitest-environment jsdom
/** The course as one page that plays offline, and as a ZIP when that is too large. */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import JSZip from 'jszip';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const PLAYER_SCRIPT = 'window.__player = true;';
const PLAYER_STYLE = 'body{margin:0}';
const MATH_FONTS = '@font-face{font-family:KaTeX_Main}';
const CHARTS_SCRIPT = 'window.__charts = true;';

const page = vi.hoisted(() => ({ maxBytes: Infinity, assets: [] as string[] }));

vi.mock(
  '@/lib/server/course-export/assets',
  async () => (await import('../helpers/course-file')).assets,
);
vi.mock('@/lib/server/course-export/public-files', async (original) =>
  (await import('../helpers/course-file')).publicFilesModule(await original()),
);
vi.mock('@openmaic/exporter/html', async (original) => ({
  ...(await original<typeof import('@openmaic/exporter/html')>()),
  get STANDALONE_HTML_MAX_BYTES() {
    return page.maxBytes;
  },
}));
// The player is a build product.
vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>();
  const built: Record<string, () => string> = {
    'player.min.js': () => PLAYER_SCRIPT,
    'player.min.css': () => PLAYER_STYLE,
    'katex-fonts.min.css': () => MATH_FONTS,
    'player-charts.min.js': () => CHARTS_SCRIPT,
  };
  const readFile = async (file: string, encoding: BufferEncoding) => {
    const name = path.basename(file);
    if (!built[name]) return actual.readFile(file, encoding);
    page.assets.push(name);
    return built[name]();
  };
  return { ...actual, default: { ...actual, readFile }, readFile };
});

import {
  assembleStandaloneHtml,
  buildStandaloneZip,
  linkedMediaSrc,
  serializeJsonForHtmlScript,
  STANDALONE_CONFIG_ELEMENT_ID,
  STANDALONE_HTML_CSP,
  STANDALONE_HTML_LINKED_FILES_CSP,
  STANDALONE_INTERACTIVE_SANDBOX,
  STANDALONE_MANIFEST_ELEMENT_ID,
  STANDALONE_MEDIA_TABLE_ELEMENT_ID,
  STANDALONE_PLAYER_STRING_KEYS,
  STANDALONE_ZIP_README_EN,
  standaloneZipReadme,
  type StandaloneMediaTable,
  type StandalonePlayerConfig,
  type StandalonePlayerStrings,
} from '@openmaic/exporter/html';
import {
  prepareStandaloneActions,
  prepareStandaloneManifest,
  stripMediaPayloads,
} from '@/lib/export/standalone-html/prepare-manifest';
import type { ClassroomManifest, ManifestAction } from '@/lib/export/classroom-zip-types';
import { offlinePage } from '@/lib/server/course-export/offline-page';
import type { Scene, Stage } from '@/lib/types/stage';
import type { PPTElement } from '@openmaic/dsl';
import { legacyPBLSceneFixture } from '../fixtures/pbl-v1-scene';
import {
  DEFAULT_FIXTURE_MEDIA,
  FIXTURE_PNG_BASE64,
  standaloneFixtureScenes,
  standaloneFixtureStage,
} from '../fixtures/standalone-html-classroom';
import { courseFile, fetched, online, stored } from '../helpers/course-file';

const STAGE_ID = 'stage-standalone';
const PNG_BYTES = Uint8Array.from(Buffer.from(FIXTURE_PNG_BASE64, 'base64'));
const PNG = { mime: 'image/png', bytes: PNG_BYTES };

const strings = Object.fromEntries(
  STANDALONE_PLAYER_STRING_KEYS.map((key) => [key, `[${key}]`]),
) as StandalonePlayerStrings;

interface Options {
  narration?: boolean;
  classroomUrl?: string;
}

async function exportFixture(
  options: Options = {},
  scenes = standaloneFixtureScenes(STAGE_ID),
  stage: Stage = standaloneFixtureStage(STAGE_ID),
) {
  const file = await courseFile(offlinePage, {
    stage,
    scenes,
    name: 'course.html',
    options: { format: 'html', ...options },
  });
  const zipped = file.name === 'course.zip';
  return { ...file, zipped, html: zipped ? '' : file.bytes.toString() };
}

function embeddedJson<T>(html: string, id: string): T {
  const match = new RegExp(`<script type="application/json" id="${id}">([\\s\\S]*?)</script>`).exec(
    html,
  );
  if (!match) throw new Error(`no #${id}`);
  return JSON.parse(match[1]) as T;
}

function withSlideElements(scene: Scene, edit: (elements: PPTElement[]) => PPTElement[]): Scene {
  if (scene.content.type !== 'slide') return scene;
  const canvas = scene.content.canvas;
  return {
    ...scene,
    content: { ...scene.content, canvas: { ...canvas, elements: edit(canvas.elements) } },
  } as Scene;
}

function slideOf(manifest: ClassroomManifest) {
  const scene = manifest.scenes.find((s) => s.type === 'slide')!;
  if (scene.content.type !== 'slide') throw new Error('expected slide');
  return scene.content.canvas;
}

function imageSources(manifest: ClassroomManifest): string[] {
  return manifest.scenes.flatMap((scene) =>
    scene.content.type === 'slide'
      ? scene.content.canvas.elements.flatMap((element) =>
          element.type === 'image' ? [element.src] : [],
        )
      : [],
  );
}

/** A classroom with stored and legacy narration and a generated video; one narration is lost. */
function setupNarratedClassroom() {
  const AUDIO_BYTES = Uint8Array.from([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 0]);
  const LEGACY_BYTES = Uint8Array.from([0xff, 0xfb, 9, 8, 7]);
  const VIDEO_BYTES = Uint8Array.from([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 1, 2]);
  const legacyUrl = 'https://cdn.example/narration/legacy.mp3';
  const scenes = standaloneFixtureScenes(STAGE_ID).map((scene) =>
    scene.type === 'slide'
      ? ({
          ...withSlideElements(
            scene,
            (elements) =>
              [
                ...elements,
                {
                  type: 'video',
                  id: 'clip',
                  left: 0,
                  top: 0,
                  width: 160,
                  height: 90,
                  rotate: 0,
                  src: 'gen_vid_1',
                  mediaRef: 'gen_vid_1',
                  poster: 'poster-1',
                  autoplay: false,
                },
              ] as PPTElement[],
          ),
          actions: [
            { id: 'sp', type: 'spotlight', elementId: 'leaf', dimOpacity: 0.6 },
            { id: 's1', type: 'speech', text: 'Stored narration.', audioId: 'aud-1' },
            { id: 'v1', type: 'play_video', elementId: 'clip' },
            { id: 's2', type: 'speech', text: 'Legacy narration.', audioUrl: legacyUrl },
            { id: 's3', type: 'speech', text: 'No audio at all.' },
            { id: 's4', type: 'speech', text: 'Lost audio.', audioId: 'aud-missing' },
          ],
        } as Scene)
      : scene,
  );
  stored.set('aud-1', { mime: 'audio/mpeg', bytes: AUDIO_BYTES });
  stored.set('gen_vid_1', { mime: 'video/mp4', bytes: VIDEO_BYTES });
  online.set(legacyUrl, { mime: 'audio/mpeg', bytes: LEGACY_BYTES });
  return { scenes, AUDIO_BYTES, LEGACY_BYTES, VIDEO_BYTES };
}

beforeEach(() => {
  page.maxBytes = 400 * 1024 * 1024;
  page.assets.length = 0;
  fetched.length = 0;
  stored.clear();
  online.clear();
  stored.set(DEFAULT_FIXTURE_MEDIA.archivedImageRef, PNG);
  stored.set('poster-1', PNG);
  online.set(DEFAULT_FIXTURE_MEDIA.remoteImageUrl, PNG);
});

describe('standalone HTML export', () => {
  it('embeds the manifest so markup inside content cannot break out of its script', async () => {
    const { html } = await exportFixture();

    // Only the real element boundaries close a script: 2 JSON blocks, the
    // charts runtime and the player.
    expect(html.match(/<\/script>/g)).toHaveLength(4);
    expect(html.match(/<!--/g)).toBeNull();

    const manifest = embeddedJson<ClassroomManifest>(html, STANDALONE_MANIFEST_ELEMENT_ID);
    expect(manifest.stage.name).toBe('Photosynthesis: <Light> & "Life"');
    const quiz = manifest.scenes.find((scene) => scene.type === 'quiz')!;
    expect(quiz.content.type === 'quiz' && quiz.content.questions[1].question).toBe(
      'Which are inputs of photosynthesis? </script><!-- not markup -->',
    );
    expect(html).toContain('<title>Photosynthesis: &lt;Light&gt; &amp; &quot;Life&quot;</title>');
  });

  it('sets a restrictive CSP before any script or style', async () => {
    const { html } = await exportFixture();
    const cspIndex = html.indexOf('http-equiv="Content-Security-Policy"');
    expect(cspIndex).toBeGreaterThan(-1);
    expect(cspIndex).toBeLessThan(html.indexOf('<style'));
    expect(cspIndex).toBeLessThan(html.indexOf('<script'));
    expect(html).toContain(`content="${STANDALONE_HTML_CSP}"`);
    expect(STANDALONE_HTML_CSP).toContain("default-src 'none'");
    expect(STANDALONE_HTML_CSP).toContain("connect-src 'none'");
    expect(STANDALONE_HTML_CSP).not.toMatch(/https?:/);
  });

  it('includes every scene in play order', async () => {
    const { html } = await exportFixture();
    const manifest = embeddedJson<ClassroomManifest>(html, STANDALONE_MANIFEST_ELEMENT_ID);
    expect(manifest.scenes.map((scene) => scene.type)).toEqual([
      'slide',
      'interactive',
      'quiz',
      'pbl',
    ]);
  });

  it('embeds slide images as data URIs and leaves no external image URL', async () => {
    const { html, notices } = await exportFixture();
    const manifest = embeddedJson<ClassroomManifest>(html, STANDALONE_MANIFEST_ELEMENT_ID);
    const sources = imageSources(manifest);
    expect(sources).toHaveLength(2);
    for (const src of sources) expect(src).toBe(`data:image/png;base64,${FIXTURE_PNG_BASE64}`);
    expect(html).not.toContain(DEFAULT_FIXTURE_MEDIA.remoteImageUrl);
    expect(html).not.toContain(DEFAULT_FIXTURE_MEDIA.archivedImageRef);
    expect(notices.missingMedia).toBe(0);
    // The media index only describes archive payloads, which the file does not carry.
    expect(manifest.mediaIndex).toEqual({});
  });

  it('drops and reports images whose bytes resolve nowhere', async () => {
    online.clear();
    const { html, notices } = await exportFixture();
    const manifest = embeddedJson<ClassroomManifest>(html, STANDALONE_MANIFEST_ELEMENT_ID);
    expect(notices.missingMedia).toBe(1);
    expect(imageSources(manifest)).toEqual([`data:image/png;base64,${FIXTURE_PNG_BASE64}`, '']);
    expect(html).not.toContain(DEFAULT_FIXTURE_MEDIA.remoteImageUrl);
  });

  it('patches interactive HTML for the sandboxed iframe', async () => {
    const { html } = await exportFixture();
    const manifest = embeddedJson<ClassroomManifest>(html, STANDALONE_MANIFEST_ELEMENT_ID);
    const interactive = manifest.scenes.find((scene) => scene.type === 'interactive')!;
    expect(interactive.content.type).toBe('interactive');
    const content = interactive.content as { html?: string };
    expect(content.html).toContain('data-iframe-patch');
    expect(content.html).toContain('data-maic-media-document="standalone-1"');
    expect(content.html).toContain('Light intensity lab');
  });

  it('derives the standalone sandbox from the shared fence module', () => {
    const scene = readFileSync(
      path.join(process.cwd(), 'lib/standalone-player/scenes/InteractiveScene.tsx'),
      'utf8',
    );
    expect(scene).toContain('fencedPageSandbox(');
    expect(scene).not.toContain('allow-scripts');
    expect(STANDALONE_INTERACTIVE_SANDBOX).not.toContain('allow-same-origin');
  });

  it('links PBL scenes to the online classroom only when a URL is given', async () => {
    const withUrl = await exportFixture({ classroomUrl: 'https://maic.example/classroom/abc' });
    expect(
      embeddedJson<StandalonePlayerConfig>(withUrl.html, STANDALONE_CONFIG_ELEMENT_ID).classroomUrl,
    ).toBe('https://maic.example/classroom/abc');

    const without = await exportFixture();
    const config = embeddedJson<StandalonePlayerConfig>(without.html, STANDALONE_CONFIG_ELEMENT_ID);
    expect(config).not.toHaveProperty('classroomUrl');
    expect(config.strings.pblContinueOnline).toBe('Continue this project online');
  });

  it('ships the charts runtime only when a slide has a chart', async () => {
    const full = await exportFixture();
    expect(full.html).toContain(CHARTS_SCRIPT);

    const slideOnly = standaloneFixtureScenes(STAGE_ID)
      .filter((scene) => scene.type === 'slide')
      .map((scene) =>
        withSlideElements(scene, (elements) => elements.filter((e) => e.type !== 'chart')),
      );
    page.assets.length = 0;
    const lean = await exportFixture({}, slideOnly);
    expect(lean.html).not.toContain(CHARTS_SCRIPT);
    expect(page.assets).toHaveLength(2);
  });

  it('ships the math fonts only when quiz text or slides contain math', async () => {
    // The fixture quiz is plain prose.
    expect((await exportFixture()).html).not.toContain(MATH_FONTS);

    const withMath = standaloneFixtureScenes(STAGE_ID).map((scene) =>
      scene.content.type === 'quiz'
        ? ({
            ...scene,
            content: {
              ...scene.content,
              questions: [
                ...scene.content.questions,
                {
                  id: 'q-math',
                  type: 'single',
                  question: 'Solve $x^2 = 4$ for positive $x$.',
                  options: [
                    { value: 'A', label: '2' },
                    { value: 'B', label: '4' },
                  ],
                  answer: ['A'],
                },
              ],
            },
          } as Scene)
        : scene,
    );
    expect((await exportFixture({}, withMath)).html).toContain(MATH_FONTS);
  });
});

const INJECTED_TEXT = `<p><img src="x" onerror="document.body.setAttribute('data-pwned','1')">Hello</p>`;
const INJECTED_IFRAME = `<p><iframe srcdoc="<script>parent.document.body.setAttribute('data-pwned','1')</script>"></iframe>Shape</p>`;
const INJECTED_META = `<meta http-equiv="refresh" content="0;url=https://evil.example/"><p>Cell</p>`;

describe('standalone HTML export content safety', () => {
  function injectedScenes(): Scene[] {
    return standaloneFixtureScenes(STAGE_ID).map((scene) =>
      withSlideElements(
        scene,
        (elements) =>
          [
            ...elements,
            {
              type: 'text',
              id: 'evil-text',
              left: 0,
              top: 0,
              width: 100,
              height: 40,
              rotate: 0,
              content: INJECTED_TEXT,
              defaultFontName: 'Arial',
              defaultColor: '#000',
            },
            {
              type: 'shape',
              id: 'evil-shape',
              left: 0,
              top: 0,
              width: 100,
              height: 40,
              rotate: 0,
              viewBox: [200, 200],
              path: 'M 0 0 L 200 0 L 200 200 Z',
              fixedRatio: false,
              fill: '#fff',
              text: {
                content: INJECTED_IFRAME,
                defaultFontName: 'Arial',
                defaultColor: '#000',
                align: 'middle',
              },
            },
            {
              type: 'table',
              id: 'evil-table',
              left: 0,
              top: 0,
              width: 100,
              height: 40,
              rotate: 0,
              outline: { width: 1, style: 'solid', color: '#000' },
              colWidths: [1],
              cellMinHeight: 20,
              data: [[{ id: 'c1', colspan: 1, rowspan: 1, text: INJECTED_META }]],
            },
            {
              type: 'latex',
              id: 'evil-latex',
              left: 0,
              top: 0,
              width: 100,
              height: 40,
              rotate: 0,
              latex: 'x',
              html: '<span class="katex">x</span><img src="x" onerror="alert(1)">',
              path: '',
              color: '#000',
              strokeWidth: 1,
              viewBox: [0, 0],
              fixedRatio: true,
            },
          ] as PPTElement[],
      ),
    );
  }

  it('sanitizes slide rich text before it reaches the player document', async () => {
    const { html } = await exportFixture({}, injectedScenes());
    const manifest = embeddedJson<ClassroomManifest>(html, STANDALONE_MANIFEST_ELEMENT_ID);
    const slideJson = JSON.stringify(slideOf(manifest));
    for (const marker of [
      'onerror',
      'data-pwned',
      '<iframe',
      'srcdoc',
      '<meta',
      'http-equiv',
      '<img',
    ]) {
      expect(slideJson).not.toContain(marker);
    }
    const byId = new Map(slideOf(manifest).elements.map((e) => [e.id, e]));
    expect(byId.get('evil-text')).toMatchObject({ content: '<p>Hello</p>' });
    expect(JSON.stringify(byId.get('evil-shape'))).toContain('Shape');
    expect(JSON.stringify(byId.get('evil-table'))).toContain('Cell');
    expect(byId.get('evil-latex')).toMatchObject({ html: '<span class="katex">x</span>' });
  });

  it('leaves no external address in rich text, styles or chart point images', async () => {
    const remotePoint = 'https://images.example.com/bar-fill.png';
    const deadPoint = 'https://images.example.com/missing.png';
    const scenes = standaloneFixtureScenes(STAGE_ID).map((scene) =>
      withSlideElements(
        scene,
        (elements) =>
          [
            ...elements.map((element) =>
              element.type === 'chart'
                ? {
                    ...element,
                    importedStyle: {
                      series: [{ pointImages: { '0': remotePoint, '1': deadPoint } }],
                    },
                  }
                : element,
            ),
            {
              type: 'text',
              id: 'rich',
              left: 0,
              top: 0,
              width: 100,
              height: 40,
              rotate: 0,
              content:
                '<p style="background-image: url(https://images.example.com/bg.png); color: red">Hi <img src="https://images.example.com/inline.png"></p>',
              defaultFontName: 'Arial',
              defaultColor: '#000',
            },
          ] as PPTElement[],
      ),
    );
    online.set(remotePoint, PNG);
    const { html, notices } = await exportFixture({}, scenes);
    const manifest = embeddedJson<ClassroomManifest>(html, STANDALONE_MANIFEST_ELEMENT_ID);
    expect(JSON.stringify(manifest)).not.toMatch(/https?:\/\/images\.example\.com/);
    const chart = slideOf(manifest).elements.find((e) => e.type === 'chart');
    expect(chart).toMatchObject({
      importedStyle: {
        series: [{ pointImages: { '0': `data:image/png;base64,${FIXTURE_PNG_BASE64}` } }],
      },
    });
    // The point that is gone, and what the sanitizer drops: reported, not lost silently.
    expect(notices.missingMedia).toBe(3);
    const rich = slideOf(manifest).elements.find((e) => e.id === 'rich');
    expect(rich).toMatchObject({ content: '<p style="color:red">Hi </p>' });
  });

  it('fetches a reference once even when several slots name it', async () => {
    const shared = DEFAULT_FIXTURE_MEDIA.remoteImageUrl;
    const scenes = standaloneFixtureScenes(STAGE_ID).map((scene) =>
      scene.content.type === 'slide'
        ? ({
            ...scene,
            content: {
              ...scene.content,
              canvas: {
                ...scene.content.canvas,
                background: { type: 'image', image: { src: shared, size: 'cover' } },
              },
            },
          } as Scene)
        : scene,
    );
    await exportFixture({}, scenes);
    expect(fetched.filter((url) => url === shared)).toHaveLength(1);
  });

  it('leaves out data the player does not use', async () => {
    const scenes = standaloneFixtureScenes(STAGE_ID).map((scene) =>
      scene.type === 'slide'
        ? ({
            ...scene,
            multiAgent: {
              enabled: true,
              agentIds: ['agent-1'],
              directorPrompt: 'Secret director prompt',
            },
            whiteboards: [{ id: 'wb', elements: [], secret: 'Secret whiteboard' }],
            actions: [
              ...(scene.actions ?? []),
              { id: 'wb-1', type: 'wb_draw_text', content: 'Secret board text', x: 0, y: 0 },
              {
                id: 'disc-1',
                type: 'discussion',
                topic: 'Why are leaves green?',
                prompt: 'Secret discussion prompt',
                agentId: 'agent-1',
              },
            ],
          } as unknown as Scene)
        : scene,
    );
    const stage = standaloneFixtureStage(STAGE_ID);
    Object.assign(stage, {
      generatedAgentConfigs: [
        {
          id: 'agent-1',
          name: 'Teacher',
          role: 'teacher',
          persona: 'Secret persona',
          avatar: '',
          color: '#000',
          priority: 1,
        },
      ],
      videoManifest: { gen_vid_1: { prompt: 'Secret video prompt' } },
    });
    const { html } = await exportFixture({}, scenes, stage);
    const manifest = embeddedJson<ClassroomManifest>(html, STANDALONE_MANIFEST_ELEMENT_ID);
    expect(manifest.agents).toEqual([]);
    expect(manifest.stage).not.toHaveProperty('videoManifest');
    for (const scene of manifest.scenes) {
      expect(scene).not.toHaveProperty('multiAgent');
      expect(scene).not.toHaveProperty('whiteboards');
    }
    // Playback actions stay, reduced to what the player replays: the
    // whiteboard action and the discussion's agent binding and prompt go.
    expect(manifest.scenes.find((scene) => scene.type === 'slide')?.actions).toEqual([
      { id: 'speech-1', type: 'speech', text: 'Let us look at photosynthesis.' },
      { id: 'disc-1', type: 'discussion', topic: 'Why are leaves green?' },
    ]);
    for (const secret of ['Secret', 'threads', 'submissions', 'agentIndex', 'agentId']) {
      expect(html).not.toContain(secret);
    }
  });

  it('resolves legacy PBL projects the way the classroom does and drops the legacy payload', async () => {
    const scenes = [{ ...legacyPBLSceneFixture, stageId: STAGE_ID }] as Scene[];
    const { html } = await exportFixture({}, scenes);
    const manifest = embeddedJson<ClassroomManifest>(html, STANDALONE_MANIFEST_ELEMENT_ID);
    const content = manifest.scenes[0].content as {
      projectV2?: { title: string; milestones: unknown[] };
      projectConfig?: unknown;
    };
    expect(content.projectConfig).toBeUndefined();
    expect(content.projectV2?.title).toBe('Community Garden Data Project');
    expect(content.projectV2?.milestones.length).toBeGreaterThan(0);
    expect(html).not.toContain('system_prompt');
  });

  it('leaves narration and videos out but keeps the pictures of the videos', async () => {
    const scenes = standaloneFixtureScenes(STAGE_ID).map((scene) =>
      withSlideElements(
        scene,
        (elements) =>
          [
            ...elements,
            {
              type: 'video',
              id: 'clip',
              left: 0,
              top: 0,
              width: 160,
              height: 90,
              rotate: 0,
              src: 'gen_vid_1',
              mediaRef: 'gen_vid_1',
              poster: 'gen_vid_1_poster',
              autoplay: false,
            },
          ] as PPTElement[],
      ),
    );
    stored.set('gen_vid_1', { mime: 'video/mp4', bytes: Uint8Array.of(1, 2, 3) });
    stored.set('gen_vid_1_poster', PNG);
    const { html, notices } = await exportFixture({}, scenes);

    const clip = slideOf(
      embeddedJson<ClassroomManifest>(html, STANDALONE_MANIFEST_ELEMENT_ID),
    ).elements.find((e) => e.id === 'clip');
    expect(clip).toMatchObject({ src: '', poster: `data:image/png;base64,${FIXTURE_PNG_BASE64}` });
    expect(clip).not.toHaveProperty('mediaRef');
    expect(notices.missingMedia).toBe(0);
    expect(html).not.toContain(STANDALONE_MEDIA_TABLE_ELEMENT_ID);
  });

  it('embeds narration (stored and legacy) and video bytes when narration is included', async () => {
    const { scenes, AUDIO_BYTES, LEGACY_BYTES, VIDEO_BYTES } = setupNarratedClassroom();
    const { html, notices } = await exportFixture({ narration: true }, scenes);
    expect(notices.missingMedia).toBe(1);

    const manifest = embeddedJson<ClassroomManifest>(html, STANDALONE_MANIFEST_ELEMENT_ID);
    const slideScene = manifest.scenes.find((scene) => scene.type === 'slide')!;
    expect(slideScene.actions).toEqual([
      { id: 'sp', type: 'spotlight', elementId: 'leaf', dimOpacity: 0.6 },
      { id: 's1', type: 'speech', text: 'Stored narration.', audioRef: 'audio/audio-1.mp3' },
      { id: 'v1', type: 'play_video', elementId: 'clip' },
      { id: 's2', type: 'speech', text: 'Legacy narration.', audioRef: 'audio/legacy-1.mp3' },
      { id: 's3', type: 'speech', text: 'No audio at all.' },
      { id: 's4', type: 'speech', text: 'Lost audio.' },
    ]);
    const clip = slideOf(manifest).elements.find((e) => e.id === 'clip');
    expect(clip).toMatchObject({
      src: '',
      mediaRef: 'media/asset-2.mp4',
      poster: `data:image/png;base64,${FIXTURE_PNG_BASE64}`,
    });

    const table = embeddedJson<StandaloneMediaTable>(html, STANDALONE_MEDIA_TABLE_ELEMENT_ID);
    expect(Object.keys(table).sort()).toEqual([
      'audio/audio-1.mp3',
      'audio/legacy-1.mp3',
      'media/asset-2.mp4',
    ]);
    const bytesOf = (key: string) => {
      const entry = table[key];
      const block = new RegExp(
        `<script type="application/octet-stream" id="${entry.embedded}">([^<]*)</script>`,
      ).exec(html);
      if (!block) throw new Error(`no block for ${key}`);
      return Uint8Array.from(Buffer.from(block[1], 'base64'));
    };
    expect(table['audio/audio-1.mp3'].mimeType).toBe('audio/mpeg');
    expect(table['media/asset-2.mp4'].mimeType).toBe('video/mp4');
    expect(bytesOf('audio/audio-1.mp3')).toEqual(AUDIO_BYTES);
    expect(bytesOf('audio/legacy-1.mp3')).toEqual(LEGACY_BYTES);
    expect(bytesOf('media/asset-2.mp4')).toEqual(VIDEO_BYTES);

    // Still nothing to fetch: no source URL, prompt or archive index survives.
    expect(html).not.toContain('cdn.example');
    expect(html).not.toContain('Secret');
    expect(html).not.toContain('mediaIndex":{"');
    expect(html).toContain(`content="${STANDALONE_HTML_CSP}"`);
  });
});

describe('standalone HTML export media policy', () => {
  const VIDEO_BYTES = Uint8Array.from([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 7, 7]);
  const interactiveWithMedia = `<!doctype html><html><body>
<img src="https://assets.example/diagram.png">
<video src="https://assets.example/clip.mp4" poster="https://assets.example/poster.png"></video>
<video><source src="https://assets.example/other.webm" type="video/webm"></video>
<audio src="data:audio/mpeg;base64,SUQzBAAAAAAA"></audio>
<picture><source srcset="https://assets.example/a.webp"><img src="https://assets.example/b.png"></picture>
</body></html>`;

  function withInteractiveMedia(): Scene[] {
    return standaloneFixtureScenes(STAGE_ID).map((scene) =>
      scene.type === 'interactive'
        ? ({ ...scene, content: { ...scene.content, html: interactiveWithMedia } } as Scene)
        : scene,
    );
  }

  function serveAssets() {
    const host = 'https://assets.example';
    for (const name of ['clip.mp4', 'other.webm', 'a.webp', 'b.png', 'diagram.png', 'poster.png']) {
      const type = name.split('.')[1]!;
      const video = type === 'mp4' || type === 'webm';
      online.set(`${host}/${name}`, {
        mime: `${video ? 'video' : 'image'}/${type}`,
        bytes: video ? VIDEO_BYTES : PNG_BYTES,
      });
    }
  }

  function interactiveHtml(html: string): string {
    const manifest = embeddedJson<ClassroomManifest>(html, STANDALONE_MANIFEST_ELEMENT_ID);
    const scene = manifest.scenes.find((entry) => entry.type === 'interactive')!;
    if (scene.content.type !== 'interactive') throw new Error('expected interactive');
    return scene.content.html ?? '';
  }

  it('without narration ships no audio or video payload, interactive pages included', async () => {
    serveAssets();
    const { html } = await exportFixture({}, withInteractiveMedia());
    expect(fetched).not.toContain('https://assets.example/clip.mp4');
    expect(fetched).not.toContain('https://assets.example/other.webm');
    const page = interactiveHtml(html);
    expect(page).not.toMatch(/data:(audio|video)\//);
    expect(page).not.toContain('assets.example/clip.mp4');
    expect(page).not.toContain('assets.example/other.webm');
    // The page keeps its other assets, inlined: images and the video poster.
    expect(page).toContain('<video');
    expect(page).not.toContain('https://assets.example/diagram.png');
    expect(page).not.toContain('https://assets.example/poster.png');
    expect(page).toMatch(/srcset="data:image\/webp/);
    expect(html).not.toMatch(/data:(audio|video)\//);
  });

  it('with narration interactive pages keep their clips, inlined', async () => {
    serveAssets();
    const { html } = await exportFixture({ narration: true }, withInteractiveMedia());
    const page = interactiveHtml(html);
    expect(page).toContain('data:video/mp4;base64,');
    expect(page).toContain('data:video/webm;base64,');
    expect(page).toContain('data:audio/mpeg;base64,SUQzBAAAAAAA');
  });

  it('stripMediaPayloads keeps picture sources and media elements without payloads', () => {
    const html =
      '<video src="blob:x"></video><audio src="clip.mp3"></audio>' +
      '<picture><source src="https://a.example/p.png"></picture>';
    expect(stripMediaPayloads(html)).toBe(
      '<video ></video><audio src="clip.mp3"></audio>' +
        '<picture><source src="https://a.example/p.png"></picture>',
    );
  });

  it('stripMediaPayloads strips data: sources whatever MIME they declare', () => {
    const html =
      '<audio src="data:application/octet-stream;base64,SUQzBAAA"></audio>' +
      '<video><source src="data:;base64,AAAA"></video><img src="data:image/png;base64,iVBO">';
    const stripped = stripMediaPayloads(html);
    expect(stripped).not.toContain('SUQzBAAA');
    expect(stripped).not.toContain('AAAA');
    expect(stripped).toContain('<img src="data:image/png;base64,iVBO">');
  });

  it('stripMediaPayloads recurses into nested srcdoc documents', () => {
    const inner = '<p>Inner &amp; more</p><video src="data:video/mp4;base64,AAAAGGZ0"></video>';
    const innermost = '<audio src="https://media.example/a.mp3"></audio>';
    const middle = `<iframe srcdoc="${innermost.replace(/"/g, '&quot;')}"></iframe>${inner}`;
    const html = `<iframe srcdoc="${middle.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}"></iframe>`;
    const stripped = stripMediaPayloads(html);
    expect(stripped).not.toContain('AAAAGGZ0');
    expect(stripped).not.toContain('media.example');
    // The nested documents survive (re-escaped) apart from their media.
    const outer = new DOMParser().parseFromString(stripped, 'text/html');
    const middleDoc = outer.querySelector('iframe')!.getAttribute('srcdoc')!;
    expect(middleDoc).toContain('<p>Inner &amp; more</p>');
    expect(middleDoc).toContain('<video');
  });

  it('stripMediaPayloads drops srcdoc documents nested too deep to inspect', () => {
    let html = '<video src="data:video/mp4;base64,DEEP"></video>';
    for (let level = 0; level < 6; level++) {
      html = `<iframe srcdoc="${html.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}"></iframe>`;
    }
    expect(stripMediaPayloads(html)).not.toContain('DEEP');
  });

  function withDirectVideo(src: string): Scene[] {
    return standaloneFixtureScenes(STAGE_ID).map((scene) =>
      withSlideElements(
        scene,
        (elements) =>
          [
            ...elements,
            {
              type: 'video',
              id: 'direct',
              left: 0,
              top: 0,
              width: 160,
              height: 90,
              rotate: 0,
              src,
              autoplay: false,
            },
          ] as PPTElement[],
      ),
    );
  }

  it('fetches and embeds a direct slide video URL no stored asset backs', async () => {
    const url = 'https://videos.example/lesson/clip.mp4';
    online.set(url, { mime: 'video/mp4', bytes: VIDEO_BYTES });
    const { html, notices } = await exportFixture({ narration: true }, withDirectVideo(url));
    expect(notices.missingMedia).toBe(0);
    const manifest = embeddedJson<ClassroomManifest>(html, STANDALONE_MANIFEST_ELEMENT_ID);
    expect(slideOf(manifest).elements.find((e) => e.id === 'direct')).toMatchObject({
      src: '',
      mediaRef: 'media/linked-1.mp4',
    });
    const table = embeddedJson<StandaloneMediaTable>(html, STANDALONE_MEDIA_TABLE_ELEMENT_ID);
    expect(table['media/linked-1.mp4']).toMatchObject({ mimeType: 'video/mp4' });
    expect(html).not.toContain('videos.example');
  });

  it('reports a slide video whose bytes could not be fetched', async () => {
    const url = 'https://videos.example/lesson/gone.mp4';
    const { notices } = await exportFixture({ narration: true }, withDirectVideo(url));
    expect(notices.missingMedia).toBe(1);
  });

  it('does not fetch or report slide videos without narration (poster only)', async () => {
    const url = 'https://videos.example/clip.mp4';
    const { notices } = await exportFixture({}, withDirectVideo(url));
    expect(fetched).not.toContain(url);
    expect(notices.missingMedia).toBe(0);
  });

  function withSlideAudio(src: string) {
    return standaloneFixtureScenes(STAGE_ID).map((scene) =>
      scene.type === 'slide'
        ? ({
            ...withSlideElements(
              scene,
              (elements) =>
                [
                  ...elements,
                  {
                    type: 'audio',
                    id: 'bgm',
                    left: 0,
                    top: 0,
                    width: 10,
                    height: 10,
                    rotate: 0,
                    src,
                    fixedRatio: true,
                    color: '#000',
                    loop: false,
                    autoplay: false,
                  },
                ] as PPTElement[],
            ),
            actions: [{ id: 's', type: 'speech', text: 'Hi', audioId: 'aud-speech' }],
          } as Scene)
        : scene,
    );
  }

  it('counts a missing slide clip and missing narration once each', async () => {
    const { notices, html } = await exportFixture(
      { narration: true },
      withSlideAudio('aud-element'),
    );
    expect(notices.missingMedia).toBe(2);
    expect(html).not.toContain('aud-element');
  });

  it.each(['aud-element', 'https://cdn.example/clip.mp3', 'data:audio/mpeg;base64,SUQzKg=='])(
    'embeds slide audio from %s and counts only missing narration',
    async (src) => {
      const bytes = Uint8Array.from([73, 68, 51, 42]);
      const file = { mime: 'audio/mpeg', bytes };
      if (src === 'aud-element') stored.set(src, file);
      if (src.startsWith('https:')) online.set(src, file);
      const { html, notices } = await exportFixture({ narration: true }, withSlideAudio(src));
      const manifest = embeddedJson<ClassroomManifest>(html, STANDALONE_MANIFEST_ELEMENT_ID);
      const audio = slideOf(manifest).elements.find((e) => e.type === 'audio');
      expect(audio?.src).toBeTruthy();
      const table = embeddedJson<StandaloneMediaTable>(html, STANDALONE_MEDIA_TABLE_ELEMENT_ID);
      expect(table[audio!.src]).toMatchObject({
        mimeType: file.mime,
        embedded: expect.any(String),
      });
      expect(html).toContain(Buffer.from(bytes).toString('base64'));
      expect(html).not.toContain(src);
      expect(notices.missingMedia).toBe(1);
    },
  );

  it('skips slide audio without narration', async () => {
    const src = 'https://cdn.example/clip.mp3';
    const { html, notices } = await exportFixture({}, withSlideAudio(src));
    expect(fetched).not.toContain(src);
    expect(html).not.toContain(src);
    expect(notices.missingMedia).toBe(0);
  });

  it('counts slide audio towards the single-file limit and links it in the ZIP', async () => {
    const src = 'https://cdn.example/clip';
    const bytes = new Uint8Array(1024 * 1024);
    bytes.set([73, 68, 51, 42]);
    online.set(src, { mime: 'application/octet-stream', bytes });
    page.maxBytes = 2 * 1024 * 1024;
    const file = await exportFixture({ narration: true }, withSlideAudio(src));
    expect(file.zipped).toBe(true);
    const zip = await JSZip.loadAsync(file.bytes);
    const html = await zip.file('classroom.html')!.async('string');
    const manifest = embeddedJson<ClassroomManifest>(html, STANDALONE_MANIFEST_ELEMENT_ID);
    const audio = slideOf(manifest).elements.find((e) => e.type === 'audio')!;
    const table = embeddedJson<StandaloneMediaTable>(html, STANDALONE_MEDIA_TABLE_ELEMENT_ID);
    expect(table[audio.src]).toMatchObject({ mimeType: 'audio/mpeg', src: audio.src });
    expect((await zip.file(audio.src)!.async('nodebuffer')).equals(bytes)).toBe(true);
  });
});

describe('prepareStandaloneManifest', () => {
  it('keeps only poster frames for video and drops audio sources', () => {
    const manifest = {
      formatVersion: 1,
      exportedAt: '',
      appVersion: '',
      stage: { name: 'x', createdAt: 0, updatedAt: 0 },
      agents: [],
      mediaIndex: {},
      scenes: [
        {
          type: 'slide',
          title: 'Video',
          order: 0,
          content: {
            type: 'slide',
            canvas: {
              id: 's',
              viewportSize: 1000,
              viewportRatio: 0.5625,
              theme: { backgroundColor: '#fff', themeColors: [], fontColor: '#000', fontName: '' },
              background: {
                type: 'image',
                image: { src: 'https://cdn.example/bg.png', size: 'cover' },
              },
              elements: [
                {
                  type: 'video',
                  id: 'v',
                  left: 0,
                  top: 0,
                  width: 10,
                  height: 10,
                  rotate: 0,
                  src: 'https://cdn.example/v.mp4',
                  mediaRef: 'gen_vid_1',
                  poster: 'poster-1',
                  autoplay: false,
                },
                {
                  type: 'audio',
                  id: 'a',
                  left: 0,
                  top: 0,
                  width: 10,
                  height: 10,
                  rotate: 0,
                  src: 'https://cdn.example/a.mp3',
                  fixedRatio: true,
                  color: '#000',
                  loop: false,
                  autoplay: false,
                },
              ],
            },
          },
        },
      ],
    } as unknown as ClassroomManifest;
    const { manifest: prepared, unresolved } = prepareStandaloneManifest(
      manifest,
      { dataUris: new Map([['poster-1', 'data:image/jpeg;base64,AAAA']]) },
      new Set(),
    );
    const scene = prepared.scenes[0];
    if (scene.content.type !== 'slide') throw new Error('expected slide');
    const [video, audio] = scene.content.canvas.elements;
    expect(video).toMatchObject({ type: 'video', src: '', poster: 'data:image/jpeg;base64,AAAA' });
    expect(video).not.toHaveProperty('mediaRef');
    expect(audio).toMatchObject({ type: 'audio', src: '' });
    expect(scene.content.canvas.background).toMatchObject({ type: 'solid' });
    expect(unresolved).toEqual(['https://cdn.example/bg.png']);
    expect(JSON.stringify(prepared)).not.toContain('cdn.example');
  });

  it('names shipped video bytes by archive path and lists the playback media used', () => {
    const manifest = {
      formatVersion: 1,
      exportedAt: '',
      appVersion: '',
      stage: { name: 'x', createdAt: 0, updatedAt: 0 },
      agents: [],
      mediaIndex: {},
      scenes: [
        {
          type: 'slide',
          title: 'Video',
          order: 0,
          content: {
            type: 'slide',
            canvas: {
              id: 's',
              viewportSize: 1000,
              viewportRatio: 0.5625,
              theme: { backgroundColor: '#fff', themeColors: [], fontColor: '#000', fontName: '' },
              elements: [
                {
                  type: 'video',
                  id: 'v',
                  left: 0,
                  top: 0,
                  width: 10,
                  height: 10,
                  rotate: 0,
                  src: 'gen_vid_1',
                  mediaRef: 'gen_vid_1',
                  autoplay: false,
                },
              ],
            },
          },
          actions: [
            { id: 's', type: 'speech', text: 'Look', audioRef: 'audio/audio-1.mp3' },
            { id: 'p', type: 'play_video', elementId: 'v' },
          ],
        },
      ],
    } as unknown as ClassroomManifest;
    const { manifest: prepared, playbackMedia } = prepareStandaloneManifest(
      manifest,
      {
        dataUris: new Map(),
        playback: {
          audio: new Set(['audio/audio-1.mp3']),
          clips: new Map([['gen_vid_1', 'media/asset-1.mp4']]),
        },
      },
      new Set(),
    );
    const scene = prepared.scenes[0];
    if (scene.content.type !== 'slide') throw new Error('expected slide');
    expect(scene.content.canvas.elements[0]).toMatchObject({
      src: '',
      mediaRef: 'media/asset-1.mp4',
    });
    expect(scene.actions).toHaveLength(2);
    expect(playbackMedia).toEqual(['audio/audio-1.mp3', 'media/asset-1.mp4']);
  });

  it('wraps a fenced interactive page even after asset processing hid its CSP meta', () => {
    const policy =
      "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'";
    const processed = `<!doctype html><html><head><link data-openmaic-katex="2" rel="stylesheet" href="katex.css"><meta http-equiv="Content-Security-Policy" content="${policy}"></head><body>\\(x\\)</body></html>`;
    const manifest = {
      formatVersion: 1,
      exportedAt: '2026-01-01T00:00:00.000Z',
      appVersion: '0.0.0',
      stage: { name: 'Demo', createdAt: 0, updatedAt: 0 },
      agents: [],
      mediaIndex: {},
      scenes: [
        {
          type: 'interactive',
          title: 'Math',
          order: 4,
          content: { type: 'interactive', html: processed },
        },
      ],
    } as unknown as ClassroomManifest;
    const { manifest: prepared } = prepareStandaloneManifest(
      manifest,
      { dataUris: new Map() },
      new Set([0]),
    );
    const content = prepared.scenes[0].content;
    if (content.type !== 'interactive') throw new Error('expected interactive');
    expect(content.html).toContain('data-maic-page');
  });
});

describe('prepareStandaloneActions', () => {
  it('keeps replayed actions in order, reduced to the fields the player reads', () => {
    const actions = [
      { id: 'a', type: 'spotlight', elementId: 'e1', dimOpacity: 0.4, title: 'x' },
      {
        id: 'b',
        type: 'speech',
        text: 'Hello',
        audioRef: 'audio/audio-1.mp3',
        voice: 'v',
        speed: 1.2,
        audioInvalidated: false,
      },
      { id: 'c', type: 'laser', elementId: 'e2', color: '#00f' },
      { id: 'd', type: 'wb_open' },
      { id: 'e', type: 'wb_draw_text', content: 'x', x: 0, y: 0 },
      { id: 'f', type: 'play_video', elementId: 'clip' },
      { id: 'g', type: 'widget_setState', state: { k: 1 }, content: 'Now' },
      { id: 'h', type: 'widget_highlight', target: '#x' },
      { id: 'i', type: 'discussion', topic: 'T', prompt: 'P', agentIndex: 0 },
      { id: 'j', type: 'teleport' },
    ] as unknown as ManifestAction[];
    const used: string[] = [];
    const prepared = prepareStandaloneActions(actions, new Set(['audio/audio-1.mp3']), {
      usePlaybackMedia: (path) => used.push(path),
    });
    expect(prepared).toEqual([
      { id: 'a', type: 'spotlight', elementId: 'e1', dimOpacity: 0.4 },
      { id: 'b', type: 'speech', text: 'Hello', audioRef: 'audio/audio-1.mp3' },
      { id: 'c', type: 'laser', elementId: 'e2', color: '#00f' },
      { id: 'f', type: 'play_video', elementId: 'clip' },
      { id: 'g', type: 'widget_setState', state: { k: 1 }, content: 'Now' },
      { id: 'h', type: 'widget_highlight', target: '#x' },
      { id: 'i', type: 'discussion', topic: 'T' },
    ]);
    expect(used).toEqual(['audio/audio-1.mp3']);
  });

  it('drops an audioRef whose bytes do not ship, keeping the text for the reading timer', () => {
    const actions = [
      { id: 'b', type: 'speech', text: 'Hello', audioRef: 'audio/audio-1.mp3' },
    ] as unknown as ManifestAction[];
    expect(prepareStandaloneActions(actions, undefined)).toEqual([
      { id: 'b', type: 'speech', text: 'Hello' },
    ]);
    expect(prepareStandaloneActions(actions, new Set(['audio/audio-2.mp3']))).toEqual([
      { id: 'b', type: 'speech', text: 'Hello' },
    ]);
  });
});

describe('assembleStandaloneHtml', () => {
  const base = {
    manifest: {
      formatVersion: 1,
      exportedAt: '',
      appVersion: '',
      stage: { name: 'x', createdAt: 0, updatedAt: 0 },
      agents: [],
      scenes: [],
      mediaIndex: {},
    } as ClassroomManifest,
    config: { strings },
    playerStyle: '',
    lang: 'en-US',
  };

  it('refuses a player payload that would end its element', () => {
    expect(() => assembleStandaloneHtml({ ...base, playerScript: 'var s = "</script>";' })).toThrow(
      /player script/,
    );
    expect(() => assembleStandaloneHtml({ ...base, playerScript: 'var s = "<!--";' })).toThrow();
    expect(() =>
      assembleStandaloneHtml({ ...base, playerScript: '', playerStyle: 'a{}</style>' }),
    ).toThrow(/style sheet/);
  });

  it('carries the same no-script fallback in the ZIP variant, under its own CSP', () => {
    const html = assembleStandaloneHtml({ ...base, playerScript: '', linkedFiles: true });
    expect(html).toContain('data-testid="script-fallback"');
    expect(html).toContain('<noscript><p class="openmaic-message">[scriptRequired]</p></noscript>');
    expect(html).toContain(`content="${STANDALONE_HTML_LINKED_FILES_CSP}"`);
    // The fallback's styles are inline, which that policy allows.
    expect(STANDALONE_HTML_LINKED_FILES_CSP).toContain("style-src 'unsafe-inline'");
  });

  it('carries a static no-script message that paints only once the player script is next', () => {
    const html = assembleStandaloneHtml({
      ...base,
      playerScript: 'window.__p = 1;',
      embeddedMedia: [{ key: 'audio/a.mp3', mimeType: 'audio/mpeg', base64: 'SUQz' }],
    });
    const message = html.indexOf('data-testid="script-fallback"');
    expect(message).toBeGreaterThan(-1);
    // Not in the (empty) root, and after the data blocks, right before the player:
    // nothing shows while a large file is still being parsed.
    expect(html).toContain('<div id="openmaic-player"></div>');
    expect(message).toBeGreaterThan(html.indexOf('openmaic-media-1'));
    expect(message).toBeLessThan(html.indexOf('<script>window.__p'));
    expect(html.slice(message, html.indexOf('<script>window.__p'))).not.toContain('SUQz');
    expect(html).toContain('[scriptRequired]');
    expect(html).toContain('data-failed-text="[startFailed]"');
    // Backstop: hidden for the first seconds even if reached before the script runs.
    expect(html).toMatch(/\.openmaic-fallback\{opacity:0;animation:[^}]*2s/);
    // The empty root keeps the viewport's height otherwise, pushing the message off screen.
    expect(html).toContain('#openmaic-player:empty{display:none}');
    // With scripts disabled the copy above is hidden and the <noscript> one shows.
    expect(html).toContain('<noscript><style>.openmaic-fallback{display:none}</style></noscript>');
    expect(html).toContain('<noscript><p class="openmaic-message">[scriptRequired]</p></noscript>');
    expect(html).toContain(`content="${STANDALONE_HTML_CSP}"`);
  });

  it('escapes the fallback message', () => {
    const html = assembleStandaloneHtml({
      ...base,
      playerScript: '',
      config: { strings: { ...strings, scriptRequired: '<b>"x"</b>' } },
    });
    expect(html).not.toContain('<b>"x"</b>');
    expect(html).toContain('&lt;b&gt;&quot;x&quot;&lt;/b&gt;');
  });

  it('embeds media as non-executable base64 data blocks named by the media table', () => {
    const html = assembleStandaloneHtml({
      ...base,
      playerScript: '',
      embeddedMedia: [{ key: 'audio/audio-1.mp3', mimeType: 'audio/mpeg', base64: 'SUQzAQID' }],
    });
    expect(html).toContain(
      '<script type="application/octet-stream" id="openmaic-media-1">SUQzAQID</script>',
    );
    expect(embeddedJson<StandaloneMediaTable>(html, STANDALONE_MEDIA_TABLE_ELEMENT_ID)).toEqual({
      'audio/audio-1.mp3': { mimeType: 'audio/mpeg', embedded: 'openmaic-media-1' },
    });
    // The data blocks precede the player, so they are parsed when it runs.
    expect(html.indexOf('openmaic-media-1')).toBeLessThan(html.lastIndexOf('<script>'));
    expect(() =>
      assembleStandaloneHtml({
        ...base,
        playerScript: '',
        embeddedMedia: [{ key: 'k', mimeType: 'audio/mpeg', base64: '</script>' }],
      }),
    ).toThrow(/not base64/);
  });

  it('references linked media by src in a document with linked files', () => {
    const html = assembleStandaloneHtml({
      ...base,
      playerScript: '',
      linkedFiles: true,
      linkedMedia: [{ key: 'media/asset-1.mp4', mimeType: 'video/mp4', src: 'media/asset-1.mp4' }],
    });
    expect(embeddedJson<StandaloneMediaTable>(html, STANDALONE_MEDIA_TABLE_ELEMENT_ID)).toEqual({
      'media/asset-1.mp4': { mimeType: 'video/mp4', src: 'media/asset-1.mp4' },
    });
    expect(html).not.toContain('application/octet-stream');
    expect(html).toContain(`content="${STANDALONE_HTML_LINKED_FILES_CSP}"`);
    expect(html).not.toContain(`content="${STANDALONE_HTML_CSP}"`);
    // Without linked files, the single file's policy is used.
    expect(assembleStandaloneHtml({ ...base, playerScript: '' })).toContain(
      `content="${STANDALONE_HTML_CSP}"`,
    );
    // Linked media in a document whose policy would block it is refused.
    expect(() =>
      assembleStandaloneHtml({
        ...base,
        playerScript: '',
        linkedMedia: [{ key: 'k', mimeType: 'audio/mpeg', src: 'audio/k.mp3' }],
      }),
    ).toThrow(/linked files/);
  });

  it('pins both policies: only img-src and media-src differ, and nothing may be fetched', () => {
    expect(STANDALONE_HTML_CSP).toBe(
      "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' data: blob:; " +
        "style-src 'unsafe-inline' data:; img-src data: blob:; media-src data: blob:; " +
        'font-src data:; frame-src data: blob:; worker-src data: blob:; ' +
        "connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'",
    );
    expect(STANDALONE_HTML_LINKED_FILES_CSP).toBe(
      STANDALONE_HTML_CSP.replace('img-src data: blob:', "img-src 'self' data: blob:").replace(
        'media-src data: blob:',
        "media-src 'self' data: blob:",
      ),
    );
  });

  it('serializes JSON without raw angle brackets, ampersands or line separators', () => {
    const value = { text: '</script><!--<script>&\u2028\u2029' };
    const serialized = serializeJsonForHtmlScript(value);
    expect(serialized).not.toMatch(/[<>&\u2028\u2029]/);
    expect(JSON.parse(serialized)).toEqual(value);
  });
});

describe('standalone HTML ZIP variant', () => {
  async function readZip(bytes: Uint8Array) {
    const zip = await JSZip.loadAsync(bytes, { checkCRC32: true });
    const files = Object.keys(zip.files).sort();
    const read = async (file: string) => new Uint8Array(await zip.file(file)!.async('uint8array'));
    const text = async (file: string) => zip.file(file)!.async('string');
    return { zip, files, bytes: read, text };
  }

  /** The course as the ZIP it becomes when the single file would be too large. */
  async function zipOf(options: Options, scenes?: Scene[]) {
    page.maxBytes = 1024 * 1024;
    const file = await exportFixture(options, scenes);
    expect(file).toMatchObject({ zipped: true, name: 'course.zip' });
    return { notices: file.notices, ...(await readZip(file.bytes)) };
  }

  it('ships classroom.html, a README, the images and each clip as files, stored uncompressed', async () => {
    const { scenes, AUDIO_BYTES, LEGACY_BYTES, VIDEO_BYTES } = setupNarratedClassroom();
    const { zip, files, bytes, text, notices } = await zipOf({ narration: true }, scenes);
    expect(notices.missingMedia).toBe(1);
    expect(files).toEqual([
      'README.txt',
      'audio/audio-1.mp3',
      'audio/legacy-1.mp3',
      'classroom.html',
      'images/image-1.png',
      'images/image-2.png',
      'images/image-3.png',
      'media/asset-2.mp4',
    ]);
    // Stored entries, in the order a reader extracts them: the page first.
    expect(Object.keys(zip.files)[0]).toBe('classroom.html');
    for (const entry of Object.values(zip.files)) {
      expect(
        (entry as unknown as { _data: { compression: { magic: string } } })._data.compression.magic,
      ).toBe('\x00\x00');
    }
    expect(await bytes('audio/audio-1.mp3')).toEqual(AUDIO_BYTES);
    expect(await bytes('audio/legacy-1.mp3')).toEqual(LEGACY_BYTES);
    expect(await bytes('media/asset-2.mp4')).toEqual(VIDEO_BYTES);
    for (const image of ['images/image-1.png', 'images/image-2.png', 'images/image-3.png']) {
      expect(await bytes(image)).toEqual(PNG_BYTES);
    }
    expect(await text('README.txt')).toContain(STANDALONE_ZIP_README_EN);

    const html = await text('classroom.html');
    expect(embeddedJson<StandaloneMediaTable>(html, STANDALONE_MEDIA_TABLE_ELEMENT_ID)).toEqual({
      'audio/audio-1.mp3': { mimeType: 'audio/mpeg', src: 'audio/audio-1.mp3' },
      'audio/legacy-1.mp3': { mimeType: 'audio/mpeg', src: 'audio/legacy-1.mp3' },
      'media/asset-2.mp4': { mimeType: 'video/mp4', src: 'media/asset-2.mp4' },
    });
    expect(html).not.toContain('application/octet-stream');
    expect(html).not.toContain('data:image/png');
    expect(html).toContain(`content="${STANDALONE_HTML_LINKED_FILES_CSP}"`);
    expect(html).toContain("connect-src 'none'");
    // Every image slot and the poster name a shipped file by relative path.
    const manifest = embeddedJson<ClassroomManifest>(html, STANDALONE_MANIFEST_ELEMENT_ID);
    const clip = slideOf(manifest).elements.find((e) => e.id === 'clip') as { poster?: string };
    for (const src of [...imageSources(manifest), clip.poster!]) expect(files).toContain(src);
    expect(html).not.toContain('cdn.example');

    // Apart from the image sources, the manifest is the one the single file carries.
    page.maxBytes = 400 * 1024 * 1024;
    const single = await exportFixture({ narration: true }, scenes);
    const inlined = JSON.parse(
      JSON.stringify(manifest).replace(
        /"images\/image-\d+\.png"/g,
        JSON.stringify(`data:image/png;base64,${FIXTURE_PNG_BASE64}`),
      ),
    );
    expect({ ...inlined, exportedAt: '' }).toEqual({
      ...embeddedJson<ClassroomManifest>(single.html, STANDALONE_MANIFEST_ELEMENT_ID),
      exportedAt: '',
    });
  });

  it('refuses a course whose page alone is too large', async () => {
    page.maxBytes = 1000;
    await expect(exportFixture()).rejects.toMatchObject({ code: 'EXPORT_TOO_LARGE' });
  });

  it('refuses a course without pages', async () => {
    await expect(exportFixture({}, [])).rejects.toMatchObject({ code: 'EXPORT_EMPTY' });
  });

  it('has no media table without playback media', async () => {
    const { files, text } = await zipOf({});
    expect(files).toEqual([
      'README.txt',
      'classroom.html',
      'images/image-1.png',
      'images/image-2.png',
    ]);
    const html = await text('classroom.html');
    expect(html).not.toContain(STANDALONE_MEDIA_TABLE_ELEMENT_ID);
    expect(html).toContain(`content="${STANDALONE_HTML_LINKED_FILES_CSP}"`);
  });

  it('never lets a file overwrite classroom.html or README.txt, or leave the folder', async () => {
    const page = {
      manifest: {
        formatVersion: 1,
        exportedAt: '',
        appVersion: '',
        stage: { name: 'x', createdAt: 0, updatedAt: 0 },
        agents: [],
        scenes: [],
        mediaIndex: {},
      } as ClassroomManifest,
      config: { strings },
      playerScript: '',
      playerStyle: '',
      lang: 'en-US',
    };
    const blob = new Blob(['x'], { type: 'audio/mpeg' });
    for (const key of ['classroom.html', 'README.txt', '../evil.mp3', '/abs.mp3']) {
      await expect(
        buildStandaloneZip(page, { payloads: [{ key, mimeType: 'audio/mpeg', blob }] }),
      ).rejects.toThrow(/unusable file path/);
    }
    await expect(
      buildStandaloneZip(page, {
        payloads: [{ key: 'images/a.png', mimeType: 'image/png', blob }],
        files: [{ path: 'images/a.png', blob }],
      }),
    ).rejects.toThrow(/unusable file path/);
  });

  it('refuses, before computing any CRC, an archive above 4 GiB', async () => {
    const huge = new Blob(['x'], { type: 'video/mp4' });
    Object.defineProperty(huge, 'size', { value: 0xffffffff });
    const slice = vi.spyOn(huge, 'slice');
    const attempt = buildStandaloneZip(
      {
        manifest: {
          formatVersion: 1,
          exportedAt: '',
          appVersion: '',
          stage: { name: 'x', createdAt: 0, updatedAt: 0 },
          agents: [],
          scenes: [],
          mediaIndex: {},
        } as ClassroomManifest,
        config: { strings },
        playerScript: '',
        playerStyle: '',
        lang: 'en-US',
      },
      { payloads: [{ key: 'media/huge.mp4', mimeType: 'video/mp4', blob: huge }] },
    );
    await expect(attempt).rejects.toMatchObject({
      name: 'StandaloneHtmlTooLargeError',
      kind: 'archive',
    });
    expect(slice).not.toHaveBeenCalled();
  });

  describe('image sources', () => {
    const PNG_URI = `data:image/png;base64,${FIXTURE_PNG_BASE64}`;
    const SVG_URI = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><rect width="4" height="4" fill="red"/></svg>')}`;
    const OTHER_URI = 'data:application/x-unknown;base64,AAAA';
    const STORED = Uint8Array.from([1, 2, 3, 4, 5, 6]);

    const box = { left: 0, top: 0, width: 10, height: 10, rotate: 0 };
    const elements = [
      { ...box, type: 'image', id: 'a', src: PNG_URI, fixedRatio: true },
      { ...box, type: 'image', id: 'b', src: PNG_URI, fixedRatio: true },
      { ...box, type: 'image', id: 'c', src: OTHER_URI, fixedRatio: true },
      { ...box, type: 'image', id: 'd', src: 'img_stored', fixedRatio: true },
      {
        ...box,
        type: 'shape',
        id: 'e',
        viewBox: [1, 1],
        path: 'M0 0',
        fixedRatio: false,
        fill: '#000',
        pattern: SVG_URI,
      },
      { ...box, type: 'video', id: 'f', src: '', poster: PNG_URI, autoplay: false },
      {
        ...box,
        type: 'chart',
        id: 'g',
        chartType: 'bar',
        data: { labels: ['a'], legends: ['l'], series: [[1]] },
        themeColors: ['#000'],
        importedStyle: {
          series: [{ pointImages: { '0': 'img_chart', '1': PNG_URI, '2': 'img_stored' } }],
        },
      },
    ];
    const background = { type: 'image', image: { src: SVG_URI, size: 'cover' } };

    /** Both files of a course whose only slide has these elements. */
    async function both() {
      stored.set('img_stored', { mime: 'image/png', bytes: STORED });
      stored.set('img_chart', PNG);
      const slideScene = standaloneFixtureScenes(STAGE_ID).find(({ type }) => type === 'slide')!;
      const scene = withSlideElements(slideScene, () => elements as unknown as PPTElement[]);
      if (scene.content.type !== 'slide') throw new Error('expected slide');
      Object.assign(scene.content.canvas, { background });
      const single = await exportFixture({}, [scene]);
      const zip = await zipOf({}, [scene]);
      const manifestOf = (html: string) =>
        embeddedJson<ClassroomManifest>(html, STANDALONE_MANIFEST_ELEMENT_ID);
      return {
        single: manifestOf(single.html),
        zip: manifestOf(await zip.text('classroom.html')),
        files: zip.files.filter((file) => file.startsWith('images/')),
        bytes: zip.bytes,
      };
    }
    const elementOf = (manifest: ClassroomManifest, id: string) =>
      slideOf(manifest).elements.find((element) => element.id === id) as unknown as Record<
        string,
        unknown
      >;

    it('keeps chart point images inline in the ZIP: the chart wraps them in a data: SVG', async () => {
      const { zip, single, files } = await both();
      const points = (manifest: ClassroomManifest) =>
        (elementOf(manifest, 'g').importedStyle as { series: Array<{ pointImages: object }> })
          .series[0].pointImages;
      expect(points(zip)).toEqual({
        '0': PNG_URI,
        '1': PNG_URI,
        '2': `data:image/png;base64,${Buffer.from(STORED).toString('base64')}`,
      });
      expect(points(zip)).toEqual(points(single));
      // A ref named only by a chart (img_chart) ships no file; one also shown
      // as an image (img_stored) does: the stored image, the SVG and the PNG URI.
      expect(files).toHaveLength(3);
      expect(elementOf(zip, 'd').src).toMatch(/^images\/image-\d+\.png$/);
    });

    it('ships inline data: images, backgrounds, patterns and posters as files in the ZIP, once per URI', async () => {
      const { zip, single, files, bytes } = await both();
      const pathOf = (id: string, key = 'src') => elementOf(zip, id)[key] as string;
      expect(pathOf('a')).toMatch(/^images\/image-\d+\.png$/);
      expect(pathOf('b')).toBe(pathOf('a'));
      expect(pathOf('f', 'poster')).toBe(pathOf('a'));
      expect(pathOf('e', 'pattern')).toMatch(/^images\/image-\d+\.svg$/);
      const zipBackground = slideOf(zip).background as { image: { src: string } };
      expect(zipBackground.image.src).toBe(pathOf('e', 'pattern'));
      // A MIME type no file extension conveys stays inline.
      expect(pathOf('c')).toBe(OTHER_URI);
      expect(files).toHaveLength(3);
      expect(await bytes(pathOf('a'))).toEqual(PNG_BYTES);
      expect(await bytes(pathOf('d'))).toEqual(STORED);
      expect(new TextDecoder().decode(await bytes(pathOf('e', 'pattern')))).toContain(
        '<rect width="4"',
      );
      expect(JSON.stringify(zip)).not.toContain(SVG_URI);

      // The single file keeps every inline source exactly as it was.
      expect(elementOf(single, 'a').src).toBe(PNG_URI);
      expect(elementOf(single, 'e').pattern).toBe(SVG_URI);
      expect((slideOf(single).background as { image: { src: string } }).image.src).toBe(SVG_URI);
      expect(elementOf(single, 'f').poster).toBe(PNG_URI);
    });
  });

  it('encodes each path segment of a linked source', () => {
    expect(linkedMediaSrc('media/asset-1.mp4')).toBe('media/asset-1.mp4');
    expect(linkedMediaSrc('media/a b#?.mp4')).toBe('media/a%20b%23%3F.mp4');
  });

  it('writes the README in the UI locale, then English, once', () => {
    expect(standaloneZipReadme()).toBe(`﻿${STANDALONE_ZIP_README_EN}\r\n`);
    expect(standaloneZipReadme(STANDALONE_ZIP_README_EN)).toBe(standaloneZipReadme());
    expect(standaloneZipReadme('先解压')).toBe(`﻿先解压\r\n\r\n${STANDALONE_ZIP_README_EN}\r\n`);
    const en = JSON.parse(
      readFileSync(path.join(process.cwd(), 'lib/i18n/locales/en-US.json'), 'utf8'),
    ) as { export: { htmlZipReadme: string } };
    expect(en.export.htmlZipReadme).toBe(STANDALONE_ZIP_README_EN);
  });
});
