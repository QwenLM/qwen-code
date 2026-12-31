/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as React from 'react';
import { cn } from '@/lib/utils';
import { Badge } from '../components/ui/badge';
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldTitle,
} from '../components/ui/field';
import { useI18n } from '../i18n';
import {
  FIXED_FONT_SCALE_VALUES,
  FONT_SCALE_PREFERENCES,
  formatFontScalePercent,
  getFontScaleCssVars,
  type FontScalePreference,
} from './font-scale';
import { useFontScale } from './useFontScale';

export interface FontSizeSettingsControlProps {
  className?: string;
}

const OPTION_LABEL_KEYS: Record<FontScalePreference, string> = {
  system: 'fontScale.option.system',
  standard: 'fontScale.option.standard',
  large: 'fontScale.option.large',
  xlarge: 'fontScale.option.xlarge',
  xxlarge: 'fontScale.option.xxlarge',
};

export const FontSizeSettingsControl = React.forwardRef<
  HTMLDivElement,
  FontSizeSettingsControlProps
>(function FontSizeSettingsControl({ className }, ref) {
  const { t, isRtl } = useI18n();
  const { preference, scale, standalone, setPreference } = useFontScale();
  const previewVars = React.useMemo(
    () => getFontScaleCssVars(scale) as React.CSSProperties,
    [scale],
  );
  const currentPercent = formatFontScalePercent(scale);

  const optionRefs = React.useRef<Array<HTMLButtonElement | null>>([]);
  const handleRadioKeyDown = React.useCallback(
    (index: number, event: React.KeyboardEvent<HTMLButtonElement>) => {
      if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) {
        return;
      }
      const nextKey = isRtl ? 'ArrowLeft' : 'ArrowRight';
      const prevKey = isRtl ? 'ArrowRight' : 'ArrowLeft';
      let delta = 0;
      if (event.key === nextKey || event.key === 'ArrowDown') {
        delta = 1;
      } else if (event.key === prevKey || event.key === 'ArrowUp') {
        delta = -1;
      } else {
        return;
      }
      event.preventDefault();
      const nextIndex =
        (index + delta + FONT_SCALE_PREFERENCES.length) %
        FONT_SCALE_PREFERENCES.length;
      const nextOption = FONT_SCALE_PREFERENCES[nextIndex]!;
      setPreference(nextOption);
      optionRefs.current[nextIndex]?.focus();
    },
    [isRtl, setPreference],
  );

  return (
    <div
      ref={ref}
      data-web-shell-font-scale-settings
      className={cn('px-5 py-4 max-md:px-4 max-md:py-3.5', className)}
    >
      <Field orientation="vertical" className="gap-4">
        <FieldContent className="min-w-0">
          <FieldTitle>
            <span>{t('settings.label.ui.fontSize')}</span>
            <Badge variant="outline">{t('settings.scope.browser')}</Badge>
          </FieldTitle>
          <FieldDescription className="max-w-3xl">
            {t('settings.description.ui.fontSize')}
          </FieldDescription>
        </FieldContent>

        <div
          role="radiogroup"
          aria-label={t('fontScale.groupLabel')}
          className="grid grid-cols-5 gap-2 max-sm:grid-cols-2"
        >
          {FONT_SCALE_PREFERENCES.map((option, index) => {
            const selected = preference === option;
            const detail =
              option === 'system'
                ? selected
                  ? currentPercent
                  : t('fontScale.option.system.detail')
                : formatFontScalePercent(FIXED_FONT_SCALE_VALUES[option]);
            return (
              <button
                key={option}
                ref={(el) => {
                  optionRefs.current[index] = el;
                }}
                type="button"
                role="radio"
                aria-checked={selected}
                tabIndex={selected ? 0 : -1}
                data-web-shell-font-scale-option={option}
                onClick={() => setPreference(option)}
                onKeyDown={(event) => handleRadioKeyDown(index, event)}
                className={cn(
                  'flex min-h-11 flex-col items-center justify-center gap-0.5 rounded-lg border px-2.5 py-2 text-center transition-colors outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50',
                  selected
                    ? 'border-primary bg-primary/10 text-foreground font-medium'
                    : 'border-border bg-background text-muted-foreground hover:bg-muted hover:text-foreground',
                )}
              >
                <span className="text-sm leading-snug">
                  {t(OPTION_LABEL_KEYS[option])}
                </span>
                <span className="text-xs leading-tight opacity-80 tabular-nums">
                  {detail}
                </span>
              </button>
            );
          })}
        </div>

        {!standalone && preference === 'system' && (
          <p
            data-web-shell-font-scale-embedded-hint
            className="text-xs leading-relaxed text-muted-foreground"
          >
            {t('fontScale.embeddedSystemHint')}
          </p>
        )}

        <div
          data-web-shell-font-scale-preview
          data-web-shell-font-scale={preference}
          style={previewVars}
          className="rounded-xl border border-border bg-muted/40 p-4"
        >
          <div className="mb-2 flex items-center justify-between gap-2">
            <span
              className="font-medium text-muted-foreground"
              style={{ fontSize: 'var(--web-shell-text-xs, 12px)' }}
            >
              {t('fontScale.preview.label')}
            </span>
            <span
              data-web-shell-font-scale-preview-percent
              className="rounded-full border border-border bg-background px-2 py-0.5 font-medium text-foreground tabular-nums"
              style={{ fontSize: 'var(--web-shell-text-xs, 12px)' }}
            >
              {currentPercent}
            </span>
          </div>
          <div
            data-web-shell-font-scale-preview-heading
            className="mb-1.5 font-semibold text-foreground"
            style={{
              fontSize: 'calc(var(--web-shell-text-base, 14px) * 1.25)',
              lineHeight: '1.35',
            }}
          >
            {t('fontScale.preview.heading')}
          </div>
          <p
            data-web-shell-font-scale-preview-body
            className="mb-2 text-foreground"
            style={{
              fontSize: 'var(--web-shell-text-base, 14px)',
              lineHeight: 'var(--web-shell-leading-body, 1.6)',
            }}
          >
            {t('fontScale.preview.body')}
          </p>
          <div
            data-web-shell-font-scale-preview-meta
            className="text-muted-foreground"
            style={{ fontSize: 'var(--web-shell-text-xs, 12px)' }}
          >
            {t('fontScale.preview.meta')}
          </div>
        </div>
      </Field>
    </div>
  );
});
