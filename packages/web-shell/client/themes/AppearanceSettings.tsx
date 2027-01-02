/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useContext, useEffect, useId, useState, type ReactNode } from 'react';
import { Check, ChevronRight } from 'lucide-react';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../components/ui/select';
import { useI18n } from '../i18n';
import { useTheme, useThemePresets, usePresetId } from '../themeContext';
import { Switch } from '../components/ui/switch';
import { BrowserAppearanceContext } from './useBrowserAppearance';
import {
  accents,
  fonts,
  isColor,
  palette,
  presetIds,
  presets,
  readable,
  resolvePreset,
  type ThemeEdits,
} from './presets';
import styles from './AppearanceSettings.module.css';

function Picker({
  name,
  value,
  options,
  icon,
  onChange,
}: {
  name: string;
  value: string;
  options: string[];
  icon?: ReactNode;
  onChange: (value: string) => void;
}) {
  const { t } = useI18n();
  if (options.length === 1) return <span>{t('appearance.' + value)}</span>;
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger
        aria-label={t('appearance.' + name)}
        className="max-w-full rounded-full border-border bg-transparent font-medium dark:bg-transparent"
        data-appearance-picker={name}
      >
        {icon}
        <SelectValue />
      </SelectTrigger>
      <SelectContent position="popper">
        {options.map((option) => (
          <SelectItem key={option} value={option}>
            {t('appearance.' + option)}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

export function ThemePresetPicker() {
  const mode = useTheme();
  const id = usePresetId();
  const { onThemePresetChange } = useThemePresets();
  if (!onThemePresetChange) return null;
  return (
    <Picker
      name="theme"
      value={id}
      options={presetIds.filter((key) => presets[key].mode === mode)}
      icon={
        <span aria-hidden className={styles.sample}>
          Aa
        </span>
      }
      onChange={(next) => onThemePresetChange(mode, resolvePreset(mode, next))}
    />
  );
}

function Row({
  name,
  hint,
  children,
}: {
  name: string;
  hint?: string;
  children: ReactNode;
}) {
  const { t } = useI18n();
  return (
    <div className={styles.row} data-appearance-row={name}>
      <div>
        <div className="font-medium">{t('appearance.' + name)}</div>
        <p className="mt-1 text-muted-foreground">
          {hint ?? t('appearance.' + name + 'Hint')}
        </p>
      </div>
      {children}
    </div>
  );
}

function ColorField({
  name,
  value,
  opposite,
  onChange,
}: {
  name: 'background' | 'foreground';
  value: string;
  opposite: string;
  onChange: (color: string) => void;
}) {
  const { t } = useI18n();
  const mode = useTheme();
  const errorId = useId();
  const [draft, setDraft] = useState<string>();
  const [error, setError] = useState('');
  const clear = () => {
    setDraft(undefined);
    setError('');
  };
  useEffect(clear, [value, opposite]);
  const apply = (raw: string) => {
    const color = raw.trim().toLowerCase();
    const [bg, fg] =
      name === 'background' ? [color, opposite] : [opposite, color];
    if (!isColor(color) || !readable(mode, bg, fg)) {
      setDraft(raw);
      setError(
        t(
          !isColor(color)
            ? 'appearance.colorFormat'
            : mode === 'light'
              ? 'appearance.contrastLight'
              : 'appearance.contrastDark',
        ),
      );
      return;
    }
    clear();
    if (color !== value) onChange(color);
  };
  const label = t('appearance.' + name);
  return (
    <Row name={name}>
      <div className={styles.color}>
        <div className={styles.field}>
          <input
            type="color"
            aria-label={label}
            value={value}
            onChange={(event) => apply(event.target.value)}
          />
          <Input
            type="text"
            dir="ltr"
            spellCheck={false}
            aria-label={label + ' HEX'}
            aria-invalid={!!error}
            aria-describedby={error ? errorId : undefined}
            className="h-7 w-[9ch] rounded-full border-0 bg-transparent p-0 font-mono text-sm dark:bg-transparent"
            value={draft ?? value.toUpperCase()}
            onChange={(event) => {
              setDraft(event.target.value);
              setError('');
            }}
            onBlur={() => {
              if (draft !== undefined) apply(draft);
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === 'Enter') {
                event.preventDefault();
                apply(event.currentTarget.value);
              }
              if (event.key === 'Escape') {
                event.stopPropagation();
                clear();
              }
            }}
          />
        </div>
        {error && (
          <p
            id={errorId}
            role="alert"
            className="mt-1 text-xs text-destructive"
          >
            {error}
          </p>
        )}
      </div>
    </Row>
  );
}

export function AppearanceSettings() {
  const browser = useContext(BrowserAppearanceContext);
  const { t } = useI18n();
  const mode = useTheme();
  const id = usePresetId();
  const { careMode } = useThemePresets();
  if (!browser)
    return (
      <div className="flex items-center justify-between gap-3 px-5 py-4">
        <span>{t('appearance.theme')}</span>
        <ThemePresetPicker />
      </div>
    );
  const { appearance, chooseMode, customize } = browser;
  const edits = appearance.overrides?.[id];
  const colors = palette(id, edits);
  const adjust = (patch: ThemeEdits) => customize(id, { ...edits, ...patch });
  const choice = browser.mode ?? 'system';
  const currentLabel = browser.mode
    ? t('appearance.current')
    : t('appearance.inherited');
  return (
    <section
      className={styles.section}
      data-web-shell-appearance
      aria-label={t('appearance.title')}
    >
      <div className="flex flex-wrap items-center gap-2 pb-4">
        <h3 className="text-base font-semibold">{t('appearance.title')}</h3>
        <Badge variant="outline">{t('settings.scope.browser')}</Badge>
      </div>
      {careMode && (
        <p className="mb-3 text-muted-foreground">{t('appearance.care')}</p>
      )}
      <Row name="mode" hint={currentLabel + ' · ' + t('appearance.' + mode)}>
        <div
          className={styles.choices}
          role="group"
          aria-label={t('appearance.mode')}
        >
          {(['system', 'light', 'dark'] as const).map((key) => (
            <button
              type="button"
              key={key}
              aria-pressed={choice === key}
              onClick={() => chooseMode(key)}
            >
              <span className={styles.thumb} aria-hidden>
                {(['light', 'dark'] as const).map((side) => {
                  if (key !== 'system' && key !== side) return null;
                  const preview = resolvePreset(side, appearance[side]);
                  const sample = palette(
                    preview,
                    appearance.overrides?.[preview],
                  );
                  return (
                    <span
                      key={side}
                      className={styles.mini}
                      style={{
                        backgroundColor: sample.background,
                        color: sample.foreground,
                      }}
                    >
                      <span style={{ color: sample.accent }} />
                    </span>
                  );
                })}
                {choice === key && <Check size={14} strokeWidth={3} />}
              </span>
              {t('appearance.' + key)}
            </button>
          ))}
        </div>
      </Row>
      <Row name="theme">
        <ThemePresetPicker />
      </Row>
      <Row name="accent">
        <Picker
          name="accent"
          value={edits?.accent ?? 'default'}
          options={['default', ...Object.keys(accents)]}
          icon={
            <span
              aria-hidden
              className={styles.dot}
              style={{ backgroundColor: colors.accent }}
            />
          }
          onChange={(value) =>
            adjust({
              accent:
                value === 'default'
                  ? undefined
                  : (value as ThemeEdits['accent']),
            })
          }
        />
      </Row>
      {(['background', 'foreground'] as const).map((name) => (
        <ColorField
          key={id + name}
          name={name}
          value={colors[name]}
          opposite={
            name === 'background' ? colors.foreground : colors.background
          }
          onChange={(color) =>
            adjust({ [name]: color === presets[id][name] ? undefined : color })
          }
        />
      ))}
      <Row name="font">
        <Picker
          name="font"
          value={edits?.font ?? 'sans'}
          options={['sans', ...Object.keys(fonts)]}
          onChange={(value) =>
            adjust({
              font:
                value === 'sans' ? undefined : (value as ThemeEdits['font']),
            })
          }
        />
      </Row>
      <Row name="mobileBrandName">
        <Switch
          aria-label={t('appearance.mobileBrandName')}
          checked={appearance.showMobileBrandName !== false}
          onCheckedChange={browser.setShowMobileBrandName}
        />
      </Row>
      <details className={styles.advanced}>
        <summary>
          {t('appearance.advanced')}
          <ChevronRight size={15} aria-hidden />
        </summary>
        <div className="flex flex-wrap gap-2 pb-3">
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={!edits}
            onClick={() => customize(id, {})}
          >
            {t('appearance.reset')}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={browser.mode === undefined}
            onClick={() => chooseMode(undefined)}
          >
            {t('appearance.inherit')}
          </Button>
        </div>
      </details>
    </section>
  );
}
