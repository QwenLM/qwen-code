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
  'transcriptTooLarge.measuredSizeCaption': 'Measured size / limit',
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
  'transcriptTooLarge.reopenFailed': (v) =>
    `Reopen failed: ${v?.['reason'] ?? ''}`,
  'transcriptTooLarge.retry': 'Retry',
  'transcriptTooLarge.reopen': 'Try reopening',
  'transcriptTooLarge.upgradeHint':
    'This daemon does not support online compaction. Upgrade the daemon, or download the transcript below and continue offline.',
  'transcriptTooLarge.download': 'Download transcript',
  'transcriptTooLarge.downloading': 'Downloading…',
  'transcriptTooLarge.downloadFailed': (v) =>
    `Download failed: ${v?.['reason'] ?? ''}`,
  'transcriptTooLarge.transientHint':
    'Indexing is temporarily unavailable; reopening may succeed.',
};
export const TRANSCRIPT_TOO_LARGE_MESSAGES_JA: Record<string, MessageEntry> = {
  'transcriptTooLarge.title': 'セッション履歴が大きすぎて開けません',
  'transcriptTooLarge.description':
    'このセッションの履歴がデーモンのインデックス作成の上限を超えているため、そのままでは開けません。',
  'transcriptTooLarge.sizeCaption': '履歴サイズ / インデックス上限',
  'transcriptTooLarge.measuredSizeCaption': '実測サイズ / 上限',
  'transcriptTooLarge.compact': '損失なしで圧縮して開き直す',
  'transcriptTooLarge.compacting': '圧縮中…',
  'transcriptTooLarge.compacted': (v) =>
    `圧縮済み: ${v?.['before'] ?? ''} → ${v?.['after'] ?? ''}。再開しています…`,
  'transcriptTooLarge.alreadyCompact':
    'このセッションには自動で回収できる冗長なスナップショットがなく、インデックス作成の上限を超えたままです。',
  'transcriptTooLarge.busy':
    'このセッションは現在別のクライアントが書き込み中です。しばらくしてから再試行してください。',
  'transcriptTooLarge.notFound':
    'セッションはデーモン上に存在しなくなりました。',
  'transcriptTooLarge.failed': (v) =>
    `圧縮に失敗しました: ${v?.['reason'] ?? ''}`,
  'transcriptTooLarge.reopenFailed': (v) =>
    `再オープンに失敗しました: ${v?.['reason'] ?? ''}`,
  'transcriptTooLarge.retry': '再試行',
  'transcriptTooLarge.reopen': '再度開いてみる',
  'transcriptTooLarge.upgradeHint':
    'このデーモンはオンライン圧縮に対応していません。デーモンをアップグレードするか、以下のトランスクリプトをダウンロードしてオフラインで続行してください。',
  'transcriptTooLarge.download': 'トランスクリプトをダウンロード',
  'transcriptTooLarge.downloading': 'ダウンロード中…',
  'transcriptTooLarge.downloadFailed': (v) =>
    `ダウンロードに失敗しました: ${v?.['reason'] ?? ''}`,
  'transcriptTooLarge.transientHint':
    'インデックス作成が一時的に利用できません。再度開くと成功する場合があります。',
};

export const TRANSCRIPT_TOO_LARGE_MESSAGES_ZH: Record<string, MessageEntry> = {
  'transcriptTooLarge.title': '会话历史过大，无法打开',
  'transcriptTooLarge.description':
    '该会话的历史记录超过了 daemon 的索引上限，因此无法按原样打开。',
  'transcriptTooLarge.sizeCaption': '历史体积 / 索引上限',
  'transcriptTooLarge.measuredSizeCaption': '度量体积 / 上限',
  'transcriptTooLarge.compact': '无损压缩并重新打开',
  'transcriptTooLarge.compacting': '正在压缩…',
  'transcriptTooLarge.compacted': (v) =>
    `已压缩：${v?.['before'] ?? ''} → ${v?.['after'] ?? ''}，正在重新打开…`,
  'transcriptTooLarge.alreadyCompact':
    '该会话不含可自动回收的历史冗余快照，仍超过索引上限。',
  'transcriptTooLarge.busy': '该会话当前正在被其他客户端写入，请稍后重试。',
  'transcriptTooLarge.notFound': '该会话在 daemon 上已不存在。',
  'transcriptTooLarge.failed': (v) => `压缩失败：${v?.['reason'] ?? ''}`,
  'transcriptTooLarge.reopenFailed': (v) =>
    `重新打开失败：${v?.['reason'] ?? ''}`,
  'transcriptTooLarge.retry': '重试',
  'transcriptTooLarge.reopen': '重新尝试打开',
  'transcriptTooLarge.upgradeHint':
    '当前 daemon 不支持在线压缩。请升级 daemon，或下载下方会话记录后离线处理。',
  'transcriptTooLarge.download': '下载会话记录',
  'transcriptTooLarge.downloading': '正在下载…',
  'transcriptTooLarge.downloadFailed': (v) =>
    `下载失败：${v?.['reason'] ?? ''}`,
  'transcriptTooLarge.transientHint': '索引暂时不可用，重新打开可能会成功。',
};

export const TRANSCRIPT_TOO_LARGE_MESSAGES_ZH_TW: Record<string, MessageEntry> =
  {
    'transcriptTooLarge.title': '工作階段歷史過大，無法開啟',
    'transcriptTooLarge.description':
      '該工作階段的歷史記錄超過了 daemon 的索引上限，因此無法按原樣開啟。',
    'transcriptTooLarge.sizeCaption': '歷史體積 / 索引上限',
    'transcriptTooLarge.measuredSizeCaption': '量測體積 / 上限',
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
    'transcriptTooLarge.reopenFailed': (v) =>
      `重新開啟失敗：${v?.['reason'] ?? ''}`,
    'transcriptTooLarge.retry': '重試',
    'transcriptTooLarge.reopen': '重新嘗試開啟',
    'transcriptTooLarge.upgradeHint':
      '當前 daemon 不支援在線壓縮。請升級 daemon，或下載下方工作階段記錄後離線處理。',
    'transcriptTooLarge.download': '下載工作階段記錄',
    'transcriptTooLarge.downloading': '正在下載…',
    'transcriptTooLarge.downloadFailed': (v) =>
      `下載失敗：${v?.['reason'] ?? ''}`,
    'transcriptTooLarge.transientHint': '索引暫時不可用，重新開啟可能會成功。',
  };

export const TRANSCRIPT_TOO_LARGE_MESSAGES_RU: Record<string, MessageEntry> = {
  'transcriptTooLarge.title': 'История сессии слишком велика для открытия',
  'transcriptTooLarge.description':
    'История этой сессии превышает лимит индексирования демона, поэтому её нельзя открыть как есть.',
  'transcriptTooLarge.sizeCaption': 'Размер истории / лимит индексирования',
  'transcriptTooLarge.measuredSizeCaption': 'Измеренный размер / лимит',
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
  'transcriptTooLarge.reopenFailed': (v) =>
    `Не удалось открыть снова: ${v?.['reason'] ?? ''}`,
  'transcriptTooLarge.retry': 'Повторить',
  'transcriptTooLarge.reopen': 'Попробовать открыть снова',
  'transcriptTooLarge.upgradeHint':
    'Этот демон не поддерживает онлайн-сжатие. Обновите демон или скачайте историю ниже и продолжите работу офлайн.',
  'transcriptTooLarge.download': 'Скачать историю',
  'transcriptTooLarge.downloading': 'Скачивание…',
  'transcriptTooLarge.downloadFailed': (v) =>
    `Не удалось скачать: ${v?.['reason'] ?? ''}`,
  'transcriptTooLarge.transientHint':
    'Индексирование временно недоступно; повторное открытие может сработать.',
};

export const TRANSCRIPT_TOO_LARGE_MESSAGES_AR: Record<string, MessageEntry> = {
  'transcriptTooLarge.title': 'سجل الجلسة كبير جدًا بحيث لا يمكن فتحه',
  'transcriptTooLarge.description':
    'يتجاوز سجل هذه الجلسة حد الفهرسة في الخادم، لذا لا يمكن فتحه كما هو.',
  'transcriptTooLarge.sizeCaption': 'حجم السجل / حد الفهرسة',
  'transcriptTooLarge.measuredSizeCaption': 'الحجم المقيس / الحد',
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
  'transcriptTooLarge.reopenFailed': (v) =>
    `فشلت إعادة الفتح: ${v?.['reason'] ?? ''}`,
  'transcriptTooLarge.retry': 'إعادة المحاولة',
  'transcriptTooLarge.reopen': 'محاولة إعادة الفتح',
  'transcriptTooLarge.upgradeHint':
    'لا يدعم هذا الخادم الضغط عبر الإنترنت. قم بترقية الخادم، أو نزّل السجل أدناه وتابع دون اتصال.',
  'transcriptTooLarge.download': 'تنزيل السجل',
  'transcriptTooLarge.downloading': 'جارٍ التنزيل…',
  'transcriptTooLarge.downloadFailed': (v) =>
    `فشل التنزيل: ${v?.['reason'] ?? ''}`,
  'transcriptTooLarge.transientHint':
    'الفهرسة غير متاحة مؤقتًا؛ قد تنجح إعادة الفتح.',
};
