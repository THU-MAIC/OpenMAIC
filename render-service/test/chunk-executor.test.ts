import { LocalDiskArtifactStore } from '../src/artifact-store.js';
import { RenderCoordinator } from '../src/render-coordinator.js';
import { InProcessExecutor } from '../src/render-executor.js';
import { createMemoryJobStore } from './support/fakes.js';
import { owner, submitRender } from './support/identities.js';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ChunkExecutorError,
  createRenderPlan,
  executeRenderChunks,
  freezeRenderPlan,
  renderChunkInTerminatedProcess,
  validateChunkResults,
  type ChunkExecutorDependencies,
} from '../src/chunk-executor.js';
import type { AssembleResult, ChunkResult, PlanResult } from '@hyperframes/producer/distributed';

const scratch: string[] = [];
const options = { fps: 30, quality: 'draft', format: 'mp4' } as const;

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(scratch.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

function setup(): { projectDir: string; planDir: string; outputPath: string } {
  const root = join(tmpdir(), `chunk-executor-${randomUUID()}`);
  scratch.push(root);
  return {
    projectDir: join(root, 'project'),
    planDir: join(root, 'plan'),
    outputPath: join(root, 'output.mp4'),
  };
}

async function materializeProject(projectDir: string): Promise<void> {
  await mkdir(projectDir, { recursive: true });
  await writeFile(
    join(projectDir, 'index.html'),
    '<div data-composition-id="test" data-width="1920" data-height="1080"></div>',
  );
}

function producerPlan(planDir: string, chunkCount = 3): PlanResult {
  return {
    planDir,
    planHash: 'producer-plan-hash',
    chunkCount,
    totalFrames: 90,
    fps: 30,
    width: 1920,
    height: 1080,
    format: 'mp4',
    ffmpegVersion: 'ffmpeg-test',
    producerVersion: 'producer-test',
  };
}

async function fakePlan(
  _projectDir: string,
  _config: unknown,
  planDir: string,
): Promise<PlanResult> {
  await mkdir(join(planDir, 'meta'), { recursive: true });
  await writeFile(join(planDir, 'plan.json'), JSON.stringify({ hasAudio: false }));
  await mkdir(join(planDir, 'compiled', 'assets', 'fonts'), { recursive: true });
  await writeFile(join(planDir, 'compiled', 'index.html'), '<html></html>');
  await writeFile(join(planDir, 'compiled', 'assets', 'fonts', 'test.woff2'), 'font');
  await writeFile(
    join(planDir, 'meta', 'encoder.json'),
    // Match the producer snapshot contract: only PRODUCER_RUNTIME_* and
    // PRODUCER_RENDER_* values are persisted in encoder.json.runtimeEnv.
    JSON.stringify({ runtimeEnv: { PRODUCER_RUNTIME_TEST: '1' } }),
  );
  await writeFile(
    join(planDir, 'meta', 'chunks.json'),
    JSON.stringify([
      { index: 0, startFrame: 0, endFrame: 30 },
      { index: 1, startFrame: 30, endFrame: 60 },
      { index: 2, startFrame: 60, endFrame: 90 },
    ]),
  );
  return producerPlan(planDir);
}

function fakeChunkResult(
  path: string,
  index: number,
  sha256: string,
  planHash = '',
): ChunkResult & { planHash?: string } {
  return {
    outputPath: path,
    outputKind: 'file',
    framesEncoded: 30,
    sha256,
    durationMs: 1,
    planHashMs: 1,
    sessionBootMs: 0,
    captureStageMs: 1,
    encodeStageMs: 1,
    workers: 1,
    perfPath: `${path}.perf.json`,
    planHash,
  };
}

function deps(overrides: Partial<ChunkExecutorDependencies> = {}): ChunkExecutorDependencies {
  return {
    plan: fakePlan,
    renderChunk: async (_planDir, index, outputPath) => {
      const bytes = Buffer.from(`chunk-${index}`);
      await writeFile(outputPath, bytes);
      const sha256 = (await import('node:crypto')).createHash('sha256').update(bytes).digest('hex');
      const result = fakeChunkResult(outputPath, index, sha256);
      const { outputPath: _outputPath, perfPath: _perfPath, ...sidecar } = result;
      await writeFile(
        `${outputPath}.perf.json`,
        JSON.stringify({ ...sidecar, planHash: 'producer-plan-hash' }),
      );
      return result;
    },
    assemble: async (_planDir, paths, _audio, outputPath): Promise<AssembleResult> => {
      await writeFile(
        outputPath,
        (await Promise.all(paths.map((path) => readFile(path)))).join(''),
      );
      return { outputPath, durationMs: 1, framesEncoded: 90, fileSize: 1 };
    },
    ...overrides,
  };
}

describe('local bounded chunk executor', () => {
  it('answers Producer font lookups offline under the egress lockdown', async () => {
    vi.stubEnv('RENDER_EGRESS_LOCKDOWN_ACTIVE', 'true');
    const request = { ...setup(), options };
    await materializeProject(request.projectDir);
    const authored = await readFile(join(request.projectDir, 'index.html'), 'utf8');
    const seen: unknown[] = [];
    const lookups: number[] = [];
    const google = 'https://fonts.googleapis.com/css2?family=';
    await createRenderPlan(
      { ...request, onFontFallback: (fallback) => seen.push(fallback) },
      {
        plan: async (dir, config, planDir) => {
          expect(config).toMatchObject({ failClosedFontFetch: false, rejectOnSystemFonts: true });
          for (const family of ['LXGW%20WenKai', 'Calibri', 'MissingFace']) {
            lookups.push((await fetch(`${google}${family}:ital,wght@0,400`)).status);
          }
          lookups.push((await fetch('https://fonts.gstatic.com/s/inter/v1/face.woff2')).status);
          expect(await readFile(join(dir, 'index.html'), 'utf8')).toBe(authored);
          const result = await fakePlan(dir, config, planDir);
          // Producer embeds a bundled face under an alias such as Calibri.
          await writeFile(
            join(planDir, 'compiled', 'index.html'),
            '<style>@font-face { font-family: "Calibri"; src: url("data:,") }</style>',
          );
          return result;
        },
      },
    );
    expect(lookups).toEqual([404, 404, 404, 404]);
    expect(seen).toEqual([{ families: ['LXGW WenKai', 'MissingFace'] }]);
  });

  it('leaves font lookups to Producer when egress is open', async () => {
    const request = { ...setup(), options };
    await materializeProject(request.projectDir);
    const seen: unknown[] = [];
    const online = vi.fn(async () => new Response('css', { status: 200 }));
    vi.stubGlobal('fetch', online);
    try {
      await createRenderPlan(
        { ...request, onFontFallback: (fallback) => seen.push(fallback) },
        {
          plan: async (dir, config, planDir) => {
            expect(config).toMatchObject({ failClosedFontFetch: false });
            const response = await fetch('https://fonts.googleapis.com/css2?family=Kanit');
            expect(response.status).toBe(200);
            return fakePlan(dir, config, planDir);
          },
        },
      );
    } finally {
      vi.unstubAllGlobals();
    }
    expect(online).toHaveBeenCalledTimes(1);
    expect(seen).toEqual([]);
  });

  it.each(['audio.m4a', 'audio.aac', null])(
    'passes the plan audio artifact %s to assembly',
    async (filename) => {
      const paths = setup();
      await materializeProject(paths.projectDir);
      let assembledAudio: string | null | undefined;
      const dependencies = deps();
      const assemble = dependencies.assemble!;
      await executeRenderChunks(
        { ...paths, options },
        deps({
          plan: async (...args) => {
            const result = await fakePlan(...args);
            await writeFile(
              join(paths.planDir, 'plan.json'),
              JSON.stringify({ hasAudio: filename !== null }),
            );
            if (filename) await writeFile(join(paths.planDir, filename), 'mixed-audio');
            return result;
          },
          assemble: async (...args) => {
            assembledAudio = args[2];
            return assemble(...args);
          },
        }),
      );
      expect(assembledAudio).toBe(filename ? join(paths.planDir, filename) : null);
    },
  );

  it('rejects a plan whose declared audio artifact is missing before assembly', async () => {
    const paths = setup();
    await materializeProject(paths.projectDir);
    let assembled = false;
    await expect(
      executeRenderChunks(
        { ...paths, options },
        deps({
          plan: async (...args) => {
            const result = await fakePlan(...args);
            await writeFile(join(paths.planDir, 'plan.json'), JSON.stringify({ hasAudio: true }));
            return result;
          },
          assemble: async () => {
            assembled = true;
            throw new Error('Assembly should not be called');
          },
        }),
      ),
    ).rejects.toMatchObject({
      code: 'assembly_failed',
      message: expect.stringContaining('audio artifact is missing'),
    });
    expect(assembled).toBe(false);
  });

  it('ignores stale audio from a failed planning attempt when the current plan has no audio', async () => {
    const paths = setup();
    await materializeProject(paths.projectDir);
    let assembledAudio: string | null | undefined;
    const dependencies = deps();
    const assemble = dependencies.assemble!;
    await executeRenderChunks(
      { ...paths, options },
      deps({
        plan: async (...args) => {
          const result = await fakePlan(...args);
          await writeFile(join(paths.planDir, 'audio.m4a'), 'stale-audio');
          return result;
        },
        assemble: async (...args) => {
          assembledAudio = args[2];
          return assemble(...args);
        },
      }),
    );
    expect(assembledAudio).toBeNull();
  });

  it('waits for a worker to exit after reporting a result', async () => {
    const { projectDir, outputPath } = setup();
    await materializeProject(projectDir);
    const worker = join(projectDir, 'worker.mjs');
    await writeFile(
      worker,
      `
      import { writeFileSync } from 'node:fs';
      process.once('message', ({ outputPath }) => {
        process.send({ ok: true, result: { outputPath } });
        process.disconnect();
        setTimeout(() => writeFileSync(outputPath, 'done'), 100);
      });
    `,
    );
    await renderChunkInTerminatedProcess(projectDir, 0, outputPath, undefined, worker);
    expect(await readFile(outputPath, 'utf8')).toBe('done');
  });

  it('terminates a real child worker on deadline without crashing the parent', async () => {
    const controller = new AbortController();
    const fixture = join(
      dirname(fileURLToPath(import.meta.url)),
      'fixtures',
      'hanging-chunk-worker.mjs',
    );
    const operation = renderChunkInTerminatedProcess(
      '/tmp/plan',
      0,
      '/tmp/chunk.mp4',
      controller.signal,
      fixture,
    );
    setTimeout(() => controller.abort(), 10);
    await expect(operation).rejects.toMatchObject<ChunkExecutorError>({
      code: 'chunk_execution_failed',
      message: 'Render cancelled',
    });
    expect(process.connected).not.toBe(false);
    // This worker ignores the request to exit, so the grace period has to pass.
  }, 15_000);

  it('ends the browser of a cancelled worker', async () => {
    const { projectDir, outputPath: pidPath } = setup();
    await mkdir(projectDir, { recursive: true });
    const browser = join(projectDir, 'browser.sh');
    await writeFile(browser, '#!/bin/sh\necho $$ > "$BROWSER_PID_PATH"\nexec sleep 60\n', {
      mode: 0o755,
    });
    const hooks = new URL('./fixtures/browser-chunk-render.mjs', import.meta.url).href;
    vi.stubEnv('NODE_OPTIONS', `--import ${hooks}`);
    const controller = new AbortController();
    const operation = renderChunkInTerminatedProcess(browser, 0, pidPath, controller.signal);
    const cancelled = expect(operation).rejects.toThrow('Render cancelled');
    const pid = await vi.waitFor(
      async () => {
        const value = Number(await readFile(pidPath, 'utf8'));
        expect(value).toBeGreaterThan(0);
        return value;
      },
      { timeout: 10_000 },
    );
    try {
      controller.abort();
      await cancelled;
      await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow('ESRCH'));
    } finally {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Already gone, as it should be.
      }
    }
  }, 20_000);

  it('freezes immutable plan metadata and preserves producer frame boundaries', async () => {
    const paths = setup();
    await materializeProject(paths.projectDir);
    const plan = await createRenderPlan(
      { ...paths, options, chunkCount: 3, chunkWorkers: 1, maxParallelChunks: 2 },
      deps(),
    );
    expect(plan.chunks.map(({ startFrame, endFrame }) => [startFrame, endFrame])).toEqual([
      [0, 30],
      [30, 60],
      [60, 90],
    ]);
    expect(Object.isFrozen(plan)).toBe(true);
    expect(Object.isFrozen(plan.chunks)).toBe(true);
    expect(plan.assets.map((asset) => asset.path)).toContain('index.html');
    expect(plan.fonts.map((asset) => asset.path)).toContain('assets/fonts/test.woff2');
    expect(plan.runtime).toEqual({ PRODUCER_RUNTIME_TEST: '1', captureMode: 'unknown' });
  });

  it('limits chunk fan-out and retries an incomplete output idempotently', async () => {
    const paths = setup();
    await materializeProject(paths.projectDir);
    let active = 0;
    let peak = 0;
    let calls = 0;
    let plans = 0;
    const dependencies = deps({
      plan: async (...args) => {
        plans += 1;
        return fakePlan(...args);
      },
      onChunkStarted: async () => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 1));
        active -= 1;
      },
      renderChunk: async (_planDir, index, outputPath) => {
        calls += 1;
        const bytes = Buffer.from(`retry-${index}`);
        await writeFile(outputPath, bytes);
        const sha256 = (await import('node:crypto'))
          .createHash('sha256')
          .update(bytes)
          .digest('hex');
        const result = fakeChunkResult(outputPath, index, sha256);
        await writeFile(
          `${outputPath}.perf.json`,
          JSON.stringify({ ...result, planHash: 'producer-plan-hash' }),
        );
        return result;
      },
    });
    const result = await executeRenderChunks(
      { ...paths, options, chunkCount: 3, chunkWorkers: 1, maxParallelChunks: 2 },
      dependencies,
    );
    expect(peak).toBeLessThanOrEqual(2);
    expect(calls).toBe(3);
    expect(result.chunks).toHaveLength(3);

    await executeRenderChunks(
      { ...paths, options, chunkCount: 3, chunkWorkers: 1, maxParallelChunks: 2 },
      dependencies,
    );
    expect(calls).toBe(3);
    expect(plans).toBe(1);
  });

  it('propagates the one-worker cap into chunk capture sizing and restores the environment', async () => {
    const paths = setup();
    await materializeProject(paths.projectDir);
    const previousMaxWorkers = process.env.PRODUCER_MAX_WORKERS;
    const previousMinParallelFrames = process.env.PRODUCER_MIN_PARALLEL_FRAMES;
    process.env.PRODUCER_MAX_WORKERS = '7';
    process.env.PRODUCER_MIN_PARALLEL_FRAMES = '120';
    let planEnvironment: { maxWorkers?: string; minParallelFrames?: string } | undefined;
    const observed: Array<{ maxWorkers?: string; minParallelFrames?: string }> = [];
    const renderChunk = deps().renderChunk!;

    try {
      await executeRenderChunks(
        { ...paths, options, chunkCount: 3, chunkWorkers: 1, maxParallelChunks: 2 },
        deps({
          plan: async (...args) => {
            planEnvironment = {
              maxWorkers: process.env.PRODUCER_MAX_WORKERS,
              minParallelFrames: process.env.PRODUCER_MIN_PARALLEL_FRAMES,
            };
            return fakePlan(...args);
          },
          renderChunk: async (...args) => {
            observed.push({
              maxWorkers: process.env.PRODUCER_MAX_WORKERS,
              minParallelFrames: process.env.PRODUCER_MIN_PARALLEL_FRAMES,
            });
            return renderChunk(...args);
          },
        }),
      );

      expect(planEnvironment).toEqual({
        maxWorkers: '1',
        minParallelFrames: String(Number.MAX_SAFE_INTEGER),
      });
      expect(observed).toEqual(
        Array.from({ length: 3 }, () => ({
          maxWorkers: '1',
          minParallelFrames: String(Number.MAX_SAFE_INTEGER),
        })),
      );
      expect(process.env.PRODUCER_MAX_WORKERS).toBe('7');
      expect(process.env.PRODUCER_MIN_PARALLEL_FRAMES).toBe('120');
    } finally {
      if (previousMaxWorkers === undefined) delete process.env.PRODUCER_MAX_WORKERS;
      else process.env.PRODUCER_MAX_WORKERS = previousMaxWorkers;
      if (previousMinParallelFrames === undefined) delete process.env.PRODUCER_MIN_PARALLEL_FRAMES;
      else process.env.PRODUCER_MIN_PARALLEL_FRAMES = previousMinParallelFrames;
    }
  });

  it('drains sibling chunks after one worker fails', async () => {
    const paths = setup();
    await materializeProject(paths.projectDir);
    let siblingSettled = false;
    await expect(
      executeRenderChunks(
        { ...paths, options, chunkCount: 3, maxParallelChunks: 2 },
        deps({
          renderChunk: async (_planDir, index, outputPath) => {
            if (index === 0) throw new Error('injected failure');
            await new Promise((resolve) => setTimeout(resolve, 10));
            siblingSettled = true;
            throw new Error('sibling failure');
          },
        }),
      ),
    ).rejects.toThrow('Chunk 0 failed');
    expect(siblingSettled).toBe(true);
  });

  it('does not retry a chunk after cancellation', async () => {
    const paths = setup();
    await materializeProject(paths.projectDir);
    const controller = new AbortController();
    let calls = 0;
    let started!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    let release!: () => void;
    const settled = new Promise<void>((resolve) => {
      release = resolve;
    });
    const execution = executeRenderChunks(
      { ...paths, options, chunkCount: 3, maxParallelChunks: 1, signal: controller.signal },
      deps({
        renderChunk: async () => {
          calls += 1;
          started();
          await settled;
          throw new Error('cancelled render');
        },
      }),
    );
    await startedPromise;
    controller.abort();
    release();
    await expect(execution).rejects.toThrow('Render cancelled');
    expect(calls).toBe(1);
  });

  it('does not reuse a plan created for a different requested fan-out', async () => {
    const paths = setup();
    await materializeProject(paths.projectDir);
    let plans = 0;
    const dependencies = deps({
      plan: async (...args) => {
        plans += 1;
        return deps().plan!(...args);
      },
    });
    await createRenderPlan({ ...paths, options, chunkCount: 2 }, dependencies);
    await createRenderPlan({ ...paths, options, chunkCount: 4 }, dependencies);
    expect(plans).toBe(2);
  });

  it('rejects chunk settings above the selected resource profile limit', async () => {
    const paths = setup();
    await materializeProject(paths.projectDir);
    await expect(createRenderPlan({ ...paths, options, chunkWorkers: 2 }, deps())).rejects.toThrow(
      /chunkWorkers must be <= 1/,
    );
  });

  it('retries only the failed chunk and validates missing, duplicate, and mismatched sets', async () => {
    const paths = setup();
    await materializeProject(paths.projectDir);
    const attempts = new Map<number, number>();
    const result = await executeRenderChunks(
      { ...paths, options, chunkCount: 3, maxParallelChunks: 1 },
      deps({
        renderChunk: async (_planDir, index, outputPath) => {
          attempts.set(index, (attempts.get(index) ?? 0) + 1);
          if (index === 1 && attempts.get(index) === 1) throw new Error('injected chunk failure');
          const bytes = Buffer.from(`chunk-${index}`);
          await writeFile(outputPath, bytes);
          const sha256 = (await import('node:crypto'))
            .createHash('sha256')
            .update(bytes)
            .digest('hex');
          const chunk = fakeChunkResult(outputPath, index, sha256);
          await writeFile(
            `${outputPath}.perf.json`,
            JSON.stringify({ ...chunk, planHash: 'producer-plan-hash' }),
          );
          return chunk;
        },
      }),
    );

    expect(Object.fromEntries(attempts)).toEqual({ 0: 1, 1: 2, 2: 1 });
    expect(() => validateChunkResults(result.plan, result.chunks.slice(0, 2))).toThrowError(
      expect.objectContaining({ code: 'missing_chunk' }),
    );
    expect(() =>
      validateChunkResults(result.plan, [result.chunks[0], result.chunks[0], result.chunks[2]]),
    ).toThrowError(expect.objectContaining({ code: 'duplicate_chunk' }));
    expect(() =>
      validateChunkResults(result.plan, [result.chunks[1], result.chunks[0], result.chunks[2]]),
    ).toThrowError(expect.objectContaining({ code: 'mismatched_chunk' }));
  });

  it('rejects a stale plan and mismatched chunk output', async () => {
    const paths = setup();
    await materializeProject(paths.projectDir);
    const stale = await createRenderPlan({ ...paths, options, chunkCount: 3 }, deps());
    const localPlanPath = `${stale.planDir}.local.json`;
    const localPlan = JSON.parse(await readFile(localPlanPath, 'utf8')) as { planHash: string };
    await writeFile(localPlanPath, JSON.stringify({ ...localPlan, planHash: 'stale' }));
    await expect(
      import('../src/chunk-executor.js').then(({ readImmutableRenderPlan }) =>
        readImmutableRenderPlan(stale.planDir),
      ),
    ).rejects.toMatchObject<ChunkExecutorError>({
      code: 'stale_chunk',
    });
    await expect(
      executeRenderChunks(
        { ...paths, options, chunkCount: 3 },
        deps({
          renderChunk: async (_planDir, index, outputPath) =>
            fakeChunkResult(`${outputPath}-wrong`, index, 'bad'),
        }),
      ),
    ).rejects.toMatchObject<ChunkExecutorError>({ code: 'mismatched_chunk' });
  });

  it('rejects invalid duplicate and missing chunk plans', () => {
    expect(() =>
      freezeRenderPlan({
        schemaVersion: 1,
        input: {
          projectDir: '/p',
          projectHash: 'project-hash',
          outputPath: '/o',
          options,
          chunkWorkers: 1,
          maxParallelChunks: 1,
          runtimeVersions: { node: 'node', chromium: 'chromium' },
        },
        producer: producerPlan('/plan', 1),
        assets: [],
        fonts: [],
        runtime: {},
        chunks: [{ index: 0, startFrame: 0, endFrame: 10, outputPath: '/a', status: 'pending' }],
      }),
    ).not.toThrow();
  });
});

describe('coordinated chunk cleanup', () => {
  it.each(['success', 'failure', 'deadline', 'cancel'])(
    'removes plan files after %s',
    async (outcome) => {
      const { projectDir } = setup();
      await materializeProject(projectDir);
      const jobs = createMemoryJobStore();
      const artifacts = new LocalDiskArtifactStore();
      const started = Promise.withResolvers<void>();
      const executor = new InProcessExecutor({
        chunkExecution: {},
        requireBeginFrame: false,
        chunkExecutor: (request) =>
          executeRenderChunks(
            request,
            outcome === 'success'
              ? deps()
              : deps({
                  renderChunk: async (planDir) => {
                    started.resolve();
                    if (outcome !== 'failure') {
                      await new Promise<void>((resolve) =>
                        request.signal!.addEventListener('abort', () => resolve(), { once: true }),
                      );
                      await mkdir(planDir, { recursive: true });
                      await writeFile(join(planDir, 'late-frame'), 'frame');
                    }
                    throw new Error('chunk failed');
                  },
                }),
          ),
      });
      const coordinator = new RenderCoordinator(executor, jobs, artifacts, {
        jobDeadlineMs: outcome === 'deadline' ? 500 : 10000,
      });
      const id = await submitRender(coordinator, 'client', projectDir, options);
      if (outcome === 'cancel') {
        await started.promise;
        await coordinator.cancelForOwner(id, owner('client'));
      }
      await new Promise<void>((resolve) => coordinator.closeAdmission(resolve));
      const job = await jobs.get(id);
      if (outcome === 'success') {
        expect(job?.status).toBe('succeeded');
        const output = join(projectDir, 'output.mp4');
        expect(await artifacts.locate(id)).toEqual({ kind: 'file', path: output });
        expect(await readFile(output, 'utf8')).toBe('chunk-0chunk-1chunk-2');
      } else {
        expect(job?.failure?.code).toBe(
          { failure: 'execution_failed', deadline: 'deadline_exceeded', cancel: 'cancelled' }[
            outcome
          ],
        );
      }
      expect(
        (await readdir(dirname(projectDir))).filter((name) => name.startsWith('.render-plan-')),
      ).toEqual([]);
    },
  );
});
