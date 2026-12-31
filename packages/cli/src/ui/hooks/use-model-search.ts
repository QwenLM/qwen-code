/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback } from 'react';
import { t } from '../../i18n/index.js';
import type { Key } from './useKeypress.js';
import { useStateAndRef } from './useStateAndRef.js';
import {
  isDeletionKey,
  isPrintableSearchChar,
  removeLastGrapheme,
} from './useSessionSearchInput.js';

export function useModelSearch(placeholder?: string) {
  const [searchQuery, liveQuery, setQuery] = useStateAndRef<string | null>(
    null,
  );
  const searching = searchQuery !== null;
  const query = searchQuery?.toLowerCase();
  const matches = useCallback(
    (id: string, label: string, provider: string) =>
      !query ||
      [id, label, provider].some((field) =>
        field.toLowerCase().includes(query),
      ),
    [query],
  );

  const enterSearch = useCallback(() => {
    if (liveQuery.current === null) setQuery('');
  }, [liveQuery, setQuery]);

  function exitSearch() {
    if (liveQuery.current === null) return false;
    setQuery(null);
    return true;
  }

  function handleKey(key: Key) {
    const current = liveQuery.current;
    if (current === null) {
      if (key.sequence === '/' && isPrintableSearchChar(key)) setQuery('');
    } else if (isDeletionKey(key)) {
      setQuery(removeLastGrapheme(current));
    } else if (key.ctrl && (key.name === 'u' || key.name === 'l')) {
      setQuery('');
    } else if (isPrintableSearchChar(key)) {
      setQuery(current + key.sequence);
    }
  }

  // A burst like "/2" can reach both handlers before the next render.
  // Only navigate or select rows that reflect the latest query.
  function ignoreListKey(key: Key) {
    return (
      liveQuery.current !== searchQuery ||
      (searching && isPrintableSearchChar(key))
    );
  }

  function hint(count: number) {
    return searching
      ? `/ ${searchQuery}▌ (${count})`
      : `/ ${placeholder ?? t('Search models…')}`;
  }

  const footer = searching
    ? t('↑↓ to navigate · Enter to select · Esc to go back')
    : t('Enter to select, ↑↓ to navigate, Esc to close');
  return {
    searchQuery,
    searching,
    matches,
    handleKey,
    enterSearch,
    exitSearch,
    ignoreListKey,
    hint,
    footer,
  };
}
