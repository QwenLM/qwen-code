/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

type MessageEntry =
  | string
  | ((vars?: Record<string, string | number>) => string);

/**
 * Interactive-only strings for the transcript-too-large (413) recovery card.
 * Replaced with `transcript-too-large-messages.transcript-stub.ts` during
 * `--mode transcript` builds so `/export html` stays lean.
 */
export const TRANSCRIPT_TOO_LARGE_MESSAGES_EN: Record<string, MessageEntry> = {
  'transcriptTooLarge.title': 'Session history is too large to open',
  'transcriptTooLarge.description':
    "This session's history exceeds the daemon's indexing limit, so it cannot be opened as-is.",
  'transcriptTooLarge.sizeCaption': 'History size / indexing limit',
  'transcriptTooLarge.compact': 'Compact losslessly & reopen',
  'transcriptTooLarge.compacting': 'Compacting…',
  'transcriptTooLarge.compacted': (v) =>
    `Compacted: ${v?.['before'] ?? ''} → ${v?.['after'] ?? ''}. Reopening…`,
  'transcriptTooLarge.alreadyCompact':
    'This session has no automatically reclaimable redundant snapshots and still exceeds the indexing limit.',
  'transcriptTooLarge.busy':
    'This session is currently being written by another client. Try again shortly.',
  'transcriptTooLarge.notFound': 'The session no longer exists on the daemon.',
  'transcriptTooLarge.failed': (v) =>
    `Compaction failed: ${v?.['reason'] ?? ''}`,
  'transcriptTooLarge.retry': 'Retry',
  'transcriptTooLarge.reopen': 'Try reopening',
  'transcriptTooLarge.upgradeHint':
    'This daemon does not support online compaction. Upgrade the daemon, or run this command in a terminal, then retry:',
  'transcriptTooLarge.copyCommand': 'Copy command',
  'transcriptTooLarge.copied': 'Copied',
  'transcriptTooLarge.transientHint':
    'Indexing is temporarily unavailable; reopening may succeed.',
};

export const TRANSCRIPT_TOO_LARGE_MESSAGES_ZH: Record<string, MessageEntry> = {
  'transcriptTooLarge.title': '会话历史过大，无法打开',
  'transcriptTooLarge.description':
    '该会话的历史记录超过了 daemon 的索引上限，因此无法按原样打开。',
  'transcriptTooLarge.sizeCaption': '历史体积 / 索引上限',
  'transcriptTooLarge.compact': '无损压缩并重新打开',
  'transcriptTooLarge.compacting': '正在压缩…',
  'transcriptTooLarge.compacted': (v) =>
    `已压缩：${v?.['before'] ?? ''} → ${v?.['after'] ?? ''}，正在重新打开…`,
  'transcriptTooLarge.alreadyCompact':
    '该会话不含可自动回收的历史冗余快照，仍超过索引上限。',
  'transcriptTooLarge.busy': '该会话当前正在被其他客户端写入，请稍后重试。',
  'transcriptTooLarge.notFound': '该会话在 daemon 上已不存在。',
  'transcriptTooLarge.failed': (v) => `压缩失败：${v?.['reason'] ?? ''}`,
  'transcriptTooLarge.retry': '重试',
  'transcriptTooLarge.reopen': '重新尝试打开',
  'transcriptTooLarge.upgradeHint':
    '当前 daemon 不支持在线压缩。请升级 daemon，或在终端运行以下命令后重试：',
  'transcriptTooLarge.copyCommand': '复制命令',
  'transcriptTooLarge.copied': '已复制',
  'transcriptTooLarge.transientHint': '索引暂时不可用，重新打开可能会成功。',
};

export const TRANSCRIPT_TOO_LARGE_MESSAGES_ZH_TW: Record<string, MessageEntry> =
  {
    'transcriptTooLarge.title': '工作階段歷史過大，無法開啟',
    'transcriptTooLarge.description':
      '該工作階段的歷史記錄超過了 daemon 的索引上限，因此無法按原樣開啟。',
    'transcriptTooLarge.sizeCaption': '歷史體積 / 索引上限',
    'transcriptTooLarge.compact': '無損壓縮並重新開啟',
    'transcriptTooLarge.compacting': '正在壓縮…',
    'transcriptTooLarge.compacted': (v) =>
      `已壓縮：${v?.['before'] ?? ''} → ${v?.['after'] ?? ''}，正在重新開啟…`,
    'transcriptTooLarge.alreadyCompact':
      '該工作階段不含可自動回收的歷史冗餘快照，仍超過索引上限。',
    'transcriptTooLarge.busy':
      '該工作階段當前正在被其他用戶端寫入，請稍後重試。',
    'transcriptTooLarge.notFound': '該工作階段在 daemon 上已不存在。',
    'transcriptTooLarge.failed': (v) => `壓縮失敗：${v?.['reason'] ?? ''}`,
    'transcriptTooLarge.retry': '重試',
    'transcriptTooLarge.reopen': '重新嘗試開啟',
    'transcriptTooLarge.upgradeHint':
      '當前 daemon 不支援在線壓縮。請升級 daemon，或在終端執行以下命令後重試：',
    'transcriptTooLarge.copyCommand': '複製命令',
    'transcriptTooLarge.copied': '已複製',
    'transcriptTooLarge.transientHint': '索引暫時不可用，重新開啟可能會成功。',
  };

export const TRANSCRIPT_TOO_LARGE_MESSAGES_RU: Record<string, MessageEntry> = {
  'transcriptTooLarge.title': 'История сессии слишком велика для открытия',
  'transcriptTooLarge.description':
    'История этой сессии превышает лимит индексирования демона, поэтому её нельзя открыть как есть.',
  'transcriptTooLarge.sizeCaption': 'Размер истории / лимит индексирования',
  'transcriptTooLarge.compact': 'Сжать без потерь и открыть снова',
  'transcriptTooLarge.compacting': 'Сжатие…',
  'transcriptTooLarge.compacted': (v) =>
    `Сжато: ${v?.['before'] ?? ''} → ${v?.['after'] ?? ''}. Повторное открытие…`,
  'transcriptTooLarge.alreadyCompact':
    'В этой сессии нет автоматически освобождаемых избыточных снимков, и она по-прежнему превышает лимит индексирования.',
  'transcriptTooLarge.busy':
    'Эту сессию сейчас записывает другой клиент. Повторите попытку позже.',
  'transcriptTooLarge.notFound': 'Сессия больше не существует на демоне.',
  'transcriptTooLarge.failed': (v) =>
    `Не удалось сжать: ${v?.['reason'] ?? ''}`,
  'transcriptTooLarge.retry': 'Повторить',
  'transcriptTooLarge.reopen': 'Попробовать открыть снова',
  'transcriptTooLarge.upgradeHint':
    'Этот демон не поддерживает онлайн-сжатие. Обновите демон или выполните эту команду в терминале, затем повторите:',
  'transcriptTooLarge.copyCommand': 'Копировать команду',
  'transcriptTooLarge.copied': 'Скопировано',
  'transcriptTooLarge.transientHint':
    'Индексирование временно недоступно; повторное открытие может сработать.',
};

export const TRANSCRIPT_TOO_LARGE_MESSAGES_AR: Record<string, MessageEntry> = {
  'transcriptTooLarge.title': 'سجل الجلسة كبير جدًا بحيث لا يمكن فتحه',
  'transcriptTooLarge.description':
    'يتجاوز سجل هذه الجلسة حد الفهرسة في الخادم، لذا لا يمكن فتحه كما هو.',
  'transcriptTooLarge.sizeCaption': 'حجم السجل / حد الفهرسة',
  'transcriptTooLarge.compact': 'ضغط دون فقدان وإعادة الفتح',
  'transcriptTooLarge.compacting': 'جارٍ الضغط…',
  'transcriptTooLarge.compacted': (v) =>
    `تم الضغط: ${v?.['before'] ?? ''} → ${v?.['after'] ?? ''}. جارٍ إعادة الفتح…`,
  'transcriptTooLarge.alreadyCompact':
    'لا تحتوي هذه الجلسة على لقطات زائدة يمكن استردادها تلقائيًا، ولا تزال تتجاوز حد الفهرسة.',
  'transcriptTooLarge.busy':
    'تتم كتابة هذه الجلسة حاليًا بواسطة عميل آخر. حاول مرة أخرى بعد قليل.',
  'transcriptTooLarge.notFound': 'لم تعد الجلسة موجودة على الخادم.',
  'transcriptTooLarge.failed': (v) => `فشل الضغط: ${v?.['reason'] ?? ''}`,
  'transcriptTooLarge.retry': 'إعادة المحاولة',
  'transcriptTooLarge.reopen': 'محاولة إعادة الفتح',
  'transcriptTooLarge.upgradeHint':
    'لا يدعم هذا الخادم الضغط عبر الإنترنت. قم بترقية الخادم، أو نفّذ هذا الأمر في الطرفية ثم أعد المحاولة:',
  'transcriptTooLarge.copyCommand': 'نسخ الأمر',
  'transcriptTooLarge.copied': 'تم النسخ',
  'transcriptTooLarge.transientHint':
    'الفهرسة غير متاحة مؤقتًا؛ قد تنجح إعادة الفتح.',
};
