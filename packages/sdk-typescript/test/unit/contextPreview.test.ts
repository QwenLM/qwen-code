/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { matchRoute } from '../../src/daemon/acpTransportUtils.js';
import { contextPreviewQuerySuffix } from '../../src/daemon/context-preview-types.js';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';
import { SERVE_CAPABILITY_REGISTRY } from '../../src/daemon/capabilities.js';

describe('context preview SDK transport', () => {
  it('registers session_context_preview in SERVE_CAPABILITY_REGISTRY', () => {
    expect(SERVE_CAPABILITY_REGISTRY.session_context_preview).toEqual({
      since: 'v1',
    });
  });

  it('builds URL query strings for every P0 preview kind', () => {
    expect(contextPreviewQuerySuffix({ kind: 'skill', name: 'my-skill' })).toBe(
      '?kind=skill&name=my-skill',
    );
    expect(
      contextPreviewQuerySuffix({ kind: 'builtin_tool', name: 'read_file' }),
    ).toBe('?kind=builtin_tool&name=read_file');
    expect(
      contextPreviewQuerySuffix({ kind: 'mcp_tool', name: 'docs__search' }),
    ).toBe('?kind=mcp_tool&name=docs__search');
    expect(contextPreviewQuerySuffix({ kind: 'auto_memory' })).toBe(
      '?kind=auto_memory',
    );
    expect(
      contextPreviewQuerySuffix({
        kind: 'auto_memory',
        scope: 'project',
        entry: 'feedback/rule.md',
      }),
    ).toBe('?kind=auto_memory&scope=project&entry=feedback%2Frule.md');
  });

  it('maps GET /session/:id/context-preview to _qwen/session/context_preview', () => {
    const extract = (rawUrl: string) => {
      const parsed = new URL(rawUrl, 'http://127.0.0.1');
      const matched = matchRoute(parsed.pathname, 'GET');
      expect(matched).not.toBeNull();
      return {
        method: matched!.mapping.method,
        params: matched!.mapping.extractParams(
          matched!.segments,
          undefined,
          'GET',
          parsed.searchParams,
        ),
      };
    };

    expect(
      extract('/session/s1/context-preview?kind=skill&name=alpha'),
    ).toEqual({
      method: '_qwen/session/context_preview',
      params: { sessionId: 's1', kind: 'skill', name: 'alpha' },
    });

    expect(
      extract(
        '/session/s2/context-preview?kind=auto_memory&scope=project&entry=feedback%2Frule.md',
      ),
    ).toEqual({
      method: '_qwen/session/context_preview',
      params: {
        sessionId: 's2',
        kind: 'auto_memory',
        scope: 'project',
        entry: 'feedback/rule.md',
      },
    });
  });

  it('calls GET /session/:id/context-preview with encoded params and clientId', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          v: 1,
          sessionId: 's1',
          workspaceCwd: '/repo',
          capturedAt: '2026-12-15T00:00:00.000Z',
          preview: {
            kind: 'builtin_tool',
            name: 'read_file',
            evidence: 'declared_schema',
            description: 'Read a file',
            parameters: [],
            rawSchema: null,
            declaredToModel: true,
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    const client = new DaemonClient({
      baseUrl: 'http://127.0.0.1:4170',
      fetch: fetchMock as unknown as typeof fetch,
    });

    const result = await client.sessionContextPreview(
      's1',
      { kind: 'builtin_tool', name: 'read_file' },
      { clientId: 'c-1' },
    );

    expect(result.preview.kind).toBe('builtin_tool');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(
      'http://127.0.0.1:4170/session/s1/context-preview?kind=builtin_tool&name=read_file',
    );
    expect((init.headers as Record<string, string>)['X-Qwen-Client-Id']).toBe(
      'c-1',
    );
  });
});
