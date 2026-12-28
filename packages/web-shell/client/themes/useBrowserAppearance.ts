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
    const sync = (event: StorageEvent) => {
      if (event.key === APPEARANCE_KEY || event.key === null)
        setAppearance(readAppearance());
    };
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, []);

  const initialized = useRef(mode !== undefined);
  const chooseMode = useCallback((choice: ModeChoice) => {
    initialized.current = true;
    setMode(choice);
    setTheme(resolveMode(choice));
    store(MODE_KEY, choice);
    store(migratedKey, '1');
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
