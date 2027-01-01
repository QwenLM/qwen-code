/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

type ComposerCompressionMessage =
  | string
  | ((vars?: Record<string, string | number>) => string);

export const COMPOSER_COMPRESSION_STRIP_MESSAGES_EN: Record<
  string,
  ComposerCompressionMessage
> = {
  'composerCompression.ringCompressingShort': 'Compressing…',
  'composerCompression.ringCompressingLabel': 'Compressing context',
  'composerCompression.stripCompressing': 'Compressing context…',
  'composerCompression.cancel': 'Cancel',
  'composerCompression.view': 'View',
  'composerCompression.completedComparison': (v) =>
    `Context compressed: ${v?.from ?? ''}% → ${v?.to ?? ''}% (released ${v?.released ?? ''} tokens)`,
  'composerCompression.completedComparisonNoRelease': (v) =>
    `Context compressed: ${v?.from ?? ''}% → ${v?.to ?? ''}%`,
  'composerCompression.completedFallback': 'Context compression completed.',
  'composerCompression.noop': 'No compression needed.',
  'composerCompression.failed': 'Context compression failed.',
  'composerCompression.cancelled': 'Context compression cancelled.',
  'composerCompression.interrupted': 'Context compression was interrupted.',
  'composerCompression.refreshFailed':
    'Context compression completed, but usage could not be refreshed.',
  'composerCompression.compactCompletedComparison': (v) =>
    `Compressed ${v?.from ?? ''}% → ${v?.to ?? ''}% (-${v?.released ?? ''})`,
  'composerCompression.compactCompletedComparisonNoRelease': (v) =>
    `Compressed ${v?.from ?? ''}% → ${v?.to ?? ''}%`,
  'composerCompression.compactCompletedFallback': 'Context compressed',
  'composerCompression.compactNoop': 'No compression needed',
  'composerCompression.compactFailed': 'Compression failed',
  'composerCompression.compactCancelled': 'Compression cancelled',
  'composerCompression.compactInterrupted': 'Compression interrupted',
  'composerCompression.compactRefreshFailed': 'Compressed; refresh failed',
  'composerCompression.retry': 'Retry',
  'composerCompression.viewDetails': 'View details',
  'composerCompression.dismiss': 'Dismiss',
  'composerCompression.attachmentsUnsupported':
    'Remove attachments before /compress.',
  'composerCompression.customInstructionsUnsupported':
    'Managed sessions do not support custom instructions for /compress. Use /compress by itself.',
};
export const COMPOSER_COMPRESSION_STRIP_MESSAGES_JA: Record<
  string,
  ComposerCompressionMessage
> = {
  'composerCompression.ringCompressingShort': '圧縮中…',
  'composerCompression.ringCompressingLabel': 'コンテキストを圧縮中',
  'composerCompression.stripCompressing': 'コンテキストを圧縮中…',
  'composerCompression.cancel': 'キャンセル',
  'composerCompression.view': '表示',
  'composerCompression.completedComparison': (v) =>
    `コンテキストを圧縮しました: ${v?.from ?? ''}% → ${v?.to ?? ''}% (リリース ${v?.released ?? ''} トークン)`,
  'composerCompression.completedComparisonNoRelease': (v) =>
    `コンテキストを圧縮しました: ${v?.from ?? ''}% → ${v?.to ?? ''}%`,
  'composerCompression.completedFallback': 'コンテキスト圧縮が完了しました。',
  'composerCompression.noop': '圧縮は不要です。',
  'composerCompression.failed': 'コンテキスト圧縮に失敗しました。',
  'composerCompression.cancelled': 'コンテキスト圧縮をキャンセルしました。',
  'composerCompression.interrupted': 'コンテキスト圧縮が中断されました。',
  'composerCompression.refreshFailed':
    'コンテキスト圧縮は完了しましたが、使用量を更新できませんでした。',
  'composerCompression.compactCompletedComparison': (v) =>
    `圧縮済み ${v?.from ?? ''}% → ${v?.to ?? ''}% (-${v?.released ?? ''})`,
  'composerCompression.compactCompletedComparisonNoRelease': (v) =>
    `圧縮済み ${v?.from ?? ''}% → ${v?.to ?? ''}%`,
  'composerCompression.compactCompletedFallback': 'コンテキストを圧縮しました',
  'composerCompression.compactNoop': '圧縮は不要です',
  'composerCompression.compactFailed': '圧縮に失敗しました',
  'composerCompression.compactCancelled': '圧縮をキャンセルしました',
  'composerCompression.compactInterrupted': '圧縮が中断されました',
  'composerCompression.compactRefreshFailed':
    '圧縮しました。更新に失敗しました',
  'composerCompression.retry': '再試行',
  'composerCompression.viewDetails': '詳細を表示',
  'composerCompression.dismiss': '閉じる',
  'composerCompression.attachmentsUnsupported':
    '/compress の前に添付ファイルを削除してください。',
  'composerCompression.customInstructionsUnsupported':
    '管理セッションの /compress はカスタム指示に対応していません。/compress のみを入力してください。',
};

export const COMPOSER_COMPRESSION_STRIP_MESSAGES_ZH: Record<
  string,
  ComposerCompressionMessage
> = {
  'composerCompression.ringCompressingShort': '压缩中…',
  'composerCompression.ringCompressingLabel': '正在压缩上下文',
  'composerCompression.stripCompressing': '正在压缩上下文…',
  'composerCompression.cancel': '取消',
  'composerCompression.view': '查看',
  'composerCompression.completedComparison': (v) =>
    `上下文已压缩：${v?.from ?? ''}% → ${v?.to ?? ''}%（释放 ${v?.released ?? ''} tokens）`,
  'composerCompression.completedComparisonNoRelease': (v) =>
    `上下文已压缩：${v?.from ?? ''}% → ${v?.to ?? ''}%`,
  'composerCompression.completedFallback': '上下文压缩已完成。',
  'composerCompression.noop': '当前上下文无需压缩',
  'composerCompression.failed': '上下文压缩失败。',
  'composerCompression.cancelled': '上下文压缩已取消。',
  'composerCompression.interrupted': '上下文压缩已中断。',
  'composerCompression.refreshFailed': '上下文压缩已完成，但用量刷新失败。',
  'composerCompression.compactCompletedComparison': (v) =>
    `已压缩 ${v?.from ?? ''}% → ${v?.to ?? ''}%（-${v?.released ?? ''}）`,
  'composerCompression.compactCompletedComparisonNoRelease': (v) =>
    `已压缩 ${v?.from ?? ''}% → ${v?.to ?? ''}%`,
  'composerCompression.compactCompletedFallback': '上下文已压缩',
  'composerCompression.compactNoop': '无需压缩',
  'composerCompression.compactFailed': '压缩失败',
  'composerCompression.compactCancelled': '已取消压缩',
  'composerCompression.compactInterrupted': '压缩已中断',
  'composerCompression.compactRefreshFailed': '已压缩，刷新失败',
  'composerCompression.retry': '重试',
  'composerCompression.viewDetails': '查看详情',
  'composerCompression.dismiss': '关闭',
  'composerCompression.attachmentsUnsupported':
    '请先移除附件再使用 /compress。',
  'composerCompression.customInstructionsUnsupported':
    '托管会话的 /compress 不支持自定义指令。请单独输入 /compress。',
};

export const COMPOSER_COMPRESSION_STRIP_MESSAGES_ZH_TW: Record<
  string,
  ComposerCompressionMessage
> = {
  'composerCompression.ringCompressingShort': '壓縮中…',
  'composerCompression.ringCompressingLabel': '正在壓縮上下文',
  'composerCompression.stripCompressing': '正在壓縮上下文…',
  'composerCompression.cancel': '取消',
  'composerCompression.view': '檢視',
  'composerCompression.completedComparison': (v) =>
    `上下文已壓縮：${v?.from ?? ''}% → ${v?.to ?? ''}%（釋放 ${v?.released ?? ''} tokens）`,
  'composerCompression.completedComparisonNoRelease': (v) =>
    `上下文已壓縮：${v?.from ?? ''}% → ${v?.to ?? ''}%`,
  'composerCompression.completedFallback': '上下文壓縮已完成。',
  'composerCompression.noop': '目前上下文無需壓縮',
  'composerCompression.failed': '上下文壓縮失敗。',
  'composerCompression.cancelled': '上下文壓縮已取消。',
  'composerCompression.interrupted': '上下文壓縮已中斷。',
  'composerCompression.refreshFailed': '上下文壓縮已完成，但用量重新整理失敗。',
  'composerCompression.compactCompletedComparison': (v) =>
    `已壓縮 ${v?.from ?? ''}% → ${v?.to ?? ''}%（-${v?.released ?? ''}）`,
  'composerCompression.compactCompletedComparisonNoRelease': (v) =>
    `已壓縮 ${v?.from ?? ''}% → ${v?.to ?? ''}%`,
  'composerCompression.compactCompletedFallback': '上下文已壓縮',
  'composerCompression.compactNoop': '無需壓縮',
  'composerCompression.compactFailed': '壓縮失敗',
  'composerCompression.compactCancelled': '已取消壓縮',
  'composerCompression.compactInterrupted': '壓縮已中斷',
  'composerCompression.compactRefreshFailed': '已壓縮，重新整理失敗',
  'composerCompression.retry': '重試',
  'composerCompression.viewDetails': '檢視詳情',
  'composerCompression.dismiss': '關閉',
  'composerCompression.attachmentsUnsupported':
    '請先移除附件再使用 /compress。',
  'composerCompression.customInstructionsUnsupported':
    '受管會話的 /compress 不支援自訂指令。請單獨輸入 /compress。',
};

export const COMPOSER_COMPRESSION_STRIP_MESSAGES_RU: Record<
  string,
  ComposerCompressionMessage
> = {
  'composerCompression.ringCompressingShort': 'Сжатие…',
  'composerCompression.ringCompressingLabel': 'Сжатие контекста',
  'composerCompression.stripCompressing': 'Сжатие контекста…',
  'composerCompression.cancel': 'Отмена',
  'composerCompression.view': 'Просмотр',
  'composerCompression.completedComparison': (v) =>
    `Контекст сжат: ${v?.from ?? ''}% → ${v?.to ?? ''}% (освобождено ${v?.released ?? ''} tokens)`,
  'composerCompression.completedComparisonNoRelease': (v) =>
    `Контекст сжат: ${v?.from ?? ''}% → ${v?.to ?? ''}%`,
  'composerCompression.completedFallback': 'Сжатие контекста завершено.',
  'composerCompression.noop': 'Сжатие контекста не требуется.',
  'composerCompression.failed': 'Сжатие контекста не удалось.',
  'composerCompression.cancelled': 'Сжатие контекста отменено.',
  'composerCompression.interrupted': 'Сжатие контекста было прервано.',
  'composerCompression.refreshFailed':
    'Сжатие контекста завершено, но не удалось обновить расход.',
  'composerCompression.compactCompletedComparison': (v) =>
    `Сжато ${v?.from ?? ''}% → ${v?.to ?? ''}% (-${v?.released ?? ''})`,
  'composerCompression.compactCompletedComparisonNoRelease': (v) =>
    `Сжато ${v?.from ?? ''}% → ${v?.to ?? ''}%`,
  'composerCompression.compactCompletedFallback': 'Контекст сжат',
  'composerCompression.compactNoop': 'Сжатие не нужно',
  'composerCompression.compactFailed': 'Сжатие не удалось',
  'composerCompression.compactCancelled': 'Сжатие отменено',
  'composerCompression.compactInterrupted': 'Сжатие прервано',
  'composerCompression.compactRefreshFailed': 'Сжато, сбой обновления',
  'composerCompression.retry': 'Повторить',
  'composerCompression.viewDetails': 'Подробнее',
  'composerCompression.dismiss': 'Закрыть',
  'composerCompression.attachmentsUnsupported':
    'Удалите вложения перед /compress.',
  'composerCompression.customInstructionsUnsupported':
    'В управляемом сеансе /compress не принимает инструкции. Введите только /compress.',
};

export const COMPOSER_COMPRESSION_STRIP_MESSAGES_AR: Record<
  string,
  ComposerCompressionMessage
> = {
  'composerCompression.ringCompressingShort': 'جارٍ الضغط…',
  'composerCompression.ringCompressingLabel': 'جارٍ ضغط السياق',
  'composerCompression.stripCompressing': 'جارٍ ضغط السياق…',
  'composerCompression.cancel': 'إلغاء',
  'composerCompression.view': 'عرض',
  'composerCompression.completedComparison': (v) =>
    `تم ضغط السياق: ${v?.from ?? ''}% → ${v?.to ?? ''}% (تم تحرير ${v?.released ?? ''} tokens)`,
  'composerCompression.completedComparisonNoRelease': (v) =>
    `تم ضغط السياق: ${v?.from ?? ''}% → ${v?.to ?? ''}%`,
  'composerCompression.completedFallback': 'اكتمل ضغط السياق.',
  'composerCompression.noop': 'لا حاجة إلى ضغط السياق.',
  'composerCompression.failed': 'فشل ضغط السياق.',
  'composerCompression.cancelled': 'تم إلغاء ضغط السياق.',
  'composerCompression.interrupted': 'تمت مقاطعة ضغط السياق.',
  'composerCompression.refreshFailed':
    'اكتمل ضغط السياق، لكن تعذّر تحديث الاستخدام.',
  'composerCompression.compactCompletedComparison': (v) =>
    `تم الضغط ${v?.from ?? ''}% → ${v?.to ?? ''}% (-${v?.released ?? ''})`,
  'composerCompression.compactCompletedComparisonNoRelease': (v) =>
    `تم الضغط ${v?.from ?? ''}% → ${v?.to ?? ''}%`,
  'composerCompression.compactCompletedFallback': 'تم ضغط السياق',
  'composerCompression.compactNoop': 'لا حاجة للضغط',
  'composerCompression.compactFailed': 'فشل الضغط',
  'composerCompression.compactCancelled': 'تم إلغاء الضغط',
  'composerCompression.compactInterrupted': 'تمت مقاطعة الضغط',
  'composerCompression.compactRefreshFailed': 'تم الضغط، فشل التحديث',
  'composerCompression.retry': 'إعادة المحاولة',
  'composerCompression.viewDetails': 'عرض التفاصيل',
  'composerCompression.dismiss': 'إغلاق',
  'composerCompression.attachmentsUnsupported':
    'أزل المرفقات قبل استخدام /compress.',
  'composerCompression.customInstructionsUnsupported':
    'لا تدعم الجلسات المُدارة تعليمات مخصصة مع ‎/compress. أدخل ‎/compress وحده.',
};
