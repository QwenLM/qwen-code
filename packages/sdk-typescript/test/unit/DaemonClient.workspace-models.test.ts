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

  it('routes updateModelConfiguration and testModelConnection on both primary and workspace clients', async () => {
    const nextKey = 'e'.repeat(64);
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({
          updated: true,
          key: nextKey,
          requiresRestart: true,
          runtimeSync: { status: 'applied' },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          ok: true,
          code: 'ok',
          httpStatus: 200,
          latencyMs: 55,
          endpoint: 'https://api.example.com/v1/models',
          message: 'Connection succeeded.',
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          updated: true,
          key: nextKey,
          requiresRestart: true,
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          ok: false,
          code: 'missing_credential',
          envKey: 'SEC_KEY',
          message: 'Environment variable SEC_KEY is not set.',
        }),
      );
    const client = new DaemonClient({
      baseUrl: 'http://127.0.0.1:4170',
      fetch: fetchMock,
    });
    const key = 'd'.repeat(64);

    const primaryUpdated = await client.updateModelConfiguration(
      key,
      {
        name: 'Updated Primary',
        baseUrl: 'https://api.example.com/v1',
        wireApi: 'responses',
        purpose: 'fast',
      },
      { clientId: 'c-primary' },
    );
    expect(primaryUpdated).toMatchObject({ updated: true, key: nextKey });
    const [pUrl, pInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(pUrl).toBe('http://127.0.0.1:4170/workspace/models');
    expect(pInit.method).toBe('PATCH');
    expect(JSON.parse(String(pInit.body))).toEqual({
      key,
      name: 'Updated Primary',
      baseUrl: 'https://api.example.com/v1',
      wireApi: 'responses',
      purpose: 'fast',
    });

    const primaryProbe = await client.testModelConnection(nextKey, {
      clientId: 'c-primary',
    });
    expect(primaryProbe).toMatchObject({ ok: true, code: 'ok', latencyMs: 55 });
    const [ptUrl, ptInit] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(ptUrl).toBe('http://127.0.0.1:4170/workspace/models/test');
    expect(ptInit.method).toBe('POST');
    expect(JSON.parse(String(ptInit.body))).toEqual({ key: nextKey });

    const wsUpdated = await client
      .workspaceByCwd('/work/secondary')
      .updateModelConfiguration(
        key,
        { envKey: 'SEC_KEY', purpose: 'vision' },
        { clientId: 'c-sec' },
      );
    expect(wsUpdated.key).toBe(nextKey);
    const [wUrl, wInit] = fetchMock.mock.calls[2] as [string, RequestInit];
    expect(wUrl).toBe(
      'http://127.0.0.1:4170/workspaces/%2Fwork%2Fsecondary/models',
    );
    expect(wInit.method).toBe('PATCH');
    expect((wInit.headers as Record<string, string>)['X-Qwen-Client-Id']).toBe(
      'c-sec',
    );

    const wsProbe = await client
      .workspaceByCwd('/work/secondary')
      .testModelConnection(nextKey, { clientId: 'c-sec' });
    expect(wsProbe).toMatchObject({
      ok: false,
      code: 'missing_credential',
      envKey: 'SEC_KEY',
    });
    const [wtUrl, wtInit] = fetchMock.mock.calls[3] as [string, RequestInit];
    expect(wtUrl).toBe(
      'http://127.0.0.1:4170/workspaces/%2Fwork%2Fsecondary/models/test',
    );
    expect(wtInit.method).toBe('POST');
    expect(JSON.parse(String(wtInit.body))).toEqual({ key: nextKey });
  });
});
