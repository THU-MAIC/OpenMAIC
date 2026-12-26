import { describe, expect, it } from 'vitest';

import { mediaFailureNotice } from '@/lib/media/media-failure';

describe('why an image or a video failed', () => {
  const t = (key: string, options?: Record<string, unknown>) =>
    key === 'hostErrors:NO_BALANCE' ? 'Top up' : String(options?.defaultValue ?? key);

  it('names the image service only for images and keeps the host sentence first', () => {
    const translate = (key: string, options?: Record<string, unknown>) =>
      key === 'imageErrors.PROVIDER_AUTH_FAILED' ? 'Image service' : t(key, options);
    expect(mediaFailureNotice(translate, 'PROVIDER_AUTH_FAILED', 'image')).toBe('Image service');
    expect(mediaFailureNotice(translate, 'PROVIDER_AUTH_FAILED', 'video')).toBe(
      'errors.PROVIDER_AUTH_FAILED',
    );
    expect(mediaFailureNotice(() => 'Host', 'PROVIDER_AUTH_FAILED', 'image')).toBe('Host');
  });

  it('is said for the codes that have a sentence, and for no other', () => {
    expect(mediaFailureNotice(t, 'PROVIDER_AUTH_FAILED', 'image')).toBe(
      'errors.PROVIDER_AUTH_FAILED',
    );
    expect(mediaFailureNotice(t, 'PROVIDER_QUOTA_EXHAUSTED', 'image')).toBe(
      'errors.PROVIDER_QUOTA_EXHAUSTED',
    );
    expect(mediaFailureNotice(t, 'CONTENT_SENSITIVE', 'image')).toBe(
      'settings.mediaContentSensitive',
    );
    for (const code of [undefined, 'INTERNAL_ERROR', 'NO_CREDIT', 'toString']) {
      expect(mediaFailureNotice(t, code, 'image')).toBeUndefined();
    }
  });

  it('is said for a code of the host that has a sentence', () => {
    expect(mediaFailureNotice(t, 'NO_BALANCE', 'image')).toBe('Top up');
  });
});
