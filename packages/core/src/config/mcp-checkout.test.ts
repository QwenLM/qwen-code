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
import { AuthProviderType } from './mcp-server-config.js';
describe('MCP checkout classification', () => {
  const typed = (type: string, endpoint: { httpUrl?: string; url?: string }) =>
    mcpConfigNeedsCheckout({ type, ...endpoint } as never);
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
        excludeTools: ['b'],
        timeout: 1000,
        discoveryTimeoutMs: 5000,
        oauth: { clientId: 'id' },
        trust: true,
        description: 'remote',
        scope: 'system',
        alwaysLoadTools: true,
        versionNegotiation: 'auto',
        authProviderType: AuthProviderType.DYNAMIC_DISCOVERY,
        targetAudience: 'client.apps.googleusercontent.com',
        targetServiceAccount: 'sa@example.iam.gserviceaccount.com',
        agentPluginV1: true,
        appResourceMaxBytes: 1024,
        appResourceTimeoutMs: 5000,
        extensionName: 'demo',
        extensionArtifactRevision: 'rev',
      }),
    ).toBe(false);
    expect(mcpConfigNeedsCheckout({ type: 'sdk' })).toBe(false);
    expect(typed('http', { httpUrl: 'https://x.test' })).toBe(false);
    expect(typed('sse', { url: 'https://x.test' })).toBe(false);
    expect(typed('streamable-http', { httpUrl: 'https://x.test' })).toBe(false);
    expect(
      mcpConfigNeedsCheckout({
        httpUrl: 'https://example.invalid/mcp',
        __qwenRuntimeMcpIfAbsent: true,
      } as never),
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
    expect(typed('sse', { httpUrl: 'https://x.test' })).toBe(true);
    expect(typed('http', { url: 'https://x.test' })).toBe(true);
    expect(typed('stdio', { httpUrl: 'https://x.test' })).toBe(true);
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
