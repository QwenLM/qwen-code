/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export type PDFStage =
  | 'validation'
  | 'probe'
  | 'native_conversion'
  | 'process_start'
  | 'process_result'
  | 'compile'
  | 'initialize'
  | 'open'
  | 'render'
  | 'extract'
  | 'encode'
  | 'write'
  | 'cleanup';

export interface PDFMetrics {
  stage?: PDFStage;
  compileMs?: number;
  initializeMs?: number;
  openMs?: number;
  renderMs?: number;
  extractMs?: number;
  encodeMs?: number;
  writeMs?: number;
  processMs?: number;
  abortToCloseMs?: number;
  pageCount?: number;
  processedPages?: number;
  cleanupFailed?: boolean;
  killFailed?: boolean;
}

type TimedStage =
  | 'compile'
  | 'initialize'
  | 'open'
  | 'render'
  | 'extract'
  | 'encode'
  | 'write';

/** Accumulate across pages; a killed child cannot return its unfinished measurements. */
export async function measurePDFStage<T>(
  metrics: PDFMetrics,
  stage: TimedStage,
  operation: () => T | Promise<T>,
): Promise<T> {
  metrics.stage = stage;
  const started = performance.now();
  try {
    return await operation();
  } finally {
    const key = `${stage}Ms` as const;
    metrics[key] = (metrics[key] ?? 0) + performance.now() - started;
  }
}
