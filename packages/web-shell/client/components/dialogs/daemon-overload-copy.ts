/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonSlowRouteSummary,
  DaemonStatusReport,
} from '../../daemon-react-sdk';
import type { WebShellLanguage } from '../../i18n';
import { ruPlural } from '../../utils/plural';

export interface OverloadReasonCopy {
  title: string;
  explanation: string;
  tip: string;
}

export interface DaemonOverloadCopy {
  cardTitle: string;
  impactNote: string;
  loadRatioLabel: string;
  eventLoopLagLabel: string;
  sampledAtLabel: string;
  activityLabel: string;
  runtimeRowLabel: string;
  stateOverloaded: string;
  stateRecovering: string;
  statePaused: string;
  stateHealthy: string;
  stateSampling: string;
  stateDisabled: string;
  copyButton: string;
  copiedButton: string;
  viewMetricsButton: string;
  slowRoutesTitle: string;
  slowRoutesColRoute: string;
  slowRoutesColCount: string;
  slowRoutesColSlow: string;
  slowRoutesColMax: string;
  slowRoutesColAvg: string;
  slowRoutesEmpty: string;
  slowRoutesUnavailable: string;
  thresholdsUnavailable: string;
  orWord: string;
  reactiveHintLabel: string;
  pollHintLabel: string;
  triggerRecover: (trigger: string, recover: string) => string;
  sustainSuffix: (samples: number, seconds: number) => string;
  reasons: {
    event_loop_lag: OverloadReasonCopy;
    cpu_load: OverloadReasonCopy;
    observation_gap: OverloadReasonCopy;
    recovering: OverloadReasonCopy;
    unknown: OverloadReasonCopy;
  };
}

// LRI…PDI isolates a left-to-right run inside right-to-left text, so neutral
// characters such as '>=' and '<' cannot visually invert. This is the plain
// string equivalent of <bdi dir="ltr">, which these copy values cannot use
// because they are rendered as text nodes rather than JSX.
const LRI = '\u2066';
const PDI = '\u2069';
const ltr = (value: string | number): string => `${LRI}${value}${PDI}`;

const COPY: Record<WebShellLanguage, DaemonOverloadCopy> = {
  en: {
    cardTitle: 'System overload diagnostics',
    impactNote:
      'New sessions and cold-session restores are paused while overloaded; already-live sessions keep running.',
    loadRatioLabel: 'Host load ratio',
    eventLoopLagLabel: 'Event-loop lag (p99)',
    sampledAtLabel: 'Last sampled',
    activityLabel: 'Sessions / Prompts / Queued',
    runtimeRowLabel: 'Load admission',
    stateOverloaded: 'Overloaded',
    stateRecovering: 'Recovering',
    statePaused: 'Paused',
    stateHealthy: 'Healthy',
    stateSampling: 'Sampling…',
    stateDisabled: 'Disabled',
    copyButton: 'Copy diagnostics',
    copiedButton: 'Copied',
    viewMetricsButton: 'Open Metrics charts',
    slowRoutesTitle: 'Recent slow requests (~60 s, top 5 by peak)',
    slowRoutesColRoute: 'Route',
    slowRoutesColCount: 'Reqs',
    slowRoutesColSlow: 'Slow',
    slowRoutesColMax: 'Max',
    slowRoutesColAvg: 'Avg (all)',
    slowRoutesEmpty:
      'No slow HTTP routes (>= 250 ms) recorded in the last ~60 s. Pressure may come from host CPU work, ACP child processes, or non-HTTP background tasks.',
    slowRoutesUnavailable:
      'Slow-route breakdown was not reported by this daemon (older daemon version or metrics unavailable).',
    thresholdsUnavailable: 'Thresholds not reported by this daemon',
    orWord: 'or',
    reactiveHintLabel: 'Last refusal detail',
    pollHintLabel: 'Latest status detail',
    triggerRecover: (trigger, recover) =>
      `Trigger ${trigger} · Recover ${recover}`,
    sustainSuffix: (samples, seconds) =>
      `sustained ${samples} ticks (~${seconds} s)`,
    reasons: {
      event_loop_lag: {
        title: 'Daemon event-loop stall (event_loop_lag)',
        explanation:
          'The daemon main thread itself is being blocked by synchronous work or heavy bursts, pushing event-loop p99 latency above the admission ceiling even if host CPU looks low.',
        tip: 'Check the slow requests table above and the Event Loop Lag / HTTP Latency charts on the Metrics tab to pinpoint which route or workspace is blocking the daemon.',
      },
      cpu_load: {
        title: 'Sustained host CPU pressure (cpu_load)',
        explanation:
          'Host 1-minute load average per core is above the threshold AND the daemon event loop is feeling scheduling lag.',
        tip: 'Check active child processes, builds, or test runs competing for host CPU; creation resumes automatically once load or event-loop lag subsides.',
      },
      observation_gap: {
        title: 'Daemon main-thread freeze (observation_gap)',
        explanation:
          'The daemon event loop was blocked long enough that the load-sampling timer missed more than three consecutive sampling intervals.',
        tip: 'Inspect the slow requests table and daemon logs for synchronous filesystem scans, huge ACP frames, or GC pauses.',
      },
      recovering: {
        title: 'Recent overload refusal — cooling down',
        explanation:
          'A recent request was refused due to overload, while live daemon readings have returned below the admission ceiling. New task creation resumes automatically after the short cooldown window.',
        tip: 'Check the recent slow requests table and the live charts on the Metrics tab to see what triggered the spike.',
      },
      unknown: {
        title: 'New tasks temporarily paused',
        explanation:
          'The daemon load-admission gate temporarily paused new sessions and cold-session restores to protect active sessions.',
        tip: 'Inspect the live charts on the Metrics tab and the recent slow requests table to identify the source of pressure.',
      },
    },
  },
  'zh-CN': {
    cardTitle: '系统过载诊断',
    impactNote:
      '过载期间将暂停新建会话与冷会话恢复，运行中的活跃会话不受影响。',
    loadRatioLabel: '主机负荷比',
    eventLoopLagLabel: '事件循环延迟 (p99)',
    sampledAtLabel: '最近采样',
    activityLabel: '活跃会话 / 运行中 / 排队任务',
    runtimeRowLabel: '负载准入',
    stateOverloaded: '过载暂停新建',
    stateRecovering: '恢复退避中',
    statePaused: '已暂停新建',
    stateHealthy: '正常',
    stateSampling: '采样中…',
    stateDisabled: '已关闭',
    copyButton: '复制诊断信息',
    copiedButton: '已复制',
    viewMetricsButton: '查看指标曲线',
    slowRoutesTitle: '近期慢请求热点（约 60 秒，按峰值前 5）',
    slowRoutesColRoute: '接口路由',
    slowRoutesColCount: '总次数',
    slowRoutesColSlow: '慢请求',
    slowRoutesColMax: '最长',
    slowRoutesColAvg: '总平均',
    slowRoutesEmpty:
      '近 60 秒内未记录到超过 250 ms 的慢 HTTP 请求。压力可能来自外部进程、ACP 子进程编译/测试或后台任务。',
    slowRoutesUnavailable:
      '当前 daemon 未上报慢请求明细（可能是旧版 daemon 或指标暂不可用）。',
    thresholdsUnavailable: '当前 daemon 未上报阈值',
    orWord: '或',
    reactiveHintLabel: '最近拒绝详情',
    pollHintLabel: '最新状态详情',
    triggerRecover: (trigger, recover) => `触发 ${trigger} · 恢复 ${recover}`,
    sustainSuffix: (samples, seconds) =>
      `需连续 ${samples} 次采样（约 ${seconds} 秒）`,
    reasons: {
      event_loop_lag: {
        title: 'Daemon 主进程事件循环阻塞 (event_loop_lag)',
        explanation:
          '即使整机 CPU 利用率不高，daemon 单线程事件循环仍因同步耗时或高并发突发被堵住，导致事件循环 p99 延迟持续超限。',
        tip: '优先查看上方「近期慢请求热点」及「指标」页签中的事件循环延迟/HTTP 耗时曲线，定位拖慢主线程的接口或工作区。',
      },
      cpu_load: {
        title: '主机 CPU 持续高负载 (cpu_load)',
        explanation:
          '主机 1 分钟每核负载比持续高于阈值，且 daemon 事件循环已感受到调度延迟。',
        tip: '排查主机上的高 CPU 编译/测试任务或活跃子进程；负载或事件循环延迟回落后会自动恢复新建。',
      },
      observation_gap: {
        title: 'Daemon 主线程长时间卡顿 (observation_gap)',
        explanation:
          '主线程连续阻塞超过 3 个采样周期，导致负载采样定时器未能按时触发。',
        tip: '结合慢请求热点与 daemon 日志，排查同步文件系统扫描、超大 ACP 消息帧或长 GC 停顿。',
      },
      recovering: {
        title: '近期触发过载拒绝 · 正在退避恢复',
        explanation:
          '刚刚有请求因过载被拒绝，但当前实时负载读数已回落至阈值以下；短暂退避窗口结束后将自动恢复新建。',
        tip: '可查看近期慢请求热点与「指标」页签中的曲线，回溯刚才引发尖峰的原因。',
      },
      unknown: {
        title: '任务创建临时暂停',
        explanation:
          'Daemon 负载准入保护已临时暂停新建会话与冷会话恢复，以避免拖垮当前活跃会话。',
        tip: '查看「指标」页签中的实时曲线与慢请求热点定位压力来源。',
      },
    },
  },
  'zh-TW': {
    cardTitle: '系統過載診斷',
    impactNote:
      '過載期間將暫停新建工作階段與冷工作階段恢復，執行中的活躍工作階段不受影響。',
    loadRatioLabel: '主機負荷比',
    eventLoopLagLabel: '事件迴圈延遲 (p99)',
    sampledAtLabel: '最近採樣',
    activityLabel: '活躍工作階段 / 執行中 / 排隊任務',
    runtimeRowLabel: '負載准入',
    stateOverloaded: '過載暫停新建',
    stateRecovering: '恢復退避中',
    statePaused: '已暫停新建',
    stateHealthy: '正常',
    stateSampling: '採樣中…',
    stateDisabled: '已停用',
    copyButton: '複製診斷資訊',
    copiedButton: '已複製',
    viewMetricsButton: '檢視指標曲線',
    slowRoutesTitle: '近期慢請求熱點（約 60 秒，按峰值前 5）',
    slowRoutesColRoute: '介面路由',
    slowRoutesColCount: '總次數',
    slowRoutesColSlow: '慢請求',
    slowRoutesColMax: '最長',
    slowRoutesColAvg: '總平均',
    slowRoutesEmpty:
      '近 60 秒內未記錄到超過 250 ms 的慢 HTTP 請求。壓力可能來自外部處理程序、ACP 子處理程序或背景工作。',
    slowRoutesUnavailable:
      '目前 daemon 未回報慢請求明細（可能是舊版 daemon 或指標暫時不可用）。',
    thresholdsUnavailable: '目前 daemon 未回報門檻',
    orWord: '或',
    reactiveHintLabel: '最近拒絕詳情',
    pollHintLabel: '最新狀態詳情',
    triggerRecover: (trigger, recover) => `觸發 ${trigger} · 恢復 ${recover}`,
    sustainSuffix: (samples, seconds) =>
      `需連續 ${samples} 次採樣（約 ${seconds} 秒）`,
    reasons: {
      event_loop_lag: {
        title: 'Daemon 主執行緒事件迴圈阻塞 (event_loop_lag)',
        explanation:
          '即使主機 CPU 使用率不高，daemon 事件迴圈仍因同步阻塞或高併發突發而延遲超限。',
        tip: '請檢視上方近期慢請求熱點與「指標」頁籤中的事件迴圈延遲曲線，找出阻塞主執行緒的介面或工作區。',
      },
      cpu_load: {
        title: '主機 CPU 持續高負載 (cpu_load)',
        explanation:
          '主機 1 分鐘每核心負載比持續高於門檻，且 daemon 事件迴圈已出現排程延遲。',
        tip: '請排查主機上的高 CPU 編譯、測試或子處理程序；負載回落後會自動恢復新建。',
      },
      observation_gap: {
        title: 'Daemon 主執行緒長時間停頓 (observation_gap)',
        explanation:
          '主執行緒阻塞超過 3 個採樣週期，導致負載採樣計時器未能如期執行。',
        tip: '請搭配慢請求熱點與 daemon 日誌，檢查同步檔案掃描、過大 ACP 訊息或 GC 停頓。',
      },
      recovering: {
        title: '近期觸發過載拒絕 · 正在退避恢復',
        explanation:
          '剛才有請求因過載遭到拒絕，但目前即時負載讀數已回落至門檻以下；短暫退避視窗結束後將自動恢復新建。',
        tip: '可檢視近期慢請求熱點與「指標」頁籤曲線，追溯剛才造成尖峰的原因。',
      },
      unknown: {
        title: '工作建立暫時停用',
        explanation:
          'Daemon 負載准入保護已暫時停用新建工作階段與冷工作階段恢復，以保護既有工作階段。',
        tip: '請檢視「指標」頁籤中的即時曲線與慢請求熱點以定位壓力來源。',
      },
    },
  },
  ru: {
    cardTitle: 'Диагностика перегрузки системы',
    impactNote:
      'Во время перегрузки приостановлены создание новых сессий и восстановление холодных сессий; активные сессии продолжают работу.',
    loadRatioLabel: 'Коэффициент нагрузки хоста',
    eventLoopLagLabel: 'Задержка цикла событий (p99)',
    sampledAtLabel: 'Последний замер',
    activityLabel: 'Сессии / Запросы / В очереди',
    runtimeRowLabel: 'Контроль нагрузки',
    stateOverloaded: 'Перегрузка',
    stateRecovering: 'Восстановление',
    statePaused: 'Пауза',
    stateHealthy: 'В норме',
    stateSampling: 'Сбор замеров…',
    stateDisabled: 'Отключён',
    copyButton: 'Копировать диагностику',
    copiedButton: 'Скопировано',
    viewMetricsButton: 'Открыть графики',
    slowRoutesTitle: 'Медленные запросы за ~60 с (топ-5 по пику)',
    slowRoutesColRoute: 'Маршрут',
    slowRoutesColCount: 'Всего',
    slowRoutesColSlow: 'Медл.',
    slowRoutesColMax: 'Макс.',
    slowRoutesColAvg: 'Средн. (все)',
    slowRoutesEmpty:
      'За последние ~60 с медленных HTTP-запросов (>= 250 мс) не зафиксировано. Причиной могут быть внешние процессы, дочерние процессы ACP или фоновые задачи.',
    slowRoutesUnavailable:
      'Этот демон не передал статистику медленных маршрутов (более старая версия или метрики недоступны).',
    thresholdsUnavailable: 'Пороги не переданы этим демоном',
    orWord: 'или',
    reactiveHintLabel: 'Последний отказ',
    pollHintLabel: 'Последний статус',
    triggerRecover: (trigger, recover) =>
      `Порог ${trigger} · Восстановление ${recover}`,
    sustainSuffix: (samples, seconds) =>
      `${samples} ${ruPlural(samples, 'замер', 'замера', 'замеров')} подряд (~${seconds} с)`,
    reasons: {
      event_loop_lag: {
        title: 'Блокировка цикла событий демона (event_loop_lag)',
        explanation:
          'Главный поток демона заблокирован синхронной работой или всплеском запросов, из-за чего задержка цикла событий p99 превысила порог даже при низкой нагрузке ЦП.',
        tip: 'Проверьте таблицу медленных маршрутов и графики задержки цикла событий / HTTP на вкладке метрик.',
      },
      cpu_load: {
        title: 'Устойчивая нагрузка на ЦП хоста (cpu_load)',
        explanation:
          'Средняя нагрузка на ядро за 1 минуту выше порога, и цикл событий демона испытывает задержки планировщика.',
        tip: 'Проверьте тяжёлые сборки, тесты или дочерние процессы на хосте; создание сессий восстановится автоматически.',
      },
      observation_gap: {
        title: 'Зависание главного потока демона (observation_gap)',
        explanation:
          'Цикл событий демона был заблокирован дольше трёх интервалов выборки подряд.',
        tip: 'Проверьте таблицу медленных маршрутов и логи демона на синхронное сканирование ФС, крупные кадры ACP или паузы сборки мусора.',
      },
      recovering: {
        title: 'Недавний отказ из-за перегрузки — охлаждение',
        explanation:
          'Недавний запрос был отклонён из-за перегрузки, но текущие показатели демона уже вернулись ниже порога; создание задач возобновится после короткой паузы.',
        tip: 'Проверьте таблицу медленных маршрутов и графики на вкладке метрик, чтобы увидеть источник всплеска.',
      },
      unknown: {
        title: 'Создание задач временно приостановлено',
        explanation:
          'Ограничитель нагрузки демона временно приостановил создание новых и восстановление холодных сессий для защиты активных сессий.',
        tip: 'Изучите графики на вкладке метрик и таблицу медленных маршрутов.',
      },
    },
  },
  ar: {
    cardTitle: 'تشخيص فرط حمل النظام',
    impactNote:
      'يتم إيقاف إنشاء الجلسات الجديدة واستعادة الجلسات الخاملة أثناء فرط الحمل؛ الجلسات النشطة مستمرة في العمل.',
    loadRatioLabel: 'نسبة حمل المضيف',
    eventLoopLagLabel: 'تأخر حلقة الأحداث (p99)',
    sampledAtLabel: 'آخر قياس',
    activityLabel: 'الجلسات / المهام النشطة / بالانتظار',
    runtimeRowLabel: 'بوابة قبول الحمل',
    stateOverloaded: 'فرط حمل',
    stateRecovering: 'قيد التعافي',
    statePaused: 'متوقف مؤقتاً',
    stateHealthy: 'سليم',
    stateSampling: 'جارٍ القياس…',
    stateDisabled: 'معطّل',
    copyButton: 'نسخ التشخيص',
    copiedButton: 'تم النسخ',
    viewMetricsButton: 'عرض مخططات المقاييس',
    slowRoutesTitle: 'أبطأ الطلبات مؤخراً (~60 ث، أعلى 5 بالذروة)',
    slowRoutesColRoute: 'المسار',
    slowRoutesColCount: 'الإجمالي',
    slowRoutesColSlow: 'بطيئة',
    slowRoutesColMax: 'الأقصى',
    slowRoutesColAvg: 'المتوسط (الكل)',
    slowRoutesEmpty: `لم تُسجّل طلبات HTTP بطيئة (${ltr('>= 250')} مللي ثانية) خلال آخر ~60 ثانية. قد يكون الضغط من معالج المضيف أو عمليات ACP الفرعية.`,
    slowRoutesUnavailable:
      'لم تُبلّغ هذه الخدمة بتفاصيل المسارات البطيئة (إصدار أقدم أو المقاييس غير متاحة).',
    thresholdsUnavailable: 'لم تُبلّغ هذه الخدمة بالحدود',
    orWord: 'أو',
    reactiveHintLabel: 'تفاصيل آخر رفض',
    pollHintLabel: 'أحدث تفاصيل الحالة',
    triggerRecover: (trigger, recover) =>
      `التفعيل ${ltr(trigger)} · الاستعادة ${ltr(recover)}`,
    sustainSuffix: (samples, seconds) =>
      `${samples} قياسات متتالية (~${seconds} ث)`,
    reasons: {
      event_loop_lag: {
        title: 'انسداد حلقة أحداث الخدمة (event_loop_lag)',
        explanation:
          'الخيط الرئيسي للخدمة محجوز بسبب عمل متزامن أو دفعة كثيفة، ما رفع تأخر p99 فوق الحد حتى مع انخفاض استخدام المعالج.',
        tip: 'راجع جدول المسارات البطيئة ومخططات تأخر حلقة الأحداث في تبويب المقاييس لتحديد السبب.',
      },
      cpu_load: {
        title: 'ضغط مستمر على معالج المضيف (cpu_load)',
        explanation:
          'متوسط حمل المضيف لكل نواة تجاوز الحد مع تأخر ملحوظ في جدولة حلقة الأحداث.',
        tip: 'تحقق من عمليات البناء أو الاختبارات أو العمليات الفرعية؛ سيُستأنف الإنشاء تلقائياً عند انخفاض الحمل.',
      },
      observation_gap: {
        title: 'تجمّد الخيط الرئيسي للخدمة (observation_gap)',
        explanation: 'توقفت حلقة الأحداث لفترة تجاوزت ثلاث دورات قياس متتالية.',
        tip: 'افحص جدول المسارات البطيئة وسجلات الخدمة بحثاً عن مسح متزامن للملفات أو إطارات ACP كبيرة.',
      },
      recovering: {
        title: 'رفض حديث بسبب فرط الحمل — فترة تهدئة',
        explanation:
          'تم رفض طلب حديث بسبب فرط الحمل بينما عادت القراءات المباشرة للخدمة دون الحد؛ سيُستأنف الإنشاء تلقائياً بعد فترة التهدئة القصيرة.',
        tip: 'راجع جدول المسارات البطيئة ومخططات تبويب المقاييس لمعرفة سبب الذروة.',
      },
      unknown: {
        title: 'إنشاء المهام متوقف مؤقتاً',
        explanation:
          'أوقفت بوابة قبول الحمل مؤقتاً إنشاء الجلسات الجديدة واستعادة الجلسات الخاملة لحماية الجلسات الجارية.',
        tip: 'راجع مخططات تبويب المقاييس وجدول المسارات البطيئة لتحديد مصدر الضغط.',
      },
    },
  },
  ja: {
    cardTitle: 'システム過負荷の診断',
    impactNote:
      '過負荷のため、新しいセッションとコールドセッションの復元は一時停止されています。すでに実行中のセッションは引き続き動作します。',
    loadRatioLabel: 'ホスト負荷率',
    eventLoopLagLabel: 'イベントループの遅延 (p99)',
    sampledAtLabel: '最終サンプリング',
    activityLabel: 'セッション / プロンプト / キュー待ち',
    runtimeRowLabel: '負荷アドミッション',
    stateOverloaded: '過負荷',
    stateRecovering: '復旧中',
    statePaused: '一時停止中',
    stateHealthy: '正常',
    stateSampling: 'サンプリング中…',
    stateDisabled: '無効',
    copyButton: '診断情報をコピー',
    copiedButton: 'コピーしました',
    viewMetricsButton: 'メトリクスのグラフを開く',
    slowRoutesTitle: '最近の低速リクエスト (約60秒、ピーク値の上位5件)',
    slowRoutesColRoute: 'ルート',
    slowRoutesColCount: 'リクエスト数',
    slowRoutesColSlow: '低速',
    slowRoutesColMax: '最大',
    slowRoutesColAvg: '平均 (全体)',
    slowRoutesEmpty:
      '直近約 60 秒間に低速な HTTP ルート (>= 250 ms) は記録されていません。負荷の原因はホストの CPU 処理、ACP 子プロセス、または HTTP 以外のバックグラウンドタスクである可能性があります。',
    slowRoutesUnavailable:
      'このデーモンからは低速ルートの内訳が報告されませんでした (デーモンのバージョンが古い、またはメトリクスを利用できません)。',
    thresholdsUnavailable: 'このデーモンはしきい値を報告していません',
    orWord: 'または',
    reactiveHintLabel: '前回の拒否の詳細',
    pollHintLabel: '最新のステータス詳細',
    triggerRecover: (trigger, recover) =>
      `トリガー ${trigger} · 復旧 ${recover}`,
    sustainSuffix: (samples, seconds) =>
      `継続 ${samples} ティック(~${seconds} s)`,
    reasons: {
      event_loop_lag: {
        title: 'デーモンのイベントループ停止 (event_loop_lag)',
        explanation:
          'デーモンのメインスレッド自体が同期処理や大量のバースト処理によってブロックされており、ホストの CPU 使用率が低く見えても、イベントループの p99 レイテンシが受け入れ上限を超えています。',
        tip: '上の低速リクエストの表と、メトリクスタブの「イベントループ遅延 / HTTP レイテンシ」チャートを確認して、どのルートやワークスペースがデーモンをブロックしているか特定してください。',
      },
      cpu_load: {
        title: 'ホスト CPU の持続的な高負荷 (cpu_load)',
        explanation:
          'ホストの 1 分間のコアあたり負荷平均がしきい値を超えており、かつデーモンのイベントループにスケジューリングの遅延が発生しています。',
        tip: 'ホストの CPU を奪い合っている子プロセス、ビルド、テスト実行がないか確認してください。負荷やイベントループの遅延が解消されると、作成は自動的に再開されます。',
      },
      observation_gap: {
        title: 'デーモンのメインスレッドのフリーズ (observation_gap)',
        explanation:
          'デーモンのイベントループが長時間ブロックされ、負荷サンプリングタイマーが 3 回を超える連続サンプリング間隔を逃しました。',
        tip: '低速リクエストのテーブルとデーモンログを確認し、同期ファイルシステムスキャン、巨大な ACP フレーム、GC の一時停止がないか調べてください。',
      },
      recovering: {
        title: '直近の過負荷による拒否 — クールダウン中',
        explanation:
          '直近の要求は過負荷のため拒否されましたが、デーモンのリアルタイム測定値は受け入れ上限を下回っています。短いクールダウン期間の後、新しいタスクの作成は自動的に再開されます。',
        tip: '最近の低速リクエストの表と、メトリクスタブのライブチャートを確認して、急増の原因を特定してください。',
      },
      unknown: {
        title: '新しいタスクは一時停止中',
        explanation:
          'デーモンの負荷アドミッションゲートが、アクティブなセッションを保護するために新規セッションとコールドセッションの復元を一時的に停止しました。',
        tip: 'Metrics タブのライブチャートと最近の低速リクエストのテーブルを確認して、負荷の原因を特定してください。',
      },
    },
  },
};

export function getDaemonOverloadCopy(
  language: WebShellLanguage,
): DaemonOverloadCopy {
  return COPY[language] ?? COPY.en;
}

export function resolveOverloadReasonCopy(
  copy: DaemonOverloadCopy,
  reason: string | null | undefined,
  options?: { liveOverloaded?: boolean; hintSource?: 'poll' | 'refusal' },
): OverloadReasonCopy {
  if (reason === 'event_loop_lag') return copy.reasons.event_loop_lag;
  if (reason === 'cpu_load') return copy.reasons.cpu_load;
  if (reason === 'observation_gap') return copy.reasons.observation_gap;
  if (options?.liveOverloaded === false && options.hintSource !== 'poll') {
    return copy.reasons.recovering;
  }
  return copy.reasons.unknown;
}

export function formatOverloadDiagnosticsText(params: {
  report: DaemonStatusReport;
  overloadHint?: string;
}): string {
  const { report, overloadHint } = params;
  const la = report.runtime.loadAdmission;
  const slowRoutes: DaemonSlowRouteSummary[] | undefined =
    report.runtime.metrics?.slowRoutes;
  const lines: string[] = [
    `Daemon overload diagnostics (${report.generatedAt})`,
    `Daemon: pid=${report.daemon.pid}, version=${report.daemon.qwenCodeVersion ?? 'unknown'}, workspace=${report.daemon.workspaceCwd}`,
  ];
  if (la) {
    lines.push(
      `LoadAdmission: enabled=${la.enabled}, overloaded=${la.overloaded}, reason=${la.reason ?? 'none'}, loadRatio=${la.loadRatio.toFixed(2)}, eventLoopLagP99Ms=${Math.round(la.eventLoopLagP99Ms)}, sampledAt=${la.sampledAtMs > 0 ? new Date(la.sampledAtMs).toISOString() : 'unsampled'}`,
    );
    if (la.thresholds) {
      const thresholds = la.thresholds;
      lines.push(
        `Thresholds: cpu>=${thresholds.loadRatioEnter.toFixed(1)} (with lag>=${thresholds.loadCorroborationEnterMs}ms) / exit<${thresholds.loadRatioExit.toFixed(1)} (or lag<${thresholds.loadCorroborationExitMs}ms); lag>=${thresholds.eventLoopLagEnterMs}ms / exit<${thresholds.eventLoopLagExitMs}ms; sustain=${thresholds.sustainSamples}x${thresholds.sampleIntervalMs}ms`,
      );
    } else {
      lines.push('Thresholds: not reported by daemon');
    }
  } else {
    lines.push('LoadAdmission: not reported by daemon');
  }
  if (overloadHint) {
    lines.push(`Detail: ${overloadHint}`);
  }
  lines.push(
    `Activity: sessions=${report.runtime.sessions.active}, activePrompts=${report.runtime.activity?.activePrompts ?? 0}, queuedPrompts=${report.runtime.activity?.queuedPrompts ?? 0}`,
  );
  if (slowRoutes === undefined) {
    lines.push('Recent slow routes: unavailable (not reported by daemon)');
  } else if (slowRoutes.length === 0) {
    lines.push('Recent slow routes (~60s): none >= 250ms');
  } else {
    lines.push(`Recent slow routes (~60s, top ${slowRoutes.length} by peak):`);
    for (const row of slowRoutes) {
      const lastSeen =
        row.lastSeenAtMs > 0
          ? `, lastSeen=${new Date(row.lastSeenAtMs).toISOString()}`
          : '';
      lines.push(
        `  - ${row.route}: max=${row.maxMs}ms, avgAll=${row.avgMs}ms, count=${row.count}, slow=${row.slowCount}${lastSeen}`,
      );
    }
  }
  return lines.join('\n');
}
