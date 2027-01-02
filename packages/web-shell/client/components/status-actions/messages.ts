/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WebShellLanguage } from '../../i18n-language';
import type { StatusAction, StatusDraftKind } from './actions';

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
const ja = {
  title: 'セッションのステータスから',
  dismiss: 'ステータスの提案を閉じる',
  review: '未解決のレビューを表示',
  checks: '失敗しているチェックを表示',
  conflict: 'マージの競合を表示',
  git: 'ローカルの競合を表示',
  failed: '失敗したサブタスクを表示',
  draft: '下書きを挿入: 結果を要約',
  integration: '下書きを挿入: 統合を確認',
  analyze: '下書きを挿入: 失敗したサブタスクを分析',
  retry: '下書きを挿入: 失敗したサブタスクを再試行',
  prompt: '完了したサブタスクを要約し、残っている問題を指摘してください。',
  integrationPrompt:
    '完了したこれらのサブタスクがどのように組み合わさるかを確認してください: コミットや変更が存在すると仮定せずに、実際の出力と現在のリポジトリの状態を検証し、競合、重複した作業、検証の漏れ、未解決の疑問点を特定して、まだ行う必要があることを報告してください。ファイルの変更や再試行の実行はまだ行わないでください。',
  analyzePrompt:
    '一部のサブタスクは失敗し、他のサブタスクは完了しました。読み取りのみ: コミットや変更が存在すると仮定せずに、失敗したサブタスクの実際の失敗内容と現在の状態を調査し、考えられる原因を説明し、どれが安全に再試行できるかを述べてください。まだファイルの変更や再試行は行わないでください。',
  retryPrompt:
    '各失敗の原因と現在の状態を確認したうえで、以下に示す失敗したサブタスクのみを再試行してください。以前の試行でコミットや変更が作成されたとは仮定せず、完了済みのサブタスクは再実行しないでください。',
  completedList: '完了したサブタスク:',
  failedList: '失敗したサブタスク:',
};

type StatusMessages = typeof en;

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
    integration: '填入集成检查草稿',
    analyze: '填入失败子任务分析草稿',
    retry: '填入失败子任务重试草稿',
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
    git: '查看本機分支衝突',
    failed: '查看失敗的子任務',
    draft: '填入子任務彙整草稿',
    integration: '填入整合檢查草稿',
    analyze: '填入失敗子任務分析草稿',
    retry: '填入失敗子任務重試草稿',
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

  ja,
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

const draftLeadKeys: Record<StatusDraftKind, keyof StatusMessages> = {
  draft: 'prompt',
  integration: 'integrationPrompt',
  analyze: 'analyzePrompt',
  retry: 'retryPrompt',
};

export function statusPrompt(
  text: StatusMessages,
  action: Pick<StatusAction, 'completedTasks' | 'failedTasks'> & {
    kind: StatusDraftKind;
  },
): string {
  const lines = [text[draftLeadKeys[action.kind]]];
  if (action.kind !== 'draft') {
    appendTaskList(lines, text.completedList, action.completedTasks);
    appendTaskList(lines, text.failedList, action.failedTasks);
  } else if ((action.completedTasks?.length ?? 0) > 1) {
    appendTaskList(lines, text.completedList, action.completedTasks);
  }
  return lines.join('\n');
}
