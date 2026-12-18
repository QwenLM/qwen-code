/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  DaemonClient,
  DaemonHttpError,
} from '../../src/daemon/DaemonClient.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('WorkspaceDaemonClient model configuration routes', () => {
  it('routes modelConfigurations to GET /workspaces/:workspace/models', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({
        models: [
          {
            key: 'a'.repeat(64),
            authType: 'openai',
            modelId: 'secondary-model',
            name: 'Secondary Model',
            purpose: 'chat',
          },
        ],
      }),
    );
    const client = new DaemonClient({
      baseUrl: 'http://127.0.0.1:4170',
      fetch: fetchMock,
    });

    const result = await client
      .workspaceByCwd('/work/secondary')
      .modelConfigurations();

    expect(result.models).toHaveLength(1);
    expect(result.models[0]?.modelId).toBe('secondary-model');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      'http://127.0.0.1:4170/workspaces/%2Fwork%2Fsecondary/models',
    );
  });

  it('routes updateModelContextWindow to PATCH /workspaces/:workspace/models with clientId and body', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({
          updated: true,
          requiresRestart: true,
          runtimeSync: { status: 'applied' },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({ error: 'Model configuration changed' }, 409),
      );
    const client = new DaemonClient({
      baseUrl: 'http://127.0.0.1:4170',
      fetch: fetchMock,
    });
    const key = 'b'.repeat(64);

    const updated = await client
      .workspaceByCwd('/work/secondary')
      .updateModelContextWindow(key, 65536, { clientId: 'client-1' });

    expect(updated).toEqual({
      updated: true,
      requiresRestart: true,
      runtimeSync: { status: 'applied' },
    });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(
      'http://127.0.0.1:4170/workspaces/%2Fwork%2Fsecondary/models',
    );
    expect(init.method).toBe('PATCH');
    expect(JSON.parse(String(init.body))).toEqual({
      key,
      contextWindowSize: 65536,
    });
    expect((init.headers as Record<string, string>)['X-Qwen-Client-Id']).toBe(
      'client-1',
    );
    // Provider mutations disable the default 10s transport abort signal unless
    // the caller configured an explicit fetchTimeoutMs.
    expect(init.signal).toBeUndefined();

    await expect(
      client
        .workspaceByCwd('/work/secondary')
        .updateModelContextWindow(key, null),
    ).rejects.toBeInstanceOf(DaemonHttpError);
  });

  it('routes deleteModel to DELETE /workspaces/:workspace/models with clientId and target payload', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({
          removed: true,
          clearedActiveModel: true,
          requiresRestart: false,
          runtimeSync: { status: 'applied' },
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ error: 'Untrusted' }, 403));
    const client = new DaemonClient({
      baseUrl: 'http://127.0.0.1:4170',
      fetch: fetchMock,
    });
    const target = {
      key: 'c'.repeat(64),
      authType: 'openai',
      modelId: 'secondary-model',
      baseUrl: 'https://secondary.example/v1',
    };

    const deleted = await client
      .workspaceByCwd('/work/secondary')
      .deleteModel(target, { clientId: 'client-2' });

    expect(deleted).toEqual({
      removed: true,
      clearedActiveModel: true,
      requiresRestart: false,
      runtimeSync: { status: 'applied' },
    });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(
      'http://127.0.0.1:4170/workspaces/%2Fwork%2Fsecondary/models',
    );
    expect(init.method).toBe('DELETE');
    expect(JSON.parse(String(init.body))).toEqual(target);
    expect((init.headers as Record<string, string>)['X-Qwen-Client-Id']).toBe(
      'client-2',
    );
    expect(init.signal).toBeUndefined();

    await expect(
      client.workspaceByCwd('/work/secondary').deleteModel(target),
    ).rejects.toBeInstanceOf(DaemonHttpError);
  });
});
