/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  mcpConfigNeedsCheckout,
  mcpServersNeedCheckout,
} from './mcp-checkout.js';

describe('MCP checkout classification', () => {
  it('treats stdio and unknown transports as needing checkout', () => {
    expect(mcpConfigNeedsCheckout({ command: 'node' })).toBe(true);
    expect(mcpConfigNeedsCheckout({ command: 'node', args: ['x'] })).toBe(true);
    expect(mcpConfigNeedsCheckout({})).toBe(true);
  });

  it('treats pure HTTP/SSE configs as remote', () => {
    expect(
      mcpConfigNeedsCheckout({ httpUrl: 'https://example.invalid/mcp' }),
    ).toBe(false);
    expect(mcpConfigNeedsCheckout({ url: 'http://localhost:8080/sse' })).toBe(
      false,
    );
    expect(
      mcpConfigNeedsCheckout({
        httpUrl: 'https://example.invalid/mcp',
        headers: { Authorization: 'Bearer token' },
        includeTools: ['a'],
      }),
    ).toBe(false);
  });

  it('conservatively checks mixed or malformed remote configs', () => {
    expect(
      mcpConfigNeedsCheckout({
        httpUrl: 'https://example.invalid/mcp',
        url: 'https://example.invalid/sse',
      }),
    ).toBe(true);
    expect(
      mcpConfigNeedsCheckout({
        httpUrl: 'https://example.invalid/mcp',
        command: 'node',
      }),
    ).toBe(true);
    expect(mcpConfigNeedsCheckout({ url: 'not-a-url' })).toBe(true);
    expect(mcpConfigNeedsCheckout({ tcp: 'localhost:9000' })).toBe(true);
  });

  it('evaluates every configured server', () => {
    expect(mcpServersNeedCheckout(undefined)).toBe(false);
    expect(
      mcpServersNeedCheckout({
        remote: { url: 'https://example.invalid/sse' },
      }),
    ).toBe(false);
    expect(
      mcpServersNeedCheckout({
        remote: { url: 'https://example.invalid/sse' },
        local: { command: 'echo' },
      }),
    ).toBe(true);
  });
});
