import { describe, expect, it } from 'vitest';

import { mediaFailureNoticeKey } from '@/lib/media/media-failure';

describe('why an image or a video failed', () => {
  it('is said for the codes that have a sentence, and for no other', () => {
    expect(mediaFailureNoticeKey('PROVIDER_AUTH_FAILED')).toBe('errors.PROVIDER_AUTH_FAILED');
    expect(mediaFailureNoticeKey('PROVIDER_QUOTA_EXHAUSTED')).toBe(
      'errors.PROVIDER_QUOTA_EXHAUSTED',
    );
    expect(mediaFailureNoticeKey('CONTENT_SENSITIVE')).toBe('settings.mediaContentSensitive');
    for (const code of [undefined, 'INTERNAL_ERROR', 'NO_CREDIT', 'toString']) {
      expect(mediaFailureNoticeKey(code)).toBeUndefined();
    }
  });
});
