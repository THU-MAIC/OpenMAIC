const EBML = 0x1a45dfa3;
const SEGMENT = 0x18538067;
const INFO = 0x1549a966;
const TIMESTAMP_SCALE = 0x2ad7b1;
const DURATION = 0x4489;

/** An EBML number: its length is in the leading bits of the first byte. */
function vint(bytes: Buffer, offset: number, keepMarker: boolean) {
  const first = bytes[offset];
  if (!first) return;
  const length = Math.clz32(first) - 23;
  if (offset + length > bytes.length) return;
  let value = keepMarker ? first : first & (0xff >> length);
  let unknown = !keepMarker && value === 0xff >> length;
  for (let i = 1; i < length; i++) {
    const byte = bytes[offset + i]!;
    value = value * 256 + byte;
    unknown &&= byte === 0xff;
  }
  return { value, length, unknown };
}

/** Walk direct children. Media data is skipped by its size, never decoded. */
function* elements(bytes: Buffer) {
  let offset = 0;
  while (offset < bytes.length) {
    const id = vint(bytes, offset, true);
    const size = id && vint(bytes, offset + id.length, false);
    if (!size) return;
    const start = offset + id.length + size.length;
    // A live recording leaves the size of its segment open: it runs to the end.
    const end = size.unknown ? bytes.length : start + size.value;
    yield { id: id.value, data: bytes.subarray(start, end) };
    offset = end;
  }
}

function child(bytes: Buffer, wanted: number) {
  for (const { id, data } of elements(bytes)) if (id === wanted) return data;
}

/**
 * The length of a WebM (or Matroska) file in seconds, undefined when its header
 * does not say it. Null for a file of another kind.
 */
export function readWebmMetadata(bytes: Buffer): { duration?: number } | null {
  if (bytes.length < 4 || bytes.readUInt32BE(0) !== EBML) return null;
  const segment = child(bytes, SEGMENT);
  const info = segment && child(segment, INFO);
  const ticks = info && child(info, DURATION);
  if (!ticks || (ticks.length !== 4 && ticks.length !== 8)) return {};
  const scale = child(info, TIMESTAMP_SCALE);
  const nanoseconds = scale?.length && scale.length <= 6 ? scale.readUIntBE(0, scale.length) : 1e6;
  const value = ticks.length === 4 ? ticks.readFloatBE(0) : ticks.readDoubleBE(0);
  const duration = (value * nanoseconds) / 1e9;
  return Number.isFinite(duration) && duration > 0 ? { duration } : {};
}
