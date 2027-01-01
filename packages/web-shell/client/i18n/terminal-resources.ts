/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import type { WebShellLanguage } from '../i18n-language';

export const terminalResources = {
  en: {
    manage: 'Manage terminals',
    saved: 'Saved tabs shown',
    current: 'Current session',
    note: 'Running count unknown. Opening a tab may start a shell. To close a tab in another session, open it there first.',
    limit:
      'Concurrent terminal limit reached. Close an unused terminal and retry.',
    busy: 'Retrying. The connection may have dropped, a terminal may be starting, or the concurrent terminal limit may have been reached.',
    partial: 'Some sessions are not shown.',
    empty: 'No saved terminal tabs to show.',
  },
  'zh-CN': {
    manage: '管理终端',
    saved: '列出的已保存标签',
    current: '当前会话',
    note: '实际运行数未知。打开标签可能启动 Shell。要关闭其他会话的标签，请先跳转到该会话。',
    limit: '终端并发已达上限。请关闭不用的终端后重试。',
    busy: '正在重试。可能是连接中断、终端正在创建或已达到并发上限。',
    partial: '部分会话未显示。',
    empty: '没有可显示的已保存终端标签。',
  },
  'zh-TW': {
    manage: '管理終端',
    saved: '列出的已儲存分頁',
    current: '目前工作階段',
    note: '實際執行數未知。開啟分頁可能啟動 Shell。要關閉其他工作階段的分頁，請先前往該工作階段。',
    limit: '終端已達並行上限。請關閉不用的終端後重試。',
    busy: '正在重試。可能是連線中斷、終端正在建立或已達並行上限。',
    partial: '部分工作階段未顯示。',
    empty: '沒有可顯示的已儲存終端分頁。',
  },
  ja: {
    manage: 'ターミナルを管理',
    saved: '表示中の保存済みタブ',
    current: '現在のセッション',
    note: '実行数は不明です。開くとシェルが起動する場合があります。他のセッションのタブは移動してから閉じてください。',
    limit:
      'ターミナルの同時実行上限です。不要なものを閉じて再試行してください。',
    busy: '再試行中。接続が切れたか、ターミナルの作成中か、同時実行上限に達した可能性があります。',
    partial: '一部のセッションは表示されていません。',
    empty: '表示できる保存済みターミナルタブはありません。',
  },
  ru: {
    manage: 'Управление терминалами',
    saved: 'Показано сохранённых вкладок',
    current: 'Текущий сеанс',
    note: 'Число запущенных терминалов неизвестно. Открытие может запустить оболочку. Для закрытия вкладки другого сеанса сначала перейдите в него.',
    limit:
      'Достигнут лимит одновременных терминалов. Закройте ненужный терминал и повторите попытку.',
    busy: 'Повтор подключения. Возможно, связь прервана, терминал создаётся или достигнут лимит одновременных терминалов.',
    partial: 'Показаны не все сеансы.',
    empty: 'Нет сохранённых вкладок терминалов для показа.',
  },
  ar: {
    manage: 'إدارة الطرفيات',
    saved: 'علامات التبويب المحفوظة المعروضة',
    current: 'الجلسة الحالية',
    note: 'عدد الطرفيات قيد التشغيل غير معروف. قد يؤدي الفتح إلى بدء صدفة. لإغلاق علامة تبويب في جلسة أخرى، انتقل إليها أولاً.',
    limit:
      'تم بلوغ حد الطرفيات المتزامنة. أغلق طرفية غير مستخدمة وأعد المحاولة.',
    busy: 'جارٍ إعادة المحاولة. ربما انقطع الاتصال أو يجري إنشاء الطرفية أو تم بلوغ حد الطرفيات المتزامنة.',
    partial: 'بعض الجلسات غير معروضة.',
    empty: 'لا توجد علامات تبويب طرفيات محفوظة للعرض.',
  },
} satisfies Record<WebShellLanguage, Record<string, string>>;
