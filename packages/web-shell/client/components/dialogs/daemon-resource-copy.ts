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
} from '../sidebar/daemon-resource-headroom.js';

export interface DaemonResourceCopy {
  readonly groupLabel: string;
  readonly loadShort: string;
  readonly memoryShort: string;
  readonly diskShort: string;
  readonly memoryAlertHigh: (pct: number) => string;
  readonly memoryAlertCritical: (pct: number) => string;
  readonly elevatedStripLabel: (summary: string) => string;
  readonly loadTooltip: (reading: LoadHeadroomReading) => string;
  readonly memoryTooltip: (reading: MemoryHeadroomReading) => string;
  readonly diskTooltip: (reading: DiskHeadroomReading) => string;
}

const LRI = '\u2066';
const PDI = '\u2069';
const ltr = (value: string | number): string => `${LRI}${value}${PDI}`;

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

function formatMemMeta(r: MemoryHeadroomReading): string {
  return `${r.usedPercent}% (${formatCompactBytes(r.usedBytes)} / ${formatCompactBytes(r.totalBytes)}, ${formatCompactBytes(r.availableBytes)} free)`;
}

function formatDiskMeta(r: DiskHeadroomReading): string {
  const freePct = Math.round(r.minFreeRatio * 100);
  const base = `${formatCompactBytes(r.minFreeBytes)} / ${formatCompactBytes(r.minFreeTotalBytes)} (${freePct}%)`;
  if (r.minFreeInodeRatio !== undefined) {
    const inodeUsedPct = Math.round((1 - r.minFreeInodeRatio) * 100);
    return `${base} · inodes ${inodeUsedPct}%`;
  }
  return base;
}

const COPY: Record<WebShellLanguage, DaemonResourceCopy> = {
  en: {
    groupLabel: 'Daemon resource headroom',
    loadShort: 'Load',
    memoryShort: 'MEM',
    diskShort: 'DSK',
    memoryAlertHigh: (pct) => `Memory high (${pct}%)`,
    memoryAlertCritical: (pct) => `Memory critical (${pct}%)`,
    elevatedStripLabel: (summary) => `Resources tight · ${summary}`,
    loadTooltip: (r) =>
      `Load admission: ${formatLoadMeta(r)} — open Metrics charts`,
    memoryTooltip: (r) => {
      const scopeLabel =
        r.scope === 'cgroup'
          ? 'Container memory'
          : r.scope === 'host'
            ? 'Host memory'
            : 'Daemon tree RSS';
      return `${scopeLabel}: ${formatMemMeta(r)} — open Daemon Status`;
    },
    diskTooltip: (r) =>
      `Lowest monitored disk headroom: ${formatDiskMeta(r)} — open Daemon Status`,
  },
  'zh-CN': {
    groupLabel: 'Daemon 资源余量',
    loadShort: '负载',
    memoryShort: '内存',
    diskShort: '磁盘',
    memoryAlertHigh: (pct) => `内存偏高（${pct}%）`,
    memoryAlertCritical: (pct) => `内存危急（${pct}%）`,
    elevatedStripLabel: (summary) => `资源偏紧 · ${summary}`,
    loadTooltip: (r) => `负载准入：${formatLoadMeta(r)} — 打开指标图表`,
    memoryTooltip: (r) => {
      const scopeLabel =
        r.scope === 'cgroup'
          ? '容器内存'
          : r.scope === 'host'
            ? '宿主机内存'
            : 'Daemon 进程树 RSS';
      const avail = formatCompactBytes(r.availableBytes);
      return `${scopeLabel}：${r.usedPercent}%（${formatCompactBytes(r.usedBytes)} / ${formatCompactBytes(r.totalBytes)}，剩余 ${avail}）— 打开 Daemon 状态`;
    },
    diskTooltip: (r) => {
      const freePct = Math.round(r.minFreeRatio * 100);
      const base = `${formatCompactBytes(r.minFreeBytes)} / ${formatCompactBytes(r.minFreeTotalBytes)}（剩余 ${freePct}%）`;
      const inodePart =
        r.minFreeInodeRatio !== undefined
          ? ` · inode 已用 ${Math.round((1 - r.minFreeInodeRatio) * 100)}%`
          : '';
      return `最紧挂载点磁盘余量：${base}${inodePart} — 打开 Daemon 状态`;
    },
  },
  'zh-TW': {
    groupLabel: 'Daemon 資源餘量',
    loadShort: '負載',
    memoryShort: '記憶體',
    diskShort: '磁碟',
    memoryAlertHigh: (pct) => `記憶體偏高（${pct}%）`,
    memoryAlertCritical: (pct) => `記憶體危急（${pct}%）`,
    elevatedStripLabel: (summary) => `資源偏緊 · ${summary}`,
    loadTooltip: (r) => `負載准入：${formatLoadMeta(r)} — 開啟指標圖表`,
    memoryTooltip: (r) => {
      const scopeLabel =
        r.scope === 'cgroup'
          ? '容器記憶體'
          : r.scope === 'host'
            ? '主機記憶體'
            : 'Daemon 程序樹 RSS';
      const avail = formatCompactBytes(r.availableBytes);
      return `${scopeLabel}：${r.usedPercent}%（${formatCompactBytes(r.usedBytes)} / ${formatCompactBytes(r.totalBytes)}，剩餘 ${avail}）— 開啟 Daemon 狀態`;
    },
    diskTooltip: (r) => {
      const freePct = Math.round(r.minFreeRatio * 100);
      const base = `${formatCompactBytes(r.minFreeBytes)} / ${formatCompactBytes(r.minFreeTotalBytes)}（剩餘 ${freePct}%）`;
      const inodePart =
        r.minFreeInodeRatio !== undefined
          ? ` · inode 已用 ${Math.round((1 - r.minFreeInodeRatio) * 100)}%`
          : '';
      return `最緊掛載點磁碟餘量：${base}${inodePart} — 開啟 Daemon 狀態`;
    },
  },
  ru: {
    groupLabel: 'Запас ресурсов daemon',
    loadShort: 'Нагр.',
    memoryShort: 'ОЗУ',
    diskShort: 'Диск',
    memoryAlertHigh: (pct) => `Высокая память (${pct}%)`,
    memoryAlertCritical: (pct) => `Критическая память (${pct}%)`,
    elevatedStripLabel: (summary) => `Ресурсы на пределе · ${summary}`,
    loadTooltip: (r) =>
      `Допуск по нагрузке: ${formatLoadMeta(r)} — открыть графики метрик`,
    memoryTooltip: (r) => {
      const scopeLabel =
        r.scope === 'cgroup'
          ? 'Память контейнера'
          : r.scope === 'host'
            ? 'Память хоста'
            : 'RSS дерева daemon';
      const avail = formatCompactBytes(r.availableBytes);
      return `${scopeLabel}: ${r.usedPercent}% (${formatCompactBytes(r.usedBytes)} / ${formatCompactBytes(r.totalBytes)}, свободно ${avail}) — открыть статус daemon`;
    },
    diskTooltip: (r) => {
      const freePct = Math.round(r.minFreeRatio * 100);
      const base = `${formatCompactBytes(r.minFreeBytes)} / ${formatCompactBytes(r.minFreeTotalBytes)} (${freePct}%)`;
      const inodePart =
        r.minFreeInodeRatio !== undefined
          ? ` · inode ${Math.round((1 - r.minFreeInodeRatio) * 100)}%`
          : '';
      return `Минимальный запас диска: ${base}${inodePart} — открыть статус daemon`;
    },
  },
  ar: {
    groupLabel: 'هامش موارد الخادم',
    loadShort: 'الحمل',
    memoryShort: 'الذاكرة',
    diskShort: 'القرص',
    memoryAlertHigh: (pct) => `الذاكرة مرتفعة (${ltr(`${pct}%`)})`,
    memoryAlertCritical: (pct) => `الذاكرة حرجة (${ltr(`${pct}%`)})`,
    elevatedStripLabel: (summary) => `الموارد مضغوطة · ${summary}`,
    loadTooltip: (r) =>
      `حمل الخادم: ${ltr(formatLoadMeta(r))} — فتح رسوم المقاييس`,
    memoryTooltip: (r) => {
      const scopeLabel =
        r.scope === 'cgroup'
          ? 'ذاكرة الحاوية'
          : r.scope === 'host'
            ? 'ذاكرة المضيف'
            : 'ذاكرة شجرة الخادم';
      const usage = ltr(
        `${r.usedPercent}% (${formatCompactBytes(r.usedBytes)} / ${formatCompactBytes(r.totalBytes)})`,
      );
      return `${scopeLabel}: ${usage}، متاح ${ltr(formatCompactBytes(r.availableBytes))} — فتح حالة الخادم`;
    },
    diskTooltip: (r) => {
      const freePct = Math.round(r.minFreeRatio * 100);
      const base = ltr(
        `${formatCompactBytes(r.minFreeBytes)} / ${formatCompactBytes(r.minFreeTotalBytes)} (${freePct}%)`,
      );
      const inodePart =
        r.minFreeInodeRatio !== undefined
          ? ` · عقد الفهرسة ${ltr(`${Math.round((1 - r.minFreeInodeRatio) * 100)}%`)}`
          : '';
      return `أقل هامش متاح للقرص: ${base}${inodePart} — فتح حالة الخادم`;
    },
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
    parts.push(`${copy.loadShort} ${headroom.load.displayValue}`);
  }
  if (
    headroom.memory &&
    (!onlyAttention || headroom.memory.level !== 'normal')
  ) {
    parts.push(`${copy.memoryShort} ${headroom.memory.displayValue}`);
  }
  if (headroom.disk && (!onlyAttention || headroom.disk.level !== 'normal')) {
    parts.push(`${copy.diskShort} ${headroom.disk.displayValue}`);
  }
  return parts.length > 0 ? parts.join(' · ') : undefined;
}
