/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import {
  renderReportHtml,
  ReportValidationError,
  type ReportDocumentV1,
} from '@qwen-code/web-templates';
import { afterEach, describe, expect, it, vi } from 'vitest';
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
const oss = {
  ...local,
  destination: {
    target: 'oss',
    trustedHost: true,
    visibility: 'public-read',
    id: 'bucket-a',
  },
} as const satisfies ReportPublicationContext;
const time = '2026-12-29T00:00:00Z';
const text = {
  type: 'text',
  id: 't',
  title: 'Summary',
  text: 'Basic configuration < 3',
} as const;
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
    sampled: true,
    truncated: false,
  },
  columns: [
    { key: 'email', label: 'Contact' },
    { key: 'count', label: 'Count' },
  ],
  rows: [['example', 0]],
} as const;
const chart = {
  type: 'chart',
  id: 'c',
  title: 'Trend',
  alt: '手机 usage',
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
  description: 'Email summary',
  createdAt: time,
  updatedAt: time,
  blocks: [text, table, chart],
};

function setup(context: ReportPublicationContext = local) {
  const service = new ReportPublicationPreflight();
  const preview = service.prepare(context, report);
  const request = {
    publicationId: preview.publicationId,
    revision: preview.revision,
    confirmed: true,
  };
  return { service, preview, request };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('report publication preflight', () => {
  it.each([local, oss])(
    'checks the exact R1 output for $destination.target',
    (context) => {
      const { service, preview, request } = setup(context);
      const html = renderReportHtml(report);
      expect(preview.html).toBe(html);
      expect(preview.contentDigest).toBe(
        createHash('sha256').update(html).digest('hex'),
      );
      expect(preview.destination).toEqual(context.destination);
      expect(preview.checks).toEqual({
        sensitiveHeader: true,
        blocks: [
          {
            blockId: 't',
            sampled: false,
            truncated: false,
            sensitiveText: false,
            sensitiveColumns: [],
          },
          {
            blockId: 'data',
            sampled: true,
            truncated: false,
            sensitiveText: false,
            sensitiveColumns: [0],
          },
          {
            blockId: 'c',
            sampled: false,
            truncated: true,
            sensitiveText: true,
            sensitiveColumns: [],
          },
        ],
      });
      expect(service.confirm(context, report, request)).toMatchObject({
        html,
        destination: context.destination,
        publicationId: preview.publicationId,
      });
    },
  );

  it.each([
    { description: 'password=fixture' },
    { title: 'Bearer fixture' },
    { title: `Basic ${Buffer.from('a:b').toString('base64')}` },
    { title: 'https://user:fixture@example.org/' },
    { description: 'eyJfixture.payload.signature' },
    { blocks: [{ ...table, rows: [['example', 'sk-' + 'x'.repeat(20)]] }] },
    { blocks: [{ ...text, text: '-----BEGIN RSA PRIVATE KEY-----' }] },
    { blocks: [{ ...text, title: '"apiKey": "fixture"' }] },
    { blocks: [{ ...chart, alt: 'access_token: fixture' }] },
    {
      blocks: [
        { ...chart, scope: { ...chart.scope, selection: '密码：fixture' } },
      ],
    },
    {
      blocks: [
        { ...table, rows: [['person@example.org', 'client_secret=fixture']] },
      ],
    },
    {
      blocks: [
        {
          ...table,
          columns: [table.columns[0], { key: 'password', label: 'Value' }],
        },
      ],
    },
    {
      blocks: [
        {
          ...table,
          columns: [{ key: 'value', label: 'API Key' }, table.columns[1]],
        },
      ],
    },
  ])('blocks credentials without echoing data #%#', (patch) => {
    expect(() =>
      new ReportPublicationPreflight().prepare(local, { ...report, ...patch }),
    ).toThrow(/^report-credential$/);
  });

  it('passes invalid snapshots through R1 validation', () => {
    expect(() =>
      new ReportPublicationPreflight().prepare(local, {
        ...report,
        blocks: [{ ...chart, image: { ...chart.image, dataUri: 'bad' } }],
      }),
    ).toThrow(ReportValidationError);
  });

  it.each([
    { authorized: false },
    { principalId: ' ' },
    { runtimeGeneration: undefined },
    { destination: { ...local.destination, target: 'host' } },
    { destination: { ...local.destination, visibility: 'public-read' } },
    { destination: { ...oss.destination, trustedHost: false } },
    { destination: { ...oss.destination, command: 'no' } },
  ])('fails closed on invalid server scope #%#', (patch) => {
    const { service, request } = setup();
    const denied = { ...local, ...patch } as ReportPublicationContext;
    expect(() => service.prepare(denied, report)).toThrow('forbidden');
    expect(() => service.confirm(denied, report, request)).toThrow('forbidden');
  });

  it.each([
    { principalId: 'bob' },
    { workspaceId: 'other' },
    { workspaceGeneration: '2' },
    { runtimeGeneration: '3' },
    { sessionId: 'another' },
    { destination: local.destination },
    { destination: { ...oss.destination, id: 'bucket-b' } },
    { destination: { ...oss.destination, visibility: 'private' as const } },
  ])('rejects changed bindings #%#', (patch) => {
    const { service, request } = setup(oss);
    expect(() =>
      service.confirm({ ...oss, ...patch }, report, request),
    ).toThrow('stale');
  });

  it('binds warnings independently of HTML and never trusts returned objects', () => {
    const { service, request, preview } = setup();
    const changed = {
      ...report,
      blocks: [
        text,
        {
          ...table,
          columns: [{ key: 'name', label: 'Contact' }, table.columns[1]],
        },
        chart,
      ],
    };
    expect(renderReportHtml(changed)).toBe(preview.html);
    preview.checks.blocks[1].sensitiveColumns.pop();
    expect(() => service.confirm(local, changed, request)).toThrow('stale');
  });

  it.each([{ id: 'replacement' }, { revision: 4 }, { title: 'changed' }])(
    'requires a new preview for %o',
    (patch) => {
      const { service, request } = setup();
      const changed = { ...report, ...patch };
      expect(() =>
        service.confirm(local, changed, {
          ...request,
          revision: changed.revision,
        }),
      ).toThrow('stale');
    },
  );

  it('accepts only the exact explicit confirmation', () => {
    const { service, request } = setup();
    for (const extra of [
      { confirmed: false },
      { confirmed: 'true' },
      { confirmed: undefined },
      { html: '' },
      { path: '/' },
      { target: 'oss' },
      { command: '' },
      { revision: '3' },
    ]) {
      expect(() =>
        service.confirm(local, report, { ...request, ...extra }),
      ).toThrow('invalid-report-confirmation');
    }
    expect(() =>
      service.confirm(local, report, { ...request, revision: 2 }),
    ).toThrow('stale');
  });

  it('releases a discarded prepare by id without touching other entries', () => {
    const { service, preview, request } = setup();
    const other = service.prepare(local, report);
    service.release(preview.publicationId);
    expect(() => service.confirm(local, report, request)).toThrow(
      'unavailable',
    );
    expect(
      service.confirm(local, report, {
        ...request,
        publicationId: other.publicationId,
      }),
    ).toMatchObject({ publicationId: other.publicationId });
    expect(() => service.release('missing-id')).not.toThrow();
  });

  it('hands off once across concurrent clicks, even if the result is lost', async () => {
    const { service, request } = setup();
    const click = async () => service.confirm(local, report, request);
    const results = await Promise.allSettled([click(), click()]);
    expect(results.map((item) => item.status)).toEqual([
      'fulfilled',
      'rejected',
    ]);
    await expect(click()).rejects.toThrow('unavailable');
    expect(service.prepare(local, report).publicationId).not.toBe(
      request.publicationId,
    );
    expect(() =>
      new ReportPublicationPreflight().confirm(local, report, request),
    ).toThrow('unavailable');
  });

  it('expires at the deadline and reclaims capacity without timers', () => {
    vi.useFakeTimers();
    const { service, preview, request } = setup();
    expect(preview.expiresAt - Date.now()).toBe(300_000);
    const second = service.prepare(local, report);
    vi.setSystemTime(preview.expiresAt);
    expect(() => service.confirm(local, report, request)).toThrow('stale');
    for (let i = 0; i < 256; i++) service.prepare(local, report);
    expect(() => service.prepare(local, report)).toThrow('busy');
    expect(() =>
      service.confirm(local, report, {
        ...request,
        publicationId: second.publicationId,
      }),
    ).toThrow('unavailable');
    expect(vi.getTimerCount()).toBe(0);
  });
});
