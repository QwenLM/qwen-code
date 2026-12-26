/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonDiskSpaceLevel,
  DaemonDiskSpaceMountSnapshot,
  DaemonDiskSpaceSnapshot,
} from '../../daemon/index.js';
import type { WebShellLanguage } from '../../i18n.js';

export interface DaemonDiskCopy {
  stripLowBytes: (free: string, extraCount: number) => string;
  stripCriticalBytes: (free: string, extraCount: number) => string;
  stripLowInodes: (free: string, extraCount: number) => string;
  stripCriticalInodes: (free: string, extraCount: number) => string;
  stripDetail: (args: {
    mount: string;
    bytes: string;
    inodes?: string;
    extraCount: number;
  }) => string;
  liveOnsetWarning: string;
  liveOnsetCritical: string;
  mobileAlertLabel: (args: {
    baseLabel: string;
    overload: boolean;
    diskLevel: DaemonDiskSpaceLevel | undefined;
  }) => string;
  cardTitle: string;
  levelWarning: string;
  levelCritical: string;
  advisoryNote: string;
  copyAction: string;
  copied: string;
  mountsHeading: string;
  colMount: string;
  colSpace: string;
  colInodes: string;
  colThresholds: string;
  roleQwenHome: string;
  roleWorkspace: string;
  roleTmpdir: string;
  reasonBytes: string;
  reasonInodes: string;
  reasonBoth: string;
  runtimeLabel: string;
  runtimeDisabled: string;
  runtimeSampling: string;
  runtimeStalled: (lastReading: string) => string;
  cardFreshness: (state: DiskFreshnessState) => string;
  mountLastReading: (iso: string) => string;
  mountInodesLastReading: (iso: string) => string;
  runtimeHealthy: (minFree: string) => string;
  runtimeLow: (free: string, extraCount: number) => string;
  runtimeCritical: (free: string, extraCount: number) => string;
  freeOf: (free: string, total: string, pct: string) => string;
  thresholdSummary: (warn: string, crit: string) => string;
  inodeNotReported: string;
}

/**
 * How current a disk snapshot is. `stalled` means the monitor attempted a tick
 * after the newest reading it holds, so nothing in the snapshot is fresh.
 */
export type DiskFreshnessState =
  | { kind: 'pending'; attempt?: string }
  | { kind: 'partial'; at?: string }
  | { kind: 'complete'; at: string }
  | { kind: 'partialAfterComplete'; at: string; lastComplete: string }
  | { kind: 'stalled'; at: string; attempt: string }
  | { kind: 'stalledPartial'; at: string; attempt: string };

export interface DiskFreshness {
  readonly newestReading: number;
  readonly tickAtMs: number;
  readonly stalled: boolean;
  readonly state: DiskFreshnessState;
}

export function getDiskFreshness(
  snapshot: DaemonDiskSpaceSnapshot,
): DiskFreshness {
  const newestReading = Math.max(
    snapshot.sampledAtMs,
    ...snapshot.mounts.map((m) => m.sampledAtMs ?? 0),
  );
  // The attempt clock advances even when every probe fails, so a tick that
  // carried every device cannot pass as a freshly sampled one.
  const tickAtMs = snapshot.tickSampledAtMs ?? newestReading;
  const stalled = tickAtMs > newestReading;
  const everCompleted = snapshot.sampledAtMs > 0;
  const iso = (ms: number) => new Date(ms).toISOString();
  let state: DiskFreshnessState;
  if (newestReading === 0 && snapshot.mounts.length > 0) {
    // Older daemons omit per-mount stamps. Mounts with figures mean a sample
    // did happen, so this is an untimed partial reading, not "pending" — the
    // toolbar export's fallback already calls it a partial sample.
    state = { kind: 'partial' };
  } else if (newestReading === 0) {
    // A monitor broken since boot must not read like one started a second ago.
    state =
      tickAtMs > 0
        ? { kind: 'pending', attempt: iso(tickAtMs) }
        : { kind: 'pending' };
  } else if (stalled) {
    // Keep the partial qualifier: a host that never completed a sample is not
    // the same as one that completed at `at` and later went stale.
    state = everCompleted
      ? { kind: 'stalled', at: iso(newestReading), attempt: iso(tickAtMs) }
      : {
          kind: 'stalledPartial',
          at: iso(newestReading),
          attempt: iso(tickAtMs),
        };
  } else if (everCompleted && newestReading > snapshot.sampledAtMs) {
    state = {
      kind: 'partialAfterComplete',
      at: iso(newestReading),
      lastComplete: iso(snapshot.sampledAtMs),
    };
  } else if (everCompleted) {
    state = { kind: 'complete', at: iso(newestReading) };
  } else {
    state = { kind: 'partial', at: iso(newestReading) };
  }
  return { newestReading, tickAtMs, stalled, state };
}

export interface FreshnessLabels {
  sampledAt: string;
  pending: string;
  partial: string;
  noReadingSince: (iso: string) => string;
  /**
   * Projects the reading timestamp. RTL locales must isolate it: a bare ISO
   * stamp inside Arabic text is re-laid-out by the bidi algorithm, which puts
   * the date half to the right of the time half.
   */
  at: (iso: string) => string;
  lastAttempt: (iso: string) => string;
  lastComplete: (iso: string) => string;
}

function freshnessLine(state: DiskFreshnessState, l: FreshnessLabels): string {
  const head = `${l.sampledAt}: `;
  switch (state.kind) {
    case 'pending':
      return state.attempt
        ? `${head}${l.pending} (${l.lastAttempt(state.attempt)})`
        : `${head}${l.pending}`;
    case 'partial':
      return state.at
        ? `${head}${l.at(state.at)} (${l.partial})`
        : `${head}${l.partial}`;
    case 'complete':
      return `${head}${l.at(state.at)}`;
    case 'partialAfterComplete':
      return `${head}${l.at(state.at)} (${l.lastComplete(state.lastComplete)})`;
    case 'stalled':
      return `${head}${l.at(state.at)} (${l.noReadingSince(state.at)}; ${l.lastAttempt(state.attempt)})`;
    case 'stalledPartial':
      return `${head}${l.at(state.at)} (${l.partial}; ${l.noReadingSince(state.at)}; ${l.lastAttempt(state.attempt)})`;
  }
}

/**
 * English freshness phrases, shared with the toolbar diagnostics export so the
 * two surfaces cannot drift to two spellings of the same qualifier.
 */
export const ENGLISH_FRESHNESS_LABELS: FreshnessLabels = {
  sampledAt: 'Sampled at',
  pending: 'pending',
  partial: 'partial sample',
  noReadingSince: (iso) => `no reading since ${iso}`,
  at: (iso) => iso,
  lastAttempt: (iso) => `last attempt ${iso}`,
  lastComplete: (iso) => `last complete: ${iso}`,
};

/**
 * Bracketed reading-age clauses shared by the card's copied text and the
 * toolbar diagnostics export, so one snapshot cannot be pasted with two
 * spellings of the same age. The cli-side issue message uses this wording too.
 */
export function formatDiskInodeAgeClause(
  mount: DaemonDiskSpaceMountSnapshot,
): string {
  // Inode figures older than this row's own byte figures: the bytes were
  // re-read while the inode counts were carried.
  return mount.inodesSampledAtMs !== undefined &&
    mount.sampledAtMs !== undefined &&
    mount.inodesSampledAtMs < mount.sampledAtMs
    ? ` [inodes last read ${new Date(mount.inodesSampledAtMs).toISOString()}]`
    : '';
}

export function formatDiskCarriedAgeClause(
  mount: DaemonDiskSpaceMountSnapshot,
  tickAtMs: number,
): string {
  // Compare against the attempt clock, not the newest reading: on a tick that
  // carried every device all stamps equal the sentinel, yet nothing is fresh.
  return mount.sampledAtMs !== undefined && mount.sampledAtMs < tickAtMs
    ? ` [last real reading ${new Date(mount.sampledAtMs).toISOString()}]`
    : '';
}

/** English `Sampled at:` line for the card's copied diagnostics text. */
export function formatDiskSampledAtLine(
  snapshot: DaemonDiskSpaceSnapshot,
): string {
  return freshnessLine(
    getDiskFreshness(snapshot).state,
    ENGLISH_FRESHNESS_LABELS,
  );
}

const LRI = '\u2066';
const PDI = '\u2069';

function ltr(value: string): string {
  return `${LRI}${value}${PDI}`;
}

export function formatDiskBytes(bytes: number): string {
  // Compact alert formatter for the sidebar strip, diagnostic card, Runtime disk
  // row, and the card's copied text (1 decimal GB, rounded MB). Two surfaces
  // deliberately do NOT use it: the memory chart's `formatBytes`
  // (daemon-status-format.ts) and the toolbar diagnostics export
  // (daemon-status-export.ts), which prints IEC binary units for every figure.
  const safe = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  if (safe >= 1024 ** 4) return `${(safe / 1024 ** 4).toFixed(1)} TB`;
  if (safe >= 1024 ** 3) return `${(safe / 1024 ** 3).toFixed(1)} GB`;
  if (safe >= 1024 ** 2) return `${Math.round(safe / 1024 ** 2)} MB`;
  if (safe >= 1024) return `${Math.round(safe / 1024)} KB`;
  return `${Math.round(safe)} B`;
}

export function formatDiskInodes(
  count: number,
  language: WebShellLanguage,
): string {
  const safe = Number.isFinite(count) && count > 0 ? Math.round(count) : 0;
  if (language === 'zh-CN') {
    if (safe >= 10_000) return `${(safe / 10_000).toFixed(1)} 万`;
    return `${safe}`;
  }
  if (language === 'zh-TW') {
    if (safe >= 10_000) return `${(safe / 10_000).toFixed(1)} 萬`;
    return `${safe}`;
  }
  if (safe >= 1_000_000) return `${(safe / 1_000_000).toFixed(1)}M`;
  if (safe >= 10_000) return `${Math.round(safe / 1_000)}k`;
  if (safe >= 1_000) return `${(safe / 1_000).toFixed(1)}k`;
  return `${safe}`;
}

export function formatPercent(ratio: number): string {
  const pct = Math.max(0, Math.min(100, ratio * 100));
  return pct < 10 ? `${pct.toFixed(1)}%` : `${Math.round(pct)}%`;
}

function extraSuffix(extraCount: number): string {
  return extraCount > 0 ? ` (+${extraCount})` : '';
}

const COPY: Record<WebShellLanguage, DaemonDiskCopy> = {
  en: {
    stripLowBytes: (free, extra) =>
      `Low disk space · ${free} free${extraSuffix(extra)}`,
    stripCriticalBytes: (free, extra) =>
      `Disk almost full · ${free} free${extraSuffix(extra)}`,
    stripLowInodes: (free, extra) =>
      `Low disk inodes · ${free} free${extraSuffix(extra)}`,
    stripCriticalInodes: (free, extra) =>
      `Disk inodes almost exhausted · ${free} free${extraSuffix(extra)}`,
    stripDetail: ({ mount, bytes, inodes, extraCount }) =>
      `${mount}: ${bytes}${inodes ? `; inodes ${inodes}` : ''}${
        extraCount > 0 ? ` (+${extraCount} more)` : ''
      }. Sessions remain available so you can reclaim space.`,
    liveOnsetWarning: 'Daemon disk space is running low.',
    liveOnsetCritical: 'Daemon disk space is critically low.',
    mobileAlertLabel: ({ baseLabel, overload, diskLevel }) => {
      const parts: string[] = [];
      if (diskLevel === 'critical') parts.push('Disk almost full');
      else if (diskLevel === 'warning') parts.push('Low disk space');
      if (overload) parts.push('System overloaded');
      return parts.length > 0
        ? `${baseLabel} (${parts.join(', ')})`
        : baseLabel;
    },
    cardTitle: 'Disk space diagnostics',
    levelWarning: 'Low',
    levelCritical: 'Critical',
    advisoryNote:
      'Advisory only — existing and new sessions remain available so you can inspect usage and clean up worktrees, caches, build artifacts, or logs.',
    copyAction: 'Copy diagnostics',
    copied: 'Copied',
    mountsHeading: 'Monitored filesystems',
    colMount: 'Filesystem & targets',
    colSpace: 'Free space',
    colInodes: 'Free inodes',
    colThresholds: 'Thresholds (warn / crit)',
    roleQwenHome: '~/.qwen',
    roleWorkspace: 'Workspace',
    roleTmpdir: 'Temp dir',
    reasonBytes: 'Low bytes',
    reasonInodes: 'Low inodes',
    reasonBoth: 'Low bytes & inodes',
    runtimeLabel: 'Disk space',
    runtimeDisabled: 'Disabled',
    runtimeSampling: 'Sampling…',
    runtimeStalled: (lastReading) => `Stale (last reading ${lastReading})`,
    cardFreshness: (state) => freshnessLine(state, ENGLISH_FRESHNESS_LABELS),
    mountLastReading: (iso) => `last real reading ${iso}`,
    mountInodesLastReading: (iso) => `inodes last read ${iso}`,
    runtimeHealthy: (minFree) => `Healthy (min ${minFree} free)`,
    runtimeLow: (free, extra) => `Low (${free} free${extraSuffix(extra)})`,
    runtimeCritical: (free, extra) =>
      `Critical (${free} free${extraSuffix(extra)})`,
    freeOf: (free, total, pct) => `${free} / ${total} (${pct})`,
    thresholdSummary: (warn, crit) => `< ${warn} / < ${crit}`,
    inodeNotReported: '—',
  },
  'zh-CN': {
    stripLowBytes: (free, extra) =>
      `磁盘空间不足 · 剩余 ${free}${extraSuffix(extra)}`,
    stripCriticalBytes: (free, extra) =>
      `磁盘即将耗尽 · 剩余 ${free}${extraSuffix(extra)}`,
    stripLowInodes: (free, extra) =>
      `磁盘 inode 不足 · 剩余 ${free}${extraSuffix(extra)}`,
    stripCriticalInodes: (free, extra) =>
      `磁盘 inode 即将耗尽 · 剩余 ${free}${extraSuffix(extra)}`,
    stripDetail: ({ mount, bytes, inodes, extraCount }) =>
      `${mount}：可用 ${bytes}${inodes ? `，inode ${inodes}` : ''}${
        extraCount > 0 ? `（另有 ${extraCount} 个挂载点告警）` : ''
      }。会话保持可用，便于排查和清理空间。`,
    liveOnsetWarning: '后台磁盘空间不足。',
    liveOnsetCritical: '后台磁盘空间即将耗尽。',
    mobileAlertLabel: ({ baseLabel, overload, diskLevel }) => {
      const parts: string[] = [];
      if (diskLevel === 'critical') parts.push('磁盘即将耗尽');
      else if (diskLevel === 'warning') parts.push('磁盘空间不足');
      if (overload) parts.push('系统过载');
      return parts.length > 0
        ? `${baseLabel}（${parts.join('、')}）`
        : baseLabel;
    },
    cardTitle: '磁盘空间诊断',
    levelWarning: '偏低',
    levelCritical: '危急',
    advisoryNote:
      '仅作提醒，不阻断已有或新建会话；可直接排查并清理无用的 worktree、构建产物、缓存或日志。',
    copyAction: '复制诊断信息',
    copied: '已复制',
    mountsHeading: '受监测文件系统',
    colMount: '挂载点与关联目录',
    colSpace: '可用空间',
    colInodes: '可用 inode',
    colThresholds: '告警 / 危急阈值',
    roleQwenHome: '~/.qwen',
    roleWorkspace: '工作区',
    roleTmpdir: '临时目录',
    reasonBytes: '空间不足',
    reasonInodes: 'inode 不足',
    reasonBoth: '空间与 inode 均不足',
    runtimeLabel: '磁盘空间',
    runtimeDisabled: '已关闭',
    runtimeSampling: '采样中…',
    runtimeStalled: (lastReading) => `已停摆（最后读数 ${lastReading}）`,
    cardFreshness: (state) =>
      freshnessLine(state, {
        sampledAt: '采样时间',
        at: (iso) => iso,
        pending: '尚未采样',
        partial: '部分采样',
        noReadingSince: (iso) => `自 ${iso} 起无新读数`,
        lastAttempt: (iso) => `最近尝试 ${iso}`,
        lastComplete: (iso) => `上次完整 ${iso}`,
      }),
    mountLastReading: (iso) => `最后真实读数 ${iso}`,
    mountInodesLastReading: (iso) => `inode 最后读取 ${iso}`,
    runtimeHealthy: (minFree) => `正常（最低剩余 ${minFree}）`,
    runtimeLow: (free, extra) => `偏低（剩余 ${free}${extraSuffix(extra)}）`,
    runtimeCritical: (free, extra) =>
      `危急（剩余 ${free}${extraSuffix(extra)}）`,
    freeOf: (free, total, pct) => `${free} / ${total}（${pct}）`,
    thresholdSummary: (warn, crit) => `< ${warn} / < ${crit}`,
    inodeNotReported: '—',
  },
  'zh-TW': {
    stripLowBytes: (free, extra) =>
      `磁碟空間不足 · 剩餘 ${free}${extraSuffix(extra)}`,
    stripCriticalBytes: (free, extra) =>
      `磁碟即將耗盡 · 剩餘 ${free}${extraSuffix(extra)}`,
    stripLowInodes: (free, extra) =>
      `磁碟 inode 不足 · 剩餘 ${free}${extraSuffix(extra)}`,
    stripCriticalInodes: (free, extra) =>
      `磁碟 inode 即將耗盡 · 剩餘 ${free}${extraSuffix(extra)}`,
    stripDetail: ({ mount, bytes, inodes, extraCount }) =>
      `${mount}：可用 ${bytes}${inodes ? `，inode ${inodes}` : ''}${
        extraCount > 0 ? `（另有 ${extraCount} 個掛載點告警）` : ''
      }。工作階段保持可用，便於排查與清理空間。`,
    liveOnsetWarning: '背景磁碟空間不足。',
    liveOnsetCritical: '背景磁碟空間即將耗盡。',
    mobileAlertLabel: ({ baseLabel, overload, diskLevel }) => {
      const parts: string[] = [];
      if (diskLevel === 'critical') parts.push('磁碟即將耗盡');
      else if (diskLevel === 'warning') parts.push('磁碟空間不足');
      if (overload) parts.push('系統超載');
      return parts.length > 0
        ? `${baseLabel}（${parts.join('、')}）`
        : baseLabel;
    },
    cardTitle: '磁碟空間診斷',
    levelWarning: '偏低',
    levelCritical: '危急',
    advisoryNote:
      '僅作提醒，不阻斷現有或新建工作階段；可直接排查並清理無用的 worktree、建置產物、快取或日誌。',
    copyAction: '複製診斷資訊',
    copied: '已複製',
    mountsHeading: '受監測檔案系統',
    colMount: '掛載點與關聯目錄',
    colSpace: '可用空間',
    colInodes: '可用 inode',
    colThresholds: '告警 / 危急門檻',
    roleQwenHome: '~/.qwen',
    roleWorkspace: '工作區',
    roleTmpdir: '暫存目錄',
    reasonBytes: '空間不足',
    reasonInodes: 'inode 不足',
    reasonBoth: '空間與 inode 均不足',
    runtimeLabel: '磁碟空間',
    runtimeDisabled: '已停用',
    runtimeSampling: '取樣中…',
    runtimeStalled: (lastReading) => `已停擺（最後讀數 ${lastReading}）`,
    cardFreshness: (state) =>
      freshnessLine(state, {
        sampledAt: '取樣時間',
        at: (iso) => iso,
        pending: '尚未取樣',
        partial: '部分取樣',
        noReadingSince: (iso) => `自 ${iso} 起無新讀數`,
        lastAttempt: (iso) => `最近嘗試 ${iso}`,
        lastComplete: (iso) => `上次完整 ${iso}`,
      }),
    mountLastReading: (iso) => `最後真實讀數 ${iso}`,
    mountInodesLastReading: (iso) => `inode 最後讀取 ${iso}`,
    runtimeHealthy: (minFree) => `正常（最低剩餘 ${minFree}）`,
    runtimeLow: (free, extra) => `偏低（剩餘 ${free}${extraSuffix(extra)}）`,
    runtimeCritical: (free, extra) =>
      `危急（剩餘 ${free}${extraSuffix(extra)}）`,
    freeOf: (free, total, pct) => `${free} / ${total}（${pct}）`,
    thresholdSummary: (warn, crit) => `< ${warn} / < ${crit}`,
    inodeNotReported: '—',
  },
  ru: {
    stripLowBytes: (free, extra) =>
      `Мало места на диске · свободно ${free}${extraSuffix(extra)}`,
    stripCriticalBytes: (free, extra) =>
      `Диск почти заполнен · свободно ${free}${extraSuffix(extra)}`,
    stripLowInodes: (free, extra) =>
      `Мало inode на диске · свободно ${free}${extraSuffix(extra)}`,
    stripCriticalInodes: (free, extra) =>
      `Inode почти исчерпаны · свободно ${free}${extraSuffix(extra)}`,
    stripDetail: ({ mount, bytes, inodes, extraCount }) =>
      `${mount}: ${bytes}${inodes ? `; inode ${inodes}` : ''}${
        extraCount > 0 ? ` (+${extraCount} ещё)` : ''
      }. Сессии остаются доступными для очистки диска.`,
    liveOnsetWarning: 'Мало свободного места на диске службы.',
    liveOnsetCritical: 'Критически мало свободного места на диске службы.',
    mobileAlertLabel: ({ baseLabel, overload, diskLevel }) => {
      const parts: string[] = [];
      if (diskLevel === 'critical') parts.push('Диск почти заполнен');
      else if (diskLevel === 'warning') parts.push('Мало места на диске');
      if (overload) parts.push('Система перегружена');
      return parts.length > 0
        ? `${baseLabel} (${parts.join(', ')})`
        : baseLabel;
    },
    cardTitle: 'Диагностика дискового пространства',
    levelWarning: 'Низкий',
    levelCritical: 'Критический',
    advisoryNote:
      'Только уведомление — текущие и новые сессии остаются доступными, чтобы можно было очистить worktree, кэш, артефакты сборки или логи.',
    copyAction: 'Скопировать диагностику',
    copied: 'Скопировано',
    mountsHeading: 'Отслеживаемые файловые системы',
    colMount: 'Файловая система и пути',
    colSpace: 'Свободно',
    colInodes: 'Свободные inode',
    colThresholds: 'Пороги (пред. / крит.)',
    roleQwenHome: '~/.qwen',
    roleWorkspace: 'Рабочая область',
    roleTmpdir: 'Временный каталог',
    reasonBytes: 'Мало байт',
    reasonInodes: 'Мало inode',
    reasonBoth: 'Мало байт и inode',
    runtimeLabel: 'Дисковое пространство',
    runtimeDisabled: 'Отключено',
    runtimeSampling: 'Измерение…',
    runtimeStalled: (lastReading) =>
      `Устарело (последнее чтение ${lastReading})`,
    cardFreshness: (state) =>
      freshnessLine(state, {
        sampledAt: 'Замер',
        at: (iso) => iso,
        pending: 'ещё не выполнен',
        partial: 'частичный замер',
        noReadingSince: (iso) => `новых чтений с ${iso} нет`,
        lastAttempt: (iso) => `последняя попытка ${iso}`,
        lastComplete: (iso) => `последний полный ${iso}`,
      }),
    mountLastReading: (iso) => `последнее реальное чтение ${iso}`,
    mountInodesLastReading: (iso) => `inode прочитаны ${iso}`,
    runtimeHealthy: (minFree) => `В норме (мин. ${minFree} свободно)`,
    runtimeLow: (free, extra) => `Мало (${free} свободно${extraSuffix(extra)})`,
    runtimeCritical: (free, extra) =>
      `Критически мало (${free} свободно${extraSuffix(extra)})`,
    freeOf: (free, total, pct) => `${free} / ${total} (${pct})`,
    thresholdSummary: (warn, crit) => `< ${warn} / < ${crit}`,
    inodeNotReported: '—',
  },
  ar: {
    stripLowBytes: (free, extra) =>
      `مساحة القرص منخفضة · المتاح ${ltr(free)}${extra > 0 ? ` ${ltr(`(+${extra})`)}` : ''}`,
    stripCriticalBytes: (free, extra) =>
      `القرص شبه ممتلئ · المتاح ${ltr(free)}${extra > 0 ? ` ${ltr(`(+${extra})`)}` : ''}`,
    stripLowInodes: (free, extra) =>
      `عقد القرص منخفضة · المتاح ${ltr(free)}${extra > 0 ? ` ${ltr(`(+${extra})`)}` : ''}`,
    stripCriticalInodes: (free, extra) =>
      `عقد القرص شبه مستنفدة · المتاح ${ltr(free)}${extra > 0 ? ` ${ltr(`(+${extra})`)}` : ''}`,
    stripDetail: ({ mount, bytes, inodes, extraCount }) =>
      `${ltr(mount)}: ${ltr(bytes)}${inodes ? `؛ ${ltr(`inodes ${inodes}`)}` : ''}${
        extraCount > 0 ? ` ${ltr(`(+${extraCount})`)}` : ''
      }. تبقى الجلسات متاحة لتنظيف المساحة.`,
    liveOnsetWarning: 'مساحة القرص في الخادم منخفضة.',
    liveOnsetCritical: 'مساحة القرص في الخادم منخفضة بشكل حرج.',
    mobileAlertLabel: ({ baseLabel, overload, diskLevel }) => {
      const parts: string[] = [];
      if (diskLevel === 'critical') parts.push('القرص شبه ممتلئ');
      else if (diskLevel === 'warning') parts.push('مساحة القرص منخفضة');
      if (overload) parts.push('النظام محمّل بشكل زائد');
      return parts.length > 0
        ? `${baseLabel} (${parts.join('، ')})`
        : baseLabel;
    },
    cardTitle: 'تشخيص مساحة القرص',
    levelWarning: 'منخفض',
    levelCritical: 'حرج',
    advisoryNote:
      'تنبيه إرشادي فقط — تبقى الجلسات الحالية والجديدة متاحة لتفقد الاستهلاك وتنظيف worktree والذاكرة المؤقتة أو السجلات.',
    copyAction: 'نسخ التشخيص',
    copied: 'تم النسخ',
    mountsHeading: 'أنظمة الملفات المراقَبة',
    colMount: 'نظام الملفات والمسارات',
    colSpace: 'المساحة المتاحة',
    colInodes: 'العقد المتاحة',
    colThresholds: 'الحدود (تحذير / حرج)',
    roleQwenHome: ltr('~/.qwen'),
    roleWorkspace: 'مساحة العمل',
    roleTmpdir: 'المجلد المؤقت',
    reasonBytes: 'مساحة منخفضة',
    reasonInodes: 'عقد منخفضة',
    reasonBoth: 'مساحة وعقد منخفضة',
    runtimeLabel: 'مساحة القرص',
    runtimeDisabled: 'معطّل',
    runtimeSampling: 'جارٍ القياس…',
    runtimeStalled: (lastReading) => `متوقف (آخر قراءة ${ltr(lastReading)})`,
    cardFreshness: (state) =>
      freshnessLine(state, {
        sampledAt: 'وقت القياس',
        at: ltr,
        pending: 'لم يتم بعد',
        partial: 'قياس جزئي',
        noReadingSince: (iso) => `لا قراءات جديدة منذ ${ltr(iso)}`,
        lastAttempt: (iso) => `آخر محاولة ${ltr(iso)}`,
        lastComplete: (iso) => `آخر قياس كامل ${ltr(iso)}`,
      }),
    mountLastReading: (iso) => `آخر قراءة فعلية ${ltr(iso)}`,
    mountInodesLastReading: (iso) => `آخر قراءة inode ${ltr(iso)}`,
    runtimeHealthy: (minFree) => `سليم (الأدنى ${ltr(minFree)})`,
    runtimeLow: (free, extra) =>
      `منخفض (${ltr(free)}${extra > 0 ? ` ${ltr(`(+${extra})`)}` : ''})`,
    runtimeCritical: (free, extra) =>
      `حرج (${ltr(free)}${extra > 0 ? ` ${ltr(`(+${extra})`)}` : ''})`,
    freeOf: (free, total, pct) => ltr(`${free} / ${total} (${pct})`),
    thresholdSummary: (warn, crit) => ltr(`< ${warn} / < ${crit}`),
    inodeNotReported: '—',
  },
  ja: {
    stripLowBytes: (free, extra) =>
      `ディスク空き容量不足 · ${free} 空き${extraSuffix(extra)}`,
    stripCriticalBytes: (free, extra) =>
      `ディスクがほぼ満杯 · ${free} 空き${extraSuffix(extra)}`,
    stripLowInodes: (free, extra) =>
      `ディスク inode 不足 · ${free} 空き${extraSuffix(extra)}`,
    stripCriticalInodes: (free, extra) =>
      `ディスクの inode がほぼ枯渇 · ${free} 空き${extraSuffix(extra)}`,
    stripDetail: ({ mount, bytes, inodes, extraCount }) =>
      `${mount}: ${bytes}${inodes ? `; inode ${inodes}` : ''}${extraCount > 0 ? ` (+${extraCount} 件)` : ''}. セッションは引き続き利用できるので、容量を確保できます。`,
    liveOnsetWarning: 'デーモンのディスク容量が少なくなっています。',
    liveOnsetCritical: 'デーモンのディスク容量が極めて少なくなっています。',
    mobileAlertLabel: ({ baseLabel, overload, diskLevel }) => {
      const parts = [];
      if (diskLevel === 'critical') parts.push('ディスクがほぼ満杯');
      else if (diskLevel === 'warning') parts.push('ディスク空き容量不足');
      if (overload) parts.push('システム過負荷');
      return parts.length > 0
        ? `${baseLabel} (${parts.join('、')})`
        : baseLabel;
    },
    cardTitle: 'ディスク容量の診断',
    levelWarning: '低',
    levelCritical: '重大',
    advisoryNote:
      '警告のみ — 既存および新規のセッションは引き続き利用できるため、使用状況を確認し、ワークツリー、キャッシュ、ビルド成果物、ログを整理できます。',
    copyAction: '診断情報をコピー',
    copied: 'コピーしました',
    mountsHeading: '監視対象のファイルシステム',
    colMount: 'ファイルシステムとターゲット',
    colSpace: '空き容量',
    colInodes: '空き inode',
    colThresholds: 'しきい値 (警告 / 重大)',
    roleQwenHome: '~/.qwen',
    roleWorkspace: 'ワークスペース',
    roleTmpdir: '一時ディレクトリ',
    reasonBytes: '空きバイト数不足',
    reasonInodes: 'inode 不足',
    reasonBoth: '空きバイト数と inode の不足',
    runtimeLabel: 'ディスク容量',
    runtimeDisabled: '無効',
    runtimeSampling: 'サンプリング中…',
    runtimeStalled: (lastReading) => `情報が古い (最終読み取り ${lastReading})`,
    cardFreshness: (state) =>
      freshnessLine(state, {
        sampledAt: 'サンプリング時刻',
        at: (iso) => iso,
        pending: '未サンプリング',
        partial: '部分サンプリング',
        noReadingSince: (iso) => `${iso} 以降の新しい読み取りなし`,
        lastAttempt: (iso) => `最終試行 ${iso}`,
        lastComplete: (iso) => `前回の完全サンプリング: ${iso}`,
      }),
    mountLastReading: (iso) => `最終実測値 ${iso}`,
    mountInodesLastReading: (iso) => `inode 最終読み取り ${iso}`,
    runtimeHealthy: (minFree) => `正常 (最小 ${minFree} 空き)`,
    runtimeLow: (free, extra) => `低 (${free} 空き${extraSuffix(extra)})`,
    runtimeCritical: (free, extra) =>
      `重大 (${free} 空き${extraSuffix(extra)})`,
    freeOf: (free, total, pct) => `${free} / ${total} (${pct})`,
    thresholdSummary: (warn, crit) => `< ${warn} / < ${crit}`,
    inodeNotReported: '—',
  },
};

export function getDaemonDiskCopy(language: WebShellLanguage): DaemonDiskCopy {
  return COPY[language] ?? COPY.en;
}

export function formatDiskRoleLabel(
  role: string,
  copy: DaemonDiskCopy,
): string {
  if (role === 'qwen_home') return copy.roleQwenHome;
  if (role === 'workspace') return copy.roleWorkspace;
  if (role === 'tmpdir') return copy.roleTmpdir;
  return role;
}

export function formatDiskReasonLabel(
  reason: string | null,
  copy: DaemonDiskCopy,
): string | null {
  if (reason === 'bytes') return copy.reasonBytes;
  if (reason === 'inodes') return copy.reasonInodes;
  if (reason === 'both') return copy.reasonBoth;
  return null;
}

export interface DiskStripSummary {
  readonly level: 'warning' | 'critical';
  readonly label: string;
  readonly detail: string;
}

export function formatDiskStripSummary(
  snapshot: DaemonDiskSpaceSnapshot | undefined,
  language: WebShellLanguage,
): DiskStripSummary | undefined {
  if (!snapshot?.enabled || snapshot.level === 'ok') return undefined;
  const copy = getDaemonDiskCopy(language);
  const alerts = snapshot.mounts.filter((m) => m.level !== 'ok');
  const primary = alerts[0] ?? snapshot.mounts[0];
  const extraCount = Math.max(0, alerts.length - 1);
  const critical = snapshot.level === 'critical';
  if (!primary) {
    const label = critical
      ? copy.stripCriticalBytes('0 B', 0)
      : copy.stripLowBytes('0 B', 0);
    return {
      level: snapshot.level,
      label,
      detail: critical ? copy.liveOnsetCritical : copy.liveOnsetWarning,
    };
  }
  const inodeOnly =
    primary.reason === 'inodes' &&
    primary.freeInodes !== null &&
    primary.totalInodes !== null;
  const freeBytesText = formatDiskBytes(primary.freeBytes);
  const freeInodesText =
    primary.freeInodes !== null
      ? formatDiskInodes(primary.freeInodes, language)
      : null;
  const label = inodeOnly
    ? critical
      ? copy.stripCriticalInodes(freeInodesText!, extraCount)
      : copy.stripLowInodes(freeInodesText!, extraCount)
    : critical
      ? copy.stripCriticalBytes(freeBytesText, extraCount)
      : copy.stripLowBytes(freeBytesText, extraCount);
  const detail = copy.stripDetail({
    mount: primary.probePath,
    bytes: copy.freeOf(
      freeBytesText,
      formatDiskBytes(primary.totalBytes),
      formatPercent(primary.freeRatio),
    ),
    inodes:
      primary.freeInodes !== null &&
      primary.totalInodes !== null &&
      primary.freeInodeRatio !== null
        ? copy.freeOf(
            freeInodesText!,
            formatDiskInodes(primary.totalInodes, language),
            formatPercent(primary.freeInodeRatio),
          )
        : undefined,
    extraCount,
  });
  return { level: snapshot.level, label, detail };
}

export function formatDiskRuntimeValue(
  snapshot: DaemonDiskSpaceSnapshot | undefined,
  language: WebShellLanguage,
): string | undefined {
  if (!snapshot) return undefined;
  const copy = getDaemonDiskCopy(language);
  if (!snapshot.enabled) return copy.runtimeDisabled;
  if (snapshot.sampledAtMs === 0 && snapshot.mounts.length === 0) {
    return copy.runtimeSampling;
  }
  const alerts = snapshot.mounts.filter((m) => m.level !== 'ok');
  const extraCount = Math.max(0, alerts.length - 1);
  if (snapshot.level === 'critical') {
    const primary = alerts[0] ?? snapshot.mounts[0];
    const free = primary
      ? primary.reason === 'inodes' && primary.freeInodes !== null
        ? `${formatDiskInodes(primary.freeInodes, language)} inodes`
        : formatDiskBytes(primary.freeBytes)
      : '0 B';
    return copy.runtimeCritical(free, extraCount);
  }
  if (snapshot.level === 'warning') {
    const primary = alerts[0] ?? snapshot.mounts[0];
    const free = primary
      ? primary.reason === 'inodes' && primary.freeInodes !== null
        ? `${formatDiskInodes(primary.freeInodes, language)} inodes`
        : formatDiskBytes(primary.freeBytes)
      : '0 B';
    return copy.runtimeLow(free, extraCount);
  }
  // A carried `ok` snapshot is not health evidence: the alert branches above
  // still win, but a healthy-looking row must not print hours-old figures.
  const freshness = getDiskFreshness(snapshot);
  // Classify before the unsampled return: a host whose first tick read one
  // device and then failed every probe is stalled, not "just started".
  if (freshness.stalled && freshness.tickAtMs > 0) {
    return copy.runtimeStalled(new Date(freshness.newestReading).toISOString());
  }
  if (snapshot.sampledAtMs === 0 || snapshot.mounts.length === 0) {
    return copy.runtimeSampling;
  }
  const minMount = snapshot.mounts.reduce((lowest, m) =>
    m.freeBytes < lowest.freeBytes ? m : lowest,
  );
  // The figure this row prints is the lowest filesystem's. When that reading
  // was carried inside an otherwise fresh tick, name its age instead of
  // presenting it as the live minimum.
  if (
    minMount.sampledAtMs !== undefined &&
    minMount.sampledAtMs < freshness.tickAtMs
  ) {
    return copy.runtimeStalled(new Date(minMount.sampledAtMs).toISOString());
  }
  return copy.runtimeHealthy(formatDiskBytes(minMount.freeBytes));
}

export function formatDiskDiagnosticsText(
  snapshot: DaemonDiskSpaceSnapshot,
): string {
  const { tickAtMs } = getDiskFreshness(snapshot);
  const lines = [
    `Daemon disk space diagnostics (${snapshot.level})`,
    formatDiskSampledAtLine(snapshot),
  ];
  for (const mount of snapshot.mounts) {
    const bytesLine = `${formatDiskBytes(mount.freeBytes)} / ${formatDiskBytes(mount.totalBytes)} (${formatPercent(mount.freeRatio)})`;
    const inodeAge = formatDiskInodeAgeClause(mount);
    const inodeLine =
      mount.freeInodes !== null &&
      mount.totalInodes !== null &&
      mount.freeInodeRatio !== null
        ? `, inodes ${mount.freeInodes} / ${mount.totalInodes} (${formatPercent(mount.freeInodeRatio)})${inodeAge}`
        : '';
    const roles = mount.roles.join(', ');
    const readingAge = formatDiskCarriedAgeClause(mount, tickAtMs);
    lines.push(
      `- [${mount.level}${mount.reason ? `:${mount.reason}` : ''}] ${mount.probePath}${readingAge} (${roles}): ${bytesLine}${inodeLine}`,
    );
    if (mount.paths.length > 0) {
      lines.push(`  paths: ${mount.paths.join(', ')}`);
    }
  }
  return lines.join('\n');
}
