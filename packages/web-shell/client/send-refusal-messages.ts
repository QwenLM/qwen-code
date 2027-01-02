/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WebShellLanguage } from './i18n';

export type SendRefusalKey =
  | 'commandCase'
  | 'managedNewOnly'
  | 'managedInvalid'
  | 'managedUnavailable';

// Interactive-only: the export transcript must not carry these, so they stay
// out of the shared i18n catalog that the document entry inlines.
const MESSAGES: Record<WebShellLanguage, Record<SendRefusalKey, string>> = {
  en: {
    managedUnavailable: 'No Managed workspace can start a session.',
    commandCase: 'Use lowercase /send.',
    managedNewOnly:
      'Start a new Managed session without --daemon or --session-id.',
    managedInvalid: 'Use lowercase managed:<workspaceId>.',
  },
  'zh-CN': {
    managedUnavailable: '没有可新建会话的匹配托管工作区。',
    commandCase: '请使用小写的 /send。',
    managedNewOnly: '请从本地会话新建托管会话，去掉 --daemon 和 --session-id。',
    managedInvalid: '请使用有效的小写 managed:<workspaceId> 选择符。',
  },
  'zh-TW': {
    managedUnavailable: '沒有符合條件且可建立工作階段的託管工作區。',
    commandCase: '請使用小寫的 /send。',
    managedNewOnly:
      '請從本機工作階段建立新的託管工作階段，移除 --daemon 和 --session-id。',
    managedInvalid: '請使用有效的小寫 managed:<workspaceId> 選擇符。',
  },
  ja: {
    managedUnavailable:
      'セッションを開始できる管理対象ワークスペースが見つかりません。',
    commandCase: '小文字の /send を使用してください。',
    managedNewOnly:
      'ローカルセッションから --daemon と --session-id を指定せずに新しい管理対象セッションを開始してください。',
    managedInvalid:
      '有効な小文字の managed:<workspaceId> セレクターを使用してください。',
  },
  ru: {
    managedUnavailable:
      'Нет подходящих управляемых рабочих областей для запуска сеанса.',
    commandCase: 'Введите /send строчными буквами.',
    managedNewOnly:
      'Начните новый управляемый сеанс из локального сеанса без параметров --daemon и --session-id.',
    managedInvalid:
      'Используйте допустимый селектор managed:<workspaceId> в нижнем регистре.',
  },
  ar: {
    managedUnavailable: 'لا توجد مساحة عمل مُدارة مطابقة يمكن بدء جلسة فيها.',
    commandCase: 'استخدم ‎/send بأحرف صغيرة.',
    managedNewOnly:
      'ابدأ جلسة مُدارة جديدة من جلسة محلية من دون ‎--daemon أو ‎--session-id.',
    managedInvalid: 'استخدم محدد managed:<workspaceId> صالحًا بأحرف صغيرة.',
  },
};

export function sendRefusal(
  language: WebShellLanguage,
  key: SendRefusalKey,
): string {
  return MESSAGES[language][key];
}
