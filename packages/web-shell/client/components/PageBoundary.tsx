import { Suspense, type ReactNode } from 'react';
import { getTranslator, useI18n, type WebShellLanguage } from '../i18n';
import { ErrorBoundary } from './ErrorBoundary';
import { Button } from './ui/button';
import { Spinner } from './ui/spinner';

export function PageBoundary({
  children,
  language,
  onBack,
}: {
  children: ReactNode;
  language?: WebShellLanguage;
  onBack?: () => void;
}) {
  const context = useI18n();
  const t = language ? getTranslator(language) : context.t;
  return (
    <ErrorBoundary
      label="page"
      fallback={
        <div className="flex items-center gap-2 p-4" role="alert">
          {t('common.failedToLoad')}
          {onBack && (
            <Button type="button" variant="outline" onClick={onBack}>
              {t('common.back')}
            </Button>
          )}
        </div>
      }
    >
      <Suspense fallback={<Spinner className="m-auto" />}>{children}</Suspense>
    </ErrorBoundary>
  );
}
