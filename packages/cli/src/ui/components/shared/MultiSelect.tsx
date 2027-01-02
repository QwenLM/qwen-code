/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Box, Text, type DOMElement } from 'ink';
import { theme } from '../../semantic-colors.js';
import { themeManager } from '../../themes/theme-manager.js';
import { useSelectionList } from '../../hooks/useSelectionList.js';
import { useKeypress } from '../../hooks/useKeypress.js';
import { SettingsContext } from '../../contexts/SettingsContext.js';
import { useVirtualViewport } from '../../contexts/VirtualViewportContext.js';
import { useMouseTrackingEnabled } from '../../hooks/use-mouse-tracking-enabled.js';
import { RowMouseController } from './RowMouseController.js';
import type { SelectionListItem } from '../../hooks/useSelectionList.js';

export interface MultiSelectItem<T> extends SelectionListItem<T> {
  label: string;
  separator?: boolean;
}

export interface MultiSelectProps<T> {
  items: Array<MultiSelectItem<T>>;
  initialIndex?: number;
  selectedKeys?: string[];
  onConfirm: (selectedValues: T[], activeValue: T) => void;
  onChange?: (selectedValues: T[]) => void;
  onSelectedKeysChange?: (selectedKeys: string[]) => void;
  onHighlight?: (value: T) => void;
  isFocused?: boolean;
  /** Suppress j/k vim-nav while keeping arrows/Enter/space active. */
  disableVimNav?: boolean;
  showNumbers?: boolean;
  showScrollArrows?: boolean;
  maxItemsToShow?: number;
  checkedText?: string;
  uncheckedText?: string;
  showActiveMarker?: boolean;
  truncateLabels?: boolean;
  highlightStyle?: 'classic' | 'palette';
}

const EMPTY_SELECTED_KEYS: string[] = [];

function getSelectedValues<T>(
  items: Array<MultiSelectItem<T>>,
  selectedKeys: Set<string>,
): T[] {
  return items
    .filter((item) => selectedKeys.has(item.key))
    .map((item) => item.value);
}

export function MultiSelect<T>({
  items,
  initialIndex = 0,
  selectedKeys = EMPTY_SELECTED_KEYS,
  onConfirm,
  onChange,
  onSelectedKeysChange,
  onHighlight,
  isFocused = true,
  disableVimNav = false,
  showNumbers = true,
  showScrollArrows = false,
  maxItemsToShow = 10,
  checkedText = '[✓]',
  uncheckedText = '[ ]',
  showActiveMarker = false,
  truncateLabels = false,
  highlightStyle = 'classic',
}: MultiSelectProps<T>): React.JSX.Element {
  const [scrollOffset, setScrollOffset] = useState(0);
  const selectedKeySet = useMemo(() => new Set(selectedKeys), [selectedKeys]);

  const selectionItems = useMemo(
    () =>
      items.map((item) =>
        item.separator && !item.disabled ? { ...item, disabled: true } : item,
      ),
    [items],
  );

  const { activeIndex, setActiveIndex, moveUp, moveDown } = useSelectionList({
    items: selectionItems,
    initialIndex,
    isFocused,
    disableVimNav,
    // Disable numeric quick-select in useSelectionList — in a multi-select
    // context, onSelect triggers onConfirm (submit), so numeric keys would
    // accidentally submit the dialog instead of toggling checkboxes.
    // Numbers are still rendered visually via the showNumbers prop below.
    showNumbers: false,
    onHighlight,
    onSelect: (activeValue) => {
      onConfirm(getSelectedValues(items, selectedKeySet), activeValue);
    },
  });

  const toggleSelectionAtIndex = useCallback(
    (index: number) => {
      const item = items[index];
      if (!item || item.disabled) {
        return;
      }

      const next = new Set(selectedKeySet);
      if (next.has(item.key)) {
        next.delete(item.key);
      } else {
        next.add(item.key);
      }
      const nextKeys = Array.from(next);
      onSelectedKeysChange?.(nextKeys);
      onChange?.(getSelectedValues(items, next));
    },
    [items, onChange, onSelectedKeysChange, selectedKeySet],
  );

  useKeypress(
    (key) => {
      if (key.name === 'space' || key.sequence === ' ') {
        toggleSelectionAtIndex(activeIndex);
      }
    },
    { isActive: isFocused },
  );

  useEffect(() => {
    const newScrollOffset = Math.max(
      0,
      Math.min(activeIndex - maxItemsToShow + 1, items.length - maxItemsToShow),
    );
    if (activeIndex < scrollOffset) {
      setScrollOffset(activeIndex);
    } else if (activeIndex >= scrollOffset + maxItemsToShow) {
      setScrollOffset(newScrollOffset);
    }
  }, [activeIndex, items.length, scrollOffset, maxItemsToShow]);

  const settings = useContext(SettingsContext);
  const mouseTrackingEnabled = useMouseTrackingEnabled();
  const mouseEnabled =
    useVirtualViewport(settings?.merged?.ui?.useTerminalBuffer) &&
    mouseTrackingEnabled;
  const containerRef = useRef<DOMElement | null>(null);
  const itemRefs = useRef<Array<DOMElement | null>>([]);

  const handleMouseSelect = useCallback(
    (index: number) => {
      setActiveIndex(index);
      toggleSelectionAtIndex(index);
    },
    [setActiveIndex, toggleSelectionAtIndex],
  );

  const visibleItems = useMemo(
    () => items.slice(scrollOffset, scrollOffset + maxItemsToShow),
    [items, scrollOffset, maxItemsToShow],
  );
  itemRefs.current.length = visibleItems.length;
  const numberColumnWidth = String(items.length).length;
  const hasMoreAbove = scrollOffset > 0;
  const hasMoreBelow = scrollOffset + maxItemsToShow < items.length;
  const moreAboveCount = scrollOffset;
  const moreBelowCount = Math.max(
    0,
    items.length - (scrollOffset + maxItemsToShow),
  );

  const activeTheme = themeManager.getActiveTheme();
  const paletteRowBg =
    theme.background?.surface ??
    (activeTheme.name === 'NoColor'
      ? undefined
      : activeTheme.type === 'light'
        ? '#EFEFF2'
        : '#242428');
  const isPalette = highlightStyle === 'palette';

  return (
    <Box ref={containerRef} flexDirection="column">
      {mouseEnabled && isFocused && items.length > 0 && (
        <RowMouseController
          containerRef={containerRef}
          itemRefs={itemRefs}
          scrollOffset={scrollOffset}
          isDisabled={(index) =>
            !!(items[index]?.disabled || items[index]?.separator)
          }
          onHoverIndex={setActiveIndex}
          onSelectIndex={handleMouseSelect}
          onWheel={(direction) =>
            direction === 'up' ? moveUp(false) : moveDown(false)
          }
        />
      )}
      {showScrollArrows && hasMoreAbove && (
        <Text color={theme.text.secondary}>↑ {moreAboveCount} more above</Text>
      )}

      {visibleItems.map((item, index) => {
        const itemIndex = scrollOffset + index;
        const isActive = isFocused && activeIndex === itemIndex;
        const isChecked = selectedKeySet.has(item.key);
        const activeMarker = isActive ? '›' : ' ';
        const rowBg = isPalette && isActive ? paletteRowBg : undefined;

        const itemNumberText = `${String(itemIndex + 1).padStart(
          numberColumnWidth,
        )}.`;
        const checkboxText = isChecked ? checkedText : uncheckedText;

        let textColor = theme.text.primary;
        if (item.disabled) {
          textColor = theme.text.secondary;
        } else if (isPalette) {
          textColor = theme.text.primary;
        } else if (isActive) {
          textColor = theme.status.success;
        } else if (isChecked) {
          textColor = theme.text.accent;
        }

        if (item.separator) {
          return (
            <Box
              key={item.key}
              alignItems="flex-start"
              ref={(node) => {
                itemRefs.current[index] = node;
              }}
            >
              {showActiveMarker && (
                <Box minWidth={2} flexShrink={0}>
                  <Text color={textColor}>{activeMarker}</Text>
                </Box>
              )}
              <Box minWidth={4} flexShrink={0}>
                <Text> </Text>
              </Box>
              <Box flexGrow={1}>
                <Text
                  color={theme.ui.comment}
                  wrap={truncateLabels ? 'truncate' : 'wrap'}
                >
                  {item.label}
                </Text>
              </Box>
            </Box>
          );
        }

        return (
          <Box
            key={item.key}
            alignItems="flex-start"
            width={isPalette ? '100%' : undefined}
            backgroundColor={rowBg}
            ref={(node) => {
              itemRefs.current[index] = node;
            }}
          >
            {showActiveMarker && (
              <Box minWidth={2} flexShrink={0}>
                <Text
                  color={
                    isPalette
                      ? isActive
                        ? theme.text.accent
                        : theme.ui.comment
                      : textColor
                  }
                  backgroundColor={rowBg}
                >
                  {activeMarker}
                </Text>
              </Box>
            )}
            <Box minWidth={4} flexShrink={0}>
              <Text
                color={
                  isPalette
                    ? isChecked
                      ? theme.status.success
                      : theme.ui.comment
                    : textColor
                }
                backgroundColor={rowBg}
              >
                {checkboxText}
              </Text>
            </Box>
            {showNumbers && (
              <Box marginRight={1} minWidth={itemNumberText.length}>
                <Text
                  color={isPalette ? theme.ui.comment : textColor}
                  backgroundColor={rowBg}
                >
                  {itemNumberText}
                </Text>
              </Box>
            )}
            <Box flexGrow={1}>
              <Text
                color={textColor}
                bold={isPalette && isActive}
                backgroundColor={rowBg}
                wrap={truncateLabels ? 'truncate' : 'wrap'}
              >
                {item.label}
              </Text>
            </Box>
          </Box>
        );
      })}

      {showScrollArrows && hasMoreBelow && (
        <Text color={theme.text.secondary}>↓ {moreBelowCount} more below</Text>
      )}
    </Box>
  );
}
