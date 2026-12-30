import type { NextConfig } from 'next';
import { PHASE_PRODUCTION_BUILD } from 'next/constants';

import { extendNextConfig } from './host/next';

type ResponseHeader = { key: string; value: string };

/**
 * Construct anti-framing response headers.
 * Always emits CSP `frame-ancestors`; includes legacy `X-Frame-Options: SAMEORIGIN`
 * only when no external ancestor origins are configured (since X-Frame-Options
 * has no allow-list syntax and would block approved cross-origin embeds).
 */
function buildFrameSecurityHeaders(rawAllowedAncestors?: string): ResponseHeader[] {
  const configuredAncestors = (rawAllowedAncestors ?? '').trim().split(/\s+/).filter(Boolean);

  if (configuredAncestors.length === 0) {
    return [
      { key: 'X-Frame-Options', value: 'SAMEORIGIN' },
      { key: 'Content-Security-Policy', value: "frame-ancestors 'self'" },
    ];
  }

  return [
    {
      key: 'Content-Security-Policy',
      value: `frame-ancestors 'self' ${configuredAncestors.join(' ')}`,
    },
  ];
}

const nextConfig: NextConfig = {
  // Keep Next dev from creating or rewriting repository agent instructions.
  agentRules: false,
  output: 'standalone',
  // The browser's OAuth callback carries a single-use code and state in its query.
  logging: { incomingRequests: { ignore: [/^\/(?:auth|oauth\/[^/?]+)\/callback(?:[/?]|$)/] } },
  env: {
    INTERACTIVE_ASSET_BASE_URL:
      process.env.INTERACTIVE_ASSET_BASE_URL?.trim() || '/vendor/interactive',
  },
  outputFileTracingIncludes: {
    '/*': [
      'skills/pbl/*/SKILL.md',
      // Started as a process of its own, so nothing imports it.
      'lib/document/local-parser/dist/process.mjs',
      'skills/openmaic/**',
      'skills/agent-runtime/**',
      'skills/classroom/**',
      // Loaded through a runtime-only `import('undici')` (see the LLM
      // dispatcher in lib/ai/providers.ts and the Google proxy transport), so
      // the output tracer never sees it and standalone builds ship without it.
      'node_modules/undici/**',
      // sharp's native libvips libraries are loaded via dlopen and are not
      // statically analyzable, so Next.js standalone tracing omits them. Two
      // sharp versions resolve in the tree (0.34.5 transitive -> libvips
      // 1.2.4, 0.35.4 direct -> libvips 1.3.3); tracing picked the wrong one
      // and the runtime dlopen of sharp 0.35.4 failed with
      // "libvips-cpp.so.8.18.6: No such file or directory" on self-hosted
      // Docker deployments. Force-include every sharp-libvips native lib dir.
      'node_modules/.pnpm/@img+sharp-libvips-*/node_modules/@img/sharp-libvips-*/lib/**',
    ],
  },
  typescript: {
    tsconfigPath: process.env.NODE_ENV === 'production' ? 'tsconfig.build.json' : 'tsconfig.json',
  },
  transpilePackages: ['mathml2omml', 'pptxgenjs', '@openmaic/importer'],
  // These agent packages do a runtime `import(specifier)` with a computed
  // specifier (to lazily load node:fs/os/path without breaking browser/Vite
  // builds). webpack can't statically analyze that and bundling it throws
  // "Cannot find module as expression is too dynamic" at runtime on the server
  // (the "Edit with AI" Pro-mode path), which broke the #619 keep-alive e2e.
  // Mark them server-external so Next loads them natively and the dynamic
  // import resolves as a real Node call.
  serverExternalPackages: [
    '@earendil-works/pi-ai',
    '@earendil-works/pi-agent-core',
    '@openmaic/generation',
    // Optional peers of @openmaic/storage, reached through deliberately
    // untraced dynamic imports. Externalizing keeps them out of the bundle,
    // and the static anchor in lib/persistence/asset-byte-store.ts gets them
    // traced into the standalone image -- without it, S3 mode and redirect
    // egress cannot resolve their SDK in the shipped deployment.
    '@aws-sdk/client-s3',
    '@aws-sdk/s3-request-presigner',
    // Native canvas backend for server-side PDF page rendering (DeepSeek OCR
    // figure crops). Its platform binary is a `.node` file that cannot be
    // bundled; it is loaded natively from node_modules instead.
    '@napi-rs/canvas',
  ],
  // Testing the app on a phone over the LAN: Next serves dev resources only to
  // the origins listed here, and a page from another host renders but cannot
  // hydrate — it looks like a page whose buttons do nothing. Set
  // `OPENMAIC_DEV_ORIGINS=192.168.1.5,dev.example.com` for those sessions;
  // unset in a normal `pnpm dev`, where the default (localhost) is right.
  // The local names stay on the list: setting the variable must ADD a phone's
  // address, never take the developer's own away.
  allowedDevOrigins: [
    'localhost',
    '127.0.0.1',
    ...[
      ...(process.env.OPENMAIC_DEV_ORIGINS ?? '').split(',').map((origin) => origin.trim()),
    ].filter(Boolean),
  ],
  experimental: {
    proxyClientMaxBodySize: '200mb',
    // Loading every route at the start blocks the process, on a slow disk for
    // longer than the 10 s a database connection has to open. A route loads
    // with its first request instead.
    preloadEntriesOnStart: false,
  },
  async headers() {
    const frameSecurityHeaders = buildFrameSecurityHeaders(process.env.ALLOWED_FRAME_ANCESTORS);

    return [
      {
        source: '/vendor/interactive/:path*',
        headers: [
          { key: 'Access-Control-Allow-Origin', value: '*' },
          { key: 'Cache-Control', value: 'public, max-age=31536000, immutable' },
        ],
      },
      {
        // The papercraft player is our own file and is edited in place, unlike
        // the pinned libraries next to it. The later rule wins.
        source: '/vendor/interactive/popbook@1.0.0/:path*',
        headers: [{ key: 'Cache-Control', value: 'no-cache' }],
      },
      {
        source: '/(.*)',
        headers: frameSecurityHeaders,
      },
      {
        // Provider logos are drawn wherever services are listed, and each tab
        // switch mounts a fresh set of them. With Next's default `max-age=0`
        // every one is revalidated first and stays blank until the server
        // answers. They are not content-hashed, so cache for a day, not forever.
        source: '/logos/:path*',
        headers: [
          { key: 'Cache-Control', value: 'public, max-age=86400, stale-while-revalidate=604800' },
        ],
      },
    ];
  },
};

// NEXT_PUBLIC_PI_CHAT_ENABLED used to opt out of Pi into the legacy
// director-graph classroom chat. That runtime is gone, so a production build
// that still carries any value which once selected it fails instead of
// silently switching the deployment to Pi. These values never did.
const PI_CHAT_FLAG_VALUES_STILL_ACCEPTED = new Set(['', 'true', '1']);

export default function config(phase: string): NextConfig {
  const piChatFlag = process.env.NEXT_PUBLIC_PI_CHAT_ENABLED;
  if (
    phase === PHASE_PRODUCTION_BUILD &&
    piChatFlag !== undefined &&
    !PI_CHAT_FLAG_VALUES_STILL_ACCEPTED.has(piChatFlag)
  ) {
    throw new Error(
      `NEXT_PUBLIC_PI_CHAT_ENABLED is set to ${JSON.stringify(piChatFlag)}, but the legacy ` +
        'director-graph classroom chat has been removed and this variable can no longer ' +
        'select it. Remove NEXT_PUBLIC_PI_CHAT_ENABLED, then select a model that supports ' +
        'tool calling for Classroom (Settings → Course Model Config, or the `classroom` ' +
        'slot in openmaic.yml and the `llm` slot it inherits from). For Gemini, use the ' +
        'native `google` preset. If the model configuration is managed by an administrator, ' +
        'ask them to make this change.',
    );
  }
  return extendNextConfig(nextConfig);
}
