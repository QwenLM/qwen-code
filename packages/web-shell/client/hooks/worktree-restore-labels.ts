/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WorktreeRestoreProgress } from '@qwen-code/sdk/daemon';
import type { WebShellLanguage } from '../i18n-language.js';

export const restoreLabels: Record<
  Exclude<WorktreeRestoreProgress['stage'], 'preparing'>,
  Record<WebShellLanguage, string>
> = {
  checkout: {
    en: 'Creating worktree…',
    'zh-CN': '正在创建工作树…',
    'zh-TW': '正在建立工作樹…',
    ja: '作業ツリーを作成中…',
    ru: 'Создание рабочего дерева…',
    ar: 'جارٍ إنشاء شجرة العمل…',
  },
  scanning: {
    en: 'Checking snapshot…',
    'zh-CN': '正在检查快照…',
    'zh-TW': '正在檢查快照…',
    ja: 'スナップショットを確認中…',
    ru: 'Проверка снимка…',
    ar: 'جارٍ فحص اللقطة…',
  },
  extracting: {
    en: 'Extracting snapshot…',
    'zh-CN': '正在解压快照…',
    'zh-TW': '正在解壓縮快照…',
    ja: 'スナップショットを展開中…',
    ru: 'Распаковка снимка…',
    ar: 'جارٍ استخراج اللقطة…',
  },
  links: {
    en: 'Restoring links…',
    'zh-CN': '正在恢复链接…',
    'zh-TW': '正在還原連結…',
    ja: 'リンクを復元中…',
    ru: 'Восстановление ссылок…',
    ar: 'جارٍ استعادة الروابط…',
  },
  verifying: {
    en: 'Verifying restored files…',
    'zh-CN': '正在校验已恢复的文件…',
    'zh-TW': '正在驗證已還原的檔案…',
    ja: '復元したファイルを検証中…',
    ru: 'Проверка восстановленных файлов…',
    ar: 'جارٍ التحقق من الملفات المستعادة…',
  },
  loading: {
    en: 'Opening session…',
    'zh-CN': '正在打开会话…',
    'zh-TW': '正在開啟工作階段…',
    ja: 'セッションを開いています…',
    ru: 'Открытие сеанса…',
    ar: 'جارٍ فتح الجلسة…',
  },
};
