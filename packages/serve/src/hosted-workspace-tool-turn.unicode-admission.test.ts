/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, vi } from 'vitest';
import { type ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import type { ToolCallRequestInfo } from '@qwen-code/qwen-code-core/core/turn.js';
import { type HttpToolPublicationOwner } from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import type { HostedHookSession } from './hosted-hook-session.js';
import {
  HostedWorkspaceToolTurn,
  HostedToolRecoveryRequiredError,
} from './hosted-workspace-tool-turn.js';
import type { HostedApprovalWaiters } from './hosted-tool-approval.js';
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
const { createTurn, hookSession } = setupHostedWorkspaceToolTurnFixture(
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

it('executes corrected Unicode after a refused batch with exact command bytes', async () => {
  turn = createTurn(true);
  const invalid = {
    ...calls[0],
    name: 'run_shell_command',
    args: { command: '\ud800' },
  };
  const run = (call: ToolCallRequestInfo) =>
    turn.execute(
      [call],
      [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
      'model',
      new AbortController().signal,
    );
  await run(invalid);
  await turn.consumeResults();
  broker.execute.mockResolvedValue({
    executionStatus: 'not_started',
    responseParts: [],
    error: { message: 'fixture stop' },
    capture: null,
  });
  const args = {
    command: ' printf 中文😀é\\ud800\x1b\x01\x7f\u2028\u2029 ',
    description: '中文😀',
  };
  await run({ ...invalid, callId: 'corrected-unicode', args });
  const input = JSON.parse(broker.execute.mock.calls[0][1]).input;
  expect(input).toEqual({ ...args, is_background: false });
  expect(broker.execute).toHaveBeenCalledOnce();
  await turn.consumeResults();
  await turn.finish();
  expect(broker.release).toHaveBeenCalledOnce();
});

it('refuses an oversized assistant record on the early Unicode refusal path', async () => {
  turn = createTurn(true);
  const call = {
    ...calls[0],
    name: 'run_shell_command',
    args: { command: '\ud800' },
  };
  messageFitsInline.mockImplementation((type) => type !== 'assistant');
  await expect(
    turn.execute(
      [call],
      [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
      'model',
      new AbortController().signal,
    ),
  ).rejects.toThrow(
    'Hosted assistant record exceeds the inline Session Store limit.',
  );
  expect(await session.sink.project()).toEqual([]);
});

it('refuses an oversized tool refusal on the early Unicode refusal path', async () => {
  turn = createTurn(true);
  const call = {
    ...calls[0],
    name: 'run_shell_command',
    args: { command: '\ud800' },
  };
  messageFitsInline.mockImplementation((type) => type !== 'tool_result');
  await expect(
    turn.execute(
      [call],
      [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
      'model',
      new AbortController().signal,
    ),
  ).rejects.toThrow(
    'Hosted tool refusal exceeds the inline Session Store limit.',
  );
  expect(await session.sink.project()).toEqual([]);
});

it.each([false, true])(
  'preserves an acquired owner for a later Unicode refusal (commit failure: %s)',
  async (failCommit) => {
    const original = commit;
    let resultCommits = 0;
    commit = async (...args) => {
      if (args[0] === 'tool_result' && ++resultCommits === 2 && failCommit)
        throw new Error('refusal commit failed');
      return original(...args);
    };
    turn = createTurn(true);
    await turn.execute(
      [calls[0]],
      [parts[0]],
      'model',
      new AbortController().signal,
    );
    await turn.consumeResults();
    const call = {
      ...calls[0],
      callId: 'later-invalid',
      name: 'run_shell_command',
      args: { command: '\ud800' },
    };
    const execution = turn.execute(
      [call],
      [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
      'model',
      new AbortController().signal,
    );
    if (failCommit)
      await expect(execution).rejects.toBeInstanceOf(
        HostedToolRecoveryRequiredError,
      );
    else {
      const response = await execution;
      expect(response[0].functionResponse?.response?.['error']).toContain(
        'unpaired UTF-16 surrogate',
      );
      await turn.consumeResults();
    }
    expect(broker.acquire).toHaveBeenCalledOnce();
    expect(broker.execute).toHaveBeenCalledOnce();
    expect(broker.release).not.toHaveBeenCalled();
    if (failCommit)
      await expect(turn.finish()).rejects.toBeInstanceOf(
        HostedToolRecoveryRequiredError,
      );
    else await turn.finish();
    expect(broker.release).toHaveBeenCalledTimes(failCommit ? 0 : 1);
  },
);

it.each(
  [false, true].flatMap((publication) =>
    [1, 2].flatMap((version) =>
      ['command', 'description'].flatMap((field) =>
        ['\ud800', '\udc00', '😀\ud800', '\udc00\ud800'].flatMap((value) =>
          [false, true].map((invalidLast) => ({
            publication,
            version,
            field,
            value,
            invalidLast,
          })),
        ),
      ),
    ),
  ),
)(
  'durably refuses malformed Shell Unicode before Hooks and acquisition: %j',
  async ({ publication, version, field, value, invalidLast }) => {
    const owner = {
      owner: vi.fn(),
      request: vi.fn(),
      rememberAdmission: vi.fn(),
    } as unknown as HttpToolPublicationOwner;
    const fire = vi.fn<HostedHookSession['fire']>();
    const makeTurn = () =>
      new HostedWorkspaceToolTurn(
        { baseUrl: 'http://127.0.0.1:1', token: 'test' },
        session,
        harness,
        'prompt',
        commit,
        messageFitsInline,
        publication
          ? { owner, captureBytes: 1024 }
          : {
              resources: session.resources,
              assertWritable: async () => undefined,
            },
        undefined,
        { settings: { mode: 'default', timeoutMs: 100 }, waiters },
        {
          hooks: hookSession(fire),
          profile: 'hosted-workspace-shell/' + version,
        },
      );
    turn = makeTurn();
    const invalid = {
      ...calls[0],
      name: 'run_shell_command',
      args: { command: 'printf valid', [field]: value },
    };
    const siblingShell = {
      ...invalid,
      callId: 'valid-shell',
      args: { command: 'pwd' },
    };
    const siblingWrite = {
      ...calls[1],
      name: 'write_file',
      args: { file_path: 'sibling.txt', content: 'unexecuted' },
    };
    const batch = invalidLast
      ? [siblingShell, siblingWrite, invalid]
      : [invalid, siblingShell, siblingWrite];
    const invalidIndex = invalidLast ? 2 : 0;
    const input = batch.map((call) => ({
      functionCall: { id: call.callId, name: call.name, args: call.args },
    }));
    const responses = await turn.execute(
      batch,
      input,
      'model',
      new AbortController().signal,
    );
    expect(responses.map((part) => part.functionResponse?.id)).toEqual(
      batch.map((call) => call.callId),
    );
    expect(responses[invalidIndex].functionResponse?.response?.['error']).toBe(
      'Hosted Shell ' +
        field +
        ' contains an unpaired UTF-16 surrogate. Provide valid Unicode and retry.',
    );
    for (const [index, response] of responses.entries())
      if (index !== invalidIndex)
        expect(response.functionResponse?.response?.['error']).toContain(
          'not executed',
        );
    expect(fire).not.toHaveBeenCalled();
    expect(broker.acquire).not.toHaveBeenCalled();
    expect(broker.registerPublisher).not.toHaveBeenCalled();
    expect(broker.prepare).not.toHaveBeenCalled();
    expect(broker.prepareV3).not.toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();
    expect(owner.request).not.toHaveBeenCalled();
    const history = await session.sink.project();
    expect(history.map((entry) => entry.type)).toEqual([
      'assistant',
      'tool_result',
    ]);
    expect(history[0].message?.parts).toEqual(input);
    expect(history[1].message?.parts).toEqual(
      JSON.parse(JSON.stringify(responses)),
    );
    const restored = makeTurn();
    expect(
      await restored.resumeHookResults(
        responses,
        'model',
        new AbortController().signal,
      ),
    ).toEqual(responses);
    expect(await session.sink.project()).toEqual(history);
    await expect(
      restored.resumeHookResults(
        responses.slice(0, 1),
        'model',
        new AbortController().signal,
      ),
    ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
    expect(fire).not.toHaveBeenCalled();
    await turn.finish();
    await restored.close();
  },
);

it.each([
  {
    name: 'run_shell_command',
    args: { command: 'pwd', timeout: 0 },
    error: 'Hosted Shell timeout must be an integer from 1 to 600000 ms.',
  },
  {
    name: 'run_shell_command',
    args: { command: 'pwd', description: 7 },
    error: 'Hosted Shell description must be a string.',
  },
])(
  'preserves the $name validation error beside malformed Unicode',
  async ({ name, args, error }) => {
    turn = createTurn(true);
    const batch = [
      { ...calls[0], name, args },
      { ...calls[1], name: 'run_shell_command', args: { command: '\ud800' } },
    ];
    const responses = await turn.execute(
      batch,
      batch.map((call) => ({
        functionCall: { id: call.callId, name: call.name, args: call.args },
      })),
      'model',
      new AbortController().signal,
    );
    expect(responses[0].functionResponse?.response?.['error']).toContain(error);
    expect(responses[1].functionResponse?.response?.['error']).toContain(
      'unpaired UTF-16 surrogate',
    );
    expect((await session.sink.project())[1].message?.parts).toEqual(
      JSON.parse(JSON.stringify(responses)),
    );
    expect(broker.acquire).not.toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();
  },
);

it.each([false, true])(
  'replays a Unicode refusal with optional sibling args (omitted: %s)',
  async (omitted) => {
    const fire = vi.fn<HostedHookSession['fire']>();
    const makeTurn = () =>
      createTurn(true, { mode: 'default' }, hookSession(fire));
    turn = makeTurn();
    const batch = [
      { ...calls[0], name: 'run_shell_command', args: { command: '\ud800' } },
      { ...calls[1], name: 'read_file', args: {} },
    ];
    const input = batch.map((call, index) => ({
      functionCall: {
        id: call.callId,
        name: call.name,
        ...(omitted && index === 1 ? {} : { args: call.args }),
      },
    }));
    const responses = await turn.execute(
      batch,
      input,
      'model',
      new AbortController().signal,
    );
    expect(responses[0].functionResponse?.response?.['error']).toContain(
      'unpaired UTF-16 surrogate',
    );
    expect(responses[1].functionResponse?.response?.['error']).toContain(
      'require file_path',
    );
    const restored = makeTurn();
    expect(
      await restored.resumeHookResults(
        responses,
        'model',
        new AbortController().signal,
      ),
    ).toEqual(responses);
    expect((await session.sink.project())[0].message?.parts).toEqual(input);
    expect(fire).not.toHaveBeenCalled();
    expect(broker.acquire).not.toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();
    await turn.finish();
    await restored.close();
  },
);

it.each([false, true])(
  'checks malformed Shell before permission Hooks on an MCP turn (declared: %s)',
  async (declared) => {
    const fire = vi.fn<HostedHookSession['fire']>();
    const mcp = {
      broker: { ...broker, runtimeSessionId: 'prompt' },
      ensureReady: async () => undefined,
      refresh: vi.fn(async () => undefined),
      tools: () => [],
      toolInput: () => undefined,
    };
    turn = new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      harness,
      'prompt',
      commit,
      messageFitsInline,
      declared
        ? {
            resources: session.resources,
            assertWritable: async () => undefined,
          }
        : undefined,
      undefined,
      { settings: { mode: 'default', timeoutMs: 100 }, waiters },
      {
        profile: declared
          ? 'hosted-workspace-shell/1'
          : 'hosted-workspace-files/1',
        hooks: hookSession(fire),
        mcp: mcp as unknown as import('./hosted-mcp-session.js').HostedMcpSession,
      },
    );
    const call = {
      ...calls[0],
      name: 'run_shell_command',
      args: { command: '\ud800' },
    };
    const batch = declared ? [call, calls[1]] : [call];
    const execution = turn.execute(
      batch,
      batch.map((item) => ({
        functionCall: { id: item.callId, name: item.name, args: item.args },
      })),
      'model',
      new AbortController().signal,
    );
    if (declared) {
      const responses = await execution;
      expect(responses[0].functionResponse?.response?.['error']).toContain(
        'unpaired UTF-16 surrogate',
      );
      expect(responses[1].functionResponse?.response?.['error']).toContain(
        'not executed',
      );
      expect((await session.sink.project()).map((entry) => entry.type)).toEqual(
        ['assistant', 'tool_result'],
      );
      await turn.finish();
    } else {
      await expect(execution).rejects.toThrow(
        'Hosted Workspace profile refused a tool call.',
      );
      expect(await session.sink.project()).toEqual([]);
    }
    expect(mcp.refresh).toHaveBeenCalled();
    expect(fire).not.toHaveBeenCalled();
    expect(broker.acquire).not.toHaveBeenCalled();
    expect(broker.prepare).not.toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();
    expect(broker.release).not.toHaveBeenCalled();
  },
);

it.each(
  ['assistant', 'tool_result'].flatMap((failedType) =>
    [false, true].map((lostReply) => ({ failedType, lostReply })),
  ),
)(
  'keeps malformed Shell Unicode recovery blocked after $failedType commit failure (lost reply: $lostReply)',
  async ({ failedType, lostReply }) => {
    const original = commit;
    commit = async (...args) => {
      if (args[0] === failedType) {
        if (lostReply) await original(...args);
        throw new Error('lost Unicode refusal commit');
      }
      return original(...args);
    };
    turn = createTurn(true);
    const call = {
      ...calls[0],
      name: 'run_shell_command',
      args: { command: '\ud800' },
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
    ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
    await expect(turn.finish()).rejects.toBeInstanceOf(
      HostedToolRecoveryRequiredError,
    );
    expect(broker.acquire).not.toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();
    const history = await session.sink.project();
    expect(history.map((entry) => entry.type)).toEqual(
      failedType === 'assistant'
        ? lostReply
          ? ['assistant']
          : []
        : lostReply
          ? ['assistant', 'tool_result']
          : ['assistant'],
    );
  },
);
