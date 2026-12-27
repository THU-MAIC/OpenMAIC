/**
 * Every request to a paid service passes the host's hook (`lib/server/service-calls`),
 * also the ones added later. What a request is for cannot be read off the code,
 * so each file that can send one is named here with the answer: the function
 * that makes it a service call, or why it is none. A file that starts sending
 * requests fails these tests until it is named; so does a name whose file no
 * longer sends any.
 */
import { beforeAll, describe, expect, it } from 'vitest';

import { builtinModules } from 'node:module';

import { readSource, readSources, type SourceFile } from './_source';

/** Modules that open connections, and the SDKs of services. */
const SENDING_MODULES =
  /^(undici|ws|openai|axios|got|node-fetch|(node:)?(https?|http2|tls|net)|(@ai-sdk|@alicloud|@anthropic-ai|@aws-sdk|@google)\/.+)$/;

/** Whether a file can send a request without one of the transports below. */
function sendsByItself({ fetches, modules }: SourceFile): boolean {
  const names = [...modules];
  const usesNet = names.some((name) => /^(node:)?net#(?!isIP)/.test(name));
  const addressesOnly = names.some((name) => /^(node:)?net#isIP/.test(name)) && !usesNet;
  return (
    fetches ||
    names.some(
      (name) => SENDING_MODULES.test(name) && !(addressesOnly && /^(node:)?net$/.test(name)),
    )
  );
}

/** Where services are called. A package imported here is one of the above or one of these. */
const SERVICE_DIRECTORIES =
  /^(app\/api|runtime|lib\/(ai|audio|media|media-parse|pdf|server|web-fetch|web-search))\//;
/** Packages that send nothing to a paid service by themselves. An SDK that does belongs above. */
const OTHER_PACKAGES = new Set([
  ...['@joplin/turndown-plugin-gfm', '@mozilla/readability', '@napi-rs/canvas', 'diff', 'docx'],
  ...['esbuild', 'i18next'],
  ...['ipaddr.js', 'js-yaml', 'jsonrepair', 'jszip', 'linkedom', 'lodash', 'nanoid', 'next'],
  ...['mdast-util-from-markdown', 'parse5', 'pdf-lib', 'prettier', 'react', 'server-only', 'sharp'],
  ...['sonner', 'tldts', 'turndown', 'typebox', 'unpdf', 'yauzl', 'zod'],
  // The application's own packages, and its database.
  ...['@openmaic/dsl', '@openmaic/exporter', '@openmaic/generation', '@openmaic/geometry'],
  ...['@openmaic/storage', 'pg'],
  // Send through the model they are given.
  ...['ai', '@earendil-works/pi-agent-core'],
  // The sandbox of the deployment, and the keys a plan's sign-in is checked with.
  ...['e2b', '@e2b/desktop', 'jose'],
]);

/** The packages among the modules of a file, without their subpaths. */
function packagesOf({ modules }: SourceFile): string[] {
  return [...modules]
    .filter(
      (name) =>
        !name.includes('#') && !/^(app|host|lib|runtime|scripts|package\.json)\b/.test(name),
    )
    .map((name) => name.split('/', name.startsWith('@') ? 2 : 1).join('/'))
    .filter((name) => !name.startsWith('node:') && !builtinModules.includes(name));
}

const IN_BROWSER = 'runs in the browser, or reads what the page holds';

/** Files that send by themselves, past the transports below. */
const SENDERS: Record<string, string> = {
  'app/api/proxy-media/route.ts': 'relays a media file to the page',
  'lib/ai/providers.ts': 'model adapters: `languageModelFor` puts the hook around their transport',
  'lib/audio/asr-providers.ts': 'the SDK sends through `createAudioProviderFetch`',
  'lib/chatgpt-plan/client.ts': IN_BROWSER,
  'lib/classroom/stage-meta-client.ts': IN_BROWSER,
  'lib/course-library-client.ts': IN_BROWSER,
  'lib/course-saving/course-saver.ts': IN_BROWSER,
  'lib/document/extractors/local-media.ts': 'a model run in this process loads its files',
  'lib/export/inline-assets.ts': IN_BROWSER,
  'lib/export/proxied-fetch.ts': IN_BROWSER,
  'lib/generation-run-client/api.ts': IN_BROWSER,
  'lib/legacy-browser-import/agents-import.ts': IN_BROWSER,
  'lib/legacy-browser-import/model-settings-import.ts': IN_BROWSER,
  'lib/legacy-browser-import/server.ts': IN_BROWSER,
  'lib/legacy-browser-storage/index.ts': IN_BROWSER,
  'lib/media/adapters/comfyui-image-adapter.ts': 'reads a workflow file over a relative address',
  'lib/media/fetch-media-url.ts': IN_BROWSER,
  'lib/media/media-fetch.ts':
    'the fallback of an adapter called without a transport; every server caller passes one',
  'lib/media/resolve-audio-bytes.ts': IN_BROWSER,
  'lib/model-settings/client.ts': IN_BROWSER,
  'lib/model-settings/provider-checks.ts': IN_BROWSER,
  'lib/orchestration/registry/client.ts': IN_BROWSER,
  'lib/owner-settings/stores.ts': IN_BROWSER,
  'lib/pdf/alidocmind-client.ts': 'the SDK signs and sends, inside `serviceSdkCall`',
  'lib/pdf/pdf-providers.ts': 'downloads the images of a parsed document from their storage',
  'lib/persistence/asset-byte-store.ts': "the deployment's own object storage",
  'lib/persistence/bootstrap.ts': IN_BROWSER,
  'lib/playback/position.ts': IN_BROWSER,
  'lib/quiz/attempts.ts': IN_BROWSER,
  'lib/server/audio-provider-fetch.ts': 'the provider transport: sends inside `serviceFetch`',
  'lib/server/chatgpt-plan/model.ts': 'the SDK sends through `inferenceFetch`',
  'lib/server/course-export/assets.ts': "streams signed reads from the deployment's object storage",
  'lib/server/course-export/files.ts': 'decodes a data URL',
  'lib/server/course-export/offline-page.ts': 'decodes a data URL',
  'lib/server/fetch-with-redirect-validation.ts':
    'follows redirects for the transports, which pass the hook before it',
  'lib/server/fetch-with-timeout.ts': 'used by no service',
  'lib/server/github-stars.ts': 'reads a public count from GitHub',
  'lib/server/llm-provider-fetch.ts': 'names of status codes only',
  'lib/server/pinned-dispatcher.ts': 'the address checks of the transports; sends nothing',
  'lib/server/proxy-fetch.ts': 'the proxy transport: sends inside `serviceFetch`',
  'lib/server/runtime-forward/forward.ts': "the application's own Runtime",
  'lib/speech-client.ts': IN_BROWSER,
  'lib/utils/audio-player.ts': IN_BROWSER,
  'lib/utils/course-thumbnail-cache.ts': IN_BROWSER,
  'lib/utils/fetch-event-source.ts': IN_BROWSER,
  'lib/utils/stage-storage.ts': IN_BROWSER,
  'lib/video-export-app/asset-collector.ts': IN_BROWSER,
  'lib/video-export-app/project-files.ts': IN_BROWSER,
  'lib/web-fetch/builtin-extraction.ts': 'the built-in reader opens the page itself',
  'lib/web-fetch/providers/deepseek.ts': 'timeouts for `proxyFetch`',
  'lib/web-fetch/providers/firecrawl.ts': 'timeouts for `proxyFetch`',
  'lib/web-fetch/providers/jina.ts': 'timeouts for `proxyFetch`',
  'lib/web-fetch/providers/kimi.ts': 'timeouts for `proxyFetch`',
  'lib/web-search/claude.ts': 'the SDK sends through `proxyFetch`',
  'lib/workbench/agent-skills-client.ts': IN_BROWSER,
  'lib/workbench/guide-course.ts': IN_BROWSER,
  'lib/workbench/material-library-client.ts': IN_BROWSER,
  'lib/workbench/session-client.ts': IN_BROWSER,
  'lib/workbench/stage-freshness.ts': IN_BROWSER,
  'runtime/contract/generated/sdk.ts': "a client of the application's own Runtime",
  'runtime/contract/sdk-runtime.ts': "a client of the application's own Runtime",
  'runtime/server/connection-file.ts': "the application's own Runtime",
  'runtime/server/http.ts': 'listens; sends nothing',
};

/** The transports a request to a service is sent with. They pass the hook inside a service call. */
const TRANSPORTS = [
  'lib/server/audio-provider-fetch',
  'lib/server/chatgpt-plan/http',
  'lib/server/fetch-with-redirect-validation',
  'lib/server/fetch-with-timeout',
  'lib/server/llm-provider-fetch',
  'lib/server/media-provider-fetch',
  'lib/server/provider-fetch',
  'lib/server/provider-result-fetch',
  'lib/server/proxy-fetch',
];

const TRANSPORT = { reason: 'a transport on top of another' };
const RESULT = { reason: 'downloads a finished file from the address the service answered' };
const RENDERER = { reason: "the deployment's own render service" };

/** Files that send through a transport: the file whose service call they run in, or why in none. */
const TRANSPORT_USERS: Record<string, { calledBy: string } | { reason: string }> = {
  'lib/audio/asr-providers.ts': { calledBy: 'lib/audio/asr-providers.ts' },
  'lib/audio/elevenlabs-voice-registration.ts': { calledBy: 'lib/audio/voice-registration.ts' },
  'lib/audio/minimax-voice-registration.ts': { calledBy: 'lib/audio/voice-registration.ts' },
  'lib/audio/qwen-voice-clone.ts': { calledBy: 'lib/audio/voice-registration.ts' },
  'lib/audio/tts-providers.ts': { calledBy: 'lib/audio/tts-providers.ts' },
  'lib/audio/voxcpm-registration.ts': { calledBy: 'lib/audio/voice-registration.ts' },
  'lib/chat/pi/whiteboard-preview.ts': RENDERER,
  'lib/pdf/deepseek-ocr.ts': { calledBy: 'lib/pdf/pdf-providers.ts' },
  'lib/pdf/mineru-cloud.ts': { calledBy: 'lib/document/extractors/pdf.ts' },
  'lib/pdf/minicpm-ocr.ts': { calledBy: 'lib/pdf/pdf-providers.ts' },
  'lib/pdf/olive-document.ts': { calledBy: 'lib/pdf/pdf-providers.ts' },
  'lib/pdf/pdf-providers.ts': { calledBy: 'lib/pdf/pdf-providers.ts' },
  'lib/server/agent-runtime/generate-image.ts': { calledBy: 'lib/server/media/image-registry.ts' },
  'lib/server/agent-runtime/generate-video.ts': { calledBy: 'lib/server/media/video-registry.ts' },
  'lib/server/agent-runtime/interactive-runtime.ts': RENDERER,
  'lib/server/agent-runtime/scene-preview.ts': RENDERER,
  'lib/server/audio-provider-fetch.ts': TRANSPORT,
  'lib/server/chatgpt-plan/http.ts': TRANSPORT,
  'lib/server/chatgpt-plan/model.ts': { calledBy: 'lib/ai/llm.ts' },
  'lib/server/chatgpt-plan/oauth.ts': { reason: 'signs in to a plan' },
  'lib/server/course-export/public-files.ts': {
    reason: 'loads what a course names by its address',
  },
  'lib/server/course-export/slides.ts': RENDERER,
  'lib/server/generation/run/services.ts': RESULT,
  'lib/server/generation/steps/image.ts': { calledBy: 'lib/server/media/image-registry.ts' },
  'lib/server/generation/steps/video.ts': { calledBy: 'lib/server/media/video-registry.ts' },
  'lib/server/llm-provider-fetch.ts': TRANSPORT,
  'lib/server/material-extraction/extract.ts': { reason: 'decodes a data URL' },
  'lib/server/materials/inline-images.ts': RESULT,
  'lib/server/media-provider-fetch.ts': TRANSPORT,
  'lib/server/media/video-registry.ts': { calledBy: 'lib/server/media/video-registry.ts' },
  'lib/server/model-config/document-check.ts': {
    calledBy: 'lib/server/model-config/document-check.ts',
  },
  'lib/server/model-config/llm.ts': { calledBy: 'lib/ai/llm.ts' },
  'lib/server/model-config/provider-checks.ts': { calledBy: 'lib/server/media/image-registry.ts' },
  'lib/server/model-fetch.ts': { reason: 'lists the models of a provider' },
  'lib/server/plan-accounts/oauth.ts': { reason: 'signs in to a plan' },
  'lib/server/plan-accounts/olive-checkout.ts': { reason: 'buys a plan' },
  'lib/server/plan-status/index.ts': { reason: 'reads the balance of a plan' },
  'lib/server/provider-fetch.ts': TRANSPORT,
  'lib/server/provider-result-fetch.ts': TRANSPORT,
  'lib/server/render-queue/runner.ts': RENDERER,
  'lib/server/render-service.ts': RENDERER,
  'lib/web-fetch/providers/deepseek.ts': { calledBy: 'lib/server/agent-runtime/fetch-url.ts' },
  'lib/web-fetch/providers/firecrawl.ts': { calledBy: 'lib/server/agent-runtime/fetch-url.ts' },
  'lib/web-fetch/providers/jina.ts': { calledBy: 'lib/server/agent-runtime/fetch-url.ts' },
  'lib/web-fetch/providers/kimi.ts': { calledBy: 'lib/server/agent-runtime/fetch-url.ts' },
  ...Object.fromEntries(
    [
      ...['baidu', 'bocha', 'brave', 'claude', 'deepseek', 'doubao', 'exa', 'firecrawl', 'jina'],
      ...['kimi', 'minimax', 'olive', 'searxng', 'tavily'],
    ].map((name) => [`lib/web-search/${name}.ts`, { calledBy: 'lib/web-search/index.ts' }]),
  ),
};

/** Functions that make what they run a service call. */
const SERVICE_CALLS = ['runServiceCall', 'inModelCall'];

/** What a route calls to reach a service while the page waits. */
const REACHES_A_SERVICE = [
  'callLLM',
  'streamLLM',
  'getVoiceRegistrationAdapter',
  'requestWorkspaceId',
  'resolveMediaSlot',
  'resolveModelFromRequest',
  'savedLanguageModel',
  'savedMediaConnection',
];
const NAMES_THE_OWNER = ['withRequestServiceCaller', 'answerForOwner'];

let sources: SourceFile[];
beforeAll(() => {
  sources = readSources(['app', 'lib', 'runtime']);
}, 60_000);

const byPath = (path: string) => sources.find((source) => source.path === path);
const pathsOf = (test: (source: SourceFile) => boolean) =>
  sources.filter(test).map(({ path }) => path);
const some = (names: ReadonlySet<string>, wanted: readonly string[]) =>
  wanted.some((name) => names.has(name));

describe('the service call hook', () => {
  it('knows every file that sends requests by itself', () => {
    const senders = pathsOf(
      (source) => !source.path.startsWith('lib/server/service-calls/') && sendsByItself(source),
    );
    expect(senders).toEqual(Object.keys(SENDERS).sort());
  });

  it.each([
    "import { fetch as send } from 'undici'; send(url);",
    "const { request } = await import(/* webpackIgnore: true */ 'undici');",
    "import https from 'node:https';",
    "import { isIP, connect } from 'node:net';",
    "const http = require('http');",
    "import OpenAI from 'openai';",
    "import { createOpenAI } from '@ai-sdk/openai';",
    'await fetch(`${baseUrl}/speech`);',
    'const send = globalThis.fetch;',
  ])('sees a client of its own: %s', (text) => {
    expect(sendsByItself(readSource('lib/new.ts', text))).toBe(true);
  });

  it.each([
    "import { isIP } from 'node:net';",
    "import type { Dispatcher } from 'undici';",
    "await fetch('/api/health');",
  ])('sees none in: %s', (text) => {
    expect(sendsByItself(readSource('lib/new.ts', text))).toBe(false);
  });

  it('knows every package used where services are called', () => {
    // An SDK nobody has named above would send past the hook unseen.
    const unknown = sources
      .filter(({ path }) => SERVICE_DIRECTORIES.test(path))
      .flatMap((source) =>
        packagesOf(source)
          .filter((name) => !SENDING_MODULES.test(name) && !SENDING_MODULES.test(`${name}/x`))
          .filter((name) => !OTHER_PACKAGES.has(name))
          .map((name) => `${name} in ${source.path}`),
      );
    expect(unknown).toEqual([]);
  });

  it('knows every file that sends through a transport', () => {
    const users = pathsOf(({ modules }) => some(modules, TRANSPORTS));
    expect(users).toEqual(Object.keys(TRANSPORT_USERS).sort());
  });

  it('is passed by the calls of every service', () => {
    const callers = Object.values(TRANSPORT_USERS).flatMap((use) =>
      'calledBy' in use ? [use.calledBy] : [],
    );
    for (const path of new Set(callers)) {
      expect(some(byPath(path)!.calls, SERVICE_CALLS), path).toBe(true);
    }
    for (const path of ['lib/server/audio-provider-fetch.ts', 'lib/server/proxy-fetch.ts']) {
      expect(byPath(path)!.calls, path).toContain('serviceFetch');
    }
    expect(byPath('lib/pdf/alidocmind-client.ts')!.calls).toContain('serviceSdkCall');
  });

  it('is not left out by the model library of the agent', () => {
    // It has providers of its own; a model is reached through `streamLLM` only.
    const own = /^@earendil-works\/pi-ai(\/.*)?#(stream|complete|getApiProvider|register)/;
    expect(pathsOf(({ modules }) => [...modules].some((name) => own.test(name)))).toEqual([]);
  });

  it('is told the owner by every route that calls a service', () => {
    const routes = pathsOf(
      ({ path, calls }) =>
        path.startsWith('app/api/') &&
        some(calls, REACHES_A_SERVICE) &&
        !some(calls, NAMES_THE_OWNER),
    );
    expect(routes).toEqual([]);
  });
});
