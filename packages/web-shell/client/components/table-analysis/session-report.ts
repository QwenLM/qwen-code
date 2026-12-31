/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import type { DaemonClient } from '@qwen-code/sdk/daemon';
import type { WebShellLanguage } from '../../i18n-language';
import { randomUUID } from '../../utils/random-uuid';
import type { ChartSample } from './chart-data';

// Wire subset of ReportDocumentV1. web-templates builds after web-shell.
interface Scope {
  sourceType: string;
  selection: string;
  capturedAt: string;
  actualRows: number;
  actualColumns: number;
  availableRows: number | null;
  availableColumns: number | null;
  sampled: boolean;
  truncated: boolean;
}
export type Block = { id: string; title: string } & (
  | { type: 'text'; text: string }
  | {
      type: 'table';
      scope: Scope;
      columns: { key: string; label: string }[];
      rows: (string | number | null)[][];
    }
  | {
      type: 'chart';
      scope: Scope;
      alt: string;
      image: { kind: 'png-data-uri'; dataUri: string };
    }
);
export interface ReportDocumentV1 {
  schemaVersion: 1;
  id: string;
  revision: number;
  title: string;
  description: string;
  createdAt: string;
  updatedAt: string;
  blocks: Block[];
}
export interface ReportTarget {
  api: DaemonClient['sessionReport'];
  sessionId: string;
  isCurrent: () => boolean;
  publishEnabled?: boolean;
}
export type ReportPublicationReview = Awaited<
  ReturnType<ReportTarget['api']['prepare']>
>;
export type ReportPublicationOutcome = Awaited<
  ReturnType<ReportTarget['api']['publish']>
>;
export interface PublishedReport {
  id: string;
  revision: number;
  destination: ReportPublicationReview['destination'];
  outcome: ReportPublicationOutcome;
}
export interface PublicationDropFilter {
  documentId?: string;
  keepDocumentId?: string;
  unknownOnly?: boolean;
}
export function filterPublicationRecords(
  records: Record<number, PublishedReport>,
  filter: PublicationDropFilter,
) {
  return Object.fromEntries(
    Object.entries(records).filter(([, record]) => {
      if (filter.keepDocumentId !== undefined)
        return record.id === filter.keepDocumentId;
      if (filter.documentId !== undefined && record.id !== filter.documentId)
        return true;
      if (filter.unknownOnly && record.outcome.status !== 'unknown')
        return true;
      return false;
    }),
  ) as Record<number, PublishedReport>;
}
export const reportLabels = {
  en: ['Session report', 'Add to session report', 'Text'],
  'zh-CN': ['会话报表', '添加到会话报表', '文本'],
  'zh-TW': ['工作階段報表', '加入工作階段報表', '文字'],
  ja: ['セッションレポート', 'セッションレポートに追加', 'テキスト'],
  ru: ['Отчёт сеанса', 'Добавить в отчёт сеанса', 'Текст'],
  ar: ['تقرير الجلسة', 'إضافة إلى تقرير الجلسة', 'نص'],
} as const satisfies Record<
  WebShellLanguage,
  readonly [string, string, string]
>;

export async function snapshotBlocks(
  sample: ChartSample,
  sourceType: string,
  tableTitle: string,
  chartTitle: string,
  svg: string,
  selection: string,
): Promise<Block[]> {
  const { scope: s, columns, rows } = sample;
  const scope: Scope = {
    sourceType,
    selection: `${selection}\n${columns.map((c) => c.letter).join(', ')} · ${rows.map((r) => `#${r}`).join(', ')}`,
    capturedAt: new Date().toISOString(),
    actualRows: rows.length,
    actualColumns: columns.length,
    availableRows: s.totalRows ?? null,
    availableColumns: s.inputColumns,
    sampled: !!(s.omittedRows || s.omittedColumns),
    truncated: !!s.previewTruncated,
  };
  const blocks: Block[] = [];
  if (tableTitle)
    blocks.push({
      id: randomUUID(),
      title: tableTitle,
      type: 'table',
      scope,
      columns: columns.map((c) => ({ key: c.letter, label: c.label })),
      rows: rows.map((_, i) =>
        columns.map((c) => {
          const value = c.values[i];
          return typeof value === 'boolean' ? String(value) : (value ?? null);
        }),
      ),
    });
  if (svg) {
    const image = new Image();
    image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
    await image.decode();
    const canvas = document.createElement('canvas');
    const scale = Math.min(
      1,
      4096 / Math.max(image.naturalWidth, image.naturalHeight),
    );
    canvas.width = Math.round(image.naturalWidth * scale);
    canvas.height = Math.round(image.naturalHeight * scale);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas unavailable');
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    const dataUri = canvas.toDataURL('image/png');
    if (
      !dataUri.startsWith('data:image/png;base64,') ||
      atob(dataUri.slice(22)).length > 512 * 1024
    )
      throw new Error('Invalid PNG size');
    blocks.push({
      id: randomUUID(),
      title: chartTitle,
      type: 'chart',
      scope,
      alt: chartTitle,
      image: { kind: 'png-data-uri', dataUri },
    });
  }
  return blocks;
}
