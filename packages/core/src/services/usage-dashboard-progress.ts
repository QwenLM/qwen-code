/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { RustUsageDiscoveryProgress } from './usage-scanner.js';
import type { UsageHistoryScanProgress } from './usageHistoryService.js';

export interface HistoryScanProgressTracker {
  onNativeDiscovery: (progress: RustUsageDiscoveryProgress) => void;
  resetAfterNativeFallback: () => void;
  beginScanBatch: (opts: {
    usedNativeDiscovery: boolean;
    cacheHits: number;
    needScan: number;
    skipped: number;
  }) => number;
  onRustBatchProgress: (baseScanned: number, scannedFiles: number) => void;
  onJsFileScanned: (baseScanned: number, rustResolved: number) => void;
}

export function createHistoryScanProgressTracker(
  onProgress: (progress: UsageHistoryScanProgress) => void,
): HistoryScanProgressTracker {
  let phase: 'discovering' | 'scanning' = 'discovering';
  let scanned = 0;
  let cached = 0;
  let skipped = 0;
  let total: number | undefined;
  let jsScanned = 0;
  const emit = () =>
    onProgress({
      phase,
      scannedFiles: scanned,
      ...(total !== undefined && { totalFiles: Math.max(total, scanned) }),
      ...(cached > 0 && { cachedFiles: cached }),
      ...(skipped > 0 && { skippedFiles: skipped }),
    });
  emit();
  return {
    onNativeDiscovery(p) {
      phase = p.phase;
      scanned = p.scannedFiles;
      cached = p.cachedFiles;
      skipped = p.skippedFiles;
      if (p.totalFiles !== undefined) total = p.totalFiles;
      emit();
    },
    resetAfterNativeFallback() {
      phase = 'discovering';
      scanned = 0;
      cached = 0;
      skipped = 0;
      total = undefined;
      jsScanned = 0;
      emit();
    },
    beginScanBatch({ usedNativeDiscovery, cacheHits, needScan, skipped: sk }) {
      const base = scanned;
      phase = 'scanning';
      cached = Math.max(cached, cacheHits);
      if (!usedNativeDiscovery) {
        skipped = sk;
        total = base + needScan;
      } else if (needScan > 0) {
        total = (total ?? base) + needScan;
      }
      emit();
      return base;
    },
    onRustBatchProgress(baseScanned, scannedFiles) {
      scanned = Math.max(scanned, baseScanned + scannedFiles);
      emit();
    },
    onJsFileScanned(baseScanned, rustResolved) {
      jsScanned += 1;
      scanned = Math.max(scanned, baseScanned + rustResolved + jsScanned);
      emit();
    },
  };
}

export type UsageDashboardProgressStage =
  | 'history'
  | 'ledgers'
  | 'discovering'
  | 'scanning'
  | 'aggregating';

export interface UsageDashboardProgress {
  stage: UsageDashboardProgressStage;
  scannedFiles?: number;
  totalFiles?: number;
  cachedFiles?: number;
  skippedFiles?: number;
  completedRoots?: number;
  totalRoots?: number;
}

export interface MultiRootScanProgressTracker {
  onRootProgress: (
    rootIndex: number,
    progress: UsageHistoryScanProgress,
  ) => void;
  markRootDone: (rootIndex: number) => void;
}

export function createMultiRootScanProgressTracker(
  totalRoots: number,
  onProgress: (progress: UsageDashboardProgress) => void,
): MultiRootScanProgressTracker {
  const slots = Array.from({ length: totalRoots }, () => ({
    phase: 'discovering' as 'discovering' | 'scanning',
    scannedFiles: 0,
    totalFiles: undefined as number | undefined,
    cachedFiles: 0,
    skippedFiles: 0,
    done: false,
  }));

  const emit = () => {
    let scannedFiles = 0;
    let cachedFiles = 0;
    let skippedFiles = 0;
    let completedRoots = 0;
    let totalFiles = 0;
    let allTotalsKnown = slots.length > 0;
    let anyScanning = false;
    for (const s of slots) {
      scannedFiles += s.scannedFiles;
      cachedFiles += s.cachedFiles;
      skippedFiles += s.skippedFiles;
      if (s.phase === 'scanning' || s.done) anyScanning = true;
      if (s.done) completedRoots += 1;
      if (s.totalFiles !== undefined) {
        totalFiles += s.totalFiles;
      } else if (s.done) {
        totalFiles += s.scannedFiles;
      } else {
        allTotalsKnown = false;
      }
    }
    const stage: UsageDashboardProgressStage =
      anyScanning || completedRoots === totalRoots ? 'scanning' : 'discovering';
    onProgress({
      stage,
      scannedFiles,
      ...(allTotalsKnown
        ? { totalFiles: Math.max(totalFiles, scannedFiles) }
        : {}),
      ...(cachedFiles > 0 ? { cachedFiles } : {}),
      ...(skippedFiles > 0 ? { skippedFiles } : {}),
      completedRoots,
      totalRoots,
    });
  };

  emit();

  return {
    onRootProgress(rootIndex, progress) {
      const slot = slots[rootIndex];
      if (!slot) return;
      if (progress.phase === 'scanning') slot.phase = 'scanning';
      slot.scannedFiles = Math.max(slot.scannedFiles, progress.scannedFiles);
      if (progress.totalFiles !== undefined) {
        slot.totalFiles = Math.max(progress.totalFiles, slot.scannedFiles);
      }
      if (progress.cachedFiles !== undefined) {
        slot.cachedFiles = Math.max(slot.cachedFiles, progress.cachedFiles);
      }
      if (progress.skippedFiles !== undefined) {
        slot.skippedFiles = Math.max(slot.skippedFiles, progress.skippedFiles);
      }
      emit();
    },
    markRootDone(rootIndex) {
      const slot = slots[rootIndex];
      if (!slot) return;
      slot.phase = 'scanning';
      slot.done = true;
      emit();
    },
  };
}
