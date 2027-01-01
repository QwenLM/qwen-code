/* eslint-disable react/no-unknown-property */
/** @jsxImportSource @opentui/react */
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { useKeyboard, useTerminalDimensions } from '@opentui/react';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type { LoadedSettings } from '../../config/settings.js';
import type { UseHistoryManagerReturn } from '../hooks/useHistoryManager.js';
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
import type { StatusLinePresetConfig } from '../statusLinePresets.js';
import { MessageType, type HistoryItemWithoutId } from '../types.js';
import { truncateToWidth } from '../utils/textUtils.js';
import {
  DialogFrame,
  DialogSelect,
  dialogAreaWidth,
  dialogContentWidth,
  useDialogSelect,
} from './dialogs-shared.js';
import { toOriginalKey } from './key-map.js';
import { C } from './theme.js';

export function OpenTuiStatusLineDialog({
  config,
  settings,
  addItem,
  onClose,
  onPreviewChange,
  availableTerminalHeight = 18,
}: {
  config: Config;
  settings: LoadedSettings;
  addItem: UseHistoryManagerReturn['addItem'];
  onClose: () => void;
  onPreviewChange?: (config: StatusLinePresetConfig | undefined) => void;
  availableTerminalHeight?: number;
}) {
  const { width } = useTerminalDimensions();
  const full =
    availableTerminalHeight >=
    STATUS_LINE_DIALOG_FIXED_ROWS + STATUS_LINE_DIALOG_MIN_ITEMS;
  const hasSearch =
    availableTerminalHeight >=
    STATUS_LINE_DIALOG_SEARCH_ROWS + STATUS_LINE_DIALOG_MIN_ITEMS;
  const budget = Math.max(
    0,
    full ? dialogContentWidth(width) : dialogAreaWidth(width) - 2,
  );
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState(() =>
    buildInitialSelectedKeys(settings),
  );
  const selectedRef = useRef(selected);
  const items = useMemo(() => {
    const search = query.trim().toLowerCase();
    return !hasSearch || !search
      ? STATUS_LINE_OPTIONS
      : STATUS_LINE_OPTIONS.filter(
          (item) =>
            !item.separator &&
            `${item.label} ${item.key}`.toLowerCase().includes(search),
        );
  }, [query, hasSearch]);
  const preset = useMemo(
    () => buildConfigFromKeys(selected, settings),
    [selected, settings],
  );
  useEffect(() => {
    onPreviewChange?.(preset);
  }, [onPreviewChange, preset]);
  useEffect(() => () => onPreviewChange?.(undefined), [onPreviewChange]);
  const maxItemsToShow = Math.max(
    1,
    Math.min(
      STATUS_LINE_DIALOG_MAX_ITEMS,
      full
        ? availableTerminalHeight - STATUS_LINE_DIALOG_FIXED_ROWS
        : availableTerminalHeight -
            (hasSearch ? STATUS_LINE_DIALOG_SEARCH_ROWS : 0),
    ),
  );
  const save = () => {
    const scope = getEffectiveStatusLineScope(settings);
    const saved = buildConfigFromKeys(selectedRef.current, settings);
    settings.setValue(scope, 'ui.statusLine', saved);
    const feedback: HistoryItemWithoutId & Record<string, unknown> = {
      type: MessageType.INFO,
      text: `Status line preset saved to ${scope.toLowerCase()} settings.`,
    };
    addItem(feedback, Date.now());
    config.getChatRecordingService?.()?.recordSlashCommand({
      phase: 'result',
      rawCommand: '/statusline',
      outputHistoryItems: [feedback],
    });
    onClose();
  };
  const list = useDialogSelect({
    items,
    numbers: false,
    maxItemsToShow,
    onSelect: save,
  });
  const toggle = (index: number) => {
    const item = items[index];
    if (!item || item.disabled) return;
    const old = selectedRef.current;
    const next = old.includes(item.key)
      ? old.filter((key) => key !== item.key)
      : [...old, item.key];
    selectedRef.current = next;
    setSelected(next);
  };
  useKeyboard((event) => {
    const key = toOriginalKey(event);
    if (key.name === 'escape') {
      if (hasSearch && query) setQuery('');
      else onClose();
    } else if (key.name === 'space' || key.sequence === ' ') {
      toggle(list.activeIndexRef.current);
    } else if (
      hasSearch &&
      (key.name === 'backspace' || key.name === 'delete')
    ) {
      setQuery((value) => value.slice(0, -1));
    } else if (
      hasSearch &&
      !['j', 'k', 'up', 'down', 'return'].includes(key.name) &&
      !key.ctrl &&
      !key.meta &&
      key.sequence.length === 1 &&
      key.sequence >= '!' &&
      key.sequence <= '~'
    ) {
      setQuery((value) => value + key.sequence);
    }
  });
  const body = (
    <>
      {full && (
        <box flexDirection="row" justifyContent="space-between" width="100%">
          <text fg={C.text} attributes={1}>
            {truncateToWidth('Configure Status Line', Math.max(0, budget - 12))}
          </text>
          <text fg={C.dim}>{`${selected.length} active`}</text>
        </box>
      )}
      {hasSearch && (
        <box marginBottom={full ? 1 : 0}>
          {query ? (
            <text fg={C.accent}>
              {'/ '}
              <span fg={C.text}>
                {truncateToWidth(query, Math.max(0, budget - 4))}
              </span>
              <span fg={C.accent}>{'▌'}</span>
            </text>
          ) : (
            <text fg={C.dim}>
              {truncateToWidth('/ Search status items…', budget)}
            </text>
          )}
        </box>
      )}
      <box flexDirection="column">
        {items.length ? (
          <DialogSelect
            items={items}
            activeIndex={list.activeIndex}
            scrollOffset={list.scrollOffset}
            maxItemsToShow={maxItemsToShow}
            showNumbers={false}
            highlightStyle="palette"
            onHover={list.highlightIndex}
            onSelectIndex={(index) => {
              list.highlightIndex(index);
              toggle(index);
            }}
            onWheel={(direction) =>
              list.setActiveIndex(
                Math.max(
                  0,
                  Math.min(
                    items.length - 1,
                    list.activeIndexRef.current + (direction === 'up' ? -1 : 1),
                  ),
                ),
              )
            }
            renderLabel={(item, { isSelected }) => {
              const isChecked = selected.includes(item.key);
              if (item.separator) {
                return (
                  <text fg={C.dim}>
                    {truncateToWidth(
                      `    ${item.label}`,
                      Math.max(0, budget - 2),
                    )}
                  </text>
                );
              }
              return (
                <box flexDirection="row">
                  <text fg={isChecked ? C.green : C.dim}>
                    {`${isChecked ? '[x]' : '[ ]'} `}
                  </text>
                  <text
                    fg={item.disabled ? C.dim : C.text}
                    attributes={isSelected ? 1 : 0}
                  >
                    {truncateToWidth(item.label, Math.max(0, budget - 6))}
                  </text>
                </box>
              );
            }}
          />
        ) : (
          <text fg={C.dim}>
            {truncateToWidth('No preset items match.', budget)}
          </text>
        )}
      </box>
      {full && (
        <box marginTop={1}>
          <text fg={C.dim}>
            {truncateToWidth(
              '↑↓ navigate · Space toggle · Enter save · Esc close',
              budget,
            )}
          </text>
        </box>
      )}
    </>
  );
  return full ? (
    <DialogFrame>{body}</DialogFrame>
  ) : (
    <box flexDirection="column" flexShrink={0} paddingLeft={1} paddingRight={1}>
      {body}
    </box>
  );
}
