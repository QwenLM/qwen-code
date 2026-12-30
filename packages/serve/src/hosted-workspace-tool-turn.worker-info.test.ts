/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, vi } from 'vitest';
import type { ToolCallRequestInfo } from '@qwen-code/qwen-code-core/core/turn.js';
import type { ManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import { readHostedApprovalContinuation } from './hosted-approval-continuation.js';
import {
  readHostedActionOptions,
  resolveHostedAction,
} from './hosted-tool-approval.js';
import {
  HostedToolRecoveryRequiredError,
  HostedWorkspaceToolTurn,
} from './hosted-workspace-tool-turn.js';
import type { HostedMcpSession } from './hosted-mcp-session.js';
import {
  answer,
  calls,
  setupHostedWorkspaceToolTurnFixture,
  type HostedBrokerMock,
  type HostedMessageFitsInline,
  type HostedTurnState,
} from './__tests__/hosted-workspace-tool-turn-fixture.js';

const broker = vi.hoisted(() => {
  const fns: Record<string, unknown> = { capabilityDigest: '' };
  return new Proxy(fns, {
    get: (t, k: string) => (k in t ? t[k] : (t[k] = vi.fn())),
  }) as unknown as HostedBrokerMock;
});
vi.mock('./hosted-workspace-broker.js', async (importOriginal) =>
  (
    await import('./__tests__/hosted-workspace-tool-turn-mocks.js')
  ).mockHostedWorkspaceBroker(importOriginal, broker),
);

let state: HostedTurnState;
const { createTurn, requested, actionIds } =
  setupHostedWorkspaceToolTurnFixture(
    broker,
    { childRun: true, monitorRun: true },
    () => state,
    (next) => {
      state = next;
    },
    vi.fn<HostedMessageFitsInline>(() => true),
  );
const signal = new AbortController().signal;
const info = { ...calls[0], name: 'get_worker_info', callId: 'info', args: {} };
const binding = {
  bindingId: 'binding',
  generation: '1',
  workspaceGeneration: '1',
};
const facts = { platform: 'linux', arch: 'arm64', shell: 'bash' };

function execute(...batch: ToolCallRequestInfo[]) {
  return state.turn.execute(
    batch,
    batch.map(({ callId, name, args }) => ({
      functionCall: { id: callId, name, args },
    })),
    'model',
    signal,
  );
}

it('reports the Worker shell label without granting a Shell tool or dispatching', async () => {
  const runtime = state.turn['broker'];
  runtime.runtime = binding;
  runtime.workerEnvironment = facts;
  const tools = await state.turn.declarations(signal);
  expect(
    tools.find((tool) => tool.name === info.name)?.parametersJsonSchema,
  ).toEqual({ type: 'object', properties: {}, additionalProperties: false });
  expect(tools.some((tool) => tool.name === 'run_shell_command')).toBe(false);
  const [result] = await execute(info);
  expect(result.functionResponse?.response).toMatchObject({
    workerEnvironment: facts,
    shellAvailable: false,
  });
  expect(broker.acquire).not.toHaveBeenCalled();
  expect(broker.prepare).not.toHaveBeenCalled();
  expect(broker.execute).not.toHaveBeenCalled();
  expect(broker.executeV3).not.toHaveBeenCalled();
  expect(
    (await state.session.sink.project()).slice(-2).map((entry) => entry.type),
  ).toEqual(['assistant', 'tool_result']);
});

it('reports unknown Worker facts independently of the declared Shell', async () => {
  state.turn = createTurn(true);
  state.turn['broker'].runtime = binding;
  const [result] = await execute(info);
  expect(result.functionResponse?.response).toMatchObject({
    workerEnvironment: null,
    shellAvailable: true,
  });
  expect(broker.prepareV3).not.toHaveBeenCalled();
});

it('rejects arguments before reading facts', async () => {
  state.turn['broker'].workerEnvironment = facts;
  const result = await execute({ ...info, args: { command: 'ignored' } });
  expect(JSON.stringify(result)).toContain('takes no arguments');
  expect(JSON.stringify(result)).not.toContain('arm64');
  expect(broker.prepare).not.toHaveBeenCalled();
});

it('uses the snapshot after mixed-batch acquisition, dispatching only read_file', async () => {
  const runtime = state.turn['broker'];
  runtime.runtime = binding;
  runtime.workerEnvironment = facts;
  broker.acquire.mockImplementationOnce(async () => {
    runtime.runtime = { ...binding, generation: '2' };
    runtime.workerEnvironment = undefined;
  });
  const results = await execute(info, calls[0]);
  expect(results.map((part) => part.functionResponse?.id)).toEqual([
    'info',
    'call-0',
  ]);
  expect(
    results[0].functionResponse?.response?.['workerEnvironment'],
  ).toBeNull();
  expect(broker.prepare).toHaveBeenCalledTimes(1);
  expect(broker.execute).toHaveBeenCalledTimes(1);
  expect(JSON.parse(broker.execute.mock.calls[0][1]).toolName).toBe(
    'read_file',
  );
});

it.each(['reject', 'pending'])(
  'does not depend on speculative warm: %s',
  async (mode) => {
    broker.warm.mockImplementationOnce(() =>
      mode === 'reject'
        ? Promise.reject(new Error('unavailable'))
        : new Promise<void>(() => {}),
    );
    state.turn = createTurn();
    const [result] = await execute(info);
    expect(result.functionResponse?.response).toMatchObject({
      workerEnvironment: null,
      shellAvailable: false,
    });
    expect(
      state.session.authority
        .eventsInSequenceRange(1, state.session.authority.committedSequence)
        .some((event) => event.kind === 'hosted.batch.planned'),
    ).toBe(false);
    expect(
      (await state.session.sink.project()).slice(-2).map((entry) => entry.type),
    ).toEqual(['assistant', 'tool_result']);
    broker.warm.mockRejectedValueOnce(new Error('unavailable'));
    await createTurn().resumeCommittedResults(signal);
    expect(broker.acquire).not.toHaveBeenCalled();
  },
  8000,
);

it.each(['1', '2'])(
  'accepts only MCP owner facts for the same generation (warm %s)',
  async (generation) => {
    const shared = {
      ...broker,
      runtimeSessionId: 'mcp:session',
      runtime: binding,
      warm: vi.fn(),
    };
    const mcp = {
      broker: shared,
      ensureReady: async () => undefined,
      refresh: async () => undefined,
      tools: () => [],
      toolInput: () => undefined,
    };
    broker.warm.mockImplementationOnce(async function (this: {
      runtime: typeof binding;
      workerEnvironment: typeof facts;
    }) {
      this.runtime = { ...binding, generation };
      this.workerEnvironment = facts;
    });
    state.turn = new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      state.session,
      state.harness,
      'prompt',
      state.commit,
      vi.fn<HostedMessageFitsInline>(() => true),
      undefined,
      undefined,
      undefined,
      { mcp: mcp as unknown as HostedMcpSession },
    );
    const [result] = await execute(info);
    expect(result.functionResponse?.response?.['workerEnvironment']).toEqual(
      generation === '1' ? facts : null,
    );
    expect(shared.runtime).toBe(binding);
    expect(shared.warm).not.toHaveBeenCalled();
    expect(broker.acquire).not.toHaveBeenCalled();
  },
);

it('keeps the saved approval binding without waiting for warm or inventing an owner', async () => {
  const { session, waiters, harness } = state;
  vi.spyOn(waiters, 'wait').mockRejectedValueOnce(
    new Error('Harness replaced'),
  );
  state.turn = createTurn(false, { mode: 'default' });
  state.turn['broker'].runtime = binding;
  await expect(execute(info)).rejects.toBeInstanceOf(
    HostedToolRecoveryRequiredError,
  );
  const [id] = actionIds();
  const options = await readHostedActionOptions(
    session,
    session.authority.action(id)!,
  );
  if (options.v !== 3) throw new Error('Missing saved approval');
  await resolveHostedAction(session, waiters, id, answer('allow'));
  await harness.resolveDurableWait();
  const saved = await readHostedApprovalContinuation(
    session,
    options.continuationRef!,
    'prompt',
  );
  expect(saved.plan.runtime).toMatchObject(binding);
  broker.warm.mockImplementationOnce(() => new Promise<void>(() => {}));
  const turn = createTurn(false, { mode: 'default' });
  const [result] = await turn.resumeSavedNativeBatch(saved, 1, signal);
  expect(result.functionResponse?.response?.['workerEnvironment']).toBeNull();
  expect(actionIds()).toEqual([id]);
  expect(turn['broker'].runtime).toBeUndefined();
  const planned = session.authority
    .eventsInSequenceRange(1, session.authority.committedSequence)
    .findLast((event) => event.kind === 'hosted.batch.planned')!;
  const final = await readHostedApprovalContinuation(
    session,
    planned.payload['planRef'] as unknown as ManagedSessionDurableRef,
    'prompt',
  );
  expect(final.plan.runtime).toEqual(saved.plan.runtime);
  expect(final.plan.stage).toBe('final');
});

it('honors the normal approval decision', async () => {
  state.turn = createTurn(false, { mode: 'default' });
  state.turn['broker'].runtime = binding;
  state.turn['broker'].workerEnvironment = facts;
  const running = execute(info);
  const id = await requested();
  await resolveHostedAction(state.session, state.waiters, id, answer('deny'));
  const [result] = await running;
  expect(result.functionResponse?.response?.['error']).toBeTruthy();
  expect(JSON.stringify(result)).not.toContain('arm64');
});

it('reuses committed answers and never attaches another binding’s facts to a resumed call', async () => {
  const { session, commit } = state;
  let count = 0;
  state.commit = async (...args) => {
    if (args[0] === 'tool_result' && ++count === 2)
      throw new Error('lost second result');
    return commit(...args);
  };
  state.turn = createTurn();
  state.turn['broker'].runtime = binding;
  state.turn['broker'].workerEnvironment = facts;
  await expect(
    execute(info, { ...info, callId: 'second' }),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  expect(count).toBe(2);
  const planned = session.authority
    .eventsInSequenceRange(1, session.authority.committedSequence)
    .findLast((event) => event.kind === 'hosted.batch.planned')!;
  const saved = await readHostedApprovalContinuation(
    session,
    planned.payload['planRef'] as unknown as ManagedSessionDurableRef,
    'prompt',
  );
  state.commit = commit;
  broker.warm.mockRejectedValueOnce(new Error('unavailable'));
  state.turn = createTurn();
  state.turn['broker'].runtime = { ...binding, workspaceGeneration: '2' };
  state.turn['broker'].workerEnvironment = { ...facts, arch: 'x64' };
  const results = await state.turn.resumeSavedNativeBatch(saved, 2, signal);
  expect(
    results.map(
      (part) => part.functionResponse?.response?.['workerEnvironment'],
    ),
  ).toEqual([facts, null]);
  expect(
    (await session.sink.project()).filter(
      (entry) => entry.type === 'tool_result',
    ),
  ).toHaveLength(2);
  expect(broker.acquire).not.toHaveBeenCalled();
  expect(broker.prepare).not.toHaveBeenCalled();
});
