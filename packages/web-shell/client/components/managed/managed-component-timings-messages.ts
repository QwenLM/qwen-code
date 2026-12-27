/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useMemo } from 'react';
import { useI18n, type WebShellLanguage } from '../../i18n';
import type { ManagedComponentTimingGroupId } from './managed-component-timings-types';

type LocaleEntry = readonly [
  en: string,
  zhCN: string,
  zhTW: string,
  ru: string,
  ar: string,
  ja: string,
];

const LANGUAGE_INDEX: Record<WebShellLanguage, number> = {
  en: 0,
  'zh-CN': 1,
  'zh-TW': 2,
  ru: 3,
  ar: 4,

  ja: 5,
};

export const MANAGED_COMPONENT_TIMINGS_MESSAGES = {
  sectionTitle: [
    'Component timings',
    '组件调用耗时',
    '元件呼叫耗時',
    'Тайминги компонентов',
    'أزمنة المكوّنات',
    'コンポーネント処理時間',
  ],
  expandSummary: [
    'Expand to inspect process-memory timings',
    '展开查看进程内存调用耗时',
    '展開檢視行程記憶體呼叫耗時',
    'Раскройте для просмотра таймингов в памяти процесса',
    'وسّع لعرض أزمنة الذاكرة لهذه العملية',
    '展開してプロセスメモリのタイミングを確認',
  ],
  scopeBadge: [
    'process_memory',
    'process_memory',
    'process_memory',
    'process_memory',
    'process_memory',
    'process_memory',
  ],
  overlapAndScopeNotice: [
    'Cross-component timings overlap with model and tool durations and cannot be summed directly. Data reflects only the current server process memory window (process_memory) and resets on restart.',
    '组件间调用耗时与模型/工具耗时存在嵌套重叠，不可直接相加；数据仅来自当前服务端进程内存窗口（process_memory），进程重启后重置。',
    '元件間呼叫耗時與模型/工具耗時存在巢狀重疊，不可直接相加；資料僅來自目前伺服端行程記憶體視窗（process_memory），行程重啟後重置。',
    'Тайминги межкомпонентных вызовов перекрываются с длительностью вызовов модели и инструментов и не суммируются напрямую. Данные отражают только окно памяти текущего процесса сервера (process_memory) и сбрасываются при перезапуске.',
    'تتداخل أزمنة الاستدعاءات بين المكوّنات مع مدة النموذج والأدوات ولا يمكن جمعها مباشرة. تعكس البيانات نافذة ذاكرة عملية الخادم الحالية فقط (process_memory) وتُعاد تهيئتها عند إعادة التشغيل.',
    'コンポーネント間の処理時間はモデルやツールの所要時間と重複するため、そのまま合計することはできません。データは現在のサーバープロセスのメモリウィンドウ (process_memory) のみを反映し、再起動時にリセットされます。',
  ],
  truncatedNotice: [
    'Some timing samples were truncated to fit the bounded in-memory buffer.',
    '部分调用样本因内存缓冲区容量上限已截断。',
    '部分呼叫樣本因記憶體緩衝區容量上限已截斷。',
    'Часть выборок таймингов была усечена из‑за ограниченного буфера в памяти.',
    'تم اقتطاع بعض عينات التوقيت لتناسب سعة المخزن المؤقت المحدود في الذاكرة.',
    '上限のあるメモリ内バッファに収めるため、一部のタイミングサンプルは切り捨てられました。',
  ],
  loading: [
    'Loading…',
    '加载中…',
    '載入中…',
    'Загрузка…',
    'جارٍ التحميل…',
    '読み込み中…',
  ],
  refresh: ['Refresh', '刷新', '重新整理', 'Обновить', 'تحديث', '更新'],
  retry: ['Retry', '重试', '重試', 'Повторить', 'إعادة المحاولة', '再試行'],
  loadFailed: [
    'Could not load component timings.',
    '无法加载组件调用耗时。',
    '無法載入元件呼叫耗時。',
    'Не удалось загрузить тайминги компонентов.',
    'تعذر تحميل أزمنة المكوّنات.',
    'コンポーネント処理時間を読み込めませんでした。',
  ],
  notRecorded: [
    'No component timing observations have been recorded for this session in the current process window.',
    '当前进程窗口内尚无此会话的组件调用耗时记录。',
    '目前行程視窗內尚無此會話的元件呼叫耗時記錄。',
    'В текущем окне процесса для этой сессии ещё нет записей таймингов компонентов.',
    'لم تُسجّل أي ملاحظات لأزمنة المكوّنات لهذه الجلسة في نافذة العملية الحالية.',
    '現在のプロセス期間では、このセッションのコンポーネント計測時間の観測データは記録されていません。',
  ],
  disabled: [
    'Component timing collection is disabled on this server.',
    '当前服务端已关闭组件耗时采集。',
    '目前伺服端已關閉元件耗時採集。',
    'Сбор таймингов компонентов отключён на этом сервере.',
    'جمع أزمنة المكوّنات معطّل على هذا الخادم.',
    'このサーバーではコンポーネント処理時間の収集が無効になっています。',
  ],
  unavailable: [
    'Component timings are unavailable for this session.',
    '当前会话的组件调用耗时不可用。',
    '目前會話的元件呼叫耗時不可用。',
    'Тайминги компонентов недоступны для этой сессии.',
    'أزمنة المكوّنات غير متاحة لهذه الجلسة.',
    'このセッションではコンポーネント処理時間を利用できません。',
  ],
  capturedSince: [
    'Window start',
    '窗口起始',
    '視窗起始',
    'Начало окна',
    'بداية النافذة',
    'ウィンドウ開始',
  ],
  updatedAt: [
    'Updated',
    '更新时间',
    '更新時間',
    'Обновлено',
    'آخر تحديث',
    '更新済み',
  ],
  groupsHeading: [
    'Component call groups',
    '组件调用组聚合',
    '元件呼叫組彙總',
    'Группы вызовов компонентов',
    'مجموعات استدعاء المكوّنات',
    'コンポーネント呼び出しグループ',
  ],
  emptyGroups: [
    'No component group calls recorded yet.',
    '暂无组件调用组记录。',
    '尚無元件呼叫組記錄。',
    'Вызовов групп компонентов пока нет.',
    'لا توجد استدعاءات لمجموعات المكوّنات بعد.',
    'コンポーネントグループの呼び出しはまだ記録されていません。',
  ],
  colGroup: ['Group', '组件组', '元件組', 'Группа', 'المجموعة', 'グループ'],
  colCount: ['Calls', '次数', '次數', 'Вызовы', 'العدد', '呼び出し'],
  colTotal: ['Total', '总耗时', '總耗時', 'Всего', 'الإجمالي', '合計'],
  colAvg: ['Avg', '均值', '均值', 'Средн.', 'المتوسط', '平均'],
  colMax: ['Max', '最大耗时', '最大耗時', 'Макс.', 'الأقصى', '最大'],
  colErrors: ['Errors', '错误数', '錯誤數', 'Ошибки', 'الأخطاء', 'エラー'],
  colPhases: [
    'Phase breakdown',
    '阶段细分',
    '階段細分',
    'Разбивка по фазам',
    'تفصيل المراحل',
    'フェーズ別内訳',
  ],
  slowCallsHeading: [
    'Recent slowest calls',
    '最近慢调用 Top',
    '最近慢呼叫 Top',
    'Недавние медленные вызовы',
    'أبطأ الاستدعاءات الأخيرة',
    '最近の最も遅い呼び出し',
  ],
  emptySlowCalls: [
    'No slow calls recorded in this window.',
    '当前窗口内暂无慢调用记录。',
    '目前視窗內尚無慢呼叫記錄。',
    'Медленных вызовов в этом окне не зафиксировано.',
    'لم تُسجّل استدعاءات بطيئة في هذه النافذة.',
    'この期間に低速な呼び出しは記録されていません。',
  ],
  colSpan: ['Span', 'Span', 'Span', 'Span', 'النطاق', 'スパン'],
  colRoute: ['Route', '路由', '路由', 'Маршрут', 'المسار', 'ルート'],
  colDuration: [
    'Duration',
    '耗时',
    '耗時',
    'Длительность',
    'المدة',
    '所要時間',
  ],
  colOutcome: ['Outcome', '结果', '結果', 'Исход', 'النتيجة', '結果'],
  colStartedAt: [
    'Started',
    '开始时间',
    '開始時間',
    'Начало',
    'البدء',
    '開始済み',
  ],
  recentTurnsHeading: [
    'Recent turns & traces',
    '最近 Turn 与 Trace',
    '最近 Turn 與 Trace',
    'Недавние ходы и трассировки',
    'الجولات والتتبّعات الأخيرة',
    '最近のターンとトレース',
  ],
  emptyTurns: [
    'No recent turns recorded yet.',
    '暂无最近 Turn 记录。',
    '尚無最近 Turn 記錄。',
    'Недавних ходов пока нет.',
    'لا توجد جولات حديثة مسجّلة بعد.',
    '最近のターンはまだ記録されていません。',
  ],
  colTurn: ['Turn', 'Turn', 'Turn', 'Ход', 'الجولة', 'ターン'],
  colStatus: ['Status', '状态', '狀態', 'Статус', 'الحالة', 'ステータス'],
  colTraceId: [
    'Trace ID',
    'Trace ID',
    'Trace ID',
    'Trace ID',
    'معرّف التتبّع',
    'トレース ID',
  ],
  inProgress: [
    'In progress',
    '进行中',
    '進行中',
    'Выполняется',
    'قيد التنفيذ',
    '進行中',
  ],
  copyTraceId: [
    'Copy Trace ID',
    '复制 Trace ID',
    '複製 Trace ID',
    'Копировать Trace ID',
    'نسخ معرّف التتبّع',
    'トレース ID をコピー',
  ],
  copied: [
    'Copied',
    '已复制',
    '已複製',
    'Скопировано',
    'تم النسخ',
    'コピーしました',
  ],
  copyFailed: [
    'Copy failed',
    '复制失败',
    '複製失敗',
    'Не удалось скопировать',
    'فشل النسخ',
    'コピーに失敗しました',
  ],
  openTrace: [
    'Open trace',
    '打开 Trace',
    '開啟 Trace',
    'Открыть трассировку',
    'فتح التتبّع',
    'トレースを開く',
  ],
  noTraceId: ['—', '—', '—', '—', '—', '—'],
  callsUnit: ['calls', '次调用', '次呼叫', 'выз.', 'استدعاء', 'calls'],
  errorsUnit: ['errors', '错误', '錯誤', 'ош.', 'أخطاء', 'errors'],
  group_harness: [
    'Harness',
    'Harness',
    'Harness',
    'Harness',
    'Harness',
    'ハーネス',
  ],
  group_runtime_worker: [
    'Runtime Worker',
    'Runtime Worker',
    'Runtime Worker',
    'Runtime Worker',
    'Runtime Worker',
    'ランタイムワーカー',
  ],
  group_session_store: [
    'Session Store',
    'Session Store',
    'Session Store',
    'Session Store',
    'Session Store',
    'セッションストア',
  ],
  group_client_files: [
    'Client Files',
    'Client Files',
    'Client Files',
    'Client Files',
    'Client Files',
    'クライアントファイル',
  ],
  group_event_dispatch: [
    'Event Dispatch',
    'Event Dispatch',
    'Event Dispatch',
    'Event Dispatch',
    'Event Dispatch',
    'イベントディスパッチ',
  ],
  phase_claim_wait_ms: [
    'Claim wait',
    '认领等待',
    '認領等待',
    'Ожидание захвата',
    'انتظار الاستحواذ',
    'クレーム待機',
  ],
  phase_enqueue_ms: [
    'Enqueue',
    '入队',
    '入佇列',
    'Постановка в очередь',
    'الإدراج في الطابور',
    'キューに追加',
  ],
  phase_queue_wait_ms: [
    'Queue wait',
    '排队等待',
    '排隊等待',
    'Ожидание в очереди',
    'انتظار الطابور',
    'キュー待機',
  ],
  phase_execution_ms: [
    'Execution',
    '执行',
    '執行',
    'Выполнение',
    'التنفيذ',
    '実行',
  ],
  phase_provision_ms: [
    'Provision',
    '环境供给',
    '環境供給',
    'Подготовка среды',
    'تهيئة البيئة',
    'プロビジョニング',
  ],
  phase_prepare_ms: [
    'Prepare',
    '准备',
    '準備',
    'Подготовка',
    'التحضير',
    '準備',
  ],
  phase_dns_ms: ['DNS', 'DNS 解析', 'DNS 解析', 'DNS', 'DNS', 'DNS'],
  phase_connect_ms: [
    'Connect',
    '建连',
    '連線',
    'Подключение',
    'الاتصال',
    '接続',
  ],
  phase_tls_ms: ['TLS', 'TLS 握手', 'TLS 交握', 'TLS', 'TLS', 'TLS'],
  phase_response_headers_ms: [
    'Resp. headers',
    '响应头',
    '回應標頭',
    'Заголовки ответа',
    'ترويسات الاستجابة',
    'レスポンスヘッダー',
  ],
  phase_response_body_ms: [
    'Resp. body',
    '响应体',
    '回應主體',
    'Тело ответа',
    'محتوى الاستجابة',
    'レスポンス本文',
  ],
  phase_ssh_connection_ms: [
    'SSH connect',
    'SSH 建连',
    'SSH 連線',
    'SSH-подключение',
    'اتصال SSH',
    'SSH 接続',
  ],
  phase_ssh_forward_ms: [
    'SSH forward',
    'SSH 转发',
    'SSH 轉發',
    'SSH-проброс',
    'تمرير SSH',
    'SSH 転送',
  ],
  status_accepted: [
    'Accepted',
    '已受理',
    '已受理',
    'Принят',
    'مقبول',
    '受理済み',
  ],
  status_completed: [
    'Completed',
    '已完成',
    '已完成',
    'Завершён',
    'مكتمل',
    '完了済み',
  ],
  status_running: [
    'Running',
    '运行中',
    '執行中',
    'Выполняется',
    'قيد التشغيل',
    '実行中',
  ],
  status_cancelling: [
    'Cancelling',
    '取消中',
    '取消中',
    'Отменяется',
    'جارٍ الإلغاء',
    'キャンセル中',
  ],
  status_failed: ['Failed', '失败', '失敗', 'Ошибка', 'فشل', '失敗'],
  status_cancelled: [
    'Cancelled',
    '已取消',
    '已取消',
    'Отменён',
    'ملغى',
    'キャンセル済み',
  ],
  status_pending: [
    'Pending',
    '等待中',
    '等待中',
    'Ожидание',
    'قيد الانتظار',
    '保留中',
  ],
  status_queued: [
    'Queued',
    '排队中',
    '排隊中',
    'В очереди',
    'في الطابور',
    '待機中',
  ],
} as const satisfies Record<string, LocaleEntry>;

export type ManagedComponentTimingsMessageKey =
  keyof typeof MANAGED_COMPONENT_TIMINGS_MESSAGES;

export function getManagedComponentTimingsMessage(
  language: WebShellLanguage,
  key: ManagedComponentTimingsMessageKey,
): string {
  const index = LANGUAGE_INDEX[language] ?? 0;
  return MANAGED_COMPONENT_TIMINGS_MESSAGES[key][index];
}

export function useManagedComponentTimingsText() {
  const { language } = useI18n();
  return useMemo(() => {
    const translate = (key: ManagedComponentTimingsMessageKey): string =>
      getManagedComponentTimingsMessage(language, key);

    const groupLabel = (groupId: ManagedComponentTimingGroupId): string => {
      const key = `group_${groupId}` as ManagedComponentTimingsMessageKey;
      return key in MANAGED_COMPONENT_TIMINGS_MESSAGES
        ? translate(key)
        : groupId;
    };

    const phaseLabel = (phaseKey: string): string => {
      const key = `phase_${phaseKey}` as ManagedComponentTimingsMessageKey;
      return key in MANAGED_COMPONENT_TIMINGS_MESSAGES
        ? translate(key)
        : phaseKey;
    };

    const statusLabel = (status: string): string => {
      const normalized = status.trim().toLowerCase();
      const key = `status_${normalized}` as ManagedComponentTimingsMessageKey;
      return key in MANAGED_COMPONENT_TIMINGS_MESSAGES
        ? translate(key)
        : status;
    };

    return { t: translate, groupLabel, phaseLabel, statusLabel };
  }, [language]);
}
