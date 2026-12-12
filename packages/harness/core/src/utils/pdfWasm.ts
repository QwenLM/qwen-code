/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { PDFMetrics } from './pdfMetrics.js';
import { PDFReadError, type PDFContent, type PDFRequest } from './pdfTypes.js';
import {
  prepareDetachedProcessGuard,
  guardDetachedProcess,
} from '../services/detachedProcessGuard.js';
import { runLogger } from './runLogger.js';

declare const __PDF_PROCESS__: 'embedded' | 'bundled' | undefined;

export async function readWasmPDF(
  request: PDFRequest,
  signal: AbortSignal,
  processEntry?: string | URL,
  metrics: PDFMetrics = {},
): Promise<PDFContent> {
  signal.throwIfAborted();
  metrics.stage = 'process_start';
  const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qoder-pdf-'));
  let keepOutput = false;
  let failure: unknown;
  try {
    signal.throwIfAborted();
    prepareDetachedProcessGuard();
    const processStarted = performance.now();
    const child = spawn(process.execPath, processArgs(processEntry), {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32',
      env: {
        ...process.env,
        ...(process.versions['electron'] ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
      },
    });
    guardDetachedProcess(child);
    const result = await collectResult(
      child,
      { request, outputDir },
      signal,
      metrics,
      processStarted,
    );
    signal.throwIfAborted();
    keepOutput = result.type === 'images';
    return result;
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    if (!keepOutput) {
      await fs
        .rm(outputDir, { recursive: true, force: true })
        .catch((error: unknown) => {
          metrics.cleanupFailed = true;
          if (!failure) metrics.stage = 'cleanup';
          runLogger.warn('PDF subprocess temporary-directory cleanup failed.', {
            error,
          });
          if (!failure) throw error;
        });
    }
  }
}

function collectResult(
  child: ChildProcess,
  input: { request: PDFRequest; outputDir: string },
  signal: AbortSignal,
  metrics: PDFMetrics,
  processStarted: number,
): Promise<PDFContent> {
  return new Promise((resolve, reject) => {
    metrics.stage = 'process_result';
    let abortedAt: number | undefined;
    let output = '';
    let stderr = '';
    let failure: Error | undefined;
    const abort = () => {
      abortedAt ??= performance.now();
      // Await close before returning cancellation: killing the process stops WASM too.
      try {
        // exit can precede close while stdio is still draining.
        if (
          child.exitCode === null &&
          child.signalCode === null &&
          !child.kill('SIGKILL')
        )
          metrics.killFailed = true;
      } catch (error) {
        metrics.killFailed = true;
        runLogger.warn('PDF subprocess kill failed.', {
          pid: child.pid,
          error,
        });
      }
    };
    child.stdout!.setEncoding('utf8');
    child.stdout!.on('data', (chunk: string) => {
      output += chunk;
    });
    child.stderr!.setEncoding('utf8');
    child.stderr!.on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-4096);
    });
    child.stdin!.on('error', (error: Error) => {
      failure ??= error;
    });
    child.on('error', (error) => {
      failure ??= error;
      runLogger.warn('PDF subprocess error.', { pid: child.pid, error });
    });
    child.once('close', (code, exitSignal) => {
      metrics.processMs = performance.now() - processStarted;
      if (abortedAt !== undefined)
        metrics.abortToCloseMs = performance.now() - abortedAt;
      signal.removeEventListener('abort', abort);
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }
      try {
        if (failure) throw failure;
        const message = output
          ? (JSON.parse(output) as {
              result?: PDFContent;
              metrics?: PDFMetrics;
              error?: { reason: PDFReadError['reason']; message: string };
            })
          : undefined;
        if (message?.metrics) Object.assign(metrics, message.metrics);
        if (message?.error)
          throw new PDFReadError(message.error.reason, message.error.message);
        if (code !== 0 || !message?.result) {
          throw new Error(
            `PDF subprocess exited without a result (code ${code}, signal ${exitSignal}). ${stderr}`,
          );
        }
        resolve(message.result);
      } catch (error) {
        reject(error);
      }
    });
    signal.addEventListener('abort', abort, { once: true });
    child.stdin!.end(JSON.stringify(input));
    if (signal.aborted) abort();
  });
}

function processArgs(entry?: string | URL): string[] {
  if (
    !entry &&
    typeof __PDF_PROCESS__ !== 'undefined' &&
    __PDF_PROCESS__ === 'embedded'
  ) {
    return ['--internal-pdf-process'];
  }
  const url =
    entry ??
    new URL(
      typeof __PDF_PROCESS__ !== 'undefined'
        ? './pdf-process.mjs'
        : import.meta.url.endsWith('.ts')
          ? './pdfProcessEntry.ts'
          : './pdfProcessEntry.js',
      import.meta.url,
    );
  return [url instanceof URL ? fileURLToPath(url) : url];
}
