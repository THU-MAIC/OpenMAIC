import { createOpenAI } from '@ai-sdk/openai';
import { describe, expect, it } from 'vitest';

import { runFailureText } from '@/lib/generation-run-client/failure-message';
import { createLogger } from '@/lib/logger';
import { runFailureCode } from '@/lib/server/generation/run/failure-code';
import { generateOutlines, OutlineGenerationError } from '@/lib/server/generation/steps/outline';

function refused(code: string): Response {
  return Response.json(
    { error: { message: 'Provider request refused', type: code, code } },
    { status: 429, headers: { 'retry-after-ms': '1' } },
  );
}

/** Exercise the real adapter, SDK retries and outline step; only HTTP is replaced. */
async function failedOutline(fetch: typeof globalThis.fetch): Promise<unknown> {
  const model = createOpenAI({
    apiKey: 'test-key',
    baseURL: 'https://provider.example.test/v1',
    fetch,
  }).chat('gpt-4o-mini');
  try {
    await generateOutlines(
      {
        requirements: { requirement: 'Teach photosynthesis' },
        model: {
          model,
          modelInfo: null,
          modelString: 'openai:gpt-4o-mini',
          thinkingConfig: undefined,
          serverManaged: false,
        },
      },
      {
        log: createLogger('OutlineQuotaTest'),
        workspaceId: null,
        resolveVisionImages: async (images) => [...images],
      },
    );
  } catch (error) {
    return error;
  }
  throw new Error('Expected the outline generation to fail');
}

describe('an upstream refusal through outline generation', () => {
  it.each([
    ['insufficient_quota', 'PROVIDER_QUOTA_EXHAUSTED', 1],
    ['rate_limit_exceeded', 'RATE_LIMITED', 9],
  ] as const)(
    'preserves %s while only retrying transient failures',
    async (code, errorCode, attempts) => {
      let requests = 0;
      const failure = await failedOutline(async () => {
        requests += 1;
        return refused(code);
      });

      expect(failure).toBeInstanceOf(OutlineGenerationError);
      expect(runFailureCode(failure)).toEqual({ errorCode, statusCode: 429 });
      expect(requests).toBe(attempts);
      if (errorCode === 'PROVIDER_QUOTA_EXHAUSTED') {
        expect(
          runFailureText({ step: 'outline', message: String(failure), ...runFailureCode(failure) }),
        ).toEqual({
          key: 'errors.PROVIDER_QUOTA_EXHAUSTED',
        });
      }
    },
  );

  it('does not retain an earlier rate limit when later attempts return empty output', async () => {
    let requests = 0;
    const failure = await failedOutline(async () => {
      requests += 1;
      if (requests <= 3) return refused('rate_limit_exceeded');
      return new Response(
        'data: {"id":"empty","object":"chat.completion.chunk","created":0,"model":"gpt-4o-mini","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } },
      );
    });

    expect(failure).toMatchObject({ message: 'LLM returned empty response' });
    expect(runFailureCode(failure)).toEqual({ errorCode: 'INTERNAL_ERROR' });
    expect(requests).toBe(5);
  });
});
