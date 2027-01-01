import { getClientTranslation } from '@/lib/i18n';
import { hostErrorText } from '@/lib/i18n/error-text';
import { rethrowConnectionLoss, SandboxRequestError } from '@/components/sandbox/client';
import { sandboxErrorMessage } from '@/lib/sandbox/error-message';
import { createRuntimeClient } from '@/runtime/contract/generated/sdk';

import { readPblJson } from './v3/response';
import type { LearningView } from './v3/types';

/** The web server supplies the authenticated caller. No study key or progress is kept here. */
export const studyClient = createRuntimeClient({
  baseUrl: '/api',
  readJson: readPblJson,
  async fetch(url, init) {
    const headers = new Headers(init?.headers);
    headers.set('x-openmaic-sandbox', '1');
    const response = await fetch(url, { ...init, headers, cache: 'no-store' }).catch(
      rethrowConnectionLoss,
    );
    if (!response.ok) {
      const { error } = await readPblJson(response);
      throw new SandboxRequestError(
        hostErrorText(getClientTranslation, error?.code) ?? sandboxErrorMessage(error),
        response.status,
        error?.code,
        error?.reason,
      );
    }
    return response;
  },
});

export async function readStudy(id: string, signal?: AbortSignal): Promise<LearningView> {
  const { view } = await studyClient.getPblStudy({ id }, { signal });
  if (view?.id !== id) throw new Error(sandboxErrorMessage());
  // The web projection includes presentation details beyond the shared SDK fields.
  return view as LearningView;
}
