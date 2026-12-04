// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DaemonHttpError,
  type RemoteSessionTarget,
} from '@qwen-code/sdk/daemon';

const mockGetHostClient = vi.fn();
const mockReadRemoteConnections = vi.fn<() => string[]>(() => []);
const mockReadWorkspaceHosts = vi.fn<() => Array<{ origin: string }>>(() => []);
const mockGetDaemonToken = vi.fn<(origin?: string) => string | undefined>(
  () => undefined,
);

vi.mock('../config/host-fanout', () => ({
  getHostClient: (...args: unknown[]) => mockGetHostClient(...args),
}));

vi.mock('../config/remote-connections', () => ({
  readRemoteConnections: () => mockReadRemoteConnections(),
}));

vi.mock('../config/workspace-hosts', () => ({
  readWorkspaceHosts: () => mockReadWorkspaceHosts(),
}));

vi.mock('../config/daemon', () => ({
  getDaemonToken: (origin?: string) => mockGetDaemonToken(origin),
  getAllowedDaemonOrigin: (raw: string) => {
    try {
      return new URL(raw).origin;
    } catch {
      return undefined;
    }
  },
}));

import {
  fetchRemoteSessionTranscript,
  resolveRemoteSessionTarget,
  subscribeRemoteSessionEvents,
} from './remote-session-resolver';

const TARGET: RemoteSessionTarget = {
  version: 1,
  kind: 'qwen-agent-session',
  workspaceId: 'ws-b',
  program: 'qwen',
  nativeSessionId: 'sess-123',
  workspaceGeneration: 'gen-abc',
};

describe('resolveRemoteSessionTarget', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    mockGetHostClient.mockReset();
    mockReadRemoteConnections.mockReturnValue([]);
    mockReadWorkspaceHosts.mockReturnValue([]);
    mockGetDaemonToken.mockReset();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('rejects adapter-session targets without issuing network requests', async () => {
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const result = await resolveRemoteSessionTarget(
      { ...TARGET, kind: 'adapter-session', program: 'claude' },
      {
        activeOrigin: 'http://127.0.0.1:8080',
        coversOrigin: () => true,
      },
    );
    expect(result.status).toBe('unsupported_adapter');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('rejects ordinary session targets without issuing network requests', async () => {
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const result = await resolveRemoteSessionTarget(
      { ...TARGET, kind: 'qwen-session' },
      {
        activeOrigin: 'http://127.0.0.1:8080',
        coversOrigin: () => true,
      },
    );
    expect(result.status).toBe('unavailable');
    expect(mockGetHostClient).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('reports csp_blocked when a saved origin is not covered by current CSP', async () => {
    mockReadRemoteConnections.mockReturnValue(['https://host-b.example']);
    mockGetHostClient.mockReturnValue({
      capabilities: async () => ({ workspaces: [] }),
    });

    const result = await resolveRemoteSessionTarget(TARGET, {
      activeOrigin: 'http://127.0.0.1:8080',
      coversOrigin: (origin) => origin === 'http://127.0.0.1:8080',
    });
    expect(result).toEqual({
      status: 'csp_blocked',
      origins: ['https://host-b.example'],
    });
  });

  it('requires explicit selection when multiple saved origins match the same workspace generation', async () => {
    mockReadRemoteConnections.mockReturnValue([
      'http://127.0.0.1:9001',
      'https://host-b.example',
    ]);
    mockGetHostClient.mockImplementation((origin: string) => ({
      capabilities: async () => ({
        workspaces:
          origin === 'http://127.0.0.1:8080'
            ? []
            : [
                {
                  id: 'ws-b',
                  cwd: '/repo',
                  trusted: true,
                  workspaceGeneration: 'gen-abc',
                },
              ],
      }),
    }));

    const ambiguous = await resolveRemoteSessionTarget(TARGET, {
      activeOrigin: 'http://127.0.0.1:8080',
      coversOrigin: () => true,
    });
    expect(ambiguous.status).toBe('ambiguous');
    if (ambiguous.status === 'ambiguous') {
      expect(ambiguous.candidates.map((c) => c.origin)).toEqual([
        'http://127.0.0.1:9001',
        'https://host-b.example',
      ]);
    }

    // Explicit selection uses that origin's own token.
    mockGetDaemonToken.mockImplementation((origin) =>
      origin === 'https://host-b.example' ? 'token-b' : 'token-other',
    );
    const fetchSpy = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        target: TARGET,
        workspaceCwd: '/repo',
        accessMode: 'read-only',
        live: true,
        capabilities: {
          readTranscript: true,
          subscribeEvents: true,
          answerQuestion: false,
          approveTool: false,
          stopTurn: false,
          sendPrompt: false,
        },
      }),
    }));
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const resolved = await resolveRemoteSessionTarget(TARGET, {
      activeOrigin: 'http://127.0.0.1:8080',
      coversOrigin: () => true,
      preferredOrigin: 'https://host-b.example',
    });
    expect(resolved.status).toBe('ready');
    expect(fetchSpy).toHaveBeenCalledWith(
      'https://host-b.example/workspaces/ws-b/remote-sessions/resolve',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          Authorization: 'Bearer token-b',
        }),
      }),
    );
  });
});

describe('fetchRemoteSessionTranscript', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('surfaces the daemon error sentence as the error message', async () => {
    const fetchSpy = vi.fn(async () => ({
      ok: false,
      status: 409,
      json: async () => ({
        error: 'Session is not currently live.',
        code: 'session_not_live',
      }),
    }));
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    let caught: unknown;
    try {
      await fetchRemoteSessionTranscript('http://127.0.0.1:8080', TARGET);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(DaemonHttpError);
    const err = caught as DaemonHttpError;
    expect(err.status).toBe(409);
    expect(err.message).toBe('Session is not currently live.');
    expect((err.body as { code?: string }).code).toBe('session_not_live');
  });
});

describe('subscribeRemoteSessionEvents', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('invokes onClose when the stream ends without a stale frame', async () => {
    const read = vi
      .fn()
      .mockResolvedValueOnce({ done: true, value: undefined });
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      body: { getReader: () => ({ read }) },
    })) as unknown as typeof fetch;

    const onClose = vi.fn();
    const onStale = vi.fn();
    const onError = vi.fn();
    const unsubscribe = subscribeRemoteSessionEvents(
      'https://host.example',
      TARGET,
      { onEvent: vi.fn(), onStale, onError, onClose },
    );

    await vi.waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(onStale).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    unsubscribe();
  });

  it('invokes onStale without onClose or onError when a remote_session_stale frame arrives', async () => {
    const encoder = new TextEncoder();
    const read = vi
      .fn()
      .mockResolvedValueOnce({
        done: false,
        value: encoder.encode(
          'event: remote_session_stale\ndata: {"reason":"generation_changed"}\n\n',
        ),
      })
      .mockResolvedValueOnce({ done: true, value: undefined });
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      body: { getReader: () => ({ read }) },
    })) as unknown as typeof fetch;

    const onClose = vi.fn();
    const onStale = vi.fn();
    const onError = vi.fn();
    const unsubscribe = subscribeRemoteSessionEvents(
      'https://host.example',
      TARGET,
      { onEvent: vi.fn(), onStale, onError, onClose },
    );

    await vi.waitFor(() =>
      expect(onStale).toHaveBeenCalledWith('generation_changed'),
    );
    expect(onClose).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    unsubscribe();
  });

  it('resumes the stream from the transcript watermark', async () => {
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      body: { getReader: () => ({ read: async () => ({ done: true }) }) },
    })) as unknown as typeof fetch;
    const unsubscribe = subscribeRemoteSessionEvents(
      'https://host.example',
      TARGET,
      { onEvent: vi.fn(), onStale: vi.fn(), onError: vi.fn() },
      { lastEventId: 42 },
    );
    await vi.waitFor(() => expect(globalThis.fetch).toHaveBeenCalled());
    const url = String(
      (globalThis.fetch as unknown as { mock: { calls: unknown[][] } }).mock
        .calls[0]?.[0],
    );
    expect(url).toContain('lastEventId=42');
    unsubscribe();
  });

  it('aborts an in-flight read on unsubscribe and suppresses onClose and onError', async () => {
    let capturedSignal: AbortSignal | undefined;
    const read = vi.fn(
      () =>
        new Promise<{ done: boolean; value: Uint8Array | undefined }>(
          (_resolve, reject) => {
            capturedSignal?.addEventListener(
              'abort',
              () => reject(new DOMException('Aborted', 'AbortError')),
              { once: true },
            );
          },
        ),
    );
    globalThis.fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      capturedSignal = init?.signal ?? undefined;
      return {
        ok: true,
        body: { getReader: () => ({ read }) },
      };
    }) as unknown as typeof fetch;

    const onClose = vi.fn();
    const onStale = vi.fn();
    const onError = vi.fn();
    const unsubscribe = subscribeRemoteSessionEvents(
      'https://host.example',
      TARGET,
      { onEvent: vi.fn(), onStale, onError, onClose },
    );

    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
    unsubscribe();
    expect(capturedSignal?.aborted).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(onClose).not.toHaveBeenCalled();
    expect(onStale).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it('routes bridge control frames away from the transcript handler', async () => {
    const encoder = new TextEncoder();
    const read = vi
      .fn()
      .mockResolvedValueOnce({
        done: false,
        value: encoder.encode(
          'data: {"v":1,"type":"client_evicted","data":{"reason":"queue_bytes_overflow"}}\n\n',
        ),
      })
      .mockResolvedValueOnce({ done: true, value: undefined });
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      body: { getReader: () => ({ read }) },
    })) as unknown as typeof fetch;

    const onEvent = vi.fn();
    const onStale = vi.fn();
    const onClose = vi.fn();
    const unsubscribe = subscribeRemoteSessionEvents(
      'https://host.example',
      TARGET,
      { onEvent, onStale, onError: vi.fn(), onClose },
    );

    // An eviction frame is not a transcript record: the panel must go stale
    // (the bus closes the stream right after it) instead of appending it.
    await vi.waitFor(() =>
      expect(onStale).toHaveBeenCalledWith('queue_bytes_overflow'),
    );
    expect(onEvent).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    unsubscribe();
  });

  it('asks for a resync without going stale when the ring dropped frames', async () => {
    const encoder = new TextEncoder();
    const read = vi
      .fn()
      .mockResolvedValueOnce({
        done: false,
        value: encoder.encode(
          'data: {"v":1,"type":"state_resync_required","data":{"reason":"replay_budget_exceeded"}}\n\n',
        ),
      })
      .mockResolvedValueOnce({
        done: false,
        value: encoder.encode(
          'data: {"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"after resync"}}\n\n',
        ),
      })
      .mockResolvedValueOnce({ done: true, value: undefined });
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      body: { getReader: () => ({ read }) },
    })) as unknown as typeof fetch;

    const onEvent = vi.fn();
    const onStale = vi.fn();
    const onResync = vi.fn();
    const unsubscribe = subscribeRemoteSessionEvents(
      'https://host.example',
      TARGET,
      { onEvent, onStale, onError: vi.fn(), onResync },
    );

    await vi.waitFor(() =>
      expect(onResync).toHaveBeenCalledWith('replay_budget_exceeded'),
    );
    // The resync frame itself is not rendered, and the stream stays live: the
    // following delta still reaches onEvent.
    await vi.waitFor(() => expect(onEvent).toHaveBeenCalledTimes(1));
    expect(onEvent.mock.calls[0]?.[0]).toMatchObject({
      sessionUpdate: 'agent_message_chunk',
    });
    expect(onStale).not.toHaveBeenCalled();
    unsubscribe();
  });
});
