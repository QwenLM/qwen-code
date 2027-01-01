/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WebShellLanguage } from '../../i18n.js';
import {
  formatCompactBytes,
  type DaemonResourceHeadroom,
  type DiskHeadroomReading,
  type LoadHeadroomReading,
  type MemoryHeadroomReading,
  type ResourceHeadroomLevel,
} from '../sidebar/daemon-resource-headroom.js';

export interface DaemonResourceCopy {
  readonly groupLabel: string;
  readonly loadShort: string;
  readonly memoryShort: string;
  readonly diskShort: string;
  readonly memoryAlertHigh: (pct: number) => string;
  readonly memoryAlertCritical: (pct: number) => string;
  readonly elevatedStripLabel: (summary: string) => string;
  readonly pressureLabel: (
    level: Exclude<ResourceHeadroomLevel, 'normal'>,
  ) => string;
  readonly loadTooltip: (reading: LoadHeadroomReading) => string;
  readonly memoryTooltip: (reading: MemoryHeadroomReading) => string;
  readonly diskTooltip: (reading: DiskHeadroomReading) => string;
  readonly isolate: (value: string) => string;
}

const LRI = '\u2066';
const PDI = '\u2069';
const ltr = (value: string | number): string => `${LRI}${value}${PDI}`;
const identity = (value: string): string => value;

function formatLoadMeta(r: LoadHeadroomReading): string {
  const parts: string[] = [];
  if (r.loadRatio !== null) {
    parts.push(`${r.loadRatio.toFixed(2)}x / ${r.loadRatioEnter.toFixed(1)}x`);
  }
  if (r.eventLoopLagP99Ms !== null) {
    parts.push(`p99 ${Math.round(r.eventLoopLagP99Ms)}ms`);
  }
  return parts.join(' · ');
}

interface MemMetaFormat {
  readonly open: string;
  readonly close: string;
  readonly itemSeparator: string;
  readonly availablePrefix: string;
  readonly availableSuffix: string;
  readonly isolateUsage: boolean;
}

function formatMemMeta(
  r: MemoryHeadroomReading,
  format: MemMetaFormat,
): string {
  const used = formatCompactBytes(r.usedBytes);
  const total = formatCompactBytes(r.totalBytes);
  const available = formatCompactBytes(r.availableBytes);
  const usage = `${r.usedPercent}%${format.open}${used} / ${total}`;
  if (format.isolateUsage) {
    return `${ltr(`${usage}${format.close}`)}${format.itemSeparator}${format.availablePrefix}${ltr(available)}`;
  }
  return `${usage}${format.itemSeparator}${format.availablePrefix}${available}${format.availableSuffix}${format.close}`;
}

interface DiskMetaFormat {
  readonly open: string;
  readonly close: string;
  readonly freePercentPrefix: string;
  readonly inodePrefix: string;
  readonly inodeSuffix: string;
  readonly isolate: (value: string) => string;
}

function formatDiskMeta(
  r: DiskHeadroomReading,
  format: DiskMetaFormat,
): string {
  const freePct = Math.round(r.minFreeRatio * 100);
  const base = `${formatCompactBytes(r.minFreeBytes)} / ${formatCompactBytes(r.minFreeTotalBytes)}${format.open}${format.freePercentPrefix}${freePct}%${format.close}`;
  if (r.minFreeInodeRatio === undefined) return format.isolate(base);
  const inodeUsedPct = Math.round((1 - r.minFreeInodeRatio) * 100);
  return `${format.isolate(base)}${format.inodePrefix}${format.isolate(`${inodeUsedPct}%`)}${format.inodeSuffix}`;
}

const MEM_META_EN: MemMetaFormat = {
  open: ' (',
  close: ')',
  itemSeparator: ', ',
  availablePrefix: '',
  availableSuffix: ' free',
  isolateUsage: false,
};
const MEM_META_JA: MemMetaFormat = {
  open: ' (',
  close: ')',
  itemSeparator: ', ',
  availablePrefix: '',
  availableSuffix: ' 空き',
  isolateUsage: false,
};

const MEM_META_ZH_CN: MemMetaFormat = {
  open: '（',
  close: '）',
  itemSeparator: '，',
  availablePrefix: '剩余 ',
  availableSuffix: '',
  isolateUsage: false,
};

const MEM_META_ZH_TW: MemMetaFormat = {
  open: '（',
  close: '）',
  itemSeparator: '，',
  availablePrefix: '剩餘 ',
  availableSuffix: '',
  isolateUsage: false,
};

const MEM_META_RU: MemMetaFormat = {
  open: ' (',
  close: ')',
  itemSeparator: ', ',
  availablePrefix: 'свободно ',
  availableSuffix: '',
  isolateUsage: false,
};

const MEM_META_AR: MemMetaFormat = {
  open: ' (',
  close: ')',
  itemSeparator: '، ',
  availablePrefix: 'متاح ',
  availableSuffix: '',
  isolateUsage: true,
};

const DISK_META_EN: DiskMetaFormat = {
  open: ' (',
  close: ')',
  freePercentPrefix: '',
  inodePrefix: ' · inodes ',
  inodeSuffix: ' used',
  isolate: identity,
};
const DISK_META_JA: DiskMetaFormat = {
  open: ' (',
  close: ')',
  freePercentPrefix: '',
  inodePrefix: ' · inode ',
  inodeSuffix: ' 使用済み',
  isolate: identity,
};

const DISK_META_ZH_CN: DiskMetaFormat = {
  open: '（',
  close: '）',
  freePercentPrefix: '剩余 ',
  inodePrefix: ' · inode 已用 ',
  inodeSuffix: '',
  isolate: identity,
};

const DISK_META_ZH_TW: DiskMetaFormat = {
  open: '（',
  close: '）',
  freePercentPrefix: '剩餘 ',
  inodePrefix: ' · inode 已用 ',
  inodeSuffix: '',
  isolate: identity,
};

const DISK_META_RU: DiskMetaFormat = {
  open: ' (',
  close: ')',
  freePercentPrefix: '',
  inodePrefix: ' · inode занято ',
  inodeSuffix: '',
  isolate: identity,
};

const DISK_META_AR: DiskMetaFormat = {
  open: ' (',
  close: ')',
  freePercentPrefix: '',
  inodePrefix: ' · عقد الفهرسة مستهلكة ',
  inodeSuffix: '',
  isolate: ltr,
};

const COPY: Record<WebShellLanguage, DaemonResourceCopy> = {
  en: {
    groupLabel: 'Daemon resource headroom',
    loadShort: 'Load',
    memoryShort: 'MEM',
    diskShort: 'DSK',
    memoryAlertHigh: (pct) => `Memory high (${pct}%)`,
    memoryAlertCritical: (pct) => `Memory critical (${pct}%)`,
    elevatedStripLabel: (summary) => `Resources tight · ${summary}`,
    pressureLabel: (level) => `Resources ${level}`,
    loadTooltip: (r) =>
      `Load admission: ${formatLoadMeta(r)} — open Metrics charts`,
    memoryTooltip: (r) => {
      const scopeLabel =
        r.scope === 'cgroup'
          ? 'Container memory'
          : r.scope === 'host'
            ? 'Host memory'
            : 'Daemon tree RSS';
      return `${scopeLabel}: ${formatMemMeta(r, MEM_META_EN)} — open Daemon Status`;
    },
    diskTooltip: (r) =>
      `Lowest monitored disk headroom: ${formatDiskMeta(r, DISK_META_EN)} — open Daemon Status`,
    isolate: identity,
  },
  'zh-CN': {
    groupLabel: 'Daemon 资源余量',
    loadShort: '负载',
    memoryShort: '内存',
    diskShort: '磁盘',
    memoryAlertHigh: (pct) => `内存偏高（${pct}%）`,
    memoryAlertCritical: (pct) => `内存危急（${pct}%）`,
    elevatedStripLabel: (summary) => `资源偏紧 · ${summary}`,
    pressureLabel: (level) =>
      level === 'elevated'
        ? '资源偏高'
        : level === 'warning'
          ? '资源警告'
          : '资源危急',
    loadTooltip: (r) => `负载准入：${formatLoadMeta(r)} — 打开指标图表`,
    memoryTooltip: (r) => {
      const scopeLabel =
        r.scope === 'cgroup'
          ? '容器内存'
          : r.scope === 'host'
            ? '宿主机内存'
            : 'Daemon 进程树 RSS';
      return `${scopeLabel}：${formatMemMeta(r, MEM_META_ZH_CN)} — 打开 Daemon 状态`;
    },
    diskTooltip: (r) =>
      `最紧挂载点磁盘余量：${formatDiskMeta(r, DISK_META_ZH_CN)} — 打开 Daemon 状态`,
    isolate: identity,
  },
  'zh-TW': {
    groupLabel: 'Daemon 資源餘量',
    loadShort: '負載',
    memoryShort: '記憶體',
    diskShort: '磁碟',
    memoryAlertHigh: (pct) => `記憶體偏高（${pct}%）`,
    memoryAlertCritical: (pct) => `記憶體危急（${pct}%）`,
    elevatedStripLabel: (summary) => `資源偏緊 · ${summary}`,
    pressureLabel: (level) =>
      level === 'elevated'
        ? '資源偏高'
        : level === 'warning'
          ? '資源警告'
          : '資源危急',
    loadTooltip: (r) => `負載准入：${formatLoadMeta(r)} — 開啟指標圖表`,
    memoryTooltip: (r) => {
      const scopeLabel =
        r.scope === 'cgroup'
          ? '容器記憶體'
          : r.scope === 'host'
            ? '主機記憶體'
            : 'Daemon 程序樹 RSS';
      return `${scopeLabel}：${formatMemMeta(r, MEM_META_ZH_TW)} — 開啟 Daemon 狀態`;
    },
    diskTooltip: (r) =>
      `最緊掛載點磁碟餘量：${formatDiskMeta(r, DISK_META_ZH_TW)} — 開啟 Daemon 狀態`,
    isolate: identity,
  },
  ru: {
    groupLabel: 'Запас ресурсов daemon',
    loadShort: 'Нагр.',
    memoryShort: 'ОЗУ',
    diskShort: 'Диск',
    memoryAlertHigh: (pct) => `Высокая память (${pct}%)`,
    memoryAlertCritical: (pct) => `Критическая память (${pct}%)`,
    elevatedStripLabel: (summary) => `Ресурсы на пределе · ${summary}`,
    pressureLabel: (level) =>
      level === 'elevated'
        ? 'Повышенная нагрузка на ресурсы'
        : level === 'warning'
          ? 'Предупреждение о ресурсах'
          : 'Критическая нехватка ресурсов',
    loadTooltip: (r) =>
      `Допуск по нагрузке: ${formatLoadMeta(r)} — открыть графики метрик`,
    memoryTooltip: (r) => {
      const scopeLabel =
        r.scope === 'cgroup'
          ? 'Память контейнера'
          : r.scope === 'host'
            ? 'Память хоста'
            : 'RSS дерева daemon';
      return `${scopeLabel}: ${formatMemMeta(r, MEM_META_RU)} — открыть статус daemon`;
    },
    diskTooltip: (r) =>
      `Минимальный запас диска: ${formatDiskMeta(r, DISK_META_RU)} — открыть статус daemon`,
    isolate: identity,
  },
  ar: {
    groupLabel: 'هامش موارد الخادم',
    loadShort: 'الحمل',
    memoryShort: 'الذاكرة',
    diskShort: 'القرص',
    memoryAlertHigh: (pct) => `الذاكرة مرتفعة (${ltr(`${pct}%`)})`,
    memoryAlertCritical: (pct) => `الذاكرة حرجة (${ltr(`${pct}%`)})`,
    elevatedStripLabel: (summary) => `الموارد مضغوطة · ${summary}`,
    pressureLabel: (level) =>
      level === 'elevated'
        ? 'الموارد مرتفعة'
        : level === 'warning'
          ? 'تحذير الموارد'
          : 'الموارد حرجة',
    loadTooltip: (r) =>
      `حمل الخادم: ${ltr(formatLoadMeta(r))} — فتح رسوم المقاييس`,
    memoryTooltip: (r) => {
      const scopeLabel =
        r.scope === 'cgroup'
          ? 'ذاكرة الحاوية'
          : r.scope === 'host'
            ? 'ذاكرة المضيف'
            : 'ذاكرة شجرة الخادم';
      return `${scopeLabel}: ${formatMemMeta(r, MEM_META_AR)} — فتح حالة الخادم`;
    },
    diskTooltip: (r) =>
      `أقل هامش متاح للقرص: ${formatDiskMeta(r, DISK_META_AR)} — فتح حالة الخادم`,
    isolate: ltr,
  },
  ja: {
    groupLabel: 'デーモンのリソース余裕',
    loadShort: '負荷',
    memoryShort: 'メモリ',
    diskShort: 'ディスク',
    memoryAlertHigh: (pct) => `メモリ高水準 (${pct}%)`,
    memoryAlertCritical: (pct) => `メモリ危険水準 (${pct}%)`,
    elevatedStripLabel: (summary) => `リソース逼迫 · ${summary}`,
    pressureLabel: (level) =>
      level === 'elevated'
        ? 'リソース高水準'
        : level === 'warning'
          ? 'リソース警告'
          : 'リソース危険水準',
    loadTooltip: (r) =>
      `負荷アドミッション: ${formatLoadMeta(r)} — メトリクスチャートを開く`,
    memoryTooltip: (r) => {
      const scopeLabel =
        r.scope === 'cgroup'
          ? 'コンテナメモリ'
          : r.scope === 'host'
            ? 'ホストメモリ'
            : 'デーモンツリー RSS';
      return `${scopeLabel}: ${formatMemMeta(r, MEM_META_JA)} — デーモンステータスを開く`;
    },
    diskTooltip: (r) =>
      `監視対象ディスクの最小空き容量: ${formatDiskMeta(r, DISK_META_JA)} — デーモンステータスを開く`,
    isolate: identity,
  },
};

export function getDaemonResourceCopy(
  language: WebShellLanguage,
): DaemonResourceCopy {
  return COPY[language] ?? COPY.en;
}

export function formatResourceSummaryLine(
  headroom: DaemonResourceHeadroom,
  language: WebShellLanguage,
  onlyAttention = false,
): string | undefined {
  if (!headroom.hasAny) return undefined;
  const copy = getDaemonResourceCopy(language);
  const parts: string[] = [];
  if (headroom.load && (!onlyAttention || headroom.load.level !== 'normal')) {
    parts.push(`${copy.loadShort} ${copy.isolate(headroom.load.displayValue)}`);
  }
  if (
    headroom.memory &&
    (!onlyAttention || headroom.memory.level !== 'normal')
  ) {
    parts.push(
      `${copy.memoryShort} ${copy.isolate(headroom.memory.displayValue)}`,
    );
  }
  if (headroom.disk && (!onlyAttention || headroom.disk.level !== 'normal')) {
    parts.push(`${copy.diskShort} ${copy.isolate(headroom.disk.displayValue)}`);
  }
  return parts.length > 0 ? parts.join(' · ') : undefined;
}
