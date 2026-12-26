/**
 * The `renders` resource of the Runtime as the browser sees it, over `fetch`
 * and, for the parts, `XMLHttpRequest`. It keeps one export.
 */
import { vi } from 'vitest';

import type { RenderSnapshot } from '@/runtime/contract/generated/sdk';

type Operation = 'list' | 'register' | 'part' | 'complete' | 'cancel' | 'snapshot';

export const RENDER_ID = 'render-1';
export const CONTENT_URL = `/api/v1/renders/${RENDER_ID}/content`;

export const renderJob = (patch: Partial<RenderSnapshot> = {}): RenderSnapshot => ({
  id: RENDER_ID,
  seq: 1,
  courseId: 'stage-a',
  name: 'Course.mp4',
  status: 'succeeded',
  progress: 1,
  createdAt: 0,
  ...patch,
});

export const refusal = (status: number, code: string, message = 'refused') =>
  Response.json({ error: { code, message } }, { status });

function operationOf(method: string, url: string): Operation {
  if (method === 'PUT') return 'part';
  if (method === 'GET') return url.endsWith('/snapshot') ? 'snapshot' : 'list';
  if (url.endsWith('/complete')) return 'complete';
  return url.endsWith('/cancel') ? 'cancel' : 'register';
}

export function createRendersApi() {
  const calls: { operation: Operation; url: string; body: unknown }[] = [];
  /** Answers one operation instead of the resource; it may throw. */
  const answers: Partial<Record<Operation, () => Response | Promise<Response>>> = {};
  /** What a snapshot says once the export is queued. */
  let job: Partial<RenderSnapshot> = {};
  let uploaded = false;

  async function answer(method: string, url: string, body: unknown): Promise<Response> {
    const operation = operationOf(method, url);
    calls.push({ operation, url, body });
    const other = answers[operation];
    if (other) return other();
    if (operation === 'list')
      return Response.json({ available: true, accepting: true, renders: [] });
    if (operation === 'snapshot' || operation === 'part') {
      const upload = { partBytes: 4, receivedParts: 0, expiresAt: 0 };
      return Response.json(
        renderJob(uploaded ? job : { status: 'uploading', progress: 0, upload }),
      );
    }
    uploaded = operation === 'complete';
    const resource = { type: 'render', id: RENDER_ID };
    const receipt = {
      idempotencyKey: 'key',
      duplicate: false,
      resource,
      seq: 1,
      state: 'accepted',
    };
    return Response.json(receipt, { status: 202 });
  }

  class PartRequest {
    upload = {} as { onprogress?: (event: { loaded: number }) => void };
    status = 0;
    responseText = '';
    onload?: () => void;
    onerror?: () => void;
    onabort?: () => void;
    private target: [string, string] = ['', ''];
    open(method: string, url: string) {
      this.target = [method, url];
    }
    setRequestHeader() {}
    abort() {
      this.onabort?.();
    }
    send(body: ArrayBuffer) {
      answer(...this.target, new TextDecoder().decode(body)).then(
        async (response) => {
          this.status = response.status;
          this.responseText = await response.text();
          this.onload?.();
        },
        () => this.onerror?.(),
      );
    }
  }

  return {
    calls,
    answers,
    setJob: (next: Partial<RenderSnapshot>) => (job = next),
    count: (operation: Operation) => calls.filter((call) => call.operation === operation).length,
    bodies: (operation: Operation) =>
      calls.filter((call) => call.operation === operation).map((call) => call.body),
    reset() {
      calls.length = 0;
      for (const key of Object.keys(answers)) delete answers[key as Operation];
      job = {};
      uploaded = false;
    },
    install() {
      vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
        return answer(init?.method ?? 'GET', String(url), body);
      });
      vi.stubGlobal('XMLHttpRequest', PartRequest);
    },
  };
}
