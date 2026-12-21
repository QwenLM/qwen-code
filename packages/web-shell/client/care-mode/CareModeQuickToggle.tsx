import * as React from 'react';
import { HeartHandshakeIcon } from 'lucide-react';
import { Button } from '../components/ui/button.js';
import { useI18n } from '../i18n.js';
import { useCareMode } from './useCareMode.js';

export interface CareModeQuickToggleProps
  extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'onChange'> {
  enabled?: boolean;
  onChange?: (next: boolean) => void;
  /** When false, renders only while Care Mode is active as a clear exit pill. */
  showWhenOff?: boolean;
}

export const CareModeQuickToggle = React.forwardRef<
  HTMLButtonElement,
  CareModeQuickToggleProps
>(function CareModeQuickToggle(
  {
    enabled: controlledEnabled,
    onChange,
    showWhenOff = true,
    className,
    onClick,
    ...props
  },
  ref,
) {
  const { t } = useI18n();
  const careMode = useCareMode({ override: controlledEnabled });
  const isEnabled = careMode.enabled;
  const controlled = controlledEnabled !== undefined;

  if (!isEnabled && !showWhenOff) {
    return null;
  }

  const actionLabel = t(
    isEnabled ? 'careMode.quickActionTurnOff' : 'careMode.quickActionTurnOn',
  );

  return (
    <Button
      ref={ref}
      type="button"
      size="sm"
      variant={isEnabled ? 'secondary' : 'outline'}
      aria-pressed={isEnabled}
      title={actionLabel}
      data-web-shell-care-mode-quick-toggle=""
      data-care-mode-enabled={isEnabled ? 'true' : 'false'}
      className={['h-8 shrink-0 gap-1.5', className].filter(Boolean).join(' ')}
      onClick={(event) => {
        onClick?.(event);
        if (event.defaultPrevented) {
          return;
        }
        const next = !isEnabled;
        if (onChange) onChange(next);
        if (!controlled) careMode.setEnabled(next);
      }}
      {...props}
    >
      <HeartHandshakeIcon className="size-4 shrink-0" aria-hidden="true" />
      <span>
        {t(isEnabled ? 'careMode.quickLabelOn' : 'careMode.quickLabelOff')}
      </span>
    </Button>
  );
});
