/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ReportDocumentV1 } from '@qwen-code/web-templates';
import {
  ReportPublicationPreflight,
  type ReportPublicationContext,
} from './report-publication.js';

export const local = {
  principalId: 'alice',
  workspaceId: 'w',
  workspaceGeneration: '1',
  runtimeGeneration: '2',
  sessionId: 's',
  authorized: true,
  destination: { target: 'local', visibility: 'local', id: 'store' },
} as const satisfies ReportPublicationContext;
export const oss = {
  ...local,
  destination: {
    target: 'oss',
    trustedHost: true,
    visibility: 'public-read',
    id: 'bucket-a',
  },
} as const satisfies ReportPublicationContext;
export const time = '2026-12-29T00:00:00Z';
export const text = {
  type: 'text',
  id: 't',
  title: 'Summary',
  text: 'Basic configuration < 3',
} as const;
export const table = {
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
export const chart = {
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
export const report: ReportDocumentV1 = {
  schemaVersion: 1,
  id: 'report',
  revision: 3,
  title: 'Results',
  description: 'Email summary',
  createdAt: time,
  updatedAt: time,
  blocks: [text, table, chart],
};

export function setup(context: ReportPublicationContext = local) {
  const service = new ReportPublicationPreflight();
  const preview = service.prepare(context, report);
  const request = {
    publicationId: preview.publicationId,
    revision: preview.revision,
    confirmed: true,
  };
  return { service, preview, request };
}
