/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WebShellLanguage } from '../../i18n-language';
import type { PrSuggestionKind } from '../../utils/pr-suggestions';

export interface PrMessages {
  labels: Record<PrSuggestionKind, string>;
  check: string;
  push: string;
  read: string;
  all: string;
  deep: string;
  stripLabel: string;
  moreActions: string;
  previewAndEdit: string;
  dismiss: string;
  refresh: string;
  refreshing: string;
  stale: string;
  signals: {
    conflict: string;
    ciFailed: string;
    ciFailedCount: string;
    changesRequested: string;
    unresolvedReviewOne: string;
    unresolvedReviews: string;
    newComment: string;
  };
}

export const prMessages: Record<WebShellLanguage, PrMessages> = {
  en: {
    labels: {
      conflict: 'Resolve conflicts & push',
      ci: 'Fix CI & push',
      review: 'Fix review issues & push',
      changes: 'Apply requests & push',
      comment: 'Analyze new comments',
      all: 'Fix all & push',
      analyze: 'Summarize issues',
      deep: 'Fix, deep-check & push',
    },
    check: 'Check the current state and head branch of',
    push: 'Commit and push necessary changes to that branch only after verification passes. Do not merge the PR or post comments.',
    read: 'Read only: make no local or remote changes.',
    all: 'Address conflicts, failing CI on the current head, unresolved reviews, requested changes and actionable comments.',
    deep: 'Repeat open-ended and adversarial audits until findings are fixed. Verify in a real local environment.',
    stripLabel: 'PR status actions',
    moreActions: 'More PR actions',
    previewAndEdit: 'Preview and edit',
    dismiss: 'Dismiss for now',
    refresh: 'Refresh',
    refreshing: 'Refreshing PR status',
    stale: 'Stale',
    signals: {
      conflict: 'Merge conflict',
      ciFailed: 'CI failed',
      ciFailedCount: 'CI failed ({count})',
      changesRequested: 'Changes requested',
      unresolvedReviewOne: '1 unresolved review',
      unresolvedReviews: '{count} unresolved reviews',
      newComment: 'New comment',
    },
  },
  'zh-CN': {
    labels: {
      conflict: '解决冲突并推送',
      ci: '修复 CI 并推送',
      review: '处理未解决的评审并推送',
      changes: '处理修改请求并推送',
      comment: '分析新评论',
      all: '全部处理并推送',
      analyze: '汇总问题',
      deep: '全部处理、深度验证并推送',
    },
    check: '核实以下 PR 的当前状态和源分支：',
    push: '验证通过后再提交必要的更改并推送到该源分支。不要合并 PR 或发表评论。',
    read: '仅限只读，不做任何本地或远程更改。',
    all: '处理冲突、当前 head 的 CI 报错、未解决的评审意见、修改请求和需要处理的评论。',
    deep: '进行多轮无方向审计和对抗审计，修复发现的问题直至收敛，再在本地真实环境中验证。',
    stripLabel: 'PR 状态操作',
    moreActions: '更多 PR 操作',
    previewAndEdit: '预览并编辑',
    dismiss: '忽略本次',
    refresh: '刷新',
    refreshing: '正在刷新 PR 状态',
    stale: '数据滞后',
    signals: {
      conflict: '合并冲突',
      ciFailed: 'CI 失败',
      ciFailedCount: 'CI 失败 ({count})',
      changesRequested: '修改请求',
      unresolvedReviewOne: '1 条未解决评审',
      unresolvedReviews: '{count} 条未解决评审',
      newComment: '新评论',
    },
  },
  'zh-TW': {
    labels: {
      conflict: '解決衝突並推送',
      ci: '修復 CI 並推送',
      review: '處理未解決的審查並推送',
      changes: '處理修改要求並推送',
      comment: '分析新留言',
      all: '全部處理並推送',
      analyze: '彙整問題',
      deep: '全部處理、深入驗證並推送',
    },
    check: '確認以下 PR 的目前狀態和來源分支：',
    push: '驗證通過後再提交必要的變更並推送至該來源分支。不要合併 PR 或發表留言。',
    read: '僅限唯讀，不做任何本機或遠端變更。',
    all: '處理衝突、目前 head 的 CI 失敗、未解決的審查意見、修改要求和需要處理的留言。',
    deep: '進行多輪不預設方向的稽核與對抗性稽核，修復問題直到收斂，再於本機真實環境中驗證。',
    stripLabel: 'PR 狀態操作',
    moreActions: '更多 PR 操作',
    previewAndEdit: '預覽並編輯',
    dismiss: '忽略本次',
    refresh: '重新整理',
    refreshing: '正在重新整理 PR 狀態',
    stale: '資料落後',
    signals: {
      conflict: '合併衝突',
      ciFailed: 'CI 失敗',
      ciFailedCount: 'CI 失敗 ({count})',
      changesRequested: '修改要求',
      unresolvedReviewOne: '1 則未解決審查',
      unresolvedReviews: '{count} 則未解決審查',
      newComment: '新留言',
    },
  },
  ru: {
    labels: {
      conflict: 'Решить конфликты и запушить',
      ci: 'Исправить CI и запушить',
      review: 'Учесть ревью и запушить',
      changes: 'Внести правки и запушить',
      comment: 'Разобрать новые комментарии',
      all: 'Исправить всё и запушить',
      analyze: 'Сводка проблем',
      deep: 'Исправить, тщательно проверить и запушить',
    },
    check: 'Проверь текущее состояние и исходную ветку PR',
    push: 'Только после успешной проверки закоммить необходимые изменения и отправь их в исходную ветку. Не вливай PR и не публикуй комментарии.',
    read: 'Только чтение: ничего не меняй локально или удалённо.',
    all: 'Устрани конфликты, сбои CI на текущем HEAD, открытые замечания ревью, запросы на изменения и комментарии, требующие действий.',
    deep: 'Повторяй открытый и состязательный аудит до устранения замечаний. Проверь в реальной локальной среде.',
    stripLabel: 'Действия по статусу PR',
    moreActions: 'Другие действия по PR',
    previewAndEdit: 'Просмотр и редактирование',
    dismiss: 'Скрыть пока',
    refresh: 'Обновить',
    refreshing: 'Обновление статуса PR',
    stale: 'Устарело',
    signals: {
      conflict: 'Конфликт слияния',
      ciFailed: 'Сбой CI',
      ciFailedCount: 'Сбой CI ({count})',
      changesRequested: 'Запрошены правки',
      unresolvedReviewOne: '1 открытое замечание',
      unresolvedReviews: 'Открытые замечания ({count})',
      newComment: 'Новый комментарий',
    },
  },
  ar: {
    labels: {
      conflict: 'حل التعارضات والدفع',
      ci: 'إصلاح CI والدفع',
      review: 'معالجة الملاحظات والدفع',
      changes: 'تطبيق التعديلات والدفع',
      comment: 'تحليل التعليقات الجديدة',
      all: 'إصلاح الكل والدفع',
      analyze: 'ملخص المشاكل',
      deep: 'إصلاح الكل والتحقق المعمّق والدفع',
    },
    check: 'تحقق من الحالة الحالية والفرع المصدر لطلب السحب',
    push: 'بعد نجاح التحقق فقط، ثبّت التغييرات اللازمة وادفعها إلى الفرع المصدر. لا تدمج طلب السحب ولا تنشر تعليقات.',
    read: 'للقراءة فقط، لا تُجرِ أي تغييرات محلية أو عن بُعد.',
    all: 'عالج التعارضات وإخفاقات CI على HEAD الحالي وملاحظات المراجعة العالقة وطلبات التعديل والتعليقات التي تتطلب إجراءً.',
    deep: 'أجرِ مراجعات مفتوحة وتنافسية حتى تُحل المشاكل. تحقّق في بيئة محلية حقيقية.',
    stripLabel: 'إجراءات حالة طلب السحب',
    moreActions: 'مزيد من إجراءات طلب السحب',
    previewAndEdit: 'معاينة وتعديل',
    dismiss: 'تجاهل هذه المرة',
    refresh: 'تحديث',
    refreshing: 'جارٍ تحديث حالة طلب السحب',
    stale: 'بيانات قديمة',
    signals: {
      conflict: 'تعارض دمج',
      ciFailed: 'فشل CI',
      ciFailedCount: 'فشل CI ({count})',
      changesRequested: 'مطلوب تعديلات',
      unresolvedReviewOne: 'ملاحظة مراجعة واحدة عالقة',
      unresolvedReviews: '{count} ملاحظات مراجعة عالقة',
      newComment: 'تعليق جديد',
    },
  },
};

export function prPrompt(
  text: PrMessages,
  kind: PrSuggestionKind,
  url: string,
) {
  const readOnly = kind === 'comment' || kind === 'analyze';
  return [
    text.labels[kind],
    `${text.check} ${url}`,
    kind === 'all' || kind === 'deep' ? text.all : '',
    kind === 'deep' ? text.deep : '',
    readOnly ? text.read : text.push,
  ]
    .filter(Boolean)
    .join('\n');
}
