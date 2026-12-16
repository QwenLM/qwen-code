/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WebShellLanguage } from '../../i18n-language';

const en = {
  title: 'From session status',
  dismiss: 'Dismiss status suggestions',
  review: 'View unresolved reviews',
  checks: 'View failing checks',
  conflict: 'View merge conflict',
  git: 'View local conflicts',
  failed: 'View failed subtasks',
  draft: 'Insert draft: summarize results',
  draftShellRefused: 'Draft kept — exit shell mode to insert it',
  draftRefused: 'Draft kept — it could not be inserted',
  prompt: 'Summarize the completed subtasks and flag any remaining issues.',
};

export const statusMessages = {
  en,
  'zh-CN': {
    title: '来自会话状态',
    dismiss: '关闭状态建议',
    review: '查看未解决的评审',
    checks: '查看失败的检查',
    conflict: '查看合并冲突',
    git: '查看本地冲突',
    failed: '查看失败的子任务',
    draft: '填入草稿：汇总结果',
    draftShellRefused: '已保留草稿——请退出 shell 模式后再填入',
    draftRefused: '已保留草稿——无法填入',
    prompt: '汇总已完成的子任务结果，指出尚未解决的问题。',
  },
  'zh-TW': {
    title: '來自工作階段狀態',
    dismiss: '關閉狀態建議',
    review: '查看未解決的審查',
    checks: '查看失敗的檢查',
    conflict: '查看合併衝突',
    git: '查看本機衝突',
    failed: '查看失敗的子任務',
    draft: '填入草稿：彙整結果',
    draftShellRefused: '已保留草稿——請結束 shell 模式後再填入',
    draftRefused: '已保留草稿——無法填入',
    prompt: '彙整已完成的子任務結果，指出尚未解決的問題。',
  },
  ru: {
    title: 'По состоянию сеанса',
    dismiss: 'Скрыть подсказки по состоянию',
    review: 'Открыть нерешённые замечания',
    checks: 'Открыть неудачные проверки',
    conflict: 'Посмотреть конфликт слияния',
    git: 'Посмотреть локальные конфликты',
    failed: 'Открыть неудачные подзадачи',
    draft: 'Вставить черновик: подвести итоги',
    draftShellRefused:
      'Черновик сохранён — выйдите из режима shell, чтобы вставить его',
    draftRefused: 'Черновик сохранён — вставить его не удалось',
    prompt: 'Подведи итоги выполненных подзадач и укажи оставшиеся проблемы.',
  },
  ar: {
    title: 'من حالة الجلسة',
    dismiss: 'إخفاء اقتراحات الحالة',
    review: 'عرض المراجعات غير المحسومة',
    checks: 'عرض الفحوصات الفاشلة',
    conflict: 'عرض تعارض الدمج',
    git: 'عرض التعارضات المحلية',
    failed: 'عرض المهام الفرعية الفاشلة',
    draft: 'إدراج مسودة: تلخيص النتائج',
    draftShellRefused: 'تم الاحتفاظ بالمسودة — اخرج من وضع shell لإدراجها',
    draftRefused: 'تم الاحتفاظ بالمسودة — تعذّر إدراجها',
    prompt: 'لخّص نتائج المهام الفرعية المكتملة وحدّد المشكلات المتبقية.',
  },
} satisfies Record<WebShellLanguage, typeof en>;
