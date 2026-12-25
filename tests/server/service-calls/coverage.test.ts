/**
 * Every request to a paid service passes the host's hook (`lib/server/service-calls`),
 * also the ones added later. What a request is for cannot be read off the code,
 * so each file that can send one is named here with the answer: the function
 * that makes it a service call, or why it is none. A file that starts sending
 * requests fails these tests until it is named; so does a name whose file no
 * longer sends any.
 */
import { beforeAll, describe, expect, it } from 'vitest';

import { readSources, type SourceFile } from './_source';

/** Packages that open connections, and the SDKs of services. */
const SENDING_PACKAGES =
  /^(undici|ws|openai|axios|got|node-fetch|(node:)?https?|(node:)?http2|(node:)?tls|(@ai-sdk|@alicloud|@anthropic-ai|@aws-sdk|@google)\/.+)$/;

const IN_BROWSER = 'runs in the browser, or reads what the page holds';

/** Files that send by themselves, past the transports below. */
const SENDERS: Record<string, string> = {
  'app/api/proxy-media/route.ts': 'relays a media file to the page',
  'app/sandbox-lab/sandbox-lab.tsx': IN_BROWSER,
  'lib/ai/providers.ts': 'model adapters: `languageModelFor` puts the hook around their transport',
  'lib/audio/asr-providers.ts': 'the SDK sends through `createAudioProviderFetch`',
  'lib/chatgpt-plan/client.ts': IN_BROWSER,
  'lib/classroom/stage-meta-client.ts': IN_BROWSER,
  'lib/course-library-client.ts': IN_BROWSER,
  'lib/document/extractors/local-media.ts': 'a model run in this process loads its files',
  'lib/export/inline-assets.ts': IN_BROWSER,
  'lib/export/legacy-pptx.ts': IN_BROWSER,
  'lib/export/proxied-fetch.ts': IN_BROWSER,
  'lib/export/sdk-pptx.ts': IN_BROWSER,
  'lib/generation-run-client/api.ts': IN_BROWSER,
  'lib/legacy-browser-import/agents-import.ts': IN_BROWSER,
  'lib/legacy-browser-import/model-settings-import.ts': IN_BROWSER,
  'lib/legacy-browser-import/server.ts': IN_BROWSER,
  'lib/legacy-browser-storage/index.ts': IN_BROWSER,
  'lib/media/adapters/comfyui-image-adapter.ts': 'reads a workflow file over a relative address',
  'lib/media/fetch-media-url.ts': IN_BROWSER,
  'lib/media/media-fetch.ts':
    'the fallback of an adapter called without a transport; every server caller passes one',
  'lib/media/media-orchestrator.ts': IN_BROWSER,
  'lib/media/resolve-audio-bytes.ts': IN_BROWSER,
  'lib/media/resolve-stored-bytes.ts': IN_BROWSER,
  'lib/model-settings/client.ts': IN_BROWSER,
  'lib/orchestration/registry/client.ts': IN_BROWSER,
  'lib/pdf/alidocmind-client.ts': 'the SDK signs and sends, inside `serviceSdkCall`',
  'lib/pdf/pdf-providers.ts': 'downloads the images of a parsed document from their storage',
  'lib/persistence/asset-byte-store.ts': "the deployment's own object storage",
  'lib/persistence/bootstrap.ts': IN_BROWSER,
  'lib/server/audio-provider-fetch.ts': 'the provider transport: sends inside `serviceFetch`',
  'lib/server/chatgpt-plan/model.ts': 'the SDK sends through `inferenceFetch`',
  'lib/server/fetch-with-redirect-validation.ts':
    'follows redirects for the transports, which pass the hook before it',
  'lib/server/fetch-with-timeout.ts': 'used by no service',
  'lib/server/github-stars.ts': 'reads a public count from GitHub',
  'lib/server/llm-provider-fetch.ts': 'names of status codes only',
  'lib/server/pinned-dispatcher.ts': 'the address checks of the transports; sends nothing',
  'lib/server/proxy-fetch.ts': 'the proxy transport: sends inside `serviceFetch`',
  'lib/server/runtime-forward/forward.ts': "the application's own Runtime",
  'lib/utils/audio-player.ts': IN_BROWSER,
  'lib/utils/course-thumbnail-cache.ts': IN_BROWSER,
  'lib/utils/fetch-event-source.ts': IN_BROWSER,
  'lib/utils/stage-storage.ts': IN_BROWSER,
  'lib/video-export-app/collect.ts': IN_BROWSER,
  'lib/video-export-app/package-zip.ts': IN_BROWSER,
  'lib/web-fetch/builtin-extraction.ts': 'the built-in reader opens the page itself',
  'lib/web-fetch/providers/deepseek.ts': 'timeouts for `proxyFetch`',
  'lib/web-fetch/providers/firecrawl.ts': 'timeouts for `proxyFetch`',
  'lib/web-fetch/providers/jina.ts': 'timeouts for `proxyFetch`',
  'lib/web-fetch/providers/kimi.ts': 'timeouts for `proxyFetch`',
  'lib/web-search/claude.ts': 'the SDK sends through `proxyFetch`',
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
  'app/api/export-video/render/[jobId]/download/route.ts': RENDERER,
  'app/api/export-video/render/[jobId]/route.ts': RENDERER,
  'app/api/export-video/render/route.ts': RENDERER,
  'app/api/verify-image-provider/route.ts': { calledBy: 'lib/server/media/image-registry.ts' },
  'app/api/verify-pdf-provider/route.ts': { calledBy: 'app/api/verify-pdf-provider/route.ts' },
  'app/api/verify-video-provider/route.ts': { calledBy: 'lib/server/media/video-registry.ts' },
  'lib/audio/asr-providers.ts': { calledBy: 'lib/audio/asr-providers.ts' },
  'lib/audio/elevenlabs-voice-registration.ts': { calledBy: 'lib/audio/voice-registration.ts' },
  'lib/audio/minimax-voice-registration.ts': { calledBy: 'lib/audio/voice-registration.ts' },
  'lib/audio/qwen-voice-clone.ts': { calledBy: 'lib/audio/voice-registration.ts' },
  'lib/audio/tts-providers.ts': { calledBy: 'lib/audio/tts-providers.ts' },
  'lib/audio/voxcpm-registration.ts': { calledBy: 'lib/audio/voice-registration.ts' },
  'lib/chat/pi/whiteboard-preview.ts': RENDERER,
  'lib/pdf/deepseek-ocr.ts': { calledBy: 'lib/pdf/pdf-providers.ts' },
  'lib/pdf/mineru-cloud.ts': { calledBy: 'lib/pdf/pdf-providers.ts' },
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
  'lib/server/generation/run/services.ts': RESULT,
  'lib/server/generation/steps/image.ts': { calledBy: 'lib/server/media/image-registry.ts' },
  'lib/server/generation/steps/video.ts': { calledBy: 'lib/server/media/video-registry.ts' },
  'lib/server/llm-provider-fetch.ts': TRANSPORT,
  'lib/server/material-extraction/extract.ts': { reason: 'decodes a data URL' },
  'lib/server/materials/inline-images.ts': RESULT,
  'lib/server/media-provider-fetch.ts': TRANSPORT,
  'lib/server/media/video-registry.ts': { calledBy: 'lib/server/media/video-registry.ts' },
  'lib/server/model-config/llm.ts': { calledBy: 'lib/ai/llm.ts' },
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
const ROUTES_WITHOUT_CALLS: Record<string, string> = {
  'app/api/generate-classroom/capabilities/route.ts': 'only tells what is configured',
};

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
      ({ path, fetches, modules }) =>
        !path.startsWith('lib/server/service-calls/') &&
        (fetches || [...modules].some((name) => SENDING_PACKAGES.test(name))),
    );
    expect(senders).toEqual(Object.keys(SENDERS).sort());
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
    expect(routes).toEqual(Object.keys(ROUTES_WITHOUT_CALLS));
  });
});
