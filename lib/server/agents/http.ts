/** What the agents import route (`app/api/agents/import`) reads and answers with. */
import { NextResponse } from 'next/server';

import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import { capBodyStream } from '@/lib/server/capped-stream';

export function agentsJsonError(
  status: number,
  code: string,
  message: string,
  headers?: Headers,
): NextResponse {
  return NextResponse.json({ error: { code, message } }, { status, headers });
}

export async function agentsPool() {
  return (await getServerPersistenceProvider(process.env.DATABASE_URL ?? '')).pool;
}

export type JsonBody = { ok: true; value: unknown } | { ok: false; tooLarge: boolean };

/**
 * The request body as JSON, read through a byte cap (a missing or false
 * `Content-Length` does not get past it).
 */
export async function readCappedJson(req: Request, capBytes: number): Promise<JsonBody> {
  if (!req.body) return { ok: false, tooLarge: false };
  const capped = capBodyStream(req.body, capBytes);
  try {
    return { ok: true, value: JSON.parse(await new Response(capped.stream).text()) };
  } catch {
    return { ok: false, tooLarge: capped.exceeded() };
  }
}

export function bodyTooLargeResponse(capBytes: number, headers?: Headers): NextResponse {
  return agentsJsonError(
    413,
    'BODY_TOO_LARGE',
    `the request body is larger than ${capBytes} bytes`,
    headers,
  );
}
