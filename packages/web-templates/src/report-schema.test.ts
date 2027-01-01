/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { crc32, deflateSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import {
  assertReportDocument,
  type ReportDocumentV1,
  type ReportChartBlock,
  type ReportTableBlock,
  type ReportValidationCode,
} from './report-schema.js';
import { renderReportHtml } from './report-renderer.js';

const time = '2026-12-29T00:00:00.000Z';
const text = {
  type: 'text',
  id: 'summary',
  title: 'Summary',
  text: 'Revenue rose.',
} as const;
const table: ReportTableBlock = {
  type: 'table',
  id: 'sales',
  title: 'Sales',
  scope: {
    sourceType: 'CSV',
    selection: 'A2:B2',
    capturedAt: time,
    actualRows: 1,
    actualColumns: 2,
    availableRows: 12,
    availableColumns: null,
    sampled: false,
    truncated: false,
  },
  columns: [
    { key: 'private-key', label: 'City' },
    { key: 'amount', label: 'Amount' },
  ],
  rows: [['杭州', 0]],
};

function chunk(name: string, data: Buffer = Buffer.alloc(0)) {
  const result = Buffer.alloc(data.length + 12);
  result.writeUInt32BE(data.length);
  result.write(name, 4);
  data.copy(result, 8);
  result.writeUInt32BE(crc32(result.subarray(4, -4)), result.length - 4);
  return result;
}

function pngParts(width = 1, height = 1) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2; // RGB permits an optional palette before the first IDAT.
  return [
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.alloc((3 * width + 1) * height))),
    chunk('IEND'),
  ];
}

function png(width = 1, height = 1, bytes?: number) {
  const parts = pngParts(width, height);
  if (bytes)
    parts.splice(
      2,
      0,
      chunk('paDd', Buffer.alloc(bytes - Buffer.concat(parts).length - 12)),
    );
  return Buffer.concat(parts);
}

function chart(data = png()): ReportChartBlock {
  return {
    type: 'chart',
    id: 'trend',
    title: 'Trend',
    alt: 'Sales trend',
    image: {
      kind: 'png-data-uri',
      dataUri: `data:image/png;base64,${data.toString('base64')}`,
    },
    scope: {
      sourceType: 'Query result',
      selection: 'Region = East',
      capturedAt: '2026-12-29T00:01:00Z',
      actualRows: 250,
      actualColumns: 3,
      availableRows: null,
      availableColumns: 4,
      sampled: true,
      truncated: true,
    },
  };
}

function report(
  blocks: ReportDocumentV1['blocks'] = [text, table, chart()],
): ReportDocumentV1 {
  return {
    schemaVersion: 1,
    id: 'report',
    revision: 0,
    title: 'Quarterly results',
    description: 'Selected results',
    createdAt: time,
    updatedAt: '2026-12-29T00:02:00Z',
    blocks,
  };
}

function reject(value: unknown, code: ReportValidationCode = 'invalid-field') {
  expect(() => renderReportHtml(value)).toThrowError(
    expect.objectContaining({ code }),
  );
}

describe('analysis report', () => {
  it('renders ordered snapshots with independent totals, timestamps and flags', () => {
    const doc = report();
    const html = renderReportHtml(doc);
    expect(renderReportHtml(doc)).toBe(html);
    expect(html).toContain('Selected results');
    const [, summary, sales, trend] = html.split('<section>');
    expect(summary).toContain('Revenue rose.');
    expect(summary).not.toContain('scope');
    expect(sales).toContain(
      `CSV · A2:B2 · Captured: ${time} · Rows: 1 of 12 · Columns: 2 of unknown total`,
    );
    expect(sales).not.toMatch(/Sampled|Truncated/);
    expect(sales).toContain('<td>杭州</td><td>0</td>');
    expect(trend).toContain(
      'Query result · Region = East · Captured: 2026-12-29T00:01:00Z · Rows: 250 of unknown total · Columns: 3 of 4 · Sampled · Truncated',
    );
    expect(trend).toContain(chart().image.dataUri);
    expect(html).not.toMatch(/private-key|complete|full data/i);
  });

  it('distinguishes missing cells from empty text, literal NULL and zero', () => {
    const html = renderReportHtml(
      report([{ ...grid(1, 4), rows: [[null, '', 'NULL', 0]] }]),
    );
    expect(html).toContain(
      '<tr><td><i>∅ NULL</i></td><td></td><td>NULL</td><td>0</td></tr>',
    );
  });

  it('escapes every visible source and keeps the document offline', () => {
    const payload = `<script>&"'`;
    const html = renderReportHtml({
      ...report([
        { ...text, text: payload },
        {
          ...table,
          scope: { ...table.scope, sourceType: payload, selection: payload },
          columns: [{ key: 'a', label: payload }, table.columns[1]],
          rows: [[payload, null]],
        },
        { ...chart(), title: payload, alt: payload },
      ]),
      description: payload,
      title: payload,
    });
    expect(html.split('&lt;script&gt;&amp;&quot;&#39;')).toHaveLength(11);
    expect(html).not.toContain('<script');
    for (const rule of [
      "default-src 'none'",
      "script-src 'none'",
      "connect-src 'none'",
      'img-src data:',
    ])
      expect(html).toContain(rule);
  });

  it('rejects stale schemas, invalid identities, revisions and timestamps', () => {
    reject({ ...report(), schemaVersion: 2 }, 'unsupported-schema');
    for (const change of [
      { id: '' },
      { revision: -1 },
      { revision: 0.5 },
      { createdAt: '2026-02-30T00:00:00Z' },
      { updatedAt: '2025-01-01T00:00:00Z' },
      { metadata: [] },
      { description: null },
    ])
      reject({ ...report(), ...change });
    reject(report([text, text]));
    reject(report([{ ...text, title: ' ' }]));
    for (const type of ['heading', 'paragraph', 'metric', 'html'])
      reject({ ...report(), blocks: [{ ...text, type }] }, 'invalid-block');
    reject({ ...report(), blocks: [{ ...chart(), rows: table.rows }] });
    reject({ ...report(), blocks: [{ ...table, sql: 'not selected' }] });
  });

  it('checks both dimensions, known totals, row widths and visible columns', () => {
    for (const patch of [
      { actualRows: 2 },
      { actualColumns: 1 },
      { availableRows: 0 },
      { availableColumns: 1 },
      { availableRows: undefined },
      { sampled: 1 },
      { selection: '' },
      { sourceType: '' },
      { capturedAt: 'yesterday' },
    ])
      reject({
        ...report(),
        blocks: [{ ...table, scope: { ...table.scope, ...patch } }],
      });
    reject(report([{ ...table, rows: [[1]] }]));
    reject(report([{ ...table, rows: [[1, Infinity]] }]));
    reject(
      report([{ ...table, columns: [table.columns[0], table.columns[0]] }]),
    );
    reject({ ...report(), blocks: [{ ...chart(), scope: null }] });
  });

  it('requires a visible label for every column', () => {
    for (const label of [' ', '\u200b', '\u0001', '\ufff9', '\u2800']) {
      const columns = [{ key: 'private-key', label }, table.columns[1]];
      reject(report([{ ...table, columns }]));
    }
  });

  it('requires alternative text for charts', () => {
    for (const alt of [' ', ' \u2800\u200d\u2060 ', '\u0085', '\ufe0f']) {
      reject(report([{ ...chart(), alt }]));
    }
  });

  it('preserves joiners, accents and braille spaces in visible text', () => {
    for (const alt of ['👩‍💻', 'e\u0301', '⠁\u2800⠃']) {
      const html = renderReportHtml(report([{ ...chart(), alt }]));
      expect(html).toContain(`alt="${alt}"`);
    }
  });

  it('locates oversized cells by block, row and column', () => {
    const rows = [
      ['a', 'b'],
      ['c', 'd'],
      ['界'.repeat(4000), 'e'],
    ];
    const doc = report([text, { ...grid(3, 2), rows }]);
    expect(renderReportHtml(doc)).toContain(`<td>${rows[2][0]}</td>`);
    rows[2][0] += 'x';
    expect(() => renderReportHtml(doc)).toThrowError(
      expect.objectContaining({
        code: 'capacity-exceeded',
        message: expect.stringContaining('block 2, row 3, column 1'),
      }),
    );
  });

  it('counts Unicode code points and accepts exactly 30 blocks', () => {
    const blocks = Array.from({ length: 30 }, (_, i) => ({
      ...text,
      id: String(i),
      text: '😀'.repeat(4000),
    }));
    expect(assertReportDocument(report(blocks)).blocks).toHaveLength(30);
    reject(report([...blocks, text]), 'capacity-exceeded');
    reject(report([{ ...text, text: 'a'.repeat(4001) }]), 'capacity-exceeded');
    reject(
      report([{ ...text, text: blocks[0].text + 'a' }]),
      'capacity-exceeded',
    );
  });

  it.each([
    'https://example.com/chart.png',
    'data:image/png;base64,PGh0bWw+',
    'data:image/png;base64,iVBORw0KGgo=',
    'data:image/png;base64,=xxx',
  ])('rejects invalid PNG URI %s', (dataUri) => {
    reject(
      report([{ ...chart(), image: { kind: 'png-data-uri', dataUri } }]),
      'invalid-image',
    );
  });

  it('rejects nonzero base64 padding bits for an otherwise valid PNG', () => {
    const bytes = png(1, 1, 128);
    // A 128-byte PNG ends in I= because the IEND checksum is fixed.
    const encoded = bytes.toString('base64').replace(/I=$/, 'J=');
    expect(Buffer.from(encoded, 'base64')).toEqual(bytes);
    const image = {
      kind: 'png-data-uri',
      dataUri: `data:image/png;base64,${encoded}`,
    } as const;
    reject(report([{ ...chart(), image }]), 'invalid-image');
  });

  it('requires consecutive IDAT chunks even if the first one is empty', () => {
    const [signature, header, data, end] = pngParts();
    const empty = chunk('IDAT');
    const palette = chunk('PLTE', Buffer.alloc(3));
    const valid = Buffer.concat([signature, header, palette, empty, data, end]);
    expect(renderReportHtml(report([chart(valid)]))).toContain('<img');
    for (const gap of [palette, chunk('tEXt', Buffer.from('Title\0test'))]) {
      const bad = Buffer.concat([signature, header, empty, gap, data, end]);
      reject(report([chart(bad)]), 'invalid-image');
    }
  });

  it('requires a palette for indexed PNGs', () => {
    const [signature, header, , end] = pngParts();
    const fields = header.subarray(8, -4);
    fields[9] = 3;
    const indexed = chunk('IHDR', fields);
    const palette = chunk('PLTE', Buffer.alloc(3));
    const data = chunk('IDAT', deflateSync(Buffer.alloc(2)));
    const valid = Buffer.concat([signature, indexed, palette, data, end]);
    expect(renderReportHtml(report([chart(valid)]))).toContain('<img');
    const bad = Buffer.concat([signature, indexed, data, end]);
    reject(report([chart(bad)]), 'invalid-image');
  });

  it('rejects animation chunks even with valid CRCs', () => {
    const [signature, header, data, end] = pngParts();
    for (const name of ['acTL', 'fcTL', 'fdAT']) {
      const bad = Buffer.concat([signature, header, chunk(name), data, end]);
      reject(report([chart(bad)]), 'invalid-image');
    }
  });

  it.each([
    ['compression method', 0x77, 0x09],
    ['window size', 0x88, 0x1c],
    ['preset dictionary', 0x78, 0x20],
    ['check bits', 0x78, 0x00],
  ] as const)(
    'rejects an invalid zlib %s with a valid chunk CRC',
    (_, cmf, flags) => {
      const [signature, header, data, end] = pngParts();
      const payload = data.subarray(8, -4);
      payload.set([cmf, flags]);
      const bad = Buffer.concat([
        signature,
        header,
        chunk('IDAT', payload),
        end,
      ]);
      reject(report([chart(bad)]), 'invalid-image');
    },
  );

  it('checks chunk framing, CRC, required image data, dimensions and termination', () => {
    const bytes = png();
    const corrupted = Buffer.from(bytes);
    corrupted[corrupted.length - 1] ^= 1;
    for (const bad of [
      corrupted,
      bytes.subarray(0, -1),
      Buffer.concat([bytes, bytes]),
      Buffer.concat([bytes.subarray(0, 33), chunk('IEND')]),
      png(0),
      png(1, 0),
    ])
      reject(report([chart(bad)]), 'invalid-image');
    expect(renderReportHtml(report([chart(png(4096))]))).toContain('<img');
    for (const oversized of [
      png(4097),
      png(1, 4097),
      png(1, 1, 512 * 1024 + 1),
    ])
      reject(report([chart(oversized)]), 'capacity-exceeded');
  });

  it('decodes a 512 KiB chart once and never charges base64 as prose', () => {
    const decode = vi.spyOn(globalThis, 'atob');
    try {
      expect(
        renderReportHtml(report([chart(png(1, 1, 512 * 1024))])),
      ).toContain('<img');
      expect(decode).toHaveBeenCalledTimes(1);
    } finally {
      decode.mockRestore();
    }
  });
});

function grid(height = 100, width = 20): ReportTableBlock {
  return {
    ...table,
    columns: Array.from({ length: width }, (_, i) => ({
      key: String(i),
      label: 'Value',
    })),
    rows: Array.from({ length: height }, () => Array<string>(width).fill('')),
    scope: {
      ...table.scope,
      actualRows: height,
      actualColumns: width,
      availableRows: null,
    },
  };
}

describe('report budgets', () => {
  it('accepts 100 × 20 and refuses either excess without clipping', () => {
    expect(renderReportHtml(report([grid()])).match(/<td>/g)).toHaveLength(
      2000,
    );
    reject(report([grid(101)]), 'capacity-exceeded');
    reject(report([grid(100, 21)]), 'capacity-exceeded');
  });

  it.each(['draft', 'HTML'])(
    'checks the exact UTF-8 %s limit including encoding overhead',
    (kind) => {
      const draft = kind === 'draft';
      const doc = report([grid()]);
      const measure = (value: ReportDocumentV1) =>
        Buffer.byteLength(
          draft ? JSON.stringify(value) : renderReportHtml(value),
        );
      const max = (draft ? 5 : 8) * 1024 * 1024;
      let remaining = max - measure(doc);
      const unit = draft ? '界' : '&';
      const cost = draft ? 3 : 5;
      const rows = grid().rows.map((row) =>
        row.map(() => {
          const n = Math.min(3996, Math.floor(remaining / cost));
          remaining -= n * cost;
          const extra = remaining < cost ? remaining : 0;
          remaining -= extra;
          return unit.repeat(n) + 'x'.repeat(extra);
        }),
      );
      const value = report([{ ...grid(), rows }]);
      expect(measure(value)).toBe(max);
      expect(assertReportDocument(value)).toBe(value);
      rows[99][19] += 'x';
      if (!draft) expect(assertReportDocument(value)).toBe(value);
      reject(value, 'capacity-exceeded');
    },
  );
});
