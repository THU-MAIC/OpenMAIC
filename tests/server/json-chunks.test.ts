import { describe, expect, it } from 'vitest';

import { jsonChunks } from '@/lib/server/json-chunks';

describe('jsonChunks', () => {
  it('writes what JSON.stringify writes, in pieces', async () => {
    const image = `data:image/png;base64,${'A'.repeat(1_500_000)}`;
    const value = {
      text: 'Zeile 1\n"课文" \u2028 😀',
      missing: undefined,
      call: () => 1,
      nothing: null,
      when: new Date(0),
      list: [undefined, 1.5, true, [], {}],
      images: [image, image, image],
      'a "key"': { nested: { deep: image } },
    };
    const chunks: Buffer[] = [];
    for await (const chunk of jsonChunks(value)) chunks.push(chunk);

    expect(Buffer.concat(chunks).toString('utf8') === JSON.stringify(value)).toBe(true);
    expect(chunks.length).toBeGreaterThan(3);
    expect(Math.max(...chunks.map((chunk) => chunk.byteLength))).toBeLessThan(2_600_000);
  });
});
