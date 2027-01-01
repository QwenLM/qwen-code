/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../config/config.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { PDFMetrics } from './pdfMetrics.js';
import { ReadFileTimeoutError, readFileStage } from './readFileExecution.js';
import { isPdfWasmEnabled } from '../config-service/features/pdfWasm.js';
import { PDF_MAX_EXTRACT_SIZE } from './constants.js';
import { raceWithAbortSignal } from './abort-race.js';
import { createChildAbortController } from '../tools/abort-utils.js';
import { maybeResizeAndDownsampleImageBuffer } from './imageReader.js';
import { nativePDFToolsAvailable, readNativePDF } from './pdfNative.js';
import { runLogger } from './runLogger.js';
import {
  PDFReadError,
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
  const wasmEnabled = isPdfWasmEnabled(
    context?.config?.getLoadedSettings().merged.tools?.pdfWasmEnabled,
  );
  const metrics: PDFMetrics = { stage: 'validation' };
  let backend: 'none' | 'native' | 'wasm' = 'none';
  let status = 'failed';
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
    if (!stat.isFile())
      throw new PDFReadError('corrupted', 'PDF path is not a file.');
    if (stat.size === 0) throw new PDFReadError('empty', 'PDF file is empty.');
    if (stat.size > PDF_MAX_EXTRACT_SIZE)
      throw new PDFReadError(
        'too_large',
        'PDF exceeds the 100 MiB file limit.',
      );
    metrics.stage = 'probe';
    const native = await raceWithAbortSignal(
      nativePDFToolsAvailable(request.mode),
      signal,
    );
    signal.throwIfAborted();
    if (!native && !wasmEnabled) {
      throw new PDFReadError(
        'unavailable',
        'Required Poppler tools are not available. Install poppler-utils (e.g. `brew install poppler` or `apt-get install poppler-utils`) to enable PDF reading.',
      );
    }
    backend = native ? 'native' : 'wasm';
    metrics.stage = native ? 'native_conversion' : 'process_start';
    const content = native
      ? await readNativePDF(request, signal)
      : await (
          await import('./pdfWasm.js')
        ).readWasmPDF(request, signal, undefined, metrics);
    if (signal.aborted && content.type === 'images') {
      await fs.rm(content.outputDir, { recursive: true, force: true });
    }
    signal.throwIfAborted();
    status = content.type === 'reference' ? 'reference' : 'success';
    return {
      ...content,
      originalSize: stat.size,
      backend: native ? 'native' : 'wasm',
    };
  } catch (error) {
    if (signal.aborted) {
      const reason = signal.reason;
      status =
        reason === timeoutError || reason instanceof ReadFileTimeoutError
          ? 'timeout'
          : 'cancelled';
    }
    throw error;
  } finally {
    clearTimeout(timer);
    cleanup();
    const durationMs = performance.now() - started;

    runLogger.debug(
      `PDF operation=${request.mode} stage=${backend === 'none' ? metrics.stage : `${backend}_conversion`} phase=${metrics.stage} status=${status} durationMs=${Math.round(durationMs)}`,
    );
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
