import { describe, expect, it } from 'vitest';

import { IMAGE_PROVIDERS } from '@/lib/media/image-providers';
import { VIDEO_PROVIDERS } from '@/lib/media/video-providers';

describe('Seed media provider catalog', () => {
  it('lists the current Seedream models, with Seedream 5.5 first', () => {
    const modelIds = IMAGE_PROVIDERS.seedream.models.map((model) => model.id);

    // The first entry is the model a Seedream slot without a model uses.
    expect(modelIds).toEqual(['doubao-seedream-5-5-261028', 'doubao-seedream-4-0-260415']);
  });

  it('includes official Seedance 2.0 video generation models', () => {
    const modelIds = VIDEO_PROVIDERS.seedance.models.map((model) => model.id);

    expect(modelIds).toEqual(
      expect.arrayContaining([
        'doubao-seedance-2-0-260128',
        'doubao-seedance-2-0-fast-260128',
        'doubao-seedance-2-0-mini-260615',
      ]),
    );
  });
});
