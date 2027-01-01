/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createContext,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { WebShellTheme } from '../themeContext';
import {
  APPEARANCE_KEY,
  MODE_KEY,
  readAppearance,
  readMode,
  resolveMode,
  SYSTEM_DARK,
  type ModeChoice,
} from './browser-theme';
import type { Appearance, WebShellPresetId, ThemeEdits } from './presets';

const migratedKey = MODE_KEY + '-migrated';
export const APPEARANCE_CHANGE_EVENT = 'qwen-web-shell-appearance-change';

type AppearanceChange = { mode: ModeChoice } | { appearance: Appearance };

function notifyAppearanceChange(detail: AppearanceChange) {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent<AppearanceChange>(APPEARANCE_CHANGE_EVENT, { detail }),
    );
  }
}

function store(key: string, value?: string) {
  try {
    if (value === undefined) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
  } catch {
    // Keep the choice for the current page when storage is blocked.
  }
}

export function useBrowserAppearance() {
  const [mode, setMode] = useState(readMode);
  const [theme, setTheme] = useState(() => resolveMode(mode));
  const [appearance, setAppearance] = useState(readAppearance);
  useEffect(() => {
    if ((mode && mode !== 'system') || !window.matchMedia) return;
    const query = window.matchMedia(SYSTEM_DARK);
    const sync = () => setTheme(query.matches ? 'dark' : 'light');
    sync();
    query.addEventListener('change', sync);
    return () => query.removeEventListener('change', sync);
  }, [mode]);

  useEffect(() => {
    const sync = () => {
      const nextMode = readMode();
      setMode(nextMode);
      setTheme(resolveMode(nextMode));
      setAppearance(readAppearance());
    };
    const onStorage = (event: StorageEvent) => {
      if (
        event.key === APPEARANCE_KEY ||
        event.key === MODE_KEY ||
        event.key === null
      ) {
        sync();
      }
    };
    const onAppearanceChange = (event: Event) => {
      const detail = (event as CustomEvent<AppearanceChange>).detail;
      if (!detail) {
        sync();
        return;
      }
      if ('mode' in detail) {
        setMode(detail.mode);
        setTheme(resolveMode(detail.mode));
      }
      if ('appearance' in detail) setAppearance(detail.appearance);
    };
    window.addEventListener('storage', onStorage);
    window.addEventListener(APPEARANCE_CHANGE_EVENT, onAppearanceChange);
    return () => {
      window.removeEventListener('storage', onStorage);
      window.removeEventListener(APPEARANCE_CHANGE_EVENT, onAppearanceChange);
    };
  }, []);

  const initialized = useRef(mode !== undefined);
  const chooseMode = useCallback((choice: ModeChoice) => {
    initialized.current = true;
    setMode(choice);
    setTheme(resolveMode(choice));
    store(MODE_KEY, choice);
    store(migratedKey, '1');
    notifyAppearanceChange({ mode: choice });
  }, []);
  // Import the old shared choice once. Clearing the browser preference
  // must not re-import a later CLI change on reload.
  const importLegacyMode = useCallback(
    (legacy: WebShellTheme | undefined) => {
      if (initialized.current) return;
      initialized.current = true;
      try {
        if (window.localStorage.getItem(migratedKey) || readMode()) return;
      } catch {
        return;
      }
      chooseMode(legacy);
    },
    [chooseMode],
  );
  const save = useCallback((next: Appearance) => {
    setAppearance(next);
    store(APPEARANCE_KEY, JSON.stringify(next));
    notifyAppearanceChange({ appearance: next });
  }, []);
  const choosePreset = useCallback(
    (key: WebShellTheme, id: WebShellPresetId) => {
      save({ ...appearance, [key]: id });
    },
    [appearance, save],
  );
  const customize = useCallback(
    (id: WebShellPresetId, edits: ThemeEdits) => {
      const overrides = { ...appearance.overrides };
      if (Object.values(edits).some((value) => value !== undefined))
        overrides[id] = edits;
      else delete overrides[id];
      save({ ...appearance, overrides });
    },
    [appearance, save],
  );
  return useMemo(
    () => ({
      mode,
      theme,
      appearance,
      chooseMode,
      importLegacyMode,
      choosePreset,
      customize,
      setShowMobileBrandName: (showMobileBrandName: boolean) =>
        save({ ...appearance, showMobileBrandName }),
    }),
    [
      mode,
      theme,
      appearance,
      chooseMode,
      importLegacyMode,
      choosePreset,
      customize,
      save,
    ],
  );
}

export const BrowserAppearanceContext = createContext<ReturnType<
  typeof useBrowserAppearance
> | null>(null);
