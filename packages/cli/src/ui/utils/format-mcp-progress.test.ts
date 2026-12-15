/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it } from 'vitest';
import { formatMcpProgressLabel } from './format-mcp-progress.js';
import { setLanguageAsync } from '../../i18n/index.js';

describe('formatMcpProgressLabel', () => {
  afterEach(async () => {
    await setLanguageAsync('en');
  });

  it('renders a rounded percentage when total is positive', () => {
    expect(formatMcpProgressLabel({ progress: 5, total: 10 })).toBe('50%');
    expect(formatMcpProgressLabel({ progress: 5, total: 6 })).toBe('83%');
  });

  it('rounds the percentage rather than flooring it', () => {
    expect(formatMcpProgressLabel({ progress: 2, total: 3 })).toBe('67%');
  });

  it('ignores a non-positive total', () => {
    expect(formatMcpProgressLabel({ progress: 3, total: 0 })).toBe(
      'Processing… 3',
    );
  });

  it('keeps the message beside the percentage', () => {
    expect(
      formatMcpProgressLabel({
        progress: 5,
        total: 10,
        message: '  request is still running  ',
      }),
    ).toBe('request is still running (50%)');
    expect(
      formatMcpProgressLabel({
        progress: 3,
        total: 10,
        message: '3 items',
      }),
    ).toBe('3 items (30%)');
  });

  it('clamps a percentage to 0-100', () => {
    expect(formatMcpProgressLabel({ progress: 12, total: 10 })).toBe('100%');
    expect(formatMcpProgressLabel({ progress: -3, total: 10 })).toBe('0%');
  });

  it('shows only the message when total is absent', () => {
    expect(
      formatMcpProgressLabel({
        progress: 5.000000000000001,
        message: 'working',
      }),
    ).toBe('working');
  });

  it('rounds the fallback and drops a purely numeric message', () => {
    expect(formatMcpProgressLabel({ progress: 5.000000000000001 })).toBe(
      'Processing… 5',
    );
    expect(
      formatMcpProgressLabel({
        progress: 5.000000000000001,
        message: '5.000000000000001',
      }),
    ).toBe('Processing… 5');
    expect(
      formatMcpProgressLabel({
        progress: 5,
        total: 6,
        message: '5.000000000000001',
      }),
    ).toBe('83%');
  });

  it('translates the fallback copy', async () => {
    await setLanguageAsync('zh');
    expect(formatMcpProgressLabel({ progress: 5 })).toBe('处理中… 5');
    expect(formatMcpProgressLabel({ progress: NaN })).toBe('处理中…');
  });
});
