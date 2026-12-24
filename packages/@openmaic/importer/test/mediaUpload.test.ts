import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createMediaUploader,
  isPlaceholderDataUrl,
  resolveMediaToUrl,
} from '../src/utils/mediaWebConvert';

const bytes = new Uint8Array([1, 2, 3, 4]);
const options = (upload: Parameters<typeof createMediaUploader>[0]) => ({
  mediaMode: 'base64' as const,
  mediaUrlCache: new Map<string, string>(),
  uploadMedia: createMediaUploader(upload),
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('media of a deck imported with `upload`', () => {
  it('uploads the bytes of a file once, however often it is used', async () => {
    const upload = vi.fn(async (_blob: Blob, filename: string) => `https://cdn/${filename}`);
    vi.spyOn(Date, 'now').mockReturnValue(1000);
    const shared = options(upload);

    const urls = await Promise.all([
      resolveMediaToUrl('ppt/media/image1.jpg', bytes, shared),
      resolveMediaToUrl('ppt/media/image1.jpg', bytes, shared),
    ]);

    expect(urls).toEqual(['https://cdn/1000_image1.jpg', 'https://cdn/1000_image1.jpg']);
    expect(upload).toHaveBeenCalledTimes(1);
    const [blob, filename, dir] = upload.mock.calls[0] as unknown as [Blob, string, string];
    expect([blob.type, filename, dir]).toEqual(['image/jpeg', '1000_image1.jpg', 'a2m']);
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(bytes);
  });

  it('keeps the placeholder of a file that cannot be converted, so that it is reported', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const upload = vi.fn(async () => 'https://cdn/unused');
    const url = await resolveMediaToUrl('ppt/media/image1.wdp', bytes, options(upload));

    expect(isPlaceholderDataUrl(url)).toBe(true);
    expect(upload).not.toHaveBeenCalled();
  });

  it('falls back to a data URL when the upload fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const upload = async () => {
      throw new Error('offline');
    };

    expect(await resolveMediaToUrl('ppt/media/image1.png', bytes, options(upload))).toBe(
      'data:image/png;base64,AQIDBA==',
    );
  });
});
