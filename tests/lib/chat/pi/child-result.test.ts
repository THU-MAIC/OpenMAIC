import { describe, expect, it } from 'vitest';
import { formatChildResult } from '@/lib/chat/pi/tools/child-result';

describe('model-visible child outcomes', () => {
  it('keeps successful speech and distinguishes silence from actions', () => {
    const base = { agentName: 'Teacher', actionCount: 0, status: 'completed' as const };
    expect(formatChildResult({ ...base, text: 'Hello' })).toEqual({
      text: 'Teacher: Hello',
      isError: false,
    });
    expect(formatChildResult({ ...base, text: '' }).text).toContain('stayed silent');
    expect(formatChildResult({ ...base, text: '', actionCount: 2 }).text).toContain(
      'completed 2 classroom action(s)',
    );
  });
  it.each(['native_timeout', 'native_provider_transport_budget'])(
    'does not interpret provider message %s as a trusted runtime reason code',
    (stopReason) => {
      expect(
        formatChildResult({
          agentName: 'Teacher',
          actionCount: 0,
          text: '',
          status: 'failed',
          stopReason,
        }).text,
      ).toContain('execution error');
    },
  );

  it('describes trusted Child transport exhaustion while preserving partial text', () => {
    expect(
      formatChildResult({
        agentName: 'Teacher',
        actionCount: 2,
        text: 'Already visible.',
        status: 'exhausted',
        stopReason: 'native_provider_transport_budget',
      }),
    ).toEqual({
      text: 'Teacher: [exhausted: model-call budget exhausted]\nPartial visible response: Already visible.',
      isError: true,
    });
  });

  it.each(['completed', 'failed', 'exhausted'] as const)(
    'preserves the %s outcome while reporting rejected drawing actions',
    (status) => {
      for (const text of ['', 'The diagram is updated.']) {
        const opts = { agentName: 'Teacher', actionCount: 1, status, text };
        const original = formatChildResult(opts);
        expect(formatChildResult({ ...opts, rejectedDrawingActions: [] })).toEqual(original);
        expect(
          formatChildResult({
            ...opts,
            rejectedDrawingActions: ['wb_draw_line requires params.startY number'],
          }),
        ).toEqual({
          text:
            original.text +
            '\n[Drawing actions rejected, not applied: wb_draw_line requires params.startY number]',
          isError: original.isError,
        });
      }
    },
  );
});
