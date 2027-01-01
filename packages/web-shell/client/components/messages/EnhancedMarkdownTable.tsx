import {
  Children,
  Fragment,
  forwardRef,
  isValidElement,
  memo,
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ClipboardEvent,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactElement,
  type ReactNode,
  type RefObject,
  type TouchEvent as ReactTouchEvent,
} from 'react';
import { flushSync } from 'react-dom';
import { useI18n } from '../../i18n';
import { useInteractionBlocker } from '../../interactionBlockContext';
import { handleShadowDialogTab } from '../table-analysis/shadow-dialog-tab';
import {
  TableSelectionAction,
  useTableSelectionReset,
} from '../table-selection/TableSelectionAction';
import { selectionMessages } from '../table-selection/messages';
import { SelectionBar } from '../table-selection/SelectionBar';
import {
  markdownSelection,
  selectWithKeyboard,
} from '../table-selection/markdown';
import {
  useWebShellPortalRoot,
  WebShellPortalRootContext,
} from '../../portalRoot';
import {
  getShadowAwareActiveElement,
  hasSelectionInside,
} from '../../utils/dom';
import { useTheme, WebShellThemeId } from '../../themeContext';
import {
  warnClipboardWriteFailure,
  writeClipboardText,
} from '../../utils/clipboard';
import { Button } from '../ui/button';
import { Checkbox } from '../ui/checkbox';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu';
import { handleShadowMenuKeyDown } from '../ui/shadow-menu';
import { Input } from '../ui/input';
import { Label } from '../ui/label';
import {
  Popover,
  PopoverContent,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger,
} from '../ui/popover';
import {
  ArrowDownUpIcon,
  BoltIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronsDownUpIcon,
  ChevronsUpDownIcon,
  CopyIcon,
  FilterIcon,
  GripVerticalIcon,
  Maximize2Icon,
  Minimize2Icon,
  MinusIcon,
  PlusIcon,
  Rows3Icon,
  XIcon,
} from 'lucide-react';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '../ui/tooltip';
import styles from './EnhancedMarkdownTable.module.css';
import markdownStyles from './Markdown.module.css';
import {
  isWithinSuppressedPointer,
  resolveFullscreenTriggerPointer,
} from './table-pointer-suppression';
import {
  type AdaptiveColumnMetric,
  buildAdaptiveFlexibleWidths,
  computeAdaptiveColumnMetricsFromMeasurements,
  MAX_RESIZED_COLUMN_WIDTH,
  measureAdaptiveColumnText,
  MIN_RESIZED_COLUMN_WIDTH,
} from './table-column-widths';
import {
  clampTableBodyHitTestPoint,
  getAutoScrollDelta,
  getFrozenShadowInlineOffset,
  getLogicalBlockStart,
  getLogicalInlinePos,
  getLogicalRectInlineSize,
  getRotatedStagePointer,
  useTableLandscapeFullscreen,
} from './use-table-landscape-fullscreen';
import {
  areDimensionsComparable,
  compareCellText,
  formatSelectionStatistic,
  getSelectedColumnIndexes,
  getSelectionRowBounds,
  getSelectionStatistics,
  isMostlyNumericColumn,
  matchesNumberFilter,
  parseNumericValue,
  type NumberFilterOperator,
  type NumericValueDimension,
  type SelectionRange,
} from './table-value-format';
import {
  filterRowsByGlobalSearch,
  isTableSearchEscapeTarget,
  isWithinActiveHeaderTarget,
  resolveTableEmptyMessageKey,
} from './table-global-search';
import { useTableScrollEdges } from './use-table-scroll-edges';
import { tableWindows } from '../../utils/table-copy-spacers';
import {
  TableBody,
  useRowWindow,
  type TableScrollPosition,
} from './TableRowWindow';
import {
  TableActiveFiltersClearButton,
  TableFreezeColumnOption,
  TableHeaderSortLabel,
  TableScrollEdgeShadows,
  TableToolbarQuickControls,
} from './TableToolbarControls';

type TableElement = ReactElement<{
  children?: ReactNode;
  style?: CSSProperties;
}>;
type TextFilterOperator =
  | 'contains'
  | 'equals'
  | 'notEquals'
  | 'startsWith'
  | 'endsWith';
type TableDensity = 'standard' | 'compact' | 'comfortable';

export interface EnhancedTableCell {
  key: string;
  content: ReactNode;
  text: string;
  rawText?: string;
  isHeader: boolean;
  textAlign?: CSSProperties['textAlign'];
}

export interface EnhancedTableRow {
  key: string;
  cells: EnhancedTableCell[];
}

export interface EnhancedTableData {
  headers: EnhancedTableCell[];
  rows: EnhancedTableRow[];
  columnCount: number;
}

interface SortState {
  columnIndex: number;
  direction: 'asc' | 'desc';
}

export interface ColumnFilter {
  selectedValues?: string[];
  textFilter?: {
    operator: TextFilterOperator;
    value: string;
  };
  numberFilter?: {
    operator: NumberFilterOperator;
    value: string;
    valueTo?: string;
  };
}

interface OpenFilterMenu {
  columnIndex: number;
}

interface ColumnContextMenu {
  left: number;
  top: number;
}

interface ColumnResizeState {
  columnIndex: number;
  needsFiller: boolean;
  startX: number;
  startWidth: number;
  maxWidth: number;
}

interface CellDialogState {
  rowKey: string;
  columnIndex: number;
}

interface FilterOption {
  value: string;
  label: string;
  count: number;
}

const TEXT_FILTER_LABEL_KEYS: Record<TextFilterOperator, string> = {
  contains: 'markdownTable.filter.text.contains',
  equals: 'markdownTable.filter.text.equals',
  notEquals: 'markdownTable.filter.text.notEquals',
  startsWith: 'markdownTable.filter.text.startsWith',
  endsWith: 'markdownTable.filter.text.endsWith',
};

const NUMBER_FILTER_LABEL_KEYS: Record<NumberFilterOperator, string> = {
  gt: 'markdownTable.filter.number.gt',
  gte: 'markdownTable.filter.number.gte',
  lt: 'markdownTable.filter.number.lt',
  lte: 'markdownTable.filter.number.lte',
  between: 'markdownTable.filter.number.between',
};

export const MAX_ENHANCED_TABLE_ROWS = 500;
export const MAX_ENHANCED_TABLE_COLUMNS = 50;
// Must stay in sync with --action-column-width in EnhancedMarkdownTable.module.css
const ACTION_COLUMN_WIDTH = 40;
const DEFAULT_COLUMN_WIDTH = 160;
const MIN_COLUMN_WIDTH = MIN_RESIZED_COLUMN_WIDTH;
const MAX_COLUMN_WIDTH = MAX_RESIZED_COLUMN_WIDTH;
const KEYBOARD_COLUMN_RESIZE_STEP = 16;
const COLUMN_RESIZE_DRAG_SLOP_PX = 2;
const TOUCH_SELECTION_HOLD_MS = 300;
const TOUCH_SCROLL_SLOP_PX = 8;
const TOUCH_DOUBLE_TAP_WINDOW_MS = 350;
const SYNTHETIC_DBLCLICK_SUPPRESS_MS = 500;
const COLUMN_DRAG_MIME = 'application/x-qwen-web-shell-table-column';
const LONG_CELL_TEXT_LENGTH = 60;
const DENSITY_OPTIONS: TableDensity[] = ['standard', 'compact', 'comfortable'];
const DENSITY_MAX_LINES: Record<TableDensity, number> = {
  compact: 2,
  standard: 3,
  comfortable: 3,
};
const ACTION_COLUMN_STYLE: CSSProperties = {
  width: ACTION_COLUMN_WIDTH,
  minWidth: ACTION_COLUMN_WIDTH,
  maxWidth: ACTION_COLUMN_WIDTH,
};
const AUTO_SCROLL_EDGE = 24;
const AUTO_SCROLL_MIN_STEP = 4;
const AUTO_SCROLL_MAX_STEP = 24;
const OVERFLOW_TOOLTIP_OPEN_DELAY_MS = 300;
const OVERFLOW_TOOLTIP_CLOSE_DELAY_MS = 150;
const OVERFLOW_TOOLTIP_TOLERANCE_PX = 1;
const OVERFLOW_TOOLTIP_COLLISION_PADDING_PX = 12;
const OVERFLOW_TOOLTIP_CLICK_SLOP_PX = 4;
const TABLE_DATA_CELL_SELECTOR = 'td[data-row-index][data-column-index]';

function autoScrollStep(distanceIntoEdge: number): number {
  const ratio = Math.min(
    1,
    Math.max(0, 1 - distanceIntoEdge / AUTO_SCROLL_EDGE),
  );
  return Math.max(
    AUTO_SCROLL_MIN_STEP,
    Math.round(ratio * AUTO_SCROLL_MAX_STEP),
  );
}

const FROZEN_RESERVED_WIDTH = ACTION_COLUMN_WIDTH + MIN_COLUMN_WIDTH;

function frozenResizeLimit(pane: number): number {
  return Math.min(
    MAX_COLUMN_WIDTH,
    Math.max(MIN_COLUMN_WIDTH, pane - FROZEN_RESERVED_WIDTH),
  );
}

function clampColumnWidth(
  start: number,
  delta: number,
  maxWidth: number,
): number {
  // Flex allocation can exceed the manual limit. Never shrink on a grow input.
  return Math.min(
    Math.max(maxWidth, start),
    Math.max(MIN_COLUMN_WIDTH, start + delta),
  );
}

function isInteractiveSelectionTarget(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    Boolean(
      target.closest(
        'a, button, input, textarea, select, [contenteditable="true"]',
      ),
    )
  );
}

function tableElementAtPoint(
  shell: HTMLElement | null,
  clientX: number,
  clientY: number,
): Element | undefined {
  if (!shell) return undefined;
  const root = shell.getRootNode();
  const hitTestRoot = root instanceof ShadowRoot ? root : shell.ownerDocument;
  return hitTestRoot
    .elementsFromPoint?.(clientX, clientY)
    .find((element) => shell.contains(element));
}

function preventMenuTriggerDismiss(
  event: CustomEvent<{ originalEvent: PointerEvent | FocusEvent }>,
  trigger: HTMLButtonElement | null,
) {
  // A closing menu is still mounted when its trigger reopens it.
  if (trigger && event.detail.originalEvent.composedPath().includes(trigger)) {
    event.preventDefault();
  }
}

function hasNativeSelection(): boolean {
  const selection = document.getSelection();
  return Boolean(selection && !selection.isCollapsed);
}

function isTagElement(node: ReactNode, tag: string): node is TableElement {
  return isValidElement<{ children?: ReactNode }>(node) && node.type === tag;
}

function normalizeText(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function isPotentiallyTruncatedText(value: string, maxLines: number): boolean {
  return (
    value.length > LONG_CELL_TEXT_LENGTH ||
    value.split(/\r\n|\r|\n/).length > maxLines
  );
}

function isElementOverflowing(element: HTMLElement): boolean {
  return (
    element.scrollWidth > element.clientWidth + OVERFLOW_TOOLTIP_TOLERANCE_PX ||
    element.scrollHeight > element.clientHeight + OVERFLOW_TOOLTIP_TOLERANCE_PX
  );
}

function densityClassName(density: TableDensity): string {
  switch (density) {
    case 'compact':
      return styles.densityCompact;
    case 'comfortable':
      return styles.densityComfortable;
    case 'standard':
    default:
      return styles.densityStandard;
  }
}

function findVerticalScrollContainer(
  element: HTMLElement | null,
): HTMLElement | null {
  let current = element;
  while (current) {
    const overflowY = window.getComputedStyle(current).overflowY;
    if (
      overflowY === 'auto' ||
      overflowY === 'scroll' ||
      overflowY === 'overlay'
    ) {
      return current;
    }
    current = current.parentElement;
  }
  return null;
}

function getTextContent(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') {
    return '';
  }
  if (typeof node === 'string' || typeof node === 'number') {
    return String(node);
  }
  if (Array.isArray(node)) {
    return node.map(getTextContent).join('');
  }
  if (isValidElement<{ alt?: string; children?: ReactNode }>(node)) {
    if (node.type === 'img') return node.props.alt ?? '';
    return getTextContent(node.props.children);
  }
  return '';
}

function emptyCell(rowKey: string, columnIndex: number): EnhancedTableCell {
  return {
    key: `${rowKey}-empty-${columnIndex}`,
    content: '',
    text: '',
    rawText: '',
    isHeader: false,
  };
}

function parseRow(rowNode: TableElement, rowKey: string): EnhancedTableRow {
  const cellNodes = Children.toArray(rowNode.props.children).filter(
    (child) => isTagElement(child, 'td') || isTagElement(child, 'th'),
  );
  return {
    key: rowKey,
    cells: cellNodes.map((cellNode, cellIndex) => {
      const rawText = getTextContent(cellNode.props.children);
      return {
        key: `${rowKey}-${cellIndex}`,
        content: cellNode.props.children,
        text: normalizeText(rawText),
        rawText,
        isHeader: cellNode.type === 'th',
        textAlign: cellNode.props.style?.textAlign,
      };
    }),
  };
}

function parseRows(
  sectionNode: TableElement,
  prefix: string,
): EnhancedTableRow[] {
  return Children.toArray(sectionNode.props.children)
    .filter((child) => isTagElement(child, 'tr'))
    .map((rowNode, rowIndex) => parseRow(rowNode, `${prefix}-${rowIndex}`));
}

function normalizeRow(
  row: EnhancedTableRow,
  columnCount: number,
): EnhancedTableRow {
  return {
    ...row,
    cells: Array.from(
      { length: columnCount },
      (_, columnIndex) =>
        row.cells[columnIndex] ?? emptyCell(row.key, columnIndex),
    ),
  };
}

function parseTable(
  children: ReactNode,
  defaultColumnLabel: (columnIndex: number) => string,
): EnhancedTableData {
  const topLevel = Children.toArray(children);
  const headerRows: EnhancedTableRow[] = [];
  const bodyRows: EnhancedTableRow[] = [];
  const directRows: EnhancedTableRow[] = [];

  topLevel.forEach((child, index) => {
    if (isTagElement(child, 'thead')) {
      headerRows.push(...parseRows(child, `head-${index}`));
    } else if (isTagElement(child, 'tbody')) {
      bodyRows.push(...parseRows(child, `body-${index}`));
    } else if (isTagElement(child, 'tfoot')) {
      bodyRows.push(...parseRows(child, `foot-${index}`));
    } else if (isTagElement(child, 'tr')) {
      directRows.push(parseRow(child, `row-${index}`));
    }
  });

  if (directRows.length > 0) {
    const [firstRow, ...restRows] = directRows;
    if (firstRow?.cells.some((cell) => cell.isHeader)) {
      headerRows.push(firstRow);
      bodyRows.push(...restRows);
    } else {
      bodyRows.push(...directRows);
    }
  }

  const allRows = [...headerRows, ...bodyRows];
  const columnCount = Math.max(0, ...allRows.map((row) => row.cells.length));
  const firstHeaderRow = headerRows[0];
  const headers = Array.from({ length: columnCount }, (_, columnIndex) => {
    const cell = firstHeaderRow?.cells[columnIndex];
    if (cell) return cell;
    const label = defaultColumnLabel(columnIndex);
    return {
      key: `header-${columnIndex}`,
      content: label,
      text: label,
      rawText: label,
      isHeader: true,
    };
  });

  return {
    headers,
    rows: bodyRows.map((row) => normalizeRow(row, columnCount)),
    columnCount,
  };
}

function sanitizeForClipboard(value: string): string {
  const inspectedValue = value
    .replace(/[\u200B-\u200D\u2060\u00AD\uFEFF]/g, '')
    .trimStart();
  return /^[=+\-@]/.test(inspectedValue) ? `'${value}` : value;
}

function cellClipboardText(cell: EnhancedTableCell | undefined): string {
  return (cell?.rawText ?? cell?.text ?? '').replace(/[\r\n\t]+/g, ' ');
}

function cellReadableText(cell: EnhancedTableCell): string {
  return cell.rawText || cell.text;
}

function applyColumnWidth(
  current: Record<number, number>,
  columnIndex: number,
  nextWidth: number,
  options: { reset?: boolean } = {},
): Record<number, number> {
  if (options.reset) {
    if (current[columnIndex] === undefined) return current;
    const next = { ...current };
    delete next[columnIndex];
    return next;
  }
  if (current[columnIndex] === nextWidth) return current;
  return {
    ...current,
    [columnIndex]: nextWidth,
  };
}

function applySelectionFocus(
  current: SelectionRange | null,
  rowIndex: number,
  columnIndex: number,
): SelectionRange | null {
  if (!current) return current;
  if (current.focusRow === rowIndex && current.focusCol === columnIndex) {
    return current;
  }
  return { ...current, focusRow: rowIndex, focusCol: columnIndex };
}

function getSelectionText(
  range: SelectionRange | null,
  rows: EnhancedTableRow[],
  visibleColumnIndexes: number[],
): string {
  if (!range) return '';
  const { minRow, maxRow } = getSelectionRowBounds(range);
  const selectedColumns = getSelectedColumnIndexes(range, visibleColumnIndexes);
  if (selectedColumns.length === 0) return '';

  const lines: string[] = [];
  for (let rowIndex = minRow; rowIndex <= maxRow; rowIndex++) {
    const row = rows[rowIndex];
    if (!row) continue;
    lines.push(
      selectedColumns
        .map((columnIndex) =>
          sanitizeForClipboard(cellClipboardText(row.cells[columnIndex])),
        )
        .join('\t'),
    );
  }
  return lines.join('\n');
}

function getVisibleTableText(
  headers: EnhancedTableCell[],
  rows: EnhancedTableRow[],
  visibleColumnIndexes: number[],
): string {
  if (visibleColumnIndexes.length === 0) return '';
  const lines = [
    visibleColumnIndexes
      .map((columnIndex) =>
        sanitizeForClipboard(cellClipboardText(headers[columnIndex])),
      )
      .join('\t'),
    ...rows.map((row) =>
      visibleColumnIndexes
        .map((columnIndex) =>
          sanitizeForClipboard(cellClipboardText(row.cells[columnIndex])),
        )
        .join('\t'),
    ),
  ];
  return lines.join('\n');
}

function markdownCellText(cell: EnhancedTableCell | undefined): string {
  return (cell?.rawText ?? cell?.text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/([\\`*_[\]|~$])/g, '\\$1')
    .replace(/\r\n?|\n/g, '<br>')
    .trim();
}

function getVisibleTableMarkdown(
  headers: EnhancedTableCell[],
  rows: EnhancedTableRow[],
  visibleColumnIndexes: number[],
): string {
  if (visibleColumnIndexes.length === 0) return '';
  const renderRow = (cells: string[]) => `| ${cells.join(' | ')} |`;
  return [
    renderRow(
      visibleColumnIndexes.map((columnIndex) =>
        markdownCellText(headers[columnIndex]),
      ),
    ),
    renderRow(visibleColumnIndexes.map(() => '---')),
    ...rows.map((row) =>
      renderRow(
        visibleColumnIndexes.map((columnIndex) =>
          markdownCellText(row.cells[columnIndex]),
        ),
      ),
    ),
  ].join('\n');
}

function moveColumn(order: number[], fromColumn: number, toColumn: number) {
  if (fromColumn === toColumn) return order;
  const fromIndex = order.indexOf(fromColumn);
  const toIndex = order.indexOf(toColumn);
  if (fromIndex === -1 || toIndex === -1) return order;
  const next = [...order];
  const [moved] = next.splice(fromIndex, 1);
  if (moved === undefined) return order;
  next.splice(toIndex, 0, moved);
  return next;
}

function initialColumnOrder(columnCount: number): number[] {
  return Array.from({ length: columnCount }, (_, index) => index);
}

function hasColumnDragData(dataTransfer: DataTransfer): boolean {
  return Array.from(dataTransfer.types).includes(COLUMN_DRAG_MIME);
}

function isFilterActive(filter: ColumnFilter | undefined): boolean {
  if (!filter) return false;
  if (filter.selectedValues !== undefined) return true;
  if (filter.textFilter?.value.trim()) return true;
  if (filter.numberFilter?.value.trim()) return true;
  return false;
}

function matchesTextFilter(value: string, filter: ColumnFilter['textFilter']) {
  if (!filter?.value.trim()) return true;
  const cellText = value.toLowerCase();
  const filterText = filter.value.trim().toLowerCase();
  switch (filter.operator) {
    case 'equals':
      return cellText === filterText;
    case 'notEquals':
      return cellText !== filterText;
    case 'startsWith':
      return cellText.startsWith(filterText);
    case 'endsWith':
      return cellText.endsWith(filterText);
    case 'contains':
    default:
      return cellText.includes(filterText);
  }
}

function matchesColumnFilter(value: string, filter: ColumnFilter): boolean {
  if (
    filter.selectedValues !== undefined &&
    !filter.selectedValues.includes(value)
  ) {
    return false;
  }
  return (
    matchesTextFilter(value, filter.textFilter) &&
    matchesNumberFilter(value, filter.numberFilter)
  );
}

function applyFilters(
  rows: EnhancedTableRow[],
  filters: Record<number, ColumnFilter>,
  excludeColumnIndex?: number,
): EnhancedTableRow[] {
  const activeFilters = Object.entries(filters)
    .map(([key, value]) => [Number(key), value] as const)
    .filter(
      ([columnIndex, value]) =>
        columnIndex !== excludeColumnIndex && isFilterActive(value),
    );

  if (activeFilters.length === 0) return rows;
  return rows.filter((row) =>
    activeFilters.every(([columnIndex, filter]) =>
      matchesColumnFilter(row.cells[columnIndex]?.text ?? '', filter),
    ),
  );
}

function sortRows(
  rows: EnhancedTableRow[],
  sort: SortState | null,
): EnhancedTableRow[] {
  if (!sort) return rows;
  return rows
    .map((row, index) => {
      const text = row.cells[sort.columnIndex]?.text ?? '';
      return { row, index, text, parsed: parseNumericValue(text) };
    })
    .sort((a, b) => {
      const result = compareCellText(a.text, b.text, a.parsed, b.parsed);
      const sorted = sort.direction === 'asc' ? result : -result;
      return sorted === 0 ? a.index - b.index : sorted;
    })
    .map(({ row }) => row);
}

function getColumnOptions(
  rows: EnhancedTableRow[],
  columnIndex: number,
  blankLabel: string,
): FilterOption[] {
  const counts = new Map<string, number>();
  rows.forEach((row) => {
    const value = row.cells[columnIndex]?.text ?? '';
    counts.set(value, (counts.get(value) ?? 0) + 1);
  });

  return Array.from(counts.entries())
    .map(([value, count]) => ({
      value,
      label: value || blankLabel,
      count,
    }))
    .sort((a, b) => compareCellText(a.value, b.value));
}

function hasSameValues(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const aSet = new Set(a);
  return b.every((value) => aSet.has(value));
}

function normalizeFilter(
  filter: ColumnFilter,
  allOptionValues: string[],
): ColumnFilter | undefined {
  const next: ColumnFilter = {};
  if (
    filter.selectedValues !== undefined &&
    !hasSameValues(filter.selectedValues, allOptionValues)
  ) {
    next.selectedValues = filter.selectedValues;
  }

  if (filter.textFilter?.value.trim()) {
    next.textFilter = {
      operator: filter.textFilter.operator,
      value: filter.textFilter.value.trim(),
    };
  }

  if (filter.numberFilter?.value.trim()) {
    const value = filter.numberFilter.value.trim();
    const valueTo = filter.numberFilter.valueTo?.trim();
    const parsedValue = parseNumericValue(value);
    const parsedValueTo =
      filter.numberFilter.operator === 'between'
        ? parseNumericValue(valueTo ?? '')
        : null;
    // A number filter that cannot compare against any of the column's own
    // dimensions would blank the table with no message; treat it as inactive
    // instead, and fail closed when no option parses as numeric.
    const optionDimensions: NumericValueDimension[] = [];
    for (const option of allOptionValues) {
      const parsed = parseNumericValue(option);
      if (parsed) optionDimensions.push(parsed.dimension);
    }
    const comparable =
      parsedValue !== null &&
      optionDimensions.some((dimension) =>
        areDimensionsComparable(parsedValue.dimension, dimension),
      );
    if (
      comparable &&
      (filter.numberFilter.operator !== 'between' ||
        (parsedValueTo !== null &&
          areDimensionsComparable(
            parsedValue.dimension,
            parsedValueTo.dimension,
          )))
    ) {
      next.numberFilter = {
        operator: filter.numberFilter.operator,
        value,
        valueTo,
      };
    }
  }

  return isFilterActive(next) ? next : undefined;
}

function ValueFilterSection({
  columnIndex,
  columnName,
  search,
  searchInputRef,
  filteredOptions,
  visibleOptions,
  selectedValues,
  allFilteredSelected,
  onSearchChange,
  onFilteredSelectionChange,
  onToggleValue,
}: {
  columnIndex: number;
  columnName: string;
  search: string;
  searchInputRef: RefObject<HTMLInputElement | null>;
  filteredOptions: FilterOption[];
  visibleOptions: FilterOption[];
  selectedValues: Set<string>;
  allFilteredSelected: boolean;
  onSearchChange: (value: string) => void;
  onFilteredSelectionChange: (selected: boolean) => void;
  onToggleValue: (value: string) => void;
}) {
  const { t } = useI18n();

  return (
    <div className="flex flex-col gap-1.5 border-b px-2.5 py-2">
      <Input
        ref={searchInputRef}
        className="h-7 text-xs"
        value={search}
        onChange={(event) => onSearchChange(event.currentTarget.value)}
        placeholder={t('markdownTable.filter.searchPlaceholder')}
        name={`markdown-table-option-search-${columnIndex}`}
        aria-label={t('markdownTable.filter.searchAria', {
          column: columnName,
        })}
      />
      <Label
        htmlFor={`markdown-table-filter-all-${columnIndex}`}
        className="min-h-7 cursor-pointer gap-2 px-1.5 py-1 text-xs font-normal hover:bg-muted"
      >
        <Checkbox
          id={`markdown-table-filter-all-${columnIndex}`}
          name={`markdown-table-filter-all-${columnIndex}`}
          data-name={`markdown-table-filter-all-${columnIndex}`}
          checked={allFilteredSelected}
          onCheckedChange={(checked) =>
            onFilteredSelectionChange(checked === true)
          }
        />
        <span>{t('markdownTable.filter.selectVisible')}</span>
        <span className="ms-auto text-muted-foreground tabular-nums">
          {filteredOptions.length}
        </span>
      </Label>
      <div className="max-h-[170px] overflow-auto rounded-md border bg-muted/50">
        {visibleOptions.map((option, optionIndex) => (
          <Label
            key={option.value}
            htmlFor={`markdown-table-filter-option-${columnIndex}-${optionIndex}`}
            className="min-h-7 cursor-pointer gap-2 px-1.5 py-1 text-xs font-normal hover:bg-muted"
          >
            <Checkbox
              id={`markdown-table-filter-option-${columnIndex}-${optionIndex}`}
              name={`markdown-table-filter-option-${columnIndex}-${optionIndex}`}
              data-name={`markdown-table-filter-option-${columnIndex}-${optionIndex}`}
              checked={selectedValues.has(option.value)}
              onCheckedChange={() => onToggleValue(option.value)}
            />
            <span className="min-w-0 flex-1 truncate">{option.label}</span>
            <span className="ms-auto text-muted-foreground tabular-nums">
              {option.count}
            </span>
          </Label>
        ))}
        {filteredOptions.length > visibleOptions.length && (
          <div className="p-2 text-center text-muted-foreground">
            {t('markdownTable.filter.optionLimit', {
              count: visibleOptions.length,
            })}
          </div>
        )}
        {filteredOptions.length === 0 && (
          <div className="p-2 text-center text-muted-foreground">
            {t('markdownTable.filter.noOptions')}
          </div>
        )}
      </div>
    </div>
  );
}

function CustomFilterSection({
  overlayId,
  columnIndex,
  columnName,
  isNumeric,
  textOperator,
  textValue,
  numberOperator,
  numberValue,
  numberValueTo,
  onTextOperatorChange,
  onTextValueChange,
  onNumberOperatorChange,
  onNumberValueChange,
  onNumberValueToChange,
}: {
  overlayId: string;
  columnIndex: number;
  columnName: string;
  isNumeric: boolean;
  textOperator: TextFilterOperator;
  textValue: string;
  numberOperator: NumberFilterOperator;
  numberValue: string;
  numberValueTo: string;
  onTextOperatorChange: (value: TextFilterOperator) => void;
  onTextValueChange: (value: string) => void;
  onNumberOperatorChange: (value: NumberFilterOperator) => void;
  onNumberValueChange: (value: string) => void;
  onNumberValueToChange: (value: string) => void;
}) {
  const { t } = useI18n();
  const operatorRef = useRef<HTMLButtonElement | null>(null);

  return (
    <div className="flex flex-col gap-1.5 border-b px-2.5 py-2">
      <div className="font-semibold text-muted-foreground">
        {t('markdownTable.filter.custom')}
      </div>
      {isNumeric ? (
        <>
          <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild>
              <Button
                ref={operatorRef}
                variant="outline"
                type="button"
                className="h-7 w-full justify-between text-xs"
                data-name={`markdown-table-number-operator-${columnIndex}`}
                aria-label={t('markdownTable.filter.numberAria', {
                  column: columnName,
                })}
              >
                {t(NUMBER_FILTER_LABEL_KEYS[numberOperator])}
                <ChevronDownIcon aria-hidden="true" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              data-markdown-table-filter-owner={overlayId}
              className="z-[calc(var(--web-shell-popover-z-index,1000)+1)]"
              onKeyDownCapture={handleShadowMenuKeyDown}
              onInteractOutside={(event) =>
                preventMenuTriggerDismiss(event, operatorRef.current)
              }
            >
              <DropdownMenuRadioGroup
                value={numberOperator}
                onValueChange={(value) =>
                  onNumberOperatorChange(value as NumberFilterOperator)
                }
              >
                {Object.entries(NUMBER_FILTER_LABEL_KEYS).map(
                  ([value, labelKey]) => (
                    <DropdownMenuRadioItem
                      key={value}
                      value={value}
                      data-value={value}
                      className="text-xs"
                    >
                      {t(labelKey)}
                    </DropdownMenuRadioItem>
                  ),
                )}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
          <div className="flex gap-1.5">
            <Input
              className="h-7 text-xs"
              value={numberValue}
              onChange={(event) =>
                onNumberValueChange(event.currentTarget.value)
              }
              placeholder={t('markdownTable.filter.numberPlaceholder')}
              name={`markdown-table-number-filter-${columnIndex}`}
            />
            {numberOperator === 'between' && (
              <Input
                className="h-7 text-xs"
                value={numberValueTo}
                onChange={(event) =>
                  onNumberValueToChange(event.currentTarget.value)
                }
                placeholder={t('markdownTable.filter.toPlaceholder')}
                name={`markdown-table-number-filter-to-${columnIndex}`}
              />
            )}
          </div>
        </>
      ) : (
        <>
          <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild>
              <Button
                ref={operatorRef}
                variant="outline"
                type="button"
                className="h-7 w-full justify-between text-xs"
                data-name={`markdown-table-text-operator-${columnIndex}`}
                aria-label={t('markdownTable.filter.textAria', {
                  column: columnName,
                })}
              >
                {t(TEXT_FILTER_LABEL_KEYS[textOperator])}
                <ChevronDownIcon aria-hidden="true" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              data-markdown-table-filter-owner={overlayId}
              className="z-[calc(var(--web-shell-popover-z-index,1000)+1)]"
              onKeyDownCapture={handleShadowMenuKeyDown}
              onInteractOutside={(event) =>
                preventMenuTriggerDismiss(event, operatorRef.current)
              }
            >
              <DropdownMenuRadioGroup
                value={textOperator}
                onValueChange={(value) =>
                  onTextOperatorChange(value as TextFilterOperator)
                }
              >
                {Object.entries(TEXT_FILTER_LABEL_KEYS).map(
                  ([value, labelKey]) => (
                    <DropdownMenuRadioItem
                      key={value}
                      value={value}
                      data-value={value}
                      className="text-xs"
                    >
                      {t(labelKey)}
                    </DropdownMenuRadioItem>
                  ),
                )}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
          <Input
            className="h-7 text-xs"
            value={textValue}
            onChange={(event) => onTextValueChange(event.currentTarget.value)}
            placeholder={t('markdownTable.filter.textPlaceholder')}
            name={`markdown-table-text-filter-${columnIndex}`}
          />
        </>
      )}
    </div>
  );
}

function FilterMenuFooter({
  onClear,
  onClose,
  onApply,
}: {
  onClear: () => void;
  onClose: () => void;
  onApply: () => void;
}) {
  const { t } = useI18n();

  return (
    <div className="flex items-center gap-1.5 px-2.5 py-2">
      <Button variant="outline" size="sm" type="button" onClick={onClear}>
        {t('markdownTable.filter.reset')}
      </Button>
      <span className="flex-1" />
      <Button variant="outline" size="sm" type="button" onClick={onClose}>
        {t('markdownTable.filter.cancel')}
      </Button>
      <Button size="sm" type="button" onClick={onApply}>
        {t('markdownTable.filter.confirm')}
      </Button>
    </div>
  );
}

function ColumnFilterMenu({
  id,
  columnName,
  columnIndex,
  filter,
  isNumeric,
  options,
  onApply,
  onClose,
}: {
  id: string;
  columnName: string;
  columnIndex: number;
  filter?: ColumnFilter;
  isNumeric: boolean;
  options: FilterOption[];
  onApply: (columnIndex: number, filter: ColumnFilter | undefined) => void;
  onClose: () => void;
}) {
  const allOptionValues = useMemo(
    () => options.map((option) => option.value),
    [options],
  );
  const [search, setSearch] = useState('');
  const [selectedValues, setSelectedValues] = useState<Set<string>>(
    () => new Set(filter?.selectedValues ?? allOptionValues),
  );
  const [textOperator, setTextOperator] = useState<TextFilterOperator>(
    filter?.textFilter?.operator ?? 'contains',
  );
  const [textValue, setTextValue] = useState(filter?.textFilter?.value ?? '');
  const [numberOperator, setNumberOperator] = useState<NumberFilterOperator>(
    filter?.numberFilter?.operator ?? 'gt',
  );
  const [numberValue, setNumberValue] = useState(
    filter?.numberFilter?.value ?? '',
  );
  const [numberValueTo, setNumberValueTo] = useState(
    filter?.numberFilter?.valueTo ?? '',
  );
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    searchInputRef.current?.focus();
  }, []);

  const filteredOptions = useMemo(() => {
    const keyword = search.trim().toLowerCase();
    if (!keyword) return options;
    return options.filter((option) =>
      option.label.toLowerCase().includes(keyword),
    );
  }, [options, search]);
  const visibleOptions = filteredOptions.slice(0, 500);
  const allFilteredSelected =
    filteredOptions.length > 0 &&
    filteredOptions.every((option) => selectedValues.has(option.value));

  const setFilteredSelection = (selected: boolean) => {
    setSelectedValues((current) => {
      const next = new Set(current);
      filteredOptions.forEach((option) => {
        if (selected) {
          next.add(option.value);
        } else {
          next.delete(option.value);
        }
      });
      return next;
    });
  };

  const toggleValue = (value: string) => {
    setSelectedValues((current) => {
      const next = new Set(current);
      if (next.has(value)) {
        next.delete(value);
      } else {
        next.add(value);
      }
      return next;
    });
  };

  const applyDraft = () => {
    onApply(
      columnIndex,
      normalizeFilter(
        {
          selectedValues: Array.from(selectedValues),
          textFilter: {
            operator: textOperator,
            value: textValue,
          },
          numberFilter: {
            operator: numberOperator,
            value: numberValue,
            valueTo: numberValueTo,
          },
        },
        allOptionValues,
      ),
    );
  };

  const clearFilter = () => {
    onApply(columnIndex, undefined);
  };

  return (
    <PopoverContent
      id={id}
      onKeyDown={handleShadowDialogTab}
      data-markdown-table-filter-owner={id}
      align="end"
      sideOffset={2}
      collisionPadding={6}
      onCloseAutoFocus={(event) => {
        if (
          document.activeElement &&
          document.activeElement !== document.body
        ) {
          event.preventDefault();
        }
      }}
      className="max-h-[min(430px,calc(100vh-16px))] w-[300px] max-w-[80vw] gap-0 overflow-auto p-0 text-xs"
      role="dialog"
      aria-labelledby={`${id}-title`}
    >
      <PopoverHeader className="border-b px-2.5 py-2">
        <PopoverTitle id={`${id}-title`} className="truncate text-xs font-bold">
          {columnName}
        </PopoverTitle>
      </PopoverHeader>
      <ValueFilterSection
        columnIndex={columnIndex}
        columnName={columnName}
        search={search}
        searchInputRef={searchInputRef}
        filteredOptions={filteredOptions}
        visibleOptions={visibleOptions}
        selectedValues={selectedValues}
        allFilteredSelected={allFilteredSelected}
        onSearchChange={setSearch}
        onFilteredSelectionChange={setFilteredSelection}
        onToggleValue={toggleValue}
      />
      <CustomFilterSection
        overlayId={id}
        columnIndex={columnIndex}
        columnName={columnName}
        isNumeric={isNumeric}
        textOperator={textOperator}
        textValue={textValue}
        numberOperator={numberOperator}
        numberValue={numberValue}
        numberValueTo={numberValueTo}
        onTextOperatorChange={setTextOperator}
        onTextValueChange={setTextValue}
        onNumberOperatorChange={setNumberOperator}
        onNumberValueChange={setNumberValue}
        onNumberValueToChange={setNumberValueTo}
      />
      <FilterMenuFooter
        onClear={clearFilter}
        onClose={onClose}
        onApply={applyDraft}
      />
    </PopoverContent>
  );
}

interface EnhancedMarkdownTableProps {
  children?: ReactNode;
  fallback?: ReactNode;
  toolbarExtra?: ReactNode;
}

export function EnhancedMarkdownTable({
  children,
  fallback,
  toolbarExtra,
}: EnhancedMarkdownTableProps) {
  const { t } = useI18n();
  const table = useMemo(
    () =>
      parseTable(children, (columnIndex) =>
        t('markdownTable.column', { index: columnIndex + 1 }),
      ),
    [children, t],
  );

  if (table.columnCount === 0)
    return <>{fallback ?? <table>{children}</table>}</>;
  if (
    table.rows.length > MAX_ENHANCED_TABLE_ROWS ||
    table.columnCount > MAX_ENHANCED_TABLE_COLUMNS
  ) {
    return <>{fallback ?? <table>{children}</table>}</>;
  }

  return <EnhancedTable table={table} toolbarExtra={toolbarExtra} />;
}

interface TableOverflowTooltipData {
  headers: EnhancedTableCell[];
  visibleRows: EnhancedTableRow[];
  defaultColumnLabel: (columnIndex: number) => string;
}

interface ActiveOverflowTooltip {
  target: HTMLElement;
  content: ReactNode;
  text: string;
  anchorStyle: CSSProperties;
  collisionPaddingTop: number;
}

interface TableOverflowTooltipHandle {
  handleMouseOver: (event: ReactMouseEvent<HTMLDivElement>) => void;
  handleMouseOut: (event: ReactMouseEvent<HTMLDivElement>) => void;
}

interface TableOverflowTooltipProps {
  shellRef: RefObject<HTMLDivElement | null>;
  scrollerRef: RefObject<HTMLDivElement | null>;
  dataRef: RefObject<TableOverflowTooltipData>;
  disabled: boolean;
  resetKey: string;
  onCoveredCellClick: (rowIndex: number, columnIndex: number) => void;
  suppressedPointerRef?: RefObject<{ x: number; y: number } | null>;
}

function resolveOverflowTooltipData(
  targetElement: HTMLElement,
  data: TableOverflowTooltipData,
): { content: ReactNode; text: string } | null {
  const kind = targetElement.dataset.overflowTooltip;
  if (kind === 'header' || kind === 'detail-label') {
    const columnIndex = Number(targetElement.dataset.columnIndex);
    if (!Number.isInteger(columnIndex)) return null;
    const header = data.headers[columnIndex];
    if (!header) return null;
    return {
      content: header.content,
      text: header.text || data.defaultColumnLabel(columnIndex),
    };
  }
  if (kind === 'cell' || kind === 'detail-value') {
    const cellContainer = targetElement.closest<HTMLElement>(
      '[data-row-index][data-column-index]',
    );
    if (!cellContainer) return null;
    const rowIndex = Number(cellContainer.dataset.rowIndex);
    const columnIndex = Number(cellContainer.dataset.columnIndex);
    if (!Number.isInteger(rowIndex) || !Number.isInteger(columnIndex)) {
      return null;
    }
    const cell = data.visibleRows[rowIndex]?.cells[columnIndex];
    if (!cell) return null;
    return {
      content: cell.content,
      text: cellReadableText(cell),
    };
  }
  return null;
}

const TableOverflowTooltip = /* @__PURE__ */ memo(
  /* @__PURE__ */
  forwardRef<TableOverflowTooltipHandle, TableOverflowTooltipProps>(
    function TableOverflowTooltip(
      {
        shellRef,
        scrollerRef,
        dataRef,
        disabled,
        resetKey,
        onCoveredCellClick,
        suppressedPointerRef,
      },
      ref,
    ) {
      const [active, setActive] = useState<ActiveOverflowTooltip | null>(null);
      const activeRef = useRef<ActiveOverflowTooltip | null>(null);
      activeRef.current = active;
      const disabledRef = useRef(disabled);
      disabledRef.current = disabled;

      const tooltipContentRef = useRef<HTMLDivElement | null>(null);
      const openTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
      const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
      const pendingTargetRef = useRef<HTMLElement | null>(null);
      const pointerInTooltipRef = useRef(false);
      const pointerDownInTooltipRef = useRef(false);
      const cellClickStartRef = useRef<{ x: number; y: number } | null>(null);

      const clearOpenTimer = useCallback(() => {
        if (openTimerRef.current) {
          clearTimeout(openTimerRef.current);
          openTimerRef.current = null;
        }
        pendingTargetRef.current = null;
      }, []);

      const clearCloseTimer = useCallback(() => {
        if (closeTimerRef.current) {
          clearTimeout(closeTimerRef.current);
          closeTimerRef.current = null;
        }
      }, []);

      const closeImmediately = useCallback(() => {
        clearOpenTimer();
        clearCloseTimer();
        pointerInTooltipRef.current = false;
        pointerDownInTooltipRef.current = false;
        cellClickStartRef.current = null;
        if (activeRef.current !== null) {
          activeRef.current = null;
          setActive(null);
        }
      }, [clearCloseTimer, clearOpenTimer]);

      const scheduleClose = useCallback(() => {
        clearCloseTimer();
        closeTimerRef.current = setTimeout(() => {
          closeTimerRef.current = null;
          if (
            !pointerInTooltipRef.current &&
            !pointerDownInTooltipRef.current &&
            !hasSelectionInside(tooltipContentRef.current)
          ) {
            closeImmediately();
          }
        }, OVERFLOW_TOOLTIP_CLOSE_DELAY_MS);
      }, [clearCloseTimer, closeImmediately]);

      const openForTarget = useCallback(
        (targetElement: HTMLElement) => {
          if (disabledRef.current || !targetElement.isConnected) return;
          if (!isElementOverflowing(targetElement)) return;
          const shell = shellRef.current;
          if (!shell) return;
          const resolved = resolveOverflowTooltipData(
            targetElement,
            dataRef.current,
          );
          if (!resolved || !resolved.text) return;

          const shellRect = shell.getBoundingClientRect();
          const targetRect = targetElement.getBoundingClientRect();
          const scroller = scrollerRef.current;
          const scrollerRect = scroller?.getBoundingClientRect();
          const clampToScroller =
            scrollerRect && scrollerRect.width > 0 && scrollerRect.height > 0;
          const left = clampToScroller
            ? Math.max(targetRect.left, scrollerRect.left)
            : targetRect.left;
          const right = clampToScroller
            ? Math.min(targetRect.right, scrollerRect.right)
            : targetRect.right;
          const top = clampToScroller
            ? Math.max(targetRect.top, scrollerRect.top)
            : targetRect.top;
          const bottom = clampToScroller
            ? Math.min(targetRect.bottom, scrollerRect.bottom)
            : targetRect.bottom;

          // The scroller starts below the toolbar. Its header cells are sticky.
          const boundaryTop =
            targetElement.dataset.overflowTooltip === 'header'
              ? scrollerRect?.top
              : scroller?.querySelector('thead th')?.getBoundingClientRect()
                  .bottom;
          const viewportTop = window.visualViewport?.offsetTop ?? 0;
          const collisionPaddingTop =
            OVERFLOW_TOOLTIP_COLLISION_PADDING_PX +
            Math.max(0, (boundaryTop ?? 0) - viewportTop);

          clearCloseTimer();
          pointerInTooltipRef.current = false;
          pointerDownInTooltipRef.current = false;
          cellClickStartRef.current = null;
          const nextActive: ActiveOverflowTooltip = {
            target: targetElement,
            content: resolved.content,
            text: resolved.text,
            collisionPaddingTop,
            anchorStyle: {
              position: 'absolute',
              left: left - shellRect.left - shell.clientLeft,
              top: top - shellRect.top - shell.clientTop,
              width: Math.max(1, right - left),
              height: Math.max(1, bottom - top),
              pointerEvents: 'none',
            },
          };
          activeRef.current = nextActive;
          setActive(nextActive);
        },
        [clearCloseTimer, dataRef, scrollerRef, shellRef],
      );

      useImperativeHandle(
        ref,
        () => ({
          handleMouseOver(event: ReactMouseEvent<HTMLDivElement>) {
            if (disabledRef.current) return;
            const suppressed = suppressedPointerRef?.current;
            if (suppressed) {
              if (
                isWithinSuppressedPointer(suppressed, {
                  x: event.clientX,
                  y: event.clientY,
                })
              ) {
                return;
              }
              suppressedPointerRef.current = null;
            }
            const targetElement =
              event.target instanceof Element
                ? event.target.closest<HTMLElement>('[data-overflow-tooltip]')
                : null;
            if (!targetElement) return;

            if (activeRef.current?.target === targetElement) {
              clearCloseTimer();
              return;
            }
            if (pendingTargetRef.current === targetElement) {
              return;
            }
            if (!isElementOverflowing(targetElement)) {
              clearOpenTimer();
              return;
            }

            if (activeRef.current !== null) {
              if (
                pointerDownInTooltipRef.current ||
                hasSelectionInside(tooltipContentRef.current)
              ) {
                return;
              }
              clearOpenTimer();
              openForTarget(targetElement);
              return;
            }

            clearOpenTimer();
            pendingTargetRef.current = targetElement;
            openTimerRef.current = setTimeout(() => {
              openTimerRef.current = null;
              pendingTargetRef.current = null;
              openForTarget(targetElement);
            }, OVERFLOW_TOOLTIP_OPEN_DELAY_MS);
          },
          handleMouseOut(event: ReactMouseEvent<HTMLDivElement>) {
            const targetElement =
              event.target instanceof Element
                ? event.target.closest<HTMLElement>('[data-overflow-tooltip]')
                : null;
            if (!targetElement) return;

            const relatedTarget =
              event.relatedTarget instanceof Node ? event.relatedTarget : null;
            if (relatedTarget && targetElement.contains(relatedTarget)) {
              return;
            }

            if (pendingTargetRef.current === targetElement) {
              clearOpenTimer();
            }

            if (activeRef.current?.target === targetElement) {
              if (
                relatedTarget &&
                tooltipContentRef.current?.contains(relatedTarget)
              ) {
                clearCloseTimer();
                return;
              }
              scheduleClose();
            }
          },
        }),
        [
          clearCloseTimer,
          clearOpenTimer,
          openForTarget,
          scheduleClose,
          suppressedPointerRef,
        ],
      );

      useEffect(() => {
        if (disabled) {
          closeImmediately();
        }
      }, [closeImmediately, disabled]);

      useEffect(() => {
        closeImmediately();
        const suppressed = suppressedPointerRef?.current;
        if (!suppressed) return;
        const clearOnMove = (event: PointerEvent) => {
          if (
            !isWithinSuppressedPointer(suppressed, {
              x: event.clientX,
              y: event.clientY,
            })
          ) {
            suppressedPointerRef.current = null;
            window.removeEventListener('pointermove', clearOnMove);
          }
        };
        window.addEventListener('pointermove', clearOnMove, { passive: true });
        return () => window.removeEventListener('pointermove', clearOnMove);
      }, [closeImmediately, resetKey, suppressedPointerRef]);

      useEffect(() => {
        return () => {
          clearOpenTimer();
          clearCloseTimer();
        };
      }, [clearCloseTimer, clearOpenTimer]);

      useEffect(() => {
        if (!active) return;
        const scroller = scrollerRef.current;
        const handleScroll = () => closeImmediately();
        const handleResize = () => closeImmediately();
        const handleSelectionChange = () => {
          if (
            !pointerInTooltipRef.current &&
            !pointerDownInTooltipRef.current &&
            !hasSelectionInside(tooltipContentRef.current)
          ) {
            scheduleClose();
          }
        };
        const handleWindowPointerUp = (event: PointerEvent) => {
          if (!pointerDownInTooltipRef.current) return;
          pointerDownInTooltipRef.current = false;
          const content = tooltipContentRef.current;
          if (content && event.composedPath().includes(content)) {
            return;
          }
          cellClickStartRef.current = null;
          pointerInTooltipRef.current = false;
          scheduleClose();
        };
        const handleInterruptedPress = () => {
          if (!pointerDownInTooltipRef.current) return;
          pointerDownInTooltipRef.current = false;
          pointerInTooltipRef.current = false;
          cellClickStartRef.current = null;
          scheduleClose();
        };
        const handleVisibilityChange = () => {
          if (document.hidden) handleInterruptedPress();
        };
        scroller?.addEventListener('scroll', handleScroll, { passive: true });
        document.addEventListener('selectionchange', handleSelectionChange);
        document.addEventListener('visibilitychange', handleVisibilityChange);
        window.addEventListener('resize', handleResize);
        window.addEventListener('pointerup', handleWindowPointerUp);
        window.addEventListener('pointercancel', handleInterruptedPress);
        window.addEventListener('blur', handleInterruptedPress);
        return () => {
          scroller?.removeEventListener('scroll', handleScroll);
          document.removeEventListener(
            'selectionchange',
            handleSelectionChange,
          );
          document.removeEventListener(
            'visibilitychange',
            handleVisibilityChange,
          );
          window.removeEventListener('resize', handleResize);
          window.removeEventListener('pointerup', handleWindowPointerUp);
          window.removeEventListener('pointercancel', handleInterruptedPress);
          window.removeEventListener('blur', handleInterruptedPress);
        };
      }, [active, closeImmediately, scheduleClose, scrollerRef]);

      if (!active) return null;

      return (
        <TooltipProvider delayDuration={0} disableHoverableContent>
          <Tooltip
            open
            disableHoverableContent
            onOpenChange={(open) => {
              if (!open) closeImmediately();
            }}
          >
            <TooltipTrigger asChild>
              <span
                aria-hidden="true"
                data-selection-copy-ignore
                data-overflow-tooltip-anchor
                style={active.anchorStyle}
              />
            </TooltipTrigger>
            <TooltipContent
              ref={tooltipContentRef}
              side="top"
              sideOffset={6}
              collisionPadding={{
                top: active.collisionPaddingTop,
                right: OVERFLOW_TOOLTIP_COLLISION_PADDING_PX,
                bottom: OVERFLOW_TOOLTIP_COLLISION_PADDING_PX,
                left: OVERFLOW_TOOLTIP_COLLISION_PADDING_PX,
              }}
              aria-label={active.text}
              className={`${styles.overflowTooltipContent} z-[calc(var(--web-shell-tooltip-z-index,1000)+1)] block max-w-none p-0 select-none`}
              onPointerEnter={() => {
                pointerInTooltipRef.current = true;
                clearCloseTimer();
              }}
              onPointerMove={(event) => {
                if (pointerDownInTooltipRef.current) {
                  const start = cellClickStartRef.current;
                  if (
                    start &&
                    Math.hypot(
                      event.clientX - start.x,
                      event.clientY - start.y,
                    ) > OVERFLOW_TOOLTIP_CLICK_SLOP_PX
                  ) {
                    cellClickStartRef.current = null;
                  }
                  return;
                }
                if (isInteractiveSelectionTarget(event.target)) return;
                const tableTarget = tableElementAtPoint(
                  shellRef.current,
                  event.clientX,
                  event.clientY,
                );
                if (
                  tableTarget &&
                  isInteractiveSelectionTarget(tableTarget) &&
                  !isWithinActiveHeaderTarget(
                    activeRef.current?.target,
                    tableTarget,
                  )
                ) {
                  // Let the browser hit the control on the next pointerdown.
                  flushSync(closeImmediately);
                }
              }}
              onPointerLeave={() => {
                pointerInTooltipRef.current = false;
                if (!pointerDownInTooltipRef.current) {
                  scheduleClose();
                }
              }}
              onPointerDown={(event) => {
                pointerDownInTooltipRef.current = true;
                cellClickStartRef.current =
                  event.button === 0 &&
                  !isInteractiveSelectionTarget(event.target) &&
                  !hasSelectionInside(tooltipContentRef.current)
                    ? { x: event.clientX, y: event.clientY }
                    : null;
                clearCloseTimer();
              }}
              onMouseDown={(event) => event.stopPropagation()}
              onClick={(event) => {
                const start = cellClickStartRef.current;
                cellClickStartRef.current = null;
                if (
                  !start ||
                  isInteractiveSelectionTarget(event.target) ||
                  hasSelectionInside(tooltipContentRef.current)
                ) {
                  return;
                }
                const tableTarget = tableElementAtPoint(
                  shellRef.current,
                  event.clientX,
                  event.clientY,
                );
                const cell = tableTarget?.closest<HTMLTableCellElement>(
                  TABLE_DATA_CELL_SELECTOR,
                );
                if (!cell || isInteractiveSelectionTarget(tableTarget ?? null))
                  return;
                // Dismissal sends a synthetic mouseover to the newly exposed cell.
                if (suppressedPointerRef) {
                  suppressedPointerRef.current = {
                    x: event.clientX,
                    y: event.clientY,
                  };
                }
                // Reveal the cell before the second press of a double-click.
                closeImmediately();
                onCoveredCellClick(
                  Number(cell.dataset.rowIndex),
                  Number(cell.dataset.columnIndex),
                );
              }}
            >
              <div
                className={`${styles.overflowTooltipBody} select-text`}
                data-overflow-tooltip-content
              >
                {active.content}
              </div>
            </TooltipContent>
          </Tooltip>
        </TooltipProvider>
      );
    },
  ),
);

function CustomColumnsPopover({
  headers,
  columnOrder,
  hiddenColumns,
  detailColumns,
  freezeFirstColumn,
  onFreezeFirstColumnChange,
  onToggleTableColumn,
  onToggleAllTableColumns,
  onToggleDetailColumn,
  onToggleAllDetailColumns,
  onReset,
  onDragStart,
  onDragEnd,
  onDragOver,
  onDrop,
}: {
  headers: EnhancedTableCell[];
  columnOrder: number[];
  hiddenColumns: Set<number>;
  detailColumns: Set<number>;
  freezeFirstColumn: boolean;
  onFreezeFirstColumnChange: (frozen: boolean) => void;
  onToggleTableColumn: (columnIndex: number) => void;
  onToggleAllTableColumns: (visible: boolean) => void;
  onToggleDetailColumn: (columnIndex: number) => void;
  onToggleAllDetailColumns: (visible: boolean) => void;
  onReset: () => void;
  onDragStart: (
    event: ReactDragEvent<HTMLButtonElement>,
    columnIndex: number,
  ) => void;
  onDragEnd: () => void;
  onDragOver: (event: ReactDragEvent<HTMLElement>) => void;
  onDrop: (event: ReactDragEvent<HTMLElement>, columnIndex: number) => void;
}) {
  const { t } = useI18n();
  const id = useId();
  const visibleColumnCount = headers.length - hiddenColumns.size;
  const allTableColumnsVisible = visibleColumnCount === headers.length;
  const allDetailColumnsVisible = detailColumns.size === headers.length;
  const tableColumnsChecked =
    visibleColumnCount === 0
      ? false
      : allTableColumnsVisible
        ? true
        : 'indeterminate';
  const detailColumnsChecked =
    detailColumns.size === 0
      ? false
      : allDetailColumnsVisible
        ? true
        : 'indeterminate';

  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="sm"
          className={`${styles.toolbarControl} ${styles.compactToolbarControl}`}
          aria-label={t('markdownTable.customColumns')}
          type="button"
        >
          <BoltIcon />
          <span className={styles.compactToolbarLabel}>
            {t('markdownTable.customColumns')}
          </span>
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        onKeyDown={handleShadowDialogTab}
        className={`${styles.columnsPopover} max-h-[min(520px,calc(100vh-16px))] w-80 max-w-[85vw] gap-0 overflow-auto p-0`}
      >
        <TableFreezeColumnOption
          frozen={freezeFirstColumn}
          disabled={visibleColumnCount === 0}
          onCheckedChange={onFreezeFirstColumnChange}
        />
        <div className="flex items-center gap-3 border-b px-3 py-3">
          <Checkbox
            checked={tableColumnsChecked}
            onCheckedChange={(checked) =>
              onToggleAllTableColumns(checked === true)
            }
            aria-label={t('markdownTable.customColumns.toggleAllTable')}
          />
          <span className="flex-1 text-xs text-muted-foreground">
            {t('markdownTable.customColumns.tableSection')}
          </span>
          <Button variant="ghost" size="sm" type="button" onClick={onReset}>
            {t('markdownTable.customColumns.reset')}
          </Button>
        </div>
        <div className="p-2">
          {columnOrder.map((columnIndex) => {
            const header = headers[columnIndex];
            if (!header) return null;
            const columnName =
              header.text ||
              t('markdownTable.column', { index: columnIndex + 1 });
            return (
              <div
                key={header.key}
                className="flex min-h-9 items-center gap-2 rounded-md px-1.5 hover:bg-muted"
                onDragOver={onDragOver}
                onDrop={(event) => onDrop(event, columnIndex)}
              >
                <button
                  className="flex size-7 shrink-0 cursor-grab items-center justify-center rounded-md text-muted-foreground hover:bg-muted-foreground/10 active:cursor-grabbing"
                  type="button"
                  draggable
                  onDragStart={(event) => onDragStart(event, columnIndex)}
                  onDragEnd={onDragEnd}
                  aria-label={t('markdownTable.moveColumn', {
                    column: columnName,
                  })}
                >
                  <GripVerticalIcon className="size-3.5" />
                </button>
                <Checkbox
                  id={`${id}-table-${columnIndex}`}
                  checked={!hiddenColumns.has(columnIndex)}
                  onCheckedChange={() => onToggleTableColumn(columnIndex)}
                />
                <Label
                  htmlFor={`${id}-table-${columnIndex}`}
                  className="min-w-0 flex-1 cursor-pointer truncate font-normal"
                >
                  {columnName}
                </Label>
              </div>
            );
          })}
        </div>
        <div className="flex items-center gap-3 border-y px-3 py-3">
          <Checkbox
            checked={detailColumnsChecked}
            onCheckedChange={(checked) =>
              onToggleAllDetailColumns(checked === true)
            }
            aria-label={t('markdownTable.customColumns.toggleAllDetails')}
          />
          <span className="text-xs text-muted-foreground">
            {t('markdownTable.customColumns.detailSection')}
          </span>
        </div>
        <div className="p-2">
          {headers.map((header, columnIndex) => {
            const columnName =
              header.text ||
              t('markdownTable.column', { index: columnIndex + 1 });
            return (
              <div
                key={`${header.key}-detail`}
                className="flex min-h-9 items-center gap-2 rounded-md px-1.5 hover:bg-muted"
              >
                <Checkbox
                  id={`${id}-detail-${columnIndex}`}
                  checked={detailColumns.has(columnIndex)}
                  onCheckedChange={() => onToggleDetailColumn(columnIndex)}
                />
                <Label
                  htmlFor={`${id}-detail-${columnIndex}`}
                  className="min-w-0 flex-1 cursor-pointer truncate font-normal"
                >
                  {columnName}
                </Label>
              </div>
            );
          })}
        </div>
      </PopoverContent>
    </Popover>
  );
}

function TableColumnGroup({
  metrics,
  indexes,
  widths,
  rotated,
  cappedColumn,
  resizing,
  previewRef,
  hasFillerColumn,
}: {
  metrics: readonly AdaptiveColumnMetric[];
  indexes: number[];
  widths: Record<number, number>;
  rotated: boolean;
  cappedColumn: number | undefined;
  resizing: ColumnResizeState | null;
  previewRef: RefObject<((width: number) => void) | null>;
  hasFillerColumn: boolean;
}) {
  const [preview, setPreview] = useState<{
    drag: ColumnResizeState;
    width: number;
  } | null>(null);
  useImperativeHandle(
    previewRef,
    () => (width: number) => {
      if (resizing) setPreview({ drag: resizing, width });
    },
    [resizing],
  );
  const manualWidths = useMemo(
    () =>
      preview && preview.drag === resizing
        ? applyColumnWidth(widths, resizing.columnIndex, preview.width)
        : widths,
    [preview, resizing, widths],
  );
  const flexibleWidths = useMemo(
    () =>
      buildAdaptiveFlexibleWidths({
        metrics,
        visibleColumnIndexes: indexes,
        manualWidths,
        actionColumnWidth: ACTION_COLUMN_WIDTH,
        compressToFit: rotated,
      }),
    [indexes, manualWidths, metrics, rotated],
  );
  const columnGroupStyle = (columnIndex: number): CSSProperties => {
    const width = manualWidths[columnIndex] ?? flexibleWidths[columnIndex];
    if (columnIndex !== cappedColumn) return { width };
    // Leave room to interact with the scrolling columns without overwriting
    // the preferred width when the pane shrinks.
    const preferred = typeof width === 'number' ? `${width}px` : width;
    return {
      width: `min(${preferred}, max(${MIN_COLUMN_WIDTH}px, 100cqw - ${FROZEN_RESERVED_WIDTH}px))`,
    };
  };
  return (
    <colgroup>
      <col className={styles.actionColumn} style={ACTION_COLUMN_STYLE} />
      {indexes.map((columnIndex) => (
        <col
          key={`column-${columnIndex}`}
          style={columnGroupStyle(columnIndex)}
        />
      ))}
      {hasFillerColumn && <col className={styles.fillerColumn} />}
    </colgroup>
  );
}

export function EnhancedTable({
  table,
  toolbarExtra,
}: {
  table: EnhancedTableData;
  toolbarExtra?: ReactNode;
}) {
  const { language, isRtl, t } = useI18n();
  const registerInteractionBlocker = useInteractionBlocker();
  const focusComposer = useRef<(() => void) | undefined>(undefined);
  const portalRoot = useWebShellPortalRoot();
  const appTheme = useTheme();
  const tableId = useId();
  const [fullscreen, setFullscreen] = useState(false);
  const { isLandscapeRotated } = useTableLandscapeFullscreen(fullscreen);
  const isLandscapeRotatedRef = useRef(isLandscapeRotated);
  isLandscapeRotatedRef.current = isLandscapeRotated;
  const [landscapePortalRoot, setLandscapePortalRoot] =
    useState<HTMLDivElement | null>(null);
  const [sort, setSort] = useState<SortState | null>(null);
  const [filters, setFilters] = useState<Record<number, ColumnFilter>>({});
  const [searchQuery, setSearchQuery] = useState('');
  const [selection, setSelection] = useState<SelectionRange | null>(null);
  const [openFilterMenu, setOpenFilterMenu] = useState<OpenFilterMenu | null>(
    null,
  );
  const [columnContextMenu, setColumnContextMenu] =
    useState<ColumnContextMenu | null>(null);
  const [hiddenColumns, setHiddenColumns] = useState<Set<number>>(
    () => new Set(),
  );
  const [detailColumns, setDetailColumns] = useState<Set<number>>(
    () => new Set(initialColumnOrder(table.columnCount)),
  );
  const [columnWidths, setColumnWidths] = useState<Record<number, number>>({});
  const [columnOrder, setColumnOrder] = useState<number[]>(() =>
    initialColumnOrder(table.columnCount),
  );
  const [activeColumn, setActiveColumn] = useState<number | null>(null);
  const [freezeFirstColumn, setFreezeFirstColumn] = useState(false);
  const [resizingColumn, setResizingColumn] =
    useState<ColumnResizeState | null>(null);
  const [detailRowKey, setDetailRowKey] = useState<string | null>(null);
  const [cellDialog, setCellDialog] = useState<CellDialogState | null>(null);
  const [longTextExpanded, setLongTextExpanded] = useState(false);
  const [hasMeasuredOverflow, setHasMeasuredOverflow] = useState(false);
  const [hasLayoutAvailable, setHasLayoutAvailable] = useState(false);
  const [density, setDensity] = useState<TableDensity>('standard');
  const frozenShadowRef = useRef<HTMLDivElement>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [copiedVisible, setCopiedVisible] = useState(false);
  const [copiedSelection, setCopiedSelection] = useState(false);
  const [copiedCellDialog, setCopiedCellDialog] = useState(false);
  const draggingRef = useRef(false);
  const lastTapRef = useRef<(CellDialogState & { time: number }) | null>(null);
  const suppressSyntheticDoubleClickUntilRef = useRef(0);
  const previewWidthRef = useRef<{ columnIndex: number; width: number } | null>(
    null,
  );
  const finishResize = useCallback(() => {
    const preview = previewWidthRef.current;
    if (preview) {
      setColumnWidths((current) =>
        applyColumnWidth(current, preview.columnIndex, preview.width),
      );
    }
    previewWidthRef.current = null;
    setResizingColumn(null);
  }, []);
  useEffect(() => {
    lastTapRef.current = null;
    suppressSyntheticDoubleClickUntilRef.current = 0;
    finishResize();
  }, [finishResize, isLandscapeRotated]);
  const pendingTouchSelectionRef = useRef<{
    cell: HTMLTableCellElement;
    doubleTap: boolean;
    rowIndex: number;
    columnIndex: number;
    startX: number;
    startY: number;
    timer: ReturnType<typeof setTimeout>;
    cleanup: () => void;
  } | null>(null);
  const cancelPendingTouchSelection = useCallback(() => {
    const pending = pendingTouchSelectionRef.current;
    if (!pending) return;
    clearTimeout(pending.timer);
    pending.cleanup();
    pendingTouchSelectionRef.current = null;
  }, []);
  const copiedVisibleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const copiedSelectionTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const copiedCellDialogTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const copiedVisibleGenRef = useRef(0);
  const copiedSelectionGenRef = useRef(0);
  const copiedCellDialogGenRef = useRef(0);
  const mountedRef = useRef(true);
  const [shell, setShell] = useState<HTMLDivElement | null>(null);
  const shellRef = useRef<HTMLDivElement | null>(null);
  const attachShell = useCallback((node: HTMLDivElement | null) => {
    shellRef.current = node;
    setShell(node);
  }, []);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const overflowTooltipRef = useRef<TableOverflowTooltipHandle | null>(null);
  const fullscreenButtonRef = useRef<HTMLButtonElement | null>(null);
  const inlineMessageRow = useRef<string | undefined>(undefined);
  const fullscreenClickPointerRef = useRef<{ x: number; y: number } | null>(
    null,
  );
  const toolbarRef = useRef<HTMLDivElement | null>(null);
  const copyButtonRef = useRef<HTMLButtonElement | null>(null);
  const densityButtonRef = useRef<HTMLButtonElement | null>(null);
  const inlineHeightRef = useRef(0);
  const scrollPositionRef = useRef<TableScrollPosition | null>(null);
  const [scrollerNode, setScrollerNode] = useState<HTMLDivElement | null>(null);
  const attachScroller = useCallback((node: HTMLDivElement | null) => {
    containerRef.current = node;
    const position = scrollPositionRef.current;
    if (node && position) {
      node.scrollTop = position.top;
      node.scrollLeft = position.left;
      scrollPositionRef.current = null;
    }
    setScrollerNode(node);
  }, []);
  const frozenHeaderCellRef = useRef<HTMLTableCellElement | null>(null);
  const detailToggleAnchorRef = useRef<{
    element: HTMLElement;
    scrollContainer: HTMLElement | null;
    top: number;
  } | null>(null);
  const columnContextMenuRef = useRef<HTMLDivElement | null>(null);
  const cellDialogRef = useRef<HTMLDivElement | null>(null);
  const cellDialogValueRef = useRef<HTMLDivElement | null>(null);
  const cellDialogFocusReturnRef = useRef<HTMLElement | null>(null);
  const pendingSelectionRef = useRef<{
    rowIndex: number;
    columnIndex: number;
  } | null>(null);
  const selectionFrameRef = useRef(0);
  const autoScrollFrameRef = useRef(0);
  const pointerRef = useRef<{ x: number; y: number } | null>(null);
  const draggingColumnRef = useRef<number | null>(null);
  const tableStructureKey = useMemo(
    () =>
      `${table.columnCount}\0${table.headers.map((header) => header.text).join('\0')}`,
    [table.columnCount, table.headers],
  );
  const tableStructureKeyRef = useRef(tableStructureKey);

  const closeFilterMenu = useCallback(() => {
    setOpenFilterMenu(null);
  }, []);

  const resetCopiedVisible = useCallback(() => {
    copiedVisibleGenRef.current += 1;
    if (copiedVisibleTimerRef.current) {
      clearTimeout(copiedVisibleTimerRef.current);
      copiedVisibleTimerRef.current = null;
    }
    setCopiedVisible(false);
  }, []);

  const resetCopiedSelection = useCallback(() => {
    copiedSelectionGenRef.current += 1;
    if (copiedSelectionTimerRef.current) {
      clearTimeout(copiedSelectionTimerRef.current);
      copiedSelectionTimerRef.current = null;
    }
    setCopiedSelection(false);
  }, []);

  // The dialog opens with focus on its own non-editable container, so a
  // select-all keystroke falls through to the document and highlights the whole
  // page instead of the one value the dialog exists to show. Scope it to the
  // value box, which is what a read-only input would do.
  const handleCellDialogKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      handleShadowDialogTab(event);
      // Cmd/Ctrl+A only. The browser's own select-all is keyed to the physical
      // key, so match `code` as well: on a Cyrillic or Greek layout the A key
      // reports `key === 'ф'` and matching `key` alone would let the keystroke
      // through to the unscoped default. Adding Shift or Alt makes it a
      // different chord that the browser or the host page owns, so those are
      // left alone.
      const selectsAll =
        (event.metaKey || event.ctrlKey) &&
        !event.shiftKey &&
        !event.altKey &&
        (event.code === 'KeyA' || event.key.toLowerCase() === 'a');
      if (!selectsAll) {
        return;
      }
      const valueNode = cellDialogValueRef.current;
      const selection = document.getSelection();
      if (!valueNode || !selection) {
        return;
      }
      // Engines that follow the Selection spec ignore a range rooted in a
      // ShadowRoot, which is where the value box lives when the Web Shell is
      // embedded with `shadowDom: true` (portals). Consuming the keystroke
      // there would clear the old selection and select nothing, so leave that
      // configuration on the browser default.
      if (valueNode.getRootNode() !== valueNode.ownerDocument) {
        return;
      }
      event.preventDefault();
      const range = document.createRange();
      range.selectNodeContents(valueNode);
      selection.removeAllRanges();
      selection.addRange(range);
    },
    [],
  );

  const resetCopiedCellDialog = useCallback(() => {
    copiedCellDialogGenRef.current += 1;
    if (copiedCellDialogTimerRef.current) {
      clearTimeout(copiedCellDialogTimerRef.current);
      copiedCellDialogTimerRef.current = null;
    }
    setCopiedCellDialog(false);
  }, []);

  const extendSelection = useCallback(
    (rowIndex: number, columnIndex: number) => {
      if (!draggingRef.current) return;
      pendingSelectionRef.current = { rowIndex, columnIndex };
      if (selectionFrameRef.current) return;
      selectionFrameRef.current = requestAnimationFrame(() => {
        selectionFrameRef.current = 0;
        const pendingSelection = pendingSelectionRef.current;
        pendingSelectionRef.current = null;
        if (!pendingSelection) return;
        setSelection((current) =>
          applySelectionFocus(
            current,
            pendingSelection.rowIndex,
            pendingSelection.columnIndex,
          ),
        );
      });
    },
    [],
  );

  const findCellAtPoint = useCallback(
    (clientX: number, clientY: number) => {
      const scroller = containerRef.current;
      if (!scroller) return null;
      const firstCell = scroller.querySelector<HTMLTableCellElement>(
        `tbody ${TABLE_DATA_CELL_SELECTOR}`,
      );
      if (!firstCell) return null;
      const cells =
        firstCell.parentElement!.querySelectorAll<HTMLTableCellElement>(
          '[data-column-index]',
        );
      const clamped = clampTableBodyHitTestPoint({
        scrollerRect: scroller.getBoundingClientRect(),
        scrollerClientWidth: scroller.clientWidth,
        scrollerClientHeight: scroller.clientHeight,
        headerRect:
          scroller.querySelector('thead')?.getBoundingClientRect() ?? null,
        firstCellRect: firstCell.getBoundingClientRect(),
        lastCellRect: cells[cells.length - 1]!.getBoundingClientRect(),
        clientX,
        clientY,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        rotated: isLandscapeRotatedRef.current,
      });
      if (!clamped) return null;
      const root = shell?.getRootNode();
      const hitTestRoot = root instanceof ShadowRoot ? root : document;
      const cell = hitTestRoot
        .elementFromPoint?.(clamped.x, clamped.y)
        ?.closest<HTMLTableCellElement>(TABLE_DATA_CELL_SELECTOR);
      if (!cell || !scroller.contains(cell)) return null;
      return {
        rowIndex: Number(cell.dataset.rowIndex),
        columnIndex: Number(cell.dataset.columnIndex),
      };
    },
    [shell],
  );

  const runAutoScroll = useCallback(() => {
    autoScrollFrameRef.current = 0;
    if (!draggingRef.current) return;
    const scroller = containerRef.current;
    const pointer = pointerRef.current;
    if (scroller && pointer) {
      const { dx, dy } = getAutoScrollDelta(
        scroller.getBoundingClientRect(),
        pointer,
        AUTO_SCROLL_EDGE,
        autoScrollStep,
        isLandscapeRotatedRef.current,
      );
      if (dx !== 0 || dy !== 0) {
        const previousTop = scroller.scrollTop;
        const previousLeft = scroller.scrollLeft;
        scroller.scrollTop += dy;
        scroller.scrollLeft += dx;
        if (
          scroller.scrollTop !== previousTop ||
          scroller.scrollLeft !== previousLeft
        ) {
          const cell = findCellAtPoint(pointer.x, pointer.y);
          if (cell) extendSelection(cell.rowIndex, cell.columnIndex);
          autoScrollFrameRef.current = requestAnimationFrame(runAutoScroll);
        }
      }
    }
  }, [extendSelection, findCellAtPoint]);

  const startAutoScroll = useCallback(() => {
    if (autoScrollFrameRef.current) return;
    autoScrollFrameRef.current = requestAnimationFrame(runAutoScroll);
  }, [runAutoScroll]);

  const stopAutoScroll = useCallback(() => {
    if (autoScrollFrameRef.current) {
      cancelAnimationFrame(autoScrollFrameRef.current);
      autoScrollFrameRef.current = 0;
    }
  }, []);

  const flushPendingSelection = useCallback(() => {
    if (selectionFrameRef.current) {
      cancelAnimationFrame(selectionFrameRef.current);
      selectionFrameRef.current = 0;
    }
    const pendingSelection = pendingSelectionRef.current;
    pendingSelectionRef.current = null;
    if (!pendingSelection) return;
    setSelection((current) =>
      applySelectionFocus(
        current,
        pendingSelection.rowIndex,
        pendingSelection.columnIndex,
      ),
    );
  }, []);

  const touchDragCleanupRef = useRef<(() => void) | null>(null);
  const detachTouchDragMoveListener = useCallback(() => {
    const cleanup = touchDragCleanupRef.current;
    if (!cleanup) return;
    touchDragCleanupRef.current = null;
    cleanup();
  }, []);

  const stopDragging = useCallback(() => {
    cancelPendingTouchSelection();
    detachTouchDragMoveListener();
    flushPendingSelection();
    stopAutoScroll();
    draggingRef.current = false;
    setIsDragging(false);
  }, [
    cancelPendingTouchSelection,
    detachTouchDragMoveListener,
    flushPendingSelection,
    stopAutoScroll,
  ]);

  const scope = useTableSelectionReset(() => {
    stopDragging();
    setSelection(null);
    setActiveColumn(null);
    finishResize();
    setOpenFilterMenu(null);
    setColumnContextMenu(null);
    cellDialogFocusReturnRef.current = null;
    setCellDialog(null);
    resetCopiedCellDialog();
    resetCopiedVisible();
    setFullscreen(false);
  });

  const attachTouchDragMoveListener = useCallback(() => {
    if (touchDragCleanupRef.current) return;
    const onTouchStart = (event: TouchEvent) => {
      if (event.touches.length > 1) stopDragging();
    };
    const onTouchMove = (event: TouchEvent) => {
      const touch = event.touches[0];
      if (!touch) return;
      if (draggingRef.current && event.cancelable) {
        event.preventDefault();
      }
      pointerRef.current = { x: touch.clientX, y: touch.clientY };
      startAutoScroll();
    };
    const onTouchEndOrCancel = () => {
      stopDragging();
    };
    window.addEventListener('touchstart', onTouchStart, { passive: true });
    window.addEventListener('touchmove', onTouchMove, { passive: false });
    window.addEventListener('touchend', onTouchEndOrCancel);
    window.addEventListener('touchcancel', onTouchEndOrCancel);
    touchDragCleanupRef.current = () => {
      window.removeEventListener('touchstart', onTouchStart);
      window.removeEventListener('touchmove', onTouchMove);
      window.removeEventListener('touchend', onTouchEndOrCancel);
      window.removeEventListener('touchcancel', onTouchEndOrCancel);
    };
  }, [startAutoScroll, stopDragging]);

  useEffect(() => {
    const stopDraggingWhenHidden = () => {
      if (document.hidden) stopDragging();
    };
    window.addEventListener('mouseup', stopDragging);
    window.addEventListener('blur', stopDragging);
    document.addEventListener('visibilitychange', stopDraggingWhenHidden);
    return () => {
      window.removeEventListener('mouseup', stopDragging);
      window.removeEventListener('blur', stopDragging);
      document.removeEventListener('visibilitychange', stopDraggingWhenHidden);
      detachTouchDragMoveListener();
      stopAutoScroll();
      if (selectionFrameRef.current) {
        cancelAnimationFrame(selectionFrameRef.current);
      }
    };
  }, [detachTouchDragMoveListener, stopAutoScroll, stopDragging]);

  useEffect(() => {
    if (!isDragging) return;
    const trackMouse = (event: MouseEvent) => {
      pointerRef.current = { x: event.clientX, y: event.clientY };
      startAutoScroll();
    };
    window.addEventListener('mousemove', trackMouse);
    return () => {
      window.removeEventListener('mousemove', trackMouse);
    };
  }, [isDragging, startAutoScroll]);

  useEffect(() => {
    if (tableStructureKeyRef.current === tableStructureKey) return;
    tableStructureKeyRef.current = tableStructureKey;
    setSort(null);
    setFilters({});
    setSearchQuery('');
    setSelection(null);
    setOpenFilterMenu(null);
    setColumnContextMenu(null);
    setHiddenColumns(new Set());
    setDetailColumns(new Set(initialColumnOrder(table.columnCount)));
    setColumnWidths({});
    setColumnOrder(initialColumnOrder(table.columnCount));
    setActiveColumn(null);
    setFreezeFirstColumn(false);
    previewWidthRef.current = null;
    setResizingColumn(null);
    setDetailRowKey(null);
    setCellDialog(null);
    setLongTextExpanded(false);
    setHasMeasuredOverflow(false);
    setHasLayoutAvailable(false);
    setDensity('standard');
    resetCopiedVisible();
    resetCopiedSelection();
    resetCopiedCellDialog();
    cancelPendingTouchSelection();
    detachTouchDragMoveListener();
    lastTapRef.current = null;
    suppressSyntheticDoubleClickUntilRef.current = 0;
    stopAutoScroll();
    draggingRef.current = false;
    draggingColumnRef.current = null;
    setIsDragging(false);
  }, [
    cancelPendingTouchSelection,
    detachTouchDragMoveListener,
    resetCopiedSelection,
    resetCopiedCellDialog,
    resetCopiedVisible,
    stopAutoScroll,
    table.columnCount,
    tableStructureKey,
  ]);

  useEffect(() => {
    resetCopiedSelection();
  }, [resetCopiedSelection, selection]);

  useEffect(() => {
    // StrictMode simulates an unmount/remount without re-running useRef's
    // initializer, so restore this before clipboard callbacks can run.
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cancelPendingTouchSelection();
      if (copiedVisibleTimerRef.current) {
        clearTimeout(copiedVisibleTimerRef.current);
        copiedVisibleTimerRef.current = null;
      }
      if (copiedSelectionTimerRef.current) {
        clearTimeout(copiedSelectionTimerRef.current);
        copiedSelectionTimerRef.current = null;
      }
      if (copiedCellDialogTimerRef.current) {
        clearTimeout(copiedCellDialogTimerRef.current);
        copiedCellDialogTimerRef.current = null;
      }
    };
  }, [cancelPendingTouchSelection]);

  useEffect(() => {
    if (!openFilterMenu) return;
    const filterOwnerId = `${tableId}-filter-${openFilterMenu.columnIndex}`;
    // Scroll does not cross shadow roots. In fullscreen, listen inside the
    // fixed dialog so keyboard-induced background scrolling is ignored.
    const scrollRoot = fullscreen ? shell : document;
    const closeOnScroll = (event: Event) => {
      // Expiring copy feedback can scroll the toolbar without moving the filter anchor.
      if (event.target === toolbarRef.current) return;
      if (event.target instanceof Element) {
        const owner = event.target.closest(
          '[data-markdown-table-filter-owner]',
        );
        if (
          owner?.getAttribute('data-markdown-table-filter-owner') ===
          filterOwnerId
        ) {
          return;
        }
      }
      setOpenFilterMenu(null);
    };
    const closeOnResize = () => setOpenFilterMenu(null);
    scrollRoot?.addEventListener('scroll', closeOnScroll, true);
    window.addEventListener('resize', closeOnResize);
    return () => {
      scrollRoot?.removeEventListener('scroll', closeOnScroll, true);
      window.removeEventListener('resize', closeOnResize);
    };
  }, [fullscreen, openFilterMenu, shell, tableId]);

  useEffect(() => {
    if (!columnContextMenu) return;
    const closeMenu = (event: MouseEvent) => {
      const menu = columnContextMenuRef.current;
      if (!menu || !event.composedPath().includes(menu)) {
        setColumnContextMenu(null);
      }
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setColumnContextMenu(null);
      }
    };
    const closeOnScrollOrResize = () => setColumnContextMenu(null);
    document.addEventListener('mousedown', closeMenu);
    document.addEventListener('keydown', closeOnEscape);
    document.addEventListener('scroll', closeOnScrollOrResize, true);
    window.addEventListener('resize', closeOnScrollOrResize);
    return () => {
      document.removeEventListener('mousedown', closeMenu);
      document.removeEventListener('keydown', closeOnEscape);
      document.removeEventListener('scroll', closeOnScrollOrResize, true);
      window.removeEventListener('resize', closeOnScrollOrResize);
    };
  }, [columnContextMenu]);

  useEffect(() => {
    if (activeColumn === null) return;
    const clearActiveColumnOnOutsideMouseDown = (event: MouseEvent) => {
      const path = event.composedPath();
      const menu = columnContextMenuRef.current;
      if (shell && !path.includes(shell) && (!menu || !path.includes(menu))) {
        setActiveColumn(null);
      }
    };
    const clearActiveColumnOnEscape = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        openFilterMenu ||
        cellDialog ||
        columnContextMenu
      )
        return;
      if (event.key === 'Escape') setActiveColumn(null);
    };
    document.addEventListener('mousedown', clearActiveColumnOnOutsideMouseDown);
    document.addEventListener('keydown', clearActiveColumnOnEscape);
    return () => {
      document.removeEventListener(
        'mousedown',
        clearActiveColumnOnOutsideMouseDown,
      );
      document.removeEventListener('keydown', clearActiveColumnOnEscape);
    };
  }, [activeColumn, cellDialog, columnContextMenu, openFilterMenu, shell]);

  const hasSelection = selection !== null;
  useEffect(() => {
    if (!hasSelection) return;
    const clearSelectionOnOutsideMouseDown = (event: MouseEvent) => {
      const path = event.composedPath();
      const isCopyMenuClick = path.some(
        (node) =>
          node instanceof Element && node.hasAttribute('data-copy-menu'),
      );
      if (
        shell &&
        !path.includes(shell) &&
        !isCopyMenuClick &&
        !shell.querySelector('[data-web-shell-analysis-active]')
      ) {
        stopDragging();
        setSelection(null);
      }
    };
    document.addEventListener('mousedown', clearSelectionOnOutsideMouseDown);
    return () => {
      document.removeEventListener(
        'mousedown',
        clearSelectionOnOutsideMouseDown,
      );
    };
  }, [hasSelection, shell, stopDragging]);

  const orderedVisibleColumnIndexes = useMemo(
    () =>
      columnOrder
        .filter((index) => index >= 0 && index < table.columnCount)
        .filter((index) => !hiddenColumns.has(index)),
    [columnOrder, hiddenColumns, table.columnCount],
  );
  const columnFilteredRows = useMemo(
    () => applyFilters(table.rows, filters),
    [filters, table.rows],
  );
  const filteredRows = useMemo(
    () =>
      filterRowsByGlobalSearch(
        columnFilteredRows,
        orderedVisibleColumnIndexes,
        searchQuery,
      ),
    [columnFilteredRows, orderedVisibleColumnIndexes, searchQuery],
  );
  const visibleRows = useMemo(
    () => sortRows(filteredRows, sort),
    [filteredRows, sort],
  );
  useEffect(() => {
    setSelection((current) => {
      if (!current) return current;
      return getSelectionRowBounds(current).maxRow < visibleRows.length
        ? current
        : null;
    });
  }, [visibleRows.length]);
  const openFilterOptions = useMemo(() => {
    if (!openFilterMenu) return [];
    const columnIndex = openFilterMenu.columnIndex;
    return getColumnOptions(
      applyFilters(table.rows, filters, columnIndex),
      columnIndex,
      t('markdownTable.blank'),
    );
  }, [filters, openFilterMenu, t, table.rows]);
  const numericColumns = useMemo(
    () =>
      table.headers.map((_, columnIndex) =>
        isMostlyNumericColumn(table.rows, columnIndex),
      ),
    [table.headers, table.rows],
  );
  const detailColumnIndexes = useMemo(
    () =>
      initialColumnOrder(table.columnCount).filter((index) =>
        detailColumns.has(index),
      ),
    [detailColumns, table.columnCount],
  );
  // A keyed cell can move without unmounting. Cancel before either touchend
  // or the hold timer commits a selection at its previous row index.
  useLayoutEffect(() => {
    const pending = pendingTouchSelectionRef.current;
    if (
      pending &&
      (!containerRef.current?.contains(pending.cell) ||
        pending.cell.dataset.rowIndex !== String(pending.rowIndex))
    ) {
      cancelPendingTouchSelection();
    }
  }, [visibleRows, orderedVisibleColumnIndexes, cancelPendingTouchSelection]);
  const frozenColumnIndex = freezeFirstColumn
    ? orderedVisibleColumnIndexes[0]
    : undefined;
  const adaptiveColumnTextMeasurements = useMemo(
    () =>
      measureAdaptiveColumnText(
        table.headers.map((header, columnIndex) => ({
          headerText: header.text,
          cellTexts: table.rows.map((row) =>
            cellReadableText(row.cells[columnIndex]!),
          ),
        })),
        shell,
      ),
    [shell, table.headers, table.rows],
  );
  const adaptiveColumnMetrics = useMemo(
    () =>
      computeAdaptiveColumnMetricsFromMeasurements(
        adaptiveColumnTextMeasurements,
        density,
      ),
    [adaptiveColumnTextMeasurements, density],
  );
  const previewRef = useRef<((width: number) => void) | null>(null);
  const hasFillerColumn = orderedVisibleColumnIndexes.every(
    (index) => columnWidths[index] !== undefined,
  );
  const currentCellDialogCell = useMemo(() => {
    if (!cellDialog) return null;
    const row = visibleRows.find((item) => item.key === cellDialog.rowKey);
    return row?.cells[cellDialog.columnIndex] ?? null;
  }, [cellDialog, visibleRows]);
  const currentCellDialogColumnName = useMemo(() => {
    if (!cellDialog) return '';
    const header = table.headers[cellDialog.columnIndex];
    return (
      header?.text ||
      t('markdownTable.column', { index: cellDialog.columnIndex + 1 })
    );
  }, [cellDialog, t, table.headers]);
  const currentCellDialogText = currentCellDialogCell?.text;
  useEffect(() => {
    resetCopiedVisible();
  }, [resetCopiedVisible, orderedVisibleColumnIndexes, visibleRows]);

  useEffect(() => {
    if (!resizingColumn) return;
    let frame = 0;
    let width: number | null = null;
    const { columnIndex } = resizingColumn;
    let needsFiller = resizingColumn.needsFiller;
    const previewWidth = () => {
      frame = 0;
      const next = width;
      if (next === null) return;
      previewWidthRef.current = { columnIndex, width: next };
      if (needsFiller) {
        needsFiller = false;
        setColumnWidths((current) =>
          applyColumnWidth(current, columnIndex, next),
        );
      } else {
        previewRef.current?.(next);
      }
    };
    const resizeColumn = (event: MouseEvent) => {
      const axisPos = getLogicalInlinePos(event, isLandscapeRotatedRef.current);
      const deltaX = isRtl
        ? resizingColumn.startX - axisPos
        : axisPos - resizingColumn.startX;
      // A double-click on the same handle carries a pixel or two of drift;
      // committing it would freeze a flexible column and flip the auto-fit
      // toggle into its reset branch before `dblclick` fires.
      const nextWidth = clampColumnWidth(
        resizingColumn.startWidth,
        deltaX,
        resizingColumn.maxWidth,
      );
      if (
        width === null &&
        (Math.abs(deltaX) <= COLUMN_RESIZE_DRAG_SLOP_PX ||
          nextWidth === resizingColumn.startWidth)
      )
        return;
      if (width === nextWidth) return;
      width = nextWidth;
      if (!frame) frame = requestAnimationFrame(previewWidth);
    };
    const stopResize = () => {
      if (frame) cancelAnimationFrame(frame);
      if (width !== null) previewWidthRef.current = { columnIndex, width };
      finishResize();
    };
    const stopResizeWhenHidden = () => {
      if (document.hidden) stopResize();
    };
    window.addEventListener('mousemove', resizeColumn);
    window.addEventListener('mouseup', stopResize);
    window.addEventListener('blur', stopResize);
    document.addEventListener('visibilitychange', stopResizeWhenHidden);
    return () => {
      window.removeEventListener('mousemove', resizeColumn);
      window.removeEventListener('mouseup', stopResize);
      window.removeEventListener('blur', stopResize);
      document.removeEventListener('visibilitychange', stopResizeWhenHidden);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [finishResize, isRtl, resizingColumn]);

  useEffect(() => {
    if (detailRowKey && !visibleRows.some((row) => row.key === detailRowKey)) {
      setDetailRowKey(null);
    }
    if (
      cellDialog &&
      !visibleRows.some(
        (row) =>
          row.key === cellDialog.rowKey && row.cells[cellDialog.columnIndex],
      )
    ) {
      setCellDialog(null);
    }
  }, [cellDialog, detailRowKey, visibleRows]);

  useLayoutEffect(() => {
    const anchor = detailToggleAnchorRef.current;
    detailToggleAnchorRef.current = null;
    if (!anchor?.element.isConnected) return;
    const offset =
      getLogicalBlockStart(
        anchor.element.getBoundingClientRect(),
        isLandscapeRotatedRef.current,
      ) - anchor.top;
    if (offset === 0) return;
    if (anchor.scrollContainer) {
      anchor.scrollContainer.scrollTop += offset;
    } else {
      window.scrollBy(0, offset);
    }
  }, [detailRowKey]);

  useEffect(() => {
    if (!cellDialog) return;
    return registerInteractionBlocker();
  }, [cellDialog, registerInteractionBlocker]);

  useEffect(() => {
    if (!fullscreen) return;
    return registerInteractionBlocker();
  }, [fullscreen, registerInteractionBlocker]);

  useEffect(() => {
    if (!cellDialog) return;
    resetCopiedCellDialog();
  }, [cellDialog, currentCellDialogText, resetCopiedCellDialog]);

  useEffect(() => {
    if (!cellDialog) return;
    return () => {
      const focusReturn = cellDialogFocusReturnRef.current;
      cellDialogFocusReturnRef.current = null;
      if (focusReturn?.isConnected) focusReturn.focus({ preventScroll: true });
    };
  }, [cellDialog]);

  const clearAllFilters = () => {
    setSelection(null);
    setFilters({});
    closeFilterMenu();
  };
  const setFrozenFirstColumn = (frozen: boolean) => {
    setFreezeFirstColumn(frozen);
    setColumnContextMenu(null);
  };

  const setColumnFilter = (
    columnIndex: number,
    nextFilter: ColumnFilter | undefined,
  ) => {
    lastTapRef.current = null;
    setSelection(null);
    setFilters((current) => {
      const next = { ...current };
      if (nextFilter && isFilterActive(nextFilter)) {
        next[columnIndex] = nextFilter;
      } else {
        delete next[columnIndex];
      }
      return next;
    });
    closeFilterMenu();
  };

  const toggleSort = (columnIndex: number) => {
    lastTapRef.current = null;
    setSelection(null);
    setActiveColumn(columnIndex);
    setSort((current) => {
      if (current?.columnIndex !== columnIndex) {
        return { columnIndex, direction: 'asc' };
      }
      if (current.direction === 'asc') {
        return { columnIndex, direction: 'desc' };
      }
      return null;
    });
  };

  const setFilterMenuOpen = (columnIndex: number, open: boolean) => {
    if (!open) {
      setOpenFilterMenu((current) =>
        current?.columnIndex === columnIndex ? null : current,
      );
      return;
    }
    setSelection(null);
    setActiveColumn(columnIndex);
    setColumnContextMenu(null);
    setOpenFilterMenu({ columnIndex });
  };

  const toggleTableColumn = (columnIndex: number) => {
    setSelection(null);
    setActiveColumn((current) => (current === columnIndex ? null : current));
    closeFilterMenu();
    setFilters((current) => {
      const next = { ...current };
      delete next[columnIndex];
      return next;
    });
    setSort((current) =>
      current?.columnIndex === columnIndex ? null : current,
    );
    setHiddenColumns((current) => {
      const next = new Set(current);
      if (next.has(columnIndex)) {
        next.delete(columnIndex);
      } else {
        next.add(columnIndex);
      }
      return next;
    });
  };

  const toggleAllTableColumns = (visible: boolean) => {
    setSelection(null);
    setActiveColumn(null);
    closeFilterMenu();
    if (visible) {
      setHiddenColumns(new Set());
      return;
    }
    setHiddenColumns(new Set(initialColumnOrder(table.columnCount)));
    setFilters({});
    setSort(null);
  };

  const toggleDetailColumn = (columnIndex: number) => {
    setDetailColumns((current) => {
      const next = new Set(current);
      if (next.has(columnIndex)) {
        next.delete(columnIndex);
      } else {
        next.add(columnIndex);
      }
      return next;
    });
  };

  const toggleAllDetailColumns = (visible: boolean) => {
    setDetailColumns(
      visible
        ? new Set(initialColumnOrder(table.columnCount))
        : new Set<number>(),
    );
  };

  const resetColumns = () => {
    setSelection(null);
    setActiveColumn(null);
    closeFilterMenu();
    setColumnOrder(initialColumnOrder(table.columnCount));
    setHiddenColumns(new Set());
    setDetailColumns(new Set(initialColumnOrder(table.columnCount)));
    setColumnWidths({});
  };

  const toggleFreezeFirstColumnFromMenu = () => {
    setFreezeFirstColumn((current) => !current);
    setColumnContextMenu(null);
  };

  const openColumnContextMenu = (
    event: ReactMouseEvent<HTMLElement>,
    columnIndex: number,
  ) => {
    if (columnIndex !== orderedVisibleColumnIndexes[0]) {
      return;
    }
    event.preventDefault();
    setSelection(null);
    setActiveColumn(columnIndex);
    setOpenFilterMenu(null);
    const menuWidth = 220;
    const menuHeight = 72;
    const rotated = isLandscapeRotatedRef.current;
    // The rotated dialog is the menu's containing block, so both the origin
    // and the clamp extents live on the stage's swapped axes.
    const origin = rotated
      ? getRotatedStagePointer(event, window.innerWidth)
      : { left: event.clientX, top: event.clientY };
    const inlineExtent = rotated ? window.innerHeight : window.innerWidth;
    const blockExtent = rotated ? window.innerWidth : window.innerHeight;
    setColumnContextMenu({
      left: Math.max(6, Math.min(origin.left, inlineExtent - menuWidth - 6)),
      top: Math.max(6, Math.min(origin.top, blockExtent - menuHeight - 6)),
    });
  };

  const toggleRowDetail = (rowKey: string, rowElement: HTMLElement | null) => {
    lastTapRef.current = null;
    if (detailRowKey !== rowKey && rowElement) {
      detailToggleAnchorRef.current = {
        element: rowElement,
        // The delta is in logical block coordinates. Only the in-rotation
        // scroller shares that axis; an ancestor outside the rotated dialog
        // (or the window) would apply it to a physical axis instead.
        scrollContainer: isLandscapeRotatedRef.current
          ? containerRef.current
          : findVerticalScrollContainer(shell?.parentElement ?? null),
        top: getLogicalBlockStart(
          rowElement.getBoundingClientRect(),
          isLandscapeRotatedRef.current,
        ),
      };
    }
    setSelection(null);
    setCellDialog(null);
    resetCopiedCellDialog();
    setDetailRowKey((current) => (current === rowKey ? null : rowKey));
  };

  const openCellDialog = (rowKey: string, columnIndex: number) => {
    lastTapRef.current = null;
    const activeElement = getShadowAwareActiveElement(shell);
    cellDialogFocusReturnRef.current =
      activeElement instanceof HTMLElement ? activeElement : null;
    setSelection(null);
    setOpenFilterMenu(null);
    setDetailRowKey(null);
    resetCopiedCellDialog();
    setCellDialog({
      rowKey,
      columnIndex,
    });
  };

  const closeCellDialog = () => {
    setCellDialog(null);
    resetCopiedCellDialog();
  };

  const copyCellDialogValue = () => {
    if (currentCellDialogText == null) return;
    const copyGeneration = copiedCellDialogGenRef.current;
    void writeClipboardText(sanitizeForClipboard(currentCellDialogText))
      .then(() => {
        if (!mountedRef.current) return;
        if (copiedCellDialogGenRef.current !== copyGeneration) return;
        if (copiedCellDialogTimerRef.current) {
          clearTimeout(copiedCellDialogTimerRef.current);
        }
        setCopiedCellDialog(true);
        copiedCellDialogTimerRef.current = setTimeout(
          () => setCopiedCellDialog(false),
          2000,
        );
      })
      .catch(warnClipboardWriteFailure);
  };

  const scrollToCell = useCallback(
    (row: number, column: number, align: 'nearest' | 'center') => {
      const scroller = containerRef.current;
      if (!scroller) return;
      const alignCell = () => {
        const cell = scroller.querySelector<HTMLElement>(
          `td[data-row-index="${row}"][data-column-index="${column}"]`,
        );
        cell?.scrollIntoView?.({ block: align, inline: align });
        return !!cell;
      };
      if (!alignCell()) tableWindows.get(scroller)?.reveal(row, alignCell);
    },
    [],
  );
  const keyboardSelection = useRef<SelectionRange | null>(null);
  useLayoutEffect(() => {
    if (!selection || keyboardSelection.current !== selection) return;
    keyboardSelection.current = null;
    scrollToCell(selection.focusRow, selection.focusCol, 'nearest');
  }, [selection, scrollToCell]);

  const selectionRowBounds = useMemo(
    () => (selection ? getSelectionRowBounds(selection) : null),
    [selection],
  );
  const selectedColumnIndexSet = useMemo(
    () =>
      new Set(getSelectedColumnIndexes(selection, orderedVisibleColumnIndexes)),
    [selection, orderedVisibleColumnIndexes],
  );
  const markdownSelectionForAction = useMemo(
    () =>
      scope
        ? markdownSelection(
            table,
            visibleRows,
            selection
              ? [...selectedColumnIndexSet]
              : orderedVisibleColumnIndexes,
            selectionRowBounds,
            searchQuery,
            filters,
            sort,
          )
        : undefined,
    [
      filters,
      orderedVisibleColumnIndexes,
      scope,
      searchQuery,
      selectedColumnIndexSet,
      selection,
      selectionRowBounds,
      sort,
      table,
      visibleRows,
    ],
  );

  const isCellSelected = (rowIndex: number, columnIndex: number): boolean => {
    if (!selectionRowBounds) return false;
    const { minRow, maxRow } = selectionRowBounds;
    return (
      rowIndex >= minRow &&
      rowIndex <= maxRow &&
      selectedColumnIndexSet.has(columnIndex)
    );
  };

  const cappedColumn =
    orderedVisibleColumnIndexes.length > 1 ? frozenColumnIndex : undefined;

  useLayoutEffect(() => {
    const scroller = containerRef.current;
    if (!freezeFirstColumn || frozenColumnIndex === undefined) {
      scroller?.style.removeProperty('--frozen-column-width');
      return;
    }
    const frozenHeader = frozenHeaderCellRef.current;
    const shadow = frozenShadowRef.current;
    if (!shell || !frozenHeader || !shadow) return;
    const updateShadowPosition = () => {
      const frozenRect = frozenHeader.getBoundingClientRect();
      const left = getFrozenShadowInlineOffset(
        shell.getBoundingClientRect(),
        frozenRect,
        shell.clientLeft,
        isRtl,
        isLandscapeRotated,
      );
      scroller?.style.setProperty(
        '--frozen-column-width',
        `${frozenRect.width}px`,
      );
      shadow.style.left = `${left}px`;
    };
    updateShadowPosition();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', updateShadowPosition);
      return () => {
        window.removeEventListener('resize', updateShadowPosition);
        scroller?.style.removeProperty('--frozen-column-width');
      };
    }
    const resizeObserver = new ResizeObserver(updateShadowPosition);
    resizeObserver.observe(shell);
    resizeObserver.observe(frozenHeader);
    return () => {
      resizeObserver.disconnect();
      scroller?.style.removeProperty('--frozen-column-width');
    };
  }, [
    columnWidths,
    density,
    freezeFirstColumn,
    frozenColumnIndex,
    isLandscapeRotated,
    isRtl,
    orderedVisibleColumnIndexes,
    shell,
  ]);

  const syncSeparatorAria = useCallback(
    (header: HTMLTableCellElement | null, scroller: HTMLDivElement) => {
      const handle = header?.querySelector('[role="separator"]');
      const width = header?.offsetWidth;
      if (!handle || !width) return;
      handle.setAttribute('aria-valuenow', String(width));
      handle.setAttribute(
        'aria-valuemax',
        String(
          Math.max(
            cappedColumn !== undefined && header === frozenHeaderCellRef.current
              ? frozenResizeLimit(scroller.clientWidth)
              : MAX_COLUMN_WIDTH,
            width,
          ),
        ),
      );
    },
    [cappedColumn],
  );

  const longTextExpandedRef = useRef(longTextExpanded);
  longTextExpandedRef.current = longTextExpanded;
  const resizingColumnRef = useRef(resizingColumn);
  resizingColumnRef.current = resizingColumn;
  const measureCellOverflow = useCallback(() => {
    if (longTextExpandedRef.current) {
      // Expanded cells are not clamped; drop any stale overflow flag so an
      // empty filtered table does not keep offering "Collapse text".
      setHasMeasuredOverflow(false);
      return;
    }
    // Column-group previews still resize observed headers every frame.
    // Wait until the drag ends to scan the body at its final width.
    if (resizingColumnRef.current !== null) return;
    const scroller = containerRef.current;
    if (!scroller) {
      setHasMeasuredOverflow(false);
      return;
    }
    const nodes = scroller.querySelectorAll<HTMLElement>(
      '[data-overflow-tooltip="cell"], [data-overflow-tooltip="detail-value"]',
    );
    let overflowing = false;
    let layoutAvailable = false;
    for (const node of nodes) {
      if (node.clientHeight > 0) layoutAvailable = true;
      if (isElementOverflowing(node)) {
        overflowing = true;
      }
      if (overflowing && layoutAvailable) break;
    }
    setHasLayoutAvailable((current) =>
      current === layoutAvailable ? current : layoutAvailable,
    );
    setHasMeasuredOverflow((current) =>
      current === overflowing ? current : overflowing,
    );
  }, []);

  useLayoutEffect(() => {
    const scroller = containerRef.current;
    if (!scroller || typeof ResizeObserver === 'undefined') return;
    // CSS distributes spare width without a React render. Mirror the actual
    // untransformed border box for assistive technology, not the base estimate.
    // Width changes alone don't require re-observing every header.
    const observer = new ResizeObserver((entries) => {
      for (const { target } of entries) {
        const header =
          target === scroller
            ? frozenHeaderCellRef.current
            : (target as HTMLTableCellElement);
        syncSeparatorAria(header, scroller);
      }
      measureCellOverflow();
    });
    if (cappedColumn !== undefined) observer.observe(scroller);
    for (const th of scroller.querySelectorAll('thead th[aria-sort]'))
      observer.observe(th);
    return () => observer.disconnect();
  }, [
    shell,
    orderedVisibleColumnIndexes,
    cappedColumn,
    syncSeparatorAria,
    measureCellOverflow,
  ]);

  useLayoutEffect(() => {
    if (resizingColumn !== null) return;
    const scroller = containerRef.current;
    if (!scroller || typeof ResizeObserver === 'undefined') return;
    for (const th of scroller.querySelectorAll<HTMLTableCellElement>(
      'thead th[aria-sort]',
    )) {
      syncSeparatorAria(th, scroller);
    }
  }, [
    adaptiveColumnMetrics,
    columnWidths,
    resizingColumn,
    shell,
    syncSeparatorAria,
  ]);

  const resizeBounds = (handle: HTMLButtonElement, columnIndex: number) => {
    const rect = handle.closest('th')?.getBoundingClientRect();
    const rendered =
      rect &&
      Math.round(getLogicalRectInlineSize(rect, isLandscapeRotatedRef.current));
    const startWidth =
      rendered ||
      (columnWidths[columnIndex] ??
        adaptiveColumnMetrics[columnIndex]?.baseWidth ??
        DEFAULT_COLUMN_WIDTH);
    const pane = containerRef.current?.clientWidth;
    const maxWidth =
      columnIndex === cappedColumn && pane
        ? frozenResizeLimit(pane)
        : MAX_COLUMN_WIDTH;
    return { startWidth, maxWidth };
  };

  const startColumnResize = (
    event: ReactMouseEvent<HTMLButtonElement>,
    columnIndex: number,
  ) => {
    event.preventDefault();
    event.stopPropagation();
    setResizingColumn({
      columnIndex,
      // The last flexible column needs a filler in every row on the first move.
      needsFiller:
        !hasFillerColumn &&
        orderedVisibleColumnIndexes.every(
          (index) => index === columnIndex || columnWidths[index] !== undefined,
        ),
      startX: getLogicalInlinePos(event, isLandscapeRotatedRef.current),
      ...resizeBounds(event.currentTarget, columnIndex),
    });
  };

  const autoFitColumn = (columnIndex: number) => {
    const metric = adaptiveColumnMetrics[columnIndex];
    if (!metric) return;
    setColumnWidths((current) =>
      current[columnIndex] !== undefined
        ? applyColumnWidth(current, columnIndex, metric.baseWidth, {
            reset: true,
          })
        : applyColumnWidth(current, columnIndex, metric.autoFitWidth),
    );
  };

  const resizeColumnWithKeyboard = (
    event: ReactKeyboardEvent<HTMLButtonElement>,
    columnIndex: number,
  ) => {
    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey)
      return;

    let delta = 0;
    if (event.key === 'ArrowRight') {
      delta = isRtl
        ? -KEYBOARD_COLUMN_RESIZE_STEP
        : KEYBOARD_COLUMN_RESIZE_STEP;
    } else if (event.key === 'ArrowLeft') {
      delta = isRtl
        ? KEYBOARD_COLUMN_RESIZE_STEP
        : -KEYBOARD_COLUMN_RESIZE_STEP;
    }

    if (delta === 0) return;

    event.preventDefault();
    event.stopPropagation();
    const { startWidth, maxWidth } = resizeBounds(
      event.currentTarget,
      columnIndex,
    );
    setColumnWidths((current) => {
      const nextWidth = clampColumnWidth(startWidth, delta, maxWidth);
      return nextWidth === startWidth
        ? current
        : applyColumnWidth(current, columnIndex, nextWidth);
    });
  };

  const startColumnDrag = (
    event: ReactDragEvent<HTMLButtonElement>,
    columnIndex: number,
  ) => {
    event.stopPropagation();
    setActiveColumn(columnIndex);
    draggingColumnRef.current = columnIndex;
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData(COLUMN_DRAG_MIME, String(columnIndex));
  };

  const stopColumnDrag = () => {
    draggingColumnRef.current = null;
  };

  const dragOverColumn = (event: ReactDragEvent<HTMLElement>) => {
    if (
      draggingColumnRef.current === null ||
      !hasColumnDragData(event.dataTransfer)
    ) {
      return;
    }
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
  };

  const dropColumn = (
    event: ReactDragEvent<HTMLElement>,
    targetColumnIndex: number,
  ) => {
    const sourceColumnIndex = draggingColumnRef.current;
    stopColumnDrag();
    if (sourceColumnIndex === null || !hasColumnDragData(event.dataTransfer)) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    setSelection(null);
    setActiveColumn(sourceColumnIndex);
    setColumnOrder((current) =>
      moveColumn(current, sourceColumnIndex, targetColumnIndex),
    );
  };

  const setSingleCellSelection = useCallback(
    (rowIndex: number, columnIndex: number) => {
      setOpenFilterMenu(null);
      setActiveColumn(null);
      setSelection({
        anchorRow: rowIndex,
        anchorCol: columnIndex,
        focusRow: rowIndex,
        focusCol: columnIndex,
      });
    },
    [],
  );

  const focusCellSelection = useCallback(() => {
    const scroller = containerRef.current;
    if (scroller) {
      scroller.focus({ preventScroll: true });
      scroller.dataset.pointerFocus = 'true';
    }
  }, []);

  const selectCoveredCell = useCallback(
    (rowIndex: number, columnIndex: number) => {
      focusCellSelection();
      setSingleCellSelection(rowIndex, columnIndex);
    },
    [focusCellSelection, setSingleCellSelection],
  );

  const startSelectionAtCell = (
    rowIndex: number,
    columnIndex: number,
    pointer: { x: number; y: number },
  ) => {
    setSingleCellSelection(rowIndex, columnIndex);
    draggingRef.current = true;
    setIsDragging(true);
    pointerRef.current = pointer;
    startAutoScroll();
  };

  const startSelection = (
    event: ReactMouseEvent<HTMLTableCellElement>,
    rowIndex: number,
    columnIndex: number,
  ) => {
    if (event.button !== 0 || isInteractiveSelectionTarget(event.target))
      return;
    event.preventDefault();
    focusCellSelection();
    startSelectionAtCell(rowIndex, columnIndex, {
      x: event.clientX,
      y: event.clientY,
    });
  };

  const getTouchCell = (
    touch: ReactTouchEvent<HTMLTableCellElement>['touches'][number],
  ) => {
    const root = shell?.getRootNode();
    const hitTestRoot = root instanceof ShadowRoot ? root : document;
    const element = hitTestRoot.elementFromPoint(touch.clientX, touch.clientY);
    const cell = element?.closest<HTMLTableCellElement>(
      TABLE_DATA_CELL_SELECTOR,
    );
    if (!cell || !shell?.contains(cell)) return null;
    const rowIndex = Number(cell.dataset.rowIndex);
    const columnIndex = Number(cell.dataset.columnIndex);
    if (!Number.isInteger(rowIndex) || !Number.isInteger(columnIndex)) {
      return null;
    }
    return { rowIndex, columnIndex };
  };

  const startTouchSelection = (
    event: ReactTouchEvent<HTMLTableCellElement>,
    rowIndex: number,
    columnIndex: number,
  ) => {
    const previous = lastTapRef.current;
    if (
      event.touches.length !== 1 ||
      isInteractiveSelectionTarget(event.target)
    ) {
      lastTapRef.current = null;
      cancelPendingTouchSelection();
      return;
    }
    const touch = event.touches[0]!;
    const startX = touch.clientX;
    const startY = touch.clientY;
    cancelPendingTouchSelection();
    const cancelOnMultiTouch = (touchEvent: TouchEvent) => {
      if (touchEvent.touches.length > 1) {
        lastTapRef.current = null;
        cancelPendingTouchSelection();
      }
    };
    window.addEventListener('touchstart', cancelOnMultiTouch, {
      passive: true,
    });
    const timer = setTimeout(() => {
      cancelPendingTouchSelection();
      if (!mountedRef.current) return;
      attachTouchDragMoveListener();
      startSelectionAtCell(rowIndex, columnIndex, {
        x: startX,
        y: startY,
      });
    }, TOUCH_SELECTION_HOLD_MS);
    pendingTouchSelectionRef.current = {
      cell: event.currentTarget,
      doubleTap:
        previous !== null &&
        previous.rowKey === visibleRows[rowIndex]?.key &&
        previous.columnIndex === columnIndex &&
        Date.now() - previous.time <= TOUCH_DOUBLE_TAP_WINDOW_MS,
      rowIndex,
      columnIndex,
      startX,
      startY,
      timer,
      cleanup: () =>
        window.removeEventListener('touchstart', cancelOnMultiTouch),
    };
  };

  const extendTouchSelection = (
    event: ReactTouchEvent<HTMLTableCellElement>,
  ) => {
    if (event.touches.length !== 1) {
      lastTapRef.current = null;
      cancelPendingTouchSelection();
      return;
    }
    const touch = event.touches[0];
    if (!touch) return;
    const pending = pendingTouchSelectionRef.current;
    if (pending) {
      if (
        Math.hypot(
          touch.clientX - pending.startX,
          touch.clientY - pending.startY,
        ) > TOUCH_SCROLL_SLOP_PX
      ) {
        lastTapRef.current = null;
        cancelPendingTouchSelection();
      }
      return;
    }
    if (!draggingRef.current) return;
    const cell = getTouchCell(touch);
    if (!cell) return;
    extendSelection(cell.rowIndex, cell.columnIndex);
  };

  const endTouchSelection = (event: ReactTouchEvent<HTMLTableCellElement>) => {
    const pending = pendingTouchSelectionRef.current;
    if (pending) {
      cancelPendingTouchSelection();
      const row = visibleRows[pending.rowIndex];
      // Touch browsers (notably iOS/Linux WebKit) do not reliably synthesize
      // dblclick from two taps, in either portrait inline or fullscreen mode.
      if (row) {
        if (pending.doubleTap) {
          // Otherwise touch browsers send compatibility mouse/dblclick events
          // to the new overlay or reopen it immediately.
          event.preventDefault();
          lastTapRef.current = null;
          suppressSyntheticDoubleClickUntilRef.current =
            Date.now() + SYNTHETIC_DBLCLICK_SUPPRESS_MS;
          openCellDialog(row.key, pending.columnIndex);
          return;
        }
        lastTapRef.current = {
          rowKey: row.key,
          columnIndex: pending.columnIndex,
          time: Date.now(),
        };
      }
      setSingleCellSelection(pending.rowIndex, pending.columnIndex);
      return;
    }
    stopDragging();
  };

  const handleCellMouseDown = (
    event: ReactMouseEvent<HTMLTableCellElement>,
  ) => {
    const cell = event.currentTarget;
    startSelection(
      event,
      Number(cell.dataset.rowIndex),
      Number(cell.dataset.columnIndex),
    );
  };

  const handleCellMouseEnter = (
    event: ReactMouseEvent<HTMLTableCellElement>,
  ) => {
    if (!draggingRef.current) return;
    const cell = event.currentTarget;
    extendSelection(
      Number(cell.dataset.rowIndex),
      Number(cell.dataset.columnIndex),
    );
  };

  const handleCellTouchStart = (
    event: ReactTouchEvent<HTMLTableCellElement>,
  ) => {
    const cell = event.currentTarget;
    startTouchSelection(
      event,
      Number(cell.dataset.rowIndex),
      Number(cell.dataset.columnIndex),
    );
  };

  const handleCellTouchCancel = () => {
    lastTapRef.current = null;
    stopDragging();
  };

  const handleCellDoubleClick = (
    event: ReactMouseEvent<HTMLTableCellElement>,
  ) => {
    if (
      isInteractiveSelectionTarget(event.target) ||
      Date.now() < suppressSyntheticDoubleClickUntilRef.current
    ) {
      return;
    }
    const cell = event.currentTarget;
    const row = visibleRows[Number(cell.dataset.rowIndex)];
    if (!row) return;
    openCellDialog(row.key, Number(cell.dataset.columnIndex));
  };

  const copySelection = () => {
    const text = getSelectionText(
      selection,
      visibleRows,
      orderedVisibleColumnIndexes,
    );
    if (!text) return;
    const copyGeneration = copiedSelectionGenRef.current;
    void writeClipboardText(text)
      .then(() => {
        if (!mountedRef.current) return;
        if (copiedSelectionGenRef.current !== copyGeneration) return;
        if (copiedSelectionTimerRef.current) {
          clearTimeout(copiedSelectionTimerRef.current);
        }
        setCopiedSelection(true);
        copiedSelectionTimerRef.current = setTimeout(
          () => setCopiedSelection(false),
          2000,
        );
      })
      .catch(warnClipboardWriteFailure);
  };

  const copyVisible = (text: string) => {
    if (!text) return;
    const copyGeneration = copiedVisibleGenRef.current;
    void writeClipboardText(text)
      .then(() => {
        if (!mountedRef.current) return;
        if (copiedVisibleGenRef.current !== copyGeneration) return;
        if (copiedVisibleTimerRef.current) {
          clearTimeout(copiedVisibleTimerRef.current);
        }
        setCopiedVisible(true);
        copiedVisibleTimerRef.current = setTimeout(
          () => setCopiedVisible(false),
          2000,
        );
      })
      .catch(warnClipboardWriteFailure);
  };

  const copyVisibleTable = () => {
    copyVisible(
      getVisibleTableText(
        table.headers,
        visibleRows,
        orderedVisibleColumnIndexes,
      ),
    );
  };

  const copyVisibleTableMarkdown = () => {
    copyVisible(
      getVisibleTableMarkdown(
        table.headers,
        visibleRows,
        orderedVisibleColumnIndexes,
      ),
    );
  };

  const focusToolbarMenu = (open: boolean, menu: 'copy' | 'density') => {
    if (!open || !(portalRoot?.getRootNode() instanceof ShadowRoot)) return;
    // Run after portal entry, including reopening during its close animation.
    requestAnimationFrame(() => {
      portalRoot
        .querySelector<HTMLElement>(
          `[data-${menu}-menu="${tableId}"][data-state="open"] [role^="menuitem"]`,
        )
        ?.focus();
    });
  };

  const handleCopy = (event: ClipboardEvent<HTMLDivElement>) => {
    if (hasNativeSelection()) return;
    const text = getSelectionText(
      selection,
      visibleRows,
      orderedVisibleColumnIndexes,
    );
    if (!text) return;
    event.preventDefault();
    event.clipboardData.setData('text/plain', text);
  };

  const selectionStatistics = useMemo(
    () =>
      getSelectionStatistics(
        selection,
        visibleRows,
        orderedVisibleColumnIndexes,
      ),
    [orderedVisibleColumnIndexes, selection, visibleRows],
  );
  const selectedCount =
    selectionRowBounds && selectionRowBounds.maxRow < visibleRows.length
      ? (selectionRowBounds.maxRow - selectionRowBounds.minRow + 1) *
        selectedColumnIndexSet.size
      : 0;
  const activeFilterCount =
    Object.values(filters).filter(isFilterActive).length;
  const scrollEdges = useTableScrollEdges(
    scrollerNode,
    isRtl,
    `${orderedVisibleColumnIndexes.join(',')}:${density}:${fullscreen ? 1 : 0}:${isLandscapeRotated ? 1 : 0}:${Object.values(columnWidths).join(',')}:${visibleRows.length}`,
  );
  const maxLinesForDensity = DENSITY_MAX_LINES[density];
  const hasStaticLongText = useMemo(
    () =>
      visibleRows.some((row) =>
        orderedVisibleColumnIndexes.some((columnIndex) => {
          const cell = row.cells[columnIndex];
          return cell
            ? isPotentiallyTruncatedText(
                cellReadableText(cell),
                maxLinesForDensity,
              )
            : false;
        }),
      ),
    [maxLinesForDensity, orderedVisibleColumnIndexes, visibleRows],
  );
  useLayoutEffect(() => {
    measureCellOverflow();
  }, [
    columnWidths,
    density,
    detailColumns,
    detailRowKey,
    fullscreen,
    isLandscapeRotated,
    longTextExpanded,
    measureCellOverflow,
    orderedVisibleColumnIndexes,
    resizingColumn,
    shell,
    visibleRows,
  ]);
  const windowed = useRowWindow(visibleRows.length);
  const detailIndex = detailRowKey
    ? visibleRows.findIndex((row) => row.key === detailRowKey)
    : -1;
  const hasLongText =
    (hasStaticLongText && (!hasLayoutAvailable || windowed)) ||
    hasMeasuredOverflow ||
    (longTextExpanded &&
      visibleRows.length > 0 &&
      orderedVisibleColumnIndexes.length > 0);
  const rowSummary =
    visibleRows.length === table.rows.length
      ? t('markdownTable.rows', { count: table.rows.length })
      : t('markdownTable.rowsFiltered', {
          visible: visibleRows.length,
          total: table.rows.length,
        });
  const overflowTooltipDataRef = useRef<TableOverflowTooltipData>({
    headers: table.headers,
    visibleRows,
    defaultColumnLabel: (columnIndex) =>
      t('markdownTable.column', { index: columnIndex + 1 }),
  });
  overflowTooltipDataRef.current = {
    headers: table.headers,
    visibleRows,
    defaultColumnLabel: (columnIndex) =>
      t('markdownTable.column', { index: columnIndex + 1 }),
  };

  const renderCellContent = (cell: EnhancedTableCell, expanded: boolean) => {
    const hasContent = cellReadableText(cell).length > 0;
    const collapsed = !expanded && hasContent;
    return (
      <div
        className={`${styles.cellContent} ${
          collapsed ? styles.cellContentCollapsed : ''
        }`}
      >
        <div
          className={styles.cellText}
          data-overflow-tooltip={collapsed ? 'cell' : undefined}
        >
          {cell.content}
        </div>
      </div>
    );
  };

  const renderDetailValue = (
    cell: EnhancedTableCell,
    expanded: boolean,
    rowIndex: number,
    columnIndex: number,
  ) => {
    const isEmpty = cell.text.length === 0;
    const collapsed = !expanded && !isEmpty;
    return (
      <div
        className={`${styles.detailValueContent} ${
          collapsed ? styles.detailValueCollapsed : ''
        } ${isEmpty ? styles.emptyValue : ''}`}
      >
        <div
          className={styles.detailValueText}
          data-overflow-tooltip={collapsed ? 'detail-value' : undefined}
          data-row-index={collapsed ? rowIndex : undefined}
          data-column-index={collapsed ? columnIndex : undefined}
        >
          {isEmpty ? t('markdownTable.emptyValue') : cell.content}
        </div>
      </div>
    );
  };

  const changeFullscreen = (
    open: boolean,
    triggerPointer: { x: number; y: number } | null = null,
  ) => {
    stopDragging();
    lastTapRef.current = null;
    finishResize();
    fullscreenClickPointerRef.current = triggerPointer;
    if (open) {
      inlineHeightRef.current = shell?.getBoundingClientRect().height ?? 0;
      inlineMessageRow.current = shell?.closest<HTMLElement>(
        '[data-message-row-key]',
      )?.dataset.messageRowKey;
    }
    const scroller = containerRef.current;
    if (scroller) {
      scrollPositionRef.current = {
        top: scroller.scrollTop,
        left: scroller.scrollLeft,
        measurements: tableWindows.get(scroller)?.takeSnapshot(),
      };
    }
    setOpenFilterMenu(null);
    setColumnContextMenu(null);
    setFullscreen(open);
  };
  const fullscreenLabel = t(
    fullscreen ? 'common.exitFullscreen' : 'common.fullscreen',
  );
  const tableContent = (
    <div
      ref={attachShell}
      data-selection-copy-table
      dir={isRtl ? 'rtl' : 'ltr'}
      onTouchStart={() => {
        // Cells consume the first tap before bubbling; toolbar/header taps interrupt it.
        lastTapRef.current = null;
      }}
      className={`${styles.tableShell} ${densityClassName(density)} ${
        freezeFirstColumn ? styles.hasFrozenColumn : ''
      } ${isDragging ? styles.dragging : ''} ${fullscreen ? styles.fullscreenTable : ''}`}
    >
      <TooltipProvider delayDuration={300}>
        <div
          key={`toolbar:${scope ?? ''}`}
          ref={toolbarRef}
          className={styles.toolbar}
          data-selection-copy-ignore
        >
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                ref={fullscreenButtonRef}
                className={styles.iconButton}
                type="button"
                onClick={(event) => {
                  changeFullscreen(
                    !fullscreen,
                    resolveFullscreenTriggerPointer(event),
                  );
                }}
                aria-label={fullscreenLabel}
              >
                {fullscreen ? <Minimize2Icon /> : <Maximize2Icon />}
              </button>
            </TooltipTrigger>
            <TooltipContent side="top">{fullscreenLabel}</TooltipContent>
          </Tooltip>
          <span className={styles.summary}>{rowSummary}</span>
          {import.meta.env.MODE !== 'transcript' && scope && (
            <TableSelectionAction
              inlineMessageRow={
                fullscreen ? inlineMessageRow.current : undefined
              }
              viewColumns={orderedVisibleColumnIndexes}
              locate={(sourceRow, column) => {
                const row = visibleRows.indexOf(table.rows[sourceRow - 1]!);
                if (row < 0) return;
                selectCoveredCell(row, column);
                scrollToCell(row, column, 'center');
              }}
              selection={markdownSelectionForAction}
              onAdded={
                fullscreen
                  ? (focus) => {
                      focusComposer.current = focus;
                      changeFullscreen(false);
                    }
                  : undefined
              }
            />
          )}
          <TableActiveFiltersClearButton
            activeFilterCount={activeFilterCount}
            onClearAllFilters={clearAllFilters}
          />
          {selectedCount > 0 && (
            <div className={styles.selectionStats}>
              {selectedCount === 1 && selectionStatistics && (
                <>
                  <span className={styles.selectionMetric}>
                    {t('markdownTable.selection.selected')}{' '}
                    <strong className={styles.selectionMetricValue}>
                      {selectionStatistics.selectedCount}
                    </strong>
                  </span>
                  <span className={styles.selectionMetric}>
                    {t('markdownTable.selection.nonEmpty')}{' '}
                    <strong className={styles.selectionMetricValue}>
                      {selectionStatistics.nonEmptyCount}
                    </strong>
                  </span>
                  <span className={styles.selectionMetric}>
                    {t('markdownTable.selection.numeric')}{' '}
                    <strong className={styles.selectionMetricValue}>
                      {selectionStatistics.numericCount}
                    </strong>
                  </span>
                </>
              )}
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="outline"
                    size="xs"
                    className={styles.selectionCopyButton}
                    type="button"
                    onClick={copySelection}
                    aria-label={t('markdownTable.copyTsv')}
                  >
                    {scope &&
                      (copiedSelection ? (
                        <CheckIcon aria-hidden="true" />
                      ) : (
                        <CopyIcon aria-hidden="true" />
                      ))}
                    <span>
                      {copiedSelection
                        ? t('code.copied')
                        : t('markdownTable.copyTsv')}
                    </span>
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="top">
                  {t('markdownTable.copyTsvHint')}
                </TooltipContent>
              </Tooltip>
            </div>
          )}
          {selectedCount === 1 && selectionStatistics?.canAggregate && (
            <div
              className={styles.selectionStatsSecondary}
              role="group"
              aria-label={t('markdownTable.selection.statistics')}
              tabIndex={0}
            >
              <span className={styles.selectionMetric}>
                {t('markdownTable.selection.sum')}{' '}
                <strong className={styles.selectionMetricValue}>
                  {formatSelectionStatistic(
                    selectionStatistics.sum,
                    selectionStatistics,
                    language,
                  )}
                </strong>
              </span>
              <span className={styles.selectionMetric}>
                {t('markdownTable.selection.average')}{' '}
                <strong className={styles.selectionMetricValue}>
                  {formatSelectionStatistic(
                    selectionStatistics.average,
                    selectionStatistics,
                    language,
                  )}
                </strong>
              </span>
              <span className={styles.selectionMetric}>
                {t('markdownTable.selection.min')}{' '}
                <strong className={styles.selectionMetricValue}>
                  {formatSelectionStatistic(
                    selectionStatistics.min,
                    selectionStatistics,
                    language,
                  )}
                </strong>
              </span>
              <span className={styles.selectionMetric}>
                {t('markdownTable.selection.max')}{' '}
                <strong className={styles.selectionMetricValue}>
                  {formatSelectionStatistic(
                    selectionStatistics.max,
                    selectionStatistics,
                    language,
                  )}
                </strong>
              </span>
            </div>
          )}
          <span className={styles.toolbarSpacer} />
          <TableToolbarQuickControls
            tableId={tableId}
            searchQuery={searchQuery}
            onSearchChange={(next) => {
              setSelection(null);
              setSearchQuery(next);
            }}
            freezeFirstColumn={freezeFirstColumn}
            canFreezeFirstColumn={orderedVisibleColumnIndexes.length > 0}
            onToggleFreezeFirstColumn={toggleFreezeFirstColumnFromMenu}
          />
          <DropdownMenu
            modal={false}
            onOpenChange={(open) => focusToolbarMenu(open, 'density')}
          >
            <DropdownMenuTrigger asChild>
              <Button
                ref={densityButtonRef}
                variant="ghost"
                size="sm"
                className={`${styles.toolbarControl} ${styles.toolbarMenuTrigger} ${styles.compactToolbarControl}`}
                type="button"
                aria-label={t('markdownTable.densityLabel')}
              >
                <Rows3Icon aria-hidden="true" />
                <span className={styles.compactToolbarLabel}>
                  {t('markdownTable.densityCurrent', {
                    density: t(`markdownTable.density.${density}`),
                  })}
                </span>
                <ChevronDownIcon
                  className={styles.toolbarChevron}
                  aria-hidden="true"
                />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="end"
              sideOffset={2}
              collisionPadding={6}
              className={styles.toolbarMenu}
              data-density-menu={tableId}
              aria-label={t('markdownTable.densityLabel')}
              onKeyDownCapture={handleShadowMenuKeyDown}
              onInteractOutside={(event) =>
                preventMenuTriggerDismiss(event, densityButtonRef.current)
              }
            >
              <DropdownMenuRadioGroup
                value={density}
                onValueChange={(value) => setDensity(value as TableDensity)}
              >
                {DENSITY_OPTIONS.map((option) => (
                  <DropdownMenuRadioItem
                    key={option}
                    value={option}
                    data-value={option}
                  >
                    {t(`markdownTable.density.${option}`)}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
          <CustomColumnsPopover
            headers={table.headers}
            columnOrder={columnOrder}
            hiddenColumns={hiddenColumns}
            detailColumns={detailColumns}
            freezeFirstColumn={freezeFirstColumn}
            onFreezeFirstColumnChange={setFrozenFirstColumn}
            onToggleTableColumn={toggleTableColumn}
            onToggleAllTableColumns={toggleAllTableColumns}
            onToggleDetailColumn={toggleDetailColumn}
            onToggleAllDetailColumns={toggleAllDetailColumns}
            onReset={resetColumns}
            onDragStart={startColumnDrag}
            onDragEnd={stopColumnDrag}
            onDragOver={dragOverColumn}
            onDrop={dropColumn}
          />
          {hasLongText && (
            <Button
              variant="ghost"
              size="sm"
              className={`${styles.toolbarControl} ${styles.compactToolbarControl}`}
              type="button"
              aria-label={
                longTextExpanded
                  ? t('markdownTable.collapseLongText')
                  : t('markdownTable.expandLongText')
              }
              onClick={() => setLongTextExpanded((current) => !current)}
            >
              {longTextExpanded ? (
                <ChevronsDownUpIcon aria-hidden="true" />
              ) : (
                <ChevronsUpDownIcon aria-hidden="true" />
              )}
              <span className={styles.compactToolbarLabel}>
                {longTextExpanded
                  ? t('markdownTable.collapseLongText')
                  : t('markdownTable.expandLongText')}
              </span>
            </Button>
          )}
          <DropdownMenu
            modal={false}
            onOpenChange={(open) => focusToolbarMenu(open, 'copy')}
          >
            <DropdownMenuTrigger asChild>
              <Button
                ref={copyButtonRef}
                variant="ghost"
                size="sm"
                className={`${styles.toolbarControl} ${styles.toolbarMenuTrigger} ${styles.compactToolbarControl}`}
                type="button"
                aria-label={t('markdownTable.copyVisible')}
              >
                {copiedVisible ? (
                  <CheckIcon aria-hidden="true" />
                ) : (
                  <CopyIcon aria-hidden="true" />
                )}
                <span className={styles.compactToolbarLabel}>
                  {copiedVisible
                    ? t('code.copied')
                    : t('markdownTable.copyVisible')}
                </span>
                <ChevronDownIcon
                  className={styles.toolbarChevron}
                  aria-hidden="true"
                />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="end"
              sideOffset={2}
              collisionPadding={6}
              className={styles.toolbarMenu}
              data-copy-menu={tableId}
              aria-label={t('markdownTable.copyVisible')}
              onCloseAutoFocus={(event) => {
                // A delayed close must not steal focus from a reopened menu.
                if (
                  copyButtonRef.current?.getAttribute('aria-expanded') ===
                  'true'
                ) {
                  event.preventDefault();
                }
              }}
              onKeyDownCapture={handleShadowMenuKeyDown}
              onInteractOutside={(event) =>
                preventMenuTriggerDismiss(event, copyButtonRef.current)
              }
            >
              <DropdownMenuItem onSelect={() => copyVisibleTable()}>
                {t('markdownTable.copyTsv')}
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => copyVisibleTableMarkdown()}>
                {t('markdownTable.copyMarkdown')}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <span className="sr-only" role="status" aria-live="polite">
            {copiedVisible ? t('code.copied') : ''}
          </span>
          {toolbarExtra}
        </div>
      </TooltipProvider>
      <div className={styles.tableViewport}>
        <div
          ref={attachScroller}
          data-row-window={windowed || undefined}
          className={styles.scroller}
          tabIndex={0}
          aria-description={
            import.meta.env.MODE !== 'transcript' && scope
              ? selectionMessages[language].keys
              : undefined
          }
          onKeyDown={
            import.meta.env.MODE !== 'transcript' && scope
              ? (event) =>
                  selectWithKeyboard(
                    event,
                    selection,
                    visibleRows.length,
                    orderedVisibleColumnIndexes,
                    isRtl,
                    (next) => {
                      keyboardSelection.current = next;
                      setSelection(next);
                    },
                  )
              : undefined
          }
          onBlur={(event) => {
            delete event.currentTarget.dataset.pointerFocus;
          }}
          onCopy={handleCopy}
          onScroll={() => {
            lastTapRef.current = null;
          }}
          onPointerMove={(event) => {
            // Moving within the cell under the fullscreen click emits no new
            // mouseover. A pen hovers like a mouse; only touch never hovers.
            if (
              fullscreenClickPointerRef.current &&
              event.pointerType !== 'touch' &&
              !event.buttons
            ) {
              overflowTooltipRef.current?.handleMouseOver(event);
            }
          }}
          onMouseOver={(event) =>
            overflowTooltipRef.current?.handleMouseOver(event)
          }
          onMouseOut={(event) =>
            overflowTooltipRef.current?.handleMouseOut(event)
          }
        >
          <table
            className={styles.table}
            aria-rowcount={
              windowed
                ? visibleRows.length + 1 + Number(detailIndex >= 0)
                : undefined
            }
          >
            <TableColumnGroup
              metrics={adaptiveColumnMetrics}
              indexes={orderedVisibleColumnIndexes}
              widths={columnWidths}
              rotated={isLandscapeRotated}
              cappedColumn={cappedColumn}
              resizing={resizingColumn}
              previewRef={previewRef}
              hasFillerColumn={hasFillerColumn}
            />
            <thead>
              <tr aria-rowindex={windowed ? 1 : undefined}>
                <th
                  data-selection-copy-ignore
                  className={`${styles.headerCell} ${styles.actionHeaderCell} ${
                    freezeFirstColumn ? styles.stickyActionHeaderCell : ''
                  }`}
                >
                  <span className="sr-only">{t('markdownTable.actions')}</span>
                </th>
                {orderedVisibleColumnIndexes.map((columnIndex) => {
                  const header = table.headers[columnIndex];
                  if (!header) return null;
                  const isSorted = sort?.columnIndex === columnIndex;
                  const isFiltered = isFilterActive(filters[columnIndex]);
                  const isMenuOpen =
                    openFilterMenu?.columnIndex === columnIndex;
                  const columnName =
                    header.text ||
                    t('markdownTable.column', { index: columnIndex + 1 });
                  const sortAriaLabel = isSorted
                    ? t(
                        sort.direction === 'asc'
                          ? 'markdownTable.sortByColumnAsc'
                          : 'markdownTable.sortByColumnDesc',
                        { column: columnName },
                      )
                    : t('markdownTable.sortByColumn', { column: columnName });
                  const ariaSort = isSorted
                    ? sort.direction === 'asc'
                      ? 'ascending'
                      : 'descending'
                    : 'none';
                  const filterMenuId = `${tableId}-filter-${columnIndex}`;
                  const isNumericColumn = numericColumns[columnIndex] ?? false;
                  const isAutoNumericHeader =
                    isNumericColumn && !header.textAlign;
                  const headerAlignStyle = header.textAlign
                    ? { textAlign: header.textAlign }
                    : undefined;
                  const isFrozenColumn = frozenColumnIndex === columnIndex;
                  const isActiveColumn = activeColumn === columnIndex;
                  return (
                    <th
                      key={header.key}
                      ref={isFrozenColumn ? frozenHeaderCellRef : undefined}
                      data-frozen-column={isFrozenColumn || undefined}
                      className={`${styles.headerCell} ${
                        isAutoNumericHeader ? styles.numericHeaderCell : ''
                      } ${isFrozenColumn ? styles.frozenHeaderCell : ''} ${
                        isActiveColumn ? styles.activeHeaderCell : ''
                      }`}
                      aria-label={header.text ? undefined : columnName}
                      aria-sort={ariaSort}
                      onContextMenu={(event) =>
                        openColumnContextMenu(event, columnIndex)
                      }
                      style={headerAlignStyle}
                    >
                      <div className={styles.headerControls}>
                        <TableHeaderSortLabel
                          header={header}
                          columnIndex={columnIndex}
                          disabled={resizingColumn !== null}
                          onSort={() => toggleSort(columnIndex)}
                        />
                        <Popover
                          open={isMenuOpen}
                          onOpenChange={(open) =>
                            setFilterMenuOpen(columnIndex, open)
                          }
                        >
                          <PopoverTrigger asChild>
                            <button
                              className={`${styles.filterTrigger} ${
                                isFiltered ? styles.filterTriggerActive : ''
                              }`}
                              type="button"
                              aria-label={t('markdownTable.filterColumn', {
                                column: columnName,
                              })}
                              aria-controls={
                                isMenuOpen ? filterMenuId : undefined
                              }
                            >
                              <FilterIcon aria-hidden="true" />
                            </button>
                          </PopoverTrigger>
                          {isMenuOpen && (
                            <ColumnFilterMenu
                              key={columnIndex}
                              id={filterMenuId}
                              columnName={columnName}
                              columnIndex={columnIndex}
                              filter={filters[columnIndex]}
                              isNumeric={numericColumns[columnIndex] ?? false}
                              options={openFilterOptions}
                              onApply={setColumnFilter}
                              onClose={closeFilterMenu}
                            />
                          )}
                        </Popover>
                        <button
                          className={styles.sortTrigger}
                          type="button"
                          disabled={resizingColumn !== null}
                          onClick={() => toggleSort(columnIndex)}
                          aria-label={sortAriaLabel}
                          data-sort-direction={
                            isSorted ? sort.direction : 'none'
                          }
                        >
                          <ArrowDownUpIcon aria-hidden="true" />
                        </button>
                      </div>
                      <button
                        className={styles.resizeHandle}
                        type="button"
                        onMouseDown={(event) =>
                          startColumnResize(event, columnIndex)
                        }
                        onDoubleClick={(event) => {
                          event.preventDefault();
                          event.stopPropagation();
                          autoFitColumn(columnIndex);
                        }}
                        onKeyDown={(event) =>
                          resizeColumnWithKeyboard(event, columnIndex)
                        }
                        role="separator"
                        aria-label={t('markdownTable.resizeColumn', {
                          column: columnName,
                        })}
                        aria-orientation="vertical"
                        aria-valuemin={MIN_COLUMN_WIDTH}
                        aria-valuemax={MAX_COLUMN_WIDTH}
                        aria-valuenow={
                          columnWidths[columnIndex] ??
                          adaptiveColumnMetrics[columnIndex]?.baseWidth ??
                          DEFAULT_COLUMN_WIDTH
                        }
                      />
                    </th>
                  );
                })}
                {hasFillerColumn && (
                  <th className={styles.fillerHeaderCell} aria-hidden="true" />
                )}
              </tr>
            </thead>
            <TableBody
              rows={visibleRows}
              columns={orderedVisibleColumnIndexes}
              dragAnchor={isDragging ? selection?.anchorRow : undefined}
              scroller={scrollerNode}
              detailIndex={detailIndex}
              initialPosition={scrollPositionRef.current}
              onExpandText={() => setLongTextExpanded(true)}
              onRangeChange={measureCellOverflow}
            >
              {(row, rowIndex, ariaIndex) => {
                const detailOpen = detailRowKey === row.key;
                const detailId = `${tableId}-detail-${row.key}`;
                return (
                  <Fragment key={row.key}>
                    <tr aria-rowindex={ariaIndex}>
                      <td
                        data-selection-copy-ignore
                        className={`${styles.cell} ${styles.actionCell} ${
                          freezeFirstColumn ? styles.stickyActionCell : ''
                        }`}
                      >
                        <button
                          className={styles.rowDetailButton}
                          type="button"
                          onClick={(event) =>
                            toggleRowDetail(
                              row.key,
                              event.currentTarget.closest('tr'),
                            )
                          }
                          aria-expanded={detailOpen}
                          aria-controls={detailId}
                          aria-label={t(
                            detailOpen
                              ? 'markdownTable.closeRowDetailsAria'
                              : 'markdownTable.rowDetailsAria',
                            { index: rowIndex + 1 },
                          )}
                        >
                          {detailOpen ? (
                            <MinusIcon aria-hidden="true" />
                          ) : (
                            <PlusIcon aria-hidden="true" />
                          )}
                        </button>
                      </td>
                      {orderedVisibleColumnIndexes.map((columnIndex) => {
                        const cell = row.cells[columnIndex];
                        if (!cell) return null;
                        const isAutoNumericCell =
                          (numericColumns[columnIndex] ?? false) &&
                          !cell.textAlign;
                        const cellAlignStyle = cell.textAlign
                          ? { textAlign: cell.textAlign }
                          : undefined;
                        const isFrozenColumn =
                          frozenColumnIndex === columnIndex;
                        return (
                          <td
                            key={cell.key}
                            className={`${styles.cell} ${
                              isAutoNumericCell ? styles.numericCell : ''
                            } ${
                              isCellSelected(rowIndex, columnIndex)
                                ? styles.selectedCell
                                : ''
                            } ${isFrozenColumn ? styles.frozenCell : ''}`}
                            style={cellAlignStyle}
                            data-row-index={rowIndex}
                            data-column-index={columnIndex}
                            onMouseDown={handleCellMouseDown}
                            onMouseEnter={handleCellMouseEnter}
                            onTouchStart={handleCellTouchStart}
                            onTouchMove={extendTouchSelection}
                            onTouchEnd={endTouchSelection}
                            onTouchCancel={handleCellTouchCancel}
                            onDoubleClick={handleCellDoubleClick}
                          >
                            {renderCellContent(cell, longTextExpanded)}
                          </td>
                        );
                      })}
                      {hasFillerColumn && (
                        <td className={styles.fillerCell} aria-hidden="true" />
                      )}
                    </tr>
                    {detailOpen && (
                      <tr
                        id={detailId}
                        className={styles.detailRow}
                        aria-rowindex={ariaIndex && ariaIndex + 1}
                      >
                        <td
                          data-selection-copy-ignore
                          className={styles.detailCell}
                          colSpan={
                            orderedVisibleColumnIndexes.length +
                            1 +
                            (hasFillerColumn ? 1 : 0)
                          }
                        >
                          <div className={styles.detailPanel}>
                            <span className="sr-only">
                              {t('markdownTable.detailsHeader')}
                            </span>
                            {detailColumnIndexes.map((columnIndex) => {
                              const header = table.headers[columnIndex];
                              const cell = row.cells[columnIndex];
                              if (!header || !cell) return null;
                              return (
                                <div
                                  key={`${row.key}-detail-${columnIndex}`}
                                  className={styles.detailItem}
                                >
                                  <div
                                    className={styles.detailLabel}
                                    data-overflow-tooltip="detail-label"
                                    data-column-index={columnIndex}
                                  >
                                    {header.content}
                                  </div>
                                  <div className={styles.detailValue}>
                                    {renderDetailValue(
                                      cell,
                                      longTextExpanded,
                                      rowIndex,
                                      columnIndex,
                                    )}
                                  </div>
                                </div>
                              );
                            })}
                            {detailColumnIndexes.length === 0 && (
                              <div className={styles.emptyValue}>
                                {t('markdownTable.customColumns.noDetails')}
                              </div>
                            )}
                          </div>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              }}
            </TableBody>
          </table>
          {visibleRows.length === 0 && (
            <div className={styles.emptyState} data-selection-copy-ignore>
              {t(resolveTableEmptyMessageKey(table.rows.length, searchQuery))}
            </div>
          )}
        </div>
        <TableScrollEdgeShadows
          edges={scrollEdges}
          frozen={freezeFirstColumn}
        />
      </div>
      {/* Keep the viewport's :last-child status stable during drag selection. */}
      <div className="contents">
        {selectedCount > 1 && (
          <SelectionBar
            stats={selectionStatistics}
            count={selectedCount}
            filtered={!!searchQuery.trim() || activeFilterCount > 0}
          />
        )}
      </div>
      <TableOverflowTooltip
        ref={overflowTooltipRef}
        shellRef={shellRef}
        scrollerRef={containerRef}
        dataRef={overflowTooltipDataRef}
        onCoveredCellClick={selectCoveredCell}
        disabled={
          isDragging ||
          resizingColumn !== null ||
          openFilterMenu !== null ||
          columnContextMenu !== null ||
          cellDialog !== null ||
          // Its Floating UI anchor is viewport-based, which cannot be correct
          // inside the rotated frame; the cell detail dialog covers full text.
          isLandscapeRotated
        }
        suppressedPointerRef={fullscreenClickPointerRef}
        resetKey={`${scope ?? ''}:${longTextExpanded ? 1 : 0}:${density}:${fullscreen ? 1 : 0}:${detailRowKey ?? ''}:${visibleRows.length}:${sort?.columnIndex ?? ''}:${sort?.direction ?? ''}:${searchQuery}`}
      />
      {freezeFirstColumn && frozenColumnIndex !== undefined && (
        <div
          ref={frozenShadowRef}
          className={styles.frozenColumnShadow}
          aria-hidden="true"
        />
      )}
      {columnContextMenu && orderedVisibleColumnIndexes.length > 0 && (
        <div
          ref={columnContextMenuRef}
          className={styles.columnContextMenu}
          style={{
            left: columnContextMenu.left,
            top: columnContextMenu.top,
          }}
          role="menu"
        >
          <button
            className={styles.columnContextMenuAction}
            type="button"
            role="menuitem"
            onClick={toggleFreezeFirstColumnFromMenu}
          >
            {freezeFirstColumn
              ? t('markdownTable.unfreezeFirstColumn')
              : t('markdownTable.freezeFirstColumn')}
          </button>
        </div>
      )}
      <Dialog
        open={cellDialog !== null && currentCellDialogCell !== null}
        onOpenChange={(open) => {
          if (!open) closeCellDialog();
        }}
      >
        {currentCellDialogCell && (
          <DialogContent
            ref={cellDialogRef}
            className="flex flex-col sm:max-w-2xl"
            showCloseButton={false}
            overlayProps={{ onMouseDown: closeCellDialog }}
            onOpenAutoFocus={(event) => {
              event.preventDefault();
              cellDialogRef.current?.focus();
            }}
            onCloseAutoFocus={(event) => event.preventDefault()}
            onKeyDown={handleCellDialogKeyDown}
            tabIndex={-1}
          >
            <DialogClose asChild>
              <Button
                variant="ghost"
                className="absolute top-2 end-2"
                size="icon-sm"
                aria-label={t('markdownTable.close')}
              >
                <XIcon className="size-3.5" strokeWidth={1.5} />
                <span className="sr-only">{t('markdownTable.close')}</span>
              </Button>
            </DialogClose>
            <DialogHeader className="shrink-0 pe-8">
              <DialogTitle className="truncate">
                {currentCellDialogColumnName
                  ? t('markdownTable.readability.cellDialogTitle', {
                      column: currentCellDialogColumnName,
                    })
                  : t('markdownTable.cellDialogTitle')}
              </DialogTitle>
            </DialogHeader>
            <div
              ref={cellDialogValueRef}
              className={`${styles.cellDialogValue} min-w-0 flex-1 cursor-text overflow-auto rounded-lg border bg-background/70 p-3 text-sm leading-relaxed font-normal whitespace-pre-wrap break-words select-text`}
            >
              {currentCellDialogCell.content}
            </div>
            <DialogFooter className="shrink-0">
              <Button variant="outline" onClick={copyCellDialogValue}>
                {copiedCellDialog
                  ? t('code.copied')
                  : t('markdownTable.copyCell')}
              </Button>
              <DialogClose asChild>
                <Button>{t('markdownTable.close')}</Button>
              </DialogClose>
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>
    </div>
  );

  return (
    <Dialog open={fullscreen} onOpenChange={changeFullscreen}>
      {fullscreen ? (
        <div
          className={styles.fullscreenPlaceholder}
          style={{ height: inlineHeightRef.current }}
          aria-hidden="true"
        />
      ) : (
        tableContent
      )}
      <DialogContent
        onTouchStart={() => {
          // Cells consume the first tap before bubbling; toolbar taps interrupt it.
          lastTapRef.current = null;
        }}
        onTouchMove={(event) => {
          // Radix's document scroll lock checks physical axes, including for
          // nested dialogs. Held selections still need the window listener.
          if (isLandscapeRotated && !draggingRef.current)
            event.stopPropagation();
        }}
        data-table-fullscreen-landscape={
          isLandscapeRotated ? 'true' : undefined
        }
        className={`${markdownStyles.content} ${
          isLandscapeRotated
            ? styles.fullscreenDialogLandscape
            : styles.fullscreenDialog
        } flex translate-x-0 translate-y-0 flex-col gap-0 rounded-none ring-0 sm:max-w-none data-open:animate-none data-closed:animate-none`}
        showCloseButton={false}
        aria-describedby={undefined}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          containerRef.current?.focus({ preventScroll: true });
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (focusComposer.current) {
            focusComposer.current();
            focusComposer.current = undefined;
          } else fullscreenButtonRef.current?.focus({ preventScroll: true });
        }}
        onKeyDown={handleShadowDialogTab}
        onEscapeKeyDown={(event) => {
          // No IME branch here: Radix already preventDefaults every Escape, so
          // guarding composition at this level would be unobservable. The
          // observable IME protection lives in the search input's own handler.
          if (columnContextMenu) {
            event.preventDefault();
            setColumnContextMenu(null);
          } else if (isTableSearchEscapeTarget(event)) {
            // The search input owns clearing/collapsing; only shield the dialog.
            event.preventDefault();
          }
        }}
      >
        <DialogTitle className="sr-only">{t('common.fullscreen')}</DialogTitle>
        {fullscreen && (
          <WebShellPortalRootContext.Provider
            value={
              isLandscapeRotated && landscapePortalRoot
                ? landscapePortalRoot
                : portalRoot
            }
          >
            {tableContent}
          </WebShellPortalRootContext.Provider>
        )}
        {fullscreen && isLandscapeRotated && (
          <div
            ref={setLandscapePortalRoot}
            dir={isRtl ? 'rtl' : 'ltr'}
            // globals.css keys the dark token set on this scope element itself
            // carrying `.dark`, so inheriting from the outer root is not enough.
            className={`${styles.landscapePortalRoot}${
              appTheme === WebShellThemeId.Dark ? ' dark' : ''
            }`}
            data-web-shell-portal-root=""
            data-web-shell-shadcn=""
          />
        )}
      </DialogContent>
    </Dialog>
  );
}
