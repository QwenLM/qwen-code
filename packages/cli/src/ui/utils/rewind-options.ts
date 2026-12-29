/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DiffStats } from '@qwen-code/qwen-code-core';
import { t } from '../../i18n/index.js';

export interface RestoreOptionItem {
  key: 'both' | 'conversation' | 'code' | 'cancel';
  label: string;
  detail?: string;
}

export function buildRestoreOptions(stats?: DiffStats): RestoreOptionItem[] {
  const conversation: RestoreOptionItem = {
    key: 'conversation',
    label: t('Restore conversation only'),
  };
  const cancel: RestoreOptionItem = { key: 'cancel', label: t('Never mind') };
  if (stats?.conflicts?.length) return [cancel, conversation];
  if (!stats?.filesChanged.length) return [conversation, cancel];
  const count = stats.filesChanged.length;
  const detail = stats.lineCountsUnavailable
    ? t(count === 1 ? '{{count}} file changed' : '{{count}} files changed', {
        count: String(count),
      })
    : t(
        count === 1
          ? '(+{{insertions}} -{{deletions}} in {{count}} file)'
          : '(+{{insertions}} -{{deletions}} in {{count}} files)',
        {
          insertions: String(stats.insertions),
          deletions: String(stats.deletions),
          count: String(count),
        },
      );
  return [
    { key: 'both', label: t('Restore code and conversation'), detail },
    conversation,
    { key: 'code', label: t('Restore code only') },
    cancel,
  ];
}
