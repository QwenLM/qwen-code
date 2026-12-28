/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { type ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { type ManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import { HostedShellPublisher } from './hosted-shell-publisher.js';
import type { HostedHookSession } from './hosted-hook-session.js';
import { HookEventName } from '@qwen-code/qwen-code-core/hooks/types.js';
import { boundedShellPreview } from './managed-shell-publisher.js';
import {
  HostedWorkspaceToolTurn,
  HostedToolRecoveryRequiredError,
} from './hosted-workspace-tool-turn.js';
import {
  HOSTED_TOOL_APPROVAL_POLICY,
  hostedActionAllowed,
  resolveHostedAction,
  type HostedApprovalMode,
  type HostedApprovalWaiters,
} from './hosted-tool-approval.js';
import {
  calls,
  parts,
  answer,
  requestedWaitBudgetMs,
  SLOW_HOST,
  BUDGET_RUNNER_NAME,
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
  checkpoint,
  toolResults,
  hookSession,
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

it('keeps an acquired Workspace held when a later file_path refusal cannot commit', async () => {
  const original = commit;
  let toolResultCommits = 0;
  commit = async (...args) => {
    if (args[0] === 'tool_result' && ++toolResultCommits === 2)
      throw new Error('history write failed');
    return original(...args);
  };
  turn = createTurn();
  await turn.execute(
    [calls[0]],
    [parts[0]],
    'model',
    new AbortController().signal,
  );
  await turn.consumeResults();
  const invalid = {
    ...calls[0],
    args: { file_path: '/private/secret-host-path' },
  };
  await expect(
    turn.execute(
      [invalid],
      [
        {
          functionCall: {
            id: invalid.callId,
            name: invalid.name,
            args: invalid.args,
          },
        },
      ],
      'model',
      new AbortController().signal,
    ),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  await expect(turn.finish()).rejects.toBeInstanceOf(
    HostedToolRecoveryRequiredError,
  );
  expect(broker.acquire).toHaveBeenCalledOnce();
  expect(broker.release).not.toHaveBeenCalled();
});

it.each([false, true])(
  'preserves the admitted Shell outcome when history rejects it: %s',
  async (rejectHistory) => {
    turn = createTurn(true);
    broker.prepare.mockResolvedValue('execution-shell');
    const manifest = await session.resources.publish(
      'managed-tool-result-manifest',
      Buffer.from('{}'),
    );
    const envelope = {
      executionStatus: 'error',
      responseParts: boundedShellPreview([
        { text: '\u0001'.repeat(70_000) + '\nBUILD FAILED\nExit Code: 3' },
      ]),
      error: { message: 'exit 3' },
      capture: {
        captureStatus: 'complete',
        captureReason: null,
        manifest,
        previewTruncated: true,
        deliveryStatus: 'committed',
      },
    };
    const outcomeRef = await session.resources.publish(
      'managed-tool-outcome',
      Buffer.from(JSON.stringify({ envelope })),
    );
    const receipt = {
      executionCallId: 'execution-shell',
      manifest,
      deliveryStatus: 'committed' as const,
      historyRevision: 1,
      outcomeRef,
    };
    vi.spyOn(HostedShellPublisher.prototype, 'receipt').mockResolvedValue(
      receipt,
    );
    broker.execute.mockResolvedValue(envelope);
    const resolve = vi.spyOn(harness, 'resolveAwaitRuntime');
    const publish = vi.spyOn(session.resources, 'publish');
    messageFitsInline.mockImplementation(
      (type, content) =>
        type !== 'tool_result' ||
        !rejectHistory ||
        !content.some((part) => part.functionResponse?.response?.['capture']),
    );
    const call = {
      ...calls[0],
      name: 'run_shell_command',
      args: { command: 'sh build.sh' },
    };
    const result = turn.execute(
      [call],
      [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
      'model',
      new AbortController().signal,
    );
    if (rejectHistory) {
      await expect(result).rejects.toMatchObject({
        cause: {
          message:
            'Admitted Shell result exceeds the inline Session Store limit.',
        },
      });
      expect(resolve).not.toHaveBeenCalled();
      expect(broker.acknowledge).not.toHaveBeenCalled();
      expect(
        (await session.sink.project()).filter(
          (record) => record.type === 'tool_result',
        ),
      ).toEqual([]);
      await expect(turn.finish()).rejects.toBeInstanceOf(
        HostedToolRecoveryRequiredError,
      );
    } else {
      const responses = await result;
      expect(JSON.stringify(responses)).toContain('BUILD FAILED');
      expect(JSON.stringify(responses)).toContain('Exit Code: 3');
      expect(responses[0].functionResponse?.response?.['capture']).toEqual(
        envelope.capture,
      );
      expect(responses[0].functionResponse?.response).not.toHaveProperty(
        'outputOmitted',
      );
      expect(
        Buffer.byteLength(
          JSON.stringify((await session.sink.project()).at(-1)),
        ),
      ).toBeLessThan(64 * 1024);
      expect(resolve).toHaveBeenCalledWith('execution-shell', outcomeRef);
      expect(broker.acknowledge).toHaveBeenCalledWith(
        'execution-shell',
        receipt,
        expect.any(AbortSignal),
      );
      await turn.consumeResults();
      await turn.finish();
    }
    expect(
      publish.mock.calls.some(([kind]) => kind === 'managed-tool-outcome'),
    ).toBe(false);
  },
);

it('keeps the requested() wait budget under the per-test ceiling', () => {
  expect(requestedWaitBudgetMs(true, 'ecs-qwen-64c-01')).toBe(20_000);
  expect(requestedWaitBudgetMs(true, 'ubuntu-latest')).toBe(12_000);
  expect(requestedWaitBudgetMs(true, undefined)).toBe(12_000);
  expect(requestedWaitBudgetMs(false, undefined)).toBe(10_000);
  expect(requestedWaitBudgetMs(true, 'ecs-qwen-64c-01') * 2).toBeLessThan(
    60_000,
  );
});

it('passes REQUESTED_TIMEOUT_MS to the requested() wait', async () => {
  turn = createTurn(false, { mode: 'default' });
  const running = turn.execute(
    [calls[1]],
    [parts[1]],
    'model',
    new AbortController().signal,
  );
  const waitFor = vi.spyOn(vi, 'waitFor');
  try {
    const requestId = await requested();
    expect(waitFor.mock.calls.at(-1)?.[1]).toEqual({
      timeout: requestedWaitBudgetMs(SLOW_HOST, BUDGET_RUNNER_NAME),
    });
    await resolveHostedAction(session, waiters, requestId, answer('deny'));
  } finally {
    waitFor.mockRestore();
  }
  await running;
});

it('evaluates the actual rewritten WebFetch destination before Full Access dispatch', async () => {
  turn = createTurn(false, {
    mode: 'yolo',
    permissionRules: {
      allow: [],
      ask: [],
      deny: ['WebFetch(domain:raw.githubusercontent.com)'],
    },
  });
  const call = {
    ...calls[0],
    name: 'web_fetch',
    args: {
      url: 'https://github.com/QwenLM/qwen-code/blob/main/README.md',
      prompt: 'Read',
    },
  };
  const result = await turn.execute(
    [call],
    [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
    'model',
    new AbortController().signal,
  );
  expect(JSON.stringify(result)).toContain('permission rules denied');
  expect(broker.execute).not.toHaveBeenCalled();
});

it.each(['default', 'auto-edit', 'auto', 'yolo'] as const)(
  'honors an explicit deny before mode %s and does not run the classifier',
  async (mode) => {
    turn = createTurn(false, {
      mode,
      permissionRules: { allow: ['Edit'], ask: ['Edit'], deny: ['Edit'] },
    });
    const classify = vi.fn();
    turn.setPermissionClassifier(classify);
    const result = await turn.execute(
      [calls[1]],
      [parts[1]],
      'model',
      new AbortController().signal,
    );
    expect(JSON.stringify(result)).toContain('permission rules denied');
    expect(broker.execute).not.toHaveBeenCalled();
    expect(classify).not.toHaveBeenCalled();
    expect(actionIds()).toEqual([]);
  },
);

it('does not dispatch when cancellation arrives during auto classification', async () => {
  turn = createTurn(false, { mode: 'auto' });
  const abort = new AbortController();
  turn.setPermissionClassifier(async () => {
    abort.abort();
    return {
      shouldBlock: false,
      reason: '',
      model: 'classifier',
      stage: 'fast',
      durationMs: 1,
    };
  });
  await expect(
    turn.execute([calls[1]], [parts[1]], 'model', abort.signal),
  ).rejects.toThrow();
  expect(broker.execute).not.toHaveBeenCalled();
  expect(broker.prepare).not.toHaveBeenCalled();
});

it('keeps an explicit ask human-only when live mode changes to Full Access', async () => {
  let mode: HostedApprovalMode = 'auto';
  const permissionRules = { allow: ['Edit'], ask: ['Edit'], deny: [] };
  turn = createTurn(false, {
    mode,
    permissionRules,
    readSettings: async () => ({ mode, timeoutMs: 60_000, permissionRules }),
  });
  const classify = vi.fn();
  turn.setPermissionClassifier(classify);
  const running = turn.execute(
    [calls[1]],
    [parts[1]],
    'model',
    new AbortController().signal,
  );
  const requestId = await requested();
  const options = JSON.parse(
    (
      await session.resources.read(
        session.authority.action(requestId)!.optionsRef!,
      )
    ).toString(),
  );
  expect(options.requiresHumanDecision).toBe(true);
  mode = 'yolo';
  await new Promise((resolve) => setTimeout(resolve, 1100));
  expect(session.authority.action(requestId)?.state).toBe('requested');
  expect(broker.execute).not.toHaveBeenCalled();
  expect(classify).not.toHaveBeenCalled();
  await resolveHostedAction(session, waiters, requestId, answer('deny'));
  await running;
});

it.each(['allow', 'block', 'unavailable', 'absent'] as const)(
  'handles auto classifier %s through native execution or durable approval',
  async (outcome) => {
    turn = createTurn(false, { mode: 'auto' });
    const classify = vi.fn().mockResolvedValue({
      shouldBlock: outcome !== 'allow',
      reason: 'policy refusal',
      model: 'classifier',
      stage: 'fast',
      durationMs: 1,
      ...(outcome === 'unavailable' ? { unavailable: true } : {}),
    });
    if (outcome !== 'absent') turn.setPermissionClassifier(classify);
    const running = turn.execute(
      [calls[1]],
      [parts[1]],
      'model',
      new AbortController().signal,
    );
    if (outcome === 'unavailable' || outcome === 'absent') {
      const requestId = await requested();
      expect(broker.execute).not.toHaveBeenCalled();
      await resolveHostedAction(session, waiters, requestId, answer('allow'));
    }
    const result = await running;
    expect(broker.execute).toHaveBeenCalledTimes(outcome === 'block' ? 0 : 1);
    if (outcome === 'block')
      expect(JSON.stringify(result)).toContain('Auto approval blocked');
    expect(classify).toHaveBeenCalledTimes(outcome === 'absent' ? 0 : 1);
  },
);

it.each(['auto-edit', 'yolo'] as const)(
  'durably allows a pending ordinary edit after changing to %s in the current Turn',
  async (mode) => {
    let selected: HostedApprovalMode = 'default';
    const readSettings = vi.fn(async () => ({
      mode: selected,
      timeoutMs: 60_000,
    }));
    turn = createTurn(false, { mode: 'default', readSettings });
    const running = turn.execute(
      calls,
      parts,
      'model',
      new AbortController().signal,
    );
    const requestId = await requested();
    expect(broker.execute).not.toHaveBeenCalled();
    selected = mode;
    const result = await running;
    expect(
      result.map((part) => part.functionResponse?.response?.['error']),
    ).toEqual([undefined, undefined]);
    expect(
      hostedActionAllowed(
        session.authority.action(requestId)!,
        HOSTED_TOOL_APPROVAL_POLICY,
      ),
    ).toBe(true);
    expect(broker.execute).toHaveBeenCalledTimes(2);
    expect(actionIds()).toEqual([requestId]);
  },
);

it('applies a live downgrade before a subsequent tool in the same Turn', async () => {
  let selected: HostedApprovalMode = 'yolo';
  turn = createTurn(false, {
    mode: 'yolo',
    readSettings: async () => ({ mode: selected, timeoutMs: 60_000 }),
  });
  await turn.execute(
    [calls[0]!],
    [parts[0]!],
    'model',
    new AbortController().signal,
  );
  selected = 'default';
  const running = turn.execute(
    [calls[1]!],
    [parts[1]!],
    'model',
    new AbortController().signal,
  );
  const requestId = await requested();
  expect(broker.execute).toHaveBeenCalledTimes(1);
  await resolveHostedAction(session, waiters, requestId, answer('allow'));
  await running;
  expect(broker.execute).toHaveBeenCalledTimes(2);
});

it('stops new tool admission when a live policy read fails even from Full Access', async () => {
  const write = vi.fn(commit);
  commit = write;
  turn = createTurn(false, {
    mode: 'yolo',
    readSettings: async () => {
      throw new Error('writer fenced');
    },
  });
  await expect(
    turn.execute(calls, parts, 'model', new AbortController().signal),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  const assistant = write.mock.calls.find(([type]) => type === 'assistant');
  expect(assistant?.[5]).toBe(false);
  expect(broker.prepare).not.toHaveBeenCalled();
  expect(broker.execute).not.toHaveBeenCalled();
});

it('stops a pending approval when the live policy can no longer be read', async () => {
  let unavailable = false;
  turn = createTurn(false, {
    mode: 'default',
    readSettings: async () => {
      if (unavailable) throw new Error('writer fenced');
      return { mode: 'default', timeoutMs: 60_000 };
    },
  });
  const running = turn.execute(
    calls,
    parts,
    'model',
    new AbortController().signal,
  );
  await requested();
  unavailable = true;
  await expect(running).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  expect(broker.prepare).not.toHaveBeenCalled();
  expect(broker.execute).not.toHaveBeenCalled();
});

it('keeps a denial that wins while a live policy poll is in flight', async () => {
  let poll = false;
  let entered = false;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  turn = createTurn(false, {
    mode: 'default',
    readSettings: async () => {
      if (poll) {
        entered = true;
        await gate;
      }
      return { mode: poll ? 'yolo' : 'default', timeoutMs: 60_000 };
    },
  });
  const running = turn.execute(
    [calls[1]!],
    [parts[1]!],
    'model',
    new AbortController().signal,
  );
  const requestId = await requested();
  poll = true;
  await vi.waitFor(() => expect(entered).toBe(true), { timeout: 5_000 });
  await resolveHostedAction(session, waiters, requestId, answer('deny'));
  release();
  const result = await running;
  expect(JSON.stringify(result)).toContain('denied');
  expect(
    hostedActionAllowed(
      session.authority.action(requestId)!,
      HOSTED_TOOL_APPROVAL_POLICY,
    ),
  ).toBe(false);
  expect(broker.execute).not.toHaveBeenCalled();
});

it('does not resolve a pending Action when recovery blocks during the policy read', async () => {
  let poll = false;
  let entered = false;
  let blocked = false;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  turn = createTurn(false, {
    mode: 'default',
    isBlocked: () => blocked,
    readSettings: async () => {
      if (poll) {
        entered = true;
        await gate;
      }
      return { mode: poll ? 'yolo' : 'default', timeoutMs: 60_000 };
    },
  });
  const running = turn.execute(
    [calls[1]!],
    [parts[1]!],
    'model',
    new AbortController().signal,
  );
  const requestId = await requested();
  poll = true;
  await vi.waitFor(() => expect(entered).toBe(true), { timeout: 5_000 });
  blocked = true;
  release();
  await expect(running).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  expect(session.authority.action(requestId)?.state).toBe('requested');
  expect(broker.execute).not.toHaveBeenCalled();
});

it('keeps an explicit Hook ask pending under a live Full Access selection', async () => {
  const controller = new AbortController();
  const fire = vi.fn<HostedHookSession['fire']>(async (event) =>
    event === HookEventName.PreToolUse
      ? {
          hookSpecificOutput: {
            hookEventName: event,
            permissionDecision: 'ask',
          },
        }
      : undefined,
  );
  turn = createTurn(
    false,
    {
      mode: 'default',
      readSettings: async () => ({ mode: 'yolo', timeoutMs: 60_000 }),
    },
    hookSession(fire),
  );
  const running = turn.execute(
    [calls[1]!],
    [parts[1]!],
    'model',
    controller.signal,
  );
  const requestId = await requested();
  expect(
    fire.mock.calls.find(([event]) => event === HookEventName.PreToolUse)?.[2],
  ).toMatchObject({ permission_mode: 'yolo' });
  await new Promise((resolve) => setTimeout(resolve, 1_100));
  expect(session.authority.action(requestId)?.state).toBe('requested');
  expect(broker.execute).not.toHaveBeenCalled();
  await resolveHostedAction(session, waiters, requestId, answer('deny'));
  const result = await running;
  expect(JSON.stringify(result)).toContain('denied');
  expect(broker.execute).not.toHaveBeenCalled();
});

it('asks before an edit in default mode and runs the batch once the owner allows', async () => {
  turn = createTurn(false, { mode: 'default', timeoutMs: 60_000 });
  const started = Date.now();
  const running = turn.execute(
    calls,
    parts,
    'model',
    new AbortController().signal,
  );
  const requestId = await requested();
  expect(requestId).toMatch(/^tool_approval_[0-9a-f]{32}$/u);
  expect((await checkpoint()).identity).toMatchObject({
    turnId: 'prompt',
    promptId: 'prompt',
  });
  expect(broker.prepare).not.toHaveBeenCalled();
  expect((await session.sink.project()).map((record) => record.type)).toEqual([
    'assistant',
  ]);
  const action = session.authority.action(requestId)!;
  expect(action).toMatchObject({
    kind: 'permission',
    source: 'tool_call',
    inputRevision: 1,
  });
  const options = JSON.parse(
    (await session.resources.read(action.optionsRef!)).toString(),
  );
  expect(options).toEqual({
    v: 3,
    inputRef: (await checkpoint()).approval!.invocationRef,
    requestId,
    turnId: 'prompt',
    functionCallId: 'call-1',
    toolName: 'edit',
    policyRevision: HOSTED_TOOL_APPROVAL_POLICY,
    inputRevision: 1,
    createdAt: expect.any(Number),
    expiresAt: expect.any(Number),
    options: [
      { id: 'allow', label: 'Allow' },
      { id: 'deny', label: 'Deny' },
    ],
  });
  expect(options.createdAt).toBeGreaterThanOrEqual(started);
  expect(options.expiresAt - options.createdAt).toBe(60_000);
  const invocationRef = (await checkpoint()).approval?.invocationRef;

  await expect(
    resolveHostedAction(session, waiters, requestId, answer('allow')),
  ).resolves.toEqual({
    status: 200,
    body: { requestId, state: 'decided', optionId: 'allow' },
  });
  const responses = await running;
  expect(
    responses.map((part) => part.functionResponse?.response?.['error']),
  ).toEqual([undefined, undefined]);
  expect(broker.execute).toHaveBeenCalledTimes(2);
  expect(actionIds()).toEqual([requestId]);
  expect(
    session.authority
      .eventsInSequenceRange(1, session.authority.committedSequence)
      .filter((event) => event.kind === 'tool.intent')
      .map((event) => event.payload['argsRef']),
  ).toContainEqual(invocationRef);
  expect((await checkpoint()).continuation.phase).toBe('results_ready');
  await expect(
    resolveHostedAction(session, waiters, requestId, answer('allow')),
  ).resolves.toEqual({
    status: 200,
    body: { requestId, state: 'decided', optionId: 'allow' },
  });
  await expect(
    resolveHostedAction(session, waiters, requestId, answer('deny')),
  ).resolves.toEqual({ status: 409, code: 'action_already_resolved' });
  await turn.consumeResults();
  await turn.finish();
  expect(broker.release).toHaveBeenCalledOnce();
});

it('refuses a denied call in the model order and still runs the rest', async () => {
  turn = createTurn(false, { mode: 'default' });
  const running = turn.execute(
    [calls[1], calls[0]],
    [parts[1], parts[0]],
    'model',
    new AbortController().signal,
  );
  const requestId = await requested();
  await expect(
    resolveHostedAction(session, waiters, requestId, answer('deny')),
  ).resolves.toMatchObject({ status: 200 });
  const responses = await running;
  expect(broker.prepare).toHaveBeenCalledOnce();
  expect(broker.execute).toHaveBeenCalledOnce();
  expect(responses.map((part) => part.functionResponse?.id)).toEqual([
    'call-1',
    'call-0',
  ]);
  expect(responses[0].functionResponse?.response).toEqual({
    error: 'The Session owner denied this tool call, so it was not run.',
  });
  expect(responses[1].functionResponse?.response?.['executionStatus']).toBe(
    'success',
  );
  expect(await toolResults()).toEqual([['call-1'], ['call-0']]);
  await expect(
    resolveHostedAction(session, waiters, requestId, answer('deny')),
  ).resolves.toEqual({
    status: 200,
    body: { requestId, state: 'decided', optionId: 'deny' },
  });
  expect(
    (await checkpoint()).tools?.items.map((item) => item.functionCallId),
  ).toEqual(['call-0']);
  expect(
    session.authority
      .eventsInSequenceRange(1, session.authority.committedSequence)
      .filter((event) => event.kind === 'tool.intent'),
  ).toHaveLength(1);
});

it('commits only refusals when every asked call is denied', async () => {
  turn = createTurn(false, { mode: 'default' });
  const running = turn.execute(
    [calls[1]],
    [parts[1]],
    'model',
    new AbortController().signal,
  );
  const requestId = await requested();
  await resolveHostedAction(session, waiters, requestId, answer('deny'));
  const responses = await running;
  expect(responses).toHaveLength(1);
  expect(responses[0].functionResponse?.response?.['error']).toContain(
    'denied',
  );
  expect(broker.prepare).not.toHaveBeenCalled();
  expect(await toolResults()).toEqual([['call-1']]);
  expect((await checkpoint()).continuation.phase).toBe(
    'model_output_committed',
  );
  await turn.consumeResults();
  await turn.finish();
  expect(broker.release).toHaveBeenCalledOnce();
});

it.each([
  { optionId: 'allow', packageChild: false },
  { optionId: 'deny', packageChild: false },
  { optionId: 'allow', packageChild: true },
])(
  'honors $optionId for an MCP call with packageChild=$packageChild',
  async ({ optionId, packageChild }) => {
    const alias = `mcp_${'a'.repeat(32)}`;
    const ref = await session.resources.publish(
      'managed-mcp-catalog',
      Buffer.from('{}'),
    );
    const grant = {
      serverName: 'demo',
      operationName: 'echo',
      configurationId: 'configuration',
      definitionDigest: 'a'.repeat(64),
      inputSchemaDigest: 'b'.repeat(64),
      catalogRef: ref,
    };
    const input = {
      toolName: 'managed_mcp_call',
      input: {
        serverId: 'review:demo',
        serverRevision: 1,
        catalogRevision: 1,
        connectionGeneration: 1,
        request: {
          kind: 'tool_call',
          name: 'echo',
          arguments: { text: 'hello' },
        },
      },
    };
    let expiresAt = 1;
    const invocationGrant = () => ({
      expiresAt,
      resourceScope: { recordRef: ref },
    });
    const mcp = {
      broker,
      ensureReady: async () => undefined,
      refresh: async () => undefined,
      tools: () => [{ name: alias, parametersJsonSchema: { type: 'object' } }],
      packageTool: () => ({ alias, configurationRefDigest: ref.digest, grant }),
      toolInput: () => ({
        ...input,
        input: { ...input.input, grant: invocationGrant() },
      }),
    };
    turn = new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      harness,
      'prompt',
      commit,
      messageFitsInline,
      undefined,
      undefined,
      { settings: { mode: 'default', timeoutMs: 60_000 }, waiters },
      {
        mcp: mcp as unknown as import('./hosted-mcp-session.js').HostedMcpSession,
        ...(packageChild
          ? {
              childDepth: 1,
              allowedToolNames: [],
              extensionChild: {
                configRevision: 1,
                agentName: 'reviewer',
                toolNames: [],
                mcpGrants: [grant],
                pin: {
                  extensionId: 'review',
                  packageRevision: 1,
                  packageDigest: 'c'.repeat(64),
                },
                bundleRef: await session.resources.publish(
                  'managed-extension-config-bundle',
                  Buffer.from('{}'),
                ),
                contributionsRef: await session.resources.publish(
                  'managed-extension-contributions',
                  Buffer.from('{}'),
                ),
              },
            }
          : {}),
      },
    );
    const call = { ...calls[0], name: alias, args: { text: 'hello' } };
    const running = turn.execute(
      [call],
      [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
      'model',
      new AbortController().signal,
    );
    const requestId = await requested();
    expect(broker.prepare).not.toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();
    const options = JSON.parse(
      (
        await session.resources.read(
          session.authority.action(requestId)!.optionsRef!,
        )
      ).toString(),
    );
    expect(options.v).toBe(3);
    expect(options.toolName).toBe(alias);
    const approvedRef = (await checkpoint()).approval!.invocationRef!;
    if (packageChild) expect(options.inputRef).toEqual(approvedRef);
    else expect(options).not.toHaveProperty('inputRef');
    const approved = (await session.resources.read(approvedRef)).toString();
    expiresAt = 2;
    await resolveHostedAction(session, waiters, requestId, answer(optionId));
    const result = await running;
    expect(broker.prepare).toHaveBeenCalledTimes(optionId === 'allow' ? 1 : 0);
    expect(broker.execute).toHaveBeenCalledTimes(optionId === 'allow' ? 1 : 0);
    if (optionId === 'allow') {
      const payload = broker.execute.mock.calls[0][1];
      expect(JSON.parse(payload)).toEqual({
        ...input,
        input: { ...input.input, grant: invocationGrant() },
      });
      expect(broker.prepare.mock.calls[0][1]).toBe(
        `sha256:${createHash('sha256').update(payload).digest('hex')}`,
      );
      const intent = session.authority
        .eventsInSequenceRange(1, session.authority.committedSequence)
        .find((event) => event.kind === 'tool.intent')!;
      const routed = JSON.parse(
        (
          await session.resources.read(
            intent.payload['argsRef'] as unknown as ManagedSessionDurableRef,
          )
        ).toString(),
      );
      expect(routed.payloadJson).toBe(payload);
      expect((await session.resources.read(approvedRef)).toString()).toBe(
        approved,
      );
    } else
      expect(result[0].functionResponse?.response?.['error']).toContain(
        'denied',
      );
    await turn.consumeResults();
    await turn.finish();
    expect(broker.release).not.toHaveBeenCalled();
  },
);

it('binds successive approvals for the same tool to their own inputs', async () => {
  const batch = [
    {
      ...calls[1],
      name: 'write_file',
      callId: 'call-0',
      args: { file_path: 'new.txt', content: 'new' },
    },
    {
      ...calls[1],
      name: 'write_file',
      args: { file_path: 'second.txt', content: 'second' },
    },
  ];
  turn = createTurn(false, { mode: 'default' });
  const running = turn.execute(
    batch,
    batch.map((call) => ({
      functionCall: { id: call.callId, name: call.name, args: call.args },
    })),
    'model',
    new AbortController().signal,
  );
  const first = await requested(1);
  expect(actionIds()).toEqual([first]);
  const firstOptions = JSON.parse(
    (
      await session.resources.read(session.authority.action(first)!.optionsRef!)
    ).toString(),
  );
  expect(firstOptions.inputRef).toEqual(
    (await checkpoint()).approval!.invocationRef,
  );
  await resolveHostedAction(session, waiters, first, answer('allow'));
  const second = await requested(2);
  const options = JSON.parse(
    (
      await session.resources.read(
        session.authority.action(second)!.optionsRef!,
      )
    ).toString(),
  );
  expect(options).toMatchObject({
    v: 3,
    functionCallId: 'call-1',
    toolName: 'write_file',
    inputRef: (await checkpoint()).approval!.invocationRef,
  });
  expect(options.inputRef).not.toEqual(firstOptions.inputRef);
  for (const [ref, input] of [
    [firstOptions.inputRef, batch[0].args],
    [options.inputRef, batch[1].args],
  ] as const) {
    const captured = JSON.parse((await session.resources.read(ref)).toString());
    expect(JSON.parse(captured.payloadJson)).toEqual({
      toolName: 'write_file',
      input,
    });
  }
  await resolveHostedAction(session, waiters, second, answer('deny'));
  const responses = await running;
  expect(broker.execute).toHaveBeenCalledOnce();
  expect(
    responses.map((part) => !!part.functionResponse?.response?.['error']),
  ).toEqual([false, true]);
});

it.each(['yolo', 'auto-edit'] as const)(
  'does not ask before file calls in %s mode',
  async (mode) => {
    turn = createTurn(false, { mode });
    await turn.execute(calls, parts, 'model', new AbortController().signal);
    expect(actionIds()).toEqual([]);
    expect(broker.execute).toHaveBeenCalledTimes(2);
  },
);
