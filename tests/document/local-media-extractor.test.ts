import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve as resolvePath } from 'node:path';
import { promisify } from 'node:util';

import { describe, expect, it, vi } from 'vitest';

import type { MediaExtractorInput, MediaExtractorProvider } from '@/lib/document';
import { selectMediaExtractorProvider } from '@/lib/document/extractors/media-registry';
import {
  createLocalMediaExtractorProvider,
  defaultMediaCommands,
} from '@/lib/document/extractors/local-media';

// No operator ASR configuration: local transcription has no provider.
vi.mock('@/lib/server/provider-config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/server/provider-config')>()),
  resolveServerASRProviderId: () => undefined,
}));

const execFileAsync = promisify(execFile);
const unavailableCommands = {
  resolve: vi.fn(async (name: 'ffmpeg' | 'ffprobe') => {
    throw new Error(`${name} missing`);
  }),
  run: vi.fn(),
};
const input: MediaExtractorInput = {
  buffer: Buffer.from('fixture'),
  fileName: 'lesson.mp4',
  mimeType: 'video/mp4',
  config: { providerId: '' },
};

function cloudProvider(available: boolean): MediaExtractorProvider {
  return {
    id: 'cloud',
    displayName: 'Cloud',
    version: '1',
    supportedMimeTypes: ['video/mp4'],
    capabilities: {
      transcript: true,
      keyframes: true,
      synopsis: true,
      ocr: true,
      async: true,
    },
    availability: vi.fn(async () => ({ available })),
    extract: vi.fn(),
  };
}

describe('optional local media extractor availability', () => {
  it('does not offer the local provider when either executable is absent', async () => {
    const local = createLocalMediaExtractorProvider({ commands: unavailableCommands });

    await expect(local.availability?.(input)).resolves.toMatchObject({ available: false });
    expect(unavailableCommands.resolve).toHaveBeenCalledWith('ffmpeg');
    expect(unavailableCommands.resolve).toHaveBeenCalledWith('ffprobe');
  });

  it('still selects the local provider for a silent video without a server ASR provider', async () => {
    const commands = { resolve: vi.fn(async () => '/usr/bin/tool'), run: vi.fn() };
    const local = createLocalMediaExtractorProvider({ commands });

    await expect(
      selectMediaExtractorProvider({
        mimeType: input.mimeType,
        input,
        providers: [cloudProvider(false), local],
      }),
    ).resolves.toBe(local);
  });

  it('falls back to a configured cloud provider without calling local extraction', async () => {
    const cloud = cloudProvider(true);
    const local = createLocalMediaExtractorProvider({ commands: unavailableCommands });

    await expect(
      selectMediaExtractorProvider({
        mimeType: input.mimeType,
        input,
        providers: [local, cloud],
      }),
    ).resolves.toBe(cloud);
  });

  it('names both enablement paths when no provider is available', async () => {
    const local = createLocalMediaExtractorProvider({ commands: unavailableCommands });

    await expect(
      selectMediaExtractorProvider({
        mimeType: input.mimeType,
        input,
        providers: [cloudProvider(false), local],
      }),
    ).rejects.toThrow(/Configure AliDocMind credentials.*install ffmpeg.*configure a server ASR/i);
  });
});

async function withEnv(
  overrides: Partial<Record<'PATH' | 'PATHEXT', string | undefined>>,
  fn: () => Promise<void>,
): Promise<void> {
  const previous = new Map<'PATH' | 'PATHEXT', string | undefined>();
  for (const key of Object.keys(overrides) as Array<'PATH' | 'PATHEXT'>) {
    previous.set(key, process.env[key]);
    const value = overrides[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    await fn();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function createExecutableFile(directory: string, fileName: string): Promise<string> {
  const fullPath = resolvePath(directory, fileName);
  await writeFile(fullPath, process.platform === 'win32' ? '' : '#!/bin/sh\nexit 0\n');
  if (process.platform !== 'win32') await chmod(fullPath, 0o755);
  return fullPath;
}

describe('defaultMediaCommands.resolve', () => {
  it('resolves direct executables on PATH according to platform rules', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'openmaic-media-resolve-'));
    const fallbackDirectory = await mkdtemp(join(tmpdir(), 'openmaic-media-resolve-fallback-'));
    try {
      if (process.platform === 'win32') {
        await createExecutableFile(directory, 'ffmpeg.cmd');
        const ffmpegExe = await createExecutableFile(directory, 'ffmpeg.exe');
        const ffprobeCom = await createExecutableFile(directory, 'ffprobe.com');
        const ffprobeExe = await createExecutableFile(directory, 'ffprobe.exe');

        await withEnv({ PATH: directory, PATHEXT: '.CMD;.EXE;.COM' }, async () => {
          await expect(defaultMediaCommands.resolve('ffmpeg')).resolves.toBe(ffmpegExe);
        });
        await withEnv({ PATH: directory, PATHEXT: '.COM;.EXE' }, async () => {
          await expect(defaultMediaCommands.resolve('ffprobe')).resolves.toBe(ffprobeCom);
        });
        await withEnv({ PATH: directory, PATHEXT: '.BAT;.CMD' }, async () => {
          await expect(defaultMediaCommands.resolve('ffprobe')).resolves.toBe(ffprobeExe);
        });
        await withEnv({ PATH: directory, PATHEXT: undefined }, async () => {
          await expect(defaultMediaCommands.resolve('ffprobe')).resolves.toBe(ffprobeExe);
        });
      } else {
        await writeFile(resolvePath(directory, 'ffmpeg'), '#!/bin/sh\nexit 0\n');
        const ffmpeg = await createExecutableFile(fallbackDirectory, 'ffmpeg');

        await withEnv({ PATH: [directory, fallbackDirectory].join(delimiter) }, async () => {
          await expect(defaultMediaCommands.resolve('ffmpeg')).resolves.toBe(ffmpeg);
        });
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
      await rm(fallbackDirectory, { recursive: true, force: true });
    }
  });

  it('skips a directory matching the executable name', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'openmaic-media-dir-'));
    const fallbackDirectory = await mkdtemp(join(tmpdir(), 'openmaic-media-dir-fallback-'));
    try {
      const fileName = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
      await mkdir(resolvePath(directory, fileName));
      const ffmpeg = await createExecutableFile(fallbackDirectory, fileName);

      await withEnv({ PATH: [directory, fallbackDirectory].join(delimiter) }, async () => {
        await expect(defaultMediaCommands.resolve('ffmpeg')).resolves.toBe(ffmpeg);
      });
      // POSIX also scans standard system directories (/usr/bin, etc.), so this
      // PATH-only absence check is deterministic on Windows only.
      if (process.platform === 'win32') {
        await withEnv({ PATH: directory }, async () => {
          await expect(defaultMediaCommands.resolve('ffmpeg')).rejects.toThrow(
            /ffmpeg is unavailable/i,
          );
        });
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
      await rm(fallbackDirectory, { recursive: true, force: true });
    }
  });

  it('reports local provider availability from PATH entries with spaces, including quotes on Windows', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'openmaic media bin-'));
    try {
      const extension = process.platform === 'win32' ? '.exe' : '';
      await createExecutableFile(directory, `ffmpeg${extension}`);
      const ffprobePath = await createExecutableFile(directory, `ffprobe${extension}`);
      const pathValue = process.platform === 'win32' ? `"${directory}"` : directory;

      await withEnv({ PATH: pathValue }, async () => {
        const local = createLocalMediaExtractorProvider();
        await expect(local.availability?.(input)).resolves.toEqual({ available: true });

        if (process.platform === 'win32') {
          await rm(ffprobePath);
          await expect(local.availability?.(input)).resolves.toMatchObject({
            available: false,
            reason: expect.stringMatching(/ffprobe is unavailable/i),
          });
        }
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

let ffmpegAvailable = false;
try {
  await Promise.all([
    defaultMediaCommands.resolve('ffmpeg'),
    defaultMediaCommands.resolve('ffprobe'),
  ]);
  ffmpegAvailable = true;
} catch {
  // The real-pipeline suite is optional, like the PostgreSQL-backed suites.
}

describe.skipIf(!ffmpegAvailable)('local media extractor real pipeline', () => {
  it('probes, chunks, transcribes, and timestamps a tiny fixture', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'openmaic-media-test-'));
    const fixturePath = join(directory, 'fixture.mp4');
    try {
      await execFileAsync('ffmpeg', [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-f',
        'lavfi',
        '-i',
        'color=c=blue:s=160x90:d=2',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:duration=2',
        '-shortest',
        '-c:v',
        'libx264',
        '-c:a',
        'aac',
        fixturePath,
      ]);
      const provider = createLocalMediaExtractorProvider({
        transcribe: vi.fn(async () => ({ text: 'A tiny local transcript.' })),
        resolveASRConfig: () => ({
          providerId: 'openai-whisper',
          modelId: 'whisper-1',
          language: 'auto',
        }),
      });

      const artifact = await provider.extract({
        buffer: await readFile(fixturePath),
        fileName: 'fixture.mp4',
        mimeType: 'video/mp4',
        config: { providerId: 'local-ffmpeg' },
      });

      expect(artifact.metadata.durationMs).toBeGreaterThan(1_500);
      expect(artifact.transcript).toEqual([
        expect.objectContaining({
          startMs: 0,
          endMs: expect.any(Number),
          text: 'A tiny local transcript.',
        }),
      ]);
      expect(artifact.transcript?.[0].endMs).toBeGreaterThan(1_500);
      expect(artifact.keyframes?.length).toBeGreaterThan(0);
      const keyframe = artifact.assets?.[0];
      expect(keyframe).toMatchObject({ type: 'image', mimeType: 'image/webp' });
      // Keyframe `data` must be a data URL, the same form every other
      // `DocumentAsset` producer emits and the form document-bundle consumers
      // (`pdf-compat` → `decodeBase64DataUrl`) expect. Material extraction
      // accepts both forms via `decodeMediaAssetData`. This test needs ffmpeg,
      // so it does not run in CI.
      expect(keyframe?.data).toMatch(/^data:image\/webp;base64,[A-Za-z0-9+/]+=*$/);

      const deadlineProvider = createLocalMediaExtractorProvider({
        transcribe: vi.fn(() => new Promise<{ text: string }>(() => undefined)),
        resolveASRConfig: () => ({
          providerId: 'openai-whisper',
          modelId: 'whisper-1',
          language: 'auto',
        }),
        jobTimeoutMs: 2_000,
      });
      await expect(
        deadlineProvider.extract({
          buffer: await readFile(fixturePath),
          fileName: 'long-running.mp4',
          mimeType: 'video/mp4',
          config: { providerId: 'local-ffmpeg' },
        }),
      ).rejects.toThrow(/media extraction job deadline exceeded/);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }, 30_000);
});
