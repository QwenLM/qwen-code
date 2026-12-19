/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WebShellLanguage } from '../../i18n-language';
import type { PrSuggestionKind } from '../../utils/pr-suggestions';

interface Messages {
  labels: Record<PrSuggestionKind, string>;
  check: string;
  push: string;
  read: string;
  all: string;
  deep: string;
}

export const prMessages: Record<WebShellLanguage, Messages> = {
  en: {
    labels: {
      conflict: 'Resolve conflicts & push',
      ci: 'Fix CI & push',
      verification: 'Fix failing verification & push',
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
    all: 'Address conflicts, failing CI or sandboxed verification on the current head, unresolved reviews, requested changes and actionable comments.',
    deep: 'Repeat open-ended and adversarial audits until findings are fixed. Verify in a real local environment.',
  },
  'zh-CN': {
    labels: {
      conflict: '解决冲突并推送',
      ci: '修复 CI 并推送',
      verification: '修复验证报错并推送',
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
    all: '处理冲突、当前 head 的 CI 与沙箱验证报错、未解决的评审意见、修改请求和需要处理的评论。',
    deep: '进行多轮无方向审计和对抗审计，修复发现的问题直至收敛，再在本地真实环境中验证。',
  },
  'zh-TW': {
    labels: {
      conflict: '解決衝突並推送',
      ci: '修復 CI 並推送',
      verification: '修復驗證錯誤並推送',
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
    all: '處理衝突、目前 head 的 CI 與沙箱驗證失敗、未解決的審查意見、修改要求和需要處理的留言。',
    deep: '進行多輪不預設方向的稽核與對抗性稽核，修復問題直到收斂，再於本機真實環境中驗證。',
  },
  ru: {
    labels: {
      conflict: 'Решить конфликты и запушить',
      ci: 'Исправить CI и запушить',
      verification: 'Исправить сбой проверки и запушить',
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
    all: 'Устрани конфликты, сбои CI и песочной проверки на текущем HEAD, открытые замечания ревью, запросы на изменения и комментарии, требующие действий.',
    deep: 'Повторяй открытый и состязательный аудит до устранения замечаний. Проверь в реальной локальной среде.',
  },
  ar: {
    labels: {
      conflict: 'حل التعارضات والدفع',
      ci: 'إصلاح CI والدفع',
      verification: 'إصلاح أخطاء التحقق والدفع',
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
    all: 'عالج التعارضات وإخفاقات CI والتحقق المعزول على HEAD الحالي وملاحظات المراجعة العالقة وطلبات التعديل والتعليقات التي تتطلب إجراءً.',
    deep: 'أجرِ مراجعات مفتوحة وتنافسية حتى تُحل المشاكل. تحقّق في بيئة محلية حقيقية.',
  },
};

export function prPrompt(text: Messages, kind: PrSuggestionKind, url: string) {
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
