/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { measurePDFStage, type PDFMetrics } from './pdfMetrics.js';
import createPDFium, { type PDFium } from './pdfium/pdfium.esm.js';
import { installPDFFonts } from './pdfFonts.js';
import { encodePDFPageImage } from './imageReader.js';
import { PDFTextCollector, resolvePDFRange } from './pdfContent.js';
import { PDFReadError, type PDFContent, type PDFRequest } from './pdfTypes.js';
import { MAX_OUTPUT_SIZE } from './constants.js';

interface PDFInput {
  request: PDFRequest;
  wasm: WebAssembly.Module;
  outputDir: string;
  metrics?: PDFMetrics;
}

export async function processPDF({
  request,
  wasm,
  outputDir,
  metrics = {},
}: PDFInput): Promise<PDFContent> {
  const module = await measurePDFStage(metrics, 'initialize', async () => {
    const module = await createPDFium({
      // 原生库诊断不能写入 CLI 协议通道；处理错误通过结果消息返回。
      print() {},
      printErr() {},
      instantiateWasm(imports, done) {
        const instance = new WebAssembly.Instance(wasm, imports);
        done(instance, wasm);
        return instance.exports;
      },
    });
    module._FPDF_InitLibrary();
    return module;
  });
  let input = 0;
  let document = 0;
  let fonts: ReturnType<typeof installPDFFonts> | undefined;
  try {
    await measurePDFStage(metrics, 'open', async () => {
      const bytes = await fs.readFile(request.filePath);
      input = allocate(module, bytes.length);
      module.HEAPU8.set(bytes, input);
      document = module._FPDF_LoadMemDocument(input, bytes.length, 0);
      if (!document) {
        const code = module._FPDF_GetLastError();
        throw new PDFReadError(
          code === 4 ? 'password_protected' : 'corrupted',
          code === 4
            ? 'PDF is password-protected. Please provide an unprotected version.'
            : `PDFium could not open the document (error ${code}).`,
        );
      }
    });
    const pageCount = module._FPDF_GetPageCount(document);
    metrics.pageCount = pageCount;
    metrics.processedPages = 0;
    const range = resolvePDFRange(pageCount, request.range);
    if (!range) return { type: 'reference', pageCount };
    if (request.mode === 'images') fonts = installPDFFonts(module);
    const collector = new PDFTextCollector(
      range.firstPage,
      range.lastPage,
      request.maxTokens,
    );
    let hasText = false;
    for (let number = range.firstPage; number <= range.lastPage; number++) {
      metrics.stage = request.mode === 'images' ? 'render' : 'extract';
      const page = module._FPDF_LoadPage(document, number - 1);
      if (!page)
        throw new PDFReadError(
          'corrupted',
          `PDFium could not load page ${number}.`,
        );
      try {
        if (request.mode === 'images') {
          const jpeg = await renderPage(module, page, fonts!, metrics);
          await measurePDFStage(metrics, 'write', () =>
            fs.writeFile(
              path.join(
                outputDir,
                `page-${String(number).padStart(8, '0')}.jpg`,
              ),
              jpeg,
            ),
          );
          metrics.processedPages++;
        } else {
          const { text, complete } = await measurePDFStage(
            metrics,
            'extract',
            () => readText(module, page),
          );
          metrics.processedPages++;
          hasText ||= text.trim().length > 0;
          if (!collector.add(number, text, complete)) break;
        }
      } finally {
        module._FPDF_ClosePage(page);
      }
    }
    if (request.mode === 'images')
      return { type: 'images', pageCount, ...range, outputDir };
    const result = collector.finish(pageCount, !hasText);
    return { type: 'text', pageCount, ...result };
  } finally {
    if (document) module._FPDF_CloseDocument(document);
    if (input) module.wasmExports.free(input);
    module._FPDF_DestroyLibrary();
    fonts?.dispose();
  }
}

function allocate(module: PDFium, length: number): number {
  const pointer = module.wasmExports.malloc(length);
  if (!pointer) throw new Error('PDFium memory allocation failed.');
  return pointer;
}

async function renderPage(
  module: PDFium,
  page: number,
  fonts: ReturnType<typeof installPDFFonts>,
  metrics: PDFMetrics,
): Promise<Buffer> {
  const width = Math.ceil((module._FPDF_GetPageWidthF(page) * 100) / 72);
  const height = Math.ceil((module._FPDF_GetPageHeightF(page) * 100) / 72);
  if (
    !Number.isSafeInteger(width * height) ||
    width < 1 ||
    height < 1 ||
    width * height > 40_000_000
  ) {
    throw new PDFReadError(
      'too_large',
      'PDF page exceeds the 40,000,000 pixel rendering budget.',
    );
  }
  const pixels = allocate(module, width * height * 4);
  let bitmap = 0;
  try {
    await measurePDFStage(metrics, 'render', () => {
      bitmap = module._FPDFBitmap_CreateEx(width, height, 4, pixels, width * 4);
      if (!bitmap) throw new Error('PDFium bitmap allocation failed.');
      module._FPDFBitmap_FillRect(bitmap, 0, 0, width, height, 0xffffffff);
      // REVERSE_BYTE_ORDER 使 PDFium 直接产出 Photon 使用的 RGBA，包含批注。
      module._FPDF_RenderPageBitmap(bitmap, page, 0, 0, width, height, 0, 0x11);
      fonts.check();
    });
    return await measurePDFStage(metrics, 'encode', () =>
      encodePDFPageImage(
        module.HEAPU8.subarray(pixels, pixels + width * height * 4),
        width,
        height,
      ),
    );
  } finally {
    if (bitmap) module._FPDFBitmap_Destroy(bitmap);
    module.wasmExports.free(pixels);
  }
}

function readText(
  module: PDFium,
  page: number,
): { text: string; complete: boolean } {
  const textPage = module._FPDFText_LoadPage(page);
  if (!textPage)
    throw new PDFReadError('corrupted', 'PDFium could not load the page text.');
  let output = 0;
  try {
    const count = module._FPDFText_CountChars(textPage);
    if (count < 0)
      throw new PDFReadError(
        'corrupted',
        'PDFium could not count the page text.',
      );
    const bounded = Math.min(count, MAX_OUTPUT_SIZE);
    // 每个字符最多两个 UTF-16 code units，加终止符。
    output = allocate(module, (bounded * 2 + 1) * 2);
    const written = module._FPDFText_GetText(textPage, 0, bounded, output);
    if (written < 0)
      throw new PDFReadError(
        'corrupted',
        'PDFium could not extract the page text.',
      );
    return {
      text: new TextDecoder('utf-16le').decode(
        module.HEAPU8.subarray(output, output + Math.max(0, written - 1) * 2),
      ),
      complete: bounded === count,
    };
  } finally {
    if (output) module.wasmExports.free(output);
    module._FPDFText_ClosePage(textPage);
  }
}
