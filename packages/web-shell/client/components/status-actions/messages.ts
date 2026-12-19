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
  prompt: 'Summarize the completed subtasks and flag any remaining issues.',
};

export const statusMessages = {
  en,
  'zh-CN': {
    title: '来自会话状态',
    dismiss: '关闭状态建议',
    review: '查看待处理评审',
    checks: '查看失败的检查',
    conflict: '查看合并冲突',
    git: '查看本地分支冲突',
    failed: '查看失败的子任务',
    draft: '填入子任务汇总草稿',
    prompt: '汇总已完成的子任务结果，指出尚未解决的问题。',
  },
  'zh-TW': {
    title: '來自工作階段狀態',
    dismiss: '關閉狀態建議',
    review: '查看未解決的審查',
    checks: '查看失敗的檢查',
    conflict: '查看合併衝突',
    git: '查看本機分支衝突',
    failed: '查看失敗的子任務',
    draft: '填入子任務彙整草稿',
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
    prompt: 'لخّص نتائج المهام الفرعية المكتملة وحدّد المشكلات المتبقية.',
  },
} satisfies Record<WebShellLanguage, typeof en>;
