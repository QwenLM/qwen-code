/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

type ContextCompressionUxMessage =
  | string
  | ((vars?: Record<string, string | number>) => string);

export function contextCompressionDisabledReasonMessageKey(
  reason: string,
): string {
  return `contextCompressionUx.disabled.${reason}`;
}

export const CONTEXT_COMPRESSION_UX_MESSAGES_EN: Record<
  string,
  ContextCompressionUxMessage
> = {
  'contextCompressionUx.compressing': 'Compressing context…',
  'contextCompressionUx.elapsedSeconds': (v) => `${v?.seconds ?? 0}s`,
  'contextCompressionUx.cancel': 'Cancel compression',
  'contextCompressionUx.cancelling': 'Cancelling…',
  'contextCompressionUx.retry': 'Retry',
  'contextCompressionUx.completedComparison': (v) =>
    `Compressed: ${v?.from ?? ''} → ${v?.to ?? ''} (released ${v?.tokens ?? ''} tokens)`,
  'contextCompressionUx.completedTokens': (v) =>
    `Compressed: ${v?.from ?? ''} → ${v?.to ?? ''} tokens`,
  'contextCompressionUx.failedWithMessage': (v) =>
    `Compression failed: ${v?.message ?? ''}`,
  'contextCompressionUx.disabled.disconnected':
    'Session disconnected. Reconnect to compress context.',
  'contextCompressionUx.disabled.loading':
    'Session transcript is loading. Wait before compressing context.',
  'contextCompressionUx.disabled.catching_up':
    'Session is catching up. Wait before compressing context.',
  'contextCompressionUx.disabled.busy':
    'A turn is running. Wait for it to finish before compressing context.',
  'contextCompressionUx.disabled.write_blocked':
    'A pending change blocks writes. Resolve it before compressing context.',
  'contextCompressionUx.disabled.commands_loading':
    'Loading available commands. Wait before compressing context.',
  'contextCompressionUx.disabled.goal_loading':
    'Loading the Goal state. Wait before compressing context.',
  'contextCompressionUx.disabled.goal_blocked':
    'A Goal is active. Pause or finish it before compressing context.',
  'contextCompressionUx.disabled.unsupported':
    'This backend does not support compressing context.',
};
export const CONTEXT_COMPRESSION_UX_MESSAGES_JA: Record<
  string,
  ContextCompressionUxMessage
> = {
  'contextCompressionUx.compressing': 'コンテキストを圧縮中…',
  'contextCompressionUx.elapsedSeconds': (v) => `${v?.seconds ?? 0}s`,
  'contextCompressionUx.cancel': '圧縮をキャンセル',
  'contextCompressionUx.cancelling': 'キャンセル中…',
  'contextCompressionUx.retry': '再試行',
  'contextCompressionUx.completedComparison': (v) =>
    `圧縮: ${v?.from ?? ''} → ${v?.to ?? ''} (リリース ${v?.tokens ?? ''} トークン)`,
  'contextCompressionUx.completedTokens': (v) =>
    `圧縮: ${v?.from ?? ''} → ${v?.to ?? ''} トークン`,
  'contextCompressionUx.failedWithMessage': (v) =>
    `圧縮に失敗しました: ${v?.message ?? ''}`,
  'contextCompressionUx.disabled.disconnected':
    'セッションが切断されました。コンテキストを圧縮するには再接続してください。',
  'contextCompressionUx.disabled.loading':
    'セッションのトランスクリプトを読み込み中です。コンテキストを圧縮する前にお待ちください。',
  'contextCompressionUx.disabled.catching_up':
    'セッションが追いつく処理中です。コンテキストを圧縮する前にお待ちください。',
  'contextCompressionUx.disabled.busy':
    'ターンが実行中です。コンテキストを圧縮する前に、完了を待ってください。',
  'contextCompressionUx.disabled.write_blocked':
    '保留中の変更が書き込みをブロックしています。コンテキストを圧縮する前に解決してください。',
  'contextCompressionUx.disabled.commands_loading':
    '利用可能なコマンドを読み込み中です。コンテキストを圧縮する前にお待ちください。',
  'contextCompressionUx.disabled.goal_loading':
    'Goal の状態を読み込み中です。コンテキストを圧縮する前にお待ちください。',
  'contextCompressionUx.disabled.goal_blocked':
    'ゴールが実行中です。コンテキストを圧縮する前に、一時停止または完了してください。',
  'contextCompressionUx.disabled.unsupported':
    'このバックエンドはコンテキストの圧縮をサポートしていません。',
};

export const CONTEXT_COMPRESSION_UX_MESSAGES_ZH: Record<
  string,
  ContextCompressionUxMessage
> = {
  'contextCompressionUx.compressing': '正在压缩上下文…',
  'contextCompressionUx.elapsedSeconds': (v) => `${v?.seconds ?? 0}s`,
  'contextCompressionUx.cancel': '取消压缩',
  'contextCompressionUx.cancelling': '正在取消…',
  'contextCompressionUx.retry': '重试',
  'contextCompressionUx.completedComparison': (v) =>
    `已压缩：${v?.from ?? ''} → ${v?.to ?? ''}（释放 ${v?.tokens ?? ''} tokens）`,
  'contextCompressionUx.completedTokens': (v) =>
    `已压缩：${v?.from ?? ''} → ${v?.to ?? ''} tokens`,
  'contextCompressionUx.failedWithMessage': (v) =>
    `压缩失败：${v?.message ?? ''}`,
  'contextCompressionUx.disabled.disconnected':
    '会话已断开，请重新连接后再压缩上下文。',
  'contextCompressionUx.disabled.loading':
    '会话记录正在加载，请稍后再压缩上下文。',
  'contextCompressionUx.disabled.catching_up':
    '会话正在追赶进度，请稍后再压缩上下文。',
  'contextCompressionUx.disabled.busy':
    '当前轮次仍在进行，请等待结束后再压缩上下文。',
  'contextCompressionUx.disabled.write_blocked':
    '有未处理的写入变更被阻止，请先处理后再压缩上下文。',
  'contextCompressionUx.disabled.commands_loading':
    '正在加载可用命令，请稍后再压缩上下文。',
  'contextCompressionUx.disabled.goal_loading':
    '正在加载 Goal 状态，请稍后再压缩上下文。',
  'contextCompressionUx.disabled.goal_blocked':
    '当前 Goal 正在运行，请先暂停或完成后再压缩上下文。',
  'contextCompressionUx.disabled.unsupported': '此后端不支持压缩上下文。',
};

export const CONTEXT_COMPRESSION_UX_MESSAGES_ZH_TW: Record<
  string,
  ContextCompressionUxMessage
> = {
  'contextCompressionUx.compressing': '正在壓縮上下文…',
  'contextCompressionUx.elapsedSeconds': (v) => `${v?.seconds ?? 0}s`,
  'contextCompressionUx.cancel': '取消壓縮',
  'contextCompressionUx.cancelling': '正在取消…',
  'contextCompressionUx.retry': '重試',
  'contextCompressionUx.completedComparison': (v) =>
    `已壓縮：${v?.from ?? ''} → ${v?.to ?? ''}（釋放 ${v?.tokens ?? ''} tokens）`,
  'contextCompressionUx.completedTokens': (v) =>
    `已壓縮：${v?.from ?? ''} → ${v?.to ?? ''} tokens`,
  'contextCompressionUx.failedWithMessage': (v) =>
    `壓縮失敗：${v?.message ?? ''}`,
  'contextCompressionUx.disabled.disconnected':
    '會話已中斷連線，請重新連線後再壓縮上下文。',
  'contextCompressionUx.disabled.loading':
    '會話記錄正在載入，請稍後再壓縮上下文。',
  'contextCompressionUx.disabled.catching_up':
    '會話正在追趕進度，請稍後再壓縮上下文。',
  'contextCompressionUx.disabled.busy':
    '目前輪次仍在進行，請等待結束後再壓縮上下文。',
  'contextCompressionUx.disabled.write_blocked':
    '有未處理的寫入變更被封鎖，請先處理後再壓縮上下文。',
  'contextCompressionUx.disabled.commands_loading':
    '正在載入可用指令，請稍後再壓縮上下文。',
  'contextCompressionUx.disabled.goal_loading':
    '正在載入 Goal 狀態，請稍後再壓縮上下文。',
  'contextCompressionUx.disabled.goal_blocked':
    '目前 Goal 正在執行，請先暫停或完成後再壓縮上下文。',
  'contextCompressionUx.disabled.unsupported': '此後端不支援壓縮上下文。',
};

export const CONTEXT_COMPRESSION_UX_MESSAGES_RU: Record<
  string,
  ContextCompressionUxMessage
> = {
  'contextCompressionUx.compressing': 'Сжатие контекста…',
  'contextCompressionUx.elapsedSeconds': (v) => `${v?.seconds ?? 0} с`,
  'contextCompressionUx.cancel': 'Отменить сжатие',
  'contextCompressionUx.cancelling': 'Отмена…',
  'contextCompressionUx.retry': 'Повторить',
  'contextCompressionUx.completedComparison': (v) =>
    `Сжато: ${v?.from ?? ''} → ${v?.to ?? ''} (освобождено ${v?.tokens ?? ''} токенов)`,
  'contextCompressionUx.completedTokens': (v) =>
    `Сжато: ${v?.from ?? ''} → ${v?.to ?? ''} токенов`,
  'contextCompressionUx.failedWithMessage': (v) =>
    `Сжатие не удалось: ${v?.message ?? ''}`,
  'contextCompressionUx.disabled.disconnected':
    'Сессия отключена. Подключитесь снова, чтобы сжать контекст.',
  'contextCompressionUx.disabled.loading':
    'Транскрипт сессии загружается. Подождите перед сжатием контекста.',
  'contextCompressionUx.disabled.catching_up':
    'Сессия синхронизируется. Подождите перед сжатием контекста.',
  'contextCompressionUx.disabled.busy':
    'Идёт ход. Дождитесь его завершения перед сжатием контекста.',
  'contextCompressionUx.disabled.write_blocked':
    'Ожидающее изменение блокирует запись. Устраните его перед сжатием контекста.',
  'contextCompressionUx.disabled.commands_loading':
    'Загружаются доступные команды. Подождите перед сжатием контекста.',
  'contextCompressionUx.disabled.goal_loading':
    'Загружается состояние Goal. Подождите перед сжатием контекста.',
  'contextCompressionUx.disabled.goal_blocked':
    'Активна цель Goal. Приостановите или завершите её перед сжатием контекста.',
  'contextCompressionUx.disabled.unsupported':
    'Этот бэкенд не поддерживает сжатие контекста.',
};

export const CONTEXT_COMPRESSION_UX_MESSAGES_AR: Record<
  string,
  ContextCompressionUxMessage
> = {
  'contextCompressionUx.compressing': 'جارٍ ضغط السياق…',
  'contextCompressionUx.elapsedSeconds': (v) => `${v?.seconds ?? 0} ث`,
  'contextCompressionUx.cancel': 'إلغاء الضغط',
  'contextCompressionUx.cancelling': 'جارٍ الإلغاء…',
  'contextCompressionUx.retry': 'إعادة المحاولة',
  'contextCompressionUx.completedComparison': (v) =>
    `تم الضغط: ${v?.from ?? ''} → ${v?.to ?? ''} (تم تحرير ${v?.tokens ?? ''} رمزًا)`,
  'contextCompressionUx.completedTokens': (v) =>
    `تم الضغط: ${v?.from ?? ''} → ${v?.to ?? ''} رمزًا`,
  'contextCompressionUx.failedWithMessage': (v) =>
    `فشل الضغط: ${v?.message ?? ''}`,
  'contextCompressionUx.disabled.disconnected':
    'تم قطع الاتصال بالجلسة. أعد الاتصال قبل ضغط السياق.',
  'contextCompressionUx.disabled.loading':
    'يجري تحميل سجل الجلسة. انتظر قبل ضغط السياق.',
  'contextCompressionUx.disabled.catching_up':
    'الجلسة تلحق بالتقدم. انتظر قبل ضغط السياق.',
  'contextCompressionUx.disabled.busy':
    'هناك دور قيد التشغيل. انتظر حتى ينتهي قبل ضغط السياق.',
  'contextCompressionUx.disabled.write_blocked':
    'هناك تغيير معلّق يحجب الكتابة. عالجه قبل ضغط السياق.',
  'contextCompressionUx.disabled.commands_loading':
    'جارٍ تحميل الأوامر المتاحة. انتظر قبل ضغط السياق.',
  'contextCompressionUx.disabled.goal_loading':
    'جارٍ تحميل حالة Goal. انتظر قبل ضغط السياق.',
  'contextCompressionUx.disabled.goal_blocked':
    'هناك هدف Goal نشط. أوقفه أو أكمله قبل ضغط السياق.',
  'contextCompressionUx.disabled.unsupported': 'هذا الخادم لا يدعم ضغط السياق.',
};
