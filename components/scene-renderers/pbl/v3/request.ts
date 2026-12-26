import { getClientTranslation } from '@/lib/i18n';
import { hostErrorText } from '@/lib/i18n/error-text';
import { readPblJson } from '@/lib/pbl/v3/response';
import { sandboxErrorMessage } from '@/lib/sandbox/error-message';
import { rethrowConnectionLoss, SandboxRequestError } from '@/components/sandbox/client';

const headers = { 'content-type': 'application/json', 'x-openmaic-sandbox': '1' };
export async function pblRequest<T>(
  url: string,
  body?: unknown,
  signal?: AbortSignal,
  extraHeaders?: Record<string, string>,
): Promise<T> {
  const response = await fetch(url, {
    headers: { ...extraHeaders, ...headers },
    ...(signal ? { signal } : {}),
    ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
  }).catch(rethrowConnectionLoss);
  const data = await readPblJson(response);
  if (!response.ok)
    throw new SandboxRequestError(
      hostErrorText(getClientTranslation, data.error?.code) ?? sandboxErrorMessage(data.error),
      response.status,
      data.error?.code,
      data.error?.reason,
    );
  return data as T;
}
