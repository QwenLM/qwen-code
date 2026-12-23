/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WebShellLanguage } from '../../i18n';

export interface UsageDashboardMessages {
  yesterday: string;
  date: string;
  previousDay: string;
  nextDay: string;
  history: string;
  cache: string;
  stageHistory: string;
  stageLedgers: string;
  stageDiscovering: string;
  stageScanning: string;
  stageAggregating: string;
  scannedOfTotal: (scanned: number, total: number, percent: number) => string;
  scannedCount: (scanned: number) => string;
  cachedFiles: (cached: number) => string;
  skippedFiles: (skipped: number) => string;
  workspacesProgress: (completed: number, total: number) => string;
}

// Keep the interactive day controls out of the transcript renderer.
export const usageDashboardMessages: Record<
  WebShellLanguage,
  UsageDashboardMessages
> = {
  en: {
    yesterday: 'Yesterday',
    date: 'Date',
    previousDay: 'Previous day',
    nextDay: 'Next day',
    history: 'Daily usage',
    cache: 'Cache',
    stageHistory: 'Reading usage history…',
    stageLedgers: 'Reading usage ledgers…',
    stageDiscovering: 'Discovering session files…',
    stageScanning: 'Scanning session transcripts…',
    stageAggregating: 'Aggregating usage stats…',
    scannedOfTotal: (scanned, total, percent) =>
      `${scanned.toLocaleString()} / ${total.toLocaleString()} sessions (${percent}%)`,
    scannedCount: (scanned) => `${scanned.toLocaleString()} sessions scanned`,
    cachedFiles: (cached) => `${cached.toLocaleString()} cached`,
    skippedFiles: (skipped) => `${skipped.toLocaleString()} skipped`,
    workspacesProgress: (completed, total) =>
      `Workspaces ${completed}/${total}`,
  },
  'zh-CN': {
    yesterday: '昨日',
    date: '日期',
    previousDay: '前一天',
    nextDay: '后一天',
    history: '每日用量',
    cache: '缓存率',
    stageHistory: '正在读取历史记录…',
    stageLedgers: '正在读取用量账本…',
    stageDiscovering: '正在发现会话文件…',
    stageScanning: '正在扫描会话记录…',
    stageAggregating: '正在汇总用量统计…',
    scannedOfTotal: (scanned, total, percent) =>
      `已扫描 ${scanned.toLocaleString()} / ${total.toLocaleString()} 个会话 (${percent}%)`,
    scannedCount: (scanned) => `已扫描 ${scanned.toLocaleString()} 个会话`,
    cachedFiles: (cached) => `${cached.toLocaleString()} 缓存命中`,
    skippedFiles: (skipped) => `${skipped.toLocaleString()} 已跳过`,
    workspacesProgress: (completed, total) => `工作区 ${completed}/${total}`,
  },
  'zh-TW': {
    yesterday: '昨日',
    date: '日期',
    previousDay: '前一天',
    nextDay: '後一天',
    history: '每日用量',
    cache: '快取率',
    stageHistory: '正在讀取歷史記錄…',
    stageLedgers: '正在讀取用量帳本…',
    stageDiscovering: '正在尋找工作階段檔案…',
    stageScanning: '正在掃描工作階段記錄…',
    stageAggregating: '正在彙總用量統計…',
    scannedOfTotal: (scanned, total, percent) =>
      `已掃描 ${scanned.toLocaleString()} / ${total.toLocaleString()} 個工作階段 (${percent}%)`,
    scannedCount: (scanned) => `已掃描 ${scanned.toLocaleString()} 個工作階段`,
    cachedFiles: (cached) => `${cached.toLocaleString()} 快取命中`,
    skippedFiles: (skipped) => `${skipped.toLocaleString()} 已略過`,
    workspacesProgress: (completed, total) => `工作區 ${completed}/${total}`,
  },
  ru: {
    yesterday: 'Вчера',
    date: 'Дата',
    previousDay: 'Предыдущий день',
    nextDay: 'Следующий день',
    history: 'Расход по дням',
    cache: 'Кэш',
    stageHistory: 'Чтение истории использования…',
    stageLedgers: 'Чтение журналов использования…',
    stageDiscovering: 'Поиск файлов сессий…',
    stageScanning: 'Сканирование записей сессий…',
    stageAggregating: 'Агрегация статистики использования…',
    scannedOfTotal: (scanned, total, percent) =>
      `${scanned.toLocaleString()} / ${total.toLocaleString()} сессий (${percent}%)`,
    scannedCount: (scanned) =>
      `Просканировано сессий: ${scanned.toLocaleString()}`,
    cachedFiles: (cached) => `${cached.toLocaleString()} из кэша`,
    skippedFiles: (skipped) => `${skipped.toLocaleString()} пропущено`,
    workspacesProgress: (completed, total) =>
      `Рабочие области ${completed}/${total}`,
  },
  ar: {
    yesterday: 'أمس',
    date: 'التاريخ',
    previousDay: 'اليوم السابق',
    nextDay: 'اليوم التالي',
    history: 'الاستخدام اليومي',
    cache: 'التخزين المؤقت',
    stageHistory: 'جارٍ قراءة سجل الاستخدام…',
    stageLedgers: 'جارٍ قراءة دفاتر الاستخدام…',
    stageDiscovering: 'جارٍ اكتشاف ملفات الجلسات…',
    stageScanning: 'جارٍ فحص سجلات الجلسات…',
    stageAggregating: 'جارٍ تجميع إحصاءات الاستخدام…',
    scannedOfTotal: (scanned, total, percent) =>
      `${scanned.toLocaleString()} / ${total.toLocaleString()} جلسة (${percent}%)`,
    scannedCount: (scanned) => `تم فحص ${scanned.toLocaleString()} جلسة`,
    cachedFiles: (cached) => `${cached.toLocaleString()} من الذاكرة المؤقتة`,
    skippedFiles: (skipped) => `تم تخطي ${skipped.toLocaleString()}`,
    workspacesProgress: (completed, total) =>
      `مساحات العمل ${completed}/${total}`,
  },

  ja: {
    yesterday: '昨日',
    date: '日付',
    previousDay: '前日',
    nextDay: '翌日',
    history: '日次使用量',
    cache: 'キャッシュ',
    stageHistory: '利用履歴を読み込み中…',
    stageLedgers: '利用台帳を読み込み中…',
    stageDiscovering: 'セッションファイルを検索中…',
    stageScanning: 'セッション記録をスキャン中…',
    stageAggregating: '利用統計を集計中…',
    scannedOfTotal: (scanned, total, percent) =>
      `${scanned.toLocaleString()} / ${total.toLocaleString()} セッション (${percent}%)`,
    scannedCount: (scanned) =>
      `${scanned.toLocaleString()} セッションをスキャン済み`,
    cachedFiles: (cached) => `キャッシュ ${cached.toLocaleString()} 件`,
    skippedFiles: (skipped) => `スキップ ${skipped.toLocaleString()} 件`,
    workspacesProgress: (completed, total) =>
      `ワークスペース ${completed}/${total}`,
  },
};
