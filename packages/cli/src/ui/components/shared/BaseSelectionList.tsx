/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Key } from '../../hooks/useKeypress.js';
import type React from 'react';
import { useContext, useEffect, useRef, useState } from 'react';
import { Text, Box, type DOMElement } from 'ink';
import { theme } from '../../semantic-colors.js';
import { themeManager } from '../../themes/theme-manager.js';
import { useSelectionList } from '../../hooks/useSelectionList.js';
import { SettingsContext } from '../../contexts/SettingsContext.js';
import { useVirtualViewport } from '../../contexts/VirtualViewportContext.js';
import { useMouseTrackingEnabled } from '../../hooks/use-mouse-tracking-enabled.js';
import { RowMouseController } from './RowMouseController.js';

import type { SelectionListItem } from '../../hooks/useSelectionList.js';

export interface RenderItemContext {
  isSelected: boolean;
  titleColor: string;
  numberColor: string;
  rowBackground?: string;
}

export interface BaseSelectionListProps<
  T,
  TItem extends SelectionListItem<T> = SelectionListItem<T>,
> {
  items: TItem[];
  initialIndex?: number;
  onSelect: (value: T) => void;
  onHighlight?: (value: T) => void;
  isFocused?: boolean;
  showNumbers?: boolean;
  ignoreKey?: (key: Key) => boolean;
  showScrollArrows?: boolean;
  maxItemsToShow?: number;
  /** Gap (in rows) between each item. */
  itemGap?: number;
  /** Visual highlight treatment: 'classic' keeps legacy green text, 'palette' uses a full-row surface bar + accent cue. */
  highlightStyle?: 'classic' | 'palette';
  renderItem: (item: TItem, context: RenderItemContext) => React.ReactNode;
}

function getScrollOffsetForIndex(
  activeIndex: number,
  itemCount: number,
  maxItemsToShow: number,
): number {
  return Math.max(
    0,
    Math.min(activeIndex - maxItemsToShow + 1, itemCount - maxItemsToShow),
  );
}

/**
 * Base component for selection lists that provides common UI structure
 * and keyboard navigation logic via the useSelectionList hook.
 *
 * This component handles:
 * - Radio button indicators
 * - Item numbering
 * - Scrolling for long lists
 * - Color theming based on selection/disabled state
 * - Keyboard navigation and numeric selection
 *
 * Specific components should use this as a base and provide
 * their own renderItem implementation for custom content.
 */
export function BaseSelectionList<
  T,
  TItem extends SelectionListItem<T> = SelectionListItem<T>,
>({
  items,
  initialIndex = 0,
  onSelect,
  onHighlight,
  isFocused = true,
  ignoreKey,
  showNumbers = true,
  showScrollArrows = false,
  maxItemsToShow = 10,
  itemGap = 0,
  highlightStyle = 'classic',
  renderItem,
}: BaseSelectionListProps<T, TItem>): React.JSX.Element {
  const { activeIndex, setActiveIndex, selectIndex, moveUp, moveDown } =
    useSelectionList({
      items,
      initialIndex,
      onSelect,
      onHighlight,
      isFocused,
      showNumbers,
      ignoreKey,
    });

  const [scrollOffset, setScrollOffset] = useState(() =>
    getScrollOffsetForIndex(activeIndex, items.length, maxItemsToShow),
  );

  // Handle scrolling for long lists
  useEffect(() => {
    const newScrollOffset = getScrollOffsetForIndex(
      activeIndex,
      items.length,
      maxItemsToShow,
    );
    if (activeIndex < scrollOffset) {
      setScrollOffset(activeIndex);
    } else if (activeIndex >= scrollOffset + maxItemsToShow) {
      setScrollOffset(newScrollOffset);
    } else {
      // The window grew or the list shrank: keep the offset inside the range
      // that can actually be painted, so items that now fit are not left
      // off-screen by a stale slice.
      const maxOffset = Math.max(0, items.length - maxItemsToShow);
      if (scrollOffset > maxOffset) {
        setScrollOffset(maxOffset);
      }
    }
  }, [activeIndex, items.length, scrollOffset, maxItemsToShow]);

  // Mouse input is enabled in alternate-screen mode (ui.useTerminalBuffer):
  // the hit-test relies on alternate-screen coordinates where
  // measureElementPosition rows line up with mouse event rows. In inline mode
  // the live region floats, so the layer is not mounted there. It is mounted
  // only when enabled, so dialogs that don't use it pull in no extra providers.
  // Read the context raw (not the throwing useSettings) so the component still
  // renders outside a SettingsProvider — e.g. in unit tests.
  const settings = useContext(SettingsContext);
  const mouseTrackingEnabled = useMouseTrackingEnabled();
  const mouseEnabled =
    useVirtualViewport(settings?.merged?.ui?.useTerminalBuffer) &&
    mouseTrackingEnabled;
  const containerRef = useRef<DOMElement | null>(null);
  const itemRefs = useRef<Array<DOMElement | null>>([]);

  const visibleItems = items.slice(scrollOffset, scrollOffset + maxItemsToShow);
  const numberColumnWidth = String(items.length).length;
  const activeTheme = themeManager.getActiveTheme();
  const paletteRowBg =
    theme.background?.surface ??
    (activeTheme.name === 'NoColor'
      ? undefined
      : activeTheme.type === 'light'
        ? '#EFEFF2'
        : '#242428');

  return (
    <Box ref={containerRef} flexDirection="column" gap={itemGap}>
      {mouseEnabled && isFocused && items.length > 0 && (
        <RowMouseController
          containerRef={containerRef}
          itemRefs={itemRefs}
          scrollOffset={scrollOffset}
          isDisabled={(index) => !!items[index]?.disabled}
          onHoverIndex={setActiveIndex}
          onSelectIndex={selectIndex}
          onWheel={(direction) =>
            direction === 'up' ? moveUp(false) : moveDown(false)
          }
        />
      )}
      {/* Use conditional coloring instead of conditional rendering */}
      {showScrollArrows && (
        <Text
          color={scrollOffset > 0 ? theme.text.primary : theme.text.secondary}
        >
          ▲
        </Text>
      )}

      {visibleItems.map((item, index) => {
        const itemIndex = scrollOffset + index;
        const isSelected = activeIndex === itemIndex;
        const isPalette = highlightStyle === 'palette';
        const rowBackground =
          isPalette && isSelected ? paletteRowBg : undefined;

        // Determine colors based on selection and disabled state
        let titleColor = theme.text.primary;
        let numberColor = isPalette ? theme.ui.comment : theme.text.primary;

        if (isPalette) {
          if (item.disabled) {
            titleColor = theme.text.secondary;
          }
        } else if (isSelected) {
          titleColor = theme.status.success;
          numberColor = theme.status.success;
        } else if (item.disabled) {
          titleColor = theme.text.secondary;
          numberColor = theme.text.secondary;
        }

        if (!isFocused && !item.disabled && !isPalette) {
          numberColor = theme.text.secondary;
        }

        if (!showNumbers) {
          numberColor = theme.text.secondary;
        }

        const itemNumberText = `${String(itemIndex + 1).padStart(
          numberColumnWidth,
        )}.`;

        return (
          <Box
            key={item.key}
            alignItems="flex-start"
            width={isPalette ? '100%' : undefined}
            backgroundColor={rowBackground}
            ref={(node) => {
              itemRefs.current[index] = node;
            }}
          >
            {/* Radio button indicator */}
            <Box minWidth={2} flexShrink={0}>
              <Text
                color={
                  isSelected
                    ? isPalette
                      ? theme.text.accent
                      : theme.status.success
                    : theme.text.primary
                }
                backgroundColor={rowBackground}
                aria-hidden
              >
                {isSelected ? '›' : ' '}
              </Text>
            </Box>

            {/* Item number */}
            {showNumbers && (
              <Box
                marginRight={1}
                flexShrink={0}
                minWidth={itemNumberText.length}
                aria-state={{ checked: isSelected }}
              >
                <Text color={numberColor} backgroundColor={rowBackground}>
                  {itemNumberText}
                </Text>
              </Box>
            )}

            {/* Custom content via render prop */}
            <Box flexGrow={1}>
              {renderItem(item, {
                isSelected,
                titleColor,
                numberColor,
                rowBackground,
              })}
            </Box>
          </Box>
        );
      })}

      {showScrollArrows && (
        <Text
          color={
            scrollOffset + maxItemsToShow < items.length
              ? theme.text.primary
              : theme.text.secondary
          }
        >
          ▼
        </Text>
      )}
    </Box>
  );
}
