/**
 * Self-hosted MinerU parsing through the document slot runs on the strict
 * provider transport.
 *
 * These tests drive the real `/api/parse-pdf` route, the real document slot
 * resolution, the real document extraction boundary, the real SSRF guard and
 * the real pinned transport against loopback HTTP servers. Stubbed:
 *
 *  - the deployment layer (a runtime test hook), which declares the MinerU
 *    provider and assigns it to the document slot;
 *  - `node:dns`, so the connect-time lookup answers loopback; and
 *  - the global `fetch`, replaced with a spy that must never be called.
 *
 * The deployment's endpoint is operator configuration, so it reaches a
 * loopback server without ALLOW_LOCAL_NETWORKS.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextRequest } from 'next/server';

import { POST } from '@/app/api/parse-pdf/route';
import { destroyAudioProviderDispatchersForTests } from '@/lib/server/provider-fetch';
import { setDeploymentConfigForTests } from '@/lib/server/model-config/runtime';
import {
  answerWith,
  closeLoopbackServers,
  LOOPBACK_ANSWER,
  PUBLIC_ANSWER,
  startLoopback,
} from '@/tests/helpers/loopback-servers';

const mocks = vi.hoisted(() => ({
  promisesLookup: vi.fn(),
  callbackLookup: vi.fn(),
  logError: vi.fn(),
}));

vi.mock('node:dns', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:dns')>();
  return {
    ...actual,
    lookup: (...args: unknown[]) => mocks.callbackLookup(...args),
    promises: { ...actual.promises, lookup: mocks.promisesLookup },
  };
});

vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: mocks.logError, debug: vi.fn() }),
}));

const CONNECTION_FAILED = {
  status: 500,
  json: {
    success: false,
    errorCode: 'PARSE_FAILED',
    error: 'Cannot connect to the self-hosted MinerU server, please check the Base URL',
  },
};

const MINERU_OK = JSON.stringify({
  results: { 'doc.pdf': { md_content: '# Parsed heading', images: {}, content_list: [] } },
});

/** Declare a self-hosted MinerU at `baseUrl` and assign it to the document slot. */
function documentSlot(baseUrl: string) {
  setDeploymentConfigForTests({
    layer: {
      source: 'deployment',
      config: {
        providers: { mu: { preset: 'mineru', baseUrl } },
        slots: { document: 'mu' },
      },
    },
    legacy: false,
    notices: [],
  });
}

async function postParsePdf(fields: Record<string, string> = {}) {
  const form = new FormData();
  form.append('pdf', new File([new Uint8Array([0x25, 0x50, 0x44, 0x46])], 'doc.pdf'));
  for (const [key, value] of Object.entries(fields)) form.append(key, value);
  const request = new Request('http://localhost/api/parse-pdf', { method: 'POST', body: form });
  const res = await POST(request as unknown as NextRequest);
  return { status: res.status, json: await res.json() };
}

/** A loopback MinerU that answers every request with one fixed response. */
function mineruAnswering(status: number, body: string, contentType = 'application/json') {
  return startLoopback((_req, res) => {
    res.writeHead(status, { 'Content-Type': contentType });
    res.end(body);
  });
}

const originalAllowLocal = process.env.ALLOW_LOCAL_NETWORKS;
const globalFetch = vi.fn();

describe('POST /api/parse-pdf with a self-hosted MinerU document slot', () => {
  beforeEach(() => {
    for (const mock of Object.values(mocks)) mock.mockReset();
    destroyAudioProviderDispatchersForTests();
    delete process.env.ALLOW_LOCAL_NETWORKS;
    mocks.promisesLookup.mockResolvedValue(PUBLIC_ANSWER);
    mocks.callbackLookup.mockImplementation(answerWith(LOOPBACK_ANSWER));

    globalFetch.mockReset();
    globalFetch.mockRejectedValue(new Error('global fetch must not be used'));
    vi.stubGlobal('fetch', globalFetch);
  });

  afterEach(async () => {
    expect(globalFetch).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
    setDeploymentConfigForTests();
    destroyAudioProviderDispatchersForTests();
    if (originalAllowLocal === undefined) delete process.env.ALLOW_LOCAL_NETWORKS;
    else process.env.ALLOW_LOCAL_NETWORKS = originalAllowLocal;
    await closeLoopbackServers();
  });

  it('parses through the pinned transport and uploads the multipart body intact', async () => {
    const mineru = await mineruAnswering(200, MINERU_OK);
    documentSlot(mineru.origin);

    const res = await postParsePdf();

    expect(res.status).toBe(200);
    expect(res.json.data.text).toContain('Parsed heading');
    expect(mineru.lastUrl()).toBe('/file_parse');
    expect(mineru.lastHeaders()!['content-type']).toMatch(/^multipart\/form-data; boundary=/);
    expect(mineru.lastBody()!.toString('latin1')).toContain('filename="doc.pdf"');
  });

  it('does not echo an error body and keeps only the status', async () => {
    const mineru = await mineruAnswering(500, 'internal-secret-body', 'text/plain');
    documentSlot(mineru.origin);

    const res = await postParsePdf();

    expect(res).toEqual({
      status: 500,
      json: { success: false, errorCode: 'PARSE_FAILED', error: 'MinerU API error (500)' },
    });
  });

  it('names a page-limit refusal with its counts only', async () => {
    const mineru = await mineruAnswering(
      422,
      JSON.stringify({
        error: {
          code: 'pdf_too_many_pages',
          message: 'PDF has 461 pages, which exceeds the 200-page limit internal-secret',
        },
      }),
    );
    documentSlot(mineru.origin);

    const res = await postParsePdf();

    expect(res.json).toMatchObject({
      success: false,
      error: 'MinerU refused the document: too many pages (status 422; 461 pages, limit 200 pages)',
    });
    expect(res.json.error).not.toContain('internal-secret');
  });

  it('reads only a bounded prefix of a large error body', async () => {
    const mineru = await mineruAnswering(500, 'x'.repeat(4 * 1024 * 1024), 'text/plain');
    documentSlot(mineru.origin);

    const res = await postParsePdf();

    expect(res.json.error).toBe('MinerU API error (500)');
  });

  it('keeps the missing-dependency classification without quoting the body', async () => {
    const mineru = await mineruAnswering(
      500,
      "ModuleNotFoundError: No module named 'mineru.backend.pipeline' secret-path",
      'text/plain',
    );
    documentSlot(mineru.origin);

    const res = await postParsePdf();

    expect(res.status).toBe(500);
    expect(res.json.error).toMatch(/pipeline\/core dependencies are not installed/);
    expect(res.json.error).not.toContain('secret-path');
  });

  it('does not surface a JSON parser snippet for a non-JSON success body', async () => {
    const mineru = await mineruAnswering(200, '<html>internal-secret-page</html>', 'text/html');
    documentSlot(mineru.origin);

    const res = await postParsePdf();

    expect(res).toEqual({
      status: 500,
      json: {
        success: false,
        errorCode: 'PARSE_FAILED',
        error: 'The self-hosted MinerU server returned an invalid response',
      },
    });
  });

  it('refuses a redirect and never follows it', async () => {
    const target = await startLoopback();
    const origin = await startLoopback((_req, res) => {
      res.writeHead(307, { Location: `${target.origin}/sink` });
      res.end();
    });
    documentSlot(origin.origin);

    const res = await postParsePdf();

    expect(res).toEqual(CONNECTION_FAILED);
    expect(origin.requests()).toBe(1);
    expect(target.requests()).toBe(0);
  });

  it('keeps a MinerU error body in the server log only', async () => {
    const mineru = await mineruAnswering(
      500,
      JSON.stringify({ detail: 'config not found at /srv/internal/mineru.yaml' }),
    );
    documentSlot(mineru.origin);

    const res = await postParsePdf();

    expect(res).toEqual({
      status: 500,
      json: { success: false, errorCode: 'PARSE_FAILED', error: 'MinerU API error (500)' },
    });
    expect(JSON.stringify(res.json)).not.toContain('/srv/internal');
    expect(mocks.logError).toHaveBeenCalledWith(
      expect.stringContaining('config not found at /srv/internal/mineru.yaml'),
    );
  });

  it('still refuses cloud metadata as a deployment base URL', async () => {
    documentSlot('http://169.254.169.254/latest');

    const res = await postParsePdf();

    expect(res).toEqual(CONNECTION_FAILED);
  });

  it('parses locally when the request asks for it, whatever service the slot names', async () => {
    const mineru = await mineruAnswering(200, MINERU_OK);
    documentSlot(mineru.origin);

    expect((await postParsePdf({ providerId: 'unpdf' })).status).not.toBe(400);
    expect(mineru.requests()).toBe(0);
    // Without the choice the slot's service parses it.
    expect((await postParsePdf()).status).toBe(200);
    expect(mineru.requests()).toBe(1);
  });
});
