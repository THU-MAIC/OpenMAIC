import { createLogger } from '@/lib/logger';
import { withinAdmissionTimeout } from '@/lib/server/host-hook-admission';

import { HostRefusedError } from './admission';
import { getGenerationRunHooks } from './registry';
import { decisionOf, refusalOf } from './runtime';
import type { ExportContext } from './types';

const log = createLogger('GenerationRunHooks');

export const asksAboutExports = (): boolean =>
  getGenerationRunHooks().authorizeExport !== undefined;

export async function admitExport(context: ExportContext): Promise<void> {
  const { authorizeExport, name } = getGenerationRunHooks();
  if (!authorizeExport) return;
  const hook = `authorizeExport (${name})`;
  let refusal;
  try {
    const answer = await withinAdmissionTimeout(async () => authorizeExport(context), hook);
    const decision = decisionOf(answer, hook);
    if (decision.allow) return;
    refusal = refusalOf(decision, hook);
  } catch (error) {
    log.error(`${hook} failed; no export was registered:`, error);
    throw new HostRefusedError(
      500,
      'INTERNAL_ERROR',
      'The server could not check whether this course may be exported.',
    );
  }
  throw new HostRefusedError(refusal.status, refusal.code, refusal.message, refusal.headers);
}
