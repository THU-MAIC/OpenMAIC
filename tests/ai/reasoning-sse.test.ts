import { describe, it, expect } from 'vitest';
import {
  createReasoningPreservationMiddleware,
  createReasoningContentRewriter,
  restoreReasoningContentInRequestBody,
  stripReasoningContentInRequestBody,
  wrapJsonResponseWithReasoning,
  wrapResponseWithReasoning,
} from '@/lib/ai/reasoning-sse';

// Build a streaming Response from SSE text, optionally split into arbitrary
// byte-fragments to exercise the line buffer crossing chunk boundaries.
function sseResponse(fragments: string[]): Response {
  const enc = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const f of fragments) controller.enqueue(enc.encode(f));
      controller.close();
    },
  });
  return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
}

async function readAll(res: Response): Promise<string> {
  return await res.text();
}

const dataLine = (delta: Record<string, unknown>, finish_reason: string | null = null) =>
  `data: ${JSON.stringify({ choices: [{ delta, finish_reason }] })}\n\n`;

// A chat.completion.chunk shape (only the bits the rewriter touches).
type Chunk = {
  choices?: { delta?: Record<string, unknown>; finish_reason?: string | null }[];
};
const chunk = (delta: Record<string, unknown>, finish_reason: string | null = null): Chunk => ({
  choices: [{ delta, finish_reason }],
});
const contentOf = (c: Chunk) => c.choices?.[0]?.delta?.content;
const hasRC = (c: Chunk) => 'reasoning_content' in (c.choices?.[0]?.delta ?? {});

describe('createReasoningContentRewriter', () => {
  it('wraps the first reasoning_content delta with an opening <think> and strips the field', () => {
    const rw = createReasoningContentRewriter();
    const out = rw(chunk({ reasoning_content: 'We ' }));
    expect(contentOf(out)).toBe('<think>We ');
    expect(hasRC(out)).toBe(false);
  });

  it('leaves later reasoning_content deltas unwrapped (tag already open)', () => {
    const rw = createReasoningContentRewriter();
    rw(chunk({ reasoning_content: 'We ' }));
    const out = rw(chunk({ reasoning_content: 'are asked' }));
    expect(contentOf(out)).toBe('are asked');
    expect(hasRC(out)).toBe(false);
  });

  it('closes the block by prepending </think> to the first real content delta', () => {
    const rw = createReasoningContentRewriter();
    rw(chunk({ reasoning_content: 'thinking' }));
    const out = rw(chunk({ content: '391' }));
    expect(contentOf(out)).toBe('</think>391');
  });

  it('does not double-close: subsequent content deltas pass through untouched', () => {
    const rw = createReasoningContentRewriter();
    rw(chunk({ reasoning_content: 'thinking' }));
    rw(chunk({ content: 'The answer ' }));
    const out = rw(chunk({ content: 'is 391' }));
    expect(contentOf(out)).toBe('is 391');
  });

  it('closes the block when reasoning is followed directly by a tool call (no content)', () => {
    const rw = createReasoningContentRewriter();
    rw(chunk({ reasoning_content: 'I should call the tool' }));
    const out = rw(
      chunk({ tool_calls: [{ index: 0, function: { name: 'edit', arguments: '{' } }] }),
    );
    expect(contentOf(out)).toBe('</think>');
    expect(out.choices?.[0]?.delta?.tool_calls).toBeDefined();
  });

  it('closes the block at finish_reason when only reasoning streamed', () => {
    const rw = createReasoningContentRewriter();
    rw(chunk({ reasoning_content: 'done thinking' }));
    const out = rw(chunk({}, 'stop'));
    expect(contentOf(out)).toBe('</think>');
  });

  it('closes the block within a chunk that carries BOTH reasoning_content and content', () => {
    const rw = createReasoningContentRewriter();
    // Some providers send the transition in one delta: reasoning + answer.
    const out = rw(chunk({ reasoning_content: 'I think', content: 'answer' }));
    // The answer must NOT be absorbed into <think>; the block closes before it.
    expect(contentOf(out)).toBe('<think>I think</think>answer');
    expect(hasRC(out)).toBe(false);
  });

  it('passes through a plain (no-reasoning) content stream unchanged', () => {
    const rw = createReasoningContentRewriter();
    const out = rw(chunk({ content: 'hello' }));
    expect(contentOf(out)).toBe('hello');
    expect(hasRC(out)).toBe(false);
  });

  it('is a no-op for chunks without choices', () => {
    const rw = createReasoningContentRewriter();
    const c: Chunk = {};
    expect(() => rw(c)).not.toThrow();
  });

  it('normalizes empty-string finish_reason to null so neither the rewriter nor downstream SDK terminates early', () => {
    const rw = createReasoningContentRewriter();
    const first = rw(chunk({ reasoning_content: 'Step 1. ' }, ''));
    const keepalive = rw(chunk({ reasoning_content: '' }, ''));
    const noDelta = rw({ choices: [{ finish_reason: '' }] });
    const second = rw(chunk({ reasoning_content: 'Step 2.' }, ''));
    const answer = rw(chunk({ content: '42' }, ''));
    expect(contentOf(first)).toBe('<think>Step 1. ');
    expect(contentOf(keepalive)).toBeUndefined();
    expect(contentOf(second)).toBe('Step 2.');
    expect(contentOf(answer)).toBe('</think>42');
    expect(hasRC(second)).toBe(false);
    expect(first.choices?.[0]?.finish_reason).toBeNull();
    expect(keepalive.choices?.[0]?.finish_reason).toBeNull();
    expect(noDelta.choices?.[0]?.finish_reason).toBeNull();
    expect(second.choices?.[0]?.finish_reason).toBeNull();
    expect(answer.choices?.[0]?.finish_reason).toBeNull();
  });

  it('closes the block when the final reasoning chunk also carries finish_reason or tool_calls', () => {
    const rwFinish = createReasoningContentRewriter();
    expect(contentOf(rwFinish(chunk({ reasoning_content: 'cutoff' }, 'length')))).toBe(
      '<think>cutoff</think>',
    );

    const rwTool = createReasoningContentRewriter();
    const toolChunk = rwTool(
      chunk({
        reasoning_content: 'plan',
        tool_calls: [{ index: 0, function: { name: 'lookup', arguments: '{}' } }],
      }),
    );
    expect(contentOf(toolChunk)).toBe('<think>plan</think>');
    expect(hasRC(toolChunk)).toBe(false);
  });
});

describe('wrapResponseWithReasoning', () => {
  it('rewrites reasoning_content into a <think> block across the stream', async () => {
    const res = wrapResponseWithReasoning(
      sseResponse([
        dataLine({ role: 'assistant' }),
        dataLine({ reasoning_content: 'We ' }),
        dataLine({ reasoning_content: 'think' }),
        dataLine({ content: '391' }),
        'data: [DONE]\n\n',
      ]),
    );
    const text = await readAll(res);
    // Reconstruct the content stream the AI SDK will see.
    const contents = [...text.matchAll(/"content":"((?:[^"\\]|\\.)*)"/g)].map((m) =>
      JSON.parse(`"${m[1]}"`),
    );
    expect(contents.join('')).toBe('<think>We think</think>391');
    expect(text).toContain('data: [DONE]');
    expect(text).not.toContain('reasoning_content');
  });

  it('preserves framing when a data: line is split across read chunks', async () => {
    const line = dataLine({ reasoning_content: 'hello' });
    const mid = Math.floor(line.length / 2);
    const res = wrapResponseWithReasoning(
      sseResponse([
        line.slice(0, mid),
        line.slice(mid),
        dataLine({ content: 'x' }),
        'data: [DONE]\n\n',
      ]),
    );
    const text = await readAll(res);
    const contents = [...text.matchAll(/"content":"((?:[^"\\]|\\.)*)"/g)].map((m) =>
      JSON.parse(`"${m[1]}"`),
    );
    expect(contents.join('')).toBe('<think>hello</think>x');
  });

  it('strips stale content-length and preserves reasoning when intermediate chunks use empty finish_reason', async () => {
    const payload = [
      dataLine({ reasoning_content: 'part 1 ' }, ''),
      dataLine({}, ''),
      dataLine({ reasoning_content: 'part 2' }, ''),
      dataLine({ content: 'done' }, 'stop'),
      'data: [DONE]\n\n',
    ].join('');
    const res = wrapResponseWithReasoning(
      new Response(payload, {
        headers: {
          'content-type': 'text/event-stream',
          'content-length': String(new TextEncoder().encode(payload).byteLength),
        },
      }),
    );
    expect(res.headers.has('content-length')).toBe(false);
    const text = await readAll(res);
    expect(text).not.toContain('"finish_reason":""');
    expect(text).toContain('"finish_reason":null');
    expect(text).toContain('"finish_reason":"stop"');
    const contents = [...text.matchAll(/"content":"((?:[^"\\]|\\.)*)"/g)].map((m) =>
      JSON.parse(`"${m[1]}"`),
    );
    expect(contents.join('')).toBe('<think>part 1 part 2</think>done');
  });

  it('returns the response unchanged when it has no body', () => {
    const res = new Response(null, { status: 204 });
    expect(wrapResponseWithReasoning(res)).toBe(res);
  });
});

describe('Kimi reasoning preservation', () => {
  it('round-trips reasoning prompt parts through OpenAI-compatible serialization markers', async () => {
    const middleware = createReasoningPreservationMiddleware();
    const params = await middleware.transformParams!({
      type: 'stream',
      model: {} as never,
      params: {
        prompt: [
          {
            role: 'assistant',
            content: [
              { type: 'reasoning', text: 'tool rationale' },
              {
                type: 'tool-call',
                toolCallId: 'call-1',
                toolName: 'lookup',
                input: {},
              },
            ],
          },
        ],
      },
    });
    const marked = (params.prompt[0] as { content: Array<{ text?: string }> }).content[0].text;
    const body = {
      messages: [
        {
          role: 'assistant',
          content: marked,
          tool_calls: [{ id: 'call-1' }],
        },
      ],
    };

    restoreReasoningContentInRequestBody(body);

    expect(body.messages[0]).toMatchObject({
      content: null,
      reasoning_content: 'tool rationale',
    });
  });

  it('recovers reasoning_content from non-streaming responses', async () => {
    const response = await wrapJsonResponseWithReasoning(
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                role: 'assistant',
                content: null,
                reasoning_content: 'tool rationale',
                tool_calls: [{ id: 'call-1' }],
              },
            },
          ],
        }),
        { headers: { 'content-type': 'application/json' } },
      ),
    );

    const body = await response.json();
    expect(body.choices[0].message).toMatchObject({
      content: '<think>tool rationale</think>',
      tool_calls: [{ id: 'call-1' }],
    });
    expect(body.choices[0].message).not.toHaveProperty('reasoning_content');
  });
});

describe('empty reasoning markers', () => {
  const EMPTY_MARKER = String.fromCharCode(0) + 'openmaic:kimi-reasoning:';

  it('restore sets an empty reasoning_content and removes the marker', () => {
    const body = {
      messages: [{ role: 'assistant', content: `before ${EMPTY_MARKER}0: after` }],
    };

    restoreReasoningContentInRequestBody(body);

    expect(body.messages[0]).toMatchObject({
      content: 'before  after',
      reasoning_content: '',
    });
  });

  it('strip removes the marker without emitting the field', () => {
    const body = {
      messages: [{ role: 'assistant', content: `before ${EMPTY_MARKER}0: after` }],
    };

    stripReasoningContentInRequestBody(body);

    expect(body.messages[0]).toMatchObject({ content: 'before  after' });
    expect(body.messages[0]).not.toHaveProperty('reasoning_content');
  });
});
