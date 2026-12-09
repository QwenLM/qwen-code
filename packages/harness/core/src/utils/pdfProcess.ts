/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import { z } from 'zod';
import { resolveRuntimeAssetPath } from './runtimeAssetPath.js';
import { processPDF } from './pdfProcessor.js';
import { measurePDFStage, type PDFMetrics } from './pdfMetrics.js';
import { PDFReadError } from './pdfTypes.js';

export async function runPDFProcess(): Promise<void> {
  const metrics: PDFMetrics = {};
  try {
    let input = '';
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) input += chunk;
    const { request, outputDir } = parseInput(input);
    const wasm = await measurePDFStage(metrics, 'compile', async () =>
      WebAssembly.compile((await loadPDFium()) as Uint8Array<ArrayBuffer>),
    );
    const result = await processPDF({ request, outputDir, wasm, metrics });
    process.stdout.write(JSON.stringify({ result, metrics }));
  } catch (error) {
    process.stdout.write(
      JSON.stringify({
        metrics,
        error: {
          reason: error instanceof PDFReadError ? error.reason : 'unknown',
          message: error instanceof Error ? error.message : String(error),
        },
      }),
    );
    process.exitCode = 1;
  }
}

async function loadPDFium(): Promise<Uint8Array> {
  return fs.readFile(
    resolveRuntimeAssetPath(
      import.meta.url,
      './pdfium/pdfium.esm.wasm',
      'packages/core/src/utils/pdfium/pdfium.esm.wasm',
    ),
  );
}

function parseInput(input: string) {
  return z
    .object({
      outputDir: z.string().min(1),
      request: z.object({
        filePath: z.string().min(1),
        mode: z.enum(['images', 'text']),
        maxTokens: z.number().optional(),
        range: z
          .object({
            firstPage: z.number().optional(),
            // JSON encodes the internal open-ended page range as null.
            lastPage: z
              .number()
              .nullable()
              .optional()
              .transform((value) => (value === null ? Infinity : value)),
          })
          .optional(),
      }),
    })
    .parse(JSON.parse(input));
}
