/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { formatMcpProgressLabel } from './format-mcp-progress.js';

describe('formatMcpProgressLabel', () => {
  it('renders a rounded percentage when total is positive', () => {
    expect(formatMcpProgressLabel({ progress: 5, total: 10 })).toBe('50%');
    expect(formatMcpProgressLabel({ progress: 5, total: 6 })).toBe('83%');
  });

  it('keeps the message beside the percentage', () => {
    expect(
      formatMcpProgressLabel({
        progress: 5,
        total: 10,
        message: '  request is still running  ',
      }),
    ).toBe('request is still running (50%)');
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

  it('rounds the fallback and drops a message that repeats the number', () => {
    expect(formatMcpProgressLabel({ progress: 5.000000000000001 })).toBe(
      'Processing… 5',
    );
    expect(
      formatMcpProgressLabel({
        progress: 5.000000000000001,
        message: '5.000000000000001',
      }),
    ).toBe('Processing… 5');
  });
});
