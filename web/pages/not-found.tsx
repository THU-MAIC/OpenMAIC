import { useEffect } from 'react';
import { Link, useRouteError } from 'react-router-dom';

import { Button } from '@/components/ui/button';
import { useI18n } from '@/lib/hooks/use-i18n';

export function NotFound() {
  const { t } = useI18n();
  return (
    <main
      className="flex min-h-screen flex-col items-center justify-center gap-4 bg-background px-6 text-center"
      data-testid="page-not-found"
    >
      <p className="text-lg font-medium">{t('common.pageNotFound')}</p>
      <Button asChild>
        <Link to="/">{t('classroom.backToHome')}</Link>
      </Button>
    </main>
  );
}

/** In place of a page that failed to load or to render. */
export function PageError() {
  const { t } = useI18n();
  const error = useRouteError();
  useEffect(() => console.error('[page] The page failed.', error), [error]);
  return (
    <main
      className="flex min-h-screen flex-col items-center justify-center gap-4 bg-background px-6 text-center"
      data-testid="page-error"
    >
      <p className="text-lg font-medium">{t('common.pageFailed')}</p>
      <Button onClick={() => window.location.reload()}>{t('common.reload')}</Button>
    </main>
  );
}
