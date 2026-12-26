import { expect, it, vi } from 'vitest';
import { newRequestId } from '@/lib/sandbox/request-id';

it('creates distinct lowercase project UUIDs without secure-context APIs', () => {
  vi.stubGlobal('crypto', { getRandomValues: crypto.getRandomValues.bind(crypto) });
  try {
    const id = newRequestId();
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(newRequestId()).not.toBe(id);
  } finally {
    vi.unstubAllGlobals();
  }
});
