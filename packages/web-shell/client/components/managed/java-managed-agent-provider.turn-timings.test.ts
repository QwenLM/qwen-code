import { describe, expect, it, vi } from 'vitest';
import { createJavaManagedAgentProvider } from './java-managed-agent-provider';
import {
  MANAGED_DIAGNOSTICS_IDENTITY_MISMATCH,
  type ManagedDiagnosticToolActivity,
  type ManagedDiagnosticTurnTimingsPage,
} from './managed-agent-provider';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('createJavaManagedAgentProvider diagnostics turn timings & tool phases', () => {
  it('exposes diagnostics.listTurnTimings by default, verifies identity, and forwards turnIds/cursor/limit', async () => {
    const payload: ManagedDiagnosticTurnTimingsPage = {
      schemaVersion: 1,
      sessionId: 'session-1',
      availability: 'available',
      items: [
        {
          turnId: 'turn-1',
          promptId: 'prompt-1',
          phaseTimings: {
            claimWaitMs: 11,
            harnessExecutionMs: 90,
            dispatchAttempts: 1,
          },
          traceId: '0123456789abcdef0123456789abcdef',
        },
      ],
      hasMore: true,
      nextCursor: 'cursor-1',
    };
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(jsonResponse(payload));
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      fetch: fetchImpl,
    });
    expect(provider.diagnostics?.listTurnTimings).toBeTypeOf('function');

    const abort = new AbortController();
    const page = await provider.diagnostics!.listTurnTimings!('session-1', {
      turnIds: ['turn-1'],
      limit: 5,
      signal: abort.signal,
    });
    expect(page).toEqual(payload);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(String(url)).toBe(
      'https://product.example/api/agent/web-shell/v1/session-turn-timings/query',
    );
    expect(JSON.parse(String(init?.body))).toEqual({
      sessionId: 'session-1',
      turnIds: ['turn-1'],
      limit: 5,
    });
    expect(init?.signal).toBe(abort.signal);
  });

  it('rejects turn timings snapshots whose sessionId or schemaVersion mismatches', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({
        schemaVersion: 1,
        sessionId: 'other-session',
        availability: 'not_recorded',
        items: [],
        hasMore: false,
        nextCursor: null,
      }),
    );
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      fetch: fetchImpl,
    });
    await expect(
      provider.diagnostics!.listTurnTimings!('session-1'),
    ).rejects.toThrow(MANAGED_DIAGNOSTICS_IDENTITY_MISMATCH);
  });

  it('omits diagnostics.listTurnTimings when enableTurnTimings is explicitly false', () => {
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      enableTurnTimings: false,
      fetch: vi.fn<typeof fetch>(),
    });
    expect(provider.diagnostics).toBeDefined();
    expect(provider.diagnostics?.listTurnTimings).toBeUndefined();
  });

  it('forwards tool phaseTimings and traceId via diagnostics.listActivity while staying legacy-compatible', async () => {
    const itemWithPhases: ManagedDiagnosticToolActivity = {
      invocationId: 'inv-1',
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
      requestSequence: '1',
      requestedAt: 1000,
      measurements: { executionDurationMs: '450' },
      phaseTimings: { approvalWaitMs: 30, brokerDispatchMs: 10 },
      traceId: null,
    };
    const legacyItem: ManagedDiagnosticToolActivity = {
      invocationId: 'inv-2',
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
      requestSequence: '2',
      requestedAt: 1005,
      measurements: { executionDurationMs: '20' },
    };
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({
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
        items: [itemWithPhases, legacyItem],
        hasMore: false,
        nextCursor: null,
      }),
    );
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      fetch: fetchImpl,
    });
    const page = await provider.diagnostics!.listActivity!('session-1', {
      kind: 'tools',
    });
    expect(page.kind).toBe('tools');
    if (page.kind === 'tools') {
      expect(page.items[0]?.phaseTimings).toEqual({
        approvalWaitMs: 30,
        brokerDispatchMs: 10,
      });
      expect(page.items[0]?.traceId).toBeNull();
      expect(page.items[1]?.phaseTimings).toBeUndefined();
      expect(page.items[1]?.traceId).toBeUndefined();
    }
  });
});
