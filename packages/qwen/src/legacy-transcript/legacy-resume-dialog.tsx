/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useMemo, useState } from 'react';
import {
  Box,
  Text,
  theme,
  useKeypress,
  useTerminalSize,
  useUIActions,
  type Key,
} from '@qwen-code/cli/ui';
import {
  filterMergedSessions,
  materializeCatalogItem,
  type MergedSessionCatalogItem,
} from './index.js';

export interface LegacyResumeDialogProps {
  readonly items: readonly MergedSessionCatalogItem[];
  readonly cwd: string;
  readonly onClose: () => void;
}

function formatRelativeTime(mtimeMs: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - mtimeMs) / 1000));
  if (diffSec < 60) return 'just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 30) return `${diffDay}d ago`;
  return new Date(mtimeMs).toISOString().slice(0, 10);
}

export function LegacyResumeDialog({
  items,
  cwd,
  onClose,
}: LegacyResumeDialogProps) {
  const uiActions = useUIActions();
  const { rows } = useTerminalSize();
  const [query, setQuery] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const filtered = useMemo(
    () => filterMergedSessions(items, query),
    [items, query],
  );

  const clampedIndex =
    filtered.length === 0 ? 0 : Math.min(selectedIndex, filtered.length - 1);

  const maxVisible = Math.max(5, Math.min(12, Math.floor((rows - 10) / 2)));
  const scrollOffset =
    clampedIndex >= maxVisible ? clampedIndex - maxVisible + 1 : 0;
  const visibleItems = filtered.slice(scrollOffset, scrollOffset + maxVisible);

  const handleSelect = (item: MergedSessionCatalogItem | undefined) => {
    if (!item) return;
    setErrorMessage(null);
    try {
      if (item.source === 'legacy') {
        const ok = materializeCatalogItem(item, cwd);
        if (!ok) {
          setErrorMessage(
            `Unable to migrate legacy session ${item.sessionId.slice(0, 8)} (empty or unsupported).`,
          );
          return;
        }
      }
      onClose();
      uiActions.openSessionBrowser({ resumeTarget: item.sessionId });
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : 'Failed to migrate legacy session',
      );
    }
  };

  useKeypress(
    (key: Key) => {
      if (key.name === 'escape' || (key.ctrl && key.name === 'c')) {
        onClose();
        return true;
      }
      if (key.name === 'return' || key.name === 'enter') {
        handleSelect(filtered[clampedIndex]);
        return true;
      }
      if (key.name === 'up' || (key.ctrl && key.name === 'p')) {
        setSelectedIndex((prev) =>
          filtered.length === 0 ? 0 : Math.max(0, prev - 1),
        );
        return true;
      }
      if (key.name === 'down' || (key.ctrl && key.name === 'n')) {
        setSelectedIndex((prev) =>
          filtered.length === 0 ? 0 : Math.min(filtered.length - 1, prev + 1),
        );
        return true;
      }
      if (key.name === 'backspace' || key.name === 'delete') {
        setQuery((prev) => prev.slice(0, -1));
        setSelectedIndex(0);
        return true;
      }
      if (key.ctrl && key.name === 'u') {
        setQuery('');
        setSelectedIndex(0);
        return true;
      }
      if (key.insertable && key.sequence && !key.ctrl && !key.cmd && !key.alt) {
        setQuery((prev) => prev + key.sequence);
        setSelectedIndex(0);
        return true;
      }
      return false;
    },
    { isActive: true },
  );

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={theme.border.default}
      paddingX={1}
      paddingY={0}
    >
      <Box justifyContent="space-between" marginBottom={1}>
        <Text bold color={theme.text.primary}>
          Resume Session ({filtered.length}/{items.length})
        </Text>
        <Text color={theme.text.secondary}>
          ↑/↓ navigate · Enter resume · Esc cancel
        </Text>
      </Box>

      <Box marginBottom={1}>
        <Text color={theme.text.accent}>Search: </Text>
        <Text color={theme.text.primary}>
          {query || <Text color={theme.text.secondary}>Type to filter…</Text>}
        </Text>
      </Box>

      {errorMessage && (
        <Box marginBottom={1}>
          <Text color={theme.status.error}>{errorMessage}</Text>
        </Box>
      )}

      {visibleItems.length === 0 ? (
        <Box paddingY={1}>
          <Text color={theme.text.secondary}>
            {items.length === 0
              ? 'No resumable sessions found for this project.'
              : 'No sessions match your search.'}
          </Text>
        </Box>
      ) : (
        <Box flexDirection="column">
          {visibleItems.map((item, idx) => {
            const absIdx = scrollOffset + idx;
            const isSelected = absIdx === clampedIndex;
            const metaParts = [
              formatRelativeTime(item.mtimeMs),
              ...(item.gitBranch ? [item.gitBranch] : []),
              item.sessionId.slice(0, 8),
            ];
            return (
              <Box key={item.sessionId} flexDirection="column" marginBottom={0}>
                <Box>
                  <Text
                    bold={isSelected}
                    color={isSelected ? theme.text.accent : theme.text.primary}
                  >
                    {isSelected ? '❯ ' : '  '}
                    {item.displayName}
                  </Text>
                  {item.source === 'legacy' && (
                    <Text color={theme.status.warning}> [legacy]</Text>
                  )}
                </Box>
                <Box paddingLeft={2}>
                  <Text color={theme.text.secondary}>
                    {metaParts.join(' · ')}
                  </Text>
                </Box>
              </Box>
            );
          })}
        </Box>
      )}
    </Box>
  );
}
