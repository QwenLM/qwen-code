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

const WAITED: Record<WebShellLanguage, (seconds: number) => string> = {
  en: (s) => `Waited ${s}s`,
  'zh-CN': (s) => `已等待 ${s} 秒`,
  'zh-TW': (s) => `已等待 ${s} 秒`,
  ru: (s) => `Ожидание: ${s} с`,
  ar: (s) => `وقت الانتظار: ${s} ث`,
  ja: (s) => `待機時間: ${s} 秒`,
};

export function useManagedSessionProgressWaitText() {
  const { language } = useI18n();
  return { label: MESSAGES[language], waited: WAITED[language] };
}
