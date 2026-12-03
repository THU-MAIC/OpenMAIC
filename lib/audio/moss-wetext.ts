import { audioProviderFetch } from '@/lib/server/audio-provider-fetch';
import type { MediaConnection } from '@/lib/server/model-config/media';

/** Only the deployment's MOSS provider may select a normalization endpoint. */
export function mossWeTextUrl(connection: MediaConnection): string | undefined {
  const { options } = connection;
  if (
    connection.origin === 'configuration' &&
    connection.managed &&
    !connection.userEndpoint &&
    connection.providerId === 'openai-tts' &&
    options?.backend === 'moss' &&
    typeof options.weTextUrl === 'string'
  ) {
    return options.weTextUrl.trim() || undefined;
  }
}

export async function mossSpeechInput(
  url: string | undefined,
  text: string,
  signal: AbortSignal,
): Promise<string> {
  // The deployment opts a Mandarin MOSS service in. Skip foreign-language
  // lines and lines without numbers before making the extra request.
  if (
    !url ||
    !/[0-9]/.test(text) ||
    !/\p{Script=Han}/u.test(text) ||
    /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(text)
  ) {
    return text;
  }
  const response = await audioProviderFetch(
    url,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
      signal,
    },
    { allowLocalNetworks: true, rejectRedirects: true },
  );
  if (!response.ok || response.headers.get('content-type')?.split(';')[0] !== 'text/plain') {
    await response.body?.cancel();
    throw new Error(`MOSS WeText expected a plain-text response (HTTP ${response.status})`);
  }
  const spoken = await response.text();
  if (!spoken.trim()) throw new Error('MOSS WeText returned empty speech input');
  return spoken;
}
