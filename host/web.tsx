import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';

import type { ErrorSentences } from '@/lib/i18n/error-text';

/** Wraps every page. Put the providers of your components here. */
export function HostProviders({ children }: { children: ReactNode }): ReactNode {
  return children;
}

/** What the web app says for your own error codes, by language and code. */
export const errorSentences: ErrorSentences = {};

/**
 * Replaces the title, description, icons and so on of every page. A function
 * that returns them is called for each request, so it can go by the domain.
 */
export const metadata: Metadata | (() => Metadata | Promise<Metadata>) = {};

/** The same for the theme color and the other viewport settings. */
export const viewport: Viewport | (() => Viewport | Promise<Viewport>) = {};
