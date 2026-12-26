import { describe, expect, it } from 'vitest';
import { probeVideo } from '@/lib/server/course-export/video';
import { readWebmMetadata } from '@/lib/media/webm-metadata';

const element = (id: number[], data: Buffer, size?: number[]) =>
  Buffer.concat([Buffer.from([...id, ...(size ?? [0x80 | data.length])]), data]);
const HEADER = element([0x1a, 0x45, 0xdf, 0xa3], Buffer.from([0x42, 0x82, 0x81, 0x77]));
const seconds = (value: number) => {
  const data = Buffer.alloc(8);
  data.writeDoubleBE(value * 1000);
  return element([0x44, 0x89], data);
};
const SCALE = element([0x2a, 0xd7, 0xb1], Buffer.from([0x0f, 0x42, 0x40]));
const OPEN = [0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff];
function webm(info: Buffer[], segmentSize?: number[]) {
  const inner = element([0x15, 0x49, 0xa9, 0x66], Buffer.concat(info));
  // Something else comes before it, as a SeekHead does.
  const seek = element([0x11, 0x4d, 0x9b, 0x74], Buffer.alloc(5));
  const segment = Buffer.concat([seek, inner]);
  return Buffer.concat([HEADER, element([0x18, 0x53, 0x80, 0x67], segment, segmentSize)]);
}

describe('WebM length', () => {
  it('is read from the header, whether or not the segment says its size', () => {
    expect(readWebmMetadata(webm([SCALE, seconds(2.4)]))).toEqual({ duration: 2.4 });
    expect(readWebmMetadata(webm([seconds(2.4)], OPEN))).toEqual({ duration: 2.4 });
    const half = Buffer.from([0x07, 0xa1, 0x20]);
    expect(
      readWebmMetadata(webm([element([0x2a, 0xd7, 0xb1], half), seconds(2.4)]))?.duration,
    ).toBeCloseTo(1.2);
  });

  it('is unknown for a recording that never wrote it and for a damaged file', () => {
    const file = webm([SCALE], OPEN);
    expect(readWebmMetadata(file)).toEqual({});
    for (let end = 4; end < file.length; end++) {
      expect(readWebmMetadata(file.subarray(0, end))).toEqual({});
    }
    expect(readWebmMetadata(webm([seconds(NaN)]))).toEqual({});
  });

  it('tells a clip without a length from a file that is no video', () => {
    expect(probeVideo(webm([seconds(2.4)]))).toBe(2400);
    expect(probeVideo(webm([]))).toBeNull();
    expect(probeVideo(Buffer.from('<html>Not found</html>'))).toBe('unplayable');
  });
});
