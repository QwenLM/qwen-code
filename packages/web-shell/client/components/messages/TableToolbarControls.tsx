/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react';
import { FilterXIcon, PinIcon, SearchIcon, XIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import { hasSelectionInside } from '../../utils/dom';
import { Button } from '../ui/button';
import { Checkbox } from '../ui/checkbox';
import { Label } from '../ui/label';
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip';
import styles from './EnhancedMarkdownTable.module.css';
import type { TableScrollEdges } from './use-table-scroll-edges';

const INTERACTIVE_DESCENDANT_SELECTOR =
  'a, button, input, textarea, select, [contenteditable="true"]';

export function TableActiveFiltersClearButton({
  activeFilterCount,
  onClearAllFilters,
}: {
  activeFilterCount: number;
  onClearAllFilters: () => void;
}) {
  const { t } = useI18n();
  if (activeFilterCount <= 0) return null;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          className={styles.activeFiltersClearButton}
          onClick={onClearAllFilters}
          aria-label={t('markdownTable.controls.clearAllFiltersAria', {
            count: activeFilterCount,
          })}
          data-table-clear-filters
        >
          <span className={styles.activeFiltersClearLabel}>
            {t('markdownTable.filtersActive', { count: activeFilterCount })}
          </span>
          {/* Below the narrow breakpoint the label is hidden, so the icon alone
              has to read as "clear filters" rather than a generic close. */}
          <FilterXIcon
            className={styles.activeFiltersClearIcon}
            aria-hidden="true"
          />
        </button>
      </TooltipTrigger>
      <TooltipContent side="top">
        {t('markdownTable.controls.clearAllFilters')}
      </TooltipContent>
    </Tooltip>
  );
}

export function TableQuickSearch({
  tableId,
  value,
  onChange,
}: {
  tableId: string;
  value: string;
  onChange: (nextValue: string) => void;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const toggleRef = useRef<HTMLButtonElement | null>(null);
  const isExpanded = expanded || value.length > 0;
  const wasExpanded = useRef(isExpanded);
  const handFocusToToggle = useRef(false);

  useEffect(() => {
    const previouslyExpanded = wasExpanded.current;
    wasExpanded.current = isExpanded;
    if (isExpanded) {
      // Never carry a pending handoff into a later, unrelated collapse.
      handFocusToToggle.current = false;
      if (!previouslyExpanded) inputRef.current?.focus();
      return;
    }
    if (!previouslyExpanded || !handFocusToToggle.current) return;
    handFocusToToggle.current = false;
    // After commit the toggle is laid out again; focusing it any earlier would
    // target a display:none element and leave focus on <body>.
    toggleRef.current?.focus();
  }, [isExpanded]);

  const handleClear = () => {
    onChange('');
    inputRef.current?.focus();
  };

  return (
    <div
      className={`${styles.tableSearch} ${
        isExpanded ? styles.tableSearchExpanded : ''
      }`}
      data-table-search
      data-expanded={isExpanded ? 'true' : 'false'}
    >
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            ref={toggleRef}
            variant="ghost"
            size="sm"
            type="button"
            className={`${styles.toolbarControl} ${styles.tableSearchToggle}`}
            aria-label={t('markdownTable.controls.searchLabel')}
            aria-expanded={isExpanded}
            onClick={() => setExpanded(true)}
            data-table-search-toggle
          >
            <SearchIcon aria-hidden="true" />
          </Button>
        </TooltipTrigger>
        <TooltipContent side="top">
          {t('markdownTable.controls.searchLabel')}
        </TooltipContent>
      </Tooltip>
      <div className={styles.tableSearchField}>
        <SearchIcon className={styles.tableSearchIcon} aria-hidden="true" />
        <input
          ref={inputRef}
          type="text"
          name={`markdown-table-global-search-${tableId}`}
          className={styles.tableSearchInput}
          value={value}
          placeholder={t('markdownTable.controls.searchPlaceholder')}
          aria-label={t('markdownTable.controls.searchLabel')}
          onChange={(event) => onChange(event.target.value)}
          onBlur={() => setExpanded(false)}
          onKeyDown={(event) => {
            if (event.key !== 'Escape') return;
            // Cancelling an IME candidate window must reach the IME untouched.
            if (
              event.nativeEvent.isComposing ||
              event.nativeEvent.keyCode === 229
            )
              return;
            if (value) {
              event.preventDefault();
              event.stopPropagation();
              event.nativeEvent.stopPropagation();
              onChange('');
              return;
            }
            if (expanded) {
              event.preventDefault();
              event.stopPropagation();
              event.nativeEvent.stopPropagation();
              setExpanded(false);
              // Blurring releases the :focus-within guard that keeps a focused
              // field visible; the toggle takes focus once it is laid out again.
              inputRef.current?.blur();
              handFocusToToggle.current = true;
            }
          }}
          data-table-search-input
        />
        {value.length > 0 && (
          <button
            type="button"
            className={styles.tableSearchClear}
            aria-label={t('markdownTable.controls.clearSearch')}
            onMouseDown={(event) => event.preventDefault()}
            onClick={handleClear}
            data-table-search-clear
          >
            <XIcon aria-hidden="true" />
          </button>
        )}
      </div>
    </div>
  );
}

export function TableFreezeColumnButton({
  frozen,
  disabled,
  onToggle,
}: {
  frozen: boolean;
  disabled: boolean;
  onToggle: () => void;
}) {
  const { t } = useI18n();
  const label = t(
    frozen
      ? 'markdownTable.unfreezeFirstColumn'
      : 'markdownTable.freezeFirstColumn',
  );
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant="ghost"
          size="sm"
          type="button"
          className={`${styles.toolbarControl} ${styles.freezeToolbarButton} ${
            frozen ? styles.toolbarControlActive : ''
          }`}
          aria-label={label}
          aria-pressed={frozen}
          disabled={disabled}
          onClick={onToggle}
          data-table-freeze-toggle
        >
          <PinIcon aria-hidden="true" />
        </Button>
      </TooltipTrigger>
      <TooltipContent side="top">{label}</TooltipContent>
    </Tooltip>
  );
}

export function TableToolbarQuickControls({
  tableId,
  searchQuery,
  onSearchChange,
  freezeFirstColumn,
  canFreezeFirstColumn,
  onToggleFreezeFirstColumn,
}: {
  tableId: string;
  searchQuery: string;
  onSearchChange: (nextValue: string) => void;
  freezeFirstColumn: boolean;
  canFreezeFirstColumn: boolean;
  onToggleFreezeFirstColumn: () => void;
}) {
  return (
    <>
      <TableQuickSearch
        tableId={tableId}
        value={searchQuery}
        onChange={onSearchChange}
      />
      <TableFreezeColumnButton
        frozen={freezeFirstColumn}
        disabled={!canFreezeFirstColumn}
        onToggle={onToggleFreezeFirstColumn}
      />
    </>
  );
}

export function TableFreezeColumnOption({
  frozen,
  disabled,
  onCheckedChange,
}: {
  frozen: boolean;
  disabled: boolean;
  onCheckedChange: (checked: boolean) => void;
}) {
  const { t } = useI18n();
  const id = useId();
  return (
    <div className="flex items-center gap-3 border-b px-3 py-2.5">
      <Checkbox
        id={id}
        checked={frozen}
        disabled={disabled}
        onCheckedChange={(checked) => onCheckedChange(checked === true)}
        data-table-freeze-checkbox
      />
      <Label
        htmlFor={id}
        className="flex-1 cursor-pointer text-xs font-medium text-foreground"
      >
        {t('markdownTable.freezeFirstColumn')}
      </Label>
    </div>
  );
}

export function TableHeaderSortLabel({
  header,
  columnIndex,
  disabled,
  onSort,
}: {
  header: {
    content: ReactNode;
    text: string;
    textAlign?: CSSProperties['textAlign'];
  };
  columnIndex: number;
  disabled?: boolean;
  onSort: () => void;
}) {
  const labelRef = useRef<HTMLElement | null>(null);
  const attachLabel = useCallback((node: HTMLElement | null) => {
    labelRef.current = node;
  }, []);
  // Text can mount as a button immediately. Rich headers may hide links
  // behind Markdown components, so check their committed DOM on a span first.
  const plainText =
    typeof header.content === 'string' ||
    (Array.isArray(header.content) &&
      header.content.every((child) => typeof child === 'string'));
  const [measured, setMeasured] = useState<{
    content: ReactNode;
    interactive: boolean;
  } | null>(null);
  const interactive =
    measured !== null && measured.content === header.content
      ? measured.interactive
      : null;
  const alignStyle: CSSProperties | undefined = header.textAlign
    ? { textAlign: header.textAlign, flex: '1 1 auto' }
    : undefined;
  const sortable = header.text.trim().length > 0;
  const inspect = sortable && !plainText;
  const clearMeasurement = !inspect && measured !== null;

  useLayoutEffect(() => {
    if (clearMeasurement) setMeasured(null);
    const label = labelRef.current;
    if (!label || !inspect) return;
    const found = label.querySelector(INTERACTIVE_DESCENDANT_SELECTOR) !== null;
    setMeasured((current) =>
      current !== null &&
      current.content === header.content &&
      current.interactive === found
        ? current
        : { content: header.content, interactive: found },
    );
  }, [header.content, inspect, clearMeasurement]);

  if (!sortable) {
    return (
      <span
        className={styles.headerText}
        data-overflow-tooltip="header"
        data-column-index={columnIndex}
        style={alignStyle}
      >
        {header.content}
      </span>
    );
  }

  const handleSort = (event: ReactMouseEvent<HTMLElement>) => {
    if (disabled) return;
    // A pointer click that just selected header text must not re-sort;
    // keyboard activation reports detail 0 and stays allowed.
    if (event.detail > 0 && hasSelectionInside(event.currentTarget)) return;
    onSort();
  };

  if (!plainText && interactive !== false) {
    return (
      <span
        ref={attachLabel}
        className={`${styles.headerText} ${styles.headerTextSortable} ${
          disabled ? styles.headerSortDisabled : ''
        }`}
        data-overflow-tooltip="header"
        data-column-index={columnIndex}
        data-header-sort-label
        aria-disabled={disabled || undefined}
        style={alignStyle}
        onClick={(event) => {
          if (
            event.target instanceof Element &&
            event.target.closest(INTERACTIVE_DESCENDANT_SELECTOR)
          ) {
            return;
          }
          handleSort(event);
        }}
      >
        {header.content}
      </span>
    );
  }

  return (
    <button
      ref={attachLabel}
      type="button"
      className={styles.headerTextButton}
      data-header-sort-label
      data-selection-copy-include
      disabled={disabled}
      style={alignStyle}
      onClick={handleSort}
    >
      <span
        className={styles.headerText}
        data-overflow-tooltip="header"
        data-column-index={columnIndex}
      >
        {header.content}
      </span>
    </button>
  );
}

export function TableScrollEdgeShadows({
  edges,
  frozen,
}: {
  edges: TableScrollEdges;
  frozen: boolean;
}) {
  const showStart = edges.canScrollStart && !frozen;
  const showEnd = edges.canScrollEnd;
  if (!showStart && !showEnd) return null;
  return (
    <>
      {showStart && (
        <div
          className={`${styles.scrollEdgeShadow} ${styles.scrollEdgeStart}`}
          data-scroll-edge="start"
          aria-hidden="true"
        />
      )}
      {showEnd && (
        <div
          className={`${styles.scrollEdgeShadow} ${styles.scrollEdgeEnd}`}
          data-scroll-edge="end"
          aria-hidden="true"
        />
      )}
    </>
  );
}
