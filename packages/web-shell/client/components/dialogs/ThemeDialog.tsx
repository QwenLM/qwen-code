import { useEffect, useRef, useState } from 'react';
import { dp } from './dialogStyles';
import { useI18n } from '../../i18n';
import { useListboxKeyboard } from '../../hooks/useListboxKeyboard';
import {
  WEB_SHELL_THEMES,
  useThemePresets,
  type WebShellTheme,
} from '../../themeContext';
import { resolvePreset } from '../../themes/presets';
import { ThemePresetPicker } from '../../themes/AppearanceSettings';

interface ThemeDialogProps {
  currentTheme: WebShellTheme;
  onSelect: (theme: WebShellTheme) => void;
  onClose: () => void;
}

export function ThemeDialog({
  currentTheme,
  onSelect,
  onClose,
}: ThemeDialogProps) {
  const { t } = useI18n();
  const { themePresets, onThemePresetChange } = useThemePresets();
  const themes = WEB_SHELL_THEMES.map((id) => ({
    id,
    label: t(`theme.${id}`),
    description: onThemePresetChange
      ? t('appearance.' + resolvePreset(id, themePresets?.[id]))
      : t(`theme.${id}.desc`),
  }));
  const [selectedIdx, setSelectedIdx] = useState(() => {
    const idx = themes.findIndex((theme) => theme.id === currentTheme);
    return idx >= 0 ? idx : 0;
  });
  const listRef = useRef<HTMLDivElement>(null);

  const confirm = (index: number) => {
    const theme = themes[index];
    if (!theme) return;
    onSelect(theme.id);
    onClose();
  };

  const { keyboardMode } = useListboxKeyboard({
    itemCount: themes.length,
    activeIndex: selectedIdx,
    onActiveIndexChange: setSelectedIdx,
    onConfirm: confirm,
    scope: onThemePresetChange ? listRef : undefined,
  });

  useEffect(() => {
    const el = listRef.current?.children[selectedIdx] as
      | HTMLElement
      | undefined;
    el?.scrollIntoView({ block: 'nearest' });
  }, [selectedIdx]);

  return (
    <>
      <div
        className={dp(
          'picker-list',
          'picker-list-compact',
          keyboardMode ? 'picker-keyboard-only' : undefined,
        )}
        ref={listRef}
        role="listbox"
        aria-label={t('theme.title')}
        tabIndex={0}
        aria-activedescendant={
          themes.length > 0 ? `theme-opt-${selectedIdx}` : undefined
        }
        data-web-shell-theme-dialog
      >
        {themes.map((theme, index) => {
          const selected = theme.id === currentTheme;
          return (
            <div
              key={theme.id}
              id={`theme-opt-${index}`}
              role="option"
              aria-selected={selected}
              className={dp(
                'picker-item',
                'picker-session-item',
                index === selectedIdx ? 'selected' : undefined,
                selected ? 'dialog-current' : undefined,
              )}
              data-web-shell-theme-option
              data-theme-id={theme.id}
              onClick={() => confirm(index)}
              onMouseMove={() => setSelectedIdx(index)}
            >
              <div className={dp('picker-item-row')}>
                <span className={dp('picker-item-title')}>{theme.label}</span>
              </div>
              <div className={dp('picker-item-meta')}>{theme.description}</div>
            </div>
          );
        })}
      </div>
      {onThemePresetChange && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border px-4 py-3 font-sans">
          <span>{t('appearance.theme')}</span>
          <ThemePresetPicker />
        </div>
      )}
    </>
  );
}
