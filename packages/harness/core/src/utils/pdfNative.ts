/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { MAX_OUTPUT_SIZE } from './constants.js';
import { PDFReadError, type PDFContent, type PDFRequest } from './pdfTypes.js';
import { PDFTextCollector, resolvePDFRange } from './pdfContent.js';
import { runLogger } from './runLogger.js';

const execute = promisify(execFile);
const probes = new Map<string, Promise<boolean>>();

export async function nativePDFToolsAvailable(
  mode: PDFRequest['mode'],
): Promise<boolean> {
  const results = await Promise.all(
    ['pdfinfo', mode === 'images' ? 'pdftoppm' : 'pdftotext'].map(probe),
  );
  return results.every(Boolean);
}

/** 探测由进程共享，不绑定某个 Read 的取消信号，避免并发调用互相取消。 */
function probe(command: string): Promise<boolean> {
  let pending = probes.get(command);
  if (!pending) {
    pending = execute(command, ['-v'], {
      timeout: 1000,
      maxBuffer: 64 * 1024,
      encoding: 'utf8',
    })
      .then(() => true)
      .catch((error: { code?: string | number; stderr?: string }) => {
        if (
          Number(error.code) === 99 &&
          /(?:pdfinfo|pdftoppm|pdftotext) version\s+\d/i.test(
            error.stderr ?? '',
          )
        )
          return true;
        probes.delete(command);
        if (error.code === 'EACCES' || error.code === 'EPERM') throw error;
        runLogger.debug(
          `PDF native probe ${command}: unavailable (${String(error.code ?? 'timeout')})`,
        );
        return false;
      });
    probes.set(command, pending);
  }
  return pending;
}

export async function readNativePDF(
  request: PDFRequest,
  signal: AbortSignal,
): Promise<PDFContent> {
  const info = await run('pdfinfo', [request.filePath], signal);
  const pageCount = Number(/^Pages:\s+(\d+)/m.exec(info)?.[1]);
  const range = resolvePDFRange(pageCount, request.range);
  if (!range) return { type: 'reference', pageCount };
  const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qoder-pdf-'));
  let keepOutput = false;
  let failure: unknown;
  try {
    if (request.mode === 'images') {
      await run(
        'pdftoppm',
        [
          '-jpeg',
          '-r',
          '100',
          '-f',
          String(range.firstPage),
          '-l',
          String(range.lastPage),
          request.filePath,
          path.join(outputDir, 'page'),
        ],
        signal,
      );
      const entries = (await fs.readdir(outputDir)).filter((entry) =>
        entry.endsWith('.jpg'),
      );
      if (entries.length !== range.lastPage - range.firstPage + 1)
        throw new PDFReadError(
          'corrupted',
          'PDF rendering did not return all requested pages.',
        );
      signal.throwIfAborted();
      keepOutput = true;
      return { type: 'images', pageCount, ...range, outputDir };
    }
    const collector = new PDFTextCollector(
      range.firstPage,
      range.lastPage,
      request.maxTokens,
    );
    let hasText = false;
    const bytes = Buffer.alloc(MAX_OUTPUT_SIZE + 1);
    for (let page = range.firstPage; page <= range.lastPage; page++) {
      const target = path.join(outputDir, 'page.txt');
      await run(
        'pdftotext',
        [
          '-enc',
          'UTF-8',
          '-f',
          String(page),
          '-l',
          String(page),
          request.filePath,
          target,
        ],
        signal,
      );
      const handle = await fs.open(target, 'r');
      try {
        const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
        const text = new TextDecoder()
          .decode(bytes.subarray(0, Math.min(bytesRead, MAX_OUTPUT_SIZE)), {
            stream: bytesRead > MAX_OUTPUT_SIZE,
          })
          .replace(/\f\s*$/, '');
        hasText ||= text.trim().length > 0;
        if (!collector.add(page, text, bytesRead <= MAX_OUTPUT_SIZE)) break;
      } finally {
        await handle.close();
      }
    }
    const result = collector.finish(pageCount, !hasText);
    return { type: 'text', pageCount, ...result };
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    if (!keepOutput) {
      await fs
        .rm(outputDir, { recursive: true, force: true })
        .catch((error: unknown) => {
          runLogger.warn('PDF native temporary-directory cleanup failed.', {
            outputDir,
            error,
          });
          if (!failure) throw error;
        });
    }
  }
}

async function run(
  command: string,
  args: string[],
  signal: AbortSignal,
): Promise<string> {
  signal.throwIfAborted();
  try {
    const result = await execute(command, args, {
      signal,
      encoding: 'utf8',
      maxBuffer: 1024 * 1024,
    });
    return result.stdout;
  } catch (error) {
    signal.throwIfAborted();
    const detail = error as Error & { stderr?: string; code?: string | number };
    const message = detail.stderr?.trim() || detail.message;
    const reason = /password/i.test(message)
      ? 'password_protected'
      : /damaged|corrupt|invalid|xref/i.test(message)
        ? 'corrupted'
        : 'unknown';
    throw new PDFReadError(
      reason,
      `${command} failed (${String(detail.code ?? 'unknown')}): ${message}`,
    );
  }
}
