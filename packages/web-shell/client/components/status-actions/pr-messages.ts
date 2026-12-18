/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WebShellLanguage } from '../../i18n-language';
import type { PrAttentionState } from '../../utils/prAttention';
import type { PrSuggestionKind } from '../../utils/pr-suggestions';

interface PrAttentionSummaryMessages {
  conflict: string;
  ciFailed: string;
  ciFailedCount: (count: number) => string;
  ciRunning: string;
  changesRequested: string;
  unresolvedReviews: (count: number, truncated?: boolean) => string;
  newComment: string;
}

export interface PrMessages {
  labels: Record<PrSuggestionKind, string>;
  dismiss: string;
  summary: PrAttentionSummaryMessages;
  check: string;
  push: string;
  read: string;
  all: string;
  deep: string;
}

function ruPlural(count: number, one: string, few: string, many: string) {
  const abs = Math.abs(count) % 100;
  const mod10 = abs % 10;
  if (abs > 10 && abs < 20) return many;
  if (mod10 > 1 && mod10 < 5) return few;
  if (mod10 === 1) return one;
  return many;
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
    dismiss: 'Dismiss PR suggestions',
    summary: {
      conflict: 'conflict',
      ciFailed: 'CI failed',
      ciFailedCount: (count) => `${count} CI failed`,
      ciRunning: 'running',
      changesRequested: 'changes requested',
      unresolvedReviews: (count, truncated) =>
        truncated
          ? `${count}+ unresolved reviews`
          : count === 1
            ? '1 unresolved review'
            : `${count} unresolved reviews`,
      newComment: 'new comment',
    },
    check: 'Check the current state and head branch of',
    push: 'Commit and push necessary changes to that branch only after verification passes. Do not merge the PR or post comments.',
    read: 'Read only: make no local or remote changes.',
    all: 'Address conflicts, failing CI on the current head, unresolved reviews, requested changes and actionable comments.',
    deep: 'Repeat open-ended and adversarial audits until findings are fixed. Verify in a real local environment.',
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
    dismiss: '关闭 PR 建议',
    summary: {
      conflict: '冲突',
      ciFailed: 'CI 失败',
      ciFailedCount: (count) => `${count} 项 CI 失败`,
      ciRunning: '运行中',
      changesRequested: '要求修改',
      unresolvedReviews: (count, truncated) =>
        `${count}${truncated ? '+' : ''} 条未解决评审`,
      newComment: '新评论',
    },
    check: '核实以下 PR 的当前状态和源分支：',
    push: '验证通过后再提交必要的更改并推送到该源分支。不要合并 PR 或发表评论。',
    read: '仅限只读，不做任何本地或远程更改。',
    all: '处理冲突、当前 head 的 CI 报错、未解决的评审意见、修改请求和需要处理的评论。',
    deep: '进行多轮无方向审计和对抗审计，修复发现的问题直至收敛，再在本地真实环境中验证。',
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
    dismiss: '關閉 PR 建議',
    summary: {
      conflict: '衝突',
      ciFailed: 'CI 失敗',
      ciFailedCount: (count) => `${count} 項 CI 失敗`,
      ciRunning: '執行中',
      changesRequested: '修改要求',
      unresolvedReviews: (count, truncated) =>
        `${count}${truncated ? '+' : ''} 則未解決審查`,
      newComment: '新留言',
    },
    check: '確認以下 PR 的目前狀態和來源分支：',
    push: '驗證通過後再提交必要的變更並推送至該來源分支。不要合併 PR 或發表留言。',
    read: '僅限唯讀，不做任何本機或遠端變更。',
    all: '處理衝突、目前 head 的 CI 失敗、未解決的審查意見、修改要求和需要處理的留言。',
    deep: '進行多輪不預設方向的稽核與對抗性稽核，修復問題直到收斂，再於本機真實環境中驗證。',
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
    dismiss: 'Скрыть подсказки PR',
    summary: {
      conflict: 'конфликт',
      ciFailed: 'ошибка CI',
      ciFailedCount: (count) =>
        `${count} ${ruPlural(count, 'сбой', 'сбоя', 'сбоев')} CI`,
      ciRunning: 'выполняется',
      changesRequested: 'нужны правки',
      unresolvedReviews: (count, truncated) =>
        truncated
          ? `${count}+ нерешённых замечаний`
          : `${count} ${ruPlural(
              count,
              'нерешённое замечание',
              'нерешённых замечания',
              'нерешённых замечаний',
            )}`,
      newComment: 'новый комментарий',
    },
    check: 'Проверь текущее состояние и исходную ветку PR',
    push: 'Только после успешной проверки закоммить необходимые изменения и отправь их в исходную ветку. Не вливай PR и не публикуй комментарии.',
    read: 'Только чтение: ничего не меняй локально или удалённо.',
    all: 'Устрани конфликты, сбои CI на текущем HEAD, открытые замечания ревью, запросы на изменения и комментарии, требующие действий.',
    deep: 'Повторяй открытый и состязательный аудит до устранения замечаний. Проверь в реальной локальной среде.',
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
    dismiss: 'إخفاء اقتراحات طلب السحب',
    summary: {
      conflict: 'تعارض',
      ciFailed: 'فشل CI',
      ciFailedCount: (count) => `فشل ${count} CI`,
      ciRunning: 'قيد التشغيل',
      changesRequested: 'مطلوب تعديلات',
      unresolvedReviews: (count, truncated) => {
        if (truncated) return `+${count} مراجعات عالقة`;
        if (count === 1) return 'مراجعة عالقة واحدة';
        if (count === 2) return 'مراجعتان عالقتان';
        return count >= 3 && count <= 10
          ? `${count} مراجعات عالقة`
          : `${count} مراجعة عالقة`;
      },
      newComment: 'تعليق جديد',
    },
    check: 'تحقق من الحالة الحالية والفرع المصدر لطلب السحب',
    push: 'بعد نجاح التحقق فقط، ثبّت التغييرات اللازمة وادفعها إلى الفرع المصدر. لا تدمج طلب السحب ولا تنشر تعليقات.',
    read: 'للقراءة فقط، لا تُجرِ أي تغييرات محلية أو عن بُعد.',
    all: 'عالج التعارضات وإخفاقات CI على HEAD الحالي وملاحظات المراجعة العالقة وطلبات التعديل والتعليقات التي تتطلب إجراءً.',
    deep: 'أجرِ مراجعات مفتوحة وتنافسية حتى تُحل المشاكل. تحقّق في بيئة محلية حقيقية.',
  },
};

export function prAttentionSummary(
  text: PrMessages,
  attention: PrAttentionState,
): string {
  const parts: string[] = [];
  if (attention.hasConflict) parts.push(text.summary.conflict);
  if (attention.hasFailingCi) {
    parts.push(
      attention.failingChecksCount > 0
        ? text.summary.ciFailedCount(attention.failingChecksCount)
        : text.summary.ciFailed,
    );
  }
  if (attention.hasPendingCi || attention.pendingChecksCount > 0) {
    parts.push(text.summary.ciRunning);
  }
  if (attention.reviewDecision === 'changes_requested') {
    parts.push(text.summary.changesRequested);
  }
  if (!attention.commentsStale && attention.unresolvedReviewThreadsCount > 0) {
    parts.push(
      text.summary.unresolvedReviews(
        attention.unresolvedReviewThreadsCount,
        attention.unresolvedReviewThreadsTruncated,
      ),
    );
  }
  if (!attention.commentsStale && attention.hasNewComment) {
    parts.push(text.summary.newComment);
  }
  return parts.join(' · ');
}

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
