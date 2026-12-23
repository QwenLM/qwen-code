/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Deliverable-panel strings for the two catalogs the read-only transcript build
 * inlines eagerly (`en` and `zh-CN`). Kept out of `i18n.tsx` and
 * `i18n-zh-cn.ts` so the export-document renderer does not carry copy for a
 * panel it can never render; `vite.lib.config.ts` resolves this module to
 * `managed-deliverables-messages.transcript-stub.ts` in `--mode transcript`.
 * The `zh-TW`, `ru` and `ar` copies stay in their own catalogs, which are
 * already transcript-stubbed.
 */
type ManagedDeliverablesMessage =
  | string
  | ((vars?: Record<string, string | number>) => string);

export const MANAGED_DELIVERABLES_MESSAGES_EN: Record<
  string,
  ManagedDeliverablesMessage
> = {
  'managed.deliverables.groupDeliverables': (v) =>
    `Deliverables (${v?.count ?? 0})`,
  'managed.deliverables.groupReferences': (v) =>
    `References (${v?.count ?? 0})`,
  'managed.deliverables.truncatedNotice': (v) =>
    `Showing the first ${v?.count ?? 0} artifacts; older items are omitted.`,
  'managed.deliverables.previewTooLarge':
    'File content exceeds inline preview size limit.',
  'managed.deliverables.noticeOversized':
    'File content exceeds inline download size limit; metadata only.',
  'managed.deliverables.noticeUnavailable':
    'Artifact content is currently unavailable; metadata only.',
  'managed.deliverables.noticeManaged':
    'Managed logical artifact (metadata only, no downloadable binary payload).',
  'managed.deliverables.field.id': 'ID',
  'managed.deliverables.field.path': 'Path',
  'managed.deliverables.field.managedId': 'Managed ID',
  'managed.deliverables.turnHistory': 'Turn History',
};
export const MANAGED_DELIVERABLES_MESSAGES_JA: Record<
  string,
  ManagedDeliverablesMessage
> = {
  'managed.deliverables.groupDeliverables': (v) => `成果物 (${v?.count ?? 0})`,
  'managed.deliverables.groupReferences': (v) => `参照 (${v?.count ?? 0})`,
  'managed.deliverables.truncatedNotice': (v) =>
    `最初の ${v?.count ?? 0} 件のアーティファクト。古い項目は省略されています。`,
  'managed.deliverables.previewTooLarge':
    'ファイルの内容がインラインプレビューのサイズ上限を超えています。',
  'managed.deliverables.noticeOversized':
    'ファイルの内容がインラインダウンロードのサイズ上限を超えています。メタデータのみ表示します。',
  'managed.deliverables.noticeUnavailable':
    'アーティファクトの内容は現在利用できません。メタデータのみです。',
  'managed.deliverables.noticeManaged':
    'マネージド論理アーティファクト (メタデータのみで、ダウンロード可能なバイナリペイロードはありません)。',
  'managed.deliverables.field.id': 'ID',
  'managed.deliverables.field.path': 'パス',
  'managed.deliverables.field.managedId': 'マネージド ID',
  'managed.deliverables.turnHistory': 'ターン履歴',
};

export const MANAGED_DELIVERABLES_MESSAGES_ZH: Record<
  string,
  ManagedDeliverablesMessage
> = {
  'managed.deliverables.groupDeliverables': (v) =>
    `交付产物 (${v?.count ?? 0})`,
  'managed.deliverables.groupReferences': (v) => `参考 (${v?.count ?? 0})`,
  'managed.deliverables.truncatedNotice': (v) =>
    `仅显示前 ${v?.count ?? 0} 项产物，更早的条目已省略。`,
  'managed.deliverables.previewTooLarge': '文件内容超出内联预览大小限制。',
  'managed.deliverables.noticeOversized':
    '文件内容超出下载大小限制，仅展示元数据。',
  'managed.deliverables.noticeUnavailable':
    '产物内容当前不可用，仅展示元数据。',
  'managed.deliverables.noticeManaged':
    '托管逻辑产物（仅含元数据，无可下载二进制内容）。',
  'managed.deliverables.field.id': 'ID',
  'managed.deliverables.field.path': '路径',
  'managed.deliverables.field.managedId': '托管 ID',
  'managed.deliverables.turnHistory': '轮次历史',
};
