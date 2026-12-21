import { describe, expect, it, vi } from 'vitest';
import { JavaManagedAgentClient } from './java-managed-agent-client';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('JavaManagedAgentClient turn timings & tool phase timings', () => {
  it('posts session-turn-timings/query with auth headers, credentials, abort signal and optional filters', async () => {
    const responseBody = {
      schemaVersion: 1,
      sessionId: 'session-1',
      availability: 'available',
      items: [
        {
          turnId: 'turn-1',
          promptId: 'prompt-1',
          phaseTimings: {
            claimWaitMs: 22,
            harnessQueueWaitMs: 9,
            harnessExecutionMs: 41,
            environmentProvisionMs: 85,
            dispatchAttempts: 2,
          },
          traceId: '0123456789abcdef0123456789abcdef',
        },
      ],
      hasMore: false,
      nextCursor: null,
    };
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(jsonResponse(responseBody));
    const client = new JavaManagedAgentClient({
      baseUrl: 'https://product.example/gateway',
      getHeaders: () => ({ authorization: 'Bearer tok' }),
      credentials: 'include',
      fetch: fetchImpl,
    });
    const abort = new AbortController();
    const page = await client.listDiagnosticTurnTimings(
      {
        sessionId: 'session-1',
        turnIds: ['turn-1', 'turn-2'],
        limit: 10,
      },
      abort.signal,
    );
    expect(page).toEqual(responseBody);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(String(url)).toBe(
      'https://product.example/gateway/api/agent/web-shell/v1/session-turn-timings/query',
    );
    expect(init?.method).toBe('POST');
    expect(init?.credentials).toBe('include');
    expect(init?.signal).toBe(abort.signal);
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer tok');
    expect(JSON.parse(String(init?.body))).toEqual({
      sessionId: 'session-1',
      turnIds: ['turn-1', 'turn-2'],
      limit: 10,
    });
  });

  it('passes through tool phaseTimings/traceId on new servers and tolerates legacy items without them', async () => {
    const newPage = {
      schemaVersion: 1,
      sessionId: 'session-1',
      scope: 'self',
      availability: 'available',
      readRevision: '1',
      coverageStartSequence: '1',
      coveredThroughSequence: '5',
      startedAt: '2026-12-18T00:00:00Z',
      coverageReasons: [],
      kind: 'tools',
      items: [
        {
          invocationId: 'inv-new',
          assistantMessageId: 'msg-1',
          ordinal: 0,
          toolName: 'run_shell_command',
          functionCallId: 'call-1',
          providerCallId: null,
          executionCallId: 'exec-1',
          taskId: null,
          toolKind: 'hosted',
          serverId: null,
          admission: 'allowed',
          execution: 'success',
          delivery: 'complete',
          capture: 'complete',
          file: null,
          skill: null,
          requestSequence: '2',
          requestedAt: 1000,
          measurements: { executionDurationMs: '200' },
          phaseTimings: {
            approvalWaitMs: 50,
            runtimeWaitMs: 12,
            brokerDispatchMs: 4,
            deliveryMs: 2,
          },
          traceId: '0123456789abcdef0123456789abcdef',
        },
        {
          invocationId: 'inv-legacy',
          assistantMessageId: 'msg-1',
          ordinal: 1,
          toolName: 'read_file',
          functionCallId: 'call-2',
          providerCallId: null,
          executionCallId: null,
          taskId: null,
          toolKind: 'hosted',
          serverId: null,
          admission: 'allowed',
          execution: 'success',
          delivery: 'complete',
          capture: 'complete',
          file: null,
          skill: null,
          requestSequence: '3',
          requestedAt: 1001,
          measurements: { executionDurationMs: '15' },
        },
      ],
      hasMore: false,
      nextCursor: null,
    };
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(jsonResponse(newPage));
    const client = new JavaManagedAgentClient({
      baseUrl: 'https://product.example',
      fetch: fetchImpl,
    });
    const result = await client.listActivity({
      sessionId: 'session-1',
      kind: 'tools',
    });
    expect(result.kind).toBe('tools');
    if (result.kind === 'tools') {
      expect(result.items[0]?.phaseTimings).toEqual({
        approvalWaitMs: 50,
        runtimeWaitMs: 12,
        brokerDispatchMs: 4,
        deliveryMs: 2,
      });
      expect(result.items[0]?.traceId).toBe('0123456789abcdef0123456789abcdef');
      expect(result.items[1]?.phaseTimings).toBeUndefined();
      expect(result.items[1]?.traceId).toBeUndefined();
      expect(result.items[1]?.measurements?.executionDurationMs).toBe('15');
    }
  });
});
