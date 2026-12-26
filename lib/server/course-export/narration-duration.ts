import { measureAudioDuration } from '@/lib/audio/audio-duration';
import { oggDurationSeconds, OGG_TAIL_BYTES } from '@/lib/media/ogg-duration';
import { sniffAudioContainer, id3TagLength } from '@/lib/media/sniff-audio-container';
import { readWebmMetadata } from '@/lib/media/webm-metadata';
import { fileParts, type CourseFile } from './files';

// AAC-LC in ADTS has no total duration. Each frame declares its length,
// sampling frequency and number of 1024-sample blocks.
async function adtsSeconds(head: Buffer, parts: AsyncIterable<Uint8Array>) {
  const rates = [
    96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350,
  ];
  let data = head.subarray(id3TagLength(head) ?? 0);
  let seconds = 0;
  const rest = parts[Symbol.asyncIterator]();
  for (;;) {
    while (data.length >= 7) {
      const rate = rates[(data[2] >> 2) & 15];
      const size = (data.readUInt32BE(2) >>> 5) & 8191;
      if ((data.readUInt16BE() & 0xfff6) !== 0xfff0 || !rate || size < 7) return null;
      if (data.length < size) break;
      seconds += (1024 * ((data[6] & 3) + 1)) / rate;
      data = data.subarray(size);
    }
    const next = await rest.next();
    if (next.done) return data.length ? null : seconds;
    data = Buffer.concat([data, next.value]);
  }
}

export async function narrationSeconds(file: CourseFile, signal: AbortSignal) {
  const head = Buffer.alloc(Math.min(file.bytes, 1024 * 1024));
  let offset = 0;
  const parts = fileParts(file, signal);
  for await (const part of parts) {
    const used = Math.min(part.length, head.length - offset);
    head.set(part.subarray(0, used), offset);
    offset += used;
    if (offset < head.length) continue;
    switch (sniffAudioContainer(head)) {
      case 'ogg': {
        let tail = Buffer.concat([
          head.subarray(-OGG_TAIL_BYTES),
          part.subarray(used).subarray(-OGG_TAIL_BYTES),
        ]).subarray(-OGG_TAIL_BYTES);
        for await (const chunk of parts)
          tail = Buffer.concat([tail, chunk.subarray(-OGG_TAIL_BYTES)]).subarray(-OGG_TAIL_BYTES);
        return oggDurationSeconds(head, tail);
      }
      case 'aac':
        return await adtsSeconds(
          part.length === used ? head : Buffer.concat([head, part.subarray(used)]),
          parts,
        );
      case 'flac': {
        // STREAMINFO stores a 20-bit sample rate and 36-bit total sample count.
        if (head.length < 26 || (head[4] & 127) !== 0 || head.readUIntBE(5, 3) !== 34) return null;
        const rate = head.readUIntBE(18, 3) >>> 4;
        const samples = head.readUIntBE(21, 5) % 2 ** 36;
        return rate && samples ? samples / rate : null;
      }
      case 'webm':
        return readWebmMetadata(head)?.duration ?? null;
      default:
        return measureAudioDuration(head, file.mime.split('/')[1], file.bytes);
    }
  }
  return null;
}
