/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { crc32 } from 'node:zlib';
import {
  renderReportHtml,
  ReportValidationError,
  type ReportDocumentV1,
} from '@qwen-code/web-templates';
import { describe, expect, it } from 'vitest';
import {
  ReportPublicationPreflight,
  type ReportPublicationContext,
} from './report-publication.js';

const local = {
  principalId: 'alice',
  workspaceId: 'w',
  workspaceGeneration: '1',
  runtimeGeneration: '2',
  sessionId: 's',
  authorized: true,
  destination: { target: 'local', visibility: 'local', id: 'store' },
} as const satisfies ReportPublicationContext;
const time = '2026-12-29T00:00:00Z';
const table = {
  type: 'table',
  id: 'data',
  title: 'People',
  scope: {
    sourceType: 'CSV',
    selection: 'A1:B1',
    capturedAt: time,
    actualRows: 1,
    actualColumns: 2,
    availableRows: null,
    availableColumns: 2,
    sampled: false,
    truncated: false,
  },
  columns: [
    { key: 'A', label: 'Model' },
    { key: 'B', label: 'Value' },
  ],
  rows: [['Qwen', 'value']],
} as const;
const chart = {
  type: 'chart',
  id: 'c',
  title: 'Trend',
  alt: 'chart',
  scope: { ...table.scope, sampled: false, truncated: true },
  image: {
    kind: 'png-data-uri',
    dataUri:
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==',
  },
} as const;
const report: ReportDocumentV1 = {
  schemaVersion: 1,
  id: 'report',
  revision: 3,
  title: 'Results',
  description: '',
  createdAt: time,
  updatedAt: time,
  blocks: [chart],
};

function tableDoc(label: string, cell: string, key = 'B') {
  return {
    ...report,
    blocks: [
      {
        ...table,
        columns: [
          { key: 'A', label: 'Model' },
          { key, label },
        ],
        rows: [['Qwen', cell]],
      },
    ],
  };
}

function descriptionDoc(description: string) {
  return { ...report, description, blocks: [] };
}

describe('report publication preflight review fixes', () => {
  it.each([
    ['userPin', 'Code', '1234'],
    ['B', 'PINs', '1234'],
    ['B', 'Pass Value', 'hunter2'],
    ['B', 'User PIN', '482913'],
    ['recovery_codes', 'Recovery Codes', 'Tr0ub4dor&3!x'],
  ])('blocks classifier credential column %s / %s', (key, label, cell) => {
    expect(() =>
      new ReportPublicationPreflight().prepare(
        local,
        tableDoc(label, cell, key) as never,
      ),
    ).toThrow(/^report-credential$/);
  });

  it.each([
    ['password_policy', 'Password Policy', '90 days'],
    ['B', 'Password Policy: 90 days', '90 days'],
    ['B', 'Password Policy—last check', '90 days'],
    ['B', 'Estimated tokens', '500'],
    ['B', 'Password reset instructions', 'guide'],
    ['B', 'Reset password link', 'guide'],
    ['B', '<a title="Forgot password">Help</a>', 'quarterly'],
  ])('warns on classifier metadata column %s / %s', (key, label, cell) => {
    const preview = new ReportPublicationPreflight().prepare(
      local,
      tableDoc(label, cell, key) as never,
    );
    expect(preview.checks.blocks[0]?.sensitiveColumns).toContain(1);
  });

  it.each([
    'Password for the staging database: hunter two',
    'Password\u2010: Tr0ub4dor&3',
    'PIN\u2212: 123456',
    'Password\nPolicy: correct horse battery staple',
    'Password Policy: correct horse\nbattery staple',
    'Pass&#10;word: Tr0ub4dor&3',
    '“密码”: hunter two',
    '`Password`: hunter two',
    'Password [prod]: hunter two',
    'Use Bearer `9f8e7d6c5b4a`',
    'Output token: 1.2M\nElapsed: hunter two',
    'Output token: 1.2M (correct horse battery staple)',
    'Output token: 1.2M (Tr0ub4dor&3)',
    'Password for the production staging database cluster backup admin account in the region: hunter two',
  ])('blocks normalized assignment %j', (description) => {
    expect(() =>
      new ReportPublicationPreflight().prepare(
        local,
        descriptionDoc(description) as never,
      ),
    ).toThrow(/^report-credential$/);
  });

  it.each([
    '**Total Tokens:** 1,234',
    'Password: Expires in 90 days',
    'Password: Must be at least 12 characters long',
    'Password: Updated monthly',
    'Password: "rotate monthly"',
    '"Password": rotate monthly',
    'Output token: **1.2M**',
    '__Total input tokens: 12345__',
    'Output token: 1.2M (cached)',
    'Output token: 1.2M\nElapsed: 3.2s',
  ])('allows documented benign assignment %j', (description) => {
    const doc = descriptionDoc(description) as never;
    const preview = new ReportPublicationPreflight().prepare(local, doc);
    expect(preview.html).toBe(renderReportHtml(doc));
  });

  it.each(['—', '-5', 'TBD'])(
    'allows metric placeholder %s in Total tokens',
    (cell) => {
      const preview = new ReportPublicationPreflight().prepare(
        local,
        tableDoc('Total tokens', cell) as never,
      );
      expect(preview.checks.blocks[0]?.sensitiveColumns).toContain(1);
    },
  );

  it.each([
    '<a title="ghp_abcdefghij">klmnopqrstuvwxyz123456</a>',
    '<x a="ghp_" b="aaaaaaaaaaaaaaaaaaaa"> now',
    'Contact <ghp_abcdefghij klmnopqrstuvwxyz> now',
    '<password:hunter2>',
    '<span title="Password: abc&gt;def">',
    'p\u0430ssword: hunter2',
    'Passw\u03bfrd: hunter two',
  ])('blocks markup or confusable credential %j', (description) => {
    expect(() =>
      new ReportPublicationPreflight().prepare(
        local,
        descriptionDoc(description) as never,
      ),
    ).toThrow(/^report-credential$/);
  });

  it('blocks adjacent attributes without whitespace in column header', () => {
    expect(() =>
      new ReportPublicationPreflight().prepare(
        local,
        tableDoc('<a href="/x"title="password">', 'hunter two') as never,
      ),
    ).toThrow(/^report-credential$/);
  });

  it.each(['<!-- Tr0ub4dor&3!x -->', '<a title="Tr0ub4dor&3!x">Help</a>'])(
    'blocks shaped markup cell under metadata column %s',
    (cell) => {
      expect(() =>
        new ReportPublicationPreflight().prepare(
          local,
          tableDoc('Password Policy', cell) as never,
        ),
      ).toThrow(/^report-credential$/);
    },
  );

  it.each([
    ['<a href="/help" aria-label="Reset your password">Reset</a>', 'enabled'],
    ['<a title="Reset your password">', 'enabled'],
    ['<img src="/x.png" aria-label="Cost per token">', 'quarterly'],
    ['<span class="password-policy">Password Policy</span>', '90 days'],
    ['<a href="/reports/auth.v2.csv"></a>', 'quarterly'],
  ])('confirms benign accessible header %s', (label, cell) => {
    const preview = new ReportPublicationPreflight().prepare(
      local,
      tableDoc(label, cell) as never,
    );
    expect(preview.checks.blocks[0]?.sensitiveColumns).toContain(1);
  });

  it.each([
    ['Password Policy', 'correct-horse-battery-staple'],
    ['Password Policy', 'correct horse\nbattery staple'],
    ['Password Policy', 'correct\nhorse\nbattery\nstaple'],
    ['Secret Name', 'password-2024'],
    ['Secret Name', 'secret-2024'],
    ['Secret Name', 'token-2024'],
  ])('blocks shaped value %s under %s', (label, cell) => {
    expect(() =>
      new ReportPublicationPreflight().prepare(
        local,
        tableDoc(label, cell) as never,
      ),
    ).toThrow(/^report-credential$/);
  });

  it.each([
    ['Password Requirements', 'Minimum 12-16 characters'],
    ['Secret Description', 'reviewed by the security team'],
  ])('warns on ordinary prose %s under %s', (label, cell) => {
    const preview = new ReportPublicationPreflight().prepare(
      local,
      tableDoc(label, cell) as never,
    );
    expect(preview.checks.blocks[0]?.sensitiveColumns).toContain(1);
  });

  it('blocks sourceType credentials and warns on sourceType text', () => {
    expect(() =>
      new ReportPublicationPreflight().prepare(local, {
        ...report,
        blocks: [
          {
            ...table,
            scope: { ...table.scope, sourceType: 'password=fixture' },
          },
        ],
      } as never),
    ).toThrow(/^report-credential$/);
    const preview = new ReportPublicationPreflight().prepare(local, {
      ...report,
      blocks: [
        {
          ...table,
          scope: { ...table.scope, sourceType: 'Token usage is rising' },
        },
      ],
    } as never);
    expect(preview.checks.blocks[0]?.sensitiveText).toBe(true);
  });

  function chartReportWithChunk(
    metadata: Buffer,
    base64 = chart.image.dataUri.split(',')[1],
  ) {
    const png = Buffer.from(base64, 'base64');
    const offset = png.indexOf('IDAT') - 4;
    const chunk = Buffer.alloc(metadata.length + 8);
    chunk.writeUInt32BE(metadata.length - 4);
    metadata.copy(chunk, 4);
    chunk.writeUInt32BE(crc32(metadata), chunk.length - 4);
    const data = Buffer.concat([
      png.subarray(0, offset),
      chunk,
      png.subarray(offset),
    ]);
    return {
      ...report,
      blocks: [
        {
          ...chart,
          image: {
            ...chart.image,
            dataUri: 'data:image/png;base64,' + data.toString('base64'),
          },
        },
      ],
    };
  }

  const twoColorPng =
    'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAMAAADD/I+4AAAABlBMVEX///8Ad6oDv3a5AAAAC0lEQVR4nGNgYAQAAAQAAr96P0oAAAAASUVORK5CYII=';
  const rgbaPng =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgKF/1HwADvQIhA4EOVwAAAABJRU5ErkJggg==';

  const validChunks: Array<[string, Buffer, string?]> = [
    ['gAMA', Buffer.alloc(4)],
    ['cHRM', Buffer.alloc(32)],
    ['pHYs', Buffer.alloc(9)],
    ['tIME', Buffer.alloc(7)],
    ['sRGB', Buffer.alloc(1)],
    ['hIST', Buffer.alloc(4), twoColorPng],
    ['sBIT', Buffer.alloc(4), rgbaPng],
    ['bKGD', Buffer.alloc(6), rgbaPng],
  ];

  it.each(validChunks)(
    'preserves allowlisted PNG %s chunk',
    (type, payload, base64) => {
      const doc = chartReportWithChunk(
        Buffer.concat([Buffer.from(type), payload]),
        base64,
      );
      expect(new ReportPublicationPreflight().prepare(local, doc).html).toBe(
        renderReportHtml(doc),
      );
    },
  );

  const invalidChunks: Array<[string, number, string?]> = [
    ['gAMA', 3],
    ['cHRM', 31],
    ['pHYs', 8],
    ['tIME', 6],
    ['sRGB', 0],
    ['hIST', 3, twoColorPng],
    ['sBIT', 3, rgbaPng],
    ['bKGD', 5, rgbaPng],
  ];

  it.each(invalidChunks)(
    'rejects allowlisted PNG %s chunk with wrong length',
    (type, length, base64) => {
      const doc = chartReportWithChunk(
        Buffer.concat([Buffer.from(type), Buffer.alloc(length)]),
        base64,
      );
      expect(() =>
        new ReportPublicationPreflight().prepare(local, doc),
      ).toThrow(new ReportValidationError('invalid-image', 'PNG metadata'));
    },
  );
});
