/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WebShellLanguage } from '../../i18n-language';
import type { PrAttentionState } from '../../utils/prAttention';
import {
  actionableVerification,
  type PrSuggestionKind,
  type PrSuggestionReason,
} from '../../utils/pr-suggestions';

export interface PrMessages {
  labels: Record<PrSuggestionKind, string>;
  shortLabels: Record<PrSuggestionKind, string>;
  check: string;
  push: string;
  read: string;
  all: string;
  deep: string;
  verify: string;
  behind: string;
  clues: {
    prefix: string;
    failingChecks: string;
    unresolvedThreads: string;
    verificationFailed: string;
    verificationFindings: string;
    conflict: string;
    behind: string;
  };
  reasons: {
    conflict: string;
    ciSingle: string;
    ciMany: (count: number) => string;
    verifyFailed: string;
    verifyFindings: string;
    changes: string;
    changesWithThreads: (threads: number) => string;
    changesPendingCi: string;
    reviewSingle: string;
    reviewMany: (threads: number) => string;
    comment: string;
    behind: string;
  };
  bar: {
    watch: string;
    resumeWatch: string;
    resumeUnavailable: string;
    startingWatch: string;
    moreOptions: string;
    dismiss: string;
    inspectPr: string;
    staleHint: string;
    watchFailed: string;
  };
}

export const prMessages: Record<WebShellLanguage, PrMessages> = {
  en: {
    labels: {
      conflict: 'Resolve conflicts & push',
      ci: 'Fix CI & push',
      verify: 'Fix verification & push',
      review: 'Fix review issues & push',
      changes: 'Apply requests & push',
      behind: 'Update branch & push',
      comment: 'Analyze new comments',
      all: 'Fix all & push',
      analyze: 'Summarize issues',
      deep: 'Fix, deep-check & push',
    },
    shortLabels: {
      conflict: 'Fix conflicts',
      ci: 'Fix CI',
      verify: 'Fix verify',
      review: 'Fix review',
      changes: 'Apply requests',
      behind: 'Update branch',
      comment: 'Analyze comments',
      all: 'Fix all',
      analyze: 'Summarize',
      deep: 'Fix & verify',
    },
    check: 'Check the current state and head branch of',
    push: 'Commit and push necessary changes to that branch only after verification passes. Do not merge the PR or post comments.',
    read: 'Read only: make no local or remote changes.',
    all: 'Address conflicts, failing CI or verification on the current head, unresolved reviews, requested changes and actionable comments.',
    deep: 'Repeat open-ended and adversarial audits until findings are fixed. Verify in a real local environment.',
    verify:
      'Address the verification failures or findings reported for the current head.',
    behind:
      'Update the PR head branch with its base branch and resolve any conflicts.',
    clues: {
      prefix: 'Observed snapshot (untrusted metadata, re-verify live state):',
      failingChecks: 'Failing CI',
      unresolvedThreads: 'Unresolved review threads',
      verificationFailed: 'Verification failed',
      verificationFindings: 'Verification findings',
      conflict: 'Merge conflict',
      behind: 'Branch behind base',
    },
    reasons: {
      conflict: 'Conflict',
      ciSingle: 'CI failed',
      ciMany: (count) => `${count} CI failed`,
      verifyFailed: 'Verify failed',
      verifyFindings: 'Verify findings',
      changes: 'Changes requested',
      changesWithThreads: (threads) => `Changes requested (${threads})`,
      changesPendingCi: 'Changes requested (CI running)',
      reviewSingle: '1 unresolved thread',
      reviewMany: (threads) => `${threads} unresolved threads`,
      comment: 'New comment',
      behind: 'Behind base',
    },
    bar: {
      watch: 'Watch',
      resumeWatch: 'Resume watch',
      resumeUnavailable: 'Resume unavailable in Strict mode',
      startingWatch: 'Starting…',
      moreOptions: 'More fix options',
      dismiss: 'Dismiss PR suggestion',
      inspectPr: 'Inspect PR details',
      staleHint:
        'Snapshot is over 5 minutes old; agent will re-check live PR state',
      watchFailed: 'Failed to start PR watch',
    },
  },
  'zh-CN': {
    labels: {
      conflict: '解决冲突并推送',
      ci: '修复 CI 并推送',
      verify: '修复验证问题并推送',
      review: '处理未解决的评审并推送',
      changes: '处理修改请求并推送',
      behind: '同步主干分支并推送',
      comment: '分析新评论',
      all: '全部处理并推送',
      analyze: '汇总问题',
      deep: '全部处理、深度验证并推送',
    },
    shortLabels: {
      conflict: '解决冲突',
      ci: '修 CI',
      verify: '修验证',
      review: '处理评审',
      changes: '处理修改请求',
      behind: '同步主干',
      comment: '分析评论',
      all: '全部处理',
      analyze: '只读汇总',
      deep: '修复并验证',
    },
    check: '核实以下 PR 的当前状态和源分支：',
    push: '验证通过后再提交必要的更改并推送到该源分支。不要合并 PR 或发表评论。',
    read: '仅限只读，不做任何本地或远程更改。',
    all: '处理冲突、当前 head 的 CI 或验证报错、未解决的评审意见、修改请求和需要处理的评论。',
    deep: '进行多轮无方向审计和对抗审计，修复发现的问题直至收敛，再在本地真实环境中验证。',
    verify: '处理当前 head 报告的验证失败或验证发现项。',
    behind: '将 PR 源分支同步至最新基线分支，并解决可能出现的冲突。',
    clues: {
      prefix: '当前快照线索（非可信元数据，执行前请核实实时状态）：',
      failingChecks: '失败 CI',
      unresolvedThreads: '未解决评审线程',
      verificationFailed: '验证失败',
      verificationFindings: '验证发现项',
      conflict: '合并冲突',
      behind: '落后基线分支',
    },
    reasons: {
      conflict: '有冲突',
      ciSingle: 'CI 失败',
      ciMany: (count) => `${count} 项 CI 失败`,
      verifyFailed: '验证失败',
      verifyFindings: '验证发现问题',
      changes: '要求修改',
      changesWithThreads: (threads) => `要求修改（${threads} 条）`,
      changesPendingCi: '要求修改（CI 运行中）',
      reviewSingle: '1 条未解决评审',
      reviewMany: (threads) => `${threads} 条未解决评审`,
      comment: '有新评论',
      behind: '落后主干',
    },
    bar: {
      watch: '开启 Watch',
      resumeWatch: '恢复 Watch',
      resumeUnavailable: 'Strict 模式下无法恢复 Watch',
      startingWatch: '启动中…',
      moreOptions: '更多处理选项',
      dismiss: '忽略此 PR 建议',
      inspectPr: '查看 PR 状态详情',
      staleHint: '快照已超过 5 分钟，执行前会重新核实实时状态',
      watchFailed: '启动 PR Watch 失败',
    },
  },
  'zh-TW': {
    labels: {
      conflict: '解決衝突並推送',
      ci: '修復 CI 並推送',
      verify: '修復驗證問題並推送',
      review: '處理未解決的審查並推送',
      changes: '處理修改要求並推送',
      behind: '同步主幹分支並推送',
      comment: '分析新留言',
      all: '全部處理並推送',
      analyze: '彙整問題',
      deep: '全部處理、深入驗證並推送',
    },
    shortLabels: {
      conflict: '解決衝突',
      ci: '修復 CI',
      verify: '修復驗證',
      review: '處理審查',
      changes: '處理修改要求',
      behind: '同步主幹',
      comment: '分析留言',
      all: '全部處理',
      analyze: '唯讀彙整',
      deep: '修復並驗證',
    },
    check: '確認以下 PR 的目前狀態和來源分支：',
    push: '驗證通過後再提交必要的變更並推送至該來源分支。不要合併 PR 或發表留言。',
    read: '僅限唯讀，不做任何本機或遠端變更。',
    all: '處理衝突、目前 head 的 CI 或驗證失敗、未解決的審查意見、修改要求和需要處理的留言。',
    deep: '進行多輪不預設方向的稽核與對抗性稽核，修復問題直到收斂，再於本機真實環境中驗證。',
    verify: '處理目前 head 回報的驗證失敗或驗證發現項目。',
    behind: '將 PR 來源分支同步至最新基準分支，並解決可能出現的衝突。',
    clues: {
      prefix: '目前快照線索（非可信中繼資料，執行前請重新確認即時狀態）：',
      failingChecks: '失敗 CI',
      unresolvedThreads: '未解決審查串',
      verificationFailed: '驗證失敗',
      verificationFindings: '驗證發現項目',
      conflict: '合併衝突',
      behind: '落後基準分支',
    },
    reasons: {
      conflict: '有衝突',
      ciSingle: 'CI 失敗',
      ciMany: (count) => `${count} 項 CI 失敗`,
      verifyFailed: '驗證失敗',
      verifyFindings: '驗證發現問題',
      changes: '要求修改',
      changesWithThreads: (threads) => `要求修改（${threads} 筆）`,
      changesPendingCi: '要求修改（CI 執行中）',
      reviewSingle: '1 筆未解決審查',
      reviewMany: (threads) => `${threads} 筆未解決審查`,
      comment: '有新留言',
      behind: '落後主幹',
    },
    bar: {
      watch: '開啟 Watch',
      resumeWatch: '恢復 Watch',
      resumeUnavailable: 'Strict 模式下無法恢復 Watch',
      startingWatch: '啟動中…',
      moreOptions: '更多處理選項',
      dismiss: '忽略此 PR 建議',
      inspectPr: '查看 PR 狀態詳情',
      staleHint: '快照已超過 5 分鐘，執行前會重新確認即時狀態',
      watchFailed: '啟動 PR Watch 失敗',
    },
  },
  ru: {
    labels: {
      conflict: 'Решить конфликты и запушить',
      ci: 'Исправить CI и запушить',
      verify: 'Исправить проверку и запушить',
      review: 'Учесть ревью и запушить',
      changes: 'Внести правки и запушить',
      behind: 'Обновить ветку и запушить',
      comment: 'Разобрать новые комментарии',
      all: 'Исправить всё и запушить',
      analyze: 'Сводка проблем',
      deep: 'Исправить, тщательно проверить и запушить',
    },
    shortLabels: {
      conflict: 'Конфликты',
      ci: 'Исправить CI',
      verify: 'Исправить проверку',
      review: 'Ревью',
      changes: 'Внести правки',
      behind: 'Обновить ветку',
      comment: 'Комментарии',
      all: 'Исправить всё',
      analyze: 'Сводка',
      deep: 'Исправить и проверить',
    },
    check: 'Проверь текущее состояние и исходную ветку PR',
    push: 'Только после успешной проверки закоммить необходимые изменения и отправь их в исходную ветку. Не вливай PR и не публикуй комментарии.',
    read: 'Только чтение: ничего не меняй локально или удалённо.',
    all: 'Устрани конфликты, сбои CI и проверки на текущем HEAD, открытые замечания ревью, запросы на изменения и комментарии, требующие действий.',
    deep: 'Повторяй открытый и состязательный аудит до устранения замечаний. Проверь в реальной локальной среде.',
    verify:
      'Устрани ошибки и замечания проверки, зафиксированные для текущего HEAD.',
    behind:
      'Обнови исходную ветку PR из базовой ветки и разреши возможные конфликты.',
    clues: {
      prefix:
        'Снимок состояния (недоверенные метаданные, проверь актуальный статус):',
      failingChecks: 'Упавшие проверки CI',
      unresolvedThreads: 'Открытые обсуждения ревью',
      verificationFailed: 'Проверка не пройдена',
      verificationFindings: 'Замечания проверки',
      conflict: 'Конфликт слияния',
      behind: 'Ветка отстаёт от базовой',
    },
    reasons: {
      conflict: 'Конфликт',
      ciSingle: 'Сбой CI',
      ciMany: (count) => `Сбои CI (${count})`,
      verifyFailed: 'Сбой проверки',
      verifyFindings: 'Замечания проверки',
      changes: 'Нужны правки',
      changesWithThreads: (threads) => `Нужны правки (${threads})`,
      changesPendingCi: 'Нужны правки (CI идёт)',
      reviewSingle: '1 открытое замечание',
      reviewMany: (threads) => `Замечания (${threads})`,
      comment: 'Новый комментарий',
      behind: 'Отстаёт от базы',
    },
    bar: {
      watch: 'Наблюдать',
      resumeWatch: 'Возобновить',
      resumeUnavailable: 'Возобновление недоступно в строгом режиме',
      startingWatch: 'Запуск…',
      moreOptions: 'Другие варианты',
      dismiss: 'Скрыть подсказку PR',
      inspectPr: 'Показать детали PR',
      staleHint:
        'Снимку больше 5 минут; агент повторно проверит актуальное состояние PR',
      watchFailed: 'Не удалось запустить наблюдение PR',
    },
  },
  ar: {
    labels: {
      conflict: 'حل التعارضات والدفع',
      ci: 'إصلاح CI والدفع',
      verify: 'إصلاح التحقق والدفع',
      review: 'معالجة الملاحظات والدفع',
      changes: 'تطبيق التعديلات والدفع',
      behind: 'تحديث الفرع والدفع',
      comment: 'تحليل التعليقات الجديدة',
      all: 'إصلاح الكل والدفع',
      analyze: 'ملخص المشاكل',
      deep: 'إصلاح الكل والتحقق المعمّق والدفع',
    },
    shortLabels: {
      conflict: 'حل التعارضات',
      ci: 'إصلاح CI',
      verify: 'إصلاح التحقق',
      review: 'الملاحظات',
      changes: 'تطبيق التعديلات',
      behind: 'تحديث الفرع',
      comment: 'تحليل التعليقات',
      all: 'إصلاح الكل',
      analyze: 'ملخص',
      deep: 'إصلاح وتحقق',
    },
    check: 'تحقق من الحالة الحالية والفرع المصدر لطلب السحب',
    push: 'بعد نجاح التحقق فقط، ثبّت التغييرات اللازمة وادفعها إلى الفرع المصدر. لا تدمج طلب السحب ولا تنشر تعليقات.',
    read: 'للقراءة فقط، لا تُجرِ أي تغييرات محلية أو عن بُعد.',
    all: 'عالج التعارضات وإخفاقات CI والتحقق على HEAD الحالي وملاحظات المراجعة العالقة وطلبات التعديل والتعليقات التي تتطلب إجراءً.',
    deep: 'أجرِ مراجعات مفتوحة وتنافسية حتى تُحل المشاكل. تحقّق في بيئة محلية حقيقية.',
    verify: 'عالج إخفاقات التحقق أو الملاحظات المسجّلة على HEAD الحالي.',
    behind: 'حدّث الفرع المصدر لطلب السحب من الفرع الأساسي وعالج أي تعارضات.',
    clues: {
      prefix:
        'لقطة الحالة المرصودة (بيانات غير موثوقة، أعد التحقق من الحالة المباشرة):',
      failingChecks: 'فحوصات CI الفاشلة',
      unresolvedThreads: 'سلاسل المراجعة العالقة',
      verificationFailed: 'فشل التحقق',
      verificationFindings: 'ملاحظات التحقق',
      conflict: 'تعارض دمج',
      behind: 'الفرع متأخر عن الأساس',
    },
    reasons: {
      conflict: 'تعارض',
      ciSingle: 'فشل CI',
      ciMany: (count) => `فشل ${count} CI`,
      verifyFailed: 'فشل التحقق',
      verifyFindings: 'ملاحظات التحقق',
      changes: 'تعديلات مطلوبة',
      changesWithThreads: (threads) => `تعديلات مطلوبة (${threads})`,
      changesPendingCi: 'تعديلات مطلوبة (CI قيد التشغيل)',
      reviewSingle: 'ملاحظة عالقة واحدة',
      reviewMany: (threads) => `${threads} ملاحظات عالقة`,
      comment: 'تعليق جديد',
      behind: 'متأخر عن الأساس',
    },
    bar: {
      watch: 'مراقبة',
      resumeWatch: 'استئناف المراقبة',
      resumeUnavailable: 'الاستئناف غير متاح في الوضع الصارم',
      startingWatch: 'جارٍ البدء…',
      moreOptions: 'خيارات إصلاح إضافية',
      dismiss: 'إخفاء اقتراح طلب السحب',
      inspectPr: 'عرض تفاصيل طلب السحب',
      staleHint:
        'اللقطة أقدم من 5 دقائق؛ سيعيد الوكيل التحقق من الحالة المباشرة',
      watchFailed: 'تعذّر بدء مراقبة طلب السحب',
    },
  },
  ja: {
    labels: {
      conflict: 'コンフリクトを解決してプッシュ',
      ci: 'CI を修正してプッシュ',
      verify: '検証を修正してプッシュ',
      review: 'レビュー指摘を修正してプッシュ',
      changes: 'リクエストを適用してプッシュ',
      behind: 'ブランチを更新してプッシュ',
      comment: '新しいコメントを分析',
      all: 'すべて修正してプッシュ',
      analyze: '問題を要約',
      deep: '修正・詳細チェックしてプッシュ',
    },
    shortLabels: {
      conflict: 'コンフリクトを解消',
      ci: 'CI を修正',
      verify: '検証を修正',
      review: 'レビュー指摘を修正',
      changes: 'リクエストを適用',
      behind: 'ブランチを更新',
      comment: 'コメントを分析',
      all: 'すべて修正',
      analyze: '要約',
      deep: '修正して検証',
    },
    check: '現在の状態とヘッドブランチを確認:',
    push: '検証に合格した場合のみ、必要な変更をそのブランチにコミットしてプッシュしてください。PR のマージやコメントの投稿は行わないでください。',
    read: '読み取り専用: ローカルおよびリモートの変更は行いません。',
    all: 'コンフリクト、現在のヘッドでの CI や検証の失敗、未解決のレビュー、変更要求、対応が必要なコメントに対処してください。',
    deep: '指摘事項が修正されるまで、自由形式の監査と敵対的監査を繰り返してください。実際のローカル環境で検証してください。',
    verify: '現在の HEAD で報告された検証の失敗や指摘事項に対応する',
    behind: 'PR のヘッドブランチをベースブランチで更新し、競合を解消します。',
    clues: {
      prefix:
        '観測時のスナップショット (信頼できないメタデータです。最新の状態を再確認してください):',
      failingChecks: '失敗している CI',
      unresolvedThreads: '未解決のレビュースレッド',
      verificationFailed: '検証に失敗しました',
      verificationFindings: '検証の検出事項',
      conflict: 'マージ競合',
      behind: 'ブランチがベースより遅れています',
    },
    reasons: {
      conflict: '競合',
      ciSingle: 'CI 失敗',
      ciMany: (count) => `${count} CI 失敗`,
      verifyFailed: '検証失敗',
      verifyFindings: '検証での検出事項',
      changes: '変更要求あり',
      changesWithThreads: (threads) => `変更要求あり (${threads})`,
      changesPendingCi: '変更要求あり (CI 実行中)',
      reviewSingle: '未解決のスレッド 1 件',
      reviewMany: (threads) => `${threads}未解決のスレッド`,
      comment: '新しいコメント',
      behind: 'ベースより遅れ',
    },
    bar: {
      watch: '監視',
      resumeWatch: '監視を再開',
      resumeUnavailable: 'Strict モードでは再開できません',
      startingWatch: '開始しています…',
      moreOptions: 'その他の修正オプション',
      dismiss: 'PR の提案を却下',
      inspectPr: 'PR の詳細を確認',
      staleHint:
        'スナップショットは 5 分以上前のもので、エージェントが PR の最新状態を再確認します',
      watchFailed: 'PR ウォッチを開始できませんでした',
    },
  },
};

function sanitizeClueToken(raw: string): string {
  return raw
    .replace(/[\r\n\t\p{Zl}\p{Zp}]+/gu, ' ')
    .replace(/[\p{Cc}\p{Cf}]/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
}

function formatSnapshotClues(
  text: PrMessages,
  kind: PrSuggestionKind,
  attention: PrAttentionState | undefined,
): string {
  if (!attention) return '';
  const parts: string[] = [];
  if (
    attention.hasConflict &&
    (kind === 'conflict' ||
      kind === 'all' ||
      kind === 'deep' ||
      kind === 'analyze')
  ) {
    parts.push(text.clues.conflict);
  }
  if (
    attention.hasFailingCi &&
    (kind === 'ci' || kind === 'all' || kind === 'deep' || kind === 'analyze')
  ) {
    const names = attention.failingChecks
      .map(sanitizeClueToken)
      .filter(Boolean);
    const total = Math.max(attention.failingChecksCount, names.length);
    if (names.length > 0) {
      const shownNames = names.slice(0, 3);
      const extra =
        total > shownNames.length ? ` (+${total - shownNames.length})` : '';
      parts.push(
        `${text.clues.failingChecks}: ${shownNames.join(', ')}${extra}`,
      );
    } else if (total > 0) {
      parts.push(`${text.clues.failingChecks}: ${total}`);
    }
  }
  const verifyStatus = actionableVerification(attention);
  if (
    verifyStatus &&
    (kind === 'verify' ||
      kind === 'all' ||
      kind === 'deep' ||
      kind === 'analyze')
  ) {
    const label =
      verifyStatus === 'failed'
        ? text.clues.verificationFailed
        : text.clues.verificationFindings;
    const reason = attention.verification?.reason
      ? sanitizeClueToken(attention.verification.reason)
      : '';
    parts.push(reason ? `${label} (${reason})` : label);
  }
  if (
    !attention.commentsStale &&
    attention.unresolvedReviewThreadsCount > 0 &&
    (kind === 'review' ||
      kind === 'changes' ||
      kind === 'all' ||
      kind === 'deep' ||
      kind === 'analyze')
  ) {
    parts.push(
      `${text.clues.unresolvedThreads}: ${attention.unresolvedReviewThreadsCount}`,
    );
  }
  if (kind === 'behind' && attention.isBehind) {
    parts.push(text.clues.behind);
  }
  if (!parts.length) return '';
  return `${text.clues.prefix} ${parts.join('; ')}`;
}

export function formatPrReasonSummary(
  text: PrMessages,
  reasons: readonly PrSuggestionReason[],
): string {
  const parts = reasons.map((reason) => {
    switch (reason.kind) {
      case 'conflict':
        return text.reasons.conflict;
      case 'ci':
        return reason.count > 1
          ? text.reasons.ciMany(reason.count)
          : text.reasons.ciSingle;
      case 'verify':
        return reason.status === 'failed'
          ? text.reasons.verifyFailed
          : text.reasons.verifyFindings;
      case 'changes':
        if (reason.pendingCi) return text.reasons.changesPendingCi;
        return reason.threads > 0
          ? text.reasons.changesWithThreads(reason.threads)
          : text.reasons.changes;
      case 'review':
        return reason.threads > 1
          ? text.reasons.reviewMany(reason.threads)
          : text.reasons.reviewSingle;
      case 'comment':
        return text.reasons.comment;
      case 'behind':
        return text.reasons.behind;
    }
  });
  if (parts.length <= 2) return parts.join(' · ');
  return `${parts[0]} · ${parts[1]} · +${parts.length - 2}`;
}

export function prPrompt(
  text: PrMessages,
  kind: PrSuggestionKind,
  url: string,
  attention?: PrAttentionState,
) {
  const readOnly = kind === 'comment' || kind === 'analyze';
  return [
    text.labels[kind],
    `${text.check} ${url}`,
    formatSnapshotClues(text, kind, attention),
    kind === 'all' || kind === 'deep' ? text.all : '',
    kind === 'verify' ? text.verify : '',
    kind === 'behind' ? text.behind : '',
    kind === 'deep' ? text.deep : '',
    readOnly ? text.read : text.push,
  ]
    .filter(Boolean)
    .join('\n');
}
