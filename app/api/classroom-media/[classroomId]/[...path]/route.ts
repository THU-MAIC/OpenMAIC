import { createReadStream, type ReadStream } from 'fs';
import { NextRequest, NextResponse } from 'next/server';
import { findClassroomMedia } from '@/lib/server/classroom-media-files';
import { isValidClassroomId } from '@/lib/server/classroom-storage';
import { parseRangeHeader } from '@/lib/server/http-range';
import { withCourseReader } from '@/lib/server/courses/reader';
import { hostAuthorizesCourseReads } from '@/lib/server/persistence-hooks/course-read';
import type { OwnerPrincipal } from '@/lib/server/identity/types';
import { createLogger } from '@/lib/logger';

const log = createLogger('ClassroomMedia');

const SUCCESS_CACHE_HEADERS = {
  'Cache-Control': 'private, max-age=300, must-revalidate',
} as const;
/** Where a host decides who may read, a browser asks again for every account that uses it. */
const cacheHeaders = () =>
  hostAuthorizesCourseReads() ? ERROR_CACHE_HEADERS : SUCCESS_CACHE_HEADERS;
const ERROR_CACHE_HEADERS = { 'Cache-Control': 'private, no-store' } as const;

/** Bridge a fs ReadStream into a web ReadableStream, propagating errors and cancel. */
function toWebStream(stream: ReadStream): ReadableStream {
  return new ReadableStream({
    start(controller) {
      stream.on('data', (chunk: Buffer | string) => controller.enqueue(chunk));
      stream.on('end', () => controller.close());
      stream.on('error', (err) => controller.error(err));
    },
    cancel() {
      stream.destroy();
    },
  });
}

type Params = { params: Promise<{ classroomId: string; path: string[] }> };

export async function GET(req: NextRequest, { params }: Params) {
  return withCourseReader(req, (reader) => serveMedia(req, params, reader));
}

async function serveMedia(
  req: NextRequest,
  params: Params['params'],
  reader: OwnerPrincipal | undefined,
): Promise<Response> {
  const { classroomId, path: pathSegments } = await params;

  // Validate classroomId
  if (!isValidClassroomId(classroomId)) {
    return NextResponse.json(
      { error: 'Invalid classroom ID' },
      { status: 400, headers: ERROR_CACHE_HEADERS },
    );
  }

  // Validate path segments — no traversal
  const joined = pathSegments.join('/');
  if (joined.includes('..') || pathSegments.some((s) => s.includes('\0'))) {
    return NextResponse.json(
      { error: 'Invalid path' },
      { status: 400, headers: ERROR_CACHE_HEADERS },
    );
  }

  // Only allow media/ and audio/ subdirectories
  const subDir = pathSegments[0];
  if (subDir !== 'media' && subDir !== 'audio') {
    return NextResponse.json(
      { error: 'Invalid path' },
      { status: 404, headers: ERROR_CACHE_HEADERS },
    );
  }

  try {
    const file = await findClassroomMedia(classroomId, pathSegments, reader);
    if (!file) {
      return NextResponse.json(
        { error: 'Not found' },
        { status: 404, headers: ERROR_CACHE_HEADERS },
      );
    }
    const { path: filePath, size, contentType } = file;

    // Range requests enable progressive playback and seeking for hosted media
    // (e.g. <video> streams the moov atom first, then fetches on seek).
    const range = parseRangeHeader(req.headers.get('range'), size);

    if (range.kind === 'unsatisfiable') {
      return new NextResponse(null, {
        status: 416,
        headers: {
          ...ERROR_CACHE_HEADERS,
          'Content-Range': `bytes */${size}`,
        },
      });
    }

    if (range.kind === 'range') {
      const stream = createReadStream(filePath, { start: range.start, end: range.end });
      return new NextResponse(toWebStream(stream), {
        status: 206,
        headers: {
          ...cacheHeaders(),
          'Content-Type': contentType,
          'Content-Length': String(range.end - range.start + 1),
          'Content-Range': `bytes ${range.start}-${range.end}/${size}`,
          'Accept-Ranges': 'bytes',
        },
      });
    }

    // Stream the file to avoid loading large videos into memory
    return new NextResponse(toWebStream(createReadStream(filePath)), {
      status: 200,
      headers: {
        ...cacheHeaders(),
        'Content-Type': contentType,
        'Content-Length': String(size),
        'Accept-Ranges': 'bytes',
      },
    });
  } catch (error) {
    log.error(
      `Classroom media serving failed [classroomId=${classroomId}, path=${joined}]:`,
      error,
    );
    return NextResponse.json(
      { error: 'Internal error' },
      { status: 500, headers: ERROR_CACHE_HEADERS },
    );
  }
}
