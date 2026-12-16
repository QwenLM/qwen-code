/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../config/config.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { type PDFReport } from './pdfTelemetry.js';
import { ReadFileTimeoutError, readFileStage } from './readFileExecution.js';
import type { PDFStage } from './pdfMetrics.js';
import { isPdfWasmEnabled } from '../config-service/features/pdfWasm.js';
import { PDF_MAX_EXTRACT_SIZE } from './constants.js';
import { raceWithAbortSignal } from './abort-race.js';
import { createChildAbortController } from '../tools/abort-utils.js';
import { maybeResizeAndDownsampleImageBuffer } from './imageReader.js';
import { nativePDFToolsAvailable, readNativePDF } from './pdfNative.js';
import { runLogger } from './runLogger.js';
import {
  PDFReadError,
  type PDFContent,
  type PDFRequest,
  type PDFReadResult,
} from './pdfTypes.js';

export interface PDFReadContext {
  source: 'read' | 'attachment';
  config?: Pick<Config, 'getLoadedSettings'>;
}

export const PDF_OPERATION_TIMEOUT_MS = 120_000;

export async function readPDF(
  request: PDFRequest,
  parentSignal?: AbortSignal,
  context?: PDFReadContext,
): Promise<PDFReadResult> {
  const started = performance.now();
  const report: PDFReport = {
    source: context?.source ?? 'unknown',
    mode: request.mode,
    backend: 'none',
    wasmEnabled: isPdfWasmEnabled(
      context?.config?.getLoadedSettings().merged.tools?.pdfWasmEnabled,
    ),
    status: 'failed',
    durationMs: 0,
    metrics: { stage: 'validation' },
  };
  const timeoutError = new Error('PDF processing timed out.');
  const { controller, cleanup } = createChildAbortController(
    parentSignal ?? new AbortController().signal,
  );
  const { signal } = controller;
  const timer = setTimeout(
    () => controller.abort(timeoutError),
    PDF_OPERATION_TIMEOUT_MS,
  );
  timer.unref();
  try {
    signal.throwIfAborted();
    const stat = await fs.stat(request.filePath);
    report.fileBytes = stat.size;
    if (!stat.isFile())
      throw new PDFReadError('corrupted', 'PDF path is not a file.');
    if (stat.size === 0) throw new PDFReadError('empty', 'PDF file is empty.');
    if (stat.size > PDF_MAX_EXTRACT_SIZE)
      throw new PDFReadError(
        'too_large',
        'PDF exceeds the 100 MiB file limit.',
      );
    report.metrics.stage = 'probe';
    const native = await raceWithAbortSignal(
      nativePDFToolsAvailable(request.mode),
      signal,
    );
    signal.throwIfAborted();
    if (!native && !report.wasmEnabled) {
      throw new PDFReadError(
        'unavailable',
        'Required Poppler tools are not available. Install poppler-utils (e.g. `brew install poppler` or `apt-get install poppler-utils`) to enable PDF reading.',
      );
    }
    report.backend = native ? 'native' : 'wasm';
    report.metrics.stage = native ? 'native_conversion' : 'process_start';
    const content = native
      ? await readNativePDF(request, signal)
      : await (
          await import('./pdfWasm.js')
        ).readWasmPDF(request, signal, undefined, report.metrics);
    if (signal.aborted && content.type === 'images') {
      await fs.rm(content.outputDir, { recursive: true, force: true });
    }
    signal.throwIfAborted();
    report.status = content.type === 'reference' ? 'reference' : 'success';
    report.metrics.pageCount = content.pageCount;
    report.returnedPages = returnedPDFPages(content);
    return {
      ...content,
      originalSize: stat.size,
      backend: native ? 'native' : 'wasm',
    };
  } catch (error) {
    if (signal.aborted) {
      const reason = signal.reason;
      report.status =
        reason === timeoutError || reason instanceof ReadFileTimeoutError
          ? 'timeout'
          : 'cancelled';
      report.failureReason =
        reason === timeoutError
          ? 'pdf_timeout'
          : reason instanceof ReadFileTimeoutError
            ? 'read_timeout'
            : 'cancelled';
    } else {
      report.failureReason = pdfFailureReason(error, report.metrics.stage);
    }
    throw error;
  } finally {
    clearTimeout(timer);
    cleanup();
    report.durationMs = performance.now() - started;

    runLogger.debug(
      `PDF operation=${request.mode} stage=${report.backend === 'none' ? report.metrics.stage : `${report.backend}_conversion`} phase=${report.metrics.stage} status=${report.status} durationMs=${Math.round(report.durationMs)}`,
    );
  }
}

function returnedPDFPages(content: PDFContent): number {
  if (content.type === 'reference') return 0;
  if (content.type === 'images')
    return content.lastPage - content.firstPage + 1;
  if (content.partialPage !== undefined) return 1;
  return content.lastCompletePage === null
    ? 0
    : content.lastCompletePage - content.firstPage + 1;
}

function pdfFailureReason(
  error: unknown,
  stage?: PDFStage,
): PDFReport['failureReason'] {
  if (error instanceof PDFReadError) return error.reason;
  switch (stage) {
    case 'validation':
      return 'io';
    case 'process_start':
      return 'process_start';
    case 'process_result':
      return 'process_exit';
    case 'cleanup':
      return 'cleanup';
    default:
      return 'unknown';
  }
}

/** 读出页面图片并删除渲染目录。WASM 子进程已套用图片预算，native 页面在这里处理。 */
export async function takePDFPageImages(
  result: Extract<PDFReadResult, { type: 'images' }>,
  signal?: AbortSignal,
): Promise<Array<{ buffer: Buffer; mediaType: string }>> {
  let failure: unknown;
  try {
    const entries = (
      await readFileStage('read_file', () => fs.readdir(result.outputDir))
    )
      .filter((entry) => entry.endsWith('.jpg'))
      .sort();
    const pages = [];
    for (const entry of entries) {
      signal?.throwIfAborted();
      const buffer = await readFileStage('read_file', () =>
        fs.readFile(path.join(result.outputDir, entry)),
      );
      pages.push(
        result.backend === 'wasm'
          ? { buffer, mediaType: 'jpeg' }
          : await maybeResizeAndDownsampleImageBuffer(
              buffer,
              buffer.length,
              'jpeg',
            ),
      );
    }
    return pages;
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    await fs
      .rm(result.outputDir, { recursive: true, force: true })
      .catch((error: unknown) => {
        runLogger.warn('PDF temporary-directory cleanup failed.', {
          outputDir: result.outputDir,
          error,
        });
        if (!failure) throw error;
      });
  }
}
