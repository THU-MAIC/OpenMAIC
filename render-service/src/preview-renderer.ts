/** Synchronous single-page preview rendering through Chromium. */
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { build } from 'esbuild';
import { parse, type DefaultTreeAdapterTypes } from 'parse5';
import type {
  Action,
  InteractiveContent,
  PBLContent,
  QuizContent,
  Scene,
  SlideContent,
} from '@openmaic/dsl';
import puppeteer from 'puppeteer-core';
import type { Browser, Frame, HTTPRequest, Page } from 'puppeteer-core';
import {
  hostedInteractiveLibraries,
  INTERACTIVE_PREVIEW_ORIGIN,
  type HostedInteractiveLibraries,
} from './hosted-interactive-libraries.js';
import { katexPreviewStylesheet } from './preview-katex.js';
import { previewElementBounds } from './preview-element-bounds.js';
import { UNTRUSTED_HTML_CSP, injectUntrustedHtmlCsp } from './untrusted-html-csp.js';
import {
  collectInteractiveRuntimeErrors,
  replayInteractiveActions,
  type InteractiveRuntimeError,
} from './interactive-runtime.js';

export type PreviewScene = Scene<
  Action,
  SlideContent | QuizContent | InteractiveContent | PBLContent
>;

export interface PreviewStageContext {
  id: string;
  name: string;
}

export interface PreviewViewport {
  width: number;
  height: number;
  deviceScaleFactor: number;
}

export interface PreviewRequest {
  scene: PreviewScene;
  stage: PreviewStageContext;
  viewport: PreviewViewport;
  signal: AbortSignal;
  deadlineMs: number;
  onTableBounds?: (header: string) => void;
  onTextBounds?: (header: string) => void;
}

export interface PreviewRenderer {
  render(request: PreviewRequest): Promise<Uint8Array>;
}

export type InteractiveRuntimeRequest = PreviewRequest & {
  scene: Extract<PreviewScene, { type: 'interactive' }>;
};

export class PreviewTimeoutError extends Error {}

const PREVIEW_PROTOCOL_TIMEOUT_BUFFER_MS = 1_000;
const BROWSER_CLOSE_GRACE_MS = 250;

function escapeAttribute(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

/** The stylesheet text is trusted (read from the installed KaTeX package). */
function htmlDocument(
  body: string,
  scene: PreviewScene,
  headStyles = '',
  baseUrl?: string,
): string {
  return `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${baseUrl ? `<base href="${escapeAttribute(baseUrl)}">` : ''}<style>*{box-sizing:border-box}html,body{margin:0;width:100%;height:100%;overflow:hidden}</style>${headStyles ? `<style data-preview-katex>${headStyles}</style>` : ''}</head>
<body data-scene-id="${escapeAttribute(scene.id)}">${body}</body></html>`;
}

function isElement(
  node: DefaultTreeAdapterTypes.ChildNode,
): node is DefaultTreeAdapterTypes.Element {
  return !node.nodeName.startsWith('#');
}

function insertAt(html: string, offset: number, injection: string): string {
  return html.slice(0, offset) + injection + html.slice(offset);
}

/** Inject markup first in the parsed head without importing app-side code. */
function injectIntoDocumentHead(html: string, injection: string): string {
  const document = parse(html, { sourceCodeLocationInfo: true });
  const htmlElement = document.childNodes.find(
    (node): node is DefaultTreeAdapterTypes.Element => isElement(node) && node.tagName === 'html',
  );
  const headElement = htmlElement?.childNodes.find(
    (node): node is DefaultTreeAdapterTypes.Element => isElement(node) && node.tagName === 'head',
  );
  const explicitHeadEnd = headElement?.sourceCodeLocation?.startTag?.endOffset;
  if (explicitHeadEnd !== undefined) return insertAt(html, explicitHeadEnd, injection);

  const firstHeadChildOffset = headElement?.childNodes.reduce<number | undefined>((first, node) => {
    const offset = node.sourceCodeLocation?.startOffset;
    if (offset === undefined) return first;
    return first === undefined ? offset : Math.min(first, offset);
  }, undefined);
  if (firstHeadChildOffset !== undefined) return insertAt(html, firstHeadChildOffset, injection);

  const explicitHtmlEnd = htmlElement?.sourceCodeLocation?.startTag?.endOffset;
  if (explicitHtmlEnd !== undefined) {
    return insertAt(html, explicitHtmlEnd, `<head>${injection}</head>`);
  }

  const doctype = document.childNodes.find((node) => node.nodeName === '#documentType');
  const doctypeEnd = doctype?.sourceCodeLocation?.endOffset;
  if (doctypeEnd !== undefined) return insertAt(html, doctypeEnd, `<head>${injection}</head>`);
  return `<head>${injection}</head>${html}`;
}

/**
 * Standalone counterpart of the app's `patchHtmlForIframe` storage behavior.
 * The sandbox intentionally omits allow-same-origin, so real Web Storage can
 * throw SecurityError; install in-memory stores before authored scripts run.
 */
const STORAGE_SHIM = `<script data-preview-storage-shim>
(function () {
  function makeStore() {
    var data = Object.create(null);
    return {
      getItem: function (k) { k = String(k); return Object.prototype.hasOwnProperty.call(data, k) ? data[k] : null; },
      setItem: function (k, v) { data[String(k)] = String(v); },
      removeItem: function (k) { delete data[String(k)]; },
      clear: function () { data = Object.create(null); },
      key: function (i) { var keys = Object.keys(data); return i < keys.length ? keys[i] : null; },
      get length() { return Object.keys(data).length; }
    };
  }
  ['localStorage', 'sessionStorage'].forEach(function (name) {
    var ok = false;
    try { var store = window[name]; if (store) { store.getItem('__probe__'); ok = true; } } catch (error) { ok = false; }
    if (!ok) {
      try { Object.defineProperty(window, name, { value: makeStore(), configurable: true }); } catch (error) {}
    }
  });
})();
</script>`;

export function injectInteractiveStorageShim(html: string): string {
  return injectIntoDocumentHead(html, `\n${STORAGE_SHIM}\n`);
}

/**
 * Build the interactive `srcDoc`: the CSP `<meta>` first, then the storage
 * shim. The policy must be processed before any authored script, including one
 * placed before `<head>` or before `<html>`.
 */
export function buildInteractiveSrcDoc(html: string, policy = UNTRUSTED_HTML_CSP): string {
  return injectInteractiveStorageShim(injectUntrustedHtmlCsp(html, policy));
}

function interactiveRuntimePolicy(libraries: HostedInteractiveLibraries): string {
  return UNTRUSTED_HTML_CSP.split('; ')
    .map((directive) =>
      /^(script|style|font|img|media)-src /.test(directive)
        ? `${directive} ${libraries.bases.join(' ')}`
        : directive,
    )
    .join('; ');
}

function slidePreviewMarkup(
  _scene: Extract<PreviewScene, { type: 'slide' }>,
  viewport: PreviewViewport,
): string {
  return renderToStaticMarkup(
    createElement('div', {
      id: 'preview-slide-root',
      style: { width: `${viewport.width}px`, height: `${viewport.height}px` },
    }),
  );
}

function interactivePreviewMarkup(
  scene: Extract<PreviewScene, { type: 'interactive' }>,
  viewport: PreviewViewport,
  libraries?: HostedInteractiveLibraries,
): string {
  if (!scene.content.html) throw new Error('Interactive page has no embedded HTML to preview');
  return renderToStaticMarkup(
    createElement('iframe', {
      title: scene.title,
      srcDoc: buildInteractiveSrcDoc(
        scene.content.html,
        libraries && interactiveRuntimePolicy(libraries),
      ),
      sandbox: 'allow-scripts allow-forms allow-modals',
      style: { width: `${viewport.width}px`, height: `${viewport.height}px`, border: 0 },
    }),
  );
}

function coverPreviewMarkup(
  scene: Extract<PreviewScene, { type: 'quiz' | 'pbl' }>,
  stage: PreviewStageContext,
  viewport: PreviewViewport,
): string {
  const isQuiz = scene.type === 'quiz';
  const project = scene.type === 'pbl' ? scene.content.projectV2 : undefined;
  const heading = project?.title || scene.title;
  const description = project?.description || stage.name;
  const count = isQuiz ? scene.content.questions.length : (project?.milestones.length ?? 0);
  const countLabel = isQuiz ? `${count} questions` : count > 0 ? `${count} stages` : 'Project';

  return renderToStaticMarkup(
    createElement(
      'main',
      {
        style: {
          width: `${viewport.width}px`,
          height: `${viewport.height}px`,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: '8%',
          background: isQuiz
            ? 'linear-gradient(135deg,#312e81,#2563eb)'
            : 'linear-gradient(135deg,#064e3b,#0f766e)',
          color: '#fff',
          fontFamily: 'Inter, Noto Sans, system-ui, sans-serif',
        },
      },
      createElement(
        'section',
        { style: { width: '100%', maxWidth: '900px', textAlign: 'center' } },
        createElement(
          'div',
          {
            style: {
              display: 'inline-block',
              marginBottom: '24px',
              padding: '8px 18px',
              borderRadius: '999px',
              background: 'rgba(255,255,255,.16)',
              fontSize: '20px',
            },
          },
          countLabel,
        ),
        createElement('h1', { style: { margin: 0, fontSize: '64px', lineHeight: 1.1 } }, heading),
        createElement(
          'p',
          { style: { margin: '24px auto 0', fontSize: '26px', opacity: 0.82 } },
          description,
        ),
      ),
    ),
  );
}

/** Assemble the complete one-scene document inside render-service. */
export function buildPreviewHtml(
  scene: PreviewScene,
  stage: PreviewStageContext,
  viewport: PreviewViewport,
  libraries?: HostedInteractiveLibraries,
): string {
  const markup =
    scene.type === 'slide'
      ? slidePreviewMarkup(scene, viewport)
      : scene.type === 'interactive'
        ? interactivePreviewMarkup(scene, viewport, libraries)
        : coverPreviewMarkup(scene, stage, viewport);
  // Slides typeset formulas as KaTeX HTML, which needs KaTeX's CSS and fonts.
  // The srcdoc inherits this base, so root-relative and module URLs resolve
  // without granting authored <base> elements permission in the CSP.
  return htmlDocument(
    markup,
    scene,
    scene.type === 'slide' ? katexPreviewStylesheet() : '',
    libraries && INTERACTIVE_PREVIEW_ORIGIN,
  );
}

let slideClientBundle: Promise<string> | undefined;
type SlideBundleBuilder = typeof build;

/** Bundle the browser-only SlideCanvas mount once per service process. */
export function buildSlideClientBundle(builder: SlideBundleBuilder = build): Promise<string> {
  if (slideClientBundle) return slideClientBundle;
  const candidate = builder({
    stdin: {
      sourcefile: 'preview-slide-client.js',
      resolveDir: dirname(fileURLToPath(import.meta.url)),
      contents: `
        import React from 'react';
        import { flushSync } from 'react-dom';
        import { createRoot } from 'react-dom/client';
        import { SlideCanvas, completeInlineMath } from '@openmaic/renderer';

        const props = window.__OPENMAIC_PREVIEW_PROPS__;
        const root = document.getElementById('preview-slide-root');
        if (!props || !root) throw new Error('Preview slide mount data is missing');
        const canvas = props.slide;
        const nativeWidth = canvas.viewportSize || 1000;
        const nativeHeight = nativeWidth * (canvas.viewportRatio || 0.5625);
        const scale = Math.min(props.viewport.width / nativeWidth, props.viewport.height / nativeHeight);
        const renderedWidth = nativeWidth * scale;
        const renderedHeight = nativeHeight * scale;
        const canvasNode = React.createElement(SlideCanvas, {
          slide: canvas,
          scale,
          chrome: false,
          style: { width: renderedWidth + 'px', height: renderedHeight + 'px' },
        });
        const frame = React.createElement('main', {
          style: {
            width: props.viewport.width + 'px',
            height: props.viewport.height + 'px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            overflow: 'hidden',
            background: '#fff',
          },
        }, React.createElement('div', {
          style: { width: renderedWidth + 'px', height: renderedHeight + 'px' },
        }, canvasNode));
        flushSync(() => createRoot(root).render(frame));
        // The live renderer typesets inline formulas within a per-pass budget
        // and leaves the rest to idle time; a capture needs all of them now.
        completeInlineMath(root);
        window.__OPENMAIC_PREVIEW_MOUNTED__ = true;
      `,
    },
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'chrome120',
    write: false,
  }).then((result) => {
    const output = result.outputFiles[0];
    if (!output) throw new Error('Failed to build the preview slide client');
    return output.text;
  });
  const retryable = candidate.catch((error: unknown) => {
    if (slideClientBundle === retryable) slideClientBundle = undefined;
    throw error;
  });
  slideClientBundle = retryable;
  return slideClientBundle;
}

type AssetDocument = Page | Frame;

/** Wait for fonts, images, client effects, and layout mutations to settle. */
export async function waitForDocumentAssets(document: AssetDocument): Promise<void> {
  // tsx/esbuild can add module-scoped helpers to nested functions. Keep the
  // browser program as source so Page and Frame evaluate it without those closures.
  await document.evaluate(`(async () => {
    await globalThis.document.fonts?.ready.catch(() => undefined);
    await Promise.all(
      Array.from(globalThis.document.images, (image) =>
        image.complete
          ? Promise.resolve()
          : new Promise((resolve) => {
              image.addEventListener('load', () => resolve(), { once: true });
              image.addEventListener('error', () => resolve(), { once: true });
              setTimeout(resolve, 2_000);
            }),
      ),
    );
    await new Promise((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );
    await new Promise((resolve) => {
      let quietTimer = setTimeout(done, 100);
      const maximumTimer = setTimeout(done, 2_000);
      const observer = new MutationObserver(() => {
        clearTimeout(quietTimer);
        quietTimer = setTimeout(done, 100);
      });
      function done() {
        clearTimeout(quietTimer);
        clearTimeout(maximumTimer);
        observer.disconnect();
        resolve();
      }
      observer.observe(globalThis.document.documentElement, {
        attributes: true,
        childList: true,
        subtree: true,
      });
    });
  })()`);
}

/** Wait for the embedded document to finish loading. */
async function loadedInteractiveFrame(page: Page): Promise<Frame> {
  const iframe = await page.waitForSelector('iframe');
  const frame = await iframe?.contentFrame();
  if (!frame) throw new Error('Interactive preview iframe did not load');
  await frame.waitForFunction(
    () => location.href === 'about:srcdoc' && document.readyState === 'complete',
  );
  return frame;
}

/** Wait for a srcDoc iframe and the assets inside its browsing context. */
export async function waitForInteractiveFrame(page: Page): Promise<void> {
  await waitForDocumentAssets(await loadedInteractiveFrame(page));
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('Preview aborted');
}

/**
 * Schemes a request from inside the untrusted frame may still use. They carry
 * data with the document rather than reaching the network, so the injected CSP
 * already allows them and interception stays a defense-in-depth layer.
 */
const SUBFRAME_ALLOWED_PROTOCOLS = new Set(['data:', 'blob:', 'about:']);

/** The `setContent` document loads as `about:blank`; nothing else may replace it. */
const MAIN_FRAME_NAVIGATION_PROTOCOLS = new Set(['about:']);

function requestProtocol(url: string): string {
  try {
    return new URL(url).protocol;
  } catch {
    return '';
  }
}

/** Resolve one intercepted request exactly once, never letting a page hang. */
function settleRequest(request: HTTPRequest, allow: boolean): void {
  try {
    if (request.isInterceptResolutionHandled()) return;
    const action = allow ? request.continue() : request.abort('blockedbyclient');
    void action.catch(() => {});
  } catch {
    // The request can already be gone (detached frame, aborted navigation).
  }
}

/**
 * Puppeteer-level counterpart to the injected CSP. The main frame keeps loading
 * its own preview resources (slide images and the client bundle are
 * deliberately untouched), while every request from the untrusted interactive
 * frame and anything nested inside it is aborted unless it is a local scheme
 * or can be answered from the hosted library directory.
 * Main-frame navigation away from the `setContent` document is blocked too.
 *
 * Returns a disposer to detach the handler.
 */
export async function installPreviewRequestGuard(
  page: Page,
  libraries?: HostedInteractiveLibraries,
  signal?: AbortSignal,
): Promise<() => void> {
  const mainFrame = page.mainFrame();
  const handler = async (request: HTTPRequest): Promise<void> => {
    let allow = false;
    try {
      const frame = request.frame();
      const url = request.url();
      if (frame === mainFrame) {
        allow =
          !request.isNavigationRequest() ||
          MAIN_FRAME_NAVIGATION_PROTOCOLS.has(requestProtocol(url));
      } else {
        allow = SUBFRAME_ALLOWED_PROTOCOLS.has(requestProtocol(url));
        if (
          !allow &&
          libraries &&
          frame &&
          !request.isNavigationRequest() &&
          request.method() === 'GET'
        ) {
          const asset = await libraries.read(url, signal);
          if (asset && !signal?.aborted && !request.isInterceptResolutionHandled()) {
            await request.respond({
              status: 200,
              headers: { 'access-control-allow-origin': '*' },
              ...asset,
            });
            return;
          }
        }
      }
    } catch {
      allow = false;
    }
    settleRequest(request, allow);
  };

  await page.setRequestInterception(true);
  page.on('request', handler);
  return () => page.off('request', handler);
}

async function raceWithAbort<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw abortError(signal);
  let rejectAbort!: (error: Error) => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    rejectAbort = reject;
  });
  const onAbort = () => rejectAbort(abortError(signal));
  signal.addEventListener('abort', onAbort, { once: true });

  try {
    return await Promise.race([operation, aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

function forceKillBrowser(browser: Browser): void {
  try {
    browser.process()?.kill('SIGKILL');
  } catch {
    // The process may already have exited; bounded close below remains best effort.
  }
}

export async function closeBrowserBounded(browser: Browser): Promise<void> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  await Promise.race([
    browser.close().catch(() => {}),
    new Promise<void>((resolve) => {
      timeout = setTimeout(() => {
        timedOut = true;
        resolve();
      }, BROWSER_CLOSE_GRACE_MS);
    }),
  ]);
  if (timeout) clearTimeout(timeout);
  if (timedOut) forceKillBrowser(browser);
}

async function launchWithAbort(launch: Promise<Browser>, signal: AbortSignal): Promise<Browser> {
  try {
    return await raceWithAbort(launch, signal);
  } catch (error) {
    if (signal.aborted) {
      // Keep the caller's execution permit until the launch settles and any
      // browser it returns is closed; abort must not start background Chromiums.
      await launch
        .then(async (browser) => {
          forceKillBrowser(browser);
          await closeBrowserBounded(browser);
        })
        .catch(() => {});
    }
    throw error;
  }
}

/** Mount the slide client while surfacing synchronous in-page crashes immediately. */
export async function mountSlideClient(page: Page, bundle: string): Promise<void> {
  let rejectPageError!: (error: Error) => void;
  const pageError = new Promise<never>((_resolve, reject) => {
    rejectPageError = reject;
  });
  const onPageError = (error: unknown) =>
    rejectPageError(error instanceof Error ? error : new Error(String(error)));
  page.on('pageerror', onPageError);
  try {
    await Promise.race([
      (async () => {
        await page.addScriptTag({ content: bundle });
        await page.waitForFunction(() => '__OPENMAIC_PREVIEW_MOUNTED__' in window);
      })(),
      pageError,
    ]);
  } finally {
    page.off('pageerror', onPageError);
  }
}

export interface ChromiumPreviewRendererOptions {
  browserLauncher?: Pick<typeof puppeteer, 'launch'>;
  interactiveLibraries?: HostedInteractiveLibraries;
}

export class ChromiumPreviewRenderer implements PreviewRenderer {
  private readonly browserLauncher: Pick<typeof puppeteer, 'launch'>;
  private readonly interactiveLibraries: HostedInteractiveLibraries;

  constructor(options: ChromiumPreviewRendererOptions = {}) {
    this.browserLauncher = options.browserLauncher ?? puppeteer;
    this.interactiveLibraries = options.interactiveLibraries ?? hostedInteractiveLibraries;
  }

  async render(request: PreviewRequest): Promise<Uint8Array> {
    const libraries = request.scene.type === 'interactive' ? this.interactiveLibraries : undefined;
    const renderPage = async (page: Page) => {
      await page.setContent(
        buildPreviewHtml(request.scene, request.stage, request.viewport, libraries),
        { waitUntil: 'domcontentloaded' },
      );

      if (request.scene.type === 'slide') {
        await page.evaluate(
          (slide, viewport) => {
            Object.assign(window, {
              __OPENMAIC_PREVIEW_PROPS__: { slide, viewport },
            });
          },
          request.scene.content.canvas,
          request.viewport,
        );
        await mountSlideClient(page, await buildSlideClientBundle());
      }

      const selected = await page.evaluate(
        (sceneId) => document.body.getAttribute('data-scene-id') === sceneId,
        request.scene.id,
      );
      if (!selected) {
        throw new Error(`Requested scene was not found in the preview page (${request.scene.id})`);
      }

      if (request.scene.type === 'interactive') await waitForInteractiveFrame(page);
      else await waitForDocumentAssets(page);

      const png = await page.screenshot({ type: 'png', optimizeForSpeed: true });
      if (request.onTableBounds && request.scene.type === 'slide') {
        // Optional observation must never discard an already captured PNG.
        const bounds = await previewElementBounds(
          page,
          request.scene.content.canvas,
          'table',
        ).catch(() => undefined);
        if (bounds) request.onTableBounds(bounds);
      }
      if (request.onTextBounds && request.scene.type === 'slide') {
        const bounds = await previewElementBounds(page, request.scene.content.canvas, 'text').catch(
          () => undefined,
        );
        if (bounds) request.onTextBounds(bounds);
      }
      return new Uint8Array(png);
    };
    return this.withPreviewPage(request, renderPage, libraries);
  }

  async checkInteractiveRuntime(
    request: InteractiveRuntimeRequest,
  ): Promise<InteractiveRuntimeError[]> {
    const libraries = this.interactiveLibraries;
    return this.withPreviewPage(
      request,
      async (page) => {
        const collector = collectInteractiveRuntimeErrors(page, libraries);
        try {
          await page.setContent(
            buildPreviewHtml(request.scene, request.stage, request.viewport, libraries),
            { waitUntil: 'domcontentloaded' },
          );
          const frame = await loadedInteractiveFrame(page);
          await replayInteractiveActions(
            page,
            frame,
            request.scene.actions ?? [],
            collector,
            request.scene.content.html?.includes('<script data-maic-publisher>') ?? false,
          );
          return collector.errors;
        } finally {
          collector.dispose();
        }
      },
      libraries,
    );
  }

  private async withPreviewPage<T>(
    request: PreviewRequest,
    run: (page: Page) => Promise<T>,
    libraries?: HostedInteractiveLibraries,
  ): Promise<T> {
    if (request.signal.aborted) throw abortError(request.signal);

    const executablePath =
      process.env.PRODUCER_HEADLESS_SHELL_PATH || process.env.PUPPETEER_EXECUTABLE_PATH;
    if (!executablePath) {
      throw new Error('Chromium executable is not configured for preview rendering');
    }

    const browser = await launchWithAbort(
      this.browserLauncher.launch({
        executablePath,
        headless: true,
        signal: request.signal,
        timeout: request.deadlineMs,
        protocolTimeout: request.deadlineMs + PREVIEW_PROTOCOL_TIMEOUT_BUFFER_MS,
        args: ['--no-sandbox', '--disable-dev-shm-usage'],
      }),
      request.signal,
    );
    const closeOnAbort = () => forceKillBrowser(browser);
    request.signal.addEventListener('abort', closeOnAbort, { once: true });

    try {
      return await raceWithAbort(
        (async () => {
          const page = await browser.newPage();
          await page.setViewport(request.viewport);
          const removeRequestGuard = await installPreviewRequestGuard(
            page,
            libraries,
            request.signal,
          );
          try {
            return await run(page);
          } finally {
            removeRequestGuard();
          }
        })(),
        request.signal,
      );
    } catch (error) {
      if (request.signal.aborted) throw abortError(request.signal);
      throw error;
    } finally {
      request.signal.removeEventListener('abort', closeOnAbort);
      await closeBrowserBounded(browser);
    }
  }
}
