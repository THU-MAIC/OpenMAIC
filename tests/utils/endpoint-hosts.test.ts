import { describe, expect, it } from 'vitest';

import { hasMultipleEndpointHosts } from '@/lib/utils/endpoint-hosts';

describe('hasMultipleEndpointHosts', () => {
  it('is false when every URL is on one hostname, even with different paths', () => {
    expect(
      hasMultipleEndpointHosts([
        'https://api.minimaxi.com/anthropic/v1',
        'https://api.minimaxi.com',
        'https://api.minimaxi.com/v1',
      ]),
    ).toBe(false);
    expect(
      hasMultipleEndpointHosts([
        'https://tokendance.space/gateway/v1',
        'https://tokendance.space/gateway/ark/v3',
        'https://tokendance.space/gateway/bocha',
      ]),
    ).toBe(false);
  });

  it('is true when capability endpoints span more than one hostname', () => {
    expect(
      hasMultipleEndpointHosts([
        'https://ark.cn-beijing.volces.com/api/plan/v3',
        'https://ark.cn-beijing.volces.com/api/plan/v3',
        'https://open.feedcoopapi.com',
        'https://openspeech.bytedance.com/api/v3/plan/tts',
      ]),
    ).toBe(true);
  });

  it('ignores missing and unparseable URLs', () => {
    expect(hasMultipleEndpointHosts([undefined, '', 'not a url'])).toBe(false);
    expect(
      hasMultipleEndpointHosts([
        'https://ark.cn-beijing.volces.com/api/plan/v3',
        undefined,
        'https://open.feedcoopapi.com',
      ]),
    ).toBe(true);
  });
});
