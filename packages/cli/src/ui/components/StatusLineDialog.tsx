/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Box, Text } from 'ink';
import type { Config } from '@qwen-code/qwen-code-core';
import type { LoadedSettings } from '../../config/settings.js';
import type { UseHistoryManagerReturn } from '../hooks/useHistoryManager.js';
import { useKeypress } from '../hooks/useKeypress.js';
import { theme } from '../semantic-colors.js';
import { MessageType, type HistoryItemWithoutId } from '../types.js';
import { MultiSelect } from './shared/MultiSelect.js';
import type { StatusLinePresetConfig } from '../statusLinePresets.js';
import {
  buildInitialSelectedKeys,
  buildConfigFromKeys,
  getEffectiveStatusLineScope,
  STATUS_LINE_OPTIONS,
  STATUS_LINE_DIALOG_FIXED_ROWS,
  STATUS_LINE_DIALOG_SEARCH_ROWS,
  STATUS_LINE_DIALOG_MIN_ITEMS,
  STATUS_LINE_DIALOG_MAX_ITEMS,
} from '../status-line-model.js';

interface StatusLineDialogProps {
  settings: LoadedSettings;
  config: Config;
  addItem: UseHistoryManagerReturn['addItem'];
  onSaved?: (config: StatusLinePresetConfig) => void;
  onPreviewChange?: (config: StatusLinePresetConfig | undefined) => void;
  onClose: () => void;
  availableTerminalHeight?: number;
}

export function StatusLineDialog({
  settings,
  config,
  addItem,
  onSaved,
  onPreviewChange,
  onClose,
  availableTerminalHeight,
}: StatusLineDialogProps): React.JSX.Element {
  const [query, setQuery] = useState('');
  const [selectedKeys, setSelectedKeys] = useState<string[]>(() =>
    buildInitialSelectedKeys(settings),
  );

  const terminalHeight = availableTerminalHeight ?? 18;
  const hasFullLayout =
    terminalHeight >=
    STATUS_LINE_DIALOG_FIXED_ROWS + STATUS_LINE_DIALOG_MIN_ITEMS;
  const hasSearch =
    terminalHeight >=
    STATUS_LINE_DIALOG_SEARCH_ROWS + STATUS_LINE_DIALOG_MIN_ITEMS;

  const filteredOptions = useMemo(() => {
    const normalizedQuery = query.trim().toLowerCase();
    if (!hasSearch || !normalizedQuery) {
      return STATUS_LINE_OPTIONS;
    }
    return STATUS_LINE_OPTIONS.filter(
      ({ key, label, separator }) =>
        !separator && `${label} ${key}`.toLowerCase().includes(normalizedQuery),
    );
  }, [hasSearch, query]);

  const presetConfig = useMemo(
    () => buildConfigFromKeys(selectedKeys, settings),
    [selectedKeys, settings],
  );

  useEffect(() => {
    onPreviewChange?.(presetConfig);
  }, [onPreviewChange, presetConfig]);
  useEffect(() => () => onPreviewChange?.(undefined), [onPreviewChange]);

  const handleConfirm = useCallback(() => {
    const effectiveScope = getEffectiveStatusLineScope(settings);
    const savedConfig = presetConfig;
    settings.setValue(effectiveScope, 'ui.statusLine', savedConfig);
    onSaved?.(savedConfig);
    const feedbackItem: HistoryItemWithoutId & Record<string, unknown> = {
      type: MessageType.INFO,
      text: `Status line preset saved to ${effectiveScope.toLowerCase()} settings.`,
    };
    addItem(feedbackItem, Date.now());
    config.getChatRecordingService?.()?.recordSlashCommand({
      phase: 'result',
      rawCommand: '/statusline',
      outputHistoryItems: [feedbackItem],
    });
    onClose();
  }, [addItem, config, onClose, onSaved, presetConfig, settings]);

  useKeypress(
    (key) => {
      if (key.name === 'escape') {
        if (hasSearch && query) {
          setQuery('');
          return;
        }
        onClose();
        return;
      }

      if (hasSearch && (key.name === 'backspace' || key.name === 'delete')) {
        setQuery((current) => current.slice(0, -1));
        return;
      }

      if (
        key.name === 'j' ||
        key.name === 'k' ||
        key.name === 'up' ||
        key.name === 'down' ||
        key.name === 'return'
      ) {
        return;
      }

      if (
        hasSearch &&
        !key.ctrl &&
        !key.meta &&
        key.sequence.length === 1 &&
        key.sequence >= '!' &&
        key.sequence <= '~'
      ) {
        setQuery((current) => `${current}${key.sequence}`);
      }
    },
    { isActive: true },
  );

  const maxItemsToShow = Math.max(
    1,
    Math.min(
      STATUS_LINE_DIALOG_MAX_ITEMS,
      hasFullLayout
        ? terminalHeight - STATUS_LINE_DIALOG_FIXED_ROWS
        : terminalHeight - (hasSearch ? STATUS_LINE_DIALOG_SEARCH_ROWS : 0),
    ),
  );

  return (
    <Box
      borderStyle={hasFullLayout ? 'round' : undefined}
      borderColor={theme.border.default}
      flexDirection="column"
      paddingX={1}
      paddingY={0}
      width="100%"
    >
      {hasFullLayout && (
        <Box
          flexDirection="row"
          justifyContent="space-between"
          width="100%"
          height={1}
          overflow="hidden"
        >
          <Box flexShrink={1}>
            <Text bold wrap="truncate">
              Configure Status Line
            </Text>
          </Box>
          <Box flexShrink={0} marginLeft={1}>
            <Text color={theme.ui.comment} wrap="truncate">
              {`${selectedKeys.length} active`}
            </Text>
          </Box>
        </Box>
      )}

      {hasSearch && (
        <Box marginBottom={hasFullLayout ? 1 : 0} height={1} overflow="hidden">
          <Text
            color={query ? theme.text.primary : theme.ui.comment}
            wrap="truncate"
          >
            {query ? (
              <>
                <Text color={theme.text.accent}>{'/ '}</Text>
                {query}
                <Text color={theme.text.accent}>▌</Text>
              </>
            ) : (
              '/ Search status items…'
            )}
          </Text>
        </Box>
      )}

      <Box flexDirection="column">
        {filteredOptions.length > 0 ? (
          <MultiSelect
            items={filteredOptions}
            selectedKeys={selectedKeys}
            onSelectedKeysChange={setSelectedKeys}
            onConfirm={handleConfirm}
            showNumbers={false}
            checkedText="[x]"
            showActiveMarker
            truncateLabels
            highlightStyle="palette"
            maxItemsToShow={maxItemsToShow}
          />
        ) : (
          <Text color={theme.text.secondary} wrap="truncate">
            No preset items match.
          </Text>
        )}
      </Box>

      {hasFullLayout && (
        <Box marginTop={1}>
          <Text color={theme.ui.comment} wrap="truncate">
            ↑↓ navigate · Space toggle · Enter save · Esc close
          </Text>
        </Box>
      )}
    </Box>
  );
}
