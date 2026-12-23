/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { arPlural, ruPlural } from '../utils/plural.js';

type MessageEntry =
  | string
  | ((vars?: Record<string, string | number>) => string);

export const WATCH_FIX_CHECK_MESSAGES_EN: Record<string, MessageEntry> = {
  'watchFix.checks.unchanged': (v) => {
    const count = Number(v?.['count'] ?? 0);
    return `PR #${v?.['pr'] ?? ''} · ${count} unchanged watch ${count === 1 ? 'check' : 'checks'}`;
  },
  'watchFix.checks.expand': 'Expand unchanged watch checks',
  'watchFix.checks.collapse': 'Collapse unchanged watch checks',
};
export const WATCH_FIX_CHECK_MESSAGES_JA: Record<string, MessageEntry> = {
  'watchFix.checks.unchanged': (v) => {
    const count = Number(v?.['count'] ?? 0);
    return `PR #${v?.['pr'] ?? ''} · 変更なしのウォッチチェック ${count} 件`;
  },
  'watchFix.checks.expand': '変更のないウォッチチェックを展開',
  'watchFix.checks.collapse': '変更のないウォッチチェックを折りたたむ',
};

export const WATCH_FIX_CHECK_MESSAGES_ZH: Record<string, MessageEntry> = {
  'watchFix.checks.unchanged': (v) =>
    `PR #${v?.['pr'] ?? ''} · 连续 ${v?.['count'] ?? 0} 次巡检无变化`,
  'watchFix.checks.expand': '展开无变化巡检轮次',
  'watchFix.checks.collapse': '折叠无变化巡检轮次',
};

export const WATCH_FIX_CHECK_MESSAGES_ZH_TW: Record<string, MessageEntry> = {
  'watchFix.checks.unchanged': (v) =>
    `PR #${v?.['pr'] ?? ''} · 連續 ${v?.['count'] ?? 0} 次巡檢無變化`,
  'watchFix.checks.expand': '展開無變化巡檢輪次',
  'watchFix.checks.collapse': '摺疊無變化巡檢輪次',
};

export const WATCH_FIX_CHECK_MESSAGES_RU: Record<string, MessageEntry> = {
  'watchFix.checks.unchanged': (v) =>
    `PR #${v?.['pr'] ?? ''} · ${v?.['count'] ?? 0} ${ruPlural(v?.['count'], 'проверка', 'проверки', 'проверок')} без изменений`,
  'watchFix.checks.expand': 'Развернуть проверки без изменений',
  'watchFix.checks.collapse': 'Свернуть проверки без изменений',
};

export const WATCH_FIX_CHECK_MESSAGES_AR: Record<string, MessageEntry> = {
  'watchFix.checks.unchanged': (v) =>
    `PR #${v?.['pr'] ?? ''} · ${arPlural(
      v?.['count'],
      '0 فحوصات',
      'فحص واحد',
      'فحصان',
      `${v?.['count'] ?? 0} فحوصات`,
      `${v?.['count'] ?? 0} فحصًا`,
      `${v?.['count'] ?? 0} فحص`,
    )} دون تغيير`,
  'watchFix.checks.expand': 'توسيع فحوصات المراقبة دون تغيير',
  'watchFix.checks.collapse': 'طي فحوصات المراقبة دون تغيير',
};
