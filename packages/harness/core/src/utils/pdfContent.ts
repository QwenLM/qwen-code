/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  MAX_OUTPUT_SIZE,
  MAX_READ_TOKENS,
  PDF_AT_MENTION_INLINE_THRESHOLD,
  PDF_MAX_PAGES_PER_READ,
} from './constants.js';
import { estimateTextTokens } from './tokenCalculation.js';
import {
  PDFReadError,
  type PDFRange,
  type PDFTextMetadata,
} from './pdfTypes.js';

export function resolvePDFRange(
  pageCount: number,
  range?: PDFRange,
): { firstPage: number; lastPage: number } | null {
  if (!Number.isSafeInteger(pageCount) || pageCount < 1) {
    throw new PDFReadError(
      'corrupted',
      'PDF page count could not be determined.',
    );
  }
  if (!range && pageCount > PDF_AT_MENTION_INLINE_THRESHOLD) return null;
  const firstPage = range?.firstPage ?? 1;
  const lastPage =
    range?.lastPage === Infinity ? pageCount : (range?.lastPage ?? pageCount);
  if (
    !Number.isSafeInteger(firstPage) ||
    !Number.isSafeInteger(lastPage) ||
    firstPage < 1 ||
    lastPage < firstPage ||
    lastPage > pageCount
  ) {
    throw new PDFReadError(
      'range',
      `Invalid PDF page range ${firstPage}-${lastPage}; document has ${pageCount} pages.`,
    );
  }
  if (lastPage - firstPage + 1 > PDF_MAX_PAGES_PER_READ) {
    throw new PDFReadError(
      'range',
      `Read at most ${PDF_MAX_PAGES_PER_READ} PDF pages per request.`,
    );
  }
  return { firstPage, lastPage };
}

/** 页码与截断提示也计入预算；完整页优先，只有首个超大页返回页内前缀。 */
export class PDFTextCollector {
  private body = '';
  private readonly maxTokens: number;
  readonly metadata: PDFTextMetadata;

  constructor(
    firstPage: number,
    lastPage: number,
    maxTokens = MAX_READ_TOKENS,
  ) {
    this.maxTokens = Math.min(maxTokens, MAX_READ_TOKENS);
    this.metadata = {
      firstPage,
      lastPage,
      lastCompletePage: null,
      truncated: false,
      nextPage: null,
    };
  }

  add(page: number, text: string, complete = true): boolean {
    const section = `\n--- Page ${page} ---\n${text}\n`;
    if (complete && this.fits(this.body + section)) {
      this.body += section;
      this.metadata.lastCompletePage = page;
      return true;
    }
    this.metadata.truncated = true;
    if (this.metadata.lastCompletePage !== null) {
      this.metadata.nextPage = page;
      return false;
    }
    this.metadata.partialPage = page;
    let low = 0;
    let high = text.length;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (
        this.fits(`\n--- Page ${page} (partial) ---\n${text.slice(0, mid)}\n`)
      )
        low = mid;
      else high = mid - 1;
    }
    // 不切断 UTF-16 代理对。
    if (low > 0 && /[\uD800-\uDBFF]/.test(text[low - 1])) low--;
    this.body = `\n--- Page ${page} (partial) ---\n${text.slice(0, low)}\n`;
    return false;
  }

  finish(
    pageCount = this.metadata.lastPage,
    noText = false,
  ): { content: string } & PDFTextMetadata {
    if (!this.metadata.truncated) {
      this.metadata.nextPage =
        this.metadata.lastPage < pageCount ? this.metadata.lastPage + 1 : null;
    }
    const content =
      (noText
        ? 'No text was extracted from this PDF. It may contain scanned pages without a text layer.\n'
        : '') +
      this.body +
      pdfTextNotice(this.metadata);
    if (estimateTextTokens(content) > this.maxTokens) {
      throw new PDFReadError(
        'too_large',
        'PDF text budget is too small to include page and truncation information.',
      );
    }
    return { content, ...this.metadata };
  }

  private fits(body: string): boolean {
    // 为最终状态变化后的续读说明预留空间。
    return (
      Buffer.byteLength(body) <= MAX_OUTPUT_SIZE - 1024 &&
      estimateTextTokens(body) <= Math.max(0, this.maxTokens - 512)
    );
  }
}

function pdfTextNotice(meta: PDFTextMetadata): string {
  const range = `\n[PDF requested pages ${meta.firstPage}-${meta.lastPage}; last complete page: ${meta.lastCompletePage ?? 'none'}.]`;
  if (meta.partialPage !== undefined) {
    return `${range}\n[Page ${meta.partialPage} is only partially included. The pages parameter cannot resume within this page; do not skip to the next page.]`;
  }
  if (meta.truncated)
    return `${range}\n[Text truncated. Continue with pages: "${meta.nextPage}-${meta.lastPage}".]`;
  return meta.nextPage === null
    ? range
    : `${range}\n[Next unread page: ${meta.nextPage}.]`;
}
