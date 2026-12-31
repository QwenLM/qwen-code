/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { type ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { type ManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import { managedToolDigest } from '@qwen-code/qwen-code-core/tools/managed-tool-protocol.js';
import { type HttpToolPublicationOwner } from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import { readHostedFileHistory } from './hosted-file-history.js';
import { HostedShellPublisher } from './hosted-shell-publisher.js';
import {
  BROKER_CLAIM_WAIT_MS,
  HostedWorkspaceBrokerRejection,
} from './hosted-workspace-broker.js';
import {
  HostedWorkspaceToolTurn,
  HostedToolRecoveryRequiredError,
  HOSTED_WORKSPACE_FILE_TOOLS,
} from './hosted-workspace-tool-turn.js';
import type { HostedApprovalWaiters } from './hosted-tool-approval.js';
import * as stdio from './support/utils/stdioHelpers.js';
import { RESIDENT_WORKSPACE_CAPABILITY_DIGEST } from './managed-workspace-activation.js';
import {
  calls,
  parts,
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
const { createTurn } = setupHostedWorkspaceToolTurnFixture(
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
  const { start } = observeWait();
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
  expect(start).not.toHaveBeenCalled();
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

function observeWait() {
  const end = vi.fn();
  const start = vi.fn(() => end);
  turn = new HostedWorkspaceToolTurn(
    { baseUrl: 'http://127.0.0.1:1', token: 'test' },
    session,
    harness,
    'prompt',
    commit,
    messageFitsInline,
    undefined,
    undefined,
    undefined,
    { onWorkspaceWait: start },
  );
  return { start, end };
}

it('keeps polling across repeated workspace_busy refusals until the mount frees', async () => {
  const { start, end } = observeWait();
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
  expect(start).toHaveBeenCalledExactlyOnceWith(calls[0]);
  expect(end).toHaveBeenCalledOnce();
  expect(end).toHaveBeenCalledBefore(broker.prepare);
});

it('cancels a queued workspace_busy acquisition with the turn', async () => {
  const { end } = observeWait();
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
  expect(end).toHaveBeenCalledOnce();
  await expect(turn.finish()).resolves.toBeUndefined();
  expect(broker.prepare).not.toHaveBeenCalled();
  expect(broker.release).not.toHaveBeenCalled();
});

it('keeps an ambiguous queued-acquire failure recovery-blocking even when the turn is cancelled', async () => {
  const { end } = observeWait();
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
  expect(end).toHaveBeenCalledOnce();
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

it.each(['x'.repeat(70 * 1024), '中'.repeat(23 * 1024), '"'.repeat(17 * 1024)])(
  'checks the exact serialized argument resource before acquisition (%#)',
  async (content) => {
    const call = {
      ...calls[0],
      name: 'write_file',
      args: { file_path: 'file.txt', content },
    };
    await expect(
      turn.execute(
        [call],
        [
          {
            functionCall: { id: call.callId, name: call.name, args: call.args },
          },
        ],
        'model',
        new AbortController().signal,
      ),
    ).rejects.toThrow('inline Session Store limit');
    await expect(turn.finish()).resolves.toBeUndefined();
    expect(broker.acquire).not.toHaveBeenCalled();
    expect(broker.prepare).not.toHaveBeenCalled();
  },
);

it.each(['files', 'shell', 'mcp'])(
  'discloses the %s backup contract without changing shared or MCP tools',
  async (profile) => {
    const remote = { name: 'mcp_write', description: 'Remote server tool.' };
    const mcp = {
      broker,
      ensureReady: async () => undefined,
      refresh: async () => undefined,
      tools: () => [remote],
    };
    const original = structuredClone(HOSTED_WORKSPACE_FILE_TOOLS);
    const originalReadSchema = original[0].parametersJsonSchema as {
      properties: Record<string, unknown>;
    };
    const described = new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      harness,
      'prompt',
      commit,
      messageFitsInline,
      profile === 'shell'
        ? {
            resources: session.resources,
            assertWritable: async () => undefined,
          }
        : undefined,
      undefined,
      undefined,
      profile === 'mcp'
        ? {
            mcp: mcp as unknown as import('./hosted-mcp-session.js').HostedMcpSession,
          }
        : undefined,
    );
    const declarations = await described.declarations(
      new AbortController().signal,
    );
    for (const name of ['write_file', 'edit']) {
      const description = declarations.find(
        (tool) => tool.name === name,
      )?.description;
      if (profile === 'mcp') {
        expect(description).toContain('no file backups or undo');
        expect(description).not.toContain('preimages are backed up');
      } else {
        expect(description).toContain('preimages are backed up');
        expect(description).toContain('content or permissions');
        expect(description).toContain('same prompt');
        expect(description).toContain('validate a fresh backup');
      }
    }
    if (profile === 'shell')
      expect(
        declarations.find((tool) => tool.name === 'run_shell_command')
          ?.description,
      ).toContain('Shell file mutations are not backed up');
    else
      expect(
        declarations.find((tool) => tool.name === 'run_shell_command'),
      ).toBeUndefined();
    if (profile === 'mcp') {
      expect(declarations.map((tool) => tool.name)).toEqual([
        'read_file',
        'write_file',
        'edit',
        'web_fetch',
        'get_worker_info',
        'mcp_write',
      ]);
      expect(declarations.at(-1)).toEqual(remote);
    }
    expect(declarations.find((tool) => tool.name === 'read_file')).toEqual({
      ...original[0],
      parametersJsonSchema: {
        ...originalReadSchema,
        properties: {
          ...originalReadSchema.properties,
          pages: { type: ['string', 'null'], description: expect.any(String) },
        },
      },
    });
    expect(HOSTED_WORKSPACE_FILE_TOOLS).toEqual(original);
    await described.close();
  },
);

it.each(['refresh', 'warmup'] as const)(
  'aborts MCP %s without waiting for the original work to finish',
  async (phase) => {
    const pending = new Promise<void>(() => undefined);
    const refresh = vi.fn(() =>
      phase === 'refresh' ? pending : Promise.resolve(),
    );
    const mcp = {
      broker: { ...broker, runtimeSessionId: 'mcp:session' },
      ensureReady: () => (phase === 'warmup' ? pending : Promise.resolve()),
      refresh,
      tools: () => [],
    };
    const mcpTurn = new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      harness,
      'prompt',
      async () => randomUUID(),
      () => true,
      undefined,
      undefined,
      undefined,
      {
        mcp: mcp as unknown as import('./hosted-mcp-session.js').HostedMcpSession,
      },
    );
    const abort = new AbortController();
    const reason = new Error('cancelled test turn');
    const work =
      phase === 'refresh'
        ? mcpTurn.declarations(abort.signal)
        : mcpTurn.execute([], [], 'model', abort.signal);
    const observed = work.catch((cause: unknown) => cause);
    abort.abort(reason);
    await expect(observed).resolves.toBe(reason);
    expect(broker.prepare).not.toHaveBeenCalled();
    await expect(mcpTurn.execute([], [], 'model', abort.signal)).rejects.toBe(
      reason,
    );
  },
);

it('keeps native file tools in the MCP profile on their existing shared runtime', async () => {
  const mcp = {
    broker: { ...broker, runtimeSessionId: 'mcp:session' },
    ensureReady: async () => undefined,
    refresh: async () => undefined,
    tools: () => [],
    toolInput: () => undefined,
  };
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
      mcp: mcp as unknown as import('./hosted-mcp-session.js').HostedMcpSession,
    },
  );
  await mcpTurn.execute(calls, parts, 'model', new AbortController().signal);
  await mcpTurn.consumeResults();
  await mcpTurn.finish();
  expect(broker.execute).toHaveBeenCalledTimes(2);
  expect(broker.fileHistory).not.toHaveBeenCalled();
  expect(broker.release).not.toHaveBeenCalled();
});

it('backs up ordinary file tools on the shared Shell and MCP owner without releasing it at Turn completion', async () => {
  const mcp = {
    broker: { ...broker, runtimeSessionId: 'mcp:session' },
    ensureReady: async () => undefined,
    refresh: async () => undefined,
    tools: () => [{ name: 'mcp_echo', description: 'Fixture MCP tool.' }],
    toolInput: () => undefined,
  };
  const combined = new HostedWorkspaceToolTurn(
    { baseUrl: 'http://127.0.0.1:1', token: 'test' },
    session,
    harness,
    'prompt',
    commit,
    messageFitsInline,
    { resources: session.resources, assertWritable: async () => undefined },
    undefined,
    undefined,
    {
      mcp: mcp as unknown as import('./hosted-mcp-session.js').HostedMcpSession,
      profile: 'hosted-workspace-shell/1',
    },
  );
  const declarations = await combined.declarations(
    new AbortController().signal,
  );
  expect(declarations.map((tool) => tool.name)).toEqual(
    expect.arrayContaining([
      'read_file',
      'write_file',
      'edit',
      'run_shell_command',
      'mcp_echo',
    ]),
  );
  expect(
    declarations.find((tool) => tool.name === 'edit')?.description,
  ).toContain('preimages are backed up');
  await combined.execute(calls, parts, 'model', new AbortController().signal);
  await combined.consumeResults();
  await combined.finish();
  expect(
    broker.fileHistory.mock.calls.map(([operation]) => operation.action),
  ).toEqual(['bind', 'prepare', 'snapshot']);
  expect(await readHostedFileHistory(session)).toMatchObject({
    pendingTurn: null,
    pendingUndo: null,
  });
  expect(broker.release).not.toHaveBeenCalled();
});

it('executes against the declarations actually advertised before a catalog replacement', async () => {
  let name = 'mcp_old';
  const input = { toolName: 'managed_mcp_call', input: { pinned: 'original' } };
  const mcp = {
    broker: { ...broker, runtimeSessionId: 'mcp:session' },
    ensureReady: async () => undefined,
    refresh: async () => undefined,
    tools: () => [{ name, parametersJsonSchema: { type: 'object' } }],
    toolInput: vi.fn(() => input),
  };
  const mcpTurn = new HostedWorkspaceToolTurn(
    { baseUrl: 'http://127.0.0.1:1', token: 'test' },
    session,
    harness,
    'prompt',
    async () => randomUUID(),
    () => true,
    undefined,
    undefined,
    undefined,
    {
      mcp: mcp as unknown as import('./hosted-mcp-session.js').HostedMcpSession,
    },
  );
  expect(
    (await mcpTurn.declarations(new AbortController().signal)).at(-1)?.name,
  ).toBe('mcp_old');
  name = 'mcp_new';
  const call = { ...calls[0], name: 'mcp_old', args: { text: 'hello' } };
  await mcpTurn.execute(
    [call],
    [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
    'model',
    new AbortController().signal,
  );
  expect(broker.execute).toHaveBeenCalledWith(
    expect.any(String),
    JSON.stringify(input),
    expect.any(AbortSignal),
    630_000,
    true,
    false,
    BROKER_CLAIM_WAIT_MS,
  );
  expect(broker.prepare).toHaveBeenCalledWith(
    expect.any(String),
    expect.stringMatching(/^sha256:/u),
    undefined,
    'prompt',
    expect.any(AbortSignal),
  );
  expect(mcp.toolInput).toHaveBeenCalledWith(
    call.name,
    call.args,
    broker.prepare.mock.calls[0][0],
  );
  const intent = session.authority
    .eventsInSequenceRange(1, session.authority.committedSequence)
    .find((event) => event.kind === 'tool.intent');
  const saved = await session.resources.read(
    intent!.payload['toolDefinitionRef'] as unknown as ManagedSessionDurableRef,
  );
  expect(JSON.parse(saved.toString()).name).toBe('mcp_old');
  expect(
    (await mcpTurn.declarations(new AbortController().signal)).at(-1)?.name,
  ).toBe('mcp_new');
});

it('returns durable errors for a refused Shell batch and permits a corrected call', async () => {
  turn = createTurn(true);
  const shell = {
    ...calls[0],
    callId: 'background',
    name: 'run_shell_command',
    args: { command: 'sleep 2', is_background: true },
  };
  const batch = [calls[0], shell];
  const responses = await turn.execute(
    batch,
    batch.map((call) => ({
      functionCall: { id: call.callId, name: call.name, args: call.args },
    })),
    'model',
    new AbortController().signal,
  );
  expect(responses.map((part) => part.functionResponse?.id)).toEqual([
    calls[0].callId,
    shell.callId,
  ]);
  expect(responses[0].functionResponse?.response?.['error']).toContain(
    'not executed',
  );
  expect(responses[1].functionResponse?.response?.['error']).toContain(
    'foreground',
  );
  expect((await session.sink.project()).map((record) => record.type)).toEqual([
    'assistant',
    'tool_result',
  ]);
  expect((await session.sink.project()).at(-1)?.message?.parts).toEqual(
    JSON.parse(JSON.stringify(responses)),
  );
  expect(broker.acquire).not.toHaveBeenCalled();
  expect(broker.prepare).not.toHaveBeenCalled();
  expect(broker.execute).not.toHaveBeenCalled();
  expect(broker.registerPublisher).not.toHaveBeenCalled();
  await turn.consumeResults();
  const corrected = { ...shell, args: { command: 'printf hello' } };
  broker.execute.mockResolvedValue({
    executionStatus: 'not_started',
    responseParts: [],
    error: { message: 'command validation failed' },
    capture: null,
  });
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
  expect(JSON.parse(broker.execute.mock.calls[0][1]).input).toEqual({
    command: 'printf hello',
    is_background: false,
  });
  expect(broker.release).toHaveBeenCalledOnce();
});

it.each([
  [{ command: '' }, 'nonempty command'],
  [{ command: 'pwd', extra: true }, 'unsupported argument "extra"'],
  [{ command: 'pwd', description: 7 }, 'description must be a string'],
  [{ command: 'pwd', timeout: 0 }, 'timeout must be an integer'],
])('reports the invalid Shell argument %j', async (args, message) => {
  turn = createTurn(true);
  const call = { ...calls[0], name: 'run_shell_command', args };
  const responses = await turn.execute(
    [call],
    [{ functionCall: { id: call.callId, name: call.name, args } }],
    'model',
    new AbortController().signal,
  );
  expect(responses[0].functionResponse?.response?.['error']).toContain(message);
  expect(broker.acquire).not.toHaveBeenCalled();
});

it.each([[{ command: 'pwd', timeout: 0 }, 'timeout must be an integer']])(
  'returns a durable O2 refusal for invalid Shell arguments %j',
  async (args, message) => {
    const owner = {
      owner: vi.fn(),
      request: vi.fn(),
      rememberAdmission: vi.fn(),
    } as unknown as HttpToolPublicationOwner;
    turn = new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      harness,
      'prompt',
      commit,
      messageFitsInline,
      { owner, captureBytes: 1024 * 1024 },
    );
    const call = { ...calls[0], name: 'run_shell_command', args };
    const responses = await turn.execute(
      [call],
      [{ functionCall: { id: call.callId, name: call.name, args } }],
      'model',
      new AbortController().signal,
    );
    expect(responses[0].functionResponse?.response?.['error']).toContain(
      message,
    );
    expect((await session.sink.project()).map((record) => record.type)).toEqual(
      ['assistant', 'tool_result'],
    );
    expect(broker.acquire).not.toHaveBeenCalled();
    expect(broker.prepareV3).not.toHaveBeenCalled();
    expect(owner.request).not.toHaveBeenCalled();
  },
);

it('admits an explicit foreground marker on the publication-only Shell lane', async () => {
  // R2-2: the marker is judged by its VALUE. `is_background: false` names
  // the lane's only mode, so the control plane must hand it to the Broker
  // instead of refusing it a layer earlier; the Broker's own admission
  // judges the same value on the deferred_v3 payload.
  const owner = {
    owner: vi.fn(),
    request: vi.fn(),
    rememberAdmission: vi.fn(),
  } as unknown as HttpToolPublicationOwner;
  turn = new HostedWorkspaceToolTurn(
    { baseUrl: 'http://127.0.0.1:1', token: 'test' },
    session,
    harness,
    'prompt',
    commit,
    messageFitsInline,
    { owner, captureBytes: 1024 * 1024 },
  );
  broker.prepareV3.mockRejectedValue(
    new HostedWorkspaceBrokerRejection(
      409,
      'runtime_broker_execution_conflict',
    ),
  );
  const args = { command: 'pwd', is_background: false };
  const call = { ...calls[0], name: 'run_shell_command', args };
  await turn
    .execute(
      [call],
      [{ functionCall: { id: call.callId, name: call.name, args } }],
      'model',
      new AbortController().signal,
    )
    .catch(() => undefined);
  expect(broker.prepareV3).toHaveBeenCalledOnce();
  // The reserved input is the normalized one: an explicit boolean false.
  expect(broker.prepareV3.mock.calls[0]?.[1]).toBe(
    `sha256:${managedToolDigest({ command: 'pwd', is_background: false })}`,
  );
  expect(JSON.stringify(await session.sink.project())).not.toContain(
    'one foreground command',
  );
});

it('accepts the runtime foreground spelling is_background false', async () => {
  turn = createTurn(true);
  broker.execute.mockResolvedValue({
    executionStatus: 'not_started',
    responseParts: [],
    error: { message: 'command validation failed' },
    capture: null,
  });
  const args = { command: 'pwd', is_background: 'FaLsE' };
  const call = { ...calls[0], name: 'run_shell_command', args };
  await turn.execute(
    [call],
    [{ functionCall: { id: call.callId, name: call.name, args } }],
    'model',
    new AbortController().signal,
  );
  expect(broker.prepare).toHaveBeenCalledOnce();
  expect(JSON.parse(broker.execute.mock.calls[0][1])).toEqual({
    toolName: 'run_shell_command',
    input: { command: 'pwd', is_background: false },
  });
});

it('gives a long foreground Shell its requested timeout plus observation slack', async () => {
  turn = createTurn(true);
  broker.execute.mockResolvedValue({
    executionStatus: 'not_started',
    responseParts: [],
    error: { message: 'command validation failed' },
    capture: null,
  });
  const args = { command: 'pwd', timeout: 300_000 };
  const call = { ...calls[0], name: 'run_shell_command', args };
  const signal = new AbortController().signal;
  await turn.execute(
    [call],
    [{ functionCall: { id: call.callId, name: call.name, args } }],
    'model',
    signal,
  );
  expect(broker.execute).toHaveBeenCalledWith(
    expect.any(String),
    expect.any(String),
    signal,
    360_000,
    false,
    false,
    BROKER_CLAIM_WAIT_MS,
  );
});

it('registers a foreground shell capture under the mapped Runtime identity', async () => {
  // The wake-turn shape: the logical prompt id carries a colon, and the
  // Broker reports a different Runtime identity (this double reports
  // 'prompt'). The publisher's foreground guard compares the reference
  // identity; a raw-id third register argument would throw here.
  turn = new HostedWorkspaceToolTurn(
    { baseUrl: 'http://127.0.0.1:1', token: 'test' },
    session,
    harness,
    'arun_x:input',
    commit,
    messageFitsInline,
    { resources: session.resources, assertWritable: async () => undefined },
  );
  broker.prepare.mockResolvedValue('execution-shell');
  const manifest = await session.resources.publish(
    'managed-tool-result-manifest',
    Buffer.from('{}'),
  );
  const capture = {
    captureStatus: 'complete' as const,
    captureReason: null,
    manifest,
    previewTruncated: false,
    deliveryStatus: 'committed' as const,
  };
  broker.execute.mockResolvedValue({
    executionStatus: 'success',
    responseParts: [{ text: 'hi' }],
    capture,
  });
  const outcomeRef = await session.resources.publish(
    'managed-tool-outcome',
    Buffer.from('{}'),
  );
  vi.spyOn(HostedShellPublisher.prototype, 'receipt').mockResolvedValue({
    executionCallId: 'execution-shell',
    manifest,
    deliveryStatus: 'committed',
    historyRevision: 1,
    outcomeRef,
  });
  const register = vi.spyOn(HostedShellPublisher.prototype, 'register');
  const args = { command: 'pwd', is_background: false };
  const call = { ...calls[0], name: 'run_shell_command', args };
  const responses = await turn.execute(
    [call],
    [{ functionCall: { id: call.callId, name: call.name, args } }],
    'model',
    new AbortController().signal,
  );
  expect(register).toHaveBeenCalledOnce();
  // One pair, two axes: the mapped Runtime Session against the execution,
  // the logical prompt id against the checkpoint's identity. A mapped
  // promptId here is refused by the store, and the wake Shell's execution
  // goes unknown.
  expect(register.mock.calls[0]?.[0]).toMatchObject({
    reference: { sessionId: 'prompt', promptId: 'arun_x:input' },
  });
  expect(responses[0]?.functionResponse?.response?.['error']).toBeUndefined();
});

it('blocks recovery if the durable refusal cannot be committed', async () => {
  const original = commit;
  commit = async (...args) => {
    if (args[0] === 'tool_result') throw new Error('history write failed');
    return original(...args);
  };
  turn = createTurn(true);
  const call = {
    ...calls[0],
    name: 'run_shell_command',
    args: { command: 'x', is_background: true },
  };
  await expect(
    turn.execute(
      [call],
      [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
      'model',
      new AbortController().signal,
    ),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  await expect(turn.finish()).rejects.toBeInstanceOf(
    HostedToolRecoveryRequiredError,
  );
  expect(broker.acquire).not.toHaveBeenCalled();
});

it.each(['assistant', 'tool_result'] as const)(
  'blocks recovery when a file_path refusal %s commit fails',
  async (failedType) => {
    const original = commit;
    commit = async (...args) => {
      if (args[0] === failedType) throw new Error('history write failed');
      return original(...args);
    };
    turn = createTurn();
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
    expect(broker.acquire).not.toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();
  },
);
