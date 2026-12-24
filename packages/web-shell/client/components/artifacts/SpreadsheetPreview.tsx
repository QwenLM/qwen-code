import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { ChevronLeftIcon, ChevronRightIcon, DownloadIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../ui/tabs';
import { extractErrorDetail } from '../../utils/errorDetail';
import {
  downloadWorkspaceFile,
  readWorkspaceFileAsBlob,
} from './artifactUtils';
import type { ArtifactWorkspaceActions } from './useArtifactWorkspaceTarget';
import { useTableSelectionScope } from '../table-selection/TableSelectionAction';
import { nextSpreadsheetCell } from '../table-selection/spreadsheet';
import ExcelWorker from './excel-preview.worker?worker&inline';
import {
  excelColumnLabel,
  MAX_EXCEL_PREVIEW_BYTES,
  MAX_EXCEL_PREVIEW_CELLS,
  type ExcelPreviewCell,
  type ExcelPreviewResult,
  type ExcelPreviewWorkbookInfo,
  type ExcelPreviewSheet,
} from './excel-preview-types';
import {
  computeSpreadsheetColumnWidths,
  excelCharWidthToPx,
  MAX_RESIZED_SPREADSHEET_COL_WIDTH,
  MIN_SPREADSHEET_COL_WIDTH,
} from './spreadsheet-column-widths';
import { useSpreadsheetColumnResize } from './useSpreadsheetColumnResize';
import {
  SpreadsheetCellInspector,
  type InspectedSpreadsheetCell,
} from './SpreadsheetCellInspector';

const MAX_VISIBLE_SHEET_TABS = 50;

export default function SpreadsheetPreview({
  workspacePath,
  workspaceActions,
  data,
  artifactVersion,
}: {
  workspacePath: string;
  workspaceActions?: ArtifactWorkspaceActions;
  data?: Blob;
  artifactVersion?: string;
}) {
  const { t, isRtl } = useI18n();
  const [workbook, setWorkbook] = useState<ExcelPreviewWorkbookInfo>();
  const [selectedSheet, setSelectedSheet] = useState<{
    index: number;
    sheet: ExcelPreviewSheet;
  }>();
  const [error, setError] = useState<string>();
  const [downloadUrl, setDownloadUrl] = useState<string>();
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const [sheetIndex, setSheetIndex] = useState(0);
  const workerRef = useRef<Worker | undefined>(undefined);
  const requestedSheetRef = useRef<number | undefined>(undefined);
  const sheetTimeoutRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const ownerRef = useRef<object | undefined>(undefined);
  const sheetTabsRef = useRef<HTMLDivElement>(null);
  const focusSheetTabRef = useRef(false);
  useEffect(() => {
    const active = sheetTabsRef.current?.querySelector<HTMLButtonElement>(
      '[data-state="active"]',
    );
    active?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    if (focusSheetTabRef.current) {
      focusSheetTabRef.current = false;
      active?.focus();
    }
  }, [sheetIndex]);
  useEffect(() => {
    const owner = {};
    ownerRef.current = owner;
    let cancelled = false;
    let failed = false;
    let worker: Worker | undefined;
    let loadTimeout: ReturnType<typeof setTimeout> | undefined;
    let url: string | undefined;
    setWorkbook(undefined);
    setError(undefined);
    setDownloadUrl(undefined);
    setDownloading(false);
    setDownloadError(undefined);
    setSheetIndex(0);
    setSelectedSheet(undefined);
    requestedSheetRef.current = undefined;
    const fail = (message: string) => {
      if (cancelled || failed) return;
      failed = true;
      worker?.terminate();
      clearTimeout(loadTimeout);
      setError(message);
    };
    const load = async () => {
      const blob =
        data ??
        (await readWorkspaceFileAsBlob(
          workspaceActions!.readFileBytes,
          workspacePath,
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          {
            statFile: async (path) => {
              const stat = await workspaceActions!.stat(path);
              if (stat.sizeBytes > MAX_EXCEL_PREVIEW_BYTES)
                throw new Error(t('excel.tooLarge'));
              return stat;
            },
            isCancelled: () => cancelled,
            maxBytes: MAX_EXCEL_PREVIEW_BYTES,
          },
        ));
      if (cancelled) return;
      url = URL.createObjectURL(blob);
      setDownloadUrl(url);
      if (blob.size > MAX_EXCEL_PREVIEW_BYTES) {
        fail(t('excel.tooLarge'));
        return;
      }
      const bytes = await blob.arrayBuffer();
      if (cancelled) return;
      worker = new ExcelWorker();
      workerRef.current = worker;
      worker.onmessage = (event: MessageEvent<ExcelPreviewResult>) => {
        if (cancelled || failed) return;
        const result = event.data;
        if (result.type === 'error') {
          fail(t('excel.invalid'));
        } else if (result.type === 'loaded') {
          clearTimeout(loadTimeout);
          setWorkbook(result.workbook);
        } else if (result.index === requestedSheetRef.current) {
          clearTimeout(sheetTimeoutRef.current);
          setSelectedSheet({ index: result.index, sheet: result.sheet });
        }
      };
      worker.onerror = () => fail(t('excel.invalid'));
      loadTimeout = setTimeout(() => fail(t('excel.timeout')), 30000);
      worker.postMessage({ type: 'load', data: bytes }, [bytes]);
    };
    void load().catch((reason: unknown) => fail(extractErrorDetail(reason)));
    return () => {
      cancelled = true;
      ownerRef.current = undefined;
      worker?.terminate();
      clearTimeout(loadTimeout);
      if (workerRef.current === worker) workerRef.current = undefined;
      if (url) URL.revokeObjectURL(url);
    };
  }, [data, workspacePath, workspaceActions, artifactVersion, attempt, t]);

  useEffect(() => {
    const worker = workerRef.current;
    if (!workbook?.sheetNames.length || !worker || error) return;
    requestedSheetRef.current = sheetIndex;
    setSelectedSheet(undefined);
    const timeout = setTimeout(() => {
      requestedSheetRef.current = undefined;
      worker.terminate();
      setError(t('excel.timeout'));
    }, 30000);
    sheetTimeoutRef.current = timeout;
    worker.postMessage({ type: 'sheet', index: sheetIndex });
    return () => clearTimeout(timeout);
  }, [workbook, sheetIndex, error, t]);

  const sheet =
    selectedSheet?.index === sheetIndex ? selectedSheet.sheet : undefined;

  const sheetTabStart =
    Math.floor(sheetIndex / MAX_VISIBLE_SHEET_TABS) * MAX_VISIBLE_SHEET_TABS;
  const sheetTabEnd = Math.min(
    sheetTabStart + MAX_VISIBLE_SHEET_TABS,
    workbook?.sheetNames.length ?? 0,
  );

  return (
    <Tabs
      value={String(sheetIndex)}
      onValueChange={(value) => setSheetIndex(Number(value))}
      data-web-shell-excel-preview
      className="h-full min-h-0 min-w-0 flex-1 gap-0 bg-background text-foreground"
    >
      <div className="flex min-w-0 items-end gap-2 border-b border-border">
        {workbook && workbook.sheetNames.length > MAX_VISIBLE_SHEET_TABS && (
          <Button
            variant="ghost"
            size="icon"
            className="h-6 w-6 shrink-0"
            aria-label={t('excel.previousWorksheets')}
            disabled={!!error || sheetTabStart === 0}
            onClick={() => setSheetIndex(sheetTabStart - 1)}
          >
            <ChevronLeftIcon className="rtl:-scale-x-100" />
          </Button>
        )}
        {workbook && workbook.sheetNames.length > 0 ? (
          <TabsList
            ref={sheetTabsRef}
            variant="line"
            aria-label={t('excel.worksheet')}
            className="-mb-px min-w-0 flex-1 justify-start gap-1 overflow-x-auto p-0 group-data-horizontal/tabs:h-6"
            onKeyDownCapture={(event) => {
              if (error) return;
              const nextKey = isRtl ? 'ArrowLeft' : 'ArrowRight';
              const prevKey = isRtl ? 'ArrowRight' : 'ArrowLeft';
              const next =
                event.key === nextKey
                  ? Math.min(sheetIndex + 1, workbook.sheetNames.length - 1)
                  : event.key === prevKey
                    ? Math.max(sheetIndex - 1, 0)
                    : event.key === 'Home'
                      ? 0
                      : event.key === 'End'
                        ? workbook.sheetNames.length - 1
                        : undefined;
              if (next !== undefined) {
                event.preventDefault();
                if (next !== sheetIndex) {
                  focusSheetTabRef.current = true;
                  setSheetIndex(next);
                }
              }
            }}
          >
            {workbook.sheetNames
              .slice(sheetTabStart, sheetTabEnd)
              .map((name, offset) => (
                <TabsTrigger
                  key={sheetTabStart + offset}
                  value={String(sheetTabStart + offset)}
                  title={name}
                  disabled={!!error}
                  className="h-6 max-w-48 flex-none rounded-none rounded-t-lg border-border bg-muted/40 px-4 py-0 text-xs font-normal text-foreground after:hidden data-[state=active]:border-b-background data-[state=active]:bg-background data-[state=active]:text-[var(--agent-blue-400)] dark:data-[state=active]:text-[var(--agent-blue-400)]"
                >
                  <span className="truncate">{name}</span>
                </TabsTrigger>
              ))}
          </TabsList>
        ) : (
          <span className="flex-1" />
        )}
        {workbook && workbook.sheetNames.length > MAX_VISIBLE_SHEET_TABS && (
          <Button
            variant="ghost"
            size="icon"
            className="h-6 w-6 shrink-0"
            aria-label={t('excel.nextWorksheets')}
            disabled={!!error || sheetTabEnd === workbook.sheetNames.length}
            onClick={() => setSheetIndex(sheetTabEnd)}
          >
            <ChevronRightIcon className="rtl:-scale-x-100" />
          </Button>
        )}
        {downloadUrl ? (
          <Button variant="ghost" size="sm" asChild>
            <a
              href={downloadUrl}
              download={workspacePath.split(/[/\\]/).pop()}
              onClick={(event) => {
                event.stopPropagation();
                setDownloadError(undefined);
              }}
            >
              <DownloadIcon />
              {t('common.download')}
            </a>
          </Button>
        ) : (
          workspaceActions && (
            <Button
              variant="ghost"
              size="sm"
              disabled={downloading}
              onClick={() => {
                const owner = ownerRef.current;
                setDownloading(true);
                setDownloadError(undefined);
                void downloadWorkspaceFile(
                  workspaceActions,
                  workspacePath,
                  undefined,
                  () => ownerRef.current !== owner,
                )
                  .catch((reason: unknown) => {
                    if (ownerRef.current === owner)
                      setDownloadError(extractErrorDetail(reason));
                  })
                  .finally(() => {
                    if (ownerRef.current === owner) setDownloading(false);
                  });
              }}
            >
              <DownloadIcon />
              {t('common.download')}
            </Button>
          )
        )}
      </div>
      {downloadError && (
        <p role="status" className="px-3 py-2 text-xs text-destructive">
          {downloadError}
        </p>
      )}
      <TabsContent
        value={String(sheetIndex)}
        className="flex min-h-0 flex-1 flex-col pt-2"
      >
        {!error && sheet?.truncated && (
          <p
            role="status"
            className="shrink-0 border-b border-border px-3 py-2 text-xs text-foreground"
          >
            {t('spreadsheet.previewRange', {
              range: `A1:${excelColumnLabel(sheet.columns - 1)}${sheet.rows.length}`,
            })}{' '}
            {t('excel.truncated', {
              cells: MAX_EXCEL_PREVIEW_CELLS.toLocaleString(),
            })}
          </p>
        )}
        {error ? (
          <div role="alert" className="space-y-3 p-4 text-sm">
            <p>{error}</p>
            <Button
              variant="outline"
              size="sm"
              onClick={() => setAttempt((value) => value + 1)}
            >
              {t('common.retry')}
            </Button>
          </div>
        ) : !workbook || (workbook.sheetNames.length > 0 && !sheet) ? (
          <div role="status" className="p-4 text-sm text-muted-foreground">
            {t('common.loading')}
          </div>
        ) : !sheet?.rows.length || !sheet.columns ? (
          <div className="p-4 text-sm text-muted-foreground">
            {t('excel.empty')}
          </div>
        ) : (
          <SpreadsheetTable
            key={sheetIndex}
            sheet={sheet}
            workspacePath={workspacePath}
            artifactVersion={artifactVersion}
          />
        )}
      </TabsContent>
    </Tabs>
  );
}

function resolveSpreadsheetCellStyle(
  style: CSSProperties | undefined,
): CSSProperties {
  if (!style) return {};
  const { color, backgroundColor, ...rest } = style;
  if (color && backgroundColor) {
    return { ...rest, color, backgroundColor };
  }
  if (color && !backgroundColor) {
    // Explicit workbook text colors (such as #000000) assume Excel's white
    // sheet canvas; pair with white so dark text stays legible in dark mode.
    return { ...rest, color, backgroundColor: '#ffffff' };
  }
  // Unstyled cells (or fills stripped for missing foreground) inherit Web
  // Shell semantic theme tokens via className.
  return rest;
}

function SpreadsheetTable({
  sheet,
  workspacePath,
  artifactVersion,
}: {
  sheet: ExcelPreviewSheet;
  workspacePath: string;
  artifactVersion?: string;
}) {
  const { t } = useI18n();
  const scope = useTableSelectionScope();
  const gutterWidth = `max(56px, calc(${String(sheet.rows.length).length}ch + 0.5rem + 1px))`;
  const scrollRef = useRef<HTMLDivElement>(null);
  const [selection, setSelectedCoord] = useState<{
    row: number;
    col: number;
    scope?: string;
  }>();
  const selectedCoord = selection?.scope === scope ? selection : undefined;
  const pendingFocusRef = useRef<{
    row: number;
    col: number;
    scope?: string;
  } | null>(null);

  const baseColumnWidths = useMemo(
    () =>
      computeSpreadsheetColumnWidths({
        columnCount: sheet.columns,
        rowCount: sheet.rows.length,
        explicitWidthsPx: sheet.columnWidths?.map((w) => excelCharWidthToPx(w)),
        getHeaderText: (col) => excelColumnLabel(col),
        getCellText: (row, col) => sheet.rows[row]?.[col]?.text ?? '',
      }),
    [sheet],
  );

  const getCellText = useCallback(
    (row: number, col: number) => sheet.rows[row]?.[col]?.text ?? '',
    [sheet],
  );
  const getHeaderText = useCallback((col: number) => excelColumnLabel(col), []);

  const {
    columnWidths,
    totalColumnsWidth,
    handleResizeStart,
    handleResizeAutoFit,
    handleResizeKeyDown,
  } = useSpreadsheetColumnResize({
    baseColumnWidths,
    rowCount: sheet.rows.length,
    getCellText,
    getHeaderText,
  });

  const inspectedCell = useMemo<InspectedSpreadsheetCell | undefined>(() => {
    if (!selectedCoord) return undefined;
    const { row, col } = selectedCoord;
    const coveringMerge = sheet.merges.find(
      (merge) =>
        row >= merge.top &&
        row <= merge.bottom &&
        col >= merge.left &&
        col <= merge.right,
    );
    const masterRow = coveringMerge ? coveringMerge.top : row;
    const masterCol = coveringMerge ? coveringMerge.left : col;
    const cell = sheet.rows[masterRow]?.[masterCol] ?? null;
    const address = coveringMerge
      ? `${excelColumnLabel(coveringMerge.left)}${coveringMerge.top + 1}:${excelColumnLabel(coveringMerge.right)}${coveringMerge.bottom + 1}`
      : `${excelColumnLabel(col)}${row + 1}`;
    return {
      address,
      text: cell?.text ?? '',
      ...(cell?.formula
        ? { formula: cell.formula, uncalculated: cell.uncalculated }
        : {}),
    };
  }, [selectedCoord, sheet]);

  const virtualizer = useVirtualizer({
    count: sheet.rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 29,
    paddingStart: 29,
    scrollPaddingStart: 29,
    overscan: 5,
  });
  const rows = virtualizer.getVirtualItems();
  const start = rows[0]?.index ?? 0;
  const end = (rows.at(-1)?.index ?? -1) + 1;
  const merged = useMemo(() => {
    const cells = new Map<
      string,
      {
        rowSpan: number;
        colSpan: number;
        masterRow: number;
        masterCol: number;
        cell: ExcelPreviewCell | null;
      } | null
    >();
    // Keep merged content visible when its original master is outside the mounted rows.
    for (const merge of sheet.merges) {
      const top = Math.max(start, merge.top);
      const bottom = Math.min(end - 1, merge.bottom);
      const right = Math.min(sheet.columns - 1, merge.right);
      for (let r = top; r <= bottom; r++) {
        for (let c = merge.left; c <= right; c++) cells.set(`${r}:${c}`, null);
      }
      if (top <= bottom)
        cells.set(`${top}:${merge.left}`, {
          rowSpan: bottom - top + 1,
          colSpan: right - merge.left + 1,
          masterRow: merge.top,
          masterCol: merge.left,
          cell: sheet.rows[merge.top]?.[merge.left] ?? null,
        });
    }
    return cells;
  }, [sheet, start, end]);

  const findMountedCell = useCallback((row: number, col: number) => {
    return (
      scrollRef.current?.querySelector<HTMLTableCellElement>(
        `tbody tr[data-index="${row}"] td[data-col="${col}"]`,
      ) ?? undefined
    );
  }, []);

  useEffect(() => {
    const pending = pendingFocusRef.current;
    if (!pending) return;
    if (pending.scope !== scope) {
      pendingFocusRef.current = null;
      return;
    }
    const cell = findMountedCell(pending.row, pending.col);
    if (!cell) return;
    pendingFocusRef.current = null;
    cell.focus({ preventScroll: true });
    const scroller = scrollRef.current;
    if (!scroller) return;
    const cellRect = cell.getBoundingClientRect();
    const viewport = scroller.getBoundingClientRect();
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
  }, [findMountedCell, scope, selection, start, end]);

  const hasMountedSelectedCell = useMemo(() => {
    if (!selectedCoord || rows.length === 0) return false;
    const { row, col } = selectedCoord;
    if (
      col < 0 ||
      col >= sheet.columns ||
      row < 0 ||
      row >= sheet.rows.length
    ) {
      return false;
    }
    const coveringMerge = sheet.merges.find(
      (merge) =>
        row >= merge.top &&
        row <= merge.bottom &&
        col >= merge.left &&
        col <= merge.right,
    );
    if (coveringMerge) {
      return (
        coveringMerge.bottom >= start &&
        coveringMerge.top < end &&
        coveringMerge.left < sheet.columns
      );
    }
    return row >= start && row < end;
  }, [selectedCoord, rows.length, sheet, start, end]);

  return (
    <div className="flex min-h-0 flex-1 flex-col border-t border-border">
      <SpreadsheetCellInspector
        cell={inspectedCell}
        selection={
          inspectedCell && selectedCoord
            ? {
                source: 'XLSX',
                path: workspacePath,
                version: artifactVersion,
                sheet: sheet.name,
                previewTruncated: sheet.truncated,
                address: inspectedCell.address,
                uncalculated: inspectedCell.uncalculated,
                rowCount: 1,
                columns: [selectedCoord.col],
                heading: excelColumnLabel,
                sourceRow: () => selectedCoord.row + 1,
                value: () =>
                  inspectedCell.uncalculated ? '' : inspectedCell.text,
              }
            : undefined
        }
        onClear={() => setSelectedCoord(undefined)}
      />
      <div
        ref={scrollRef}
        dir="ltr"
        data-web-shell-excel-scroll
        className="min-h-0 flex-1 overflow-auto [overflow-anchor:none]"
        tabIndex={0}
        role="region"
        aria-label={sheet.name}
      >
        <table
          aria-label={sheet.name}
          aria-rowcount={sheet.rows.length + 1}
          className="min-w-full table-fixed border-separate border-spacing-0 text-sm tabular-nums"
          style={{ width: `calc(${gutterWidth} + ${totalColumnsWidth}px)` }}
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
                className="sticky left-0 z-10 border-b border-r border-border bg-muted px-2 py-1"
                aria-label={t('excel.row')}
              />
              {columnWidths.map((_, c) => {
                const label = excelColumnLabel(c);
                return (
                  <th
                    key={c}
                    scope="col"
                    aria-label={label}
                    className="relative border-b border-r border-border px-2 py-1 font-normal text-muted-foreground select-none"
                  >
                    {label}
                    <div
                      role="separator"
                      tabIndex={0}
                      aria-orientation="vertical"
                      aria-label={t('spreadsheet.resizeColumn', {
                        column: label,
                      })}
                      aria-valuemin={MIN_SPREADSHEET_COL_WIDTH}
                      aria-valuemax={MAX_RESIZED_SPREADSHEET_COL_WIDTH}
                      aria-valuenow={columnWidths[c]}
                      onPointerDown={(event) => handleResizeStart(c, event)}
                      onDoubleClick={(event) => {
                        event.preventDefault();
                        event.stopPropagation();
                        handleResizeAutoFit(c);
                      }}
                      onKeyDown={(event) => handleResizeKeyDown(c, event)}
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
                colSpan={sheet.columns + 2}
                style={{
                  height: Math.max(0, (rows[0]?.start ?? 29) - 29),
                  padding: 0,
                  border: 0,
                }}
              />
            </tr>
            {rows.map((virtualRow) => {
              const r = virtualRow.index;
              return (
                <tr
                  key={virtualRow.key}
                  data-index={r}
                  ref={virtualizer.measureElement}
                  aria-rowindex={r + 2}
                >
                  <th
                    scope="row"
                    className="sticky left-0 z-10 border-b border-r border-border bg-muted whitespace-nowrap px-1 py-1 text-right font-normal text-muted-foreground"
                  >
                    {r + 1}
                  </th>
                  {sheet.rows[r]!.map((value, c) => {
                    const merge = merged.get(`${r}:${c}`);
                    if (merge === null) return null;
                    const cell = merge?.cell ?? value;
                    const targetRow = merge ? merge.masterRow : r;
                    const targetCol = merge ? merge.masterCol : c;
                    const isSelected =
                      selectedCoord?.row === targetRow &&
                      selectedCoord?.col === targetCol;
                    return (
                      <td
                        key={c}
                        rowSpan={merge?.rowSpan}
                        colSpan={merge?.colSpan}
                        tabIndex={
                          isSelected ||
                          (!hasMountedSelectedCell &&
                            r === (rows[0]?.index ?? 0) &&
                            c === 0)
                            ? 0
                            : -1
                        }
                        data-selected={isSelected ? 'true' : undefined}
                        data-col={c}
                        title={cell?.formula ? `=${cell.formula}` : cell?.text}
                        style={resolveSpreadsheetCellStyle(cell?.style)}
                        onClick={() => {
                          pendingFocusRef.current = null;
                          setSelectedCoord({
                            row: targetRow,
                            col: targetCol,
                            scope,
                          });
                        }}
                        onKeyDown={(event) => {
                          const next =
                            event.altKey || event.metaKey || event.ctrlKey
                              ? undefined
                              : nextSpreadsheetCell(
                                  event.key,
                                  targetRow,
                                  targetCol,
                                  sheet.rows.length,
                                  sheet.columns,
                                  sheet.merges,
                                );
                          if (next) {
                            event.preventDefault();
                            const pending = { ...next, scope };
                            pendingFocusRef.current = pending;
                            setSelectedCoord(pending);
                            if (
                              typeof scrollRef.current?.scrollTo === 'function'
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
                            setSelectedCoord({
                              row: targetRow,
                              col: targetCol,
                              scope,
                            });
                          } else if (event.key === 'Escape' && selectedCoord) {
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
                        {cell?.uncalculated ? (
                          <span>
                            ={cell.formula} ({t('excel.notCalculated')})
                          </span>
                        ) : (
                          cell?.text
                        )}
                      </td>
                    );
                  })}
                  <td aria-hidden="true" className="border-b border-border" />
                </tr>
              );
            })}
            <tr aria-hidden="true">
              <td
                colSpan={sheet.columns + 2}
                style={{
                  height: Math.max(
                    0,
                    virtualizer.getTotalSize() - (rows.at(-1)?.end ?? 29),
                  ),
                  padding: 0,
                  border: 0,
                }}
              />
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  );
}
