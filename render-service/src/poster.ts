import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { capBodyStream } from './capped-stream.js';
import { config } from './config.js';

export async function firstFrame(request: Request): Promise<Response> {
  if (!request.body) return new Response(null, { status: 400 });
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(15_000)]);
  const body = capBodyStream(request.body, config.maxEntryBytes, signal);
  const dir = await mkdtemp(join(config.tmpDir, 'poster-'));
  try {
    const file = join(dir, 'clip');
    await writeFile(file, body.stream as unknown as AsyncIterable<Uint8Array>, { signal });
    const { stdout } = await promisify(execFile)(
      process.env.HYPERFRAMES_FFMPEG_PATH || process.env.FFMPEG_PATH || 'ffmpeg',
      [
        '-nostdin',
        '-loglevel',
        'error',
        '-protocol_whitelist',
        'file',
        '-format_whitelist',
        'mov,matroska,webm,ogg,avi',
        '-threads',
        '2',
        '-i',
        file,
        '-frames:v',
        '1',
        '-vf',
        'scale=1920:1080:force_original_aspect_ratio=decrease',
        '-f',
        'image2pipe',
        '-vcodec',
        'png',
        'pipe:1',
      ],
      {
        signal,
        timeout: 10_000,
        killSignal: 'SIGKILL',
        encoding: 'buffer',
        maxBuffer: 10 * 1024 * 1024,
      },
    );
    if (!stdout.length) return new Response(null, { status: 422 });
    return new Response(new Uint8Array(stdout), { headers: { 'content-type': 'image/png' } });
  } catch {
    return new Response(null, { status: body.exceeded() ? 413 : 422 });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
