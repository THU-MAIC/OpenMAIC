/**
 * Byte limits for reading response bodies into memory.
 *
 * The module lives in `lib/media` because it serves both worlds: the media
 * adapters (which run on the browser and the server, and must not import
 * `@/lib/server`) and server-only callers such as the agent-runtime image and
 * video tools. `lib/server/bounded-download.ts` re-exports it, so existing
 * server imports keep working; there is one mechanism to bound and harden.
 */

export const MAX_REMOTE_IMAGE_BYTES = 20 * 1024 * 1024;
export const MAX_REMOTE_IMAGE_BATCH_BYTES = 100 * 1024 * 1024;

/**
 * The ceiling for a provider-returned media download inside the adapters.
 * Aligned with `MAX_GENERATED_VIDEO_BYTES` in the agent runtime, so a clip the
 * persist path accepts is never refused one step earlier at the download.
 */
export const MAX_PROVIDER_MEDIA_BYTES = 200 * 1024 * 1024;

export class DownloadSizeLimitError extends Error {
  constructor(
    readonly scope: 'response' | 'aggregate',
    readonly maxBytes: number,
    readonly label?: string,
  ) {
    super(
      (label ? `${label}: ` : '') +
        (scope === 'response'
          ? `Download exceeded the ${maxBytes}-byte response limit`
          : `Downloads exceeded the ${maxBytes}-byte aggregate limit`),
    );
    this.name = 'DownloadSizeLimitError';
  }
}

export class DownloadByteBudget {
  private consumedBytes = 0;

  constructor(readonly maxBytes: number) {}

  get remainingBytes(): number {
    return this.maxBytes - this.consumedBytes;
  }

  consume(bytes: number): boolean {
    if (bytes > this.remainingBytes) return false;
    this.consumedBytes += bytes;
    return true;
  }
}

async function cancelBody(body: ReadableStream<Uint8Array> | null): Promise<void> {
  await body?.cancel().catch(() => {});
}

/**
 * Read a response body without ever buffering beyond the configured byte
 * limits. A declared `content-length` over the ceiling rejects before a byte
 * is buffered; otherwise the body is counted as it streams and cut off
 * mid-stream, with the stream cancelled so the connection is not held by a
 * body nobody will read. `label`, when given, names the download in the
 * error so an operator can tell which one refused.
 */
export async function readResponseBodyWithLimit(
  response: Response,
  options: {
    maxBytes: number;
    aggregateBudget?: DownloadByteBudget;
    label?: string;
  },
): Promise<Buffer> {
  const { maxBytes, aggregateBudget, label } = options;
  const declaredLength = Number(response.headers.get('content-length'));

  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    await cancelBody(response.body);
    throw new DownloadSizeLimitError('response', maxBytes, label);
  }
  if (
    aggregateBudget &&
    Number.isFinite(declaredLength) &&
    declaredLength > aggregateBudget.remainingBytes
  ) {
    await cancelBody(response.body);
    throw new DownloadSizeLimitError('aggregate', aggregateBudget.maxBytes, label);
  }

  const body = response.body;
  if (!body) throw new Error('Download response has no body');

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;

      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new DownloadSizeLimitError('response', maxBytes, label);
      }
      if (aggregateBudget && !aggregateBudget.consume(value.byteLength)) {
        await reader.cancel().catch(() => {});
        throw new DownloadSizeLimitError('aggregate', aggregateBudget.maxBytes, label);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(chunks, totalBytes);
}

/**
 * Statuses with no body. A `Response` refuses a body for them, so a decoded
 * stream is never attached.
 */
const NULL_BODY_STATUSES = new Set([204, 205, 304]);

/**
 * Headers that describe an encoded body as it crossed the wire. The fetch
 * client has already decoded it, so the length and encoding no longer hold
 * for the stream a caller reads. An unencoded body keeps its declared length,
 * so a reader can still refuse an oversized one before reading it.
 */
const WIRE_BODY_HEADERS = ['content-encoding', 'content-length'];

function isEncoded(headers: Headers): boolean {
  const encoding = headers.get('content-encoding')?.trim().toLowerCase();
  return !!encoding && encoding !== 'identity';
}

function responseWithBody(
  body: ReadableStream<Uint8Array> | null,
  status: number,
  statusText: string,
  headers: Headers,
): Response {
  try {
    return new Response(body, { status, statusText, headers });
  } catch {
    // A reason phrase the constructor rejects is dropped, not trusted.
    return new Response(body, { status, headers });
  }
}

/**
 * Bound the decoded size of a response body without buffering it.
 *
 * The fetch client decodes `Content-Encoding` transparently, so the bytes a
 * caller reads are not the bytes that crossed the wire: a small compressed
 * body can decode to an arbitrary size, and every whole-body reader
 * (`json()`, `text()`, `arrayBuffer()`) would hold all of it. The returned
 * response carries the same status, headers and URL, and its body is the
 * original stream counted as it is read (without the wire length and
 * encoding headers when the client decoded it). Past `maxBytes` the stream errors
 * with {@link DownloadSizeLimitError} and the source stream is cancelled; the
 * caller's abort signal is left alone.
 *
 * A response without a body is returned unchanged. A status a `Response`
 * cannot carry (the transport passes 600-999 through) is answered as an empty
 * 502 with the original body cancelled, so the bound cannot be bypassed and
 * callers keep their ordinary non-2xx handling.
 */
export function limitResponseBody(response: Response, maxBytes: number, label?: string): Response {
  const source = response.body;
  if (!source) return response;

  const headers = new Headers(response.headers);
  if (isEncoded(headers)) {
    for (const name of WIRE_BODY_HEADERS) headers.delete(name);
  }

  let limited: Response;
  if (response.status < 200 || response.status > 599) {
    void cancelBody(source);
    limited = responseWithBody(null, 502, 'Bad Gateway', headers);
  } else if (NULL_BODY_STATUSES.has(response.status)) {
    void cancelBody(source);
    limited = responseWithBody(null, response.status, response.statusText, headers);
  } else {
    let totalBytes = 0;
    const counted = source.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          totalBytes += chunk.byteLength;
          if (totalBytes > maxBytes) {
            controller.error(new DownloadSizeLimitError('response', maxBytes, label));
            return;
          }
          controller.enqueue(chunk);
        },
      }),
    );
    limited = responseWithBody(counted, response.status, response.statusText, headers);
  }

  Object.defineProperty(limited, 'url', { value: response.url });
  return limited;
}
