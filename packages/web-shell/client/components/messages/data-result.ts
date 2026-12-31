import type { ACPToolCall } from '../../adapters/types';
import { serializeRowsAsTsv } from '../artifacts/delimited-table-parser';
import { sanitizeControlChars } from './toolFormatting';

type Cell = string | number | boolean | null;
type ExecutionStatus = 'success' | 'error' | 'cancelled';

export interface DataResult {
  columns: Array<{ name: string; type: string }>;
  rows: Cell[][];
  truncated: boolean;
  totalRows?: number;
  resultId?: string;
  source?: string;
  revision?: string;
  displaySql?: string;
  execution?: {
    status?: ExecutionStatus;
    durationMs?: number;
    timestamp?: string;
    engine?: string;
  };
}

const v1Prefix = 'data-result/v1 ';
const v2Prefix = 'data-result/v2 ';
export type DataResultSource = 'data-result/v1' | 'data-result/v2';
export function dataResultSource(text: string): DataResultSource | undefined {
  return text.startsWith(v2Prefix)
    ? 'data-result/v2'
    : text.startsWith(v1Prefix)
      ? 'data-result/v1'
      : undefined;
}
const keys = [
  'columns',
  'rows',
  'truncated',
  'totalRows',
  'resultId',
  'source',
  'revision',
  'displaySql',
];
const v2Keys = [...keys, 'execution'];
const executionKeys = ['status', 'durationMs', 'timestamp', 'engine'];

export function resultValue(result: DataResult): string {
  return JSON.stringify(result, [...v2Keys, ...executionKeys, 'name', 'type']);
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function label(value: unknown, limit: number) {
  return (
    typeof value === 'string' && value.length <= limit && value.trim() !== ''
  );
}

function cell(value: unknown) {
  return (
    value === null ||
    typeof value === 'boolean' ||
    (typeof value === 'string' && value.length <= 2048) ||
    (typeof value === 'number' &&
      Number.isFinite(value) &&
      (!Number.isInteger(value) || Number.isSafeInteger(value)))
  );
}

function executionStatus(value: unknown): value is ExecutionStatus {
  return value === 'success' || value === 'error' || value === 'cancelled';
}

function validTimestamp(value: unknown) {
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)
  )
    return false;
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return false;
  const normalized = new Date(time).toISOString();
  return (
    (value.length === 20 ? `${normalized.slice(0, 19)}Z` : normalized) === value
  );
}

function validExecution(value: unknown) {
  if (
    !record(value) ||
    Object.keys(value).length === 0 ||
    !Object.keys(value).every((key) => executionKeys.includes(key))
  )
    return false;
  const { status, durationMs, timestamp, engine } = value;
  return (
    (status === undefined || executionStatus(status)) &&
    (durationMs === undefined ||
      (typeof durationMs === 'number' &&
        Number.isSafeInteger(durationMs) &&
        durationMs >= 0)) &&
    (timestamp === undefined || validTimestamp(timestamp)) &&
    (engine === undefined || label(engine, 128))
  );
}

function valid(
  value: unknown,
  allowedKeys: readonly string[],
): value is DataResult {
  if (
    !record(value) ||
    !Object.keys(value).every((key) => allowedKeys.includes(key))
  )
    return false;
  const {
    columns,
    rows,
    truncated,
    totalRows,
    resultId,
    source,
    revision,
    displaySql,
    execution,
  } = value;
  return (
    typeof truncated === 'boolean' &&
    Array.isArray(columns) &&
    columns.length > 0 &&
    columns.length <= 40 &&
    columns.every(
      (column) =>
        record(column) &&
        Object.keys(column).length === 2 &&
        label(column.name, 128) &&
        label(column.type, 64),
    ) &&
    Array.isArray(rows) &&
    rows.length <= 200 &&
    rows.length * columns.length <= 2000 &&
    rows.every(
      (row) =>
        Array.isArray(row) && row.length === columns.length && row.every(cell),
    ) &&
    (totalRows === undefined ||
      (typeof totalRows === 'number' &&
        Number.isSafeInteger(totalRows) &&
        (truncated ? totalRows > rows.length : totalRows === rows.length))) &&
    [resultId, source, revision].every(
      (field) => field === undefined || label(field, 256),
    ) &&
    (displaySql === undefined || label(displaySql, 4096)) &&
    (execution === undefined || validExecution(execution))
  );
}

export function parseDataResult(text: string): DataResult | undefined {
  if (text.length > 24000) return undefined;
  const source = dataResultSource(text);
  if (!source) return undefined;
  const prefix = source === 'data-result/v2' ? v2Prefix : v1Prefix;
  const json = text.slice(prefix.length, text.endsWith('\n') ? -1 : undefined);
  try {
    const value: unknown = JSON.parse(json);
    // Only re-encode the validated shallow shape. Duplicate keys and rounded
    // numeric literals must never silently change the displayed result.
    if (
      valid(value, source === 'data-result/v2' ? v2Keys : keys) &&
      JSON.stringify(value) === json
    )
      return value;
  } catch {
    return undefined;
  }
  return undefined;
}

export function acpDataResult(tool: ACPToolCall): DataResult | undefined {
  if (
    tool.status !== 'completed' ||
    tool.wasCancelled ||
    tool.toolResult ||
    tool.toolDetailsRevision !== undefined ||
    tool.content?.length !== 1
  )
    return undefined;
  const part = tool.content[0];
  if (part.type !== 'content' || part.content?.type !== 'text')
    return undefined;
  const text = part.content.text;
  if (
    typeof text !== 'string' ||
    Object.keys(part.content).length !== 2 ||
    (tool.rawOutput !== undefined && tool.rawOutput !== text)
  )
    return undefined;
  return parseDataResult(text);
}

export function spreadsheetCell(value: Cell): string {
  if (typeof value !== 'string') return String(value ?? '');
  const text = sanitizeControlChars(value).replace(/[\t\n\u2028\u2029]/gu, ' ');
  return /^[\s\p{Cf}]*[=+\-@"＝＋－＠]/u.test(text) ? `'${text}` : text;
}

export function resultTsv(
  result: DataResult,
  fields: boolean,
  fieldHeaders: readonly [string, string] = ['Field', 'Type'],
): string {
  const rows: Cell[][] = fields
    ? [
        [...fieldHeaders],
        ...result.columns.map(({ name, type }) => [name, type]),
      ]
    : [result.columns.map(({ name }) => name), ...result.rows];
  return serializeRowsAsTsv(
    rows.map((row) => row.map(spreadsheetCell)),
    fields ? 2 : result.columns.length,
  );
}
