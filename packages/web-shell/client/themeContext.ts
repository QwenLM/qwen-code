import {
  createContext,
  createElement,
  useContext,
  useMemo,
  type ReactNode,
} from 'react';
import {
  resolvePreset,
  type ThemeEdits,
  type WebShellPresetId,
  type WebShellThemePresets,
} from './themes/presets';

export const WebShellThemeId = {
  Dark: 'dark',
  Light: 'light',
} as const;

export type WebShellTheme =
  (typeof WebShellThemeId)[keyof typeof WebShellThemeId];

export const WEB_SHELL_THEMES: readonly WebShellTheme[] = [
  WebShellThemeId.Dark,
  WebShellThemeId.Light,
];

const ThemeContext = createContext<WebShellTheme>(WebShellThemeId.Dark);

export interface ThemePresetOptions {
  themePresets?: WebShellThemePresets;
  onThemePresetChange?: (mode: WebShellTheme, id: WebShellPresetId) => void;
}

interface PresetContextValue extends ThemePresetOptions {
  careMode?: boolean;
  edits?: ThemeEdits;
}

const PresetContext = createContext<PresetContextValue>({});

export function ThemeProvider({
  value,
  children,
  themePresets,
  onThemePresetChange,
  careMode,
  edits,
}: PresetContextValue & { value: WebShellTheme; children: ReactNode }) {
  const options = useMemo(
    () => ({ themePresets, onThemePresetChange, careMode, edits }),
    [themePresets, onThemePresetChange, careMode, edits],
  );
  return createElement(
    ThemeContext.Provider,
    { value },
    createElement(PresetContext.Provider, { value: options }, children),
  );
}

export function useThemePresets() {
  return useContext(PresetContext);
}

export function usePresetId() {
  const mode = useTheme();
  return resolvePreset(mode, useThemePresets().themePresets?.[mode]);
}

export function useTheme(): WebShellTheme {
  return useContext(ThemeContext);
}

export const THEME_SETTING_KEY = 'ui.theme';
export const LANGUAGE_SETTING_KEY = 'general.language';

export function themeSettingToWebShellTheme(
  value: unknown,
  fallback?: WebShellTheme,
): WebShellTheme | undefined {
  if (value === WebShellThemeId.Light || value === 'Qwen Light')
    return WebShellThemeId.Light;
  if (value === WebShellThemeId.Dark || value === 'Qwen Dark')
    return WebShellThemeId.Dark;
  return fallback;
}

export function webShellThemeToSettingValue(theme: WebShellTheme): string {
  return theme === WebShellThemeId.Light ? 'Qwen Light' : 'Qwen Dark';
}
