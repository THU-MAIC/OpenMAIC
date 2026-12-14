/** Walk only direct children. Skip media payloads by size without copying or decoding them. */
function* boxes(bytes: Buffer, type: string) {
  let offset = 0;
  while (offset + 8 <= bytes.length) {
    let size = bytes.readUInt32BE(offset);
    const header = size === 1 ? 16 : 8;
    if (offset + header > bytes.length) return;
    if (size === 1) size = Number(bytes.readBigUInt64BE(offset + 8));
    if (size === 0) size = bytes.length - offset;
    if (size < header || size > bytes.length - offset) return;
    if (bytes.toString('latin1', offset + 4, offset + 8) === type) {
      yield bytes.subarray(offset + header, offset + size);
    }
    offset += size;
  }
}

/**
 * Read the first visual track's display size and playback duration (ISO BMFF).
 * The movie can be longer than the video because of audio padding. Track header
 * durations use the movie timescale. Version 1 widens dates and durations to 64 bits.
 */
export function readMp4VideoMetadata(bytes: Buffer) {
  const movie = boxes(bytes, 'moov').next().value;
  if (!movie) return;
  const header = boxes(movie, 'mvhd').next().value;
  if (!header || header[0] > 1 || header.length < (header[0] ? 24 : 16)) return;
  const timescale = header.readUInt32BE(header[0] ? 20 : 12);
  if (!timescale) return;

  for (const track of boxes(movie, 'trak')) {
    const tkhd = boxes(track, 'tkhd').next().value;
    if (!tkhd || tkhd[0] > 1) continue;
    const dimensions = tkhd[0] ? 88 : 76;
    if (tkhd.length < dimensions + 8) continue;
    // Width and height are 16.16 fixed-point values. Audio tracks have neither.
    const width = tkhd.readUInt16BE(dimensions);
    const height = tkhd.readUInt16BE(dimensions + 4);
    if (!width || !height) continue;
    const ticks = tkhd[0] ? Number(tkhd.readBigUInt64BE(28)) : tkhd.readUInt32BE(20);
    if (!ticks || !Number.isSafeInteger(ticks) || ticks === 0xffffffff) return;
    return { width, height, duration: ticks / timescale };
  }
}
