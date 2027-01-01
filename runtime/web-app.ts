/**
 * What the Runtime serves browsers by default: the web app that `vite build`
 * wrote to `dist/web/`, what its pages are started with, and the host's own part
 * of both (`host/server.ts`, `host/proxy.ts`). `runtime/main.ts` passes it to
 * `startRuntime()`; a host with an entry of its own does the same and adds to it.
 */
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { hostProxy } from '@/host/proxy';
import * as hostServer from '@/host/server';
import type { RuntimeWebExtensions } from '@/runtime/extensions';
import { identifyRequestDevice } from '@/lib/adaptive/request-device';
import type { Bootstrap } from '@/lib/bootstrap/types';
import { isPiNativeChildRuntimeEnabled } from '@/lib/config/feature-flags';
import type { HostServer } from '@/lib/host/types';
import { LOCALE_COOKIE, resolveRequestLocale } from '@/lib/i18n/resolve-locale';
import { createLogger } from '@/lib/logger';
import { getCookie } from '@/lib/server/http';
import { MATERIAL_DOCUMENT_UPLOAD_LIMIT } from '@/lib/server/materials/upload-limits';
import { pageHead } from '@/lib/server/page-head';
import { sandboxWorkspaceEnabled } from '@/lib/server/sandbox/settings';
import { isWorkbenchEntryEnabled } from '@/lib/workbench/entry-gate';

import {
  HOST_ENV,
  isLoopbackAddress,
  PUBLIC_ENV,
  readListenConfig,
  readPublic,
} from './server/config';
import { SERVICE_KEY_ENV } from './server/service-key';

const log = createLogger('Runtime');

/** Everything but `registerHost` may be left out. */
const host: HostServer = hostServer;

/** No page waits longer than this for a database that does not answer. */
const SETTINGS_TIMEOUT_MS = 2_000;

async function sandboxesEnabled(): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    const late = () => reject(new Error(`No answer within ${SETTINGS_TIMEOUT_MS} ms.`));
    timer = setTimeout(late, SETTINGS_TIMEOUT_MS);
  });
  try {
    return await Promise.race([sandboxWorkspaceEnabled(), timeout]);
  } catch (error) {
    log.warn('The sandbox settings cannot be read; pages are served without sandboxes:', error);
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** Core's values, with the host's over them. Sent without the access code: nothing private. */
export async function renderBootstrap(request: Request): Promise<Bootstrap> {
  const workbenchEnabled = isWorkbenchEntryEnabled();
  const [sandboxes, hostValues] = await Promise.all([
    sandboxesEnabled(),
    host.renderBootstrap?.(request),
  ]);
  return {
    locale: resolveRequestLocale({
      cookie: getCookie(request, LOCALE_COOKIE),
      acceptLanguage: request.headers.get('accept-language'),
    }),
    initialMobileLayout: identifyRequestDevice(request.headers.get('user-agent'))
      .initialMobileLayout,
    workbenchEnabled,
    sandboxWorkspaceEnabled: sandboxes,
    nativeChatEnabled: isPiNativeChildRuntimeEnabled(),
    maxDocumentBytes: MATERIAL_DOCUMENT_UPLOAD_LIMIT,
    homeMode: workbenchEnabled ? 'workspace' : 'classic',
    ...hostValues,
  };
}

export async function renderHtmlHead(request: Request): Promise<string> {
  return pageHead(await host.renderHtmlHead?.(request));
}

/**
 * The pages have the public settings of their build in them. The server goes by
 * the same ones, whatever its own environment says.
 */
async function applyPublicSettings(staticDir: string): Promise<void> {
  const file = path.join(staticDir, 'public-env.json');
  const text = await readFile(file, 'utf8').catch(() => undefined);
  if (text === undefined) return;
  for (const name of Object.keys(process.env)) {
    if (name.startsWith('NEXT_PUBLIC_')) delete process.env[name];
  }
  Object.assign(process.env, JSON.parse(text) as Record<string, string>);
}

/**
 * The web extensions of this process, or undefined where it serves the contract
 * only: there is no build of the web app, or other machines reach this process
 * with a service key and nobody said that browsers may (`OPENMAIC_RUNTIME_PUBLIC`).
 *
 * In development Vite serves the files and asks here for the pages, so there is
 * the source of `index.html` and no `staticDir`.
 */
export async function webApp(): Promise<RuntimeWebExtensions | undefined> {
  const extensions = { requestGate: hostProxy, renderBootstrap, renderHtmlHead };
  if (process.env.NODE_ENV === 'development') {
    return { ...extensions, pageTemplate: path.join(process.cwd(), 'index.html') };
  }

  const staticDir = path.join(process.cwd(), 'dist/web');
  if (!existsSync(path.join(staticDir, 'index.html'))) return undefined;
  if (process.env[SERVICE_KEY_ENV]?.trim() && isPrivatelyExposed()) {
    log.info(
      `The web app is not served: ${HOST_ENV} is open to other machines, for callers with the ` +
        `service key. Set ${PUBLIC_ENV}=true to serve browsers instead.`,
    );
    return undefined;
  }
  await applyPublicSettings(staticDir);
  return { ...extensions, staticDir };
}

function isPrivatelyExposed(): boolean {
  try {
    return !readPublic() && !isLoopbackAddress(readListenConfig().host);
  } catch {
    // `startRuntime()` reads the same settings and says what is wrong with them.
    return false;
  }
}
