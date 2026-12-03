import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

async function limits(document?: string, upload?: string) {
  vi.stubEnv('MATERIALS_MAX_DOCUMENT_BYTES', document);
  vi.stubEnv('OPENMAIC_AGENT_MAX_UPLOAD_BYTES', upload);
  vi.resetModules();
  return import('@/lib/server/materials/upload-limits');
}

describe('deployment upload limits', () => {
  it('retains both 50 MiB defaults', async () => {
    expect(await limits()).toMatchObject({
      MATERIAL_DOCUMENT_UPLOAD_LIMIT: 52428800,
      MATERIAL_MEDIA_UPLOAD_LIMIT: 52428800,
    });
  });
  it('takes the smaller document limit without reducing the media limit', async () => {
    expect(await limits('524288', '2097152')).toMatchObject({
      MATERIAL_DOCUMENT_UPLOAD_LIMIT: 524288,
      MATERIAL_MEDIA_UPLOAD_LIMIT: 2097152,
    });
    expect(await limits('78643200')).toMatchObject({ MATERIAL_DOCUMENT_UPLOAD_LIMIT: 52428800 });
  });
  it.each(['75MB', '0', '-1', '1.5', 'Infinity'])(
    'rejects invalid byte count %s at its source',
    async (value) => {
      await expect(limits(value)).rejects.toThrow(
        'MATERIALS_MAX_DOCUMENT_BYTES must be a positive integer',
      );
      await expect(limits(undefined, value)).rejects.toThrow(
        'OPENMAIC_AGENT_MAX_UPLOAD_BYTES must be a positive integer',
      );
    },
  );
});
