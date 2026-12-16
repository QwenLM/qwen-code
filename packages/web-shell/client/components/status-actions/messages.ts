/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WebShellLanguage } from '../../i18n-language';
import type { StatusAction } from './actions';

const en = {
  title: 'From session status',
  dismiss: 'Dismiss status suggestions',
  review: 'View unresolved reviews',
  checks: 'View failing checks',
  conflict: 'View merge conflict',
  git: 'View local conflicts',
  failed: 'View failed subtasks',
  draft: 'Insert draft: summarize results',
  integration: 'Insert draft: check integration',
  analyze: 'Insert draft: analyze failed subtasks',
  retry: 'Insert draft: retry failed subtasks',
  prompt: 'Summarize the completed subtasks and flag any remaining issues.',
  integrationPrompt:
    'Check how these completed subtasks fit together: verify their actual outputs and current repository state without assuming any commits or changes exist, identify conflicts, duplicated work, missing verification, or open questions, and report what still needs to be done. Do not modify files or run retries yet.',
  analyzePrompt:
    'Some subtasks failed while others completed. Read only: inspect the failed subtasks’ actual failures and current state without assuming any commits or changes exist, explain likely causes, and say which ones are safe to retry. Do not modify files or retry yet.',
  retryPrompt:
    'Retry only the failed subtasks listed below after confirming each failure cause and current state. Do not assume earlier attempts created commits or changes, and do not rerun the completed subtasks.',
  completedList: 'Completed subtasks:',
  failedList: 'Failed subtasks:',
};

type StatusMessages = typeof en;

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
    integration: '填入草稿：检查集成',
    analyze: '填入草稿：分析失败子任务',
    retry: '填入草稿：重试失败子任务',
    prompt: '汇总已完成的子任务结果，指出尚未解决的问题。',
    integrationPrompt:
      '检查这些已完成子任务的集成情况：在不假定已存在提交或改动的前提下核实各自实际产出与当前仓库状态，指出冲突、重复工作、缺失的验证或待确认问题，并说明还需要做什么。此轮不要修改文件或执行重试。',
    analyzePrompt:
      '部分子任务失败，其他子任务已完成。仅做只读分析：在不假定已存在提交或改动的前提下检查失败子任务的实际失败原因与当前状态，说明可能原因并指出哪些可以安全重试。此轮不要修改文件或重试。',
    retryPrompt:
      '在确认每个失败原因与当前状态后，只重试下面列出的失败子任务。不要假定之前的尝试已经产生提交或改动，也不要重新运行已完成的子任务。',
    completedList: '已完成的子任务：',
    failedList: '失败的子任务：',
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
    integration: '填入草稿：檢查整合',
    analyze: '填入草稿：分析失敗子任務',
    retry: '填入草稿：重試失敗子任務',
    prompt: '彙整已完成的子任務結果，指出尚未解決的問題。',
    integrationPrompt:
      '檢查這些已完成子任務的整合情況：在不假定已存在提交或變更的前提下核實各自實際產出與目前儲存庫狀態，指出衝突、重複工作、缺少的驗證或待確認問題，並說明還需要做什麼。此輪不要修改檔案或執行重試。',
    analyzePrompt:
      '部分子任務失敗，其他子任務已完成。僅做唯讀分析：在不假定已存在提交或變更的前提下檢查失敗子任務的實際失敗原因與目前狀態，說明可能原因並指出哪些可以安全重試。此輪不要修改檔案或重試。',
    retryPrompt:
      '確認每個失敗原因與目前狀態後，只重試下方列出的失敗子任務。不要假定先前的嘗試已經產生提交或變更，也不要重新執行已完成的子任務。',
    completedList: '已完成的子任務：',
    failedList: '失敗的子任務：',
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
    integration: 'Вставить черновик: проверить интеграцию',
    analyze: 'Вставить черновик: разобрать неудачные подзадачи',
    retry: 'Вставить черновик: повторить неудачные подзадачи',
    prompt: 'Подведи итоги выполненных подзадач и укажи оставшиеся проблемы.',
    integrationPrompt:
      'Проверь, как эти выполненные подзадачи сочетаются друг с другом: проверь их фактический результат и текущее состояние репозитория, не предполагая наличия коммитов или изменений, найди конфликты, дублирование, недостающую проверку и открытые вопросы и укажи, что ещё нужно сделать. На этом шаге не меняй файлы и не запускай повторные попытки.',
    analyzePrompt:
      'Часть подзадач завершилась ошибкой, остальные выполнены. Только чтение: изучи фактические причины сбоев и текущее состояние неудачных подзадач, не предполагая наличия коммитов или изменений, объясни вероятные причины и укажи, какие из них безопасно повторить. На этом шаге не меняй файлы и не запускай повторные попытки.',
    retryPrompt:
      'Повтори только перечисленные ниже неудачные подзадачи после проверки причины сбоя и текущего состояния. Не предполагай, что предыдущие попытки создали коммиты или изменения, и не запускай заново выполненные подзадачи.',
    completedList: 'Выполненные подзадачи:',
    failedList: 'Неудачные подзадачи:',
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
    integration: 'إدراج مسودة: فحص التكامل',
    analyze: 'إدراج مسودة: تحليل المهام الفرعية الفاشلة',
    retry: 'إدراج مسودة: إعادة محاولة المهام الفرعية الفاشلة',
    prompt: 'لخّص نتائج المهام الفرعية المكتملة وحدّد المشكلات المتبقية.',
    integrationPrompt:
      'افحص كيفية تكامل هذه المهام الفرعية المكتملة: تحقق من مخرجاتها الفعلية وحالة المستودع الحالية دون افتراض وجود التزامات أو تغييرات، وحدد التعارضات أو العمل المكرر أو التحقق الناقص أو الأسئلة المفتوحة، واذكر ما بقي مطلوبًا. لا تعدّل الملفات ولا تُعد المحاولات في هذه الخطوة.',
    analyzePrompt:
      'فشلت بعض المهام الفرعية بينما اكتملت أخرى. للقراءة فقط: افحص أسباب فشل المهام الفرعية الفاشلة وحالتها الحالية دون افتراض وجود التزامات أو تغييرات، واشرح الأسباب المحتملة وحدد أيها آمن لإعادة المحاولة. لا تعدّل الملفات ولا تُعد المحاولات في هذه الخطوة.',
    retryPrompt:
      'أعد محاولة المهام الفرعية الفاشلة المذكورة أدناه فقط بعد التحقق من سبب كل فشل وحالته الحالية. لا تفترض أن المحاولات السابقة أنشأت التزامات أو تغييرات، ولا تُعد تشغيل المهام الفرعية المكتملة.',
    completedList: 'المهام الفرعية المكتملة:',
    failedList: 'المهام الفرعية الفاشلة:',
  },
} satisfies Record<WebShellLanguage, StatusMessages>;

function appendTaskList(
  lines: string[],
  heading: string,
  tasks: readonly string[] | undefined,
) {
  if (!tasks?.length) return;
  lines.push(heading);
  for (const task of tasks) lines.push(`- ${task}`);
}

export function statusPrompt(
  text: StatusMessages,
  action: Pick<StatusAction, 'kind' | 'completedTasks' | 'failedTasks'>,
): string {
  if (action.kind === 'draft') {
    const lines = [text.prompt];
    if ((action.completedTasks?.length ?? 0) > 1) {
      appendTaskList(lines, text.completedList, action.completedTasks);
    }
    return lines.join('\n');
  }
  const lead =
    action.kind === 'integration'
      ? text.integrationPrompt
      : action.kind === 'analyze'
        ? text.analyzePrompt
        : action.kind === 'retry'
          ? text.retryPrompt
          : undefined;
  if (!lead) return '';
  const lines = [lead];
  appendTaskList(lines, text.completedList, action.completedTasks);
  appendTaskList(lines, text.failedList, action.failedTasks);
  return lines.join('\n');
}
