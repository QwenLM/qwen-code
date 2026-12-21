/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WebShellLanguage } from '../../i18n-language';
import type { AutofixPrCommandAction } from './autofix-pr-command';

export interface AutofixPrCommandMessages {
  actions: Record<AutofixPrCommandAction, string>;
  showRaw: string;
  hideRaw: string;
}

const en: AutofixPrCommandMessages = {
  actions: {
    start: 'Watch and fix',
    resume: 'Resume watch',
    stop: 'Stop watch',
    status: 'Check watch status',
  },
  showRaw: 'Show original command',
  hideRaw: 'Hide original command',
};

export const autofixPrCommandMessages = {
  en,
  'zh-CN': {
    actions: {
      start: '监视并修复',
      resume: '恢复监视',
      stop: '停止监视',
      status: '查看监视状态',
    },
    showRaw: '显示原始命令',
    hideRaw: '收起原始命令',
  },
  'zh-TW': {
    actions: {
      start: '監視並修復',
      resume: '恢復監視',
      stop: '停止監視',
      status: '查看監視狀態',
    },
    showRaw: '顯示原始命令',
    hideRaw: '收起原始命令',
  },
  ru: {
    actions: {
      start: 'Наблюдать и исправлять',
      resume: 'Возобновить наблюдение',
      stop: 'Остановить наблюдение',
      status: 'Проверить наблюдение',
    },
    showRaw: 'Показать исходную команду',
    hideRaw: 'Скрыть исходную команду',
  },
  ar: {
    actions: {
      start: 'المراقبة والإصلاح',
      resume: 'استئناف المراقبة',
      stop: 'إيقاف المراقبة',
      status: 'التحقق من حالة المراقبة',
    },
    showRaw: 'عرض الأمر الأصلي',
    hideRaw: 'إخفاء الأمر الأصلي',
  },
} satisfies Record<WebShellLanguage, AutofixPrCommandMessages>;
