/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonStatusReport } from '@qwen-code/web-shell/daemon-react-sdk';

export interface WorkspaceProblemCell {
  label: string;
  status: 'warning' | 'error';
  message?: string;
}

export interface RelativeAge {
  kind: 'justNow' | 'seconds' | 'minutes' | 'hours' | 'days';
  value?: number;
}

export function formatUptime(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (days > 0) return `${days}d ${hours}h ${minutes}m`;
  if (hours > 0) return `${hours}h ${minutes}m ${seconds}s`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

export function formatDurationMs(ms: number): string {
  ms = Math.max(0, ms);
  if (ms >= 60_000) return formatUptime(ms);
  if (ms >= 1000) {
    if (ms % 1000 === 0) return `${ms / 1000}s`;
    // Truncate, never round: rounding printed 59_999 as "60.0s", a full minute
    // on the branch that owns everything below 60_000.
    return `${Math.floor(ms / 100) / 10}s`;
  }
  return `${ms}ms`;
}

export function formatBytes(bytes: number): string {
  // Chart-oriented precision (2 decimal GB, 1 decimal MB) intentionally differs
  // from the compact alert-facing `formatDiskBytes` in daemon-disk-copy.ts
  // (1 decimal GB, rounded MB) used by the disk strip, card, Runtime row and the
  // card's copied text; aligning them would change the established memory-chart
  // formatting. The toolbar diagnostics export uses neither: it prints IEC
  // binary units through its own formatter in daemon-status-export.ts.
  const kb = bytes / 1024;
  if (kb < 1) return `${Math.round(bytes)} B`;
  const mb = kb / 1024;
  if (mb < 1) return `${kb.toFixed(kb < 10 ? 1 : 0)} KB`;
  return mb >= 1024 ? `${(mb / 1024).toFixed(2)} GB` : `${mb.toFixed(1)} MB`;
}

export function formatMegabytes(mb: number): string {
  // Compare the ROUNDED value: testing the raw one let 1023.6 print "1024 MB"
  // instead of crossing into GB.
  const rounded = Math.round(mb);
  if (rounded >= 1024) {
    const gb = mb / 1024;
    return `${Number.isInteger(gb) ? gb : gb.toFixed(1)} GB`;
  }
  return `${rounded} MB`;
}

export function formatCount(value: number): string {
  const n = Math.round(value);
  if (n >= 10_000) {
    return `${(n / 1000).toFixed(n % 1000 === 0 ? 0 : 1)}k`;
  }
  // Group explicitly: `toLocaleString()` follows the HOST locale, so the same
  // count rendered "1 234" or "1.234" depending on the OS setting while every
  // other number in this card uses `.` decimals.
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

export function formatPercent(value: number): string {
  return `${value.toFixed(value >= 100 || value === 0 ? 0 : 1)}%`;
}

// One decimal matches daemon-status.ts so a 0.795 ratio never rounds to "80%"
// while level still reads "hard" (80% is critical's threshold).
export function formatPressureRatio(ratio: number): string {
  return `${(Math.max(0, ratio) * 100).toFixed(1)}%`;
}

export function formatPathTail(path: string, segments = 2): string {
  const trimmed = path.replace(/[\\/]+$/, '');
  if (!trimmed) return path;
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  if (parts.length <= segments) return trimmed;
  return parts.slice(-segments).join('/');
}

/**
 * Shared summary-vs-full freshness arbitration for the dialog's overload
 * source and the clipboard export, so the two surfaces cannot drift apart.
 * Strictly newer valid timestamps win. Ties and unparseable timestamps keep
 * the live summary unless its poll errored, in which case the full report is
 * the last coherent reading on screen.
 */
export interface AcpConnectionBacklogSnapshot {
  bufferedConnectionFrames?: number;
  bufferedSessionFrames?: number;
  pendingDeliveryFrames?: number;
}

export function connectionBacklogFrames(
  connection: AcpConnectionBacklogSnapshot,
): number {
  return (
    (connection.bufferedConnectionFrames ?? 0) +
    (connection.bufferedSessionFrames ?? 0) +
    (connection.pendingDeliveryFrames ?? 0)
  );
}

export function isFullReportFresher(
  summaryTs: number,
  fullTs: number,
  summaryErrored: boolean,
): boolean {
  const bothValid = Number.isFinite(summaryTs) && Number.isFinite(fullTs);
  if (bothValid && fullTs > summaryTs) return true;
  if (bothValid && summaryTs > fullTs) return false;
  return summaryErrored;
}

export function resolveRelativeAnchorMs(
  epochMs: number,
  generatedAt?: string,
  fallbackNowMs = Date.now(),
): number {
  if (generatedAt) {
    const parsed = Date.parse(generatedAt);
    if (
      Number.isFinite(parsed) &&
      epochMs <= parsed + 5_000 &&
      parsed - epochMs < 365 * 86_400_000
    ) {
      return parsed;
    }
  }
  return fallbackNowMs;
}

export function formatRelativeAge(
  epochMs: number,
  anchorMs: number,
): RelativeAge | null {
  if (!Number.isFinite(epochMs) || !Number.isFinite(anchorMs)) return null;
  const diffMs = anchorMs - epochMs;
  if (diffMs < -60_000) return null;
  const clampedSec = Math.max(0, Math.floor(diffMs / 1000));
  if (clampedSec < 5) return { kind: 'justNow' };
  if (clampedSec < 60) return { kind: 'seconds', value: clampedSec };
  const mins = Math.floor(clampedSec / 60);
  if (mins < 60) return { kind: 'minutes', value: mins };
  const hours = Math.floor(mins / 60);
  if (hours < 24) return { kind: 'hours', value: hours };
  return { kind: 'days', value: Math.floor(hours / 24) };
}

export function channelWorkerState(
  worker: DaemonStatusReport['runtime']['channelWorker'],
): string {
  if (worker.exitCode != null) {
    return `${worker.state} (exit ${worker.exitCode})`;
  }
  if (worker.signal) return `${worker.state} (${worker.signal})`;
  return worker.state;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const SECTION_CELL_KEYS = [
  'cells',
  'servers',
  'errors',
  'skills',
  'tools',
  'providers',
  'hooks',
  'extensions',
  'budgets',
] as const;

export function extractProblemCells(data: unknown): WorkspaceProblemCell[] {
  if (!isRecord(data)) return [];
  const problems: WorkspaceProblemCell[] = [];
  for (const key of SECTION_CELL_KEYS) {
    const arr = data[key];
    if (!Array.isArray(arr)) continue;
    for (const item of arr) {
      if (!isRecord(item)) continue;
      const status = item['status'];
      if (status !== 'warning' && status !== 'error') continue;
      const label = String(
        item['kind'] ?? item['name'] ?? item['serverName'] ?? key,
      );
      const message =
        typeof item['error'] === 'string'
          ? item['error']
          : typeof item['hint'] === 'string'
            ? item['hint']
            : undefined;
      problems.push({ label, status, message });
    }
  }
  return problems;
}
