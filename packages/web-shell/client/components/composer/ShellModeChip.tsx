import { XIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '../ui/tooltip';
import styles from './ShellModeChip.module.css';

export interface ShellModeChipProps {
  cwd?: string;
  disabled?: boolean;
  mobile?: boolean;
  showExitHint?: boolean;
  onExit: () => void;
  onFocusChange?: (focused: boolean) => void;
}

export function ShellModeChip({
  cwd,
  disabled,
  mobile,
  showExitHint,
  onExit,
  onFocusChange,
}: ShellModeChipProps) {
  const { t } = useI18n();
  const label = t('composerAdd.shell.chipLabel');
  const exitLabel = t('composerAdd.shell.exitLabel');
  const exitHint = t('composerAdd.shell.exitHint');
  const tooltip = (
    <div className={styles.tooltipBody}>
      <span className={styles.tooltipLine}>
        {t('composerAdd.shell.description')}
      </span>
      {cwd ? (
        <span className={styles.tooltipLine}>
          <span className={styles.tooltipCwd}>
            {t('composerAdd.shell.cwd', { cwd })}
          </span>
        </span>
      ) : null}
      <span className={styles.tooltipLine}>{exitHint}</span>
    </div>
  );
  return (
    <div
      className={styles.wrapper}
      data-web-shell-shell-mode-chip
      data-web-shell-shell-mode-chip-mobile={mobile ? '' : undefined}
    >
      <TooltipProvider delayDuration={300}>
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              className={styles.chip}
              data-mobile={mobile ? '' : undefined}
              data-web-shell-shell-mode-exit
              aria-disabled={disabled || undefined}
              aria-label={`${label}: ${exitLabel}`}
              title={cwd ? `${exitLabel} · ${cwd}` : exitLabel}
              onFocus={() => onFocusChange?.(true)}
              onBlur={() => onFocusChange?.(false)}
              onKeyDown={(event) => {
                if (event.key !== 'Escape') return;
                event.preventDefault();
                event.stopPropagation();
                if (!disabled) onExit();
              }}
              onClick={(event) => {
                event.stopPropagation();
                if (disabled) return;
                onExit();
              }}
            >
              <span className={styles.bang} aria-hidden="true">
                !
              </span>
              <span className={styles.label}>{label}</span>
              <span className={styles.close} aria-hidden="true">
                <XIcon size={11} strokeWidth={2.4} />
              </span>
            </button>
          </TooltipTrigger>
          <TooltipContent side="top">{tooltip}</TooltipContent>
        </Tooltip>
      </TooltipProvider>
      {showExitHint ? (
        <span className={styles.hint} aria-hidden="true">
          {exitHint}
        </span>
      ) : null}
    </div>
  );
}
