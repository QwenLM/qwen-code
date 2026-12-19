/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';
import { DaemonSessionClient } from '../../src/daemon/DaemonSessionClient.js';

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function recordingFetch(
  handler: (req: { url: string; method: string; body?: string }) => Response,
) {
  const calls: Array<{ url: string; method: string; body?: string }> = [];
  const fetchImpl = vi.fn(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? init.body : undefined;
      const entry = { url, method, body };
      calls.push(entry);
      return handler(entry);
    },
  );
  return { fetch: fetchImpl as unknown as typeof fetch, calls };
}

describe('DaemonClient reasoning preference persistence', () => {
  const startupConfig = {
    modelServiceId: 'gpt-5.4(openai)',
    reasoningEffort: 'high' as const,
  };
  const startupConfigApplied = {
    ...startupConfig,
    effectiveReasoning: { state: 'enabled' as const, effort: 'high' as const },
  };

  it('forwards persistReasoningPreference on POST /session when requested', async () => {
    const { fetch, calls } = recordingFetch((request) =>
      request.url.endsWith('/capabilities')
        ? jsonResponse(200, { v: 1, features: ['session_startup_config'] })
        : jsonResponse(200, {
            sessionId: 'new',
            modelApplied: true,
            startupConfigApplied,
          }),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    await client.createOrAttachSession({
      startupConfig,
      persistReasoningPreference: true,
    });
    const createCall = calls.find((call) => call.url.endsWith('/session'));
    expect(JSON.parse(createCall!.body!)).toMatchObject({
      startupConfig,
      persistReasoningPreference: true,
    });
  });

  it('forwards persistModelPreference on setSessionConfigOption and DaemonSessionClient.setConfigOption', async () => {
    const { fetch, calls } = recordingFetch(() =>
      jsonResponse(200, { configOptions: [], persisted: true }),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    await client.setSessionConfigOption('s-1', 'reasoning_effort', 'high', {
      persistModelPreference: true,
    });
    expect(JSON.parse(calls[0]!.body!)).toEqual({
      configId: 'reasoning_effort',
      value: 'high',
      persistModelPreference: true,
    });

    const session = new DaemonSessionClient({
      client,
      session: {
        sessionId: 's-1',
        workspaceCwd: '/work',
        attached: false,
        modelApplied: true,
        sessionScope: 'thread',
        isProcessing: false,
        lastEventId: 0,
        eventEpoch: 'e-1',
      },
    });
    await session.setConfigOption('reasoning_effort', 'none', {
      persistModelPreference: true,
    });
    expect(JSON.parse(calls[1]!.body!)).toEqual({
      configId: 'reasoning_effort',
      value: 'none',
      persistModelPreference: true,
    });

    await expect(
      client.setSessionConfigOption('s-1', 'workflow_mode', 'on', {
        persistModelPreference: true,
      }),
    ).rejects.toThrow(/Workflow mode requires on\/off/);
  });
});
