/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { arPlural, ruPlural } from '../../utils/plural.js';
import {
  ENVIRONMENT_TASK_MESSAGES_AR,
  ENVIRONMENT_TASK_MESSAGES_EN,
  ENVIRONMENT_TASK_MESSAGES_JA,
  ENVIRONMENT_TASK_MESSAGES_RU,
  ENVIRONMENT_TASK_MESSAGES_ZH,
  ENVIRONMENT_TASK_MESSAGES_ZH_TW,
} from '../panels/environment-task-messages.js';

type MessageEntry =
  | string
  | ((vars?: Record<string, string | number>) => string);

/**
 * Interactive-only strings for the upgraded Background Shell and Monitor
 * detail panels. Replaced with
 * `task-observability-messages.transcript-stub.ts` during `--mode transcript`
 * builds so `/export html` stays lean.
 */
export const TASK_OBSERVABILITY_MESSAGES_EN: Record<string, MessageEntry> = {
  ...ENVIRONMENT_TASK_MESSAGES_EN,
  'tasks.action.stopping': 'Stopping…',
  'tasks.detail.signal': 'Signal',
  'tasks.obs.processState': 'Process state',
  'tasks.obs.state.R': 'Running (R)',
  'tasks.obs.state.S': 'Sleeping (S)',
  'tasks.obs.state.D': 'Disk I/O wait (D)',
  'tasks.obs.state.T': 'Paused (T)',
  'tasks.obs.state.Z': 'Zombie (Z)',
  'tasks.obs.cpuTime': 'CPU time',
  'tasks.obs.cpuActive': (v) => `Active (+${v?.['delta'] ?? ''})`,
  'tasks.obs.cpuIdle': 'Idle',
  'tasks.obs.childProcesses': 'Child processes',
  'tasks.obs.childProcessesOf': (v) =>
    `Child processes (${v?.['shown'] ?? 0} of ${v?.['total'] ?? 0})`,
  'tasks.obs.quietFor': (v) => `No output for ${v?.['duration'] ?? ''}`,
  'tasks.obs.quietWarning':
    'No new output for a while — check process state and CPU activity above.',
  'tasks.obs.redirectedNotice': (v) =>
    `This command contains a stdout redirection to ${v?.['target'] ?? ''}; captured output here may be empty because output is going there.`,
  'tasks.obs.followOn': 'Auto-follow',
  'tasks.obs.followPaused': 'Follow paused',
  'tasks.obs.filterPlaceholder': 'Filter output…',
  'tasks.obs.filterClear': 'Clear filter',
  'tasks.obs.filterMatches': (v) =>
    `${v?.['matched'] ?? 0}/${v?.['total'] ?? 0} lines`,
  'tasks.obs.filterEmpty': 'No lines match the current filter.',
  'tasks.obs.loadMoreTail': 'Load 64 KB',
  'tasks.obs.loadingMoreTail': 'Loading…',
  'tasks.obs.downloadLog': 'Download log',
  'tasks.obs.stoppingNotice': 'Stop signal sent — waiting for process to exit…',
  'tasks.obs.monitorQuota': 'Event quota',
  'tasks.obs.monitorQuotaValue': (v) =>
    `${v?.['count'] ?? 0} / ${v?.['max'] ?? 0}`,
  'tasks.obs.monitorIdleCountdown': 'Idle timeout',
  'tasks.obs.monitorIdleRemaining': (v) => `${v?.['remaining'] ?? ''} left`,
  'tasks.obs.monitorIdleExpiring': 'Expiring…',
  'tasks.obs.monitorSinceLastEvent': 'Since last event',
  'tasks.obs.monitorEventsTitle': 'Recent events',
  'tasks.obs.monitorEventsCount': (v) => `${v?.['count'] ?? 0} buffered`,
  'tasks.obs.monitorEventsFilterMatches': (v) =>
    `${v?.['matched'] ?? 0}/${v?.['total'] ?? 0} events`,
  'tasks.obs.monitorEventsFilterPlaceholder': 'Filter events…',
  'tasks.obs.monitorEventsEmpty': 'No events emitted yet.',
  'tasks.obs.monitorEventsUnsupported':
    'This daemon version does not expose the event buffer. Upgrade the daemon to inspect recent monitor events.',
  'tasks.obs.monitorEventsMcp':
    'Event contents are not shown here. The agent reads them with the mcp_events tool.',
  'tasks.obs.monitorEventsLoadFailed': 'Could not load recent monitor events.',
  'tasks.obs.monitorCopyEvents': 'Copy events',
  'tasks.obs.monitorEventsCopied': 'Copied',
  'tasks.obs.monitorEventsFilterEmpty': 'No events match the current filter.',
};
export const TASK_OBSERVABILITY_MESSAGES_JA: Record<string, MessageEntry> = {
  ...ENVIRONMENT_TASK_MESSAGES_JA,
  'tasks.action.stopping': '停止中…',
  'tasks.detail.signal': 'シグナル',
  'tasks.obs.processState': 'プロセスの状態',
  'tasks.obs.state.R': '実行中 (R)',
  'tasks.obs.state.S': 'スリープ中 (S)',
  'tasks.obs.state.D': 'ディスク I/O 待機 (D)',
  'tasks.obs.state.T': '一時停止中 (T)',
  'tasks.obs.state.Z': 'ゾンビ (Z)',
  'tasks.obs.cpuTime': 'CPU 時間',
  'tasks.obs.cpuActive': (v) => `アクティブ (+${v?.['delta'] ?? ''})`,
  'tasks.obs.cpuIdle': 'アイドル',
  'tasks.obs.childProcesses': '子プロセス',
  'tasks.obs.childProcessesOf': (v) =>
    `子プロセス (${v?.['shown'] ?? 0} / ${v?.['total'] ?? 0})`,
  'tasks.obs.quietFor': (v) => `出力がありません: ${v?.['duration'] ?? ''}`,
  'tasks.obs.quietWarning':
    'しばらく新しい出力がありません — 上のプロセス状態と CPU アクティビティを確認してください。',
  'tasks.obs.redirectedNotice': (v) =>
    `このコマンドには、次の宛先への stdout リダイレクトが含まれています: ${v?.['target'] ?? ''}; 出力はそちらに送られているため、ここでキャプチャされる出力は空になる場合があります。`,
  'tasks.obs.followOn': '自動追従',
  'tasks.obs.followPaused': '追従を一時停止',
  'tasks.obs.filterPlaceholder': '出力を絞り込む…',
  'tasks.obs.filterClear': 'フィルターをクリア',
  'tasks.obs.filterMatches': (v) =>
    `${v?.['matched'] ?? 0}/${v?.['total'] ?? 0} 行`,
  'tasks.obs.filterEmpty': '現在のフィルターに一致する行はありません。',
  'tasks.obs.loadMoreTail': '64 KB を読み込む',
  'tasks.obs.loadingMoreTail': '読み込み中…',
  'tasks.obs.downloadLog': 'ログをダウンロード',
  'tasks.obs.stoppingNotice':
    '停止シグナルを送信しました — プロセスの終了を待っています…',
  'tasks.obs.monitorQuota': 'イベントクォータ',
  'tasks.obs.monitorQuotaValue': (v) =>
    `${v?.['count'] ?? 0} / ${v?.['max'] ?? 0}`,
  'tasks.obs.monitorIdleCountdown': 'アイドルタイムアウト',
  'tasks.obs.monitorIdleRemaining': (v) => `${v?.['remaining'] ?? ''} 残り`,
  'tasks.obs.monitorIdleExpiring': 'まもなく期限切れ…',
  'tasks.obs.monitorSinceLastEvent': '前回のイベントから',
  'tasks.obs.monitorEventsTitle': '最近のイベント',
  'tasks.obs.monitorEventsCount': (v) => `${v?.['count'] ?? 0} バッファ済み`,
  'tasks.obs.monitorEventsFilterMatches': (v) =>
    `${v?.['matched'] ?? 0}/${v?.['total'] ?? 0} 件のイベント`,
  'tasks.obs.monitorEventsFilterPlaceholder': 'イベントをフィルター…',
  'tasks.obs.monitorEventsEmpty': 'イベントはまだ発行されていません。',
  'tasks.obs.monitorEventsUnsupported':
    'このデーモンのバージョンはイベントバッファを公開していません。最近のモニターイベントを確認するには、デーモンをアップグレードしてください。',
  'tasks.obs.monitorEventsMcp':
    'イベントの内容はここには表示されません。エージェントが mcp_events ツールで読み取ります。',
  'tasks.obs.monitorEventsLoadFailed':
    '最近のモニターイベントを読み込めませんでした。',
  'tasks.obs.monitorCopyEvents': 'イベントをコピー',
  'tasks.obs.monitorEventsCopied': 'コピーしました',
  'tasks.obs.monitorEventsFilterEmpty':
    '現在のフィルターに一致するイベントはありません。',
};

export const TASK_OBSERVABILITY_MESSAGES_ZH: Record<string, MessageEntry> = {
  ...ENVIRONMENT_TASK_MESSAGES_ZH,
  'tasks.action.stopping': '正在停止…',
  'tasks.detail.signal': '信号',
  'tasks.obs.processState': '进程状态',
  'tasks.obs.state.R': '运行中 (R)',
  'tasks.obs.state.S': '休眠等待 (S)',
  'tasks.obs.state.D': '磁盘 I/O 等待 (D)',
  'tasks.obs.state.T': '已暂停 (T)',
  'tasks.obs.state.Z': '僵尸态 (Z)',
  'tasks.obs.cpuTime': 'CPU 时间',
  'tasks.obs.cpuActive': (v) => `活跃 (+${v?.['delta'] ?? ''})`,
  'tasks.obs.cpuIdle': '静默',
  'tasks.obs.childProcesses': '子进程树',
  'tasks.obs.childProcessesOf': (v) =>
    `子进程树（显示 ${v?.['shown'] ?? 0}/${v?.['total'] ?? 0}）`,
  'tasks.obs.quietFor': (v) => `已静默 ${v?.['duration'] ?? ''}`,
  'tasks.obs.quietWarning':
    '已有一段时间无新输出 — 请结合上方进程状态与 CPU 活跃度判断是否卡死。',
  'tasks.obs.redirectedNotice': (v) =>
    `该命令包含指向 ${v?.['target'] ?? ''} 的 stdout 重定向；此处捕获输出可能因输出写入该目标而为空。`,
  'tasks.obs.followOn': '自动跟随',
  'tasks.obs.followPaused': '已暂停跟随',
  'tasks.obs.filterPlaceholder': '搜索过滤日志…',
  'tasks.obs.filterClear': '清空过滤',
  'tasks.obs.filterMatches': (v) =>
    `匹配 ${v?.['matched'] ?? 0}/${v?.['total'] ?? 0} 行`,
  'tasks.obs.filterEmpty': '没有匹配当前关键字的日志行。',
  'tasks.obs.loadMoreTail': '加载 64 KB',
  'tasks.obs.loadingMoreTail': '加载中…',
  'tasks.obs.downloadLog': '下载日志',
  'tasks.obs.stoppingNotice': '已发送停止信号，正在等待进程退出…',
  'tasks.obs.monitorQuota': '事件配额',
  'tasks.obs.monitorQuotaValue': (v) =>
    `${v?.['count'] ?? 0} / ${v?.['max'] ?? 0}`,
  'tasks.obs.monitorIdleCountdown': '空闲超时倒计时',
  'tasks.obs.monitorIdleRemaining': (v) => `剩余 ${v?.['remaining'] ?? ''}`,
  'tasks.obs.monitorIdleExpiring': '即将超时…',
  'tasks.obs.monitorSinceLastEvent': '距上次事件',
  'tasks.obs.monitorEventsTitle': '实时事件流',
  'tasks.obs.monitorEventsCount': (v) => `已缓存 ${v?.['count'] ?? 0} 条`,
  'tasks.obs.monitorEventsFilterMatches': (v) =>
    `匹配 ${v?.['matched'] ?? 0}/${v?.['total'] ?? 0} 条事件`,
  'tasks.obs.monitorEventsFilterPlaceholder': '搜索事件…',
  'tasks.obs.monitorEventsEmpty': '暂无事件。',
  'tasks.obs.monitorEventsUnsupported':
    '当前 Daemon 版本未提供事件缓冲，升级后可查看最近事件流。',
  'tasks.obs.monitorEventsMcp':
    '此处不显示事件内容，由 Agent 通过 mcp_events 工具读取。',
  'tasks.obs.monitorEventsLoadFailed': '无法加载最近事件流。',
  'tasks.obs.monitorCopyEvents': '复制事件',
  'tasks.obs.monitorEventsCopied': '已复制',
  'tasks.obs.monitorEventsFilterEmpty': '没有匹配当前关键字的事件。',
};

export const TASK_OBSERVABILITY_MESSAGES_ZH_TW: Record<string, MessageEntry> = {
  ...ENVIRONMENT_TASK_MESSAGES_ZH_TW,
  'tasks.action.stopping': '正在停止…',
  'tasks.detail.signal': '訊號',
  'tasks.obs.processState': '處理程序狀態',
  'tasks.obs.state.R': '執行中 (R)',
  'tasks.obs.state.S': '休眠等待 (S)',
  'tasks.obs.state.D': '磁碟 I/O 等待 (D)',
  'tasks.obs.state.T': '已暫停 (T)',
  'tasks.obs.state.Z': '殭屍狀態 (Z)',
  'tasks.obs.cpuTime': 'CPU 時間',
  'tasks.obs.cpuActive': (v) => `活躍 (+${v?.['delta'] ?? ''})`,
  'tasks.obs.cpuIdle': '靜默',
  'tasks.obs.childProcesses': '子處理程序樹',
  'tasks.obs.childProcessesOf': (v) =>
    `子處理程序樹（顯示 ${v?.['shown'] ?? 0}/${v?.['total'] ?? 0}）`,
  'tasks.obs.quietFor': (v) => `已靜默 ${v?.['duration'] ?? ''}`,
  'tasks.obs.quietWarning':
    '已有一段時間無新輸出 — 請結合上方處理程序狀態與 CPU 活躍度判斷是否卡死。',
  'tasks.obs.redirectedNotice': (v) =>
    `此命令包含指向 ${v?.['target'] ?? ''} 的 stdout 重新導向；此處擷取輸出可能因輸出寫入該目標而為空。`,
  'tasks.obs.followOn': '自動跟隨',
  'tasks.obs.followPaused': '已暫停跟隨',
  'tasks.obs.filterPlaceholder': '搜尋過濾日誌…',
  'tasks.obs.filterClear': '清除過濾',
  'tasks.obs.filterMatches': (v) =>
    `符合 ${v?.['matched'] ?? 0}/${v?.['total'] ?? 0} 行`,
  'tasks.obs.filterEmpty': '沒有符合目前關鍵字的日誌行。',
  'tasks.obs.loadMoreTail': '載入 64 KB',
  'tasks.obs.loadingMoreTail': '載入中…',
  'tasks.obs.downloadLog': '下載日誌',
  'tasks.obs.stoppingNotice': '已傳送停止訊號，正在等待處理程序結束…',
  'tasks.obs.monitorQuota': '事件配額',
  'tasks.obs.monitorQuotaValue': (v) =>
    `${v?.['count'] ?? 0} / ${v?.['max'] ?? 0}`,
  'tasks.obs.monitorIdleCountdown': '閒置逾時倒數',
  'tasks.obs.monitorIdleRemaining': (v) => `剩餘 ${v?.['remaining'] ?? ''}`,
  'tasks.obs.monitorIdleExpiring': '即將逾時…',
  'tasks.obs.monitorSinceLastEvent': '距上次事件',
  'tasks.obs.monitorEventsTitle': '即時事件流',
  'tasks.obs.monitorEventsCount': (v) => `已快取 ${v?.['count'] ?? 0} 筆`,
  'tasks.obs.monitorEventsFilterMatches': (v) =>
    `符合 ${v?.['matched'] ?? 0}/${v?.['total'] ?? 0} 筆事件`,
  'tasks.obs.monitorEventsFilterPlaceholder': '搜尋事件…',
  'tasks.obs.monitorEventsEmpty': '暫無事件。',
  'tasks.obs.monitorEventsUnsupported':
    '目前 Daemon 版本未提供事件緩衝，升級後可檢視最近事件流。',
  'tasks.obs.monitorEventsMcp':
    '此處不顯示事件內容，由 Agent 透過 mcp_events 工具讀取。',
  'tasks.obs.monitorEventsLoadFailed': '無法載入最近事件流。',
  'tasks.obs.monitorCopyEvents': '複製事件',
  'tasks.obs.monitorEventsCopied': '已複製',
  'tasks.obs.monitorEventsFilterEmpty': '沒有符合目前關鍵字的事件。',
};

export const TASK_OBSERVABILITY_MESSAGES_RU: Record<string, MessageEntry> = {
  ...ENVIRONMENT_TASK_MESSAGES_RU,
  'tasks.action.stopping': 'Остановка…',
  'tasks.detail.signal': 'Сигнал',
  'tasks.obs.processState': 'Состояние процесса',
  'tasks.obs.state.R': 'Выполняется (R)',
  'tasks.obs.state.S': 'Ожидание (S)',
  'tasks.obs.state.D': 'Ожидание I/O (D)',
  'tasks.obs.state.T': 'Приостановлен (T)',
  'tasks.obs.state.Z': 'Зомби (Z)',
  'tasks.obs.cpuTime': 'Время ЦП',
  'tasks.obs.cpuActive': (v) => `Активен (+${v?.['delta'] ?? ''})`,
  'tasks.obs.cpuIdle': 'Простой',
  'tasks.obs.childProcesses': 'Дочерние процессы',
  'tasks.obs.childProcessesOf': (v) =>
    `Дочерние процессы (${v?.['shown'] ?? 0} из ${v?.['total'] ?? 0})`,
  'tasks.obs.quietFor': (v) => `Нет вывода ${v?.['duration'] ?? ''}`,
  'tasks.obs.quietWarning':
    'Некоторое время нет нового вывода — проверьте состояние процесса и активность ЦП выше.',
  'tasks.obs.redirectedNotice': (v) =>
    `Команда содержит перенаправление стандартного вывода в ${v?.['target'] ?? ''}; захваченный вывод здесь может быть пустым, потому что вывод уходит туда.`,
  'tasks.obs.followOn': 'Автопрокрутка',
  'tasks.obs.followPaused': 'Прокрутка на паузе',
  'tasks.obs.filterPlaceholder': 'Фильтр вывода…',
  'tasks.obs.filterClear': 'Сбросить фильтр',
  'tasks.obs.filterMatches': (v) =>
    `${v?.['matched'] ?? 0}/${v?.['total'] ?? 0} ${ruPlural(v?.['total'], 'строка', 'строки', 'строк')}`,
  'tasks.obs.filterEmpty': 'Нет строк, соответствующих фильтру.',
  'tasks.obs.loadMoreTail': 'Загрузить 64 КБ',
  'tasks.obs.loadingMoreTail': 'Загрузка…',
  'tasks.obs.downloadLog': 'Скачать лог',
  'tasks.obs.stoppingNotice':
    'Сигнал остановки отправлен — ожидание завершения процесса…',
  'tasks.obs.monitorQuota': 'Квота событий',
  'tasks.obs.monitorQuotaValue': (v) =>
    `${v?.['count'] ?? 0} / ${v?.['max'] ?? 0}`,
  'tasks.obs.monitorIdleCountdown': 'Тайм-аут простоя',
  'tasks.obs.monitorIdleRemaining': (v) => `осталось ${v?.['remaining'] ?? ''}`,
  'tasks.obs.monitorIdleExpiring': 'Истекает…',
  'tasks.obs.monitorSinceLastEvent': 'С последнего события',
  'tasks.obs.monitorEventsTitle': 'Последние события',
  'tasks.obs.monitorEventsCount': (v) => `В буфере: ${v?.['count'] ?? 0}`,
  'tasks.obs.monitorEventsFilterMatches': (v) =>
    `${v?.['matched'] ?? 0}/${v?.['total'] ?? 0} ${ruPlural(v?.['total'], 'событие', 'события', 'событий')}`,
  'tasks.obs.monitorEventsFilterPlaceholder': 'Фильтр событий…',
  'tasks.obs.monitorEventsEmpty': 'Событий пока нет.',
  'tasks.obs.monitorEventsUnsupported':
    'Эта версия демона не передаёт буфер событий. Обновите демон для просмотра последних событий.',
  'tasks.obs.monitorEventsMcp':
    'Содержимое событий здесь не отображается. Агент читает его с помощью инструмента mcp_events.',
  'tasks.obs.monitorEventsLoadFailed':
    'Не удалось загрузить последние события.',
  'tasks.obs.monitorCopyEvents': 'Копировать события',
  'tasks.obs.monitorEventsCopied': 'Скопировано',
  'tasks.obs.monitorEventsFilterEmpty': 'Нет событий, соответствующих фильтру.',
};

export const TASK_OBSERVABILITY_MESSAGES_AR: Record<string, MessageEntry> = {
  ...ENVIRONMENT_TASK_MESSAGES_AR,
  'tasks.action.stopping': 'جارٍ الإيقاف…',
  'tasks.detail.signal': 'الإشارة',
  'tasks.obs.processState': 'حالة العملية',
  'tasks.obs.state.R': 'قيد التشغيل (R)',
  'tasks.obs.state.S': 'في وضع السكون (S)',
  'tasks.obs.state.D': 'بانتظار الإدخال/الإخراج (D)',
  'tasks.obs.state.T': 'متوقف مؤقتاً (T)',
  'tasks.obs.state.Z': 'عملية معلقة (Z)',
  'tasks.obs.cpuTime': 'وقت المعالج',
  'tasks.obs.cpuActive': (v) => `نشط (+${v?.['delta'] ?? ''})`,
  'tasks.obs.cpuIdle': 'خامل',
  'tasks.obs.childProcesses': 'العمليات الفرعية',
  'tasks.obs.childProcessesOf': (v) =>
    `العمليات الفرعية (${v?.['shown'] ?? 0} من ${v?.['total'] ?? 0})`,
  'tasks.obs.quietFor': (v) => `لا يوجد مخرج منذ ${v?.['duration'] ?? ''}`,
  'tasks.obs.quietWarning':
    'لا يوجد مخرج جديد منذ فترة — تحقق من حالة العملية ونشاط المعالج أعلاه.',
  'tasks.obs.redirectedNotice': (v) =>
    `يحتوي هذا الأمر على إعادة توجيه للمخرج القياسي إلى ${v?.['target'] ?? ''}؛ قد يكون المخرج الملتقط هنا فارغاً لأن الإخراج يذهب إلى هناك.`,
  'tasks.obs.followOn': 'متابعة تلقائية',
  'tasks.obs.followPaused': 'المتابعة متوقفة',
  'tasks.obs.filterPlaceholder': 'تصفية المخرج…',
  'tasks.obs.filterClear': 'مسح التصفية',
  'tasks.obs.filterMatches': (v) =>
    `${v?.['matched'] ?? 0}/${v?.['total'] ?? 0} ${arPlural(v?.['total'], 'أسطر', 'سطر واحد', 'سطران', 'أسطر', 'سطراً', 'سطر')}`,
  'tasks.obs.filterEmpty': 'لا توجد أسطر تطابق عامل التصفية الحالي.',
  'tasks.obs.loadMoreTail': 'تحميل 64 كيلوبايت',
  'tasks.obs.loadingMoreTail': 'جارٍ التحميل…',
  'tasks.obs.downloadLog': 'تنزيل السجل',
  'tasks.obs.stoppingNotice': 'تم إرسال إشارة الإيقاف — بانتظار إنهاء العملية…',
  'tasks.obs.monitorQuota': 'حصة الأحداث',
  'tasks.obs.monitorQuotaValue': (v) =>
    `${v?.['count'] ?? 0} / ${v?.['max'] ?? 0}`,
  'tasks.obs.monitorIdleCountdown': 'مهلة الخمول',
  'tasks.obs.monitorIdleRemaining': (v) => `متبقي ${v?.['remaining'] ?? ''}`,
  'tasks.obs.monitorIdleExpiring': 'يوشك على الانتهاء…',
  'tasks.obs.monitorSinceLastEvent': 'منذ آخر حدث',
  'tasks.obs.monitorEventsTitle': 'الأحداث الأخيرة',
  'tasks.obs.monitorEventsCount': (v) =>
    arPlural(
      v?.['count'],
      'لا أحداث مخزنة',
      'حدث واحد مخزن',
      'حدثان مخزنان',
      `${v?.['count'] ?? 0} أحداث مخزنة`,
      `${v?.['count'] ?? 0} حدثاً مخزناً`,
      `${v?.['count'] ?? 0} حدث مخزن`,
    ),
  'tasks.obs.monitorEventsFilterMatches': (v) =>
    `${v?.['matched'] ?? 0}/${v?.['total'] ?? 0} ${arPlural(v?.['total'], 'أحداث', 'حدث واحد', 'حدثان', 'أحداث', 'حدثاً', 'حدث')}`,
  'tasks.obs.monitorEventsFilterPlaceholder': 'تصفية الأحداث…',
  'tasks.obs.monitorEventsEmpty': 'لم تصدر أي أحداث بعد.',
  'tasks.obs.monitorEventsUnsupported':
    'لا يوفر إصدار الخدمة الحالي ذاكرة مؤقتة للأحداث. قم بالترقية لعرض الأحداث الأخيرة.',
  'tasks.obs.monitorEventsMcp':
    'لا يُعرض محتوى الأحداث هنا. يقرؤه الوكيل باستخدام أداة mcp_events.',
  'tasks.obs.monitorEventsLoadFailed': 'تعذر تحميل الأحداث الأخيرة.',
  'tasks.obs.monitorCopyEvents': 'نسخ الأحداث',
  'tasks.obs.monitorEventsCopied': 'تم النسخ',
  'tasks.obs.monitorEventsFilterEmpty':
    'لا توجد أحداث تطابق عامل التصفية الحالي.',
};
