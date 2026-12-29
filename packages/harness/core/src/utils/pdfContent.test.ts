/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, expect, it } from 'vitest';
import { PDFTextCollector, resolvePDFRange } from './pdfContent.js';
import { estimateTextTokens } from './tokenCalculation.js';

describe('PDF page boundaries and text budgets', () => {
  it('resumes after a completely returned range and includes no-text notices in the budget', () => {
    const collector = new PDFTextCollector(3, 5);
    for (let page = 3; page <= 5; page++) collector.add(page, 'page');
    expect(collector.finish(10)).toMatchObject({
      lastCompletePage: 5,
      nextPage: 6,
      truncated: false,
    });
    const tiny = new PDFTextCollector(1, 1, 10);
    tiny.add(1, '');
    expect(() => tiny.finish(1, true)).toThrow('budget is too small');
  });
  it('keeps a completed page and resumes at the first omitted page', () => {
    const collector = new PDFTextCollector(3, 5, 1000);
    expect(collector.add(3, '完整的一页')).toBe(true);
    expect(collector.add(4, '大'.repeat(2000))).toBe(false);
    expect(collector.finish()).toMatchObject({
      lastCompletePage: 3,
      nextPage: 4,
      truncated: true,
    });
    expect(collector.finish().content).not.toContain('大');
  });

  it('marks a partial first page without recommending skipping its remaining text', () => {
    const collector = new PDFTextCollector(3, 5, 1000);
    expect(collector.add(3, '𠮷中文'.repeat(10000))).toBe(false);
    const result = collector.finish();
    expect(result).toMatchObject({
      partialPage: 3,
      nextPage: null,
      lastCompletePage: null,
      truncated: true,
    });
    expect(estimateTextTokens(result.content)).toBeLessThanOrEqual(1000);
    expect(Buffer.byteLength(result.content)).toBeLessThanOrEqual(256 * 1024);
    expect(result.content).toContain('cannot resume within this page');
  });

  it('applies the same real-page range limit to both backends', () => {
    expect(resolvePDFRange(30)).toBeNull();
    expect(resolvePDFRange(30, { firstPage: 11, lastPage: Infinity })).toEqual({
      firstPage: 11,
      lastPage: 30,
    });
    expect(() =>
      resolvePDFRange(30, { firstPage: 10, lastPage: Infinity }),
    ).toThrow('at most 20');
    expect(() => resolvePDFRange(2, { firstPage: 3 })).toThrow('Invalid PDF');
    expect(() => resolvePDFRange(NaN)).toThrow('page count');
  });
});
