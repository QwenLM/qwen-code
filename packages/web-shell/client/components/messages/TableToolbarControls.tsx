/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';
import { PinIcon, SearchIcon, XIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { Checkbox } from '../ui/checkbox';
import { Label } from '../ui/label';
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip';
import styles from './EnhancedMarkdownTable.module.css';
import { containsInteractiveElement } from './table-global-search';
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
          <span>
            {t('markdownTable.filtersActive', { count: activeFilterCount })}
          </span>
          <XIcon className={styles.activeFiltersClearIcon} aria-hidden="true" />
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
  const isExpanded = expanded || value.length > 0;

  useEffect(() => {
    if (!expanded) return;
    inputRef.current?.focus();
  }, [expanded]);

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
      ? 'markdownTable.controls.unfreezeFirstColumn'
      : 'markdownTable.controls.freezeFirstColumn',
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
        {t('markdownTable.controls.freezeFirstColumn')}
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
  const alignStyle: CSSProperties | undefined = header.textAlign
    ? { textAlign: header.textAlign, flex: '1 1 auto' }
    : undefined;
  const handleSort = () => {
    if (!disabled) onSort();
  };

  if (!header.text.trim()) {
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

  if (containsInteractiveElement(header.content)) {
    return (
      <span
        className={`${styles.headerText} ${styles.headerTextSortable}`}
        data-overflow-tooltip="header"
        data-column-index={columnIndex}
        data-header-sort-label
        style={alignStyle}
        onClick={(event) => {
          if (
            event.target instanceof Element &&
            event.target.closest(INTERACTIVE_DESCENDANT_SELECTOR)
          ) {
            return;
          }
          handleSort();
        }}
      >
        {header.content}
      </span>
    );
  }

  return (
    <button
      type="button"
      className={styles.headerTextButton}
      data-header-sort-label
      data-selection-copy-include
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
