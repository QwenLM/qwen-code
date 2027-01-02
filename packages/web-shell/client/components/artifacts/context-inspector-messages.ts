/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WebShellLanguage } from '../../i18n';

interface InspectorMessageCopy {
  inspect: string;
  skillTool: string;
  preview: string;
  truncated: string;
  unavailable: string;
  formats: { markdown: string; json: string; text: string };
}

export const inspectorMessages: Record<WebShellLanguage, InspectorMessageCopy> =
  {
    en: {
      inspect: 'Inspect',
      skillTool: 'Skill tool',
      preview: 'Current session context · Read only',
      truncated: 'Truncated (bytes shown / total)',
      unavailable: 'Item unavailable. Refresh to try again.',
      formats: { markdown: 'Markdown', json: 'JSON', text: 'Text' },
    },
    'zh-CN': {
      inspect: '查看',
      skillTool: 'Skill 工具',
      preview: '当前会话上下文只读预览',
      truncated: '已截断（显示字节数 / 总字节数）',
      unavailable: '该条目不可用，请刷新后重试。',
      formats: { markdown: 'Markdown', json: 'JSON', text: '文本' },
    },
    'zh-TW': {
      inspect: '檢視',
      skillTool: 'Skill 工具',
      preview: '目前工作階段上下文唯讀預覽',
      truncated: '已截斷（顯示位元組數 / 總位元組數）',
      unavailable: '此項目無法使用，請重新整理後再試。',
      formats: { markdown: 'Markdown', json: 'JSON', text: '文字' },
    },
    ru: {
      inspect: 'Просмотр',
      skillTool: 'Инструмент Skill',
      preview: 'Контекст текущего сеанса · Только чтение',
      truncated: 'Обрезано (байт показано / всего)',
      unavailable: 'Элемент недоступен. Обновите и повторите попытку.',
      formats: { markdown: 'Markdown', json: 'JSON', text: 'Текст' },
    },
    ar: {
      inspect: 'عرض',
      skillTool: 'أداة المهارات',
      preview: 'سياق الجلسة الحالية · للقراءة فقط',
      truncated: 'تم الاقتطاع (البايتات المعروضة / الإجمالي)',
      unavailable: 'العنصر غير متاح. حدّث وحاول مرة أخرى.',
      formats: { markdown: 'Markdown', json: 'JSON', text: 'نص' },
    },
    ja: {
      inspect: '表示',
      skillTool: 'Skill ツール',
      preview: '現在のセッションのコンテキスト · 読み取り専用',
      truncated: '省略されました（表示バイト数 / 合計）',
      unavailable: '項目を利用できません。更新して再試行してください。',
      formats: { markdown: 'マークダウン', json: 'JSON', text: 'テキスト' },
    },
  };
