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

export interface OverloadReasonCopy {
  title: string;
  explanation: string;
  tip: string;
}

export interface DaemonOverloadCopy {
  cardTitle: string;
  impactNote: string;
  reasonLabel: string;
  loadRatioLabel: string;
  eventLoopLagLabel: string;
  sampledAtLabel: string;
  activityLabel: string;
  runtimeRowLabel: string;
  stateOverloaded: string;
  stateHealthy: string;
  stateDisabled: string;
  copyButton: string;
  copiedButton: string;
  viewMetricsButton: string;
  slowRoutesTitle: string;
  slowRoutesColRoute: string;
  slowRoutesColCount: string;
  slowRoutesColMax: string;
  slowRoutesColAvg: string;
  slowRoutesEmpty: string;
  reactiveHintLabel: string;
  triggerRecover: (trigger: string, recover: string) => string;
  sustainSuffix: (samples: number, seconds: number) => string;
  reasons: {
    event_loop_lag: OverloadReasonCopy;
    cpu_load: OverloadReasonCopy;
    observation_gap: OverloadReasonCopy;
    unknown: OverloadReasonCopy;
  };
}

const COPY: Record<WebShellLanguage, DaemonOverloadCopy> = {
  en: {
    cardTitle: 'System overload diagnostics',
    impactNote:
      'Only new session creation is paused while overloaded; existing sessions keep running.',
    reasonLabel: 'Trigger reason',
    loadRatioLabel: 'Host load ratio',
    eventLoopLagLabel: 'Event-loop lag (p99)',
    sampledAtLabel: 'Last sampled',
    activityLabel: 'Sessions / Prompts / Queued',
    runtimeRowLabel: 'Load admission',
    stateOverloaded: 'Overloaded',
    stateHealthy: 'Healthy',
    stateDisabled: 'Disabled',
    copyButton: 'Copy diagnostics',
    copiedButton: 'Copied',
    viewMetricsButton: 'Open Metrics charts',
    slowRoutesTitle: 'Recent slow requests (~60 s)',
    slowRoutesColRoute: 'Route',
    slowRoutesColCount: 'Reqs',
    slowRoutesColMax: 'Max',
    slowRoutesColAvg: 'Avg',
    slowRoutesEmpty:
      'No slow HTTP routes (>= 250 ms) recorded in the last ~60 s. Pressure may come from host CPU work, ACP child processes, or non-HTTP background tasks.',
    reactiveHintLabel: 'Last refusal detail',
    triggerRecover: (trigger, recover) =>
      `Trigger ${trigger} · Recover ${recover}`,
    sustainSuffix: (samples, seconds) =>
      `sustained ${samples} ticks (~${seconds} s)`,
    reasons: {
      event_loop_lag: {
        title: 'Daemon event-loop stall (event_loop_lag)',
        explanation:
          'The daemon main thread itself is being blocked by synchronous work or heavy bursts, pushing event-loop p99 latency above the admission ceiling even if host CPU looks low.',
        tip: 'Check the slow requests table below and the Event Loop Lag / HTTP Latency charts to pinpoint which route or workspace is blocking the daemon.',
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
          'The daemon event loop was blocked long enough that the 2 s load-sampling timer missed more than three consecutive intervals.',
        tip: 'Inspect the slow requests below and daemon logs for synchronous filesystem scans, huge ACP frames, or GC pauses.',
      },
      unknown: {
        title: 'System overload active',
        explanation:
          'The daemon load-admission gate temporarily paused new task creation to protect active sessions.',
        tip: 'Inspect the live metrics charts and recent slow requests below to identify the source of pressure.',
      },
    },
  },
  'zh-CN': {
    cardTitle: '系统过载诊断',
    impactNote: '过载期间仅暂停新建会话，运行中的已有会话不受影响。',
    reasonLabel: '触发原因',
    loadRatioLabel: '主机负荷比',
    eventLoopLagLabel: '事件循环延迟 (p99)',
    sampledAtLabel: '最近采样',
    activityLabel: '活跃会话 / 运行中 / 排队任务',
    runtimeRowLabel: '负载准入',
    stateOverloaded: '过载暂停新建',
    stateHealthy: '正常',
    stateDisabled: '已关闭',
    copyButton: '复制诊断信息',
    copiedButton: '已复制',
    viewMetricsButton: '查看指标曲线',
    slowRoutesTitle: '近期慢请求热点（约 60 秒）',
    slowRoutesColRoute: '接口路由',
    slowRoutesColCount: '次数',
    slowRoutesColMax: '最长',
    slowRoutesColAvg: '平均',
    slowRoutesEmpty:
      '近 60 秒内未记录到超过 250 ms 的慢 HTTP 请求。压力可能来自外部进程、ACP 子进程编译/测试或后台任务。',
    reactiveHintLabel: '最近拒绝详情',
    triggerRecover: (trigger, recover) => `触发 ${trigger} · 恢复 ${recover}`,
    sustainSuffix: (samples, seconds) =>
      `需连续 ${samples} 次采样（约 ${seconds} 秒）`,
    reasons: {
      event_loop_lag: {
        title: 'Daemon 主进程事件循环阻塞 (event_loop_lag)',
        explanation:
          '即使整机 CPU 利用率不高，daemon 单线程事件循环仍因同步耗时或高并发突发被堵住，导致事件循环 p99 延迟持续超限。',
        tip: '优先查看下方「近期慢请求热点」及事件循环延迟/HTTP 耗时曲线，定位拖慢主线程的接口或工作区。',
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
          '主线程连续阻塞超过 3 个采样周期（约 6 秒），导致负载采样定时器未能按时触发。',
        tip: '结合下方慢请求热点与 daemon 日志，排查同步文件系统扫描、超大 ACP 消息帧或长 GC 停顿。',
      },
      unknown: {
        title: '系统处于过载保护状态',
        explanation:
          'Daemon 负载准入保护已临时暂停新建任务，以避免拖垮当前活跃会话。',
        tip: '查看下方实时指标曲线和慢请求热点定位压力来源。',
      },
    },
  },
  'zh-TW': {
    cardTitle: '系統過載診斷',
    impactNote: '過載期間僅暫停新建工作階段，執行中的既有工作階段不受影響。',
    reasonLabel: '觸發原因',
    loadRatioLabel: '主機負荷比',
    eventLoopLagLabel: '事件迴圈延遲 (p99)',
    sampledAtLabel: '最近採樣',
    activityLabel: '活躍工作階段 / 執行中 / 排隊任務',
    runtimeRowLabel: '負載准入',
    stateOverloaded: '過載暫停新建',
    stateHealthy: '正常',
    stateDisabled: '已停用',
    copyButton: '複製診斷資訊',
    copiedButton: '已複製',
    viewMetricsButton: '檢視指標曲線',
    slowRoutesTitle: '近期慢請求熱點（約 60 秒）',
    slowRoutesColRoute: '介面路由',
    slowRoutesColCount: '次數',
    slowRoutesColMax: '最長',
    slowRoutesColAvg: '平均',
    slowRoutesEmpty:
      '近 60 秒內未記錄到超過 250 ms 的慢 HTTP 請求。壓力可能來自外部處理程序、ACP 子處理程序或背景工作。',
    reactiveHintLabel: '最近拒絕詳情',
    triggerRecover: (trigger, recover) => `觸發 ${trigger} · 恢復 ${recover}`,
    sustainSuffix: (samples, seconds) =>
      `需連續 ${samples} 次採樣（約 ${seconds} 秒）`,
    reasons: {
      event_loop_lag: {
        title: 'Daemon 主執行緒事件迴圈阻塞 (event_loop_lag)',
        explanation:
          '即使主機 CPU 使用率不高，daemon 事件迴圈仍因同步阻塞或高併發突發而延遲超限。',
        tip: '請檢視下方近期慢請求熱點與事件迴圈延遲曲線，找出阻塞主執行緒的介面或工作區。',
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
          '主執行緒阻塞超過 3 個採樣週期（約 6 秒），導致負載採樣計時器未能如期執行。',
        tip: '請搭配下方慢請求熱點與 daemon 日誌，檢查同步檔案掃描、過大 ACP 訊息或 GC 停頓。',
      },
      unknown: {
        title: '系統處於過載保護狀態',
        explanation:
          'Daemon 負載准入保護已暫時停用新建工作階段，以保護既有工作階段。',
        tip: '請檢視下方即時指標曲線與慢請求熱點以定位壓力來源。',
      },
    },
  },
  ru: {
    cardTitle: 'Диагностика перегрузки системы',
    impactNote:
      'Приостановлено только создание новых сессий; активные сессии продолжают работу.',
    reasonLabel: 'Причина срабатывания',
    loadRatioLabel: 'Нагрузка хоста (ratio)',
    eventLoopLagLabel: 'Задержка event loop (p99)',
    sampledAtLabel: 'Последний замер',
    activityLabel: 'Сессии / Запросы / В очереди',
    runtimeRowLabel: 'Контроль нагрузки',
    stateOverloaded: 'Перегрузка',
    stateHealthy: 'В норме',
    stateDisabled: 'Отключён',
    copyButton: 'Копировать диагностику',
    copiedButton: 'Скопировано',
    viewMetricsButton: 'Открыть графики',
    slowRoutesTitle: 'Медленные запросы за ~60 с',
    slowRoutesColRoute: 'Маршрут',
    slowRoutesColCount: 'Шт.',
    slowRoutesColMax: 'Макс.',
    slowRoutesColAvg: 'Средн.',
    slowRoutesEmpty:
      'За последние ~60 с медленных HTTP-запросов (>= 250 мс) не зафиксировано. Причиной могут быть внешние процессы, дочерние процессы ACP или фоновые задачи.',
    reactiveHintLabel: 'Последний отказ',
    triggerRecover: (trigger, recover) =>
      `Порог ${trigger} · Восстановление ${recover}`,
    sustainSuffix: (samples, seconds) =>
      `${samples} замера подряд (~${seconds} с)`,
    reasons: {
      event_loop_lag: {
        title: 'Блокировка event loop демона (event_loop_lag)',
        explanation:
          'Главный поток демона заблокирован синхронной работой или всплеском запросов, из-за чего задержка event loop p99 превысила порог даже при низкой нагрузке CPU.',
        tip: 'Проверьте таблицу медленных маршрутов ниже и графики задержки event loop / HTTP.',
      },
      cpu_load: {
        title: 'Устойчивая нагрузка на CPU хоста (cpu_load)',
        explanation:
          'Средняя нагрузка на ядро за 1 минуту выше порога и event loop демона испытывает задержки планировщика.',
        tip: 'Проверьте тяжёлые сборки, тесты или дочерние процессы на хосте; создание сессий восстановится автоматически.',
      },
      observation_gap: {
        title: 'Зависание главного потока демона (observation_gap)',
        explanation:
          'Event loop демона был заблокирован дольше трёх интервалов выборки подряд (~6 с).',
        tip: 'Проверьте медленные маршруты ниже и логи демона на синхронное сканирование ФС, крупные кадры ACP или паузы GC.',
      },
      unknown: {
        title: 'Активна защита от перегрузки',
        explanation:
          'Ограничитель нагрузки демона временно приостановил создание новых задач для защиты текущих сессий.',
        tip: 'Изучите графики метрик и список медленных маршрутов ниже.',
      },
    },
  },
  ar: {
    cardTitle: 'تشخيص فرط حمل النظام',
    impactNote:
      'تم إيقاف إنشاء الجلسات الجديدة فقط أثناء فرط الحمل؛ الجلسات النشطة مستمرة في العمل.',
    reasonLabel: 'سبب التفعيل',
    loadRatioLabel: 'نسبة حمل المضيف',
    eventLoopLagLabel: 'تأخر حلقة الأحداث (p99)',
    sampledAtLabel: 'آخر قياس',
    activityLabel: 'الجلسات / المهام النشطة / بالانتظار',
    runtimeRowLabel: 'بوابة قبول الحمل',
    stateOverloaded: 'فرط حمل',
    stateHealthy: 'سليم',
    stateDisabled: 'معطّل',
    copyButton: 'نسخ التشخيص',
    copiedButton: 'تم النسخ',
    viewMetricsButton: 'عرض مخططات المقاييس',
    slowRoutesTitle: 'أبطأ الطلبات مؤخراً (~60 ث)',
    slowRoutesColRoute: 'المسار',
    slowRoutesColCount: 'العدد',
    slowRoutesColMax: 'الأقصى',
    slowRoutesColAvg: 'المتوسط',
    slowRoutesEmpty:
      'لم تُسجّل طلبات HTTP بطيئة (>= 250 مللي ثانية) خلال آخر ~60 ثانية. قد يكون الضغط من معالج المضيف أو عمليات ACP الفرعية.',
    reactiveHintLabel: 'تفاصيل آخر رفض',
    triggerRecover: (trigger, recover) =>
      `التفعيل ${trigger} · الاستعادة ${recover}`,
    sustainSuffix: (samples, seconds) =>
      `${samples} قياسات متتالية (~${seconds} ث)`,
    reasons: {
      event_loop_lag: {
        title: 'انسداد حلقة أحداث الخدمة (event_loop_lag)',
        explanation:
          'الخيط الرئيسي للخدمة محجوز بسبب عمل متزامن أو دفعة كثيفة، ما رفع تأخر p99 فوق الحد حتى مع انخفاض استخدام المعالج.',
        tip: 'راجع جدول المسارات البطيئة أدناه ومخططات تأخر حلقة الأحداث لتحديد السبب.',
      },
      cpu_load: {
        title: 'ضغط مستمر على معالج المضيف (cpu_load)',
        explanation:
          'متوسط حمل المضيف لكل نواة تجاوز الحد مع تأخر ملحوظ في جدولة حلقة الأحداث.',
        tip: 'تحقق من عمليات البناء أو الاختبارات أو العمليات الفرعية؛ سيُستأنف الإنشاء تلقائياً عند انخفاض الحمل.',
      },
      observation_gap: {
        title: 'تجمّد الخيط الرئيسي للخدمة (observation_gap)',
        explanation:
          'توقفت حلقة الأحداث لفترة تجاوزت ثلاث دورات قياس متتالية (~6 ثوانٍ).',
        tip: 'افحص المسارات البطيئة وسجلات الخدمة بحثاً عن مسح متزامن للملفات أو إطارات ACP كبيرة.',
      },
      unknown: {
        title: 'حماية فرط الحمل نشطة',
        explanation:
          'أوقفت بوابة قبول الحمل مؤقتاً إنشاء مهام جديدة لحماية الجلسات الجارية.',
        tip: 'راجع مخططات المقاييس والمسارات البطيئة أدناه لتحديد مصدر الضغط.',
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
): OverloadReasonCopy {
  if (reason === 'event_loop_lag') return copy.reasons.event_loop_lag;
  if (reason === 'cpu_load') return copy.reasons.cpu_load;
  if (reason === 'observation_gap') return copy.reasons.observation_gap;
  return copy.reasons.unknown;
}

export const DEFAULT_OVERLOAD_THRESHOLDS = {
  loadRatioEnter: 2.0,
  loadRatioExit: 1.0,
  loadCorroborationEnterMs: 250,
  loadCorroborationExitMs: 100,
  eventLoopLagEnterMs: 1000,
  eventLoopLagExitMs: 250,
  sustainSamples: 3,
  sampleIntervalMs: 2000,
} as const;

export function formatOverloadDiagnosticsText(params: {
  report: DaemonStatusReport;
  overloadHint?: string;
}): string {
  const { report, overloadHint } = params;
  const la = report.runtime.loadAdmission;
  const thresholds = la?.thresholds ?? DEFAULT_OVERLOAD_THRESHOLDS;
  const slowRoutes: DaemonSlowRouteSummary[] =
    report.runtime.metrics?.slowRoutes ?? [];
  const lines: string[] = [
    `Daemon overload diagnostics (${report.generatedAt})`,
    `Daemon: pid=${report.daemon.pid}, version=${report.daemon.qwenCodeVersion ?? 'unknown'}, workspace=${report.daemon.workspaceCwd}`,
  ];
  if (la) {
    lines.push(
      `LoadAdmission: overloaded=${la.overloaded}, reason=${la.reason ?? 'none'}, loadRatio=${la.loadRatio.toFixed(2)}, eventLoopLagP99Ms=${Math.round(la.eventLoopLagP99Ms)}, sampledAt=${la.sampledAtMs > 0 ? new Date(la.sampledAtMs).toISOString() : 'unsampled'}`,
    );
    lines.push(
      `Thresholds: cpu>=${thresholds.loadRatioEnter.toFixed(1)} (with lag>=${thresholds.loadCorroborationEnterMs}ms) / exit<${thresholds.loadRatioExit.toFixed(1)} (or lag<${thresholds.loadCorroborationExitMs}ms); lag>=${thresholds.eventLoopLagEnterMs}ms / exit<${thresholds.eventLoopLagExitMs}ms; sustain=${thresholds.sustainSamples}x${thresholds.sampleIntervalMs}ms`,
    );
  }
  if (overloadHint) {
    lines.push(`Detail: ${overloadHint}`);
  }
  lines.push(
    `Activity: sessions=${report.runtime.sessions.active}, activePrompts=${report.runtime.activity?.activePrompts ?? 0}, queuedPrompts=${report.runtime.activity?.queuedPrompts ?? 0}`,
  );
  if (slowRoutes.length > 0) {
    lines.push('Recent slow routes (~60s):');
    for (const row of slowRoutes) {
      lines.push(
        `  - ${row.route}: max=${row.maxMs}ms, avg=${row.avgMs}ms, count=${row.count}, slow=${row.slowCount}`,
      );
    }
  }
  return lines.join('\n');
}
