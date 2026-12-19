/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as React from 'react';
import { ALargeSmallIcon } from 'lucide-react';
import { cn } from '@/lib/utils';
import { CARE_MODE_MIN_FONT_SCALE } from '../care-mode/care-mode';
import { useI18n } from '../i18n';
import {
  cycleFontScalePreference,
  formatFontScalePercent,
  type FontScalePreference,
} from './font-scale';
import { useFontScale } from './useFontScale';

export interface FontSizeQuickSwitcherProps {
  /** Compact single-button cycler for collapsed or narrow sidebars. */
  compact?: boolean;
  /** Render a leading label beside the A-/A+ controls (for wide footers & sheets). */
  showLabel?: boolean;
  /** Render as a borderless popover menu row aligned with surrounding icon+label items. */
  menuRow?: boolean;
  /** Optional button class used in compact mode to match surrounding icon buttons. */
  buttonClassName?: string;
  className?: string;
}

const COARSE_TOUCH_FLOOR =
  '[@media(hover:none)_and_(pointer:coarse)]:min-h-9 [@media(hover:none)_and_(pointer:coarse)]:min-w-9';

const COMPACT_BUTTON_CLASS = `inline-flex size-7 items-center justify-center rounded-md text-xs font-semibold text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:outline-2 focus-visible:outline-sidebar-ring ${COARSE_TOUCH_FLOOR}`;

const OPTION_LABEL_KEYS: Record<FontScalePreference, string> = {
  system: 'fontScale.option.system',
  standard: 'fontScale.option.standard',
  large: 'fontScale.option.large',
  xlarge: 'fontScale.option.xlarge',
  xxlarge: 'fontScale.option.xxlarge',
};

export const FontSizeQuickSwitcher = React.forwardRef<
  HTMLDivElement,
  FontSizeQuickSwitcherProps
>(function FontSizeQuickSwitcher(
  {
    compact = false,
    showLabel = false,
    menuRow = false,
    buttonClassName,
    className,
  },
  ref,
) {
  const { t } = useI18n();
  const {
    preference,
    scale,
    careModeActive,
    step,
    cycle,
    canDecrease,
    canIncrease,
  } = useFontScale();

  const percent = formatFontScalePercent(scale);
  const currentLabel = t(OPTION_LABEL_KEYS[preference]);

  if (compact) {
    const nextPref = cycleFontScalePreference(
      preference,
      scale,
      careModeActive ? CARE_MODE_MIN_FONT_SCALE : undefined,
    );
    const nextLabel = t(OPTION_LABEL_KEYS[nextPref]);
    const cycleLabel = t('fontScale.quick.cycle', {
      label: currentLabel,
      percent,
      next: nextLabel,
    });
    return (
      <div
        ref={ref}
        data-web-shell-font-scale-switcher="compact"
        className={cn('inline-flex shrink-0 items-center', className)}
      >
        <button
          type="button"
          className={cn(COMPACT_BUTTON_CLASS, buttonClassName)}
          title={cycleLabel}
          aria-label={cycleLabel}
          onClick={cycle}
        >
          <span
            aria-hidden="true"
            className="text-[12px] font-semibold leading-none"
          >
            Aa
          </span>
        </button>
      </div>
    );
  }

  const currentStatusLabel = t('fontScale.quick.current', {
    label: currentLabel,
    percent,
  });

  return (
    <div
      ref={ref}
      role="group"
      aria-label={t('fontScale.quick.label')}
      data-web-shell-font-scale-switcher="full"
      className={cn(
        'flex min-w-0 items-center',
        menuRow
          ? 'min-h-9 w-full gap-2 rounded-md px-2 py-1 text-foreground'
          : cn(
              'gap-1.5',
              showLabel &&
                'w-full justify-between rounded-lg border border-sidebar-border/70 bg-sidebar-accent/30 px-2.5 py-1.5',
            ),
        className,
      )}
    >
      {menuRow ? (
        <>
          <ALargeSmallIcon
            size={16}
            strokeWidth={1.2}
            aria-hidden="true"
            className="shrink-0"
          />
          <span className="min-w-0 flex-1 truncate text-start">
            {t('fontScale.quick.label')}
          </span>
        </>
      ) : (
        showLabel && (
          <span
            className="min-w-0 truncate font-medium text-sidebar-foreground"
            style={{ fontSize: 'var(--web-shell-text-xs, 12px)' }}
          >
            {t('fontScale.quick.label')}
          </span>
        )
      )}
      <div className="inline-flex shrink-0 items-center rounded-md border border-sidebar-border bg-background/80 p-0.5">
        <button
          type="button"
          data-web-shell-font-scale-decrease
          aria-label={t('fontScale.quick.decrease')}
          title={t('fontScale.quick.decrease')}
          disabled={!canDecrease}
          onClick={() => step(-1)}
          className="inline-flex min-h-7 min-w-7 items-center justify-center rounded px-1.5 py-0.5 text-xs font-semibold leading-none text-foreground transition-colors hover:bg-muted focus-visible:outline-2 focus-visible:outline-sidebar-ring disabled:cursor-not-allowed disabled:opacity-40 [@media(hover:none)_and_(pointer:coarse)]:min-h-9 [@media(hover:none)_and_(pointer:coarse)]:min-w-9"
        >
          A-
        </button>
        <span
          data-web-shell-font-scale-value
          aria-live="polite"
          aria-label={currentStatusLabel}
          title={currentStatusLabel}
          className="min-w-[3.5ch] px-1.5 text-center text-xs font-medium leading-none text-muted-foreground tabular-nums select-none"
        >
          {percent}
        </span>
        <button
          type="button"
          data-web-shell-font-scale-increase
          aria-label={t('fontScale.quick.increase')}
          title={t('fontScale.quick.increase')}
          disabled={!canIncrease}
          onClick={() => step(1)}
          className="inline-flex min-h-7 min-w-7 items-center justify-center rounded px-1.5 py-0.5 text-xs font-semibold leading-none text-foreground transition-colors hover:bg-muted focus-visible:outline-2 focus-visible:outline-sidebar-ring disabled:cursor-not-allowed disabled:opacity-40 [@media(hover:none)_and_(pointer:coarse)]:min-h-9 [@media(hover:none)_and_(pointer:coarse)]:min-w-9"
        >
          A+
        </button>
      </div>
    </div>
  );
});
