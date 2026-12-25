import { describe, expect, it } from 'vitest';

import { mediaFailureNotice } from '@/lib/media/media-failure';

describe('why an image or a video failed', () => {
  const t = (key: string, options?: Record<string, unknown>) =>
    key === 'hostErrors:NO_BALANCE' ? 'Top up' : String(options?.defaultValue ?? key);

  it('is said for the codes that have a sentence, and for no other', () => {
    expect(mediaFailureNotice(t, 'PROVIDER_AUTH_FAILED')).toBe('errors.PROVIDER_AUTH_FAILED');
    expect(mediaFailureNotice(t, 'PROVIDER_QUOTA_EXHAUSTED')).toBe(
      'errors.PROVIDER_QUOTA_EXHAUSTED',
    );
    expect(mediaFailureNotice(t, 'CONTENT_SENSITIVE')).toBe('settings.mediaContentSensitive');
    for (const code of [undefined, 'INTERNAL_ERROR', 'NO_CREDIT', 'toString']) {
      expect(mediaFailureNotice(t, code)).toBeUndefined();
    }
  });

  it('is said for a code of the host that has a sentence', () => {
    expect(mediaFailureNotice(t, 'NO_BALANCE')).toBe('Top up');
  });
});
