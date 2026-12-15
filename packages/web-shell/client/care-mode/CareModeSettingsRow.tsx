import * as React from 'react';
import { HeartHandshakeIcon } from 'lucide-react';
import { Badge } from '../components/ui/badge.js';
import { Switch } from '../components/ui/switch.js';
import { useI18n } from '../i18n.js';
import { useCareMode } from './useCareMode.js';

export interface CareModeSettingsRowProps
  extends Omit<React.HTMLAttributes<HTMLDivElement>, 'onChange'> {
  enabled?: boolean;
  onChange?: (next: boolean) => void;
}

const CARE_MODE_FEATURE_KEYS = [
  'careMode.feature.largeText',
  'careMode.feature.highContrast',
  'careMode.feature.largeTargets',
  'careMode.feature.visibleActions',
] as const;

export const CareModeSettingsRow = React.forwardRef<
  HTMLDivElement,
  CareModeSettingsRowProps
>(function CareModeSettingsRow(
  { enabled: controlledEnabled, onChange, className, ...props },
  ref,
) {
  const { t } = useI18n();
  const careMode = useCareMode({ override: controlledEnabled });
  const isEnabled = careMode.enabled;
  const controlled = controlledEnabled !== undefined;

  const handleCheckedChange = (next: boolean) => {
    if (onChange) onChange(next);
    if (!controlled) careMode.setEnabled(next);
  };

  return (
    <div
      ref={ref}
      data-web-shell-care-mode-card=""
      data-care-mode-enabled={isEnabled ? 'true' : 'false'}
      className={[
        'mx-5 my-4 rounded-xl border border-border bg-card p-4 text-card-foreground transition-colors max-md:mx-4',
        isEnabled ? 'border-primary/60 bg-accent/40' : '',
        className,
      ]
        .filter(Boolean)
        .join(' ')}
      {...props}
    >
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0 flex-1 space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <span
              className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-secondary text-foreground"
              aria-hidden="true"
            >
              <HeartHandshakeIcon className="size-4" />
            </span>
            <span
              className="text-sm font-semibold text-foreground"
              data-slot="field-label"
            >
              {t('careMode.title')}
            </span>
            <Badge variant={isEnabled ? 'default' : 'outline'}>
              {t(isEnabled ? 'careMode.statusOn' : 'careMode.statusOff')}
            </Badge>
            <Badge variant="outline">{t('settings.scope.browser')}</Badge>
          </div>
          <p
            className="max-w-3xl text-xs leading-relaxed text-muted-foreground"
            data-slot="field-description"
          >
            {t('careMode.description')}
          </p>
          <div className="flex flex-wrap gap-1.5 pt-1">
            {CARE_MODE_FEATURE_KEYS.map((key) => (
              <Badge key={key} variant="secondary" className="font-normal">
                {t(key)}
              </Badge>
            ))}
          </div>
        </div>
        <div className="flex shrink-0 items-center self-center">
          <Switch
            aria-label={t('careMode.toggleAria')}
            data-web-shell-care-mode-switch=""
            checked={isEnabled}
            onCheckedChange={handleCheckedChange}
          />
        </div>
      </div>
    </div>
  );
});
