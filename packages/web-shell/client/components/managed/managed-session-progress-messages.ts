/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useI18n, type WebShellLanguage } from '../../i18n';

const MESSAGES: Record<WebShellLanguage, string> = {
  en: 'Waiting for workspace access',
  'zh-CN': '工作区正忙，等待可用',
  'zh-TW': '工作區忙碌中，等待可用',
  ru: 'Ожидание доступа к рабочей области',
  ar: 'في انتظار توفر مساحة العمل',
  ja: 'ワークスペースの空き待ち',
};

export function useManagedSessionProgressWaitText(): string {
  return MESSAGES[useI18n().language];
}
