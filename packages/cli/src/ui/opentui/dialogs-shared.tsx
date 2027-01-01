/* eslint-disable react/no-unknown-property */
/** @jsxImportSource @opentui/react */
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Shared OpenTUI dialog primitives (PR1 slice 3): the dialog frame, tab bar,
 * footer hint, and the DialogSelect list. DialogSelect reproduces the ink
 * `shared/BaseSelectionList.tsx` row layout (radio `›` indicator, padded row
 * numbers, ▲/▼ scroll arrows) and pairs with `useDialogSelect`, which
 * reproduces the `ui/hooks/useSelectionList.ts` keyboard behavior (↑/↓/j/k
 * wrap-around navigation, Enter to select, numeric quick-select) by routing
 * keys through the ORIGINAL keybinding table via key-map.ts. Mouse support is
 * native to OpenTUI: hover highlights, left-click selects, wheel scrolls.
 */

import type { Key } from '../hooks/useKeypress.js';
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { MouseButton, type KeyEvent } from '@opentui/core';
import {
  useAppContext,
  useKeyboard,
  useTerminalDimensions,
} from '@opentui/react';
import { C } from './theme.js';
import { useBatchSafeCursor } from './batch-cursor.js';
import { keyMatchers, Command } from '../keyMatchers.js';
import { toOriginalKey } from './key-map.js';
import { getCachedStringWidth, truncateToWidth } from '../utils/textUtils.js';
import {
  type scrollDialogLayout,
  applyNumberSelectKey,
  computeInitialActiveIndex,
  findNextEnabledIndex,
  findNextEnabledIndexClamped,
  followScrollOffset,
  getSelectionScrollOffset,
  selectionWindow,
  NUMBER_SELECT_TIMEOUT_MS,
  type DialogListItem,
} from './dialogs-core.js';

export { type DialogListItem };

export const DEFAULT_MAX_ITEMS_TO_SHOW = 10;

/**
 * Dialog-level Tab/Esc bindings shared by the slice 3 dialog family
 * (ThemeDialog, SettingsDialog, and extensions all cycle views with Tab and
 * dismiss with Esc; the list rows own ↑/↓/Enter/digits).
 */
export function useDialogFrameKeys(handlers: {
  onTab?: (shift: boolean) => void;
  onEscape?: () => void;
}): void {
  useKeyboard((key) => {
    const original = toOriginalKey(key);
    if (original.name === 'tab') handlers.onTab?.(original.shift);
    if (original.name === 'escape') handlers.onEscape?.();
  });
}

/**
 * Width ink gives every popup: the terminal minus the two-column margins the
 * dialog wrapper adds, capped at 100 so wide terminals keep a readable measure
 * instead of stretching bordered boxes edge to edge. The cap is what makes the
 * border stop at column 97 rather than the last column.
 */
export function dialogAreaWidth(terminalWidth: number): number {
  return Math.min(terminalWidth - 4, 100);
}

/**
 * Columns available inside a `DialogFrame` at the given terminal width: the
 * popup area minus one column of border and one of padding on each side. A
 * full-width rule has to be spelled out to this many characters because
 * OpenTUI has no single-sided border to draw one with.
 */
export function dialogContentWidth(terminalWidth: number): number {
  return Math.max(0, dialogAreaWidth(terminalWidth) - 4);
}

/**
 * Dialog frame matching the ink dialogs' chrome: `borderStyle="round"` +
 * padding 1 (OpenTUI spells the rounded border style "rounded").
 */
export function DialogFrame(props: {
  children?: ReactNode;
  borderColor?: string;
  /**
   * Stretch to the whole popup region, as the ink dialogs that take an
   * explicit `clampDialogHeight(availableTerminalHeight)` do. Only those may
   * set it: ink leaves every other dialog content-height at the top of the
   * region, with the unused rows blank below it.
   */
  fill?: boolean;
  bodyLayout?: Pick<
    ReturnType<typeof scrollDialogLayout>,
    'compact' | 'border'
  >;
}) {
  return (
    <box
      key={
        props.bodyLayout?.compact
          ? `compact-${props.bodyLayout.border}`
          : 'normal'
      }
      flexDirection="column"
      borderStyle="rounded"
      border={props.bodyLayout?.border === false ? [] : true}
      borderColor={props.borderColor ?? C.borderDefault}
      paddingLeft={1}
      paddingRight={1}
      paddingTop={props.bodyLayout?.compact ? 0 : 1}
      paddingBottom={props.bodyLayout?.compact ? 0 : 1}
      flexGrow={props.fill ? 1 : 0}
      // Region-mounted, like the sibling frames: a shrinkable frame lets a
      // short region squeeze the body's unsized text rows to zero and paint
      // them over each other mid-list, while the keys keep committing the
      // rows that stopped painting (measured on /mcp's tool list). Natural
      // height keeps the rows contiguous for the region's clip to cut at the
      // tail, the way ink clips /stats; the list-carrying bodies window
      // themselves from the region budget instead of relying on the clip.
      flexShrink={0}
    >
      {props.children}
    </box>
  );
}

/** Footer hint line — dim, one row of margin above. */
export function FooterHint(props: { text: string }) {
  return (
    <box marginTop={1}>
      <text fg={C.dim}>{props.text}</text>
    </box>
  );
}

export interface DialogTab {
  id: string;
  label: string;
}

/**
 * Tab bar parity (SettingsDialog ConfigTabBar / PermissionsDialog TabBar /
 * extensions TabBar): the active tab is a label on the accent background,
 * inactive tabs are dim, followed by a cycling hint.
 */
export function DialogTabBar(props: {
  tabs: readonly DialogTab[];
  activeId: string;
  hint?: string;
}) {
  const { width } = useTerminalDimensions();
  // Every caller's chrome budget charges the bar as one row; the hint gets
  // the columns the tabs leave rather than wrapping onto a second.
  const tabsWidth = props.tabs.reduce(
    (total, tab) => total + getCachedStringWidth(` ${tab.label} `) + 2,
    0,
  );
  return (
    <box flexDirection="row">
      {props.tabs.map((tab) => {
        const active = tab.id === props.activeId;
        return (
          <box key={tab.id} marginRight={2}>
            <text
              id={
                active
                  ? 'screen-reader-selected-tab'
                  : 'screen-reader-unselected-tab'
              }
              fg={active ? C.hover : C.dim}
              bg={active ? C.accent : undefined}
              attributes={active ? 1 : undefined}
            >
              {` ${tab.label} `}
            </text>
          </box>
        );
      })}
      {props.hint ? (
        <text fg={C.dim}>
          {' '}
          {truncateToWidth(
            props.hint,
            Math.max(0, dialogAreaWidth(width) - tabsWidth - 1),
          )}
        </text>
      ) : null}
    </box>
  );
}

export interface UseDialogSelectOptions<TItem extends DialogListItem<unknown>> {
  items: readonly TItem[];
  initialIndex?: number;
  /**
   * Re-apply initialIndex whenever this key changes. Dialogs that keep one
   * mounted hook for several views use it to re-sync the cursor on view
   * entry, matching ink's remounted selection components.
   */
  resyncKey?: string | number;
  /** Only react to keys while true (multiple lists share one keyboard). */
  focused?: boolean;
  /** Numeric quick-select (the numbered rows' "type the row number"). */
  numbers?: boolean;
  ignoreKey?: (key: Key) => boolean;
  /** Rows kept visible at once; drives the scroll window. */
  maxItemsToShow?: number;
  onSelect?: (value: TItem['value']) => void;
  onHighlight?: (value: TItem['value'], index: number) => void;
}

export interface UseDialogSelectResult<TItem extends DialogListItem<unknown>> {
  activeIndex: number;
  /** The highlight as the current key/wheel burst sees it. */
  activeIndexRef: Readonly<{ current: number }>;
  scrollOffset: number;
  setScrollOffset: (offset: number) => void;
  setActiveIndex: (index: number) => void;
  /** Click-to-choose: highlight + select the row (disabled rows ignored). */
  selectIndex: (index: number) => void;
  /** Scroll one enabled row up or down without wrapping (mouse wheel). */
  wheelScroll: (direction: 'up' | 'down') => void;
  highlightIndex: (index: number) => void;
  items: readonly TItem[];
}

export function useFocusedKeyboard(
  focused: boolean,
  handler: (key: KeyEvent) => void,
): void {
  const { keyHandler } = useAppContext();
  const currentHandler = useRef(handler);
  useLayoutEffect(() => {
    currentHandler.current = handler;
  });
  useEffect(() => {
    if (!focused) return;
    const listener = (key: KeyEvent) => currentHandler.current(key);
    keyHandler?.on('keypress', listener);
    return () => {
      keyHandler?.off('keypress', listener);
    };
  }, [keyHandler, focused]);
}

/**
 * Keyboard + selection + scroll-window state for DialogSelect. Mirrors
 * useSelectionList: SELECTION_UP/SELECTION_DOWN wrap around and skip
 * disabled rows, Enter selects the highlighted row, digits quick-select by
 * row number with a NUMBER_SELECT_TIMEOUT_MS flush. The scroll window
 * follows the highlight with BaseSelectionList's rules.
 */
export function useDialogSelect<TItem extends DialogListItem<unknown>>(
  options: UseDialogSelectOptions<TItem>,
): UseDialogSelectResult<TItem> {
  const {
    items,
    initialIndex = 0,
    resyncKey,
    focused = true,
    numbers = true,
    ignoreKey,
    maxItemsToShow = DEFAULT_MAX_ITEMS_TO_SHOW,
    onSelect,
    onHighlight,
  } = options;

  const {
    cursor: activeIndex,
    cursorRef,
    setCursor: moveCursor,
  } = useBatchSafeCursor(() => computeInitialActiveIndex(initialIndex, items));
  const [scrollOffset, setScrollOffset] = useState(() =>
    getSelectionScrollOffset(
      computeInitialActiveIndex(initialIndex, items),
      items.length,
      maxItemsToShow,
    ),
  );

  const numberBuffer = useRef('');
  const numberTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Last items array this hook synced its cursor against (see the items
  // re-sync below). Declared before the resync block because a view swap
  // must count as a sync too.
  const itemsRef = useRef(items);

  // Resync during render when the key changes (React's adjust-state-during-
  // render pattern): consumers that swap views over one mounted hook get
  // the fresh initialIndex instead of the mount-time snapshot.
  const [appliedResyncKey, setAppliedResyncKey] = useState(resyncKey);
  if (appliedResyncKey !== resyncKey) {
    setAppliedResyncKey(resyncKey);
    // A view swap resets the selection context; an armed numeric flush
    // from the previous view must not commit a selection in the new one.
    if (numberTimer.current) {
      clearTimeout(numberTimer.current);
      numberTimer.current = null;
    }
    numberBuffer.current = '';
    // The swapped-in items are already accounted for by this reset; the
    // key-follow below must not override it with the previous view's key.
    itemsRef.current = items;
    const next = computeInitialActiveIndex(initialIndex, items);
    moveCursor(next);
    setScrollOffset(
      getSelectionScrollOffset(next, items.length, maxItemsToShow),
    );
  }

  // The number-select flush reads the highlight at timeout time via a ref,
  // not inside a setState updater — updaters must stay pure (StrictMode
  // double-invokes them) and React re-renders keep the ref current.
  const latestRef = useRef({
    items,
    activeIndex,
    focused,
    onSelect,
    scrollOffset,
    maxItemsToShow,
  });
  latestRef.current = {
    items,
    activeIndex,
    focused,
    onSelect,
    scrollOffset,
    maxItemsToShow,
  };

  // Ink parity: useSelectionList re-runs its INITIALIZE reducer on every
  // items change — the cursor follows the active item's key when it
  // survives the change and falls back to the initial index otherwise, so
  // a shrinking list (uninstalling the last extension) never strands the
  // cursor beyond the end where Enter would read items[activeIndex] ===
  // undefined.
  if (itemsRef.current !== items) {
    const prevItems = itemsRef.current;
    itemsRef.current = items;
    const prevKey = prevItems[activeIndex]?.key;
    const followed =
      prevKey === undefined
        ? -1
        : items.findIndex((item) => item.key === prevKey);
    if (followed !== activeIndex) {
      const next =
        followed >= 0
          ? followed
          : computeInitialActiveIndex(initialIndex, items);
      moveCursor(next);
      setScrollOffset(
        getSelectionScrollOffset(next, items.length, maxItemsToShow),
      );
    }
  }

  useEffect(
    () => () => {
      if (numberTimer.current) clearTimeout(numberTimer.current);
    },
    [],
  );

  // BaseSelectionList scroll-follow: the window only moves when the
  // highlight would leave it. A zero-row window has no anchor to follow to —
  // the rule would ping-pong between the highlight and the list end — so the
  // offset is left alone until the budget paints rows again.
  useEffect(() => {
    if (maxItemsToShow < 1) return;
    const next = followScrollOffset(
      activeIndex,
      scrollOffset,
      items.length,
      maxItemsToShow,
    );
    if (next !== scrollOffset) setScrollOffset(next);
  }, [activeIndex, scrollOffset, items.length, maxItemsToShow]);

  const clearNumberBuffer = () => {
    if (numberTimer.current) {
      clearTimeout(numberTimer.current);
      numberTimer.current = null;
    }
    numberBuffer.current = '';
  };

  const highlightIndex = (index: number) => {
    if (index < 0 || index >= items.length || index === cursorRef.current) {
      return;
    }
    if (items[index]?.disabled) return;
    moveCursor(index);
    const item = items[index];
    if (item) onHighlight?.(item.value, index);
  };

  // ink's SET_ACTIVE_INDEX permits landing on any in-range index — callers
  // like wheel/hover navigation step one row per gesture, and rejecting
  // disabled targets would leave them permanently stuck on a disabled row.
  const setActiveIndex = (index: number) => {
    if (index < 0 || index >= items.length || index === cursorRef.current) {
      return;
    }
    // Moving the highlight by any means (wheel, hover) invalidates a
    // pending numeric flush: the flush must commit the typed row, not
    // wherever the pointer happened to land.
    clearNumberBuffer();
    moveCursor(index);
    const item = items[index];
    if (item) onHighlight?.(item.value, index);
  };

  const selectIndex = (index: number) => {
    const item = items[index];
    if (!item || item.disabled) return;
    // A click selects this row now; an armed numeric flush would fire a
    // second onSelect later.
    clearNumberBuffer();
    // ink dispatches SET_ACTIVE_INDEX before SELECT_CURRENT, so highlight
    // consumers (theme preview, scope selection) stay synced on mouse input
    // too, not just keyboard input.
    moveCursor(index);
    onHighlight?.(item.value, index);
    onSelect?.(item.value);
  };

  const wheelScroll = (direction: 'up' | 'down') => {
    if (items.length === 0) return;
    const next = findNextEnabledIndexClamped(
      items,
      cursorRef.current,
      direction,
    );
    if (next !== cursorRef.current) {
      setActiveIndex(next);
    }
  };

  const handleKey = (key: KeyEvent) => {
    if (!focused || items.length === 0) return;
    const original = toOriginalKey(key);

    if (ignoreKey?.(original)) {
      clearNumberBuffer();
      return;
    }
    if (numbers && !original.ctrl && /^[0-9]$/.test(original.sequence)) {
      // The original hook clears the pending flush on every digit first —
      // an invalid digit (leading '0', out-of-range) must disarm it, or the
      // stale timer would later commit the pre-digit highlight.
      if (numberTimer.current) {
        clearTimeout(numberTimer.current);
        numberTimer.current = null;
      }
      const result = applyNumberSelectKey(
        { buffer: numberBuffer.current },
        original.sequence,
        items.length,
      );
      numberBuffer.current = result.buffer;
      if (result.activeIndex !== undefined) {
        // A completed number may only address a row the painted window shows:
        // on a short terminal the window is narrower than the list, and
        // moving to (or committing) an unpainted row would persist a choice
        // the user never saw — on a highlight-driven step like the scope one,
        // the highlight move alone already retargets what the next Enter
        // writes. A prefix that could still extend into a painted row keeps
        // its buffer and waits for the completing digit instead: it never
        // moves the highlight and never arms the committing flush, because
        // both commit the highlight.
        const painted = selectionWindow(
          scrollOffset,
          items.length,
          maxItemsToShow,
        );
        if (
          result.activeIndex < painted.start ||
          result.activeIndex >= painted.end
        ) {
          if (result.selectNow) {
            numberBuffer.current = '';
          } else {
            // The kept prefix still expires on the same clock a live entry
            // flushes on, except this timer only clears: a prefix refused a
            // minute ago must not complete against the next digit.
            numberTimer.current = setTimeout(
              clearNumberBuffer,
              NUMBER_SELECT_TIMEOUT_MS,
            );
          }
          return;
        }
        moveCursor(result.activeIndex);
        const item = items[result.activeIndex];
        if (item) onHighlight?.(item.value, result.activeIndex);
      }
      if (result.selectNow) {
        clearNumberBuffer();
        const item = items[result.activeIndex ?? cursorRef.current];
        if (item && !item.disabled) onSelect?.(item.value);
      } else if (result.pendingSelect) {
        numberTimer.current = setTimeout(() => {
          clearNumberBuffer();
          // Flush against the highlight at timeout time, outside any setState
          // updater (updaters are pure and StrictMode re-runs them).
          const latest = latestRef.current;
          if (!latest.focused) return;
          // The digit armed this against the window it was typed into; a
          // resize in between can leave the highlight unpainted, and the
          // flush commits it a second later with nothing on screen to show
          // for it.
          const painted = selectionWindow(
            latest.scrollOffset,
            latest.items.length,
            latest.maxItemsToShow,
          );
          if (
            latest.activeIndex < painted.start ||
            latest.activeIndex >= painted.end
          ) {
            return;
          }
          const item = latest.items[latest.activeIndex];
          if (item && !item.disabled) latest.onSelect?.(item.value);
        }, NUMBER_SELECT_TIMEOUT_MS);
      }
      return;
    }

    // Any non-digit key abandons a number in progress, exactly like the
    // original hook clears its buffer on a non-numeric key.
    clearNumberBuffer();

    // The zero-row budget that refuses Enter has no painted row for the
    // arrows to reach either: a highlight move fires onHighlight, and on a
    // highlight-driven step like the scope one that alone retargets what the
    // next Enter writes.
    if (maxItemsToShow < 1) return;
    if (keyMatchers[Command.SELECTION_UP](original)) {
      highlightIndex(findNextEnabledIndex(items, cursorRef.current, 'up'));
      return;
    }
    if (keyMatchers[Command.SELECTION_DOWN](original)) {
      highlightIndex(findNextEnabledIndex(items, cursorRef.current, 'down'));
      return;
    }
    if (original.name === 'return') {
      // A held arrow hands its whole burst to the handler the last render
      // registered: the cursor moves by ref while `scrollOffset` stays at the
      // rendered value, so Enter can land on a row the painted window never
      // showed. Re-check membership at commit time, mirroring the digit guard.
      const painted = selectionWindow(
        scrollOffset,
        items.length,
        maxItemsToShow,
      );
      if (
        cursorRef.current < painted.start ||
        cursorRef.current >= painted.end
      ) {
        return;
      }
      const item = items[cursorRef.current];
      if (item && !item.disabled) onSelect?.(item.value);
    }
  };
  useLayoutEffect(() => {
    if (!focused) clearNumberBuffer();
  });
  useFocusedKeyboard(focused, handleKey);

  return {
    activeIndex,
    // Handlers of a key or wheel burst read the live index, not the one this
    // render captured.
    activeIndexRef: cursorRef,
    scrollOffset,
    setScrollOffset,
    setActiveIndex,
    selectIndex,
    wheelScroll,
    highlightIndex,
    items,
  };
}

export interface DialogSelectProps<TItem extends DialogListItem<unknown>> {
  items: readonly TItem[];
  activeIndex: number;
  scrollOffset: number;
  maxItemsToShow?: number;
  showNumbers?: boolean;
  /** Like BaseSelectionList, always render both arrows when enabled. */
  showScrollArrows?: boolean;
  focused?: boolean;
  onHover?: (index: number) => void;
  /** Wheel: move the highlight by one row per notch. */
  onWheel?: (direction: 'up' | 'down') => void;
  /** Click-to-choose (highlight + select in one gesture). */
  onSelectIndex?: (index: number) => void;
  highlightStyle?: 'classic' | 'palette';
  renderLabel?: (
    item: TItem,
    context: { isSelected: boolean; titleColor: string },
  ) => ReactNode;
}

/**
 * Presentational selection list. Row anatomy is BaseSelectionList parity:
 * 2-wide `›` indicator, right-aligned `N.` number column, then the label;
 * selected rows use the success color, disabled rows dim.
 */
export function useWheelHoverGuard() {
  const wheelPosRef = useRef<{ x: number; y: number } | null>(null);
  return {
    recordWheel(event?: { x?: number; y?: number }) {
      if (typeof event?.x === 'number' && typeof event?.y === 'number') {
        wheelPosRef.current = { x: event.x, y: event.y };
      }
    },
    shouldIgnoreHover(event?: { x?: number; y?: number }): boolean {
      const pos = wheelPosRef.current;
      if (!pos) return false;
      if (typeof event?.x !== 'number' || typeof event?.y !== 'number') {
        return false;
      }
      if (event.x === pos.x && event.y === pos.y) {
        return true;
      }
      wheelPosRef.current = null;
      return false;
    },
  };
}

export function DialogSelect<TItem extends DialogListItem<unknown>>(
  props: DialogSelectProps<TItem>,
) {
  const hoverGuard = useWheelHoverGuard();
  const {
    items,
    activeIndex,
    scrollOffset,
    maxItemsToShow = DEFAULT_MAX_ITEMS_TO_SHOW,
    showNumbers = true,
    showScrollArrows = false,
    focused = true,
    onHover,
    onWheel,
    onSelectIndex,
    highlightStyle = 'classic',
    renderLabel,
  } = props;

  const window_ = selectionWindow(scrollOffset, items.length, maxItemsToShow);
  const visible = items.slice(window_.start, window_.end);
  const numberColumnWidth = String(items.length).length;
  const isPalette = highlightStyle === 'palette';

  return (
    <box
      flexDirection="column"
      onMouseScroll={(e) => {
        const direction = e.scroll?.direction;
        if (direction === 'up' || direction === 'down') {
          e.stopPropagation?.();
          hoverGuard.recordWheel(e);
          onWheel?.(direction);
        }
      }}
    >
      {showScrollArrows && <text fg={window_.showUp ? C.text : C.dim}>▲</text>}
      {visible.map((item, rowIndex) => {
        const itemIndex = window_.start + rowIndex;
        const isSelected = focused && activeIndex === itemIndex;
        const titleColor = isPalette
          ? item.disabled
            ? C.dim
            : C.text
          : isSelected
            ? C.green
            : item.disabled
              ? C.dim
              : C.text;
        const numberColor = isPalette
          ? C.dim
          : !showNumbers || (!focused && !item.disabled)
            ? C.dim
            : titleColor;
        const numberText = `${String(itemIndex + 1).padStart(numberColumnWidth)}.`;
        return (
          <box
            key={item.key}
            id={`screen-reader-${isSelected ? 'selected' : 'unselected'}-option${item.disabled ? '-disabled' : ''}`}
            flexDirection="row"
            width={isPalette ? '100%' : undefined}
            backgroundColor={isPalette && isSelected ? C.hover : undefined}
            onMouseOver={(e) => {
              if (hoverGuard.shouldIgnoreHover(e)) return;
              if (!item.disabled) onHover?.(itemIndex);
            }}
            onMouseUp={(e) => {
              if (e.button === MouseButton.LEFT && !item.disabled) {
                onSelectIndex?.(itemIndex);
              }
            }}
          >
            <box width={2} flexShrink={0}>
              <text fg={isSelected ? (isPalette ? C.accent : C.green) : C.text}>
                {isSelected ? '›' : ' '}
              </text>
            </box>
            {showNumbers && (
              <box width={numberText.length + 1} flexShrink={0}>
                <text fg={numberColor}>{numberText}</text>
              </box>
            )}
            <box flexGrow={1} flexShrink={1}>
              {renderLabel ? (
                renderLabel(item, { isSelected, titleColor })
              ) : (
                <text fg={titleColor}>{String(item.value)}</text>
              )}
            </box>
          </box>
        );
      })}
      {showScrollArrows && (
        <text fg={window_.showDown ? C.text : C.dim}>▼</text>
      )}
    </box>
  );
}
