/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';
import { DaemonHttpError } from '../../src/daemon/DaemonHttpError.js';
import type { DaemonTransport } from '../../src/daemon/DaemonTransport.js';
import {
  DaemonStandaloneCreationOutcomeUnknownError,
  DaemonStandaloneProtocolError,
  isStandaloneCreationOutcomeUnknown,
  parseStandaloneSession,
} from '../../src/daemon/standalone-sessions.js';

const SESSION_ID = '550e8400-e29b-41d4-a716-446655440000';
const UPPER_SESSION_ID = SESSION_ID.toUpperCase();

interface CapturedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | null;
  signal?: AbortSignal | null;
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function capabilityResponse(
  enabled = true,
  optionsEnabled = enabled,
): Response {
  return jsonResponse(200, {
    v: 1,
    mode: 'serve',
    features: [
      ...(enabled ? ['standalone_sessions_v1'] : []),
      ...(optionsEnabled ? ['standalone_session_options_v1'] : []),
    ],
  });
}

function standaloneOptions() {
  return {
    v: 1,
    initialized: true,
    current: { authType: 'openai', modelId: 'qwen-test' },
    approvalMode: 'default',
    providers: [
      {
        kind: 'model_provider',
        status: 'ok',
        authType: 'openai',
        current: true,
        models: [
          {
            modelId: 'qwen-test',
            baseModelId: 'qwen-test',
            name: 'Qwen Test',
            contextLimit: 131072,
            modalities: { image: true },
            isCurrent: true,
            isRuntime: false,
            configOptions: [],
          },
        ],
      },
    ],
  };
}

function standaloneSummary(sessionId = SESSION_ID) {
  return {
    sessionId,
    workspaceCwd: '/conversations',
    sourceType: 'standalone',
    context: { kind: 'standalone' },
    displayName: 'Standalone',
  };
}

function standaloneSession(sessionId = SESSION_ID) {
  return {
    ...standaloneSummary(sessionId),
    attached: false,
    clientId: 'client-1',
    projectlessOutputDirectory: '/conversations/conversation-hash',
    workingDirectory: { state: 'ready' },
  };
}

function restoredStandaloneSession(sessionId = SESSION_ID) {
  return {
    ...standaloneSession(sessionId),
    attached: true,
    state: {},
    lastEventId: 4,
  };
}

function recordingFetch(
  reply: (req: CapturedRequest) => Response | Promise<Response>,
): { fetch: typeof globalThis.fetch; calls: CapturedRequest[] } {
  const calls: CapturedRequest[] = [];
  const fetchImpl = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const headers: Record<string, string> = {};
      new Headers(init?.headers).forEach((value, key) => {
        headers[key.toLowerCase()] = value;
      });
      const request = {
        url,
        method: init?.method ?? 'GET',
        headers,
        body: typeof init?.body === 'string' ? init.body : null,
        ...(init?.signal ? { signal: init.signal } : {}),
      };
      calls.push(request);
      return reply(request);
    },
  ) as unknown as typeof globalThis.fetch;
  return { fetch: fetchImpl, calls };
}

describe('DaemonClient standalone sessions', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('preflights startup capability outside creation recovery', async () => {
    const { fetch, calls } = recordingFetch(() => capabilityResponse());
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    await expect(
      client.createStandaloneSession({
        startupConfig: {
          modelServiceId: 'gpt-5.4(openai)',
          reasoningEffort: 'high',
        },
      }),
    ).rejects.toMatchObject({ name: 'DaemonCapabilityMissingError' });
    expect(calls.every((call) => call.url.endsWith('/capabilities'))).toBe(
      true,
    );
  });

  it('serializes and confirms standalone startup selection', async () => {
    const startupConfig = {
      modelServiceId: 'gpt-5.4(openai)',
      reasoningEffort: 'high' as const,
    };
    const startupConfigApplied = {
      ...startupConfig,
      effectiveReasoning: { state: 'enabled', effort: 'high' },
    };
    const { fetch, calls } = recordingFetch((request) =>
      request.url.endsWith('/capabilities')
        ? jsonResponse(200, {
            v: 1,
            features: ['standalone_sessions_v1', 'session_startup_config'],
          })
        : jsonResponse(200, {
            ...standaloneSession(),
            modelApplied: true,
            startupConfigApplied,
          }),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    expect(
      (
        await client.createStandaloneSession({
          sessionId: SESSION_ID,
          startupConfig,
        })
      ).startupConfigApplied,
    ).toEqual(startupConfigApplied);
    expect(
      JSON.parse(calls.find((call) => call.method === 'POST')!.body!),
    ).toEqual({
      sessionId: SESSION_ID,
      startupConfig,
    });
  });

  it('accepts a model-only standalone confirmation without reasoning fields', async () => {
    const startupConfig = { modelServiceId: 'gpt-4.1(openai)' };
    const { fetch, calls } = recordingFetch((request) =>
      request.url.endsWith('/capabilities')
        ? jsonResponse(200, {
            v: 1,
            features: ['standalone_sessions_v1', 'session_startup_config'],
          })
        : jsonResponse(200, {
            ...standaloneSession(),
            modelApplied: true,
            startupConfigApplied: startupConfig,
          }),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    expect(
      (
        await client.createStandaloneSession({
          sessionId: SESSION_ID,
          startupConfig,
        })
      ).startupConfigApplied,
    ).toEqual(startupConfig);
    expect(
      JSON.parse(calls.find((call) => call.method === 'POST')!.body!),
    ).toEqual({ sessionId: SESSION_ID, startupConfig });
  });

  it.each([
    undefined,
    {
      modelServiceId: 'gpt-5.4(openai)',
      reasoningEffort: 'high',
      effectiveReasoning: { state: 'enabled', effort: 'medium' },
    },
  ])(
    'rejects a definite unconfirmed standalone result without recovery',
    async (startupConfigApplied) => {
      const { fetch, calls } = recordingFetch((request) =>
        request.url.endsWith('/capabilities')
          ? jsonResponse(200, {
              v: 1,
              features: ['standalone_sessions_v1', 'session_startup_config'],
            })
          : jsonResponse(200, {
              ...standaloneSession(),
              modelApplied: true,
              startupConfigApplied,
            }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await expect(
        client.createStandaloneSession({
          sessionId: SESSION_ID,
          startupConfig: {
            modelServiceId: 'gpt-5.4(openai)',
            reasoningEffort: 'high',
          },
        }),
      ).rejects.toThrow('did not confirm');
      expect(
        calls.filter(
          (call) => call.method === 'GET' && call.url.includes('/standalone/'),
        ),
      ).toEqual([]);
    },
  );

  it('gates standalone options with their dedicated capability', async () => {
    const { fetch, calls } = recordingFetch(() =>
      capabilityResponse(true, false),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    await expect(client.getStandaloneSessionOptions()).rejects.toMatchObject({
      name: 'DaemonCapabilityMissingError',
      capability: 'standalone_session_options_v1',
    });
    expect(calls.map((call) => new URL(call.url).pathname)).toEqual([
      '/capabilities',
    ]);
  });

  it('reads and validates standalone options', async () => {
    const { fetch, calls } = recordingFetch((request) =>
      request.url.endsWith('/capabilities')
        ? capabilityResponse()
        : jsonResponse(200, standaloneOptions()),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    await expect(client.getStandaloneSessionOptions()).resolves.toEqual(
      standaloneOptions(),
    );
    expect(calls[1]).toMatchObject({
      url: 'http://daemon/standalone/session-options',
      method: 'GET',
    });
  });

  it.each([
    [
      { ...standaloneOptions(), workspaceCwd: '/conversations' },
      'workspace internals',
    ],
    [{ ...standaloneOptions(), acpChannelLive: true }, 'workspace internals'],
    [{ ...standaloneOptions(), v: 2 }, 'expected v=1'],
    [{ ...standaloneOptions(), providers: null }, 'expected providers[]'],
    [{ ...standaloneOptions(), errors: {} }, 'expected errors[]'],
    [
      {
        ...standaloneOptions(),
        errors: [{ kind: 'a', status: 'degraded' }],
      },
      'invalid status',
    ],
    [
      { ...standaloneOptions(), approvalMode: 'yolo-plus' },
      'invalid approvalMode',
    ],
    [
      {
        ...standaloneOptions(),
        current: { modelId: 'q', visionModelId: 7 },
      },
      'expected visionModelId string',
    ],
    [
      {
        ...standaloneOptions(),
        providers: [
          {
            ...standaloneOptions().providers[0],
            models: [
              {
                ...standaloneOptions().providers[0]!.models[0],
                isCurrent: 'yes',
              },
            ],
          },
        ],
      },
      'expected isCurrent boolean',
    ],
  ])('rejects malformed standalone options: %s', async (body, detail) => {
    const { fetch } = recordingFetch((request) =>
      request.url.endsWith('/capabilities')
        ? capabilityResponse()
        : jsonResponse(200, body),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    await expect(client.getStandaloneSessionOptions()).rejects.toEqual(
      expect.objectContaining<Partial<DaemonStandaloneProtocolError>>({
        name: 'DaemonStandaloneProtocolError',
        message: expect.stringContaining(detail),
      }),
    );
  });

  it('gates standalone operations before calling their routes', async () => {
    const { fetch, calls } = recordingFetch(() => capabilityResponse(false));
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    await expect(client.listStandaloneSessions()).rejects.toMatchObject({
      name: 'DaemonCapabilityMissingError',
      capability: 'standalone_sessions_v1',
    });
    expect(calls.map((call) => new URL(call.url).pathname)).toEqual([
      '/capabilities',
    ]);
  });

  it.each([
    ['get', (client: DaemonClient) => client.getStandaloneSession(SESSION_ID)],
    [
      'export',
      (client: DaemonClient) => client.exportStandaloneSession(SESSION_ID),
    ],
  ])(
    'gates standalone %s before calling its route',
    async (_name, operation) => {
      const { fetch, calls } = recordingFetch(() => capabilityResponse(false));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(operation(client)).rejects.toMatchObject({
        name: 'DaemonCapabilityMissingError',
        capability: 'standalone_sessions_v1',
      });
      expect(calls.map((call) => new URL(call.url).pathname)).toEqual([
        '/capabilities',
      ]);
    },
  );

  it('omits optional list query parameters when no options are provided', async () => {
    const { fetch, calls } = recordingFetch((request) =>
      request.url.endsWith('/capabilities')
        ? capabilityResponse()
        : jsonResponse(200, { sessions: [] }),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    await client.listStandaloneSessionsPage();

    expect(calls[1]?.url).toBe('http://daemon/standalone/sessions');
  });

  it('generates the UUID before create and sends only standalone fields', async () => {
    const { fetch, calls } = recordingFetch((request) => {
      if (request.url.endsWith('/capabilities')) return capabilityResponse();
      const body = JSON.parse(request.body ?? '{}') as { sessionId: string };
      return jsonResponse(200, standaloneSession(body.sessionId));
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    const created = await client.createStandaloneSession({
      modelServiceId: 'qwen-prod',
      approvalMode: 'default',
    });

    const request = calls[1];
    const body = JSON.parse(request?.body ?? '{}') as Record<string, unknown>;
    expect(request).toMatchObject({
      url: 'http://daemon/standalone/sessions',
      method: 'POST',
    });
    expect(body).toEqual({
      sessionId: expect.stringMatching(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
      ),
      modelServiceId: 'qwen-prod',
      approvalMode: 'default',
    });
    expect(body).not.toHaveProperty('cwd');
    expect(body).not.toHaveProperty('workspaceCwd');
    expect(created.sessionId).toBe(body['sessionId']);
  });

  it.each([
    [0x00, '00000000-0000-4000-8000-000000000000'],
    [0xff, 'ffffffff-ffff-4fff-bfff-ffffffffffff'],
  ])(
    'creates a UUID without randomUUID from random byte %i',
    async (byte, id) => {
      const getRandomValues = vi.fn((bytes: Uint8Array) => bytes.fill(byte));
      vi.stubGlobal('crypto', { getRandomValues });
      const { fetch, calls } = recordingFetch((request) =>
        request.url.endsWith('/capabilities')
          ? capabilityResponse()
          : jsonResponse(200, standaloneSession(id)),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      const created = await client.createStandaloneSession();

      expect(getRandomValues).toHaveBeenCalledOnce();
      expect(getRandomValues.mock.calls[0]?.[0]).toHaveLength(16);
      expect(calls[1]).toMatchObject({
        url: 'http://daemon/standalone/sessions',
        method: 'POST',
        body: JSON.stringify({ sessionId: id }),
      });
      expect(created.sessionId).toBe(id);
    },
  );

  it('preserves a caller UUID without requiring browser crypto', async () => {
    vi.stubGlobal('crypto', undefined);
    const { fetch, calls } = recordingFetch((request) =>
      request.url.endsWith('/capabilities')
        ? capabilityResponse()
        : jsonResponse(200, standaloneSession()),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    const created = await client.createStandaloneSession({
      sessionId: UPPER_SESSION_ID,
    });

    expect(created.sessionId).toBe(SESSION_ID);
    expect(calls[1]?.body).toBe(JSON.stringify({ sessionId: SESSION_ID }));
  });

  it('exposes modelApplied from the create response', async () => {
    const { fetch } = recordingFetch((request) => {
      if (request.url.endsWith('/capabilities')) return capabilityResponse();
      const body = JSON.parse(request.body ?? '{}') as { sessionId: string };
      return jsonResponse(200, {
        ...standaloneSession(body.sessionId),
        modelApplied: false,
      });
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    const created = await client.createStandaloneSession({
      modelServiceId: 'qwen-prod',
    });

    expect(created.modelApplied).toBe(false);
  });

  it('rejects a create response with a non-boolean modelApplied', () => {
    expect(() =>
      parseStandaloneSession(
        { ...standaloneSession(), modelApplied: 'yes' },
        'POST /standalone/sessions',
      ),
    ).toThrow(DaemonStandaloneProtocolError);
    expect(() =>
      parseStandaloneSession(
        { ...standaloneSession(), modelApplied: 'yes' },
        'POST /standalone/sessions',
      ),
    ).toThrow(/expected modelApplied boolean/);
  });

  it('preserves optional last user prompt time through standalone summary validation', async () => {
    const summary = {
      ...standaloneSummary(),
      lastUserPromptAt: '2026-01-02T00:00:00.000Z',
      updatedAt: '2026-01-03T00:00:00.000Z',
    };
    const { fetch } = recordingFetch(({ url }) => {
      const pathname = new URL(url).pathname;
      if (pathname === '/capabilities') return capabilityResponse();
      return jsonResponse(
        200,
        pathname === '/standalone/sessions'
          ? {
              sessions: [
                summary,
                standaloneSummary('660e8400-e29b-41d4-a716-446655440001'),
              ],
            }
          : summary,
      );
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    expect(await client.getStandaloneSession(SESSION_ID)).toEqual(summary);
    const page = await client.listStandaloneSessionsPage();
    expect(page.sessions[0]).toEqual(summary);
    expect(page.sessions[1]).not.toHaveProperty('lastUserPromptAt');
  });

  it('canonicalizes a caller UUID and exercises the complete route family', async () => {
    const { fetch, calls } = recordingFetch((request) => {
      const url = new URL(request.url);
      if (url.pathname === '/capabilities') return capabilityResponse();
      if (
        url.pathname === '/standalone/sessions' &&
        request.method === 'POST'
      ) {
        return jsonResponse(200, standaloneSession());
      }
      if (url.pathname === '/standalone/sessions' && request.method === 'GET') {
        return jsonResponse(200, {
          sessions: [standaloneSummary()],
          nextCursor: 'next',
        });
      }
      if (
        url.pathname === `/standalone/sessions/${SESSION_ID}` &&
        request.method === 'GET'
      ) {
        return jsonResponse(200, standaloneSummary());
      }
      if (url.pathname.endsWith('/load')) {
        return jsonResponse(200, restoredStandaloneSession());
      }
      if (url.pathname.endsWith('/resume')) {
        return jsonResponse(200, restoredStandaloneSession());
      }
      if (url.pathname.endsWith('/repair-directory')) {
        return jsonResponse(200, {
          sessionId: SESSION_ID,
          projectlessOutputDirectory: '/conversations/conversation-hash',
          workingDirectory: {
            state: 'recreated',
            warnings: ['Directory was recreated.'],
          },
        });
      }
      if (url.pathname.endsWith('/metadata')) {
        return jsonResponse(200, {
          sessionId: SESSION_ID,
          displayName: 'Renamed',
        });
      }
      if (url.pathname.endsWith('/export')) {
        return new Response('# transcript', {
          status: 200,
          headers: {
            'content-type': 'text/markdown',
            'content-disposition': 'attachment; filename="session.md"',
          },
        });
      }
      if (url.pathname.endsWith('/archive')) {
        return jsonResponse(200, {
          archived: [SESSION_ID],
          alreadyArchived: [],
          notFound: [],
          errors: [],
        });
      }
      if (url.pathname.endsWith('/unarchive')) {
        return jsonResponse(200, {
          unarchived: [SESSION_ID],
          alreadyActive: [],
          notFound: [],
          errors: [],
        });
      }
      if (url.pathname.endsWith('/delete')) {
        return jsonResponse(200, {
          removed: [SESSION_ID],
          notFound: [],
          errors: [],
          fileCleanupPending: [SESSION_ID],
        });
      }
      return jsonResponse(500, { error: `Unexpected ${request.url}` });
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    await client.createStandaloneSession({ sessionId: UPPER_SESSION_ID });
    await expect(
      client.listStandaloneSessionsPage({
        pageSize: 25,
        cursor: 'cursor',
        archiveState: 'archived',
      }),
    ).resolves.toMatchObject({ nextCursor: 'next' });
    await expect(
      client.getStandaloneSession(UPPER_SESSION_ID),
    ).resolves.toMatchObject({ context: { kind: 'standalone' } });
    await client.loadStandaloneSession(
      UPPER_SESSION_ID,
      {
        historyPageSize: 40,
        liveReplayMode: 'summary',
        hideInheritedHistory: true,
        approvalMode: 'default',
        timeoutMs: 5_000,
      },
      'client-load',
    );
    await client.resumeStandaloneSession(
      UPPER_SESSION_ID,
      { approvalMode: 'default' },
      'client-resume',
    );
    await client.repairStandaloneSessionDirectory(UPPER_SESSION_ID);
    await client.renameStandaloneSession(
      UPPER_SESSION_ID,
      'Renamed',
      'client-meta',
    );
    await expect(
      client.exportStandaloneSession(UPPER_SESSION_ID, { format: 'md' }),
    ).resolves.toEqual({
      content: '# transcript',
      filename: 'session.md',
      mimeType: 'text/markdown',
      format: 'md',
    });
    await client.archiveStandaloneSessions([UPPER_SESSION_ID]);
    await client.unarchiveStandaloneSessions([UPPER_SESSION_ID]);
    await client.deleteStandaloneSessions([UPPER_SESSION_ID]);

    const routeCalls = calls.filter(
      (call) => new URL(call.url).pathname !== '/capabilities',
    );
    expect(
      routeCalls.map((call) => ({
        method: call.method,
        path: new URL(call.url).pathname,
        query: new URL(call.url).search,
      })),
    ).toEqual([
      { method: 'POST', path: '/standalone/sessions', query: '' },
      {
        method: 'GET',
        path: '/standalone/sessions',
        query: '?cursor=cursor&size=25&archiveState=archived',
      },
      { method: 'GET', path: `/standalone/sessions/${SESSION_ID}`, query: '' },
      {
        method: 'POST',
        path: `/standalone/sessions/${SESSION_ID}/load`,
        query: '',
      },
      {
        method: 'POST',
        path: `/standalone/sessions/${SESSION_ID}/resume`,
        query: '',
      },
      {
        method: 'POST',
        path: `/standalone/sessions/${SESSION_ID}/repair-directory`,
        query: '',
      },
      {
        method: 'PATCH',
        path: `/standalone/sessions/${SESSION_ID}/metadata`,
        query: '',
      },
      {
        method: 'GET',
        path: `/standalone/sessions/${SESSION_ID}/export`,
        query: '?format=md',
      },
      { method: 'POST', path: '/standalone/sessions/archive', query: '' },
      { method: 'POST', path: '/standalone/sessions/unarchive', query: '' },
      { method: 'POST', path: '/standalone/sessions/delete', query: '' },
    ]);
    expect(JSON.parse(routeCalls[0]?.body ?? '{}')).toEqual({
      sessionId: SESSION_ID,
    });
    expect(JSON.parse(routeCalls[3]?.body ?? '{}')).toEqual({
      historyPageSize: 40,
      liveReplayMode: 'summary',
      hideInheritedHistory: true,
      approvalMode: 'default',
    });
    expect(routeCalls[3]?.headers['x-qwen-client-id']).toBe('client-load');
    expect(JSON.parse(routeCalls[4]?.body ?? '{}')).toEqual({
      approvalMode: 'default',
    });
    expect(routeCalls[4]?.headers['x-qwen-client-id']).toBe('client-resume');
    expect(JSON.parse(routeCalls[5]?.body ?? '{}')).toEqual({});
    expect(JSON.parse(routeCalls[6]?.body ?? '{}')).toEqual({
      displayName: 'Renamed',
    });
    expect(routeCalls[6]?.headers['x-qwen-client-id']).toBe('client-meta');
    expect(JSON.parse(routeCalls[8]?.body ?? '{}')).toEqual({
      sessionIds: [SESSION_ID],
    });
  });

  it('preserves exact lookup 202 creating responses', async () => {
    const { fetch } = recordingFetch((request) =>
      request.url.endsWith('/capabilities')
        ? capabilityResponse()
        : jsonResponse(202, { sessionId: SESSION_ID, state: 'creating' }),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    await expect(client.getStandaloneSession(SESSION_ID)).resolves.toEqual({
      sessionId: SESSION_ID,
      state: 'creating',
    });
  });

  it('rejects an exact lookup response for a different session id', async () => {
    const { fetch } = recordingFetch((request) =>
      request.url.endsWith('/capabilities')
        ? capabilityResponse()
        : jsonResponse(
            200,
            standaloneSummary('550e8400-e29b-41d4-a716-446655440001'),
          ),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    await expect(
      client.getStandaloneSession(SESSION_ID),
    ).rejects.toBeInstanceOf(DaemonStandaloneProtocolError);
  });

  it('honors a standalone restore timeout override', async () => {
    vi.useFakeTimers();
    try {
      let signal: AbortSignal | undefined;
      const { fetch } = recordingFetch((request) => {
        if (request.url.endsWith('/capabilities')) return capabilityResponse();
        signal = request.signal ?? undefined;
        return new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal?.reason), {
            once: true,
          });
        });
      });
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const outcome = client
        .loadStandaloneSession(SESSION_ID, { timeoutMs: 25 })
        .catch((error: unknown) => error);

      await vi.advanceTimersByTimeAsync(24);
      expect(signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await outcome).toMatchObject({ name: 'TimeoutError' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('performs one exact lookup after a transport-level unknown outcome', async () => {
    let createAttempts = 0;
    const { fetch, calls } = recordingFetch((request) => {
      const url = new URL(request.url);
      if (url.pathname === '/capabilities') return capabilityResponse();
      if (url.pathname === '/standalone/sessions') {
        createAttempts += 1;
        throw new TypeError('connection reset');
      }
      return jsonResponse(200, standaloneSummary());
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    const error = await client
      .createStandaloneSession({ sessionId: SESSION_ID })
      .catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(DaemonStandaloneCreationOutcomeUnknownError);
    expect(isStandaloneCreationOutcomeUnknown(error)).toBe(true);
    expect(error).toMatchObject({
      sessionId: SESSION_ID,
      recovery: {
        state: 'existing',
        session: { sessionId: SESSION_ID },
      },
    });
    expect(createAttempts).toBe(1);
    expect(
      calls.filter(
        (call) =>
          new URL(call.url).pathname === `/standalone/sessions/${SESSION_ID}`,
      ),
    ).toHaveLength(1);
  });

  it('reports unknown recovery when the exact lookup also fails', async () => {
    const { fetch } = recordingFetch((request) => {
      const url = new URL(request.url);
      if (url.pathname === '/capabilities') return capabilityResponse();
      if (url.pathname === '/standalone/sessions') {
        throw new TypeError('connection reset');
      }
      return jsonResponse(500, {
        code: 'lookup_failed',
        error: 'Unavailable.',
      });
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    const error = await client
      .createStandaloneSession({ sessionId: SESSION_ID })
      .catch((reason: unknown) => reason);

    expect(error).toMatchObject({
      name: 'DaemonStandaloneCreationOutcomeUnknownError',
      sessionId: SESSION_ID,
      recovery: {
        state: 'unknown',
        sessionId: SESSION_ID,
        error: { name: 'DaemonHttpError', status: 500 },
      },
    });
  });

  it.each([true, false])(
    'recovers the generated UUID after a create transport timeout (randomUUID available: %s)',
    async (randomUUIDAvailable) => {
      if (!randomUUIDAvailable) {
        vi.stubGlobal('crypto', {
          getRandomValues: globalThis.crypto.getRandomValues.bind(
            globalThis.crypto,
          ),
        });
      }
      let createAttempts = 0;
      let generatedSessionId: string | undefined;
      const { fetch } = recordingFetch((request) => {
        const url = new URL(request.url);
        if (url.pathname === '/capabilities') return capabilityResponse();
        if (url.pathname === '/standalone/sessions') {
          createAttempts += 1;
          generatedSessionId = (
            JSON.parse(request.body ?? '{}') as { sessionId: string }
          ).sessionId;
          return new Promise<Response>((_resolve, reject) => {
            request.signal?.addEventListener('abort', () => {
              reject(request.signal?.reason);
            });
          });
        }
        return jsonResponse(200, standaloneSummary(generatedSessionId));
      });
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        fetch,
        fetchTimeoutMs: 10,
      });

      const error = await client
        .createStandaloneSession()
        .catch((reason: unknown) => reason);

      expect(error).toMatchObject({
        name: 'DaemonStandaloneCreationOutcomeUnknownError',
        sessionId: expect.stringMatching(
          /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
        ),
        recovery: {
          state: 'existing',
          session: { sessionId: expect.any(String) },
        },
      });
      expect(error).toHaveProperty('sessionId', generatedSessionId);
      expect(error).toHaveProperty(
        'recovery.session.sessionId',
        generatedSessionId,
      );
      expect(createAttempts).toBe(1);
    },
  );

  it('maps structured unknown outcome to an exact creating recovery', async () => {
    const { fetch } = recordingFetch((request) => {
      const url = new URL(request.url);
      if (url.pathname === '/capabilities') return capabilityResponse();
      if (url.pathname === '/standalone/sessions') {
        return jsonResponse(500, {
          code: 'standalone_creation_outcome_unknown',
          sessionId: SESSION_ID,
          error: 'Creation outcome is unknown.',
        });
      }
      return jsonResponse(202, { sessionId: SESSION_ID, state: 'creating' });
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    await expect(
      client.createStandaloneSession({ sessionId: SESSION_ID }),
    ).rejects.toMatchObject({
      name: 'DaemonStandaloneCreationOutcomeUnknownError',
      sessionId: SESSION_ID,
      recovery: { state: 'creating', sessionId: SESSION_ID },
      originalError: { status: 500 },
    });
  });

  it('treats a malformed successful create as unknown and records 404 recovery', async () => {
    const { fetch } = recordingFetch((request) => {
      const url = new URL(request.url);
      if (url.pathname === '/capabilities') return capabilityResponse();
      if (url.pathname === '/standalone/sessions') {
        return jsonResponse(200, {
          ...standaloneSession(),
          context: { kind: 'workspace' },
        });
      }
      return jsonResponse(404, {
        code: 'standalone_session_not_found',
        sessionId: SESSION_ID,
        error: 'Not found.',
      });
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    const error = await client
      .createStandaloneSession({ sessionId: SESSION_ID })
      .catch((reason: unknown) => reason);

    expect(error).toMatchObject({
      name: 'DaemonStandaloneCreationOutcomeUnknownError',
      sessionId: SESSION_ID,
      recovery: { state: 'absent', sessionId: SESSION_ID },
      originalError: { name: 'DaemonStandaloneProtocolError' },
    });
  });

  it('does not recover or wrap a definite create rejection', async () => {
    const { fetch, calls } = recordingFetch((request) =>
      request.url.endsWith('/capabilities')
        ? capabilityResponse()
        : jsonResponse(409, {
            code: 'standalone_session_conflict',
            sessionId: SESSION_ID,
            error: 'Conflict.',
          }),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    const error = await client
      .createStandaloneSession({ sessionId: SESSION_ID })
      .catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(DaemonHttpError);
    expect(error).not.toBeInstanceOf(
      DaemonStandaloneCreationOutcomeUnknownError,
    );
    expect(calls).toHaveLength(2);
  });

  it('rejects malformed list responses at runtime', async () => {
    const { fetch } = recordingFetch((request) =>
      request.url.endsWith('/capabilities')
        ? capabilityResponse()
        : jsonResponse(200, {
            sessions: [
              {
                ...standaloneSummary(),
                sourceType: 'workspace',
              },
            ],
          }),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    await expect(client.listStandaloneSessions()).rejects.toBeInstanceOf(
      DaemonStandaloneProtocolError,
    );
  });

  it('rejects malformed restore and directory responses at runtime', async () => {
    let response: unknown = {
      ...restoredStandaloneSession(),
      state: 'invalid',
    };
    const { fetch } = recordingFetch((request) =>
      request.url.endsWith('/capabilities')
        ? capabilityResponse()
        : jsonResponse(200, response),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    await expect(
      client.loadStandaloneSession(SESSION_ID),
    ).rejects.toBeInstanceOf(DaemonStandaloneProtocolError);

    response = {
      sessionId: SESSION_ID,
      projectlessOutputDirectory: '/conversations/conversation-hash',
      workingDirectory: { state: 'missing' },
    };
    await expect(
      client.repairStandaloneSessionDirectory(SESSION_ID),
    ).rejects.toBeInstanceOf(DaemonStandaloneProtocolError);
  });

  it('rejects malformed metadata and batch responses at runtime', async () => {
    let response: unknown = { sessionId: SESSION_ID, displayName: 42 };
    const { fetch } = recordingFetch((request) =>
      request.url.endsWith('/capabilities')
        ? capabilityResponse()
        : jsonResponse(200, response),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    await expect(
      client.renameStandaloneSession(SESSION_ID, 'Renamed'),
    ).rejects.toBeInstanceOf(DaemonStandaloneProtocolError);

    response = {
      archived: [SESSION_ID],
      alreadyArchived: [],
      notFound: [],
      errors: [{ sessionId: SESSION_ID, code: 42, message: 'bad' }],
    };
    await expect(
      client.archiveStandaloneSessions([SESSION_ID]),
    ).rejects.toBeInstanceOf(DaemonStandaloneProtocolError);

    response = {
      unarchived: [SESSION_ID],
      alreadyActive: [],
      notFound: [],
    };
    await expect(
      client.unarchiveStandaloneSessions([SESSION_ID]),
    ).rejects.toBeInstanceOf(DaemonStandaloneProtocolError);

    response = {
      removed: [SESSION_ID],
      notFound: [],
      errors: [],
    };
    await expect(
      client.deleteStandaloneSessions([SESSION_ID]),
    ).rejects.toBeInstanceOf(DaemonStandaloneProtocolError);
  });

  describe('conditional GET ETag / 304 caching', () => {
    const SECOND_SESSION_ID = '660e8400-e29b-41d4-a716-446655440001';

    function etagJsonResponse(body: unknown, etag: string): Response {
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'cache-control': 'private, no-cache',
          etag,
        },
      });
    }

    it('sends If-None-Match and returns fresh cloned payloads on 304 for listStandaloneSessionsPage and listStandaloneSessions', async () => {
      const pageBody = {
        sessions: [standaloneSummary(SESSION_ID)],
        nextCursor: 'cursor-1',
      };
      const { fetch, calls } = recordingFetch((request) => {
        const pathname = new URL(request.url).pathname;
        if (pathname === '/capabilities') return capabilityResponse();
        if (request.headers['if-none-match'] === 'W/"sl-page-1"') {
          return new Response(null, {
            status: 304,
            headers: {
              'cache-control': 'private, no-cache',
              etag: 'W/"sl-page-1"',
            },
          });
        }
        return etagJsonResponse(pageBody, 'W/"sl-page-1"');
      });
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      const first = await client.listStandaloneSessionsPage();
      expect(first).toEqual(pageBody);
      first.sessions.push(standaloneSummary(SECOND_SESSION_ID));
      first.sessions[0]!.displayName = 'mutated-after-200';

      const second = await client.listStandaloneSessionsPage();
      expect(second).toEqual(pageBody);
      second.sessions[0]!.displayName = 'mutated-after-304';

      const thirdSessions = await client.listStandaloneSessions();
      expect(thirdSessions).toEqual(pageBody.sessions);

      const listCalls = calls.filter(
        (call) => new URL(call.url).pathname === '/standalone/sessions',
      );
      expect(listCalls).toHaveLength(3);
      expect(listCalls[0]!.headers['if-none-match']).toBeUndefined();
      expect(listCalls[1]!.headers['if-none-match']).toBe('W/"sl-page-1"');
      expect(listCalls[2]!.headers['if-none-match']).toBe('W/"sl-page-1"');
    });

    it('updates cached payload on 200 with a new ETag and isolates cache keys by query parameters', async () => {
      const pagesByQuery = new Map<
        string,
        { etag: string; body: { sessions: unknown[]; nextCursor?: string } }
      >([
        [
          '?size=20&archiveState=active',
          {
            etag: 'W/"sl-active-v1"',
            body: {
              sessions: [standaloneSummary(SESSION_ID)],
              nextCursor: 'c2',
            },
          },
        ],
        [
          '?size=20&archiveState=archived',
          {
            etag: 'W/"sl-archived-v1"',
            body: {
              sessions: [
                {
                  ...standaloneSummary(SECOND_SESSION_ID),
                  displayName: 'Archived',
                },
              ],
            },
          },
        ],
        [
          '?cursor=c2&size=20&archiveState=active',
          {
            etag: 'W/"sl-active-p2"',
            body: {
              sessions: [
                {
                  ...standaloneSummary(SECOND_SESSION_ID),
                  displayName: 'Page 2',
                },
              ],
            },
          },
        ],
        [
          '?size=50&archiveState=active',
          {
            etag: 'W/"sl-active-50"',
            body: {
              sessions: [
                standaloneSummary(SESSION_ID),
                standaloneSummary(SECOND_SESSION_ID),
              ],
            },
          },
        ],
        [
          '?sortBy=createdAt&size=20&archiveState=active',
          {
            etag: 'W/"sl-created-v1"',
            body: {
              sessions: [
                {
                  ...standaloneSummary(SESSION_ID),
                  displayName: 'Created order',
                },
              ],
            },
          },
        ],
      ]);

      const { fetch, calls } = recordingFetch((request) => {
        const url = new URL(request.url);
        if (url.pathname === '/capabilities') {
          return jsonResponse(200, {
            v: 1,
            mode: 'serve',
            features: ['standalone_sessions_v1', 'session_created_at_sort'],
          });
        }
        const entry = pagesByQuery.get(url.search);
        if (!entry) return jsonResponse(404, { error: 'unexpected query' });
        if (request.headers['if-none-match'] === entry.etag) {
          return new Response(null, {
            status: 304,
            headers: { etag: entry.etag },
          });
        }
        return etagJsonResponse(entry.body, entry.etag);
      });
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      const active = await client.listStandaloneSessionsPage({
        pageSize: 20,
        archiveState: 'active',
      });
      const archived = await client.listStandaloneSessionsPage({
        pageSize: 20,
        archiveState: 'archived',
      });
      const page2 = await client.listStandaloneSessionsPage({
        pageSize: 20,
        cursor: 'c2',
        archiveState: 'active',
      });
      const size50 = await client.listStandaloneSessionsPage({
        pageSize: 50,
        archiveState: 'active',
      });
      const created = await client.listStandaloneSessionsPage({
        pageSize: 20,
        archiveState: 'active',
        sortBy: 'createdAt',
      });

      expect(active.nextCursor).toBe('c2');
      expect(archived.sessions[0]!.displayName).toBe('Archived');
      expect(page2.sessions[0]!.displayName).toBe('Page 2');
      expect(size50.sessions).toHaveLength(2);
      expect(created.sessions[0]!.displayName).toBe('Created order');

      // Re-fetching each distinct query sends only its own ETag and reuses 304.
      expect(
        await client.listStandaloneSessionsPage({
          pageSize: 20,
          archiveState: 'archived',
        }),
      ).toEqual(archived);
      expect(
        await client.listStandaloneSessionsPage({
          pageSize: 20,
          cursor: 'c2',
          archiveState: 'active',
        }),
      ).toEqual(page2);
      expect(
        await client.listStandaloneSessionsPage({
          pageSize: 50,
          archiveState: 'active',
        }),
      ).toEqual(size50);
      expect(
        await client.listStandaloneSessionsPage({
          pageSize: 20,
          archiveState: 'active',
          sortBy: 'createdAt',
        }),
      ).toEqual(created);

      // Mutating active page 1 updates ETag and returns 200, then 304 with new ETag.
      const updatedActive = {
        sessions: [
          {
            ...standaloneSummary(SESSION_ID),
            displayName: 'Renamed',
          },
        ],
      };
      pagesByQuery.set('?size=20&archiveState=active', {
        etag: 'W/"sl-active-v2"',
        body: updatedActive,
      });
      expect(
        await client.listStandaloneSessionsPage({
          pageSize: 20,
          archiveState: 'active',
        }),
      ).toEqual(updatedActive);
      expect(
        await client.listStandaloneSessionsPage({
          pageSize: 20,
          archiveState: 'active',
        }),
      ).toEqual(updatedActive);

      const listCalls = calls.filter(
        (call) => new URL(call.url).pathname === '/standalone/sessions',
      );
      expect(
        listCalls.map((call) => ({
          search: new URL(call.url).search,
          inm: call.headers['if-none-match'],
        })),
      ).toEqual([
        { search: '?size=20&archiveState=active', inm: undefined },
        { search: '?size=20&archiveState=archived', inm: undefined },
        { search: '?cursor=c2&size=20&archiveState=active', inm: undefined },
        { search: '?size=50&archiveState=active', inm: undefined },
        {
          search: '?sortBy=createdAt&size=20&archiveState=active',
          inm: undefined,
        },
        {
          search: '?size=20&archiveState=archived',
          inm: 'W/"sl-archived-v1"',
        },
        {
          search: '?cursor=c2&size=20&archiveState=active',
          inm: 'W/"sl-active-p2"',
        },
        { search: '?size=50&archiveState=active', inm: 'W/"sl-active-50"' },
        {
          search: '?sortBy=createdAt&size=20&archiveState=active',
          inm: 'W/"sl-created-v1"',
        },
        {
          search: '?size=20&archiveState=active',
          inm: 'W/"sl-active-v1"',
        },
        {
          search: '?size=20&archiveState=active',
          inm: 'W/"sl-active-v2"',
        },
      ]);
    });

    it('rejects malformed 200 payloads without caching their ETag, drops validators on errors or untagged 200s, and rejects unsolicited 304s', async () => {
      let step = 0;
      const { fetch, calls } = recordingFetch((request) => {
        if (new URL(request.url).pathname === '/capabilities') {
          return capabilityResponse();
        }
        step += 1;
        if (step === 1) {
          return etagJsonResponse(
            { sessions: [standaloneSummary(SESSION_ID)] },
            'W/"sl-good-1"',
          );
        }
        if (step === 2) {
          // Valid JSON with an ETag, but invalid standalone schema.
          return etagJsonResponse(
            {
              sessions: [
                { ...standaloneSummary(SESSION_ID), sourceType: 'workspace' },
              ],
            },
            'W/"sl-bad"',
          );
        }
        if (step === 3) {
          return etagJsonResponse(
            { sessions: [standaloneSummary(SECOND_SESSION_ID)] },
            'W/"sl-good-2"',
          );
        }
        if (step === 4) {
          return jsonResponse(503, { error: 'daemon busy' });
        }
        if (step === 5) {
          return etagJsonResponse(
            { sessions: [standaloneSummary(SESSION_ID)] },
            'W/"sl-good-3"',
          );
        }
        if (step === 6) {
          // 200 without ETag clears the retained validator.
          return jsonResponse(200, {
            sessions: [standaloneSummary(SECOND_SESSION_ID)],
          });
        }
        // Unsolicited 304 when no cached entry exists.
        return new Response(null, { status: 304 });
      });
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      expect((await client.listStandaloneSessionsPage()).sessions).toHaveLength(
        1,
      );
      await expect(client.listStandaloneSessionsPage()).rejects.toBeInstanceOf(
        DaemonStandaloneProtocolError,
      );
      // Malformed 200 must evict W/"sl-good-1" and never cache W/"sl-bad".
      expect(
        (await client.listStandaloneSessionsPage()).sessions[0]!.sessionId,
      ).toBe(SECOND_SESSION_ID);
      await expect(client.listStandaloneSessionsPage()).rejects.toMatchObject({
        status: 503,
      });
      // 503 must evict W/"sl-good-2".
      expect(
        (await client.listStandaloneSessionsPage()).sessions[0]!.sessionId,
      ).toBe(SESSION_ID);
      // Untagged 200 must clear W/"sl-good-3".
      expect(
        (await client.listStandaloneSessionsPage()).sessions[0]!.sessionId,
      ).toBe(SECOND_SESSION_ID);
      await expect(client.listStandaloneSessionsPage()).rejects.toMatchObject({
        status: 304,
      });

      const listCalls = calls.filter(
        (call) => new URL(call.url).pathname === '/standalone/sessions',
      );
      expect(listCalls.map((call) => call.headers['if-none-match'])).toEqual([
        undefined,
        'W/"sl-good-1"',
        undefined,
        'W/"sl-good-2"',
        undefined,
        'W/"sl-good-3"',
        undefined,
      ]);
    });

    it('preserves cache across aborted requests, isolates clients, clears on dispose, enforces REST mode, and leaves non-list standalone routes uncached', async () => {
      let resolvePending!: (response: Response) => void;
      const pendingResponse = new Promise<Response>((resolve) => {
        resolvePending = resolve;
      });
      let listAttempt = 0;
      const { fetch: sharedFetch, calls } = recordingFetch((request) => {
        const pathname = new URL(request.url).pathname;
        if (pathname === '/capabilities') return capabilityResponse();
        if (pathname === '/standalone/sessions' && request.method === 'GET') {
          if (request.signal?.aborted) {
            return Promise.reject(
              Object.assign(new Error('Aborted'), { name: 'AbortError' }),
            );
          }
          listAttempt += 1;
          if (listAttempt === 3) return pendingResponse;
          if (request.headers['if-none-match'] === 'W/"sl-shared"') {
            return new Response(null, {
              status: 304,
              headers: { etag: 'W/"sl-shared"' },
            });
          }
          return etagJsonResponse(
            { sessions: [standaloneSummary(SESSION_ID)] },
            'W/"sl-shared"',
          );
        }
        if (pathname === `/standalone/sessions/${SESSION_ID}`) {
          return etagJsonResponse(
            standaloneSummary(SESSION_ID),
            'W/"lookup-ignored"',
          );
        }
        if (pathname.endsWith('/metadata')) {
          return jsonResponse(200, {
            sessionId: SESSION_ID,
            displayName: 'Renamed',
          });
        }
        return jsonResponse(404, { error: 'not found' });
      });

      const transportFetch = vi.fn(async (input: RequestInfo | URL) => {
        const url =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (new URL(url).pathname === '/capabilities') {
          return capabilityResponse();
        }
        throw new Error('Standalone routes must always use REST transport');
      });
      const transport: DaemonTransport = {
        type: 'acp-http',
        supportsReplay: true,
        connected: true,
        fetch: transportFetch,
        restFetch: sharedFetch,
        async *subscribeEvents() {},
        dispose() {},
      };
      const clientA = new DaemonClient({
        baseUrl: 'http://daemon',
        transport,
      });
      const clientB = new DaemonClient({
        baseUrl: 'http://daemon',
        fetch: sharedFetch,
      });

      // Prime clientA, confirm clientB does not share clientA's validator.
      await clientA.listStandaloneSessionsPage();
      await clientB.listStandaloneSessionsPage();

      // Aborted conditional GET must not evict clientA's cached validator.
      const aborted = new AbortController();
      aborted.abort();
      await expect(
        clientA.listStandaloneSessionsPage({}, { signal: aborted.signal }),
      ).rejects.toMatchObject({ name: 'AbortError' });

      // Start an in-flight call on clientA, then dispose before it settles.
      const inFlight = clientA.listStandaloneSessionsPage();
      await vi.waitFor(() => expect(listAttempt).toBe(3));
      clientA.dispose();
      resolvePending(
        etagJsonResponse(
          { sessions: [standaloneSummary(SECOND_SESSION_ID)] },
          'W/"sl-late-after-dispose"',
        ),
      );
      expect((await inFlight).sessions[0]!.sessionId).toBe(SECOND_SESSION_ID);

      // After dispose(), clientA's ETag cache must be empty and not repopulated
      // by the late in-flight response.
      expect(
        (await clientA.listStandaloneSessionsPage()).sessions[0]!.sessionId,
      ).toBe(SESSION_ID);

      // Non-list standalone GET and mutation routes must never send If-None-Match.
      await clientB.getStandaloneSession(SESSION_ID);
      await clientB.getStandaloneSession(SESSION_ID);
      await clientB.renameStandaloneSession(SESSION_ID, 'Renamed');

      expect(
        transportFetch.mock.calls.some(([input]) =>
          String(input).includes('/standalone/'),
        ),
      ).toBe(false);

      const listCalls = calls.filter(
        (call) =>
          new URL(call.url).pathname === '/standalone/sessions' &&
          call.method === 'GET',
      );
      expect(listCalls.map((call) => call.headers['if-none-match'])).toEqual([
        undefined, // clientA prime
        undefined, // clientB isolated prime
        'W/"sl-shared"', // clientA aborted call
        'W/"sl-shared"', // clientA in-flight call after aborted call preserved validator
        undefined, // clientA post-dispose call after cache clear
      ]);

      const lookupCalls = calls.filter(
        (call) =>
          new URL(call.url).pathname === `/standalone/sessions/${SESSION_ID}`,
      );
      expect(lookupCalls).toHaveLength(2);
      expect(lookupCalls[0]!.headers['if-none-match']).toBeUndefined();
      expect(lookupCalls[1]!.headers['if-none-match']).toBeUndefined();

      const renameCall = calls.find((call) => call.url.endsWith('/metadata'));
      expect(renameCall?.headers['if-none-match']).toBeUndefined();
    });
  });
});
