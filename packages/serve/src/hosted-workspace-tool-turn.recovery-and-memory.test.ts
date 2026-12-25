/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Part } from '@google/genai';
import { expect, it, vi } from 'vitest';
import { type ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import {
  assertManagedSessionDurableRef,
  type ManagedSessionDurableRef,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import type { ToolResultEnvelope } from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-result.js';
import type { ToolCallRequestInfo } from '@qwen-code/qwen-code-core/core/turn.js';
import { type ManagedMemoryQuery } from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import type { HostedHookSession } from './hosted-hook-session.js';
import { HookEventName } from '@qwen-code/qwen-code-core/hooks/types.js';
import { HostedWorkspaceBrokerRejection } from './hosted-workspace-broker.js';
import {
  HostedWorkspaceToolTurn,
  HostedToolRecoveryRequiredError,
} from './hosted-workspace-tool-turn.js';
import {
  resolveHostedAction,
  readHostedActionOptions,
  type HostedApprovalMode,
  type HostedApprovalWaiters,
} from './hosted-tool-approval.js';
import * as stdio from './support/utils/stdioHelpers.js';
import {
  HostedMemorySession,
  HOSTED_MEMORY_TOOLS,
  findHostedMemoryResults,
} from './hosted-memory-session.js';
import { readHostedApprovalContinuation } from './hosted-approval-continuation.js';
import * as hostedPlan from './hosted-plan-mode.js';
import {
  enableManagedExecutionDiagnostics,
  parseManagedExecutionEvidence,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-execution-diagnostics.js';
import {
  calls,
  parts,
  answer,
  replaceWith,
  monitorCall,
  backgroundCall,
  setupHostedWorkspaceToolTurnFixture,
  type HostedBrokerMock,
  type HostedCommit,
  type HostedHarness,
  type HostedMessageFitsInline,
} from './__tests__/hosted-workspace-tool-turn-fixture.js';

const broker = vi.hoisted(() => {
  // Data properties, which the get trap below must not fabricate as mocks.
  const fns: Record<string, unknown> = {
    capabilityDigest: '',
    runtimeSessionId: undefined,
  };
  return new Proxy(fns, {
    get: (t, k: string) => (k in t ? t[k] : (t[k] = vi.fn())),
  }) as unknown as HostedBrokerMock;
});
const enablement = vi.hoisted(() => ({ childRun: true, monitorRun: true }));
vi.mock('./hosted-workspace-broker.js', async (importOriginal) =>
  (
    await import('./__tests__/hosted-workspace-tool-turn-mocks.js')
  ).mockHostedWorkspaceBroker(importOriginal, broker),
);
vi.mock(
  '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js',
  async (importOriginal) =>
    (
      await import('./__tests__/hosted-workspace-tool-turn-mocks.js')
    ).mockManagedSessionRecords(importOriginal, enablement),
);

let root: string;
let session: ManagedSession;
let harness: HostedHarness;
let turn: HostedWorkspaceToolTurn;
let commit: HostedCommit;
let waiters: HostedApprovalWaiters;
let expectWritesStopped: boolean;
const messageFitsInline = vi.fn<HostedMessageFitsInline>(() => true);
const {
  createTurn,
  actionIds,
  requested,
  hookSession,
  backgroundTurnRig,
  monitorTurnRig,
} = setupHostedWorkspaceToolTurnFixture(
  broker,
  enablement,
  () => ({
    root,
    session,
    harness,
    turn,
    commit,
    waiters,
    expectWritesStopped,
  }),
  (s) =>
    ({ root, session, harness, turn, commit, waiters, expectWritesStopped } =
      s),
  messageFitsInline,
);

it('keeps an in-flight dispatch blocked when cancellation fails before process admission', async () => {
  const { call, parts } = backgroundCall();
  const rig = backgroundTurnRig(
    { executionStatus: 'success', responseParts: [], capture: null },
    { publicationMissing: true },
  );
  turn = rig.turn;
  broker.executeV3.mockRejectedValueOnce(
    new HostedWorkspaceBrokerRejection(503, 'store_unavailable'),
  );
  broker.cancel.mockRejectedValueOnce(
    new HostedWorkspaceBrokerRejection(503, 'store_unavailable'),
  );
  broker.backgroundProcessStatus.mockResolvedValue(undefined);

  await expect(
    turn.execute([call], parts, 'model', new AbortController().signal),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);

  expect(broker.backgroundProcessStatus).not.toHaveBeenCalled();
  expect(rig.orchestrator.calls.map(([name]) => name)).toEqual([
    'admit',
    'dispatchStarted',
  ]);
});

it.each(['present', 'unavailable'] as const)(
  'keeps an in-turn dispatch blocked when its process proof is %s',
  async (proof) => {
    const stderr = vi
      .spyOn(stdio, 'writeStderrLineSafe')
      .mockImplementation(() => {});
    const { call, parts } = backgroundCall();
    const rig = backgroundTurnRig(
      { executionStatus: 'success', responseParts: [], capture: null },
      { reserveRefused: true, publicationMissing: true },
    );
    turn = rig.turn;
    if (proof === 'present')
      broker.backgroundProcessStatus.mockResolvedValue({ state: 'executing' });
    else
      broker.backgroundProcessStatus.mockRejectedValue(
        new HostedWorkspaceBrokerRejection(503, 'store_unavailable'),
      );
    await expect(
      turn.execute([call], parts, 'model', new AbortController().signal),
    ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);

    expect(rig.orchestrator.calls.map(([name]) => name)).toEqual([
      'admit',
      'dispatchStarted',
    ]);
    expect(stderr).toHaveBeenCalledWith(
      proof === 'present'
        ? 'qwen serve: Background process absence could not be confirmed for shell-execution (ambiguous_state (executing)).'
        : 'qwen serve: Background process absence could not be confirmed for shell-execution (probe_rejected (status 503, code store_unavailable)).',
    );
    stderr.mockRestore();
  },
);

it('settles the admitted child run when executeV3 fails without the proven 409', async () => {
  // R3-24: dispatch_started is durable and the v3 start then fails with
  // anything but the execution-unknown 409 — the turn refuses recovery,
  // and the admitted record settles under the same close_not_started
  // proof instead of reporting running forever.
  const { call, parts } = backgroundCall();
  const unreached: ToolResultEnvelope = {
    executionStatus: 'success',
    responseParts: [{ text: 'unreached' }],
    capture: {
      captureStatus: 'detached',
      captureReason: null,
      manifest: null,
      previewTruncated: false,
      deliveryStatus: 'pending',
    },
  };
  const rig = backgroundTurnRig(unreached);
  turn = rig.turn;
  broker.executeV3.mockRejectedValueOnce(
    new HostedWorkspaceBrokerRejection(500, 'runtime_internal_error'),
  );
  await expect(
    turn.execute([call], parts, 'model', new AbortController().signal),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);

  expect(rig.orchestrator.calls.map(([name]) => name)).toEqual([
    'admit',
    'dispatchStarted',
    'settleFailed',
  ]);
  expect(rig.orchestrator.calls.at(-1)?.[1]).toEqual({
    id: 'shell-execution',
    params: { stopReason: 'start_failed', started: false },
  });
  expect(rig.order).toEqual(['assistant', 'reserve', 'close_not_started']);
});

it('settles the admitted monitor run on the same unstarted recovery proof', async () => {
  // R3-23 monitor half: the monitor_run record admitted at dispatch time
  // faces the same refusal windows and must settle under the same proof.
  const { call, parts } = monitorCall();
  const unreached: ToolResultEnvelope = {
    executionStatus: 'success',
    responseParts: [{ text: 'unreached' }],
    capture: {
      captureStatus: 'detached',
      captureReason: null,
      manifest: null,
      previewTruncated: false,
      deliveryStatus: 'pending',
    },
  };
  const rig = monitorTurnRig(unreached, { reserveRefused: true });
  turn = rig.turn;
  await expect(
    turn.execute([call], parts, 'model', new AbortController().signal),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);

  expect(rig.monitors.calls.map(([name]) => name)).toEqual([
    'admit',
    'dispatchStarted',
    'settleFailed',
  ]);
  expect(rig.monitors.calls.at(-1)?.[1]).toEqual({
    id: 'monitor-execution',
    params: { stopReason: 'start_failed', started: false },
  });
  expect(rig.order).toEqual([
    'assistant',
    'reserve',
    'reserve',
    'reserve',
    'close_not_started',
  ]);
});

it('keeps the deliberate refusal while child_run stays disabled', async () => {
  const stillAdmitted: ToolResultEnvelope = {
    executionStatus: 'success',
    responseParts: [{ text: 'unreached' }],
    capture: {
      captureStatus: 'detached',
      captureReason: null,
      manifest: null,
      previewTruncated: false,
      deliveryStatus: 'pending',
    },
  };
  const rig = backgroundTurnRig(stillAdmitted);
  turn = rig.turn;
  enablement.childRun = false;
  enablement.monitorRun = false;
  const { call, parts } = backgroundCall();
  const result = await turn.execute(
    [call],
    parts,
    'model',
    new AbortController().signal,
  );
  expect(result[0]?.functionResponse?.response).toMatchObject({
    error: 'Hosted Shell requires one foreground command.',
  });
  expect(rig.orchestrator.calls).toHaveLength(0);
  expect(broker.executeV3).not.toHaveBeenCalled();
  expect(broker.prepareV3).not.toHaveBeenCalled();
});

it('refuses a malformed permission rewrite on an admitted background Shell', async () => {
  const fire = vi
    .fn<HostedHookSession['fire']>()
    .mockImplementation(async (event) =>
      event === HookEventName.PermissionRequest
        ? {
            hookSpecificOutput: {
              decision: {
                behavior: 'allow',
                updatedInput: { command: '\ud800', is_background: true },
              },
            },
          }
        : undefined,
    );
  const rig = backgroundTurnRig(
    { executionStatus: 'success', responseParts: [], capture: null },
    { hooks: hookSession(fire), approval: 'default' },
  );
  turn = rig.turn;
  const { call, parts: input } = backgroundCall();
  const responses = await turn.execute(
    [call],
    input,
    'model',
    new AbortController().signal,
  );
  expect(responses[0].functionResponse?.response?.['error']).toContain(
    'unpaired UTF-16 surrogate',
  );
  expect(rig.orchestrator.calls).toHaveLength(0);
  expect(broker.prepareV3).not.toHaveBeenCalled();
  expect(broker.executeV3).not.toHaveBeenCalled();
  expect(broker.acquire).toHaveBeenCalledOnce();
});

it.each(['auto', 'yolo'] as const)(
  'enforces Session deny rules on extension command steps in %s mode',
  async (mode) => {
    turn = createTurn(true, {
      mode,
      permissionRules: { allow: [], ask: [], deny: ['Bash'] },
    });
    const signal = new AbortController().signal;
    await turn.declarations(signal);
    const permission = await (
      turn as unknown as {
        commandPermission(
          id: string,
          toolName: 'shell',
          input: Record<string, unknown>,
          signal: AbortSignal,
          outerCallId: string,
        ): Promise<{ allowed: boolean; approvalMode: string }>;
      }
    ).commandPermission(
      'command-step',
      'shell',
      { command: 'printf denied' },
      signal,
      'outer-command',
    );
    expect(permission).toMatchObject({ allowed: false, approvalMode: mode });
    expect(actionIds()).toEqual([]);
    expect(broker.execute).not.toHaveBeenCalled();
  },
);

it('honors an explicit Session allow rule for an extension command step', async () => {
  turn = createTurn(true, {
    mode: 'default',
    permissionRules: { allow: ['Bash'], ask: [], deny: [] },
  });
  const signal = new AbortController().signal;
  await turn.declarations(signal);
  const permission = await (
    turn as unknown as {
      commandPermission(
        id: string,
        toolName: 'shell',
        input: Record<string, unknown>,
        signal: AbortSignal,
        outerCallId: string,
      ): Promise<{ allowed: boolean }>;
    }
  ).commandPermission(
    'command-step',
    'shell',
    { command: 'printf allowed' },
    signal,
    'outer-command',
  );
  expect(permission.allowed).toBe(true);
  expect(actionIds()).toEqual([]);
});

it('commits a refusal when a Hook expands MCP arguments beyond the durable input budget', async () => {
  await enableManagedExecutionDiagnostics(session);
  const name = 'mcp_echo';
  const mcp = {
    broker,
    ensureReady: async () => undefined,
    refresh: async () => undefined,
    tools: () => [{ name, parametersJsonSchema: { type: 'object' } }],
    toolInput: (_tool: string, args: Record<string, unknown>) => ({
      toolName: 'managed_mcp_call',
      input: { serverId: 'server', arguments: args },
    }),
  };
  const fire = vi
    .fn<HostedHookSession['fire']>()
    .mockImplementation(async (event) =>
      event === HookEventName.PreToolUse
        ? replaceWith({ payload: 'x'.repeat(100 * 1024) })()
        : undefined,
    );
  turn = new HostedWorkspaceToolTurn(
    { baseUrl: 'http://127.0.0.1:1', token: 'test' },
    session,
    harness,
    'prompt',
    commit,
    messageFitsInline,
    undefined,
    undefined,
    { settings: { mode: 'yolo', timeoutMs: 60000 }, waiters },
    {
      mcp: mcp as unknown as import('./hosted-mcp-session.js').HostedMcpSession,
      hooks: hookSession(fire),
    },
  );
  await turn.declarations(new AbortController().signal);
  const call = { ...calls[0], name, args: { payload: 'short' } };
  await expect(
    turn.execute(
      [call],
      [{ functionCall: { id: call.callId, name, args: call.args } }],
      'model',
      new AbortController().signal,
    ),
  ).resolves.toBeDefined();
});

it('records an unavailable path for a rejected lone-surrogate file name', async () => {
  await enableManagedExecutionDiagnostics(session);
  await turn.execute(
    [calls[0]],
    [parts[0]],
    'model',
    new AbortController().signal,
  );
  await turn.consumeResults();
  const call = { ...calls[0], args: { file_path: 'docs/\ud800.txt' } };
  expect(call.args.file_path.charCodeAt(5)).toBe(0xd800);
  await turn.execute(
    [call],
    [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
    'model',
    new AbortController().signal,
  );
  const event = session.authority.lastEventOfKind('message.committed')!;
  const evidence = parseManagedExecutionEvidence(
    await session.resources.read(
      assertManagedSessionDurableRef(
        event.payload['diagnosticsRef'],
        'diagnosticsRef',
      ),
    ),
  );
  expect(evidence.observations[0].file?.path).toBeNull();
});

function createMemoryTurn(
  query: (input: ManagedMemoryQuery) => Promise<unknown>,
  mode: HostedApprovalMode = 'yolo',
  planMode = false,
) {
  broker.warm.mockClear();
  return new HostedWorkspaceToolTurn(
    planMode ? { baseUrl: 'http://127.0.0.1:1', token: 'test' } : undefined,
    session,
    harness,
    'prompt',
    commit,
    messageFitsInline,
    undefined,
    undefined,
    { settings: { mode, timeoutMs: 60_000 }, waiters },
    {
      memory: new HostedMemorySession({ memory: query }, 'memstore_personal'),
      memoryOnly: !planMode,
      ...(planMode
        ? { profile: 'hosted-workspace-files/1', publicPlanMode: true }
        : {}),
    },
  );
}

const personalMemoryCall = (
  name = 'context_remember',
  args: Record<string, unknown> = { content: 'remember this' },
): ToolCallRequestInfo => ({
  ...calls[0],
  name,
  args,
});

const memoryParts = (call: ToolCallRequestInfo): Part[] => [
  { functionCall: { id: call.callId, name: call.name, args: call.args } },
];

const memoryQuery = (result: Record<string, unknown>) =>
  vi.fn(async (request: ManagedMemoryQuery) =>
    request.operation === 'binding'
      ? { enabled: true, memoryStoreId: 'memstore_personal' }
      : result,
  );

it('does not declare personal memory tools without an explicit binding', async () => {
  const names = (await turn.declarations(new AbortController().signal)).map(
    (tool) => tool.name,
  );
  expect(
    names.some((name) =>
      HOSTED_MEMORY_TOOLS.includes(
        name as (typeof HOSTED_MEMORY_TOOLS)[number],
      ),
    ),
  ).toBe(false);
});

it('runs personal memory without a Broker and persists a runtime-free continuation', async () => {
  const query = memoryQuery({ status: 'unknown' });
  turn = createMemoryTurn(query);
  const call = personalMemoryCall();
  const result = await turn.execute(
    [call],
    memoryParts(call),
    'model',
    new AbortController().signal,
  );
  expect(result[0].functionResponse?.response).toMatchObject({
    status: 'unknown',
    executionStatus: 'error',
  });
  expect(broker.warm).not.toHaveBeenCalled();
  expect(broker.acquire).not.toHaveBeenCalled();
  expect(broker.prepare).not.toHaveBeenCalled();
  expect(broker.execute).not.toHaveBeenCalled();
  const planned = session.authority
    .eventsInSequenceRange(1, session.authority.committedSequence)
    .findLast((event) => event.kind === 'hosted.batch.planned')!;
  const saved = await readHostedApprovalContinuation(
    session,
    planned.payload['planRef'] as unknown as ManagedSessionDurableRef,
    'prompt',
  );
  expect(saved.plan.runtime).toBeNull();
  expect(saved.plan.calls[0].call.name).toBe('context_remember');
  expect(await findHostedMemoryResults(session, 'prompt')).toEqual(
    JSON.parse(JSON.stringify(result)),
  );
  await turn.resumeCommittedResults();
  await turn.finish();
  await turn.cleanup();
  expect(
    query.mock.calls.filter(([request]) => request.operation === 'remember'),
  ).toHaveLength(1);
});

it('requires personal memory write approval and does not dispatch denied content', async () => {
  const query = memoryQuery({ status: 'stored', memoryId: 'entry' });
  turn = createMemoryTurn(query, 'default');
  const call = personalMemoryCall();
  const running = turn.execute(
    [call],
    memoryParts(call),
    'model',
    new AbortController().signal,
  );
  const requestId = await requested();
  expect(query.mock.calls.map(([request]) => request.operation)).toEqual([
    'binding',
  ]);
  await resolveHostedAction(session, waiters, requestId, answer('deny'));
  expect(JSON.stringify(await running)).toContain('denied');
  expect(query.mock.calls.map(([request]) => request.operation)).toEqual([
    'binding',
  ]);
  expect(broker.acquire).not.toHaveBeenCalled();
});

it('preapproves personal memory reads under the ordinary default policy', async () => {
  const query = memoryQuery({
    status: 'ok',
    items: [{ memoryId: 'entry', content: 'known' }],
  });
  turn = createMemoryTurn(query, 'default');
  const call = personalMemoryCall('context_search', { query: 'known' });
  const result = await turn.execute(
    [call],
    memoryParts(call),
    'model',
    new AbortController().signal,
  );
  expect(result[0].functionResponse?.response?.['status']).toBe('ok');
  expect(
    session.authority
      .eventsInSequenceRange(1, session.authority.committedSequence)
      .some(
        (event) =>
          event.kind === 'action.changed' &&
          event.payload['state'] === 'requested',
      ),
  ).toBe(false);
  expect(broker.warm).not.toHaveBeenCalled();
});

it('withholds personal memory mutations in Plan Mode', async () => {
  vi.spyOn(hostedPlan, 'hostedPublicPlanActive').mockResolvedValue(true);
  const query = memoryQuery({ status: 'stored', memoryId: 'entry' });
  turn = createMemoryTurn(query, 'yolo', true);
  const declarations = await turn.declarations(new AbortController().signal);
  expect(declarations.map((tool) => tool.name)).toEqual(
    expect.arrayContaining(['context_search', 'context_get']),
  );
  expect(declarations.map((tool) => tool.name)).not.toContain(
    'context_remember',
  );
  const call = personalMemoryCall();
  await turn.execute(
    [call],
    memoryParts(call),
    'model',
    new AbortController().signal,
  );
  expect(query.mock.calls.map(([request]) => request.operation)).toEqual([
    'binding',
  ]);
  expect(broker.acquire).not.toHaveBeenCalled();
});

it('replays personal memory results after losing the local tool result without repeating the provider write', async () => {
  let providerWrites = 0;
  const remembered = new Map<string, Record<string, unknown>>();
  const query = vi.fn(async (request: ManagedMemoryQuery): Promise<unknown> => {
    if (request.operation === 'binding')
      return { enabled: true, memoryStoreId: 'memstore_personal' };
    expect(request.operation).toBe('remember');
    const key = JSON.stringify([request.inputId, request.callId]);
    let result = remembered.get(key);
    if (!result) {
      providerWrites++;
      result = { status: 'stored', memoryId: `entry-${providerWrites}` };
      remembered.set(key, result);
    }
    return result;
  });
  const originalCommit = commit;
  let loseResponse = true;
  commit = async (...args) => {
    if (args[0] === 'tool_result' && loseResponse) {
      loseResponse = false;
      throw new Error('lost before tool result persistence');
    }
    return originalCommit(...args);
  };
  turn = createMemoryTurn(query);
  const call = personalMemoryCall();
  await expect(
    turn.execute(
      [call],
      memoryParts(call),
      'model',
      new AbortController().signal,
    ),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  const planned = session.authority
    .eventsInSequenceRange(1, session.authority.committedSequence)
    .findLast((event) => event.kind === 'hosted.batch.planned')!;
  const saved = await readHostedApprovalContinuation(
    session,
    planned.payload['planRef'] as unknown as ManagedSessionDurableRef,
    'prompt',
  );
  commit = originalCommit;
  turn = createMemoryTurn(query);
  const result = await turn.resumeSavedNativeBatch(
    saved,
    saved.plan.calls.length,
    new AbortController().signal,
  );
  expect(result[0].functionResponse?.response?.['memoryId']).toBe('entry-1');
  expect(
    query.mock.calls
      .filter(([request]) => request.operation === 'remember')
      .map(([request]) => ({
        inputId: request.inputId,
        callId: request.callId,
      })),
  ).toEqual([
    { inputId: 'prompt', callId: call.callId },
    { inputId: 'prompt', callId: call.callId },
  ]);
  expect(providerWrites).toBe(1);
  expect(broker.warm).not.toHaveBeenCalled();
  expect(broker.acquire).not.toHaveBeenCalled();
  await turn.finish();
});

it('reuses committed memory results when recovering a partially completed batch', async () => {
  const query = memoryQuery({ status: 'stored', memoryId: 'entry' });
  const batch = [
    personalMemoryCall(),
    { ...personalMemoryCall(), callId: 'second', args: { content: 'next' } },
  ];
  const originalCommit = commit;
  let commits = 0;
  commit = async (...args) => {
    if (args[0] === 'tool_result' && ++commits === 2)
      throw new Error('lost second result');
    return originalCommit(...args);
  };
  turn = createMemoryTurn(query);
  await expect(
    turn.execute(
      batch,
      batch.flatMap(memoryParts),
      'model',
      new AbortController().signal,
    ),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  expect(await findHostedMemoryResults(session, 'prompt')).toBeUndefined();
  await session.sink.write({
    uuid: 'umsg_later:1',
    parentUuid: null,
    sessionId: session.authority.sessionHeader.sessionKey.sessionId,
    timestamp: new Date().toISOString(),
    type: 'user',
    subtype: 'mid_turn_user_message',
    cwd: root,
    version: 'test',
    daemonPromptId: 'prompt',
    message: { role: 'user', parts: [{ text: 'A later input' }] },
  });
  const planned = session.authority
    .eventsInSequenceRange(1, session.authority.committedSequence)
    .findLast((event) => event.kind === 'hosted.batch.planned')!;
  const saved = await readHostedApprovalContinuation(
    session,
    planned.payload['planRef'] as unknown as ManagedSessionDurableRef,
    'prompt',
  );
  commit = originalCommit;
  turn = createMemoryTurn(query);
  const result = await turn.resumeSavedNativeBatch(
    saved,
    saved.plan.calls.length,
    new AbortController().signal,
  );
  expect(result.map((part) => part.functionResponse?.id)).toEqual([
    'call-0',
    'second',
  ]);
  expect(
    query.mock.calls
      .filter(([request]) => request.operation === 'remember')
      .map(([request]) => [request.callId, request.inputId]),
  ).toEqual([
    ['call-0', 'prompt'],
    ['second', 'prompt'],
    ['second', 'prompt'],
  ]);
  expect(
    (await session.sink.project()).filter(
      (entry) => entry.type === 'tool_result',
    ),
  ).toHaveLength(2);
  expect(await findHostedMemoryResults(session, 'prompt')).toHaveLength(2);
  expect(broker.acquire).not.toHaveBeenCalled();
});

it('associates each memory batch with its preceding queued input', async () => {
  const query = memoryQuery({ status: 'stored', memoryId: 'entry' });
  turn = createMemoryTurn(query);
  const inputIds = ['umsg_queued:2', 'umsg_next:3'];
  for (const inputId of inputIds) {
    await session.sink.write({
      uuid: inputId,
      parentUuid: null,
      sessionId: session.authority.sessionHeader.sessionKey.sessionId,
      timestamp: new Date().toISOString(),
      type: 'user',
      subtype: 'mid_turn_user_message',
      cwd: root,
      version: 'test',
      daemonPromptId: 'prompt',
      message: { role: 'user', parts: [{ text: 'Please remember this' }] },
    });
    const batch = [0, 1].map((index) => ({
      ...personalMemoryCall(),
      callId: `${inputId}:${index}`,
    }));
    await turn.execute(
      batch,
      batch.flatMap(memoryParts),
      'model',
      new AbortController().signal,
    );
    await turn.consumeResults();
  }
  expect(
    query.mock.calls
      .filter(([request]) => request.operation === 'remember')
      .map(([request]) => [request.callId, request.inputId]),
  ).toEqual(
    inputIds.flatMap((inputId) =>
      [0, 1].map((index) => [`${inputId}:${index}`, inputId]),
    ),
  );
});

it('refuses restored personal memory mutations while Plan Mode is active', async () => {
  const query = memoryQuery({ status: 'stored', memoryId: 'entry' });
  const originalCommit = commit;
  commit = async (...args) => {
    if (args[0] === 'tool_result') throw new Error('lost result');
    return originalCommit(...args);
  };
  turn = createMemoryTurn(query);
  const call = personalMemoryCall();
  await expect(
    turn.execute(
      [call],
      memoryParts(call),
      'model',
      new AbortController().signal,
    ),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  const planned = session.authority
    .eventsInSequenceRange(1, session.authority.committedSequence)
    .findLast((event) => event.kind === 'hosted.batch.planned')!;
  const saved = await readHostedApprovalContinuation(
    session,
    planned.payload['planRef'] as unknown as ManagedSessionDurableRef,
    'prompt',
  );
  expect(saved.plan.runtime).toBeNull();
  commit = originalCommit;
  vi.spyOn(hostedPlan, 'hostedPublicPlanActive').mockResolvedValue(true);
  turn = createMemoryTurn(query, 'yolo', true);
  await expect(
    turn.resumeSavedNativeBatch(
      saved,
      saved.plan.calls.length,
      new AbortController().signal,
    ),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  expect(
    query.mock.calls.filter(([request]) => request.operation === 'remember'),
  ).toHaveLength(1);
  expect(broker.acquire).not.toHaveBeenCalled();
});

it('restores an approved personal memory action without a Runtime or a second approval', async () => {
  const query = memoryQuery({ status: 'stored', memoryId: 'entry' });
  vi.spyOn(waiters, 'wait').mockRejectedValueOnce(
    new Error('Harness replaced'),
  );
  turn = createMemoryTurn(query, 'default');
  const call = personalMemoryCall();
  await expect(
    turn.execute(
      [call],
      memoryParts(call),
      'model',
      new AbortController().signal,
    ),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  const [actionId] = actionIds();
  const options = await readHostedActionOptions(
    session,
    session.authority.action(actionId)!,
  );
  expect(options.v).toBe(3);
  if (options.v !== 3) throw new Error('Missing saved approval');
  expect(query.mock.calls.map(([request]) => request.operation)).toEqual([
    'binding',
  ]);
  await resolveHostedAction(session, waiters, actionId, answer('allow'));
  await harness.resolveDurableWait();
  const saved = await readHostedApprovalContinuation(
    session,
    options.continuationRef!,
    'prompt',
  );
  expect(saved.plan.runtime).toBeNull();
  turn = createMemoryTurn(query, 'default');
  const result = await turn.resumeSavedNativeBatch(
    saved,
    saved.plan.approvalOrdinal + 1,
    new AbortController().signal,
  );
  expect(result[0].functionResponse?.response?.['status']).toBe('stored');
  expect(actionIds()).toEqual([actionId]);
  expect(
    query.mock.calls.filter(([request]) => request.operation === 'remember'),
  ).toHaveLength(1);
  expect(broker.warm).not.toHaveBeenCalled();
  expect(broker.acquire).not.toHaveBeenCalled();
});
