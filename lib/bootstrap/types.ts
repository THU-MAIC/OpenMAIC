import type { Locale } from '@/lib/i18n/types';

/** What the home page is. A mode core does not know renders the classic home. */
export type HomeMode = 'workspace' | 'classic' | (string & {});

/**
 * What a page knows before it asks for anything: `window.__OPENMAIC_BOOTSTRAP__`,
 * or `GET /api/bootstrap` where the page did not come from the Runtime. Both are
 * served without the access code, so nothing in here may be private. A host adds
 * values of its own in `host/server.ts`.
 */
export interface Bootstrap {
  readonly locale: Locale;
  /** A guess from the user agent, until the page has measured the viewport. */
  readonly initialMobileLayout: boolean;
  readonly workbenchEnabled: boolean;
  readonly sandboxWorkspaceEnabled: boolean;
  /** Whether classroom chat runs on the native child runtime. */
  readonly nativeChatEnabled: boolean;
  readonly maxDocumentBytes: number;
  readonly homeMode: HomeMode;
  readonly [hostValue: string]: unknown;
}
