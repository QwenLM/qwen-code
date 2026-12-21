/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { PDFReadError, PDFRequest } from './pdfTypes.js';
import type { PDFMetrics } from './pdfMetrics.js';

export interface PDFReport {
  source: 'read' | 'attachment' | 'unknown';
  mode: PDFRequest['mode'];
  backend: 'native' | 'wasm' | 'none';
  wasmEnabled: boolean;
  status: 'success' | 'failed' | 'timeout' | 'cancelled' | 'reference';
  failureReason?:
    | PDFReadError['reason']
    | 'io'
    | 'process_start'
    | 'process_exit'
    | 'cleanup'
    | 'pdf_timeout'
    | 'read_timeout'
    | 'cancelled';
  durationMs: number;
  fileBytes?: number;
  returnedPages?: number;
  metrics: PDFMetrics;
}
