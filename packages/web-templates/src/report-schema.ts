/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const REPORT_SCHEMA_VERSION = 1 as const;
export const REPORT_RENDERER_VERSION = '1' as const;

export const REPORT_LIMITS = Object.freeze({
  maxBlocks: 30,
  maxTableRows: 100,
  maxTableColumns: 20,
  maxTextCharacters: 4000,
  maxChartBytes: 512 * 1024,
  maxChartDimension: 4096,
  maxDraftBytes: 5 * 1024 * 1024,
  maxHtmlBytes: 8 * 1024 * 1024,
});

export interface ReportScope {
  readonly sourceType: string;
  readonly selection: string;
  readonly capturedAt: string;
  readonly actualRows: number;
  readonly actualColumns: number;
  readonly availableRows: number | null;
  readonly availableColumns: number | null;
  readonly sampled: boolean;
  readonly truncated: boolean;
}

interface ReportBlockBase {
  readonly id: string;
  readonly title: string;
}

export interface ReportTextBlock extends ReportBlockBase {
  readonly type: 'text';
  readonly text: string;
}

export interface ReportTableColumn {
  readonly key: string;
  readonly label: string;
}

export type ReportTableCell = string | number | null;

export interface ReportTableBlock extends ReportBlockBase {
  readonly type: 'table';
  readonly scope: ReportScope;
  readonly columns: readonly ReportTableColumn[];
  readonly rows: ReadonlyArray<readonly ReportTableCell[]>;
}

export interface ReportChartBlock extends ReportBlockBase {
  readonly type: 'chart';
  readonly scope: ReportScope;
  readonly alt: string;
  readonly image: { readonly kind: 'png-data-uri'; readonly dataUri: string };
}

export type ReportBlock = ReportTextBlock | ReportTableBlock | ReportChartBlock;

export interface ReportDocumentV1 {
  readonly schemaVersion: typeof REPORT_SCHEMA_VERSION;
  readonly id: string;
  readonly revision: number;
  readonly title: string;
  readonly description: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly blocks: readonly ReportBlock[];
}

export type ReportValidationCode =
  | 'invalid-envelope'
  | 'unsupported-schema'
  | 'invalid-field'
  | 'capacity-exceeded'
  | 'invalid-image'
  | 'invalid-block';

export class ReportValidationError extends Error {
  constructor(
    readonly code: ReportValidationCode,
    message: string,
  ) {
    super(`Invalid report (${code}): ${message}`);
    this.name = 'ReportValidationError';
  }
}

function invalid(field: string): never {
  throw new ReportValidationError('invalid-field', field);
}

function limit(size: number, max: number, field: string): void {
  if (size > max) throw new ReportValidationError('capacity-exceeded', field);
}

function isRecord(value: unknown): value is object {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function exactKeys<K extends string>(
  value: object,
  keys: K[],
): value is Record<K, unknown> {
  return (
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}

function text(
  value: unknown,
  field: string,
  required = false,
): asserts value is string {
  if (typeof value !== 'string') invalid(field);
  if (value.length > REPORT_LIMITS.maxTextCharacters) {
    limit(value.length, REPORT_LIMITS.maxTextCharacters * 2, field);
    limit(Array.from(value).length, REPORT_LIMITS.maxTextCharacters, field);
  }
  if (
    required &&
    /^[\s\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2800]*$/u.test(value)
  )
    invalid(field);
}

function timestamp(value: unknown, field: string): number {
  text(value, field);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value))
    invalid(field);
  const time = Date.parse(value);
  const canonical = value.includes('.') ? value : value.slice(0, -1) + '.000Z';
  if (!Number.isFinite(time) || new Date(time).toISOString() !== canonical)
    invalid(field);
  return time;
}

function count(value: unknown, field: string): asserts value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    invalid(field);
}

function validateScope(scope: unknown): asserts scope is ReportScope {
  if (
    !isRecord(scope) ||
    !exactKeys(scope, [
      'sourceType',
      'selection',
      'capturedAt',
      'actualRows',
      'actualColumns',
      'availableRows',
      'availableColumns',
      'sampled',
      'truncated',
    ])
  )
    invalid('scope');
  text(scope.sourceType, 'sourceType', true);
  text(scope.selection, 'selection', true);
  timestamp(scope.capturedAt, 'capturedAt');
  for (const axis of ['Rows', 'Columns'] as const) {
    const actual = scope[`actual${axis}`];
    const available = scope[`available${axis}`];
    count(actual, `actual${axis}`);
    if (available !== null) {
      count(available, `available${axis}`);
      if (available < actual) invalid(`available${axis}`);
    }
  }
  if (
    typeof scope.sampled !== 'boolean' ||
    typeof scope.truncated !== 'boolean'
  )
    invalid('scope flags');
}

function invalidImage(): never {
  throw new ReportValidationError('invalid-image', 'PNG');
}

const PNG_PREFIX = 'data:image/png;base64,';
const PNG_DEPTHS: Record<number, number[]> = {
  0: [1, 2, 4, 8, 16],
  2: [8, 16],
  3: [1, 2, 4, 8],
  4: [8, 16],
  6: [8, 16],
};

function validatePng(uri: unknown): void {
  if (typeof uri !== 'string' || !uri.startsWith(PNG_PREFIX)) invalidImage();
  const encoded = uri.slice(PNG_PREFIX.length);
  limit(
    encoded.length,
    Math.ceil(REPORT_LIMITS.maxChartBytes / 3) * 4,
    'chart bytes',
  );
  if (encoded.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded))
    invalidImage();
  const raw = atob(encoded);
  limit(raw.length, REPORT_LIMITS.maxChartBytes, 'chart bytes');
  if (!raw.startsWith('\x89PNG\r\n\x1a\n') || btoa(raw) !== encoded)
    invalidImage();
  const bytes = Uint8Array.from(raw, (c) => c.charCodeAt(0));
  const view = new DataView(bytes.buffer);
  let palette = false;
  let dataBytes = 0;
  let dataStarted = false;
  let dataEnded = false;
  let zlibHeader = '';
  for (let offset = 8; offset + 12 <= bytes.length; ) {
    const size = view.getUint32(offset);
    const start = offset + 8;
    const end = start + size;
    const type = raw.slice(offset + 4, start);
    if (end + 4 > bytes.length || !/^[A-Za-z]{2}[A-Z][A-Za-z]$/.test(type))
      invalidImage();
    let crc = -1;
    for (let i = offset + 4; i < end; i++) {
      crc ^= bytes[i];
      for (let bit = 0; bit < 8; bit++)
        crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
    if (~crc >>> 0 !== view.getUint32(end)) invalidImage();
    const color = bytes[25];
    const depth = bytes[24];
    if (offset === 8) {
      if (
        type !== 'IHDR' ||
        size !== 13 ||
        !PNG_DEPTHS[color]?.includes(depth) ||
        bytes[26] ||
        bytes[27] ||
        bytes[28] > 1
      )
        invalidImage();
      for (const dimension of [view.getUint32(16), view.getUint32(20)]) {
        if (!dimension) invalidImage();
        limit(dimension, REPORT_LIMITS.maxChartDimension, 'chart dimensions');
      }
    } else if (type === 'PLTE') {
      if (
        palette ||
        dataStarted ||
        color === 0 ||
        color === 4 ||
        !size ||
        size % 3 ||
        size > 768 ||
        (color === 3 && size > 3 * 2 ** depth)
      )
        invalidImage();
      palette = true;
    } else if (type === 'IDAT') {
      if (dataEnded || (color === 3 && !palette)) invalidImage();
      dataStarted = true;
      dataBytes += size;
      if (zlibHeader.length < 2)
        zlibHeader += raw.slice(
          start,
          Math.min(end, start + 2 - zlibHeader.length),
        );
    } else if (type === 'IEND') {
      const cmf = zlibHeader.charCodeAt(0);
      const flags = zlibHeader.charCodeAt(1);
      if (
        size ||
        end + 4 !== bytes.length ||
        dataBytes < 8 ||
        (cmf & 15) !== 8 ||
        cmf > 120 ||
        flags & 32 ||
        (cmf * 256 + flags) % 31
      )
        invalidImage();
      return;
    } else {
      if (
        type[0] === type[0].toUpperCase() ||
        ['acTL', 'fcTL', 'fdAT'].includes(type)
      )
        invalidImage();
      if (dataStarted) dataEnded = true;
    }
    offset = end + 4;
  }
  invalidImage();
}

function validateTable(
  block: Record<string, unknown>,
  blockNumber: number,
): void {
  const { columns, rows, scope } = block;
  validateScope(scope);
  if (!Array.isArray(columns) || !columns.length || !Array.isArray(rows))
    invalid('table');
  limit(columns.length, REPORT_LIMITS.maxTableColumns, 'table columns');
  limit(rows.length, REPORT_LIMITS.maxTableRows, 'table rows');
  if (
    scope.actualRows !== rows.length ||
    scope.actualColumns !== columns.length
  )
    invalid('table scope');
  const keys = new Set<string>();
  for (const column of columns) {
    if (!isRecord(column) || !exactKeys(column, ['key', 'label']))
      invalid('column');
    text(column.key, 'column.key', true);
    text(column.label, 'column.label', true);
    if (keys.has(column.key)) invalid('duplicate column key');
    keys.add(column.key);
  }
  for (const [rowIndex, row] of rows.entries()) {
    if (!Array.isArray(row) || row.length !== columns.length)
      invalid('row width');
    for (const [columnIndex, cell] of row.entries()) {
      if (cell !== null && !Number.isFinite(cell)) {
        text(
          cell,
          `block ${blockNumber}, row ${rowIndex + 1}, column ${columnIndex + 1}`,
        );
      }
    }
  }
}

export function assertReportDocument(
  value: unknown,
  options?: { maxDraftBytes?: number },
): ReportDocumentV1 {
  if (!isRecord(value))
    throw new ReportValidationError('invalid-envelope', 'document');
  if (
    !('schemaVersion' in value) ||
    value.schemaVersion !== REPORT_SCHEMA_VERSION
  )
    throw new ReportValidationError('unsupported-schema', 'schemaVersion');
  if (
    !exactKeys(value, [
      'schemaVersion',
      'id',
      'revision',
      'title',
      'description',
      'createdAt',
      'updatedAt',
      'blocks',
    ])
  )
    invalid('document');
  text(value.id, 'id', true);
  count(value.revision, 'revision');
  text(value.title, 'title', true);
  text(value.description, 'description');
  if (
    timestamp(value.createdAt, 'createdAt') >
    timestamp(value.updatedAt, 'updatedAt')
  )
    invalid('updatedAt');
  if (!Array.isArray(value.blocks)) invalid('blocks');
  limit(value.blocks.length, REPORT_LIMITS.maxBlocks, 'blocks');
  let serialized: string;
  try {
    serialized = JSON.stringify(value);
  } catch {
    throw new ReportValidationError('invalid-envelope', 'document');
  }
  limit(
    new TextEncoder().encode(serialized).length,
    options?.maxDraftBytes ?? REPORT_LIMITS.maxDraftBytes,
    'draft bytes',
  );
  const ids = new Set<string>();
  for (const [blockIndex, block] of value.blocks.entries()) {
    if (
      !isRecord(block) ||
      !('id' in block) ||
      !('title' in block) ||
      !('type' in block)
    )
      invalid('block');
    const { id, title, type } = block;
    text(id, 'block.id', true);
    if (ids.has(id)) invalid('duplicate block id');
    ids.add(id);
    text(title, 'block.title', true);
    const base = ['type', 'id', 'title'] as const;
    switch (type) {
      case 'text':
        if (!exactKeys(block, [...base, 'text'])) invalid('text');
        text(block.text, 'text');
        break;
      case 'table':
        if (!exactKeys(block, [...base, 'scope', 'columns', 'rows']))
          invalid('table');
        validateTable(block, blockIndex + 1);
        break;
      case 'chart':
        if (
          !exactKeys(block, [...base, 'scope', 'alt', 'image']) ||
          !isRecord(block.image) ||
          !exactKeys(block.image, ['kind', 'dataUri']) ||
          block.image.kind !== 'png-data-uri'
        )
          invalid('chart');
        validateScope(block.scope);
        text(block.alt, 'alt', true);
        validatePng(block.image.dataUri);
        break;
      default:
        throw new ReportValidationError('invalid-block', 'type');
    }
  }
  return value as unknown as ReportDocumentV1;
}
