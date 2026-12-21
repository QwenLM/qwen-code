/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mockConnectionState,
  mockDebugLogger,
  mockWithDaemonSpan,
  mockSessionStartSpan,
} from './__tests__/acp-agent-mocks.js';
import {
  mockConfig,
  makeSessionSettings,
  mockArgv,
  capturedAgentFactory,
  type AgentLike,
  setupSessionMocks,
  VALID_SESSION_ID,
  bootInitializedAcpAgent,
  bootAcpAgent,
  makeInnerConfig,
  setMockConfig,
} from './__tests__/acp-agent-fixture.js';
import { describe, it, expect, vi } from 'vitest';
import {
  SESSION_EXECUTION_ENGINE_META_KEY,
  SessionExecutionEngineError,
} from '@qwen-code/qwen-code-core/services/session-execution-engine.js';
import { runAcpAgent } from './acpAgent.js';
import {
  SessionTranscriptReader,
  sessionIdContext,
  type Config,
} from '@qwen-code/qwen-code-core';
import { loadSettings } from '@qwen-code/settings/config/settings.js';
import { loadCliConfig, SessionIdConflictError } from '../config/config.js';
import { AcpFileSystemService } from './service/filesystem.js';
import { Session } from './session/Session.js';
import {
  SERVE_STATUS_EXT_METHODS,
  SERVE_CONTROL_EXT_METHODS,
} from '@qwen-code/acp-bridge/status';

describe('QwenAgent MCP SSE/HTTP support', () => {
  describe('Managed host', () => {
    const managedRuntimeEnvironment = vi.fn();

    async function bootManagedHost() {
      mockConfig.isSessionWriterLeaseEnabled = vi.fn().mockReturnValue(false);
      const agentPromise = runAcpAgent(
        mockConfig,
        makeSessionSettings(),
        mockArgv,
        {
          privateParentCapability: 'managed-host-capability',
          executionEngine: 'managed',
          managedRuntimeEnvironment,
        },
      );
      await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
      const agent = capturedAgentFactory!({
        get closed() {
          return mockConnectionState.promise;
        },
      }) as AgentLike;
      await agent.initialize({
        clientCapabilities: {},
        _meta: {
          'qwen-code/private-parent-capability': 'managed-host-capability',
        },
      });
      return { agent, agentPromise };
    }

    it('creates Managed sessions under the writer lease and returns their receipt', async () => {
      await setupSessionMocks('managed-host-session');
      const { agent, agentPromise } = await bootManagedHost();
      try {
        const response = (await agent.newSession({
          cwd: '/tmp',
          mcpServers: [],
          _meta: { [SESSION_EXECUTION_ENGINE_META_KEY]: 'managed' },
        })) as { _meta?: Record<string, unknown> };

        const [settings, , , , , , , , , hostPolicy] =
          vi.mocked(loadCliConfig).mock.calls[0]!;
        expect(hostPolicy?.executionEngine).toBe('managed');
        expect(hostPolicy?.workflowAncestorTrustProvider).toBeUndefined();
        // Its tools execute in the session's Runtime worker.
        expect(hostPolicy?.managedRuntimeEnvironment).toBe(
          managedRuntimeEnvironment,
        );
        expect(settings?.experimental?.sessionWriterLease).toBe(true);
        expect(response._meta).toEqual({
          [SESSION_EXECUTION_ENGINE_META_KEY]: 'managed',
        });
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    });

    it.each([
      ['new', undefined],
      ['new', 'legacy'],
      ['load', undefined],
      ['load', 'legacy'],
      ['resume', undefined],
      ['resume', 'legacy'],
    ] as const)(
      '%s refuses the %s engine before creating a Config',
      async (action, engine) => {
        await setupSessionMocks('managed-host-refusal');
        const { agent, agentPromise } = await bootManagedHost();
        const params = {
          cwd: '/tmp',
          sessionId: 'persisted-1',
          mcpServers: [],
          ...(engine
            ? { _meta: { [SESSION_EXECUTION_ENGINE_META_KEY]: engine } }
            : {}),
        };
        try {
          await expect(
            action === 'new'
              ? agent.newSession(params)
              : action === 'load'
                ? agent.loadSession(params)
                : agent.resumeSession(params),
          ).rejects.toMatchObject({
            code: -32024,
            message: 'This ACP host only executes managed sessions.',
            data: { errorKind: 'session_execution_engine_unavailable' },
          });
          expect(loadCliConfig).not.toHaveBeenCalled();
        } finally {
          mockConnectionState.resolve();
          await agentPromise;
        }
      },
    );

    it('refuses a Managed session its Config cannot record', async () => {
      const innerConfig = await setupSessionMocks('managed-host-unrecorded');
      innerConfig.initialize = vi
        .fn()
        .mockRejectedValue(
          new SessionExecutionEngineError(
            'managed-host-unrecorded',
            'managed execution requires chat recording and a writer lease',
          ),
        );
      const { agent, agentPromise } = await bootManagedHost();
      try {
        const refusal = agent.newSession({
          cwd: '/tmp',
          mcpServers: [],
          _meta: { [SESSION_EXECUTION_ENGINE_META_KEY]: 'managed' },
        });
        await expect(refusal).rejects.toMatchObject({ code: -32024 });
        // Only a caller-supplied id is attached.
        await expect(refusal).rejects.toHaveProperty('data', {
          errorKind: 'session_execution_engine_unavailable',
        });
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    });

    it.each([
      ['stops', true],
      ['fails to stop', false],
    ])(
      "finishes a closed session's log after its Runtime %s",
      async (_label, stops) => {
        const innerConfig = await setupSessionMocks('managed-host-close');
        const order: string[] = [];
        Object.assign(innerConfig, {
          // A slow stop: finishing the log must wait for it, and a stop that
          // fails still lets the log finish.
          closeManagedRuntime: vi.fn(async () => {
            await new Promise((resolve) => setTimeout(resolve, 50));
            order.push('runtime');
            if (!stops) throw new Error('process groups survived');
          }),
        });
        vi.mocked(
          innerConfig.getChatRecordingService().finalize,
        ).mockImplementation(() => {
          order.push('finalize');
        });
        const { agent, agentPromise } = await bootManagedHost();
        try {
          await agent.newSession({
            cwd: '/tmp',
            mcpServers: [],
            _meta: { [SESSION_EXECUTION_ENGINE_META_KEY]: 'managed' },
          });
          await agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionClose, {
            sessionId: 'managed-host-close',
          });
          expect(order.slice(0, 2)).toEqual(['runtime', 'finalize']);
          // A stop that failed is on record.
          const logged = mockDebugLogger.error.mock.calls.filter(
            ([message]) =>
              message ===
              'Session managed-host-close Managed Runtime worker shutdown error:',
          );
          expect(logged).toEqual(
            stops
              ? []
              : [[expect.any(String), new Error('process groups survived')]],
          );
        } finally {
          mockConnectionState.resolve();
          await agentPromise;
        }
      },
    );

    it('does not start without a private parent', async () => {
      await expect(
        runAcpAgent(mockConfig, makeSessionSettings(), mockArgv, {
          executionEngine: 'managed',
        }),
      ).rejects.toThrow(
        'A Managed ACP host is available only to a private managed ACP parent.',
      );
    });

    it('quarantines new Managed sessions until the unproven stop is proven', async () => {
      await setupSessionMocks('managed-host-quarantine');
      const { agent, agentPromise } = await bootManagedHost();
      try {
        await agent.newSession({
          cwd: '/tmp',
          mcpServers: [],
          _meta: { [SESSION_EXECUTION_ENGINE_META_KEY]: 'managed' },
        });
        // The session's Config carries the host's quarantine sink.
        const hostPolicy = vi.mocked(loadCliConfig).mock.calls[0]![9];
        expect(hostPolicy?.onManagedEngineQuarantine).toBeDefined();

        const reason = new Error('the worker stop could not be proven');
        hostPolicy!.onManagedEngineQuarantine!(true, reason);
        // A session already open still closes while the engine is
        // quarantined: close governs no admission.
        await agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionClose, {
          sessionId: 'managed-host-quarantine',
        });
        await expect(
          agent.newSession({
            cwd: '/tmp',
            mcpServers: [],
            _meta: { [SESSION_EXECUTION_ENGINE_META_KEY]: 'managed' },
          }),
        ).rejects.toMatchObject({
          code: -32024,
          message: expect.stringContaining('quarantined'),
          data: { errorKind: 'managed_engine_quarantined' },
        });
        // A second reason piles on: admission stays refused.
        const second = new Error('another ledger survived');
        hostPolicy!.onManagedEngineQuarantine!(true, second);
        await expect(
          agent.newSession({
            cwd: '/tmp',
            mcpServers: [],
            _meta: { [SESSION_EXECUTION_ENGINE_META_KEY]: 'managed' },
          }),
        ).rejects.toMatchObject({
          code: -32024,
          data: { errorKind: 'managed_engine_quarantined' },
        });
        expect(loadCliConfig).toHaveBeenCalledTimes(1);

        // Proving one stop lifts only its reason; the other still holds.
        hostPolicy!.onManagedEngineQuarantine!(false, second);
        await expect(
          agent.newSession({
            cwd: '/tmp',
            mcpServers: [],
            _meta: { [SESSION_EXECUTION_ENGINE_META_KEY]: 'managed' },
          }),
        ).rejects.toMatchObject({ code: -32024 });
        // Proving the last one reopens admission.
        hostPolicy!.onManagedEngineQuarantine!(false, reason);
        await agent.newSession({
          cwd: '/tmp',
          mcpServers: [],
          _meta: { [SESSION_EXECUTION_ENGINE_META_KEY]: 'managed' },
        });
        expect(loadCliConfig).toHaveBeenCalledTimes(2);
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    });

    it('refuses with a client-safe quarantine summary, not the sweep paths', async () => {
      await setupSessionMocks('managed-host-quarantine-summary');
      const { agent, agentPromise } = await bootManagedHost();
      try {
        await agent.newSession({
          cwd: '/tmp',
          mcpServers: [],
          _meta: { [SESSION_EXECUTION_ENGINE_META_KEY]: 'managed' },
        });
        const hostPolicy = vi.mocked(loadCliConfig).mock.calls[0]![9];
        // The sweep's own error carries the absolute ledger path and the
        // live pgids; neither belongs on the daemon's client-visible error.
        // (A structural stand-in for LedgerSweepUnprovenError: the
        // acp-integration boundary forbids importing serve/ internals.)
        hostPolicy!.onManagedEngineQuarantine!(
          true,
          Object.assign(
            new Error(
              'The Managed Runtime ledger /tmp/x/managed-runtime/a.json names 1 process group(s) that could not be proven stopped: 4123.',
            ),
            {
              workFile: '/tmp/x/managed-runtime/a.json',
              remaining: [4123],
            },
          ),
        );
        await expect(
          agent.newSession({
            cwd: '/tmp',
            mcpServers: [],
            _meta: { [SESSION_EXECUTION_ENGINE_META_KEY]: 'managed' },
          }),
        ).rejects.toMatchObject({
          code: -32024,
          message: expect.stringContaining('a.json'),
          data: { errorKind: 'managed_engine_quarantined' },
        });
        const refused = await agent
          .newSession({
            cwd: '/tmp',
            mcpServers: [],
            _meta: { [SESSION_EXECUTION_ENGINE_META_KEY]: 'managed' },
          })
          .catch((error: unknown) => error);
        expect((refused as Error).message).toContain('1 process group(s)');
        expect((refused as Error).message).not.toContain('/tmp/x');
        expect((refused as Error).message).not.toContain('4123');
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    });

    it('quarantines no read: the transcript replay gate carries no admission', async () => {
      await setupSessionMocks('managed-host-quarantine-transcript');
      const { agent, agentPromise } = await bootManagedHost();
      try {
        await agent.newSession({
          cwd: '/tmp',
          mcpServers: [],
          _meta: { [SESSION_EXECUTION_ENGINE_META_KEY]: 'managed' },
        });
        const hostPolicy = vi.mocked(loadCliConfig).mock.calls[0]![9];
        const readPage = vi.fn().mockResolvedValue({
          sessionId: VALID_SESSION_ID,
          records: [{ uuid: 'u1' }],
          hasMore: false,
          gaps: [],
          startTime: 'start',
          lastUpdated: 'end',
        });
        vi.mocked(SessionTranscriptReader).mockImplementation(
          () =>
            ({
              readPage,
            }) as unknown as InstanceType<typeof SessionTranscriptReader>,
        );
        hostPolicy!.onManagedEngineQuarantine!(
          true,
          new Error('the worker stop could not be proven'),
        );
        // The transcript read carries no admission, so the quarantined
        // engine may not refuse it.
        const result = await agent.extMethod(
          SERVE_STATUS_EXT_METHODS.sessionTranscript,
          { sessionId: VALID_SESSION_ID },
        );
        expect(result).toMatchObject({ hasMore: false });
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    });

    it('names the count when more than one stop stays unproven', async () => {
      await setupSessionMocks('managed-host-quarantine-count');
      const { agent, agentPromise } = await bootManagedHost();
      try {
        await agent.newSession({
          cwd: '/tmp',
          mcpServers: [],
          _meta: { [SESSION_EXECUTION_ENGINE_META_KEY]: 'managed' },
        });
        const hostPolicy = vi.mocked(loadCliConfig).mock.calls[0]![9];
        hostPolicy!.onManagedEngineQuarantine!(
          true,
          Object.assign(new Error('a: stop unproven'), {
            workFile: '/tmp/x/managed-runtime/a.json',
            remaining: [4123],
          }),
        );
        hostPolicy!.onManagedEngineQuarantine!(
          true,
          Object.assign(new Error('b: stop unproven'), {
            workFile: '/tmp/x/managed-runtime/b.json',
            remaining: [4124],
          }),
        );
        await expect(
          agent.newSession({
            cwd: '/tmp',
            mcpServers: [],
            _meta: { [SESSION_EXECUTION_ENGINE_META_KEY]: 'managed' },
          }),
        ).rejects.toMatchObject({
          code: -32024,
          message: expect.stringContaining('1 more reason(s)'),
          data: { errorKind: 'managed_engine_quarantined' },
        });
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    });

    it('reports a shapeless sweep failure as a failure of the sweep, not of a ledger', async () => {
      await setupSessionMocks('managed-host-quarantine-shapeless');
      const { agent, agentPromise } = await bootManagedHost();
      try {
        await agent.newSession({
          cwd: '/tmp',
          mcpServers: [],
          _meta: { [SESSION_EXECUTION_ENGINE_META_KEY]: 'managed' },
        });
        const hostPolicy = vi.mocked(loadCliConfig).mock.calls[0]![9];
        hostPolicy!.onManagedEngineQuarantine!(
          true,
          new Error('a directory of Runtime ledgers could not be listed'),
        );
        await expect(
          agent.newSession({
            cwd: '/tmp',
            mcpServers: [],
            _meta: { [SESSION_EXECUTION_ENGINE_META_KEY]: 'managed' },
          }),
        ).rejects.toMatchObject({
          code: -32024,
          message: expect.stringContaining(
            'a sweep of its Runtime ledgers did not prove the stop',
          ),
          data: { errorKind: 'managed_engine_quarantined' },
        });
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    });

    it('summarizes an aggregated quarantine reason, skipping entries it cannot read', async () => {
      await setupSessionMocks('managed-host-quarantine-summary-aggregate');
      const { agent, agentPromise } = await bootManagedHost();
      try {
        await agent.newSession({
          cwd: '/tmp',
          mcpServers: [],
          _meta: { [SESSION_EXECUTION_ENGINE_META_KEY]: 'managed' },
        });
        const hostPolicy = vi.mocked(loadCliConfig).mock.calls[0]![9];
        // The startup sweep aggregates one failure per ledger; an entry
        // without a `remaining` list — a retired ledger's — is skipped.
        // The summary names each identified ledger by basename and never
        // leaks an absolute path or a pgid.
        hostPolicy!.onManagedEngineQuarantine!(
          true,
          new AggregateError(
            [
              Object.assign(new Error('unproven a'), {
                workFile: '/tmp/x/managed-runtime/a.json',
                remaining: [4123],
              }),
              Object.assign(new Error('unproven b'), {
                workFile: '/tmp/x/managed-runtime/b.json',
                remaining: [4124, 4125],
              }),
              Object.assign(new Error('retired c'), {
                workFile: '/tmp/x/managed-runtime/c.json',
              }),
            ],
            'The Managed Runtime ledgers could not be fully swept',
          ),
        );
        const refused = await agent
          .newSession({
            cwd: '/tmp',
            mcpServers: [],
            _meta: { [SESSION_EXECUTION_ENGINE_META_KEY]: 'managed' },
          })
          .catch((error: unknown) => error);
        expect((refused as Error).message).toContain(
          'a.json: 1 process group(s)',
        );
        expect((refused as Error).message).toContain(
          'b.json: 2 process group(s)',
        );
        expect((refused as Error).message).not.toContain('/tmp/x');
        expect((refused as Error).message).not.toContain('4123');
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    });

    it('keeps the named entries when one ledger in the aggregate is unreadable', async () => {
      await setupSessionMocks('managed-host-quarantine-summary-mixed');
      const { agent, agentPromise } = await bootManagedHost();
      try {
        await agent.newSession({
          cwd: '/tmp',
          mcpServers: [],
          _meta: { [SESSION_EXECUTION_ENGINE_META_KEY]: 'managed' },
        });
        const hostPolicy = vi.mocked(loadCliConfig).mock.calls[0]![9];
        // A transient-unreadable ledger throws with an empty remaining; the
        // names and counts of every OTHER ledger the same sweep identified
        // must survive beside the unreadable clause.
        hostPolicy!.onManagedEngineQuarantine!(
          true,
          new AggregateError(
            [
              Object.assign(new Error('cannot be read'), {
                workFile: '/tmp/x/managed-runtime/a.json',
                remaining: [],
              }),
              Object.assign(new Error('unproven b'), {
                workFile: '/tmp/x/managed-runtime/b.json',
                remaining: [4124],
              }),
            ],
            'The Managed Runtime ledgers could not be fully swept',
          ),
        );
        const refused = await agent
          .newSession({
            cwd: '/tmp',
            mcpServers: [],
            _meta: { [SESSION_EXECUTION_ENGINE_META_KEY]: 'managed' },
          })
          .catch((error: unknown) => error);
        expect((refused as Error).message).toContain(
          'b.json: 1 process group(s)',
        );
        expect((refused as Error).message).toContain(
          'a ledger it could not read',
        );
        expect((refused as Error).message).not.toContain('/tmp/x');
        expect((refused as Error).message).not.toContain('4124');
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    });

    it('names an unreadable ledger by what the client may inspect', async () => {
      await setupSessionMocks('managed-host-quarantine-summary-unreadable');
      const { agent, agentPromise } = await bootManagedHost();
      try {
        await agent.newSession({
          cwd: '/tmp',
          mcpServers: [],
          _meta: { [SESSION_EXECUTION_ENGINE_META_KEY]: 'managed' },
        });
        const hostPolicy = vi.mocked(loadCliConfig).mock.calls[0]![9];
        // Both unreadable shapes — a transient read failure and bytes that
        // are not a ledger — arrive with an empty remaining list: the
        // refusal must say the ledger could not be read, never report
        // 'ghost.json: 0 process group(s)' as if nothing were owed.
        hostPolicy!.onManagedEngineQuarantine!(
          true,
          Object.assign(new Error('cannot be read'), {
            workFile: '/tmp/x/managed-runtime/ghost.json',
            remaining: [],
          }),
        );
        const refused = await agent
          .newSession({
            cwd: '/tmp',
            mcpServers: [],
            _meta: { [SESSION_EXECUTION_ENGINE_META_KEY]: 'managed' },
          })
          .catch((error: unknown) => error);
        expect((refused as Error).message).toContain(
          'a ledger it could not read held the unproven stop',
        );
        expect((refused as Error).message).not.toContain('/tmp/x');
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    });
  });

  it.each([false, true])(
    'enables snapshot storage only for a trusted managed parent (%s)',
    async (managed) => {
      const innerConfig = await setupSessionMocks('snapshot-session');
      const { agent, agentPromise } = await bootInitializedAcpAgent(
        makeSessionSettings(),
        managed ? 'snapshot-parent' : undefined,
      );
      try {
        await agent.newSession({ cwd: '/tmp', mcpServers: [] });
        expect(innerConfig.setArtifactSnapshotsEnabled).toHaveBeenCalledWith(
          managed,
        );
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it('generates and binds a sessionId before loading a new Config', async () => {
    const innerConfig = await setupSessionMocks('generated-session');
    let configLoadSessionContext: string | undefined;
    vi.mocked(loadCliConfig).mockImplementation(async () => {
      configLoadSessionContext = sessionIdContext.getStore();
      return innerConfig as unknown as Config;
    });
    const { agent, agentPromise } = await bootAcpAgent();

    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    const argv = vi.mocked(loadCliConfig).mock.calls[0]![1];
    expect(argv.sessionId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    // A daemon-generated fresh UUID must skip the caller-id occupancy check
    // (readdir cost + fail-closed policy don't apply to it).
    expect(argv.sessionIdGenerated).toBe(true);
    expect(configLoadSessionContext).toBe(argv.sessionId);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('rejects invalid sessionId meta before settings access without closing the child', async () => {
    await setupSessionMocks('meta-session');
    const { agent, agentPromise } = await bootAcpAgent();
    vi.mocked(loadSettings).mockClear();

    await expect(
      agent.newSession({
        cwd: '/tmp',
        mcpServers: [],
        _meta: { 'qwen-code/sessionId': '../../escape' },
      }),
    ).rejects.toMatchObject({
      code: -32602,
      data: { errorKind: 'invalid_session_id', httpStatus: 400 },
    });
    expect(loadSettings).not.toHaveBeenCalled();
    expect(loadCliConfig).not.toHaveBeenCalled();

    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    expect(loadCliConfig).toHaveBeenCalledTimes(1);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('rejects a concurrent duplicate requested sessionId without closing the child', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440001';
    const innerConfig = await setupSessionMocks(sessionId);
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    vi.mocked(loadCliConfig)
      .mockImplementationOnce(async () => {
        await firstGate;
        return innerConfig as unknown as Config;
      })
      .mockResolvedValue(innerConfig as unknown as Config);
    const { agent, agentPromise } = await bootAcpAgent();
    const request = {
      cwd: '/tmp',
      mcpServers: [],
      _meta: { 'qwen-code/sessionId': sessionId },
    };

    const first = agent.newSession(request);
    await vi.waitFor(() => expect(loadCliConfig).toHaveBeenCalledOnce());
    await expect(agent.newSession(request)).rejects.toMatchObject({
      code: -32602,
      data: { errorKind: 'session_id_conflict', sessionId },
    });
    expect(loadCliConfig).toHaveBeenCalledOnce();

    releaseFirst();
    await expect(first).resolves.toMatchObject({ sessionId });
    await setupSessionMocks('550e8400-e29b-41d4-a716-446655440002');
    await expect(
      agent.newSession({ cwd: '/tmp', mcpServers: [] }),
    ).resolves.toMatchObject({
      sessionId: '550e8400-e29b-41d4-a716-446655440002',
    });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('maps a duplicate sessionId conflict to a RequestError instead of crashing the child', async () => {
    const conflict = new SessionIdConflictError(
      '550e8400-e29b-41d4-a716-446655440000',
      'Error: Session Id 550e8400-e29b-41d4-a716-446655440000 already exists (active or archived). Delete or unarchive it first.',
    );
    vi.mocked(loadCliConfig).mockRejectedValue(conflict);
    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;

    await expect(
      agent.newSession({ cwd: '/tmp', mcpServers: [] }),
    ).rejects.toMatchObject({
      code: -32602,
      data: {
        errorKind: 'session_id_conflict',
        sessionId: '550e8400-e29b-41d4-a716-446655440000',
      },
    });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('maps a session another engine owns to -32024 on a Legacy host', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440003';
    const innerConfig = await setupSessionMocks(sessionId);
    innerConfig.initialize = vi
      .fn()
      .mockRejectedValue(
        new SessionExecutionEngineError(
          sessionId,
          'belongs to managed, cannot execute with legacy',
        ),
      );
    const { agent, agentPromise } = await bootAcpAgent();
    try {
      const refusal = agent.newSession({
        cwd: '/tmp',
        mcpServers: [],
        _meta: { 'qwen-code/sessionId': sessionId },
      });
      await expect(refusal).rejects.toMatchObject({ code: -32024 });
      await expect(refusal).rejects.toHaveProperty('data', {
        errorKind: 'session_execution_engine_unavailable',
        sessionId,
      });
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('creates a session when OpenTelemetry is disabled', async () => {
    mockWithDaemonSpan.mockImplementationOnce(
      async (_name, _attributes, fn) => await fn(undefined),
    );
    const innerConfig = makeInnerConfig();
    vi.mocked(loadCliConfig).mockResolvedValue(
      innerConfig as unknown as Config,
    );
    vi.mocked(Session).mockImplementation(
      (sessionId: string) =>
        ({
          getDefaultReasoningConfig: vi.fn(),
          getId: vi.fn().mockReturnValue(sessionId),
          shouldHintAskUserQuestionRestore: vi.fn().mockReturnValue(false),
          sendAvailableCommandsUpdate: vi.fn().mockResolvedValue(undefined),
          replayHistory: vi.fn().mockResolvedValue(undefined),
          installMods: vi.fn(),
          startCronScheduler: vi.fn(),
          dispose: vi.fn(),
          takeQueuedPeerDeliveries: () => [],
        }) as unknown as InstanceType<typeof Session>,
    );

    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;

    try {
      await expect(
        agent.newSession({ cwd: '/tmp', mcpServers: [] }),
      ).resolves.toMatchObject({ sessionId: 'test-session-id' });
      expect(mockSessionStartSpan.setAttribute).not.toHaveBeenCalled();
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('records the failed newSession stage without changing the error', async () => {
    const configError = new Error('config failed');
    vi.mocked(loadCliConfig).mockRejectedValue(configError);
    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;

    await expect(
      agent.newSession({ cwd: '/tmp', mcpServers: [] }),
    ).rejects.toBe(configError);
    expect(mockSessionStartSpan.setAttribute).toHaveBeenCalledWith(
      'qwen-code.daemon.session_start.failed_stage',
      'config_setup',
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('records a failed synchronous newSession stage', async () => {
    const fileSystemError = new Error('file system setup failed');
    vi.mocked(AcpFileSystemService).mockImplementationOnce(() => {
      throw fileSystemError;
    });
    const innerConfig = {
      ...makeInnerConfig(),
      storage: {
        getProjectRoot: vi.fn().mockReturnValue('/tmp'),
        getProjectTempDir: vi.fn().mockReturnValue('/tmp/project'),
        getProjectDir: vi.fn().mockReturnValue('/tmp'),
        getWorkflowRunsDir: vi.fn().mockReturnValue('/tmp/workflows'),
        getUserSkillsDirs: vi.fn().mockReturnValue([]),
      },
    };
    vi.mocked(loadCliConfig).mockResolvedValue(
      innerConfig as unknown as Config,
    );
    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;
    await agent.initialize({
      clientCapabilities: {
        fs: { readTextFile: true, writeTextFile: true },
      },
    });

    try {
      await expect(
        agent.newSession({ cwd: '/tmp', mcpServers: [] }),
      ).rejects.toBe(fileSystemError);
      expect(mockSessionStartSpan.setAttribute).toHaveBeenCalledWith(
        'qwen-code.daemon.session_start.failed_stage',
        'file_system_setup',
      );
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('does not return discontinued qwen-oauth as the only ACP auth option', async () => {
    const innerConfig = makeInnerConfig();
    vi.mocked(innerConfig.getModelsConfig).mockReturnValue({
      getCurrentAuthType: vi.fn().mockReturnValue('qwen-oauth'),
    } as unknown as ReturnType<Config['getModelsConfig']>);
    vi.mocked(innerConfig.refreshAuth).mockRejectedValue(
      new Error('qwen-oauth token expired'),
    );
    vi.mocked(loadSettings).mockReturnValue(makeSessionSettings());
    vi.mocked(loadCliConfig).mockResolvedValue(
      innerConfig as unknown as Config,
    );

    vi.mocked(Session).mockImplementation(
      () =>
        ({
          getDefaultReasoningConfig: vi.fn(),
          getId: vi.fn().mockReturnValue('test-session-id'),
          shouldHintAskUserQuestionRestore: vi.fn().mockReturnValue(false),
          getConfig: vi.fn().mockReturnValue(innerConfig),
          sendAvailableCommandsUpdate: vi.fn().mockResolvedValue(undefined),
          replayHistory: vi.fn().mockResolvedValue(undefined),
          installMods: vi.fn(),
          startCronScheduler: vi.fn(),
        }) as unknown as InstanceType<typeof Session>,
    );

    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;

    await expect(
      agent.newSession({ cwd: '/tmp', mcpServers: [] }),
    ).rejects.toMatchObject({
      authMethods: [
        expect.objectContaining({
          id: 'openai',
        }),
      ],
    });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('getAccountInfo sanitizes credentials from baseUrl', async () => {
    setMockConfig({
      ...mockConfig,
      getAuthType: vi.fn().mockReturnValue('openai'),
      getContentGeneratorConfig: vi.fn().mockReturnValue({
        authType: 'openai',
        model: 'qwen-plus',
        baseUrl: 'https://user:sk-secret@api.example.com/v1',
        apiKeyEnvKey: 'OPENAI_API_KEY',
      }),
    } as unknown as Config);
    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;

    const accountInfo = await agent.extMethod('getAccountInfo', {});

    expect(accountInfo).toEqual({
      authType: 'openai',
      model: 'qwen-plus',
      baseUrl: 'https://api.example.com/v1',
      apiKeyEnvKey: 'OPENAI_API_KEY',
    });
    expect(JSON.stringify(accountInfo)).not.toContain('sk-secret');

    mockConnectionState.resolve();
    await agentPromise;
  });
});
