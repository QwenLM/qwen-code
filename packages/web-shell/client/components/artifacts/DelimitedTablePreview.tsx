/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import {
  ArrowDownIcon,
  ArrowUpDownIcon,
  ArrowUpIcon,
  CheckIcon,
  Code2Icon,
  CopyIcon,
  SearchIcon,
  TableIcon,
  XIcon,
} from 'lucide-react';
import { useI18n } from '../../i18n';
import {
  warnClipboardWriteFailure,
  writeClipboardText,
} from '../../utils/clipboard';
import { extractErrorDetail } from '../../utils/errorDetail';
import { useTableSelectionScope } from '../table-selection/TableSelectionAction';
import {
  delimitedSelection,
  nextSpreadsheetCell,
} from '../table-selection/spreadsheet';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { readWorkspaceFileAsBlob, workspaceFileName } from './artifactUtils';
import type { ArtifactWorkspaceActions } from './useArtifactWorkspaceTarget';
import { excelColumnLabel } from './excel-preview-types';
import {
  compareDelimitedCells,
  MAX_DELIMITED_PREVIEW_BYTES,
  MAX_DELIMITED_PREVIEW_CELLS,
  MAX_DELIMITED_PREVIEW_COLUMNS,
  MAX_DELIMITED_PREVIEW_ROWS,
  MAX_DELIMITED_SOURCE_BYTES,
  parseDelimitedTable,
  serializeRowsAsTsv,
} from './delimited-table-parser';
import {
  computeSpreadsheetColumnWidths,
  MAX_RESIZED_SPREADSHEET_COL_WIDTH,
  MIN_SPREADSHEET_COL_WIDTH,
} from './spreadsheet-column-widths';
import { useSpreadsheetColumnResize } from './useSpreadsheetColumnResize';
import {
  SpreadsheetCellInspector,
  type InspectedSpreadsheetCell,
} from './SpreadsheetCellInspector';

const COPY_CONFIRMED_MS = 1500;
const SORTABLE_HEADER_CHROME_PX = 48;

export interface DelimitedTablePreviewProps {
  workspacePath: string;
  artifactVersion?: string;
  workspaceActions?: ArtifactWorkspaceActions;
  previewContent?: string;
  previewSizeBytes?: number;
  mimeType?: string;
  previewOnly?: boolean;
  onLoadError?: (error: string) => void;
  renderSource?: (content: string) => ReactNode;
}

interface IndexedDataRow {
  sourceRowIndex: number;
  cells: string[];
}

export default function DelimitedTablePreview({
  workspacePath,
  artifactVersion,
  workspaceActions,
  previewContent,
  previewSizeBytes,
  mimeType,
  previewOnly,
  onLoadError,
  renderSource,
}: DelimitedTablePreviewProps) {
  const { t } = useI18n();
  const [content, setContent] = useState<string | null>(previewContent ?? null);
  const [sizeBytes, setSizeBytes] = useState<number | undefined>(
    previewSizeBytes,
  );
  const [error, setError] = useState<string | undefined>();
  const [attempt, setAttempt] = useState(0);
  const [viewMode, setViewMode] = useState<'table' | 'source'>('table');
  const [firstRowHeader, setFirstRowHeader] = useState(true);
  const [searchQuery, setSearchQuery] = useState('');
  const [sortState, setSortState] = useState<{
    column: number;
    direction: 'asc' | 'desc';
  }>();
  const scope = useTableSelectionScope();
  const [selectedCoord, setSelectedCoord] = useState<{
    sourceRowIndex: number;
    row: number;
    col: number;
    anchor?: { row: number; col: number };
  }>();
  const pendingFocusRef = useRef<{
    row: number;
    col: number;
    scope?: string;
  } | null>(null);
  const [tableCopied, setTableCopied] = useState(false);

  const onLoadErrorRef = useRef(onLoadError);
  onLoadErrorRef.current = onLoadError;
  const tRef = useRef(t);
  tRef.current = t;
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const copyGenRef = useRef(0);

  useEffect(
    () => () => {
      copyGenRef.current += 1;
      if (copyTimerRef.current !== undefined) {
        clearTimeout(copyTimerRef.current);
      }
    },
    [],
  );

  useEffect(() => {
    let cancelled = false;
    setError(undefined);

    if (previewContent !== undefined) {
      const measuredBytes =
        previewSizeBytes ?? new TextEncoder().encode(previewContent).byteLength;
      setSizeBytes(measuredBytes);
      setContent(previewContent);
      return undefined;
    }

    if (previewOnly || !workspaceActions) {
      setContent(null);
      return undefined;
    }

    setContent(null);
    setSizeBytes(undefined);

    const load = async () => {
      const stat = await workspaceActions.stat(workspacePath);
      if (cancelled) return;
      if (stat.type === 'directory') {
        throw new Error(
          'Directories cannot be opened or downloaded as artifacts.',
        );
      }
      if (stat.sizeBytes > MAX_DELIMITED_PREVIEW_BYTES) {
        throw new Error(tRef.current('csv.tooLarge'));
      }
      const initial = await workspaceActions.readWorkspaceFile(workspacePath, {
        maxBytes: 256 * 1024,
      });
      if (cancelled) return;
      if (!initial.truncated) {
        setSizeBytes(initial.sizeBytes ?? stat.sizeBytes);
        setContent(initial.content);
        return;
      }
      const blob = await readWorkspaceFileAsBlob(
        (filePath, opts) => workspaceActions.readFileBytes(filePath, opts),
        workspacePath,
        'text/plain',
        {
          statFile: (filePath) => workspaceActions.stat(filePath),
          initialStat: stat,
          isCancelled: () => cancelled,
          maxBytes: MAX_DELIMITED_PREVIEW_BYTES,
        },
      );
      if (cancelled) return;
      const decoded = new TextDecoder(initial.encoding || 'utf-8').decode(
        await blob.arrayBuffer(),
      );
      if (cancelled) return;
      setSizeBytes(blob.size);
      setContent(decoded);
    };

    void load().catch((reason: unknown) => {
      if (cancelled) return;
      const message = extractErrorDetail(reason);
      setError(message);
      onLoadErrorRef.current?.(message);
    });

    return () => {
      cancelled = true;
    };
  }, [
    workspacePath,
    artifactVersion,
    workspaceActions,
    previewContent,
    previewSizeBytes,
    previewOnly,
    attempt,
  ]);

  const overBudget =
    content !== null && (sizeBytes ?? 0) > MAX_DELIMITED_PREVIEW_BYTES;

  const parsed = useMemo(() => {
    if (content === null || overBudget) return undefined;
    return parseDelimitedTable(content, { workspacePath, mimeType });
  }, [content, overBudget, workspacePath, mimeType]);

  const headerCells = useMemo<string[]>(() => {
    if (!parsed || parsed.columnCount === 0) return [];
    if (firstRowHeader && parsed.rows.length > 0) {
      const firstRow = parsed.rows[0]!;
      return Array.from(
        { length: parsed.columnCount },
        (_, col) => firstRow[col] ?? '',
      );
    }
    return Array.from({ length: parsed.columnCount }, (_, col) =>
      excelColumnLabel(col),
    );
  }, [parsed, firstRowHeader]);

  const allDataRows = useMemo<IndexedDataRow[]>(() => {
    if (!parsed) return [];
    const startIndex = firstRowHeader && parsed.rows.length > 0 ? 1 : 0;
    const result: IndexedDataRow[] = [];
    for (let i = startIndex; i < parsed.rows.length; i++) {
      result.push({ sourceRowIndex: i, cells: parsed.rows[i]! });
    }
    return result;
  }, [parsed, firstRowHeader]);

  const normalizedQuery = searchQuery.trim().toLowerCase();

  const activeSortState =
    sortState && parsed && sortState.column < parsed.columnCount
      ? sortState
      : undefined;

  const visibleRows = useMemo<IndexedDataRow[]>(() => {
    const filtered = normalizedQuery
      ? allDataRows.filter((row) =>
          row.cells.some((cell) =>
            cell.toLowerCase().includes(normalizedQuery),
          ),
        )
      : allDataRows;

    if (!activeSortState) return filtered;
    const { column, direction } = activeSortState;
    const sign = direction === 'asc' ? 1 : -1;
    return [...filtered].sort((left, right) => {
      const leftVal = left.cells[column] ?? '';
      const rightVal = right.cells[column] ?? '';
      const leftEmpty = leftVal.trim().length === 0;
      const rightEmpty = rightVal.trim().length === 0;
      if (leftEmpty && rightEmpty) {
        return left.sourceRowIndex - right.sourceRowIndex;
      }
      if (leftEmpty) return 1;
      if (rightEmpty) return -1;
      const cmp = compareDelimitedCells(leftVal, rightVal);
      return cmp !== 0
        ? cmp * sign
        : left.sourceRowIndex - right.sourceRowIndex;
    });
  }, [allDataRows, normalizedQuery, activeSortState]);

  const baseColumnWidths = useMemo(() => {
    if (!parsed || parsed.columnCount === 0) return [];
    return computeSpreadsheetColumnWidths({
      columnCount: parsed.columnCount,
      rowCount: allDataRows.length,
      getHeaderText: (col) => headerCells[col] || excelColumnLabel(col),
      getCellText: (row, col) => allDataRows[row]?.cells[col] ?? '',
      headerChromePx: SORTABLE_HEADER_CHROME_PX,
    });
  }, [parsed, allDataRows, headerCells]);

  const getCellText = useCallback(
    (row: number, col: number) => allDataRows[row]?.cells[col] ?? '',
    [allDataRows],
  );
  const getHeaderText = useCallback(
    (col: number) => headerCells[col] || excelColumnLabel(col),
    [headerCells],
  );

  const {
    columnWidths,
    totalColumnsWidth,
    handleResizeStart,
    handleResizeAutoFit,
    handleResizeKeyDown,
    resetWidths,
  } = useSpreadsheetColumnResize({
    baseColumnWidths,
    rowCount: allDataRows.length,
    getCellText,
    getHeaderText,
    headerChromePx: SORTABLE_HEADER_CHROME_PX,
  });

  // Reset interactive view state when opening a different file.
  useEffect(() => {
    copyGenRef.current += 1;
    if (copyTimerRef.current !== undefined) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = undefined;
    }
    setViewMode('table');
    setFirstRowHeader(true);
    setSearchQuery('');
    setSortState(undefined);
    pendingFocusRef.current = null;
    setSelectedCoord(undefined);
    resetWidths();
    setTableCopied(false);
  }, [workspacePath, artifactVersion, resetWidths]);

  const handleSortToggle = useCallback((col: number) => {
    setSortState((prev) => {
      if (!prev || prev.column !== col) {
        return { column: col, direction: 'asc' };
      }
      if (prev.direction === 'asc') {
        return { column: col, direction: 'desc' };
      }
      return undefined;
    });
  }, []);

  const handleCopyTable = useCallback(() => {
    if (!parsed || parsed.columnCount === 0) return;
    const rowsToCopy: string[][] = [];
    if (firstRowHeader && parsed.rows.length > 0) {
      rowsToCopy.push(headerCells);
    }
    for (const row of visibleRows) {
      rowsToCopy.push(row.cells);
    }
    const tsv = serializeRowsAsTsv(rowsToCopy, parsed.columnCount);
    const gen = ++copyGenRef.current;
    void writeClipboardText(tsv)
      .then(() => {
        if (copyGenRef.current !== gen) return;
        setTableCopied(true);
        if (copyTimerRef.current !== undefined) {
          clearTimeout(copyTimerRef.current);
        }
        copyTimerRef.current = setTimeout(() => {
          copyTimerRef.current = undefined;
          if (copyGenRef.current === gen) {
            setTableCopied(false);
          }
        }, COPY_CONFIRMED_MS);
      })
      .catch(warnClipboardWriteFailure);
  }, [parsed, firstRowHeader, headerCells, visibleRows]);

  const selectionScopeRef = useRef(scope);
  useLayoutEffect(() => {
    const scopeChanged = selectionScopeRef.current !== scope;
    selectionScopeRef.current = scope;
    setSelectedCoord((current) => {
      if (!current) return current;
      if (
        scopeChanged ||
        current.anchor ||
        current.col >= (parsed?.columnCount ?? 0)
      ) {
        return undefined;
      }
      const row = visibleRows.findIndex(
        (candidate) => candidate.sourceRowIndex === current.sourceRowIndex,
      );
      if (row < 0) return undefined;
      return row === current.row ? current : { ...current, row };
    });
  }, [parsed, visibleRows, scope]);
  const select = (row: number, col: number, extend: boolean) => {
    const anchor =
      extend && selectedCoord
        ? (selectedCoord.anchor ?? {
            row: selectedCoord.row,
            col: selectedCoord.col,
          })
        : undefined;
    setSelectedCoord({
      row,
      col,
      anchor:
        anchor && (anchor.row !== row || anchor.col !== col)
          ? anchor
          : undefined,
      sourceRowIndex: visibleRows[row]!.sourceRowIndex,
    });
  };
  const range = delimitedSelection(
    selectedCoord,
    visibleRows,
    headerCells,
    searchQuery,
    activeSortState,
  );
  const inspectedCell = useMemo<InspectedSpreadsheetCell | undefined>(() => {
    if (!selectedCoord || !parsed) return undefined;
    if (selectedCoord.col < 0 || selectedCoord.col >= parsed.columnCount) {
      return undefined;
    }
    const row = parsed.rows[selectedCoord.sourceRowIndex];
    if (!row) return undefined;
    const colLabel = excelColumnLabel(selectedCoord.col);
    const columnName =
      firstRowHeader && parsed.rows.length > 0
        ? headerCells[selectedCoord.col] || colLabel
        : undefined;
    return {
      address: `${colLabel}${selectedCoord.sourceRowIndex + 1}`,
      columnName,
      text: row[selectedCoord.col] ?? '',
    };
  }, [selectedCoord, parsed, firstRowHeader, headerCells]);

  const scrollRef = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer({
    count: visibleRows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 29,
    paddingStart: 32,
    overscan: 5,
  });
  const virtualRows = virtualizer.getVirtualItems();
  const hasMountedSelectedCell =
    selectedCoord !== undefined &&
    selectedCoord.col >= 0 &&
    selectedCoord.col < columnWidths.length &&
    virtualRows.some(
      (vr) =>
        visibleRows[vr.index]?.sourceRowIndex === selectedCoord.sourceRowIndex,
    );
  const firstMountedRow = virtualRows[0]?.index ?? 0;
  const lastMountedRow = (virtualRows.at(-1)?.index ?? -1) + 1;
  useEffect(() => {
    const pending = pendingFocusRef.current;
    if (!pending) return;
    if (pending.scope !== scope) {
      pendingFocusRef.current = null;
      return;
    }
    const scroller = scrollRef.current;
    if (!scroller) return;
    const cell = scroller.querySelector<HTMLTableCellElement>(
      `tbody tr[data-index="${pending.row}"] td[data-col="${pending.col}"]`,
    );
    if (!cell) return;
    pendingFocusRef.current = null;
    cell.focus({ preventScroll: true });
    const cellRect = cell.getBoundingClientRect();
    const viewport = scroller.getBoundingClientRect();
    const header =
      scroller.querySelector('thead')?.getBoundingClientRect().height ?? 0;
    const gutter =
      cell.parentElement?.querySelector('th')?.getBoundingClientRect().width ??
      0;
    const visibleLeft = viewport.left + scroller.clientLeft + gutter;
    const visibleRight =
      viewport.left + scroller.clientLeft + scroller.clientWidth;
    if (
      cellRect.left < visibleLeft ||
      cellRect.width > visibleRight - visibleLeft
    ) {
      scroller.scrollLeft += cellRect.left - visibleLeft;
    } else if (cellRect.right > visibleRight) {
      scroller.scrollLeft += cellRect.right - visibleRight;
    }
    const visibleTop = viewport.top + scroller.clientTop + header;
    const visibleBottom =
      viewport.top + scroller.clientTop + scroller.clientHeight;
    if (
      cellRect.top < visibleTop ||
      cellRect.height > visibleBottom - visibleTop
    ) {
      scroller.scrollTop += cellRect.top - visibleTop;
    } else if (cellRect.bottom > visibleBottom) {
      scroller.scrollTop += cellRect.bottom - visibleBottom;
    }
  }, [firstMountedRow, lastMountedRow, scope, selectedCoord]);

  const fileLabel = workspaceFileName(workspacePath) ?? workspacePath;
  const maxRowNumber = Math.max(parsed?.rows.length ?? 1, 1);
  const gutterWidth = `max(48px, calc(${String(maxRowNumber).length}ch + 0.75rem + 1px))`;
  const sourceExceedsLimit = (sizeBytes ?? 0) > MAX_DELIMITED_SOURCE_BYTES;

  const searchPlaceholder = t(
    parsed?.truncated ? 'csv.searchPreview' : 'csv.searchPlaceholder',
  );
  const truncationMessage = useMemo(() => {
    if (!parsed?.truncated) return undefined;
    switch (parsed.truncatedReason) {
      case 'columns':
        return t('csv.truncatedColumns', {
          columns: MAX_DELIMITED_PREVIEW_COLUMNS.toLocaleString(),
        });
      case 'rows':
        return t('csv.truncatedRows', {
          rows: MAX_DELIMITED_PREVIEW_ROWS.toLocaleString(),
        });
      default:
        return t('csv.truncatedCells', {
          cells: MAX_DELIMITED_PREVIEW_CELLS.toLocaleString(),
        });
    }
  }, [parsed, t]);

  return (
    <div
      data-web-shell-delimited-preview
      className="flex h-full min-h-0 min-w-0 flex-1 flex-col bg-background text-foreground has-[[data-web-shell-analysis-panel]]:grid has-[[data-web-shell-analysis-panel]]:grid-cols-1 has-[[data-web-shell-analysis-panel]]:grid-rows-[auto_auto_auto_minmax(0,1fr)] has-[[data-web-shell-analysis-panel]]:overflow-y-auto"
    >
      <div className="flex min-w-0 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border px-2.5 py-1.5">
        <div className="flex flex-wrap items-center gap-2">
          <div
            role="group"
            aria-label={t('csv.viewMode')}
            className="inline-flex items-center rounded-md border border-border bg-muted/40 p-0.5"
          >
            <Button
              type="button"
              variant={viewMode === 'table' ? 'secondary' : 'ghost'}
              size="sm"
              className="h-6 gap-1 px-2 text-xs [@media(any-pointer:coarse)]:h-7"
              aria-pressed={viewMode === 'table'}
              onClick={() => setViewMode('table')}
            >
              <TableIcon className="h-3.5 w-3.5" aria-hidden="true" />
              {t('csv.viewTable')}
            </Button>
            <Button
              type="button"
              variant={viewMode === 'source' ? 'secondary' : 'ghost'}
              size="sm"
              className="h-6 gap-1 px-2 text-xs [@media(any-pointer:coarse)]:h-7"
              aria-pressed={viewMode === 'source'}
              onClick={() => setViewMode('source')}
            >
              <Code2Icon className="h-3.5 w-3.5" aria-hidden="true" />
              {t('csv.viewSource')}
            </Button>
          </div>
          {parsed && (
            <>
              <span
                data-web-shell-delimited-format
                className="inline-flex items-center rounded border border-border bg-muted/40 px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground"
              >
                {parsed.delimiter === '\t' ? 'TSV' : 'CSV'}
              </span>
              <span
                className={`text-xs tabular-nums ${parsed.truncated ? 'text-foreground' : 'text-muted-foreground'}`}
                aria-live="polite"
              >
                {parsed.truncated
                  ? t('csv.previewCount', {
                      count: allDataRows.length,
                      columns: parsed.columnCount,
                      ...(normalizedQuery && { matched: visibleRows.length }),
                    })
                  : normalizedQuery
                    ? t('csv.filteredRowCount', {
                        matched: visibleRows.length.toLocaleString(),
                        total: allDataRows.length,
                      })
                    : t('csv.rowCount', { count: allDataRows.length })}
              </span>
            </>
          )}
        </div>

        {viewMode === 'table' && parsed && parsed.columnCount > 0 && (
          <div className="flex w-full min-w-0 flex-wrap items-center gap-1.5 sm:w-auto">
            <div
              className={`relative flex flex-1 items-center sm:w-44 sm:flex-none ${parsed.truncated ? 'basis-full sm:basis-auto' : 'min-w-28'}`}
            >
              <SearchIcon
                className="pointer-events-none absolute left-2 h-3.5 w-3.5 text-muted-foreground"
                aria-hidden="true"
              />
              <Input
                type="search"
                value={searchQuery}
                onChange={(event) => setSearchQuery(event.target.value)}
                placeholder={searchPlaceholder}
                aria-label={searchPlaceholder}
                className="h-7 w-full pr-7 pl-7 text-xs [@media(any-pointer:coarse)]:h-8"
              />
              {searchQuery && (
                <button
                  type="button"
                  aria-label={t('csv.clearSearch')}
                  onClick={() => setSearchQuery('')}
                  className="absolute right-1.5 inline-flex h-5 w-5 items-center justify-center rounded text-muted-foreground hover:text-foreground"
                >
                  <XIcon className="h-3 w-3" aria-hidden="true" />
                </button>
              )}
            </div>
            <Button
              type="button"
              variant={firstRowHeader ? 'secondary' : 'outline'}
              size="sm"
              className="h-7 px-2 text-xs [@media(any-pointer:coarse)]:h-8"
              aria-pressed={firstRowHeader}
              onClick={() => {
                setFirstRowHeader((prev) => !prev);
                setSortState(undefined);
                setSelectedCoord(undefined);
              }}
            >
              {t('csv.firstRowHeader')}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 gap-1 px-2 text-xs [@media(any-pointer:coarse)]:h-8"
              onClick={handleCopyTable}
            >
              {tableCopied ? (
                <CheckIcon className="h-3.5 w-3.5" aria-hidden="true" />
              ) : (
                <CopyIcon className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              <span aria-live="polite">
                {tableCopied
                  ? t(
                      parsed.truncated
                        ? 'csv.previewCopied'
                        : 'spreadsheet.copied',
                    )
                  : t(parsed.truncated ? 'csv.copyPreview' : 'csv.copyTable')}
              </span>
            </Button>
          </div>
        )}
      </div>

      {error ? (
        <div role="alert" className="space-y-3 p-4 text-sm">
          <p>{error}</p>
          {previewContent === undefined && workspaceActions && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => setAttempt((value) => value + 1)}
            >
              {t('common.retry')}
            </Button>
          )}
        </div>
      ) : content === null ? (
        <div role="status" className="p-4 text-sm text-muted-foreground">
          {t('common.loading')}
        </div>
      ) : viewMode === 'source' ? (
        sourceExceedsLimit ? (
          <div role="status" className="p-4 text-sm text-muted-foreground">
            {t('csv.sourceTooLarge')}
          </div>
        ) : renderSource ? (
          <div className="relative min-h-0 flex-1 overflow-auto">
            {renderSource(content)}
          </div>
        ) : (
          <pre
            data-web-shell-delimited-source
            className="min-h-0 flex-1 overflow-auto p-3 font-mono text-xs whitespace-pre-wrap break-words text-foreground"
          >
            {content}
          </pre>
        )
      ) : overBudget ? (
        <div role="status" className="p-4 text-sm text-muted-foreground">
          {t('csv.tooLarge')}
        </div>
      ) : !parsed || parsed.rows.length === 0 || parsed.columnCount === 0 ? (
        <div className="p-4 text-sm text-muted-foreground">
          {t('csv.empty')}
        </div>
      ) : (
        <>
          {truncationMessage && (
            <p
              role="status"
              className="shrink-0 border-b border-border px-3 py-1.5 text-xs text-foreground"
            >
              {truncationMessage}{' '}
              {t(
                firstRowHeader
                  ? 'csv.previewWithHeader'
                  : 'csv.previewWithoutHeader',
              )}
            </p>
          )}
          <SpreadsheetCellInspector
            cell={inspectedCell}
            selection={
              range && {
                source: parsed.delimiter === '\t' ? 'TSV' : 'CSV',
                path: workspacePath,
                version: artifactVersion,
                previewTruncated: parsed.truncated,
                ...range.sample,
              }
            }
            onClear={() => setSelectedCoord(undefined)}
          />
          {visibleRows.length === 0 && normalizedQuery ? (
            <div className="p-4 text-sm text-muted-foreground">
              {t(parsed.truncated ? 'csv.noPreviewMatches' : 'csv.noMatches')}
            </div>
          ) : (
            <div
              ref={scrollRef}
              dir="ltr"
              data-web-shell-delimited-scroll
              className="col-start-1 row-start-4 min-h-0 flex-1 overflow-auto [overflow-anchor:none] [&[inert]]:invisible"
              tabIndex={0}
              role="region"
              aria-label={t('csv.tableRegion', { name: fileLabel })}
            >
              <table
                aria-label={fileLabel}
                aria-rowcount={visibleRows.length + 1}
                className="min-w-full table-fixed border-separate border-spacing-0 text-sm tabular-nums"
                style={{
                  width: `calc(${gutterWidth} + ${totalColumnsWidth}px)`,
                }}
              >
                <colgroup>
                  <col style={{ width: gutterWidth }} />
                  {columnWidths.map((width, c) => (
                    <col key={c} style={{ width: `${width}px` }} />
                  ))}
                  <col />
                </colgroup>
                <thead className="sticky top-0 z-20 bg-muted">
                  <tr aria-rowindex={1}>
                    <th
                      className="sticky left-0 z-10 border-b border-r border-border bg-muted px-2 py-1 text-right font-normal text-muted-foreground"
                      aria-label={t('excel.row')}
                    >
                      #
                    </th>
                    {columnWidths.map((_, col) => {
                      const colLabel = excelColumnLabel(col);
                      const headerTitle =
                        firstRowHeader && parsed.rows.length > 0
                          ? headerCells[col] || colLabel
                          : colLabel;
                      const isSorted = activeSortState?.column === col;
                      const ariaSort = isSorted
                        ? activeSortState.direction === 'asc'
                          ? 'ascending'
                          : 'descending'
                        : 'none';
                      return (
                        <th
                          key={col}
                          scope="col"
                          aria-label={headerTitle}
                          aria-sort={ariaSort}
                          className="relative border-b border-r border-border p-0 text-left font-medium text-foreground select-none"
                        >
                          <button
                            type="button"
                            onClick={() => handleSortToggle(col)}
                            aria-label={t('csv.sortColumn', {
                              column: headerTitle,
                            })}
                            title={headerTitle}
                            className="flex w-full items-center gap-1.5 px-2 py-1.5 text-left text-xs font-medium hover:bg-muted-foreground/10"
                          >
                            {firstRowHeader && parsed.rows.length > 0 && (
                              <span
                                aria-hidden="true"
                                className="shrink-0 font-mono text-[10px] font-normal text-muted-foreground"
                              >
                                {colLabel}
                              </span>
                            )}
                            <span className="min-w-0 flex-1 truncate">
                              {headerTitle}
                            </span>
                            {isSorted ? (
                              activeSortState.direction === 'asc' ? (
                                <ArrowUpIcon
                                  className="h-3 w-3 shrink-0 text-foreground"
                                  aria-hidden="true"
                                />
                              ) : (
                                <ArrowDownIcon
                                  className="h-3 w-3 shrink-0 text-foreground"
                                  aria-hidden="true"
                                />
                              )
                            ) : (
                              <ArrowUpDownIcon
                                className="h-3 w-3 shrink-0 text-muted-foreground/50"
                                aria-hidden="true"
                              />
                            )}
                          </button>
                          <div
                            role="separator"
                            tabIndex={0}
                            aria-orientation="vertical"
                            aria-label={t('spreadsheet.resizeColumn', {
                              column: headerTitle,
                            })}
                            aria-valuemin={MIN_SPREADSHEET_COL_WIDTH}
                            aria-valuemax={MAX_RESIZED_SPREADSHEET_COL_WIDTH}
                            aria-valuenow={columnWidths[col]}
                            onPointerDown={(event) =>
                              handleResizeStart(col, event)
                            }
                            onDoubleClick={(event) => {
                              event.preventDefault();
                              event.stopPropagation();
                              handleResizeAutoFit(col);
                            }}
                            onKeyDown={(event) =>
                              handleResizeKeyDown(col, event)
                            }
                            className="absolute top-0 right-0 bottom-0 w-2 cursor-col-resize touch-none hover:bg-ring/40 focus-visible:bg-ring/60 focus-visible:outline-none"
                          />
                        </th>
                      );
                    })}
                    <th
                      aria-hidden="true"
                      className="border-b border-border bg-muted"
                    />
                  </tr>
                </thead>
                <tbody>
                  <tr aria-hidden="true">
                    <td
                      colSpan={parsed.columnCount + 2}
                      style={{
                        height: Math.max(0, (virtualRows[0]?.start ?? 32) - 32),
                        padding: 0,
                        border: 0,
                      }}
                    />
                  </tr>
                  {virtualRows.map((virtualRow) => {
                    const row = visibleRows[virtualRow.index]!;
                    return (
                      <tr
                        key={row.sourceRowIndex}
                        data-index={virtualRow.index}
                        ref={virtualizer.measureElement}
                        aria-rowindex={virtualRow.index + 2}
                      >
                        <th
                          scope="row"
                          className="sticky left-0 z-10 border-b border-r border-border bg-muted whitespace-nowrap px-1.5 py-1 text-right font-normal text-muted-foreground"
                        >
                          {row.sourceRowIndex + 1}
                        </th>
                        {columnWidths.map((_, col) => {
                          const cellText = row.cells[col] ?? '';
                          const isSelected = range?.includes(
                            virtualRow.index,
                            col,
                          );
                          const focused =
                            selectedCoord?.row === virtualRow.index &&
                            selectedCoord.col === col;
                          return (
                            <td
                              key={col}
                              data-col={col}
                              tabIndex={
                                focused ||
                                (!hasMountedSelectedCell &&
                                  virtualRow.index ===
                                    (virtualRows[0]?.index ?? 0) &&
                                  col === 0)
                                  ? 0
                                  : -1
                              }
                              data-selected={isSelected ? 'true' : undefined}
                              title={cellText || undefined}
                              onClick={(event) => {
                                pendingFocusRef.current = null;
                                select(virtualRow.index, col, event.shiftKey);
                              }}
                              onKeyDown={(event) => {
                                const next =
                                  event.altKey || event.metaKey || event.ctrlKey
                                    ? undefined
                                    : nextSpreadsheetCell(
                                        event.key,
                                        virtualRow.index,
                                        col,
                                        visibleRows.length,
                                        columnWidths.length,
                                        [],
                                      );
                                if (next) {
                                  event.preventDefault();
                                  pendingFocusRef.current = {
                                    ...next,
                                    scope,
                                  };
                                  select(next.row, next.col, event.shiftKey);
                                  if (
                                    typeof scrollRef.current?.scrollTo ===
                                    'function'
                                  ) {
                                    virtualizer.scrollToIndex(next.row, {
                                      align: 'auto',
                                    });
                                  }
                                } else if (
                                  event.key === 'Enter' ||
                                  event.key === ' '
                                ) {
                                  event.preventDefault();
                                  pendingFocusRef.current = null;
                                  select(virtualRow.index, col, event.shiftKey);
                                } else if (
                                  event.key === 'Escape' &&
                                  selectedCoord
                                ) {
                                  event.preventDefault();
                                  event.stopPropagation();
                                  pendingFocusRef.current = null;
                                  setSelectedCoord(undefined);
                                }
                              }}
                              className={`cursor-cell border-b border-r border-border bg-card px-2 py-1 align-top whitespace-pre-wrap break-words text-foreground ${
                                isSelected
                                  ? 'shadow-[inset_0_0_0_2px_var(--ring)]'
                                  : ''
                              }`}
                            >
                              {cellText}
                            </td>
                          );
                        })}
                        <td
                          aria-hidden="true"
                          className="border-b border-border"
                        />
                      </tr>
                    );
                  })}
                  <tr aria-hidden="true">
                    <td
                      colSpan={parsed.columnCount + 2}
                      style={{
                        height: Math.max(
                          0,
                          virtualizer.getTotalSize() -
                            (virtualRows.at(-1)?.end ?? 32),
                        ),
                        padding: 0,
                        border: 0,
                      }}
                    />
                  </tr>
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </div>
  );
}
