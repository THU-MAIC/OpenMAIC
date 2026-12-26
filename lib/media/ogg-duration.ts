/** A final Ogg page fits in 65,307 bytes, including the segment table. */
export const OGG_TAIL_BYTES = 65307;

/** Granule positions count samples, including the pre-skip on Opus tracks. */
export function oggDurationSeconds(first: Uint8Array, last = first) {
  const head = Buffer.from(first.buffer, first.byteOffset, Math.min(512, first.length));
  const tail = Buffer.from(last.buffer, last.byteOffset, last.length);
  const page = tail.lastIndexOf('OggS\x00', tail.length - 27);
  if (page < 0 || page + 27 > tail.length) return null;
  const samples = Number(tail.readBigInt64LE(page + 6));
  if (samples <= 0) return null;
  const opus = head.indexOf('OpusHead');
  if (opus >= 0 && opus + 12 <= head.length)
    return Math.max(0, samples - head.readUInt16LE(opus + 10)) / 48000;
  const vorbis = head.indexOf('\x01vorbis');
  if (vorbis < 0 || vorbis + 16 > head.length) return null;
  const rate = head.readUInt32LE(vorbis + 12);
  return rate ? samples / rate : null;
}
