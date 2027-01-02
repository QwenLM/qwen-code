import { describe, expect, it } from 'vitest';
import {
  artifactKindLabel,
  isDelimitedTableFile,
  isDownloadOnlyWorkspaceArtifact,
} from './artifactUtils';
import {
  compareDelimitedCells,
  detectDelimiter,
  parseDelimitedTable,
  parseSortableNumber,
  serializeRowsAsTsv,
} from './delimited-table-parser';
import {
  computeAutoFitSpreadsheetColumnWidth,
  computeSpreadsheetColumnWidths,
  DEFAULT_EMPTY_COL_WIDTH,
  excelCharWidthToPx,
  MAX_RESIZED_SPREADSHEET_COL_WIDTH,
  MAX_SPREADSHEET_COL_WIDTH,
  MIN_SPREADSHEET_COL_WIDTH,
} from './spreadsheet-column-widths';

describe('delimited-table-parser', () => {
  it('parses RFC 4180 quoted fields, escaped quotes, multiline values and BOM', () => {
    const input = [
      '\uFEFFID,Name,Notes',
      '1,"Chen, Wei","Line 1\nLine 2"',
      '2,"O""Brien","He said ""hello"""',
      '3,"","""quoted"""',
      '4,Plain,"CRLF\r\ninside"',
      '',
    ].join('\r\n');

    const result = parseDelimitedTable(input, { workspacePath: 'data.csv' });
    expect(result.delimiter).toBe(',');
    expect(result.truncated).toBe(false);
    expect(result.columnCount).toBe(3);
    expect(result.rows).toEqual([
      ['ID', 'Name', 'Notes'],
      ['1', 'Chen, Wei', 'Line 1\nLine 2'],
      ['2', 'O"Brien', 'He said "hello"'],
      ['3', '', '"quoted"'],
      ['4', 'Plain', 'CRLF\r\ninside'],
    ]);
  });

  it('handles empty, BOM-only, single-cell, trailing delimiter and unclosed quote inputs', () => {
    expect(parseDelimitedTable('')).toEqual({
      delimiter: ',',
      rows: [],
      columnCount: 0,
      truncated: false,
    });
    expect(parseDelimitedTable('\uFEFF')).toEqual({
      delimiter: ',',
      rows: [],
      columnCount: 0,
      truncated: false,
    });
    expect(parseDelimitedTable('""').rows).toEqual([['']]);
    expect(parseDelimitedTable('a,b,').rows).toEqual([['a', 'b', '']]);
    expect(parseDelimitedTable('a,b,\n').rows).toEqual([['a', 'b', '']]);
    expect(parseDelimitedTable('a,"unclosed\nstill inside').rows).toEqual([
      ['a', 'unclosed\nstill inside'],
    ]);
    expect(parseDelimitedTable('a,b\r1,2\r').rows).toEqual([
      ['a', 'b'],
      ['1', '2'],
    ]);
  });

  it('auto-detects comma vs tab delimiter from extension, MIME type and content', () => {
    expect(
      detectDelimiter('a,b\tc\n1,2\t3', { workspacePath: 'metrics.tsv' }),
    ).toBe('\t');
    expect(
      detectDelimiter('a,b\tc\n1,2\t3', {
        mimeType: 'text/tab-separated-values; charset=utf-8',
      }),
    ).toBe('\t');
    expect(detectDelimiter('a,b\n1,2', { workspacePath: 'metrics.csv' })).toBe(
      ',',
    );
    // Tab-separated payload mislabeled with .csv extension falls back to tab when zero commas exist.
    expect(
      detectDelimiter('a\tb\tc\n1\t2\t3', { workspacePath: 'export.csv' }),
    ).toBe('\t');
    // Extensionless auto-detection ignores commas inside quoted fields.
    expect(detectDelimiter('"a,1"\t"b,2"\n"c,3"\t"d,4"')).toBe('\t');
    expect(detectDelimiter('"a\t1","b\t2"\n"c\t3","d\t4"')).toBe(',');
    expect(detectDelimiter('a\tb\n1\t2', { delimiter: ',' })).toBe(',');
  });

  it('enforces cell, row and column budgets cleanly', () => {
    const exactCells = parseDelimitedTable('a,b\n1,2\n3,4', { maxCells: 6 });
    expect(exactCells.truncated).toBe(false);
    expect(exactCells.rows).toHaveLength(3);

    const overCells = parseDelimitedTable('a,b\n1,2\n3,4\n5,6', {
      maxCells: 6,
    });
    expect(overCells.truncated).toBe(true);
    expect(overCells.truncatedReason).toBe('cells');
    expect(overCells.rows).toHaveLength(3);
    expect(overCells.rows.length * overCells.columnCount).toBeLessThanOrEqual(
      6,
    );

    // A later wider row that would push total grid area over maxCells stops before pushing.
    const wideningRow = parseDelimitedTable('a,b\n1,2\n3,4,5,6,7', {
      maxCells: 10,
    });
    expect(wideningRow.truncated).toBe(true);
    expect(wideningRow.truncatedReason).toBe('cells');
    expect(wideningRow.rows).toEqual([
      ['a', 'b'],
      ['1', '2'],
    ]);
    expect(wideningRow.columnCount).toBe(2);

    const overRows = parseDelimitedTable('a\n1\n2\n3', { maxRows: 2 });
    expect(overRows.truncated).toBe(true);
    expect(overRows.truncatedReason).toBe('rows');
    expect(overRows.rows).toEqual([['a'], ['1']]);

    const overCols = parseDelimitedTable('a,b,c,d\n1,2,3,4', { maxColumns: 2 });
    expect(overCols.truncated).toBe(true);
    expect(overCols.truncatedReason).toBe('columns');
    expect(overCols.columnCount).toBe(2);
    expect(overCols.rows).toEqual([
      ['a', 'b'],
      ['1', '2'],
    ]);
  });

  it('serializes rows to RFC 4180 TSV with quoting for tabs, quotes and newlines', () => {
    const tsv = serializeRowsAsTsv(
      [
        ['ID', 'Notes'],
        ['1', 'plain'],
        ['2', 'has\ttab'],
        ['3', 'line1\nline2 and "quote"'],
        ['4'],
      ],
      2,
    );
    expect(tsv).toBe(
      'ID\tNotes\n1\tplain\n2\t"has\ttab"\n3\t"line1\nline2 and ""quote"""\n4\t',
    );
  });

  it('parses sortable formatted numbers and compares mixed values naturally', () => {
    expect(parseSortableNumber('128400')).toBe(128400);
    expect(parseSortableNumber('$1,234.50')).toBe(1234.5);
    expect(parseSortableNumber('-$42.5')).toBe(-42.5);
    expect(parseSortableNumber('18.5%')).toBeCloseTo(0.185, 6);
    expect(parseSortableNumber('2026-10-08')).toBeUndefined();
    expect(parseSortableNumber('1,2')).toBeUndefined();
    expect(parseSortableNumber('PX-01')).toBeUndefined();
    expect(parseSortableNumber('.5')).toBe(0.5);
    expect(parseSortableNumber('-.5')).toBe(-0.5);
    expect(parseSortableNumber('$.5')).toBe(0.5);
    expect(parseSortableNumber('5.')).toBe(5);

    expect(compareDelimitedCells('$51,900', '$128,400')).toBeLessThan(0);
    expect(compareDelimitedCells('100%', '20%')).toBeGreaterThan(0);
    expect(compareDelimitedCells('PX-2', 'PX-10')).toBeLessThan(0);
  });
});

describe('spreadsheet-column-widths', () => {
  it('converts Excel character widths to bounded pixels', () => {
    expect(excelCharWidthToPx(undefined)).toBeUndefined();
    expect(excelCharWidthToPx(0)).toBeUndefined();
    expect(excelCharWidthToPx(-5)).toBeUndefined();
    expect(excelCharWidthToPx(Number.NaN)).toBeUndefined();
    expect(excelCharWidthToPx(2)).toBe(MIN_SPREADSHEET_COL_WIDTH);
    expect(excelCharWidthToPx(10)).toBe(92);
    expect(excelCharWidthToPx(25)).toBe(212);
    expect(excelCharWidthToPx(120)).toBe(MAX_SPREADSHEET_COL_WIDTH);
  });

  it('combines explicit widths with content-driven adaptive widths and auto-fit', () => {
    const rows = [
      [
        '1',
        'Short',
        'Long narrative summary explaining quarterly cluster rollout outcomes',
        '',
      ],
      [
        '2',
        'Tiny',
        'Another detailed description covering observability latency gains',
        '',
      ],
      [
        '3',
        'OK',
        'Completed security audit and CSP verification across all previews',
        '',
      ],
    ];
    const headers = ['ID', 'Code', 'Summary', ''];

    const widths = computeSpreadsheetColumnWidths({
      columnCount: 4,
      rowCount: rows.length,
      explicitWidthsPx: [undefined, 110, undefined, undefined],
      getHeaderText: (c) => headers[c]!,
      getCellText: (r, c) => rows[r]![c]!,
    });

    expect(widths[0]).toBeGreaterThanOrEqual(MIN_SPREADSHEET_COL_WIDTH);
    expect(widths[0]).toBeLessThan(100);
    expect(widths[1]).toBe(110);
    expect(widths[2]).toBeGreaterThan(250);
    expect(widths[2]).toBeLessThanOrEqual(MAX_SPREADSHEET_COL_WIDTH);
    expect(widths[3]).toBe(DEFAULT_EMPTY_COL_WIDTH);

    const autoFit = computeAutoFitSpreadsheetColumnWidth({
      col: 2,
      rowCount: rows.length,
      getHeaderText: (c) => headers[c]!,
      getCellText: (r, c) => rows[r]![c]!,
    });
    expect(autoFit).toBeGreaterThan(widths[0]!);
    expect(autoFit).toBeLessThanOrEqual(MAX_RESIZED_SPREADSHEET_COL_WIDTH);
  });

  it('recognizes CSV/TSV paths and MIME types and allows document-kind previews', () => {
    expect(isDelimitedTableFile('reports/sales.CSV', 'text/plain')).toBe(true);
    expect(isDelimitedTableFile('reports/metrics.tsv')).toBe(true);
    expect(
      isDelimitedTableFile('attachment-id', 'text/csv; charset=utf-8'),
    ).toBe(true);
    expect(isDelimitedTableFile(undefined, 'text/tab-separated-values')).toBe(
      true,
    );
    expect(isDelimitedTableFile('notes.txt', 'text/csv')).toBe(false);
    expect(artifactKindLabel('file', 'metrics.tsv')).toBe('TSV');
    expect(
      isDownloadOnlyWorkspaceArtifact({
        kind: 'document',
        workspacePath: 'reports/sales.csv',
      }),
    ).toBe(false);
    expect(
      isDownloadOnlyWorkspaceArtifact({
        kind: 'document',
        workspacePath: 'reports/metrics.tsv',
      }),
    ).toBe(false);
    expect(
      isDownloadOnlyWorkspaceArtifact({
        kind: 'document',
        workspacePath: 'reports/sales.csv',
        mimeType: 'image/svg+xml',
      }),
    ).toBe(true);
  });

  it('preserves first-fired truncation reason when multiple caps fire (R1-11)', () => {
    // 3 columns, maxColumns=2 fires first on row 1, then maxRows=1 fires on row 2.
    const result = parseDelimitedTable('a,b,c\n1,2,3\n4,5,6', {
      maxColumns: 2,
      maxRows: 1,
    });
    expect(result.truncated).toBe(true);
    expect(result.truncatedReason).toBe('columns');
  });

  it('compareDelimitedCells is a total order over mixed numeric/text (R1-12)', () => {
    const values = ['1,200', '999', '2,500', '50', '2-3 days'];
    const sorted = [...values].sort(compareDelimitedCells);
    // Numeric values sort numerically first, text last.
    expect(sorted).toEqual(['50', '999', '1,200', '2,500', '2-3 days']);
    // Transitivity: no cycles.
    for (let i = 0; i < sorted.length; i++) {
      for (let j = i + 1; j < sorted.length; j++) {
        expect(compareDelimitedCells(sorted[i]!, sorted[j]!)).toBeLessThan(0);
      }
    }
  });
});
