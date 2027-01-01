import { expect, it, afterEach, vi } from 'vitest';
import { readProjectReport } from '@/lib/pbl/v3/report-client';

afterEach(() => vi.unstubAllGlobals());
function readReportResponse(response: Response, id: string) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => response),
  );
  return readProjectReport(id, new AbortController().signal);
}

const report = {
  studyId: 'study',
  project: { title: 'Project' },
  milestones: [],
  evidence: [],
  conversations: [],
  analysis: { status: 'generating', findings: [] },
};
it.each([
  new Response(null, { status: 524 }),
  new Response('<html>gateway</html>', { status: 502 }),
  new Response('{"studyId":', { status: 200 }),
  Response.json({}),
  Response.json({ ...report, studyId: 'other' }),
])(
  'handles empty, non-JSON, truncated and mismatched responses without exposing browser/provider diagnostics',
  async (response) => {
    await expect(readReportResponse(response, 'study')).rejects.toThrow(
      'PBL_REPORT_RESPONSE_UNAVAILABLE',
    );
  },
);
it('accepts a pending response and subsequent ready data', async () => {
  expect(await readReportResponse(Response.json(report, { status: 202 }), 'study')).toEqual(report);
  expect(
    (
      await readReportResponse(
        Response.json({ ...report, analysis: { status: 'ready', findings: [] } }),
        'study',
      )
    ).analysis?.status,
  ).toBe('ready');
});
it('preserves the structured wait-for-final-response guidance', async () => {
  await expect(
    readReportResponse(
      Response.json({ error: { reason: 'PBL_REPORT_PENDING' } }, { status: 409 }),
      'study',
    ),
  ).rejects.toMatchObject({ pendingFinal: true });
});

it('reads the current report after an analysis request is accepted', async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json({ resource: { type: 'pbl_study', id: 'study' } }, { status: 202 }),
    )
    .mockResolvedValueOnce(Response.json(report));
  vi.stubGlobal('fetch', fetch);
  expect(await readProjectReport('study', new AbortController().signal, true)).toEqual(report);
  expect(fetch.mock.calls.map(([, options]) => options.method)).toEqual(['POST', 'GET']);
  expect(new Headers(fetch.mock.calls[0]![1].headers).get('idempotency-key')).toBeTruthy();
});
