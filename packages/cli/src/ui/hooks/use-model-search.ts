/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useState } from 'react';
import { t } from '../../i18n/index.js';
import type { Key } from './useKeypress.js';
import { useSessionSearchInput } from './useSessionSearchInput.js';

export function useModelSearch() {
  const [searching, setSearching] = useState(false);
  const { searchQuery, handleSearchKey } = useSessionSearchInput({
    onExitToList: () => setSearching(false),
  });
  const query = searchQuery.toLowerCase();
  const matches = useCallback(
    (id: string, label: string, provider: string) =>
      !query ||
      [id, label, provider].some((field) =>
        field.toLowerCase().includes(query),
      ),
    [query],
  );

  function handleKey(key: Key) {
    if (searching) {
      if (key.name === 'escape') setSearching(false);
      handleSearchKey(key);
    } else if (key.sequence === '/' && !key.ctrl && !key.meta) {
      setSearching(true);
    }
  }

  function hint(count: number) {
    return searching
      ? `${t('Search:')} ${searchQuery}▌ (${count})`
      : t('Press / to search');
  }

  const footer = searching
    ? t('↑↓ to navigate · Enter to select · Esc to go back')
    : t('Enter to select, ↑↓ to navigate, Esc to close');
  return { searching, matches, handleKey, hint, footer };
}
