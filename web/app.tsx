import { useState } from 'react';
import { createBrowserRouter, RouterProvider } from 'react-router-dom';

import { ThemeProvider } from '@/lib/hooks/use-theme';
import { I18nProvider } from '@/lib/hooks/use-i18n';
import { AdaptiveProvider } from '@/lib/adaptive/adaptive-provider';
import { BootstrapProvider } from '@/lib/bootstrap/context';
import type { Bootstrap } from '@/lib/bootstrap/types';
import type { TranslationResource } from '@/lib/i18n/load-resource';

import { host } from './host';
import { createRoutes } from './routes';

export function App({
  bootstrap,
  resources,
}: {
  readonly bootstrap: Bootstrap;
  readonly resources: TranslationResource;
}) {
  const [router] = useState(() => createBrowserRouter(createRoutes(host, bootstrap)));
  return (
    <BootstrapProvider value={bootstrap}>
      <AdaptiveProvider initialMobileLayout={bootstrap.initialMobileLayout}>
        <ThemeProvider>
          <I18nProvider
            initialLocale={bootstrap.locale}
            initialResources={resources}
            errorSentences={host.errorSentences}
          >
            <RouterProvider router={router} />
          </I18nProvider>
        </ThemeProvider>
      </AdaptiveProvider>
    </BootstrapProvider>
  );
}
