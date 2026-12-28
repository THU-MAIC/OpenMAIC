/**
 * Unit tests for the manifest / batch fetch classification and the batch
 * chunking (cr D1-F2 / D3-F1):
 *
 *  - `fetchStageManifest` answers a TRI-STATE: structural `missing` (404 /
 *    non-live build) vs `transient` (-live 5xx / network / malformed body)
 *    vs `ok`. The save-path veto depends on telling "nothing to protect"
 *    apart from "the server MAY be ahead — do not write".
 *  - `fetchScenesByIds` chunks below the server's per-request cap, so a real
 *    course of a few hundred scenes never trips the endpoint's 400.
 *
 * Criterion discipline: every assertion uses LITERAL values (200 / 404 / 500),
 * never constants imported from the implementation under test.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  fetchScenesByIds,
  fetchStageManifest,
  fetchStageRoster,
  stageRosterChanged,
  type StageManifest,
} from '@/lib/workbench/stage-freshness';
import { scenesBody, snapshotBody } from '../helpers/course-notifications';

// Upstream adaptation: the reference had a `vi.mock('@/lib/live-mode')` here
// and a D1-F5 case asserting that a non-live build short-circuits before any
// request. The live-mode flag is a dropped live-only concern in this port, so
// the mock and that case are gone; a 404 (the current state while the stage
// manifest/scenes routes do not exist yet) classifies as `missing`, which is
// the same fail-open outcome the reference's non-live branch produced.

function okJson(body: unknown) {
  return { ok: true, status: 200, json: async () => body };
}

function stubFetch(impl: (url: string, init?: RequestInit) => Promise<unknown>) {
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
    impl(String(input), init),
  );
  vi.stubGlobal('fetch', fn);
  return fn;
}

const manifestBody: StageManifest = {
  rev: 7,
  scenes: [
    { id: 'scene-1', order: 0, rev: 1 },
    { id: 'scene-2', order: 1, rev: 1 },
  ],
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('fetchStageManifest — 结构性缺失 vs 瞬时故障 vs ok', () => {
  it('200 + 合法 body → ok', async () => {
    const fetchMock = stubFetch(async () => okJson(snapshotBody(manifestBody)));
    const result = await fetchStageManifest('stage-a');
    expect(result).toEqual({ status: 'ok', manifest: manifestBody, name: 'Course' });
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      '/api/v1/courses/stage-a/snapshot',
      expect.objectContaining({
        method: 'GET',
        credentials: 'include',
        signal: expect.any(AbortSignal),
      }),
    );
  });

  it('404 → missing（结构性缺失：无更老的服务器状态需要保护，保存放行）', async () => {
    stubFetch(async () => ({ ok: false, status: 404 }));
    const result = await fetchStageManifest('stage-a');
    expect(result).toEqual({ status: 'missing' });
  });

  it('a course the viewer may only read → missing, like one of someone else', async () => {
    stubFetch(async () => okJson(snapshotBody(manifestBody, { owned: false })));
    expect(await fetchStageManifest('stage-a')).toEqual({ status: 'missing' });
  });

  it('5xx → transient（-live 瞬时故障：服务器可能领先于浏览器，保存不放行）', async () => {
    stubFetch(async () => ({ ok: false, status: 500 }));
    const result = await fetchStageManifest('stage-a');
    expect(result).toEqual({ status: 'transient' });
  });

  it('网络错误 → transient', async () => {
    stubFetch(async () => {
      throw new TypeError('Failed to fetch');
    });
    const result = await fetchStageManifest('stage-a');
    expect(result).toEqual({ status: 'transient' });
  });

  it('畸形 body（scenes 不是数组）→ transient', async () => {
    stubFetch(async () => okJson({ rev: 1, scenes: 'nope' }));
    const result = await fetchStageManifest('stage-a');
    expect(result).toEqual({ status: 'transient' });
  });
});

describe('fetchScenesByIds — 分块不超过服务端批量上限', () => {
  function seedScenes(count: number) {
    const ids = Array.from({ length: count }, (_, i) => `c-${String(i).padStart(4, '0')}`);
    const byId = new Map(
      ids.map((id, i) => [id, { id, stageId: 'stage-a', order: i, title: id, type: 'slide' }]),
    );
    return { ids, byId };
  }

  it('250 个 id → 切成 ≤200 的请求块（字面量 200），结果合并完整', async () => {
    const { ids, byId } = seedScenes(250);
    const requested: string[][] = [];
    const fetchMock = stubFetch(async (url) => {
      const chunk = new URL(url, 'http://localhost').searchParams.get('ids')!.split(',');
      requested.push(chunk);
      // Matches the production endpoint: a chunk over the cap returns 400 — if
      // chunking ever fell back to a single request, this mock would 400.
      if (chunk.length > 200) return { ok: false, status: 400 };
      return okJson(scenesBody(chunk.map((id) => byId.get(id)).filter(Boolean)));
    });

    const scenes = await fetchScenesByIds('stage-a', ids);

    // Criterion 1 (mechanism): chunked requests — no chunk exceeds 200 ids.
    expect(requested.length).toBe(2);
    for (const chunk of requested) expect(chunk.length).toBeLessThanOrEqual(200);
    // Criterion 2 (effect): the results merge completely, in server order.
    expect(scenes.map((s) => s.id)).toEqual(ids);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('asks for the scenes an answer left out, until none is left', async () => {
    const { ids, byId } = seedScenes(5);
    const requested: string[][] = [];
    stubFetch(async (url) => {
      const wanted = new URL(url, 'http://localhost').searchParams.get('ids')!.split(',');
      requested.push(wanted);
      return okJson(
        scenesBody(
          wanted.slice(0, 2).map((id) => byId.get(id)),
          wanted.slice(2),
        ),
      );
    });
    const scenes = await fetchScenesByIds('stage-a', ids);
    expect(scenes.map((s) => s.id)).toEqual(ids);
    expect(requested).toEqual([ids, ids.slice(2), ids.slice(4)]);
  });

  it('keeps what it read when a later part is refused or brings nothing', async () => {
    const { ids, byId } = seedScenes(3);
    let call = 0;
    const later = vi.fn(async (): Promise<unknown> => ({ ok: false, status: 413 }));
    stubFetch(async () => {
      call += 1;
      return call % 2 === 1 ? okJson(scenesBody([byId.get(ids[0]!)], ids.slice(1))) : later();
    });
    expect(await fetchScenesByIds('stage-a', ids)).toHaveLength(1);
    later.mockResolvedValue(okJson(scenesBody([], ids.slice(1))));
    expect(await fetchScenesByIds('stage-a', ids)).toHaveLength(1);
    expect(later).toHaveBeenCalledTimes(2);
  });

  it('keeps successful parts and sibling chunks when a continuation is throttled', async () => {
    const { ids, byId } = seedScenes(201);
    stubFetch(async (url) => {
      const wanted = new URL(url, 'http://localhost').searchParams.get('ids')!.split(',');
      if (wanted.length === 199) return { ok: false, status: 429 };
      return okJson(scenesBody([byId.get(wanted[0]!)], wanted.slice(1)));
    });
    const onFailure = vi.fn();
    const pages = await fetchScenesByIds('stage-a', ids, onFailure);
    expect(onFailure).toHaveBeenCalledOnce();
    expect(pages.map((page) => page.id)).toEqual([ids[0], ids[200]]);
  });

  it.each([{}, { scenes: null }, { scenes: {} }])(
    'reports a malformed scene response as transient and keeps earlier pages (%j)',
    async (malformed) => {
      const { ids, byId } = seedScenes(2);
      const first = byId.get(ids[0]!);
      const onFailure = vi.fn();
      const fetchMock = stubFetch(async () => okJson(malformed));
      fetchMock.mockResolvedValueOnce(okJson(scenesBody([first], ids.slice(1))));

      expect(await fetchScenesByIds('stage-a', ids, onFailure)).toEqual([first]);
      expect(onFailure).toHaveBeenCalledOnce();
    },
  );

  it('distinguishes a transient failure from a missing scene for a generation run', async () => {
    const onFailure = vi.fn();
    stubFetch(async () => ({ ok: false, status: 503 }));
    expect(await fetchScenesByIds('stage-a', ['s1'], onFailure)).toEqual([]);
    expect(onFailure).toHaveBeenCalledOnce();
    onFailure.mockClear();
    stubFetch(async () => okJson(scenesBody([])));
    expect(await fetchScenesByIds('stage-a', ['s1'], onFailure)).toEqual([]);
    expect(onFailure).not.toHaveBeenCalled();
  });

  it('sends an id with a comma as one id', async () => {
    const fetchMock = stubFetch(async () => okJson(scenesBody([])));
    await fetchScenesByIds('stage-a', ['a,b', 'c']);
    const ids = new URL(String(fetchMock.mock.calls[0]![0]), 'http://localhost').searchParams;
    expect(ids.get('ids')!.split(',').map(decodeURIComponent)).toEqual(['a,b', 'c']);
  });

  it('部分块失败 → 返回成功块的场景（未拿到的 id 留给下一 diff 重试）', async () => {
    const { ids, byId } = seedScenes(250);
    let call = 0;
    stubFetch(async (url) => {
      call += 1;
      const chunk = new URL(url, 'http://localhost').searchParams.get('ids')!.split(',');
      if (call === 2) return { ok: false, status: 500 }; // second chunk transient failure
      return okJson(scenesBody(chunk.map((id) => byId.get(id)).filter(Boolean)));
    });

    const scenes = await fetchScenesByIds('stage-a', ids);

    expect(scenes).toHaveLength(200); // only the first chunk's scenes
    expect(scenes.map((s) => s.id)).toEqual(ids.slice(0, 200));
  });

  it('全部块失败 → []（调用方据此中止本 pass，不推进基线）', async () => {
    const { ids } = seedScenes(250);
    stubFetch(async () => ({ ok: false, status: 500 }));
    const scenes = await fetchScenesByIds('stage-a', ids);
    expect(scenes).toEqual([]);
  });
});

describe('挂起的读请求在有限时间内被中止（连接饿死防护）', () => {
  /**
   * The never-ending-senario: on an HTTP/1.1 origin whose per-host connection
   * slots are all held by streams (chat SSE + notifications + HMR …), a queued
   * fetch hangs forever — the platform has no fetch timeout. Each read must
   * abort into its own existing failure path so a sync pass always settles;
   * otherwise one hung pass holds the sync's in-flight gate shut and the
   * course never converges. Time bounds here are literals (5s → not yet
   * settled, 60s → settled), never the implementation's constant.
   */
  function hangingFetch() {
    return stubFetch((_url, init) => {
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () =>
          reject(new Error('The operation was aborted.')),
        );
      });
    });
  }

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('manifest 永不响应 → 5s 时仍未定，60s 前已中止并归为 transient', async () => {
    hangingFetch();
    const promise = fetchStageManifest('stage-a');
    let settled = false;
    const probe = promise.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await vi.advanceTimersByTimeAsync(5_000);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(55_000);
    await probe;
    expect(await promise).toEqual({ status: 'transient' });
  });

  it('场景批量读永不响应 → 5s 时未定，60s 前拒绝（本 pass 中止，走重试预算）', async () => {
    hangingFetch();
    const promise = fetchScenesByIds('stage-a', ['scene-1', 'scene-2']);
    let settled = false;
    const probe = promise.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await vi.advanceTimersByTimeAsync(5_000);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(55_000);
    await probe;
    await expect(promise).rejects.toThrow();
  });

  it('响应头已到但 JSON 体停滞 → 5s 时未定，60s 前中止并归为 transient', async () => {
    // Headers arrive (fetch resolves 200), then the body read hangs until the
    // read is aborted — the same way a real body read rejects on abort.
    stubFetch((_url, init) => {
      const signal = init?.signal;
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          new Promise((_resolve, reject) => {
            signal?.addEventListener('abort', () =>
              reject(new Error('The operation was aborted.')),
            );
          }),
      });
    });
    const promise = fetchStageManifest('stage-a');
    let settled = false;
    const probe = promise.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await vi.advanceTimersByTimeAsync(5_000);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(55_000);
    await probe;
    expect(await promise).toEqual({ status: 'transient' });
  });

  it('roster 永不响应 → 60s 前中止并返回 null（下一 pass 重读，不推进基线）', async () => {
    hangingFetch();
    const promise = fetchStageRoster('stage-a');
    await vi.advanceTimersByTimeAsync(55_000);
    expect(await promise).toBeNull();
  });
});

describe('stageRosterChanged', () => {
  const teacher = {
    id: 'gen-t',
    name: 'Teacher Chen',
    role: 'teacher',
    persona: '',
    avatar: '/avatars/teacher.png',
    color: '#000000',
    priority: 10,
  };

  it('ignores member order: the same roster serialized in another key order is no change', () => {
    const reordered = {
      priority: 10,
      color: '#000000',
      avatar: '/avatars/teacher.png',
      persona: '',
      role: 'teacher',
      name: 'Teacher Chen',
      id: 'gen-t',
    };
    expect(
      stageRosterChanged(
        { agentIds: ['gen-t'], generatedAgentConfigs: [teacher] },
        { agentIds: ['gen-t'], generatedAgentConfigs: [reordered] },
      ),
    ).toBe(false);
  });

  it('ignores undefined-valued members, which JSON does not carry', () => {
    expect(
      stageRosterChanged(
        { generatedAgentConfigs: [{ ...teacher, voiceConfig: undefined }] },
        { generatedAgentConfigs: [teacher] },
      ),
    ).toBe(false);
  });

  it('sees a changed field, a changed agent order and changed agentIds', () => {
    const student = { ...teacher, id: 'gen-s', role: 'student', name: 'Lin' };
    const shown = { agentIds: ['gen-t', 'gen-s'], generatedAgentConfigs: [teacher, student] };
    expect(
      stageRosterChanged(shown, {
        agentIds: ['gen-t', 'gen-s'],
        generatedAgentConfigs: [{ ...teacher, name: 'Teacher Wang' }, student],
      }),
    ).toBe(true);
    expect(
      stageRosterChanged(shown, {
        agentIds: ['gen-t', 'gen-s'],
        generatedAgentConfigs: [student, teacher],
      }),
    ).toBe(true);
    expect(
      stageRosterChanged(shown, { agentIds: ['gen-t'], generatedAgentConfigs: [teacher, student] }),
    ).toBe(true);
  });

  it('a server roster without agentIds leaves the shown agentIds alone (no perpetual change)', () => {
    expect(
      stageRosterChanged(
        { agentIds: ['gen-t'], generatedAgentConfigs: [teacher] },
        { generatedAgentConfigs: [teacher] },
      ),
    ).toBe(false);
  });

  it('a server without a stored roster is never a change', () => {
    expect(stageRosterChanged({ generatedAgentConfigs: [teacher] }, {})).toBe(false);
  });
});
