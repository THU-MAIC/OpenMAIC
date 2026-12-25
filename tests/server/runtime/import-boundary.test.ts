import { readFileSync, readdirSync } from 'node:fs';
import { posix, sep } from 'node:path';
import { buildSync } from 'esbuild';
import ts from 'typescript';
import { expect, it } from 'vitest';

// Remove an entry in the same change that removes its import. These are
// individual imports, so a second violation in an existing file still fails.
const serverExceptions = [
  'agent-runtime/generation-tools.ts -> lib/store/media-generation',
  'agent-runtime/route-response.ts -> next/server',
  'agents/http.ts -> next/server',
  'api-response.ts -> next/server',
  'chatgpt-plan/route.ts -> next/server',
  'classroom-storage.ts -> next/server',
  'folder-name-errors.ts -> next/server',
  'identity/anonymous-cookie.ts -> next/headers',
  'identity/resolve.ts -> next/headers',
  'media-origin.ts -> next/server',
  'render-queue/routes.ts -> next/server',
  'resolve-model.ts -> next/server',
];

const clientPath = /^(?:components|lib\/(?:store|hooks))(?:\/|$)/;
const framework = /^(?:next|react|react-dom)(?:\/|$)/;

function serverImports(file: string, source: string) {
  // Include type imports, re-exports, literal import() and CommonJS require().
  const { importedFiles } = ts.preProcessFile(source, true, true);
  const imports: string[] = [];
  for (const { fileName } of importedFiles) {
    const target = fileName.startsWith('.')
      ? posix.join('lib/server', posix.dirname(file), fileName)
      : posix.normalize(fileName.replace(/^@\//, ''));
    if (framework.test(target) || clientPath.test(target)) imports.push(`${file} -> ${target}`);
  }
  return imports;
}

it('keeps framework and client imports out of lib/server', () => {
  const imports = readdirSync('lib/server', { recursive: true, encoding: 'utf8' })
    .filter((file) => /\.[cm]?[jt]sx?$/.test(file))
    .flatMap((file) =>
      serverImports(file.split(sep).join('/'), readFileSync(`lib/server/${file}`, 'utf8')),
    );
  expect(imports.sort()).toEqual(serverExceptions);
});

it('checks relative paths and lazy imports without matching comments or sibling directories', () => {
  expect(
    serverImports(
      'runtime/example.ts',
      `
    // import 'react';
    import type { T } from 'next/server';
    export * from '../../store/stage';
    void import('@/components/widget');
    require('@/lib/hooks/use-stage');
    import '@/lib/storefront';
  `,
    ),
  ).toEqual([
    'runtime/example.ts -> next/server',
    'runtime/example.ts -> lib/store/stage',
    'runtime/example.ts -> components/widget',
    'runtime/example.ts -> lib/hooks/use-stage',
  ]);
});

// This second inventory follows value imports across mixed directories,
// including lazy branches. Keep it separate from the direct server rules.
const runtimeExceptions = [
  'lib/audio/adopt-cached-narration.ts: client',
  'lib/audio/agent-voice.ts: client',
  'lib/audio/persist-narration-reference.ts: client',
  'lib/audio/voice-registration-client.ts: client',
  'lib/audio/voxcpm-voices.ts: client, react',
  'lib/classroom/generation-permission.ts: client, zustand',
  'lib/contexts/media-stage-context.tsx: client, react',
  'lib/device-storage/database.ts: dexie',
  'lib/edit/course-timeline.ts: zustand',
  'lib/i18n/config.ts: react-i18next',
  'lib/legacy-browser-storage/index.ts: dexie',
  'lib/legacy-browser-storage/schema.ts: dexie',
  'lib/media/commit-to-pool.ts: client',
  'lib/media/persist-media-reference.ts: client',
  'lib/media/resolve-media-ref.ts: client',
  'lib/media/use-asset-url.ts: client, react',
  'lib/model-settings/use-model-settings.ts: client, react',
  'lib/orchestration/registry/store.ts: zustand',
  'lib/server/api-response.ts: next/server',
  'lib/server/identity/anonymous-cookie.ts: next/headers',
  'lib/server/identity/resolve.ts: next/headers',
  'lib/store/canvas.ts: client, zustand',
  'lib/store/known-scenes.ts: client',
  'lib/store/kv-persist.ts: client',
  'lib/store/media-generation.ts: client, zustand',
  'lib/store/persist-health.ts: client',
  'lib/store/save-refusal-notice.ts: client',
  'lib/store/settings.ts: client, zustand, zustand/middleware',
  'lib/store/stage.ts: client, zustand',
  'lib/store/user-profile.ts: client, zustand, zustand/middleware',
  'lib/utils/create-selectors.ts: zustand',
];

function hasClientDirective(file: string) {
  const scanner = ts.createScanner(
    ts.ScriptTarget.Latest,
    true,
    ts.LanguageVariant.Standard,
    readFileSync(file, 'utf8'),
  );
  return scanner.scan() === ts.SyntaxKind.StringLiteral && scanner.getTokenValue() === 'use client';
}

it('prevents new browser modules on the standalone worker graph', () => {
  const { metafile } = buildSync({
    entryPoints: ['runtime/main.ts'],
    bundle: true,
    platform: 'node',
    packages: 'external',
    format: 'esm',
    metafile: true,
    write: false,
  });
  const found: string[] = [];
  for (const [file, input] of Object.entries(metafile.inputs)) {
    const dependencies = input.imports
      .filter(
        ({ external, path }) =>
          external &&
          (framework.test(path) || /^(?:zustand|dexie|react-i18next)(?:\/|$)/.test(path)),
      )
      .map(({ path }) => path);
    if (clientPath.test(file) || hasClientDirective(file)) {
      dependencies.push('client');
    }
    if (dependencies.length) found.push(`${file}: ${dependencies.sort().join(', ')}`);
  }
  expect(found.sort()).toEqual(runtimeExceptions);
});

// The product validates with TypeBox. Only the files listed here still import
// zod; the list may only shrink. The Runtime contract is also self-contained,
// so its generated SDK and OpenAPI document never depend on application code.
const zod = /^zod(?:\/|$)/;
const contractDependency = /^(?:typebox(?:\/|$)|node:|prettier$)/;

function sourceFiles(directory: string) {
  return readdirSync(directory, { recursive: true, encoding: 'utf8' })
    .filter((file) => /\.[cm]?[jt]sx?$/.test(file) && !file.split(sep).includes('node_modules'))
    .map((file) => posix.join(directory, file.split(sep).join('/')));
}

function importsOf(file: string, source = readFileSync(file, 'utf8')) {
  return ts.preProcessFile(source, true, true).importedFiles.map(({ fileName }) => fileName);
}

function zodImports(file: string, source?: string) {
  return importsOf(file, source)
    .filter((target) => zod.test(target))
    .map((target) => `${file} -> ${target}`);
}

const productDirectories = [
  'app',
  'cli',
  'components',
  'configs',
  'launcher',
  'lib',
  'render-service',
  'runtime',
  'scripts',
];
const productFiles = ['instrumentation.ts', 'next.config.ts', 'proxy.ts'];
const zodExceptions = [
  'components/scene-renderers/pbl/v3/use-project-drafts.ts -> zod',
  'lib/audio/voice-config-schema.ts -> zod',
  'lib/chat/pi/interactive-state-evidence.ts -> zod',
  'lib/pbl/v2/agents/planner.ts -> zod',
  'lib/pbl/v2/operations/runtime/schemas.ts -> zod',
  'lib/pbl/v3/domain/project/project-schema.ts -> zod',
  'lib/server/native-chat/turn-material.ts -> zod',
  'lib/server/pbl-v3/application.ts -> zod',
  'lib/server/pbl-v3/generation/author.ts -> zod',
  'lib/server/pbl-v3/generation/source.ts -> zod',
  'lib/server/pbl-v3/project-package.ts -> zod',
  'lib/server/pbl-v3/report-analysis.ts -> zod',
];

it('keeps zod out of the product, except in the listed files', () => {
  const files = [...productDirectories.flatMap(sourceFiles), ...productFiles];
  expect(files.flatMap((file) => zodImports(file)).sort()).toEqual(zodExceptions);
});

it('finds zod in every import form', () => {
  expect(
    zodImports(
      'runtime/example.ts',
      `
    // import { z } from 'zod';
    import type { ZodType } from 'zod';
    export * from 'zod/v4';
    void import('zod/mini');
    require('zod');
    import 'zodiac';
  `,
    ),
  ).toEqual([
    'runtime/example.ts -> zod',
    'runtime/example.ts -> zod/v4',
    'runtime/example.ts -> zod/mini',
    'runtime/example.ts -> zod',
  ]);
});

// The `openmaic` command line is a client like any other: the generated SDK,
// its own files and Node. `tsx` only loads its sources.
it('keeps the CLI on the SDK and Node built-ins', () => {
  const outside: string[] = [];
  for (const file of sourceFiles('cli')) {
    for (const target of importsOf(file)) {
      const path = target.startsWith('.') ? posix.join(posix.dirname(file), target) : target;
      const allowed =
        path.startsWith('node:') ||
        path.startsWith('cli/') ||
        path === 'runtime/contract/generated/sdk';
      if (!allowed) outside.push(`${file} -> ${target}`);
    }
  }
  expect(outside).toEqual(['cli/openmaic.mjs -> tsx']);
});

it('keeps the contract self-contained', () => {
  const outside: string[] = [];
  for (const file of sourceFiles('runtime/contract')) {
    for (const target of importsOf(file)) {
      const local =
        target.startsWith('.') &&
        posix.join(posix.dirname(file), target).startsWith('runtime/contract/');
      if (!local && !contractDependency.test(target)) outside.push(`${file} -> ${target}`);
    }
  }
  expect(outside).toEqual([]);
  // The generated SDK stands alone: no import at all.
  expect(importsOf('runtime/contract/generated/sdk.ts')).toEqual([]);
});
