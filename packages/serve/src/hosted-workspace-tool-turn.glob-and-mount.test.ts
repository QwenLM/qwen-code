/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { type ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { createManagedHarnessHandle } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-factory.js';
import { HostedHookSession } from './hosted-hook-session.js';
import { HostedWorkspaceBrokerRejection } from './hosted-workspace-broker.js';
import {
  HostedWorkspaceToolTurn,
  HostedToolRecoveryRequiredError,
} from './hosted-workspace-tool-turn.js';
import { HostedApprovalWaiters } from './hosted-tool-approval.js';
import * as stdio from './support/utils/stdioHelpers.js';
import { RESIDENT_WORKSPACE_CAPABILITY_DIGEST } from './managed-workspace-activation.js';
import {
  calls,
  parts,
  useHostedWorkspaceToolTurnFixture,
} from './__tests__/hosted-workspace-tool-turn-fixture.js';

const broker = vi.hoisted(() => ({
  capabilityDigest:
    'sha256:7df3981fa14b397fe09f6ba84ed0c096c71902394da667bf47f3b315866e7f91',
  toolMeasurements: vi.fn(),
  releaseToolMeasurements: vi.fn(),
  fileHistory: vi.fn(),
  authorizeLifecycle: vi.fn(),
  readWorkspaceContext: vi.fn(),
  warm: vi.fn(),
  resolveCapabilities: vi.fn(),
  acquire: vi.fn(),
  prepare: vi.fn(),
  prepareV3: vi.fn(),
  execute: vi.fn(),
  executeV3: vi.fn(),
  acknowledgeV3: vi.fn(),
  cancel: vi.fn(),
  release: vi.fn(),
  releaseMount: vi.fn(),
  registerPublisher: vi.fn(),
  acknowledge: vi.fn(),
  backgroundProcessStatus: vi.fn(),
  status: vi.fn(),
  monitorControl: vi.fn(),
}));
const enablement = vi.hoisted(() => ({ childRun: true, monitorRun: true }));
vi.mock('./hosted-workspace-broker.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./hosted-workspace-broker.js')>()),
  HostedWorkspaceBroker: class {
    readonly runtimeSessionId = 'prompt';
    readonly capabilityDigest = broker.capabilityDigest;
    private claim?: string;
    mountClaim = () => this.claim;
    toolMeasurements = broker.toolMeasurements;
    releaseToolMeasurements = broker.releaseToolMeasurements;
    fileHistory = broker.fileHistory;
    authorizeLifecycle = broker.authorizeLifecycle;
    readWorkspaceContext = broker.readWorkspaceContext;
    warm = broker.warm;
    resolveCapabilities = broker.resolveCapabilities;
    acquire = (...args: unknown[]) => {
      this.claim = `claim-${broker.acquire.mock.calls.length + 1}`;
      return broker.acquire(...args);
    };
    prepare = broker.prepare;
    prepareV3 = broker.prepareV3;
    execute = broker.execute;
    executeV3 = broker.executeV3;
    acknowledgeV3 = broker.acknowledgeV3;
    cancel = broker.cancel;
    release = broker.release;
    releaseMount = broker.releaseMount;
    registerPublisher = broker.registerPublisher;
    acknowledge = broker.acknowledge;
    backgroundProcessStatus = broker.backgroundProcessStatus;
    status = broker.status;
    monitorControl = broker.monitorControl;
  },
}));
vi.mock(
  '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js')
      >();
    return {
      ...actual,
      assertManagedSessionDomainEnabled: (
        domain: Parameters<typeof actual.assertManagedSessionDomainEnabled>[0],
      ) => {
        if (domain === 'monitor_run' && !enablement.monitorRun) {
          throw new actual.ManagedSessionRecordError(
            'domain monitor_run is registered but not enabled for submission.',
          );
        }
        actual.assertManagedSessionDomainEnabled(domain);
      },
      assertManagedSessionChildRunKindEnabled: (kind: string) => {
        if (kind === 'shell' && !enablement.childRun) {
          throw new actual.ManagedSessionRecordError(
            'domain child_run kind shell is registered but not enabled for submission.',
          );
        }
        actual.assertManagedSessionChildRunKindEnabled(kind);
      },
    };
  },
);

let root: string;
let session: ManagedSession;
let harness: ReturnType<typeof createManagedHarnessHandle>;
let turn: HostedWorkspaceToolTurn;
let commit: ConstructorParameters<typeof HostedWorkspaceToolTurn>[4];
const messageFitsInline = vi.fn<
  ConstructorParameters<typeof HostedWorkspaceToolTurn>[5]
>(() => true);
let waiters: HostedApprovalWaiters;
let expectWritesStopped: boolean;
const fixtureAccessors = {
  get root() {
    return root;
  },
  set root(value: string) {
    root = value;
  },
  get session() {
    return session;
  },
  set session(value: ManagedSession) {
    session = value;
  },
  get harness() {
    return harness;
  },
  set harness(value: ReturnType<typeof createManagedHarnessHandle>) {
    harness = value;
  },
  get turn() {
    return turn;
  },
  set turn(value: HostedWorkspaceToolTurn) {
    turn = value;
  },
  get commit() {
    return commit;
  },
  set commit(value: ConstructorParameters<typeof HostedWorkspaceToolTurn>[4]) {
    commit = value;
  },
  messageFitsInline,
  get waiters() {
    return waiters;
  },
  set waiters(value: HostedApprovalWaiters) {
    waiters = value;
  },
  get expectWritesStopped() {
    return expectWritesStopped;
  },
  set expectWritesStopped(value: boolean) {
    expectWritesStopped = value;
  },
};
const { createTurn, createSearchTurn } = useHostedWorkspaceToolTurnFixture(
  broker,
  enablement,
  fixtureAccessors,
);

it('dispatches an ordinary brace pattern unchanged', async () => {
  // `*.{ts,tsx}` is ordinary input: expansion must not refuse it.
  turn = createSearchTurn();
  const call = {
    ...calls[0],
    name: 'glob',
    args: { pattern: 'src/*.{ts,tsx}' },
  };
  await turn.execute(
    [call],
    [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
    'model',
    new AbortController().signal,
  );
  const payload = JSON.parse(broker.execute.mock.calls[0][1]);
  expect(payload).toEqual({
    toolName: 'glob',
    input: { pattern: 'src/*.{ts,tsx}' },
  });
  await turn.consumeResults();
  await turn.finish();
});

it('treats a blank glob path as omitted and still dispatches', async () => {
  // The declaration marks `path` optional; an explicit blank must not read
  // as a traversal refusal (which would also poison every valid sibling
  // call in the batch).
  turn = createSearchTurn();
  const call = {
    ...calls[0],
    name: 'glob',
    args: { pattern: '**/*.ts', path: '' },
  };
  const responses = await turn.execute(
    [call],
    [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
    'model',
    new AbortController().signal,
  );
  expect(responses[0].functionResponse?.response?.['error']).toBeUndefined();
  expect(broker.execute).toHaveBeenCalledOnce();
  const payload = JSON.parse(broker.execute.mock.calls[0][1]);
  expect(payload.input).toEqual({ pattern: '**/*.ts' });
  await turn.consumeResults();
  await turn.finish();
});

it('treats a null glob path as omitted and still dispatches the whole batch', async () => {
  // `null` is one more provider encoding of an unset optional. Argument
  // validation is batch-wide, so refusing it as traversal would also cancel
  // the valid sibling call in the same turn.
  turn = createSearchTurn();
  const nullPath = {
    ...calls[0],
    name: 'glob',
    args: { pattern: '**/*.ts', path: null },
  };
  const sibling = { ...calls[1], name: 'glob', args: { pattern: '*.md' } };
  const responses = await turn.execute(
    [nullPath, sibling],
    [nullPath, sibling].map((call) => ({
      functionCall: { id: call.callId, name: call.name, args: call.args },
    })),
    'model',
    new AbortController().signal,
  );
  for (const response of responses)
    expect(response.functionResponse?.response?.['error']).toBeUndefined();
  expect(broker.execute).toHaveBeenCalledTimes(2);
  expect(JSON.parse(broker.execute.mock.calls[0][1]).input).toEqual({
    pattern: '**/*.ts',
  });
  await turn.consumeResults();
  await turn.finish();
});

it('truncates an oversized glob result to a fitting prefix with a narrowing hint', async () => {
  turn = createSearchTurn();
  messageFitsInline.mockImplementation(
    (type, messageParts) =>
      Buffer.byteLength(
        JSON.stringify({
          uuid: randomUUID(),
          parentUuid: null,
          sessionId: session.authority.sessionHeader.sessionKey.sessionId,
          timestamp: new Date().toISOString(),
          type,
          cwd: root,
          version: 'test',
          daemonPromptId: 'prompt',
          message: {
            role: type === 'assistant' ? 'model' : 'user',
            parts: messageParts,
          },
        }),
      ) <=
      64 * 1024,
  );
  const lines = Array.from(
    { length: 400 },
    (_, index) =>
      `src/file-${String(index).padStart(3, '0')}-${'x'.repeat(150)}.ts`,
  );
  broker.execute.mockResolvedValue({
    executionStatus: 'success',
    responseParts: [
      {
        text: `Found ${lines.length} file(s) matching "**/*.ts" in the workspace directory, sorted by modification time (newest first):\n---\n${lines.join('\n')}`,
      },
    ],
  });
  const publish = vi.spyOn(session.resources, 'publish');
  const call = {
    ...calls[0],
    name: 'glob',
    args: { pattern: '**/*.ts' },
  };
  const responses = await turn.execute(
    [call],
    [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
    'model',
    new AbortController().signal,
  );
  const response = responses[0].functionResponse?.response;
  expect(response?.['executionStatus']).toBe('success');
  expect(response?.['outputTruncated']).toBe(true);
  const output = response?.['output'];
  expect(typeof output).toBe('string');
  expect(output).toContain('file-000');
  expect(output).not.toContain('file-399');
  expect(output).toContain('Narrow the pattern or path.');
  expect(response).not.toHaveProperty('outputOmitted');
  const outcome = publish.mock.calls.find(
    ([kind]) => kind === 'managed-tool-outcome',
  )?.[1];
  expect(outcome?.byteLength).toBeLessThanOrEqual(64 * 1024);
  const receipt = (await session.sink.project()).at(-1);
  expect(receipt?.message?.parts).toEqual(
    JSON.parse(JSON.stringify(responses)),
  );
  expect(Buffer.byteLength(JSON.stringify(receipt))).toBeLessThanOrEqual(
    64 * 1024,
  );
  await turn.consumeResults();
  await turn.finish();
  expect(broker.execute).toHaveBeenCalledOnce();
  expect(broker.release).toHaveBeenCalledOnce();
});

it.each([
  ['file-first', false],
  ['file-last-with-shell', true],
] as const)(
  'refuses a mixed %s batch, then executes only the corrected call',
  async (_scenario, shell) => {
    turn = createTurn(shell);
    const invalid = {
      ...calls[0],
      callId: 'invalid-path',
      args: { file_path: '/private/secret-host-path' },
    };
    const sibling = shell
      ? {
          ...calls[0],
          callId: 'valid-shell',
          name: 'run_shell_command',
          args: { command: 'touch should-not-run' },
        }
      : {
          ...calls[0],
          callId: 'valid-write',
          name: 'write_file',
          args: { file_path: 'valid.txt', content: 'one effect' },
        };
    const batch = shell ? [sibling, invalid] : [invalid, sibling];
    const original = batch.map((call) => ({
      functionCall: { id: call.callId, name: call.name, args: call.args },
    }));
    const responses = await turn.execute(
      batch,
      original,
      'model',
      new AbortController().signal,
    );
    expect(responses.map((part) => part.functionResponse?.id)).toEqual(
      batch.map((call) => call.callId),
    );
    expect(
      responses.find((part) => part.functionResponse?.id === invalid.callId)
        ?.functionResponse?.response?.['error'],
    ).toContain('file_path');
    expect(
      responses.find((part) => part.functionResponse?.id === sibling.callId)
        ?.functionResponse?.response?.['error'],
    ).toContain('not executed');
    expect(JSON.stringify(responses)).not.toContain('invalid Shell arguments');
    expect((await session.sink.project()).map((record) => record.type)).toEqual(
      ['assistant', 'tool_result'],
    );
    expect(broker.acquire).not.toHaveBeenCalled();
    expect(broker.prepare).not.toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();
    expect(broker.registerPublisher).not.toHaveBeenCalled();
    await turn.consumeResults();

    const corrected = {
      ...sibling,
      callId: 'corrected-write',
      name: 'write_file',
      args: { file_path: 'valid.txt', content: 'one effect' },
    };
    await turn.execute(
      [corrected],
      [
        {
          functionCall: {
            id: corrected.callId,
            name: corrected.name,
            args: corrected.args,
          },
        },
      ],
      'model',
      new AbortController().signal,
    );
    await turn.consumeResults();
    await turn.finish();
    expect(broker.execute).toHaveBeenCalledOnce();
    expect(broker.release).toHaveBeenCalledOnce();
  },
);

it('keeps release failures recovery blocked', async () => {
  await turn.execute(calls, parts, 'model', new AbortController().signal);
  broker.release.mockRejectedValue(new Error('lost release'));
  await expect(turn.finish()).rejects.toBeInstanceOf(
    HostedToolRecoveryRequiredError,
  );
});

it('hands back only the Workspace mount on the recovery-block path', async () => {
  await turn.execute(calls, parts, 'model', new AbortController().signal);
  expect(broker.acquire).toHaveBeenCalledOnce();
  await turn.releaseForRecoveryBlock();
  // #13800: the mount lease goes back so later Sessions on the same
  // storage are never wedged by this turn's block; the Runtime Session
  // itself never sees the RELEASED-forever full release, and the handback
  // names the claim of the acquire that owes it.
  expect(broker.releaseMount).toHaveBeenCalledOnce();
  expect(broker.releaseMount).toHaveBeenCalledWith('claim-1');
  expect(broker.release).not.toHaveBeenCalled();
  // A repeated block-side handback is a no-op.
  await turn.releaseForRecoveryBlock();
  expect(broker.releaseMount).toHaveBeenCalledOnce();
});

it('keeps the block verdict deliverable when the mount handback fails, and keeps the handback owed until it lands', async () => {
  await turn.execute(calls, parts, 'model', new AbortController().signal);
  broker.releaseMount.mockRejectedValue(
    new HostedWorkspaceBrokerRejection(409, 'runtime_session_busy'),
  );
  const log = vi
    .spyOn(stdio, 'writeStderrLineSafe')
    .mockImplementation(() => {});
  vi.useFakeTimers();
  try {
    // The failure is logged, never thrown: the recovery-block verdict must
    // still reach the Session.
    await expect(turn.releaseForRecoveryBlock()).resolves.toBeUndefined();
    expect(broker.releaseMount).toHaveBeenCalledOnce();
    // Owed until it lands: the cadence keeps asking on a widening backoff
    // and then a steady one-minute tail instead of dropping the debt after
    // two gaps — the freeze stays honest while the turn's work is unproven.
    for (const [gap, calls] of [
      [1000, 2],
      [3000, 3],
      [5000, 4],
      [10000, 5],
      [30000, 6],
      [60000, 7],
      [60000, 8],
    ] as const) {
      await vi.advanceTimersByTimeAsync(gap);
      expect(broker.releaseMount).toHaveBeenCalledTimes(calls);
    }
    // One line for the repeated refusal, not one per minute.
    expect(log).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it('hands the mount back once a busy refusal settles', async () => {
  await turn.execute(calls, parts, 'model', new AbortController().signal);
  broker.releaseMount
    .mockRejectedValueOnce(
      new HostedWorkspaceBrokerRejection(409, 'runtime_session_busy'),
    )
    .mockResolvedValue(undefined);
  await turn.releaseForRecoveryBlock();
  expect(broker.releaseMount).toHaveBeenCalledOnce();
  await turn.blockMountRetry;
  expect(broker.releaseMount).toHaveBeenCalledTimes(2);
});

it.each([
  [503, 'runtime_reconciliation_required'],
  [409, 'runtime_session_conflict'],
  [409, 'runtime_admission_closed'],
  [409, 'workspace_writer_unproven'],
])(
  'makes one attempt for a final %s %s refusal without retrying',
  async (status, code) => {
    await turn.execute(calls, parts, 'model', new AbortController().signal);
    // A Session the Broker no longer holds, a claim a re-drive superseded,
    // a lifecycle drain that frees the mount itself, or a writer that never
    // proved it stopped: waiting settles none of them.
    broker.releaseMount.mockRejectedValue(
      new HostedWorkspaceBrokerRejection(status, code),
    );
    await turn.releaseForRecoveryBlock();
    expect(broker.releaseMount).toHaveBeenCalledOnce();
    await turn.blockMountRetry;
    expect(broker.releaseMount).toHaveBeenCalledOnce();
  },
);

it.each([
  ['a lost reply', () => new TypeError('fetch failed')],
  [
    "the Broker's internal error",
    () =>
      new HostedWorkspaceBrokerRejection(500, 'runtime_broker_internal_error'),
  ],
])('re-sends the handback after %s', async (_label, failure) => {
  await turn.execute(calls, parts, 'model', new AbortController().signal);
  broker.releaseMount
    .mockRejectedValueOnce(failure())
    .mockResolvedValue(undefined);
  await turn.releaseForRecoveryBlock();
  expect(broker.releaseMount).toHaveBeenCalledOnce();
  // Neither decided anything, and the holder-conditioned clear is
  // idempotent, so the chain re-sends on the cadence until it lands.
  await turn.blockMountRetry;
  expect(broker.releaseMount).toHaveBeenCalledTimes(2);
});

it('delivers the block verdict without waiting out a hung handback', async () => {
  await turn.execute(calls, parts, 'model', new AbortController().signal);
  let rejectFirst!: (cause: unknown) => void;
  broker.releaseMount
    .mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectFirst = reject;
        }),
    )
    .mockResolvedValue(undefined);
  vi.useFakeTimers();
  try {
    const verdict = turn.releaseForRecoveryBlock();
    await vi.advanceTimersByTimeAsync(2000);
    // The verdict proceeded on its own short bound, not on the Broker's
    // 30s fetch timeout; the attempt itself is still alive in the chain.
    await expect(verdict).resolves.toBeUndefined();
    expect(broker.releaseMount).toHaveBeenCalledOnce();
    rejectFirst(new TypeError('fetch failed'));
    await vi.advanceTimersByTimeAsync(1000);
    expect(broker.releaseMount).toHaveBeenCalledTimes(2);
    await turn.blockMountRetry;
  } finally {
    vi.useRealTimers();
  }
});

it('hands nothing back when the turn never sent an acquire', async () => {
  // Only an acquire's claim can name a mount: a turn blocked before its
  // first acquire holds nothing.
  await turn.releaseForRecoveryBlock();
  expect(broker.releaseMount).not.toHaveBeenCalled();
  expect(turn.blockMountRetry).toBeUndefined();
});

it('stops the owed handback when the daemon shuts down', async () => {
  const mountHandbacks = new Set<() => void>();
  const owned = new HostedWorkspaceToolTurn(
    { baseUrl: 'http://127.0.0.1:1', token: 'test', mountHandbacks },
    session,
    harness,
    'prompt',
    commit,
    messageFitsInline,
  );
  await owned.execute(calls, parts, 'model', new AbortController().signal);
  broker.releaseMount.mockRejectedValue(
    new HostedWorkspaceBrokerRejection(409, 'runtime_session_busy'),
  );
  vi.spyOn(stdio, 'writeStderrLineSafe').mockImplementation(() => {});
  await owned.releaseForRecoveryBlock();
  expect(mountHandbacks.size).toBe(1);
  for (const stop of mountHandbacks) stop();
  await owned.blockMountRetry;
  expect(mountHandbacks.size).toBe(0);
  expect(broker.releaseMount).toHaveBeenCalledOnce();
});

it('hands the mount back even when the acquire answer was lost after the grant', async () => {
  broker.acquire.mockRejectedValue(new TypeError('fetch failed'));
  await expect(
    turn.execute(calls, parts, 'model', new AbortController().signal),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  // The reply loss means no acquired flag — but the Broker may have
  // committed the claim, so the handback still runs under the claim the
  // request carried; the holder-conditioned clear is a no-op when nothing
  // was granted.
  await turn.releaseForRecoveryBlock();
  expect(broker.releaseMount).toHaveBeenCalledOnce();
  expect(broker.releaseMount).toHaveBeenCalledWith('claim-1');
});

it("hands the Hook and MCP lanes' Session-scoped mounts back through their own discipline", async () => {
  const mcpAttempt = vi.fn(async () => undefined);
  const mcpHandback = vi.fn(() => mcpAttempt);
  const mcpTurn = new HostedWorkspaceToolTurn(
    { baseUrl: 'http://127.0.0.1:1', token: 'test' },
    session,
    harness,
    'prompt',
    commit,
    messageFitsInline,
    undefined,
    undefined,
    undefined,
    {
      mcp: {
        broker: { ...broker, runtimeSessionId: 'mcp:session' },
        ensureReady: async () => undefined,
        refresh: async () => undefined,
        tools: () => [],
        toolInput: () => undefined,
        mountHandback: mcpHandback,
      } as unknown as import('./hosted-mcp-session.js').HostedMcpSession,
    },
  );
  await mcpTurn.releaseForRecoveryBlock();
  expect(mcpHandback).toHaveBeenCalledOnce();
  expect(mcpAttempt).toHaveBeenCalledOnce();
  const hookAttempt = vi.fn(async () => undefined);
  const hooksTurn = createTurn(false, undefined, {
    acquire: vi.fn(async () => undefined),
    mountHandback: () => hookAttempt,
  } as unknown as HostedHookSession);
  await hooksTurn.releaseForRecoveryBlock();
  expect(hookAttempt).toHaveBeenCalledOnce();
  // The lanes' Session-scoped mounts never go back through the turn's
  // own per-turn broker.
  expect(broker.releaseMount).not.toHaveBeenCalled();
});

it('keeps an empty Runtime error visible to the model instead of reporting success', async () => {
  broker.execute.mockResolvedValue({
    executionStatus: 'error',
    responseParts: [],
    error: { message: 'file missing' },
  });
  const result = await turn.execute(
    [calls[0]],
    [parts[0]],
    'model',
    new AbortController().signal,
  );
  expect(result[0].functionResponse?.response).toMatchObject({
    error: 'file missing',
    executionStatus: 'error',
  });
  expect(result[0].functionResponse?.response).not.toHaveProperty('output');
});

it.each([
  {
    label: 'UTF-8 output',
    result: {
      executionStatus: 'success',
      responseParts: [{ text: '中'.repeat(25_000) }],
    },
  },
  {
    label: 'JSON-escaped output',
    result: {
      executionStatus: 'success',
      responseParts: [{ text: '\\'.repeat(35_000) }],
    },
  },
  {
    label: 'Runtime error',
    result: {
      executionStatus: 'error',
      responseParts: [],
      error: { message: '中'.repeat(25_000) },
    },
  },
  {
    label: 'resident text output',
    resident: true,
    result: {
      executionStatus: 'success',
      responseParts: [{ text: '中'.repeat(25_000) }],
    },
  },
  {
    label: 'PDF pages',
    args: { file_path: 'document.pdf', pages: '1-3' },
    result: {
      executionStatus: 'success',
      responseParts: [{ text: '中'.repeat(25_000) }],
    },
  },
])(
  'persists a small receipt for oversized settled $label',
  async ({ result, args, resident }) => {
    if (resident) {
      broker.capabilityDigest = RESIDENT_WORKSPACE_CAPABILITY_DIGEST;
      turn = createTurn();
    }
    broker.execute.mockResolvedValue(result);
    const publish = vi.spyOn(session.resources, 'publish');
    const call = { ...calls[0], args: args ?? calls[0].args };
    const responses = await turn.execute(
      [call],
      [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
      'model',
      new AbortController().signal,
    );
    const response = responses[0].functionResponse?.response;
    expect(response?.['outputOmitted']).toBe(true);
    expect(response?.['executionStatus']).toBe(result.executionStatus);
    expect(response?.['error']).toContain('durable Session limit');
    if (resident) {
      expect(response?.['error']).toContain('smaller offset/limit range.');
      expect(response?.['error']).not.toContain('pages');
    } else {
      expect(response?.['error']).toContain('offset/limit range for text');
      expect(response?.['error']).toContain('pages range for PDFs');
    }
    expect(response).not.toHaveProperty('output');
    expect(response).not.toHaveProperty('runtimeError');
    const outcome = publish.mock.calls.find(
      ([kind]) => kind === 'managed-tool-outcome',
    )?.[1];
    expect(outcome?.byteLength).toBeLessThanOrEqual(64 * 1024);
    const receipt = (await session.sink.project()).at(-1);
    expect(receipt?.message?.parts).toEqual(
      JSON.parse(JSON.stringify(responses)),
    );
    expect(Buffer.byteLength(JSON.stringify(receipt))).toBeLessThanOrEqual(
      64 * 1024,
    );
    await turn.consumeResults();
    await turn.finish();
    expect(broker.execute).toHaveBeenCalledOnce();
    expect(broker.release).toHaveBeenCalledOnce();
  },
);

it.each(['workspace_busy', 'workspace_unavailable'])(
  'allows recovery acquisition to retry after a definite %s refusal',
  async (code) => {
    const refusal = new HostedWorkspaceBrokerRejection(409, code);
    broker.acquire.mockRejectedValueOnce(refusal);
    // Both production callers hand recovery the turn's AbortSignal, so the
    // fast classified refusal has to survive a live signal instead of turning
    // into a queue wait.
    await expect(
      turn.resumeCommittedResults(new AbortController().signal),
    ).rejects.toBe(refusal);
    await expect(turn.finish()).resolves.toBeUndefined();
    expect(broker.prepare).not.toHaveBeenCalled();
    expect(broker.release).not.toHaveBeenCalled();
    await turn.resumeCommittedResults(new AbortController().signal);
    expect(broker.acquire).toHaveBeenCalledTimes(2);
  },
);

it.each([
  new Error('lost recovery acquire response'),
  new HostedWorkspaceBrokerRejection(503, 'workspace_unavailable'),
  new HostedWorkspaceBrokerRejection(409, 'runtime_session_acquire_failed'),
])('keeps ambiguous recovery acquisition blocked: %s', async (cause) => {
  broker.acquire.mockRejectedValueOnce(cause);
  await expect(turn.resumeCommittedResults()).rejects.toBeInstanceOf(
    HostedToolRecoveryRequiredError,
  );
  await expect(turn.finish()).rejects.toBeInstanceOf(
    HostedToolRecoveryRequiredError,
  );
  expect(broker.release).not.toHaveBeenCalled();
});

it('allows another attempt after a definite workspace_unavailable acquire refusal', async () => {
  const refusal = new HostedWorkspaceBrokerRejection(
    409,
    'workspace_unavailable',
  );
  broker.acquire.mockRejectedValueOnce(refusal);
  await expect(
    turn.execute(calls, parts, 'model', new AbortController().signal),
  ).rejects.toBe(refusal);
  await expect(turn.finish()).resolves.toBeUndefined();
  expect(broker.prepare).not.toHaveBeenCalled();
  expect(broker.release).not.toHaveBeenCalled();
  expect(await session.sink.project()).toEqual([]);
  await turn.execute(calls, parts, 'model', new AbortController().signal);
  await turn.consumeResults();
  await turn.finish();
  expect(broker.acquire).toHaveBeenCalledTimes(2);
  expect(broker.release).toHaveBeenCalledOnce();
});

it('queues a definite workspace_busy acquire refusal until the mount frees', async () => {
  const log = vi
    .spyOn(stdio, 'writeStderrLineSafe')
    .mockImplementation(() => {});
  broker.acquire.mockRejectedValueOnce(
    new HostedWorkspaceBrokerRejection(409, 'workspace_busy'),
  );
  await turn.execute(calls, parts, 'model', new AbortController().signal);
  await turn.consumeResults();
  await turn.finish();
  expect(broker.acquire).toHaveBeenCalledTimes(2);
  expect(broker.release).toHaveBeenCalledOnce();
  expect(log).toHaveBeenCalledWith(
    expect.stringContaining(
      'waits for the Workspace mount held by another Session.',
    ),
  );
});

it('keeps polling across repeated workspace_busy refusals until the mount frees', async () => {
  const log = vi
    .spyOn(stdio, 'writeStderrLineSafe')
    .mockImplementation(() => {});
  broker.acquire
    .mockRejectedValueOnce(
      new HostedWorkspaceBrokerRejection(409, 'workspace_busy'),
    )
    .mockRejectedValueOnce(
      new HostedWorkspaceBrokerRejection(409, 'workspace_busy'),
    );
  await turn.execute(calls, parts, 'model', new AbortController().signal);
  await turn.consumeResults();
  await turn.finish();
  expect(broker.acquire).toHaveBeenCalledTimes(3);
  expect(broker.release).toHaveBeenCalledOnce();
  expect(log).toHaveBeenCalledTimes(1);
});

it('cancels a queued workspace_busy acquisition with the turn', async () => {
  const controller = new AbortController();
  broker.acquire.mockImplementation(async () => {
    queueMicrotask(() => controller.abort());
    throw new HostedWorkspaceBrokerRejection(409, 'workspace_busy');
  });
  const rejection = await turn
    .execute(calls, parts, 'model', controller.signal)
    .then(
      () => {
        throw new Error('expected the queued acquisition to reject');
      },
      (cause: unknown) => cause,
    );
  expect(rejection).toBe(controller.signal.reason);
  await expect(turn.finish()).resolves.toBeUndefined();
  expect(broker.prepare).not.toHaveBeenCalled();
  expect(broker.release).not.toHaveBeenCalled();
});

it('keeps an ambiguous queued-acquire failure recovery-blocking even when the turn is cancelled', async () => {
  const controller = new AbortController();
  broker.acquire
    .mockRejectedValueOnce(
      new HostedWorkspaceBrokerRejection(409, 'workspace_busy'),
    )
    .mockImplementationOnce(async () => {
      controller.abort();
      throw new Error('lost acquire response');
    });
  await expect(
    turn.execute(calls, parts, 'model', controller.signal),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  await expect(turn.finish()).rejects.toBeInstanceOf(
    HostedToolRecoveryRequiredError,
  );
  expect(broker.release).not.toHaveBeenCalled();
});

it.each([
  new Error('lost acquire response'),
  new HostedWorkspaceBrokerRejection(503, 'workspace_unavailable'),
  new HostedWorkspaceBrokerRejection(409, 'runtime_session_acquire_failed'),
])(
  'retains recovery blocking after ambiguous acquisition: %s',
  async (cause) => {
    broker.acquire.mockRejectedValueOnce(cause);
    await expect(
      turn.execute(calls, parts, 'model', new AbortController().signal),
    ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
    await expect(turn.finish()).rejects.toBeInstanceOf(
      HostedToolRecoveryRequiredError,
    );
    expect(broker.prepare).not.toHaveBeenCalled();
    expect(broker.release).not.toHaveBeenCalled();
  },
);
