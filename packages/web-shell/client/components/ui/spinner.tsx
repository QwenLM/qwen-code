import { cn } from '@/lib/utils';
import { Loader2Icon } from 'lucide-react';
import { useI18n } from '../../i18n';

function Spinner({ className, ...props }: React.ComponentProps<'svg'>) {
  const { t } = useI18n();
  const label = t('spinner.label');
  return (
    <Loader2Icon
      data-slot="spinner"
      role="status"
      // StandaloneAuth renders the spinner outside the I18nProvider, where
      // the default context returns the raw key; keep English there.
      aria-label={label === 'spinner.label' ? 'Loading' : label}
      className={cn('size-4 animate-spin', className)}
      {...props}
    />
  );
}

export { Spinner };
