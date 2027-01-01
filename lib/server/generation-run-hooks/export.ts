import { askHost, withoutCredentials } from './admission';
import { getGenerationRunHooks } from './registry';
import type { ExportContext } from './types';

export const asksAboutExports = (): boolean =>
  getGenerationRunHooks().authorizeExport !== undefined;

export async function admitExport(context: ExportContext): Promise<void> {
  const { authorizeExport, name } = getGenerationRunHooks();
  if (!authorizeExport) return;
  const asked = { ...context, headers: withoutCredentials(context.headers) };
  await askHost(`authorizeExport (${name})`, async () => authorizeExport(asked), {
    code: 'INTERNAL_ERROR',
    message: 'The server could not check whether this course may be exported.',
  });
}
