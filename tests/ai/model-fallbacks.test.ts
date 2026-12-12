import { describe, expect, it } from 'vitest';

import {
  fallbackMaxOutputTokens,
  UNKNOWN_MODEL_RESERVED_OUTPUT_TOKENS,
} from '@/lib/ai/model-fallbacks';

describe('fallbackMaxOutputTokens', () => {
  it('caps a request at a known fallback window', () => {
    expect(fallbackMaxOutputTokens(128_000, 32_000)).toBe(32_000);
  });

  it('keeps a smaller caller limit under a known window', () => {
    expect(fallbackMaxOutputTokens(4_096, 32_000)).toBe(4_096);
  });

  it('uses a known window when the caller asked for nothing', () => {
    expect(fallbackMaxOutputTokens(undefined, 32_000)).toBe(32_000);
  });

  it('reserves the conservative budget for an unknown fallback window', () => {
    expect(UNKNOWN_MODEL_RESERVED_OUTPUT_TOKENS).toBe(8_192);
    expect(fallbackMaxOutputTokens(undefined, undefined)).toBe(
      UNKNOWN_MODEL_RESERVED_OUTPUT_TOKENS,
    );
  });

  it('caps a larger request at the conservative budget for an unknown window', () => {
    expect(fallbackMaxOutputTokens(128_000, undefined)).toBe(8_192);
  });

  it('keeps a smaller caller limit under the conservative budget', () => {
    expect(fallbackMaxOutputTokens(4_096, undefined)).toBe(4_096);
  });
});
