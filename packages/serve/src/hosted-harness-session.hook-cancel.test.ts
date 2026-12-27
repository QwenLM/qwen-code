/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  PROMPT_ID,
  SESSION_ID,
  app,
  headers,
  hookPin,
  settleTimeoutMs,
  state,
  store,
  useHostedTextSession,
} from './hosted-harness-session.test-helper.js';
import {
  BOOT_ID_2,
  CALL,
  FILE_PROFILE,
  replacementApp,
  replacementHeaders,
  spyOnAcquire,
  storeFor,
} from './hosted-harness-session-takeover.test-helper.js';
import { createHash } from 'node:crypto';
import path from 'node:path';
import supertest from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { HookEventName } from '@qwen-code/qwen-code-core/hooks/types.js';
import { LocalJsonlManagedSessionJournalStore } from '@qwen-code/qwen-code-core/managed-runtime/local-jsonl-managed-session-journal-store.js';
import { LocalManagedSessionAuthority } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-authority.js';
import type {
  ManagedHookControl,
  ManagedHookOperationView,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-protocol.js';
import type { ManagedToolResultPayload } from './managed-runtime-tool-executor.js';
import {
  HostedWorkspaceBroker,
  HostedWorkspaceBrokerExecutionUnresolved,
  HostedWorkspaceBrokerRejection,
} from './hosted-workspace-broker.js';

const NEXT_PROMPT_ID = '44444444-4444-4444-8444-444444444444';
const EXECUTION_ID = '66666666-6666-4666-8666-666666666666';
const SECOND_EXECUTION_ID = '77777777-7777-4777-8777-777777777777';
const RUNTIME = {
  bindingId: 'binding',
  generation: '1',
  workspaceGeneration: '1',
};

async function journal() {
  const { events } = await LocalJsonlManagedSessionJournalStore.read({
    transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
    runtimeBaseDir: state.root,
    sessionKey: {
      tenantId: 'tenant',
      workspaceId: 'workspace',
      sessionId: SESSION_ID,
    },
  });
  return events;
}

async function outcomeOf(turnId: string) {
  return (await journal()).find(
    (event) =>
      event.kind === 'turn.settled' && event.payload['turnId'] === turnId,
  )?.payload['outcome'];
}

async function actionStates() {
  return (await journal())
    .filter(({ kind }) => kind.startsWith('action.'))
    .map(({ payload }) => payload['state']);
}

function promptBody(promptId: string) {
  const prompt = [{ type: 'text', text: 'hello' }];
  return {
    prompt,
    promptId,
    payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
  };
}

describe('Hosted Harness cancellation of a lost Hook Turn', () => {
  useHostedTextSession();

  let controls: ManagedHookControl[];
  let held: HookEventName | undefined;
  let answerHeld: (operation: ManagedHookControl) => ManagedHookOperationView;

  beforeEach(() => {
    controls = [];
    held = undefined;
    state.allowUnsealedTakeover = true;
    vi.spyOn(HostedWorkspaceBroker.prototype, 'warm').mockResolvedValue();
    spyOnAcquire().mockImplementation(async function (
      this: HostedWorkspaceBroker,
    ) {
      this.runtime = RUNTIME;
    });
    vi.spyOn(HostedWorkspaceBroker.prototype, 'release').mockResolvedValue();
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'authorizeLifecycle',
    ).mockResolvedValue();
    const heldIds = new Set<string>();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'hookControl').mockImplementation(
      async (operation) => {
        controls.push(operation);
        if (operation.kind === 'hook-catalog')
          return {
            operationId: operation.operationId,
            state: 'settled',
            catalog: {
              ...operation.pin,
              hooks: [
                HookEventName.UserPromptSubmit,
                HookEventName.PreToolUse,
                HookEventName.Stop,
              ].map((eventName) => ({
                hookId: eventName,
                eventName,
                sequential: false,
                async: false,
                failClosed: false,
                onceKey: null,
                config: { type: 'command' as const },
              })),
            },
          };
        const operationId =
          operation.kind === 'hook-execute'
            ? operation.operationId
            : operation.targetOperationId;
        if (operation.kind === 'hook-execute' && operation.hookId === held) {
          heldIds.add(operationId);
          return { operationId, state: 'running' };
        }
        if (heldIds.has(operationId)) return answerHeld(operation);
        return {
          operationId,
          state: 'settled',
          result: { success: true, outcome: 'success', duration: 0 },
        };
      },
    );
  });

  const executed = () =>
    controls.filter(({ kind }) => kind === 'hook-execute').length;

  /** The old host is never closed: its writer is only taken over. */
  async function loseTurn(
    reached: () => void | Promise<void>,
    {
      claim = 'attach' as 'attach' | 'cancel' | 'recover',
      approvalMode = 'yolo',
      toolProfile = FILE_PROFILE as string,
      deadlineMs = undefined as number | undefined,
      instanceId = undefined as string | undefined,
    } = {},
  ) {
    const server = await app(true);
    const created = await headers(supertest(server).post('/session'))
      .send({
        sessionId: SESSION_ID,
        sessionScope: 'thread',
        managedSessionStore: store(),
        toolProfile,
        approvalMode,
        hookCatalog: hookPin,
      })
      .expect(200);
    await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
      .set('X-Qwen-Client-Id', created.body.clientId)
      .send({ ...promptBody(PROMPT_ID), deadlineMs })
      .expect(202);
    await vi.waitFor(reached, { timeout: settleTimeoutMs() });

    const replacement = await replacementApp(instanceId);
    const load = (cancellation = true, drive = false, placementEpoch = 1) =>
      replacementHeaders(
        supertest(replacement).post(`/session/${SESSION_ID}/load`),
      ).send({
        managedSessionStore: {
          ...storeFor(BOOT_ID_2),
          ...(instanceId && { writerToken: 'a'.repeat(32) }),
        },
        toolProfile,
        hookCatalog: hookPin,
        ...(instanceId && {
          harnessPlacement: {
            instanceId,
            bootId: BOOT_ID_2,
            placementEpoch,
          },
        }),
        ...(drive
          ? { driveRuntimeRecovery: true }
          : { passiveManagedRuntimeRecovery: true }),
        ...(cancellation
          ? { cancellationTakeover: true, cancellationPromptId: PROMPT_ID }
          : {}),
      });
    // Only a load that recovers or cancels may attach a Turn with a tool.
    const claimed = await load(false);
    expect(claimed.status).toBe(claim === 'attach' ? 200 : 409);
    const { clientId } = (
      claim === 'attach'
        ? claimed
        : await load(claim === 'cancel', claim === 'recover').expect(200)
    ).body;
    const owner = <T extends supertest.Test>(request: T) =>
      replacementHeaders(request).set('X-Qwen-Client-Id', clientId as string);
    const blocked = async () =>
      (
        await owner(
          supertest(replacement).get(`/session/${SESSION_ID}/status`),
        ).expect(200)
      ).body.recoveryBlocked;
    expect(await blocked()).toBe(claim !== 'recover');
    const takesNextMessage = async () => {
      expect(await blocked()).toBe(false);
      await owner(supertest(replacement).post(`/session/${SESSION_ID}/prompt`))
        .send(promptBody(NEXT_PROMPT_ID))
        .expect(202);
      await vi.waitFor(
        async () => expect(await outcomeOf(NEXT_PROMPT_ID)).toBe('completed'),
        { timeout: settleTimeoutMs() },
      );
    };
    return { replacement, load, owner, blocked, takesNextMessage };
  }

  it('settles a Turn whose reply was cut off', async () => {
    state.model.mockImplementationOnce(() => new Promise<never>(() => {}));
    const { load, takesNextMessage } = await loseTurn(() =>
      expect(state.model).toHaveBeenCalledOnce(),
    );
    const hooks = executed();

    await load().expect(200);

    expect(await outcomeOf(PROMPT_ID)).toBe('cancelled');
    expect(executed()).toBe(hooks);
    await load().expect(200);
    await takesNextMessage();
  });

  it.each([HookEventName.UserPromptSubmit, HookEventName.Stop])(
    'stops a running %s Hook and settles only once it has ended',
    async (event) => {
      held = event;
      answerHeld = ({ operationId }) => ({ operationId, state: 'running' });
      state.model.mockImplementationOnce(
        async ({ hooks, signal }) =>
          hooks!.fire(
            event,
            PROMPT_ID,
            { prompt_id: PROMPT_ID },
            signal,
          ) as never,
      );
      let ended = false;
      const { load, blocked, takesNextMessage } = await loseTurn(() =>
        expect(
          controls.some(
            (operation) =>
              operation.kind === 'hook-execute' && operation.hookId === event,
          ),
        ).toBe(true),
      );
      const hooks = executed();
      const cancels = () =>
        controls.filter(({ kind }) => kind === 'hook-cancel').length;
      await load(false).expect(200);
      expect(cancels()).toBe(0);
      answerHeld = (operation) => ({
        operationId: operation.operationId,
        ...(ended
          ? {
              state: 'settled',
              result: { success: false, outcome: 'cancelled', duration: 0 },
            }
          : { state: 'outcome_unknown' }),
      });

      await load().expect(200);
      expect(cancels()).toBeGreaterThan(0);
      expect(await outcomeOf(PROMPT_ID)).toBeUndefined();
      expect(await blocked()).toBe(true);

      ended = true;
      await load().expect(200);
      expect(await outcomeOf(PROMPT_ID)).toBe('cancelled');
      expect(executed()).toBe(hooks);
      await takesNextMessage();
    },
  );

  const ownerOf = (broker: unknown) =>
    (broker as HostedWorkspaceBroker).runtimeSessionId;

  /** Loses a Turn whose tool runs, then loads it for a cancellation. */
  async function loseTool(
    name: string,
    args: Record<string, unknown>,
    options: {
      claim?: 'cancel' | 'recover';
      toolProfile?: string;
      deadlineMs?: number;
      instanceId?: string;
      /** What the Broker says about the execution until it is stopped. */
      brokerState?: 'prepared' | 'executing';
      parallel?: boolean;
    } = {},
    waited: (
      id: string,
      signal: AbortSignal,
    ) => Promise<ManagedToolResultPayload> = () => new Promise<never>(() => {}),
  ) {
    const calls = [{ ...CALL, name, args }];
    if (options.parallel) calls.push({ ...calls[0]!, callId: 'second-call' });
    let owner: string | undefined;
    let stopped = false;
    vi.spyOn(HostedWorkspaceBroker.prototype, 'prepare').mockImplementation(
      async function (this: HostedWorkspaceBroker) {
        const second = owner !== undefined;
        owner = this.runtimeSessionId;
        return second ? SECOND_EXECUTION_ID : EXECUTION_ID;
      },
    );
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockImplementation(
      async () => ({
        state: stopped ? 'settled' : (options.brokerState ?? 'prepared'),
      }),
    );
    const cancel = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'cancel')
      .mockImplementation(async () => {
        stopped = true;
      });
    const execute = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'execute')
      .mockImplementation((id, _payload, signal) => waited(id, signal));
    for (const _ of calls)
      execute.mockImplementationOnce(() => new Promise<never>(() => {}));
    vi.spyOn(HostedWorkspaceBroker.prototype, 'observe').mockImplementation(
      waited,
    );
    state.model.mockImplementationOnce(
      async ({ toolTurn, signal }) =>
        toolTurn!.execute(
          calls as Array<typeof CALL>,
          calls.map(({ callId }) => ({
            functionCall: { id: callId, name, args },
          })),
          'test-model',
          signal,
        ) as never,
    );
    const lost = await loseTurn(
      () => expect(execute).toHaveBeenCalledTimes(calls.length),
      { claim: 'cancel', ...options },
    );
    const hooks = executed();
    const release = vi.mocked(HostedWorkspaceBroker.prototype.release);
    release.mockClear();

    /** Cancels through the route the load reported, on the original owner. */
    const cancelTool = async () => {
      const recovery = (await lost.load().expect(200)).body._meta[
        'qwen.daemon.managedRuntimeRecovery'
      ] as { phase: string; checkpointId: string; activationId: string };
      expect(recovery.phase).toBe('await_runtime');
      expect(await outcomeOf(PROMPT_ID)).toBeUndefined();

      await lost
        .owner(
          supertest(lost.replacement).post(
            `/session/${SESSION_ID}/managed-runtime/cancel`,
          ),
        )
        .send({
          promptId: PROMPT_ID,
          checkpointId: recovery.checkpointId,
          activationId: recovery.activationId,
        })
        .expect(200);

      expect(cancel).toHaveBeenCalledWith(EXECUTION_ID);
      expect(cancel.mock.contexts.map(ownerOf)).toEqual([owner]);
      expect(execute).toHaveBeenCalledTimes(
        options.claim === 'recover' ? 2 : 1,
      );
      expect(await outcomeOf(PROMPT_ID)).toBe('cancelled');
      expect(executed()).toBe(hooks);
      await lost.takesNextMessage();
    };
    const released = () => release.mock.contexts.map(ownerOf);
    return {
      ...lost,
      asOwner: lost.owner,
      cancel,
      cancelTool,
      released,
      owner: () => owner!,
    };
  }

  it.each([
    ['read_file', { file_path: 'a.txt' }],
    ['write_file', CALL.args],
  ])('stops a running %s through the cancel route', async (name, args) => {
    const { cancelTool, released, owner } = await loseTool(name, args);
    await cancelTool();
    expect(released()).toContain(owner());
  });

  it('keeps an owner that the Hooks of the next load use again', async () => {
    // An extension's Hooks run under the same id in every load.
    const id = `extensions-components-${'a'.repeat(64)}`;
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'runtimeSessionId',
      'get',
    ).mockReturnValue(id);
    const { cancelTool, released } = await loseTool('read_file', {
      file_path: 'a.txt',
    });
    await cancelTool();
    expect(released()).toEqual([]);
  });

  it('stops a running Shell where the Broker says it runs', async () => {
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'registerPublisher',
    ).mockResolvedValue('1');
    const named = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'executionOwner')
      .mockResolvedValue(undefined);
    const { load, blocked, cancel, cancelTool, owner } = await loseTool(
      'run_shell_command',
      { command: 'sleep 60', is_background: false },
      { toolProfile: 'hosted-workspace-shell/1' },
    );
    // Without a proven owner the Turn stays as it is.
    await load().expect(409);
    expect(await blocked()).toBe(true);
    expect(cancel).not.toHaveBeenCalled();
    expect(await outcomeOf(PROMPT_ID)).toBeUndefined();

    named.mockResolvedValue(owner());
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'readSettledShellResult',
    ).mockResolvedValue(undefined);
    await cancelTool();
    expect(named).toHaveBeenCalledWith(EXECUTION_ID);
  });

  /** Loses a Turn whose tool runs, then attaches it for the recovery. */
  async function recoverTool(
    options: {
      toolProfile?: string;
      deadlineMs?: number;
      instanceId?: string;
      brokerState?: 'prepared' | 'executing';
    } = {},
    name = 'write_file',
    args: Record<string, unknown> = CALL.args,
  ) {
    let finish!: (result: ManagedToolResultPayload) => void;
    let fail!: (cause: unknown) => void;
    const outcome = new Promise<ManagedToolResultPayload>((resolve, reject) => {
      finish = resolve;
      fail = reject;
    });
    const waited = vi.fn(async (_id: string, signal: AbortSignal) => {
      signal.addEventListener('abort', () =>
        finish({ executionStatus: 'cancelled', responseParts: [] }),
      );
      return outcome;
    });
    const lost = await loseTool(
      name,
      args,
      { ...options, claim: 'recover' },
      waited,
    );
    // The Session is attached and still waits for the original execution.
    await vi.waitFor(
      () => expect(waited.mock.calls.map(([id]) => id)).toEqual([EXECUTION_ID]),
      { timeout: settleTimeoutMs() },
    );
    expect(await outcomeOf(PROMPT_ID)).toBeUndefined();
    const settles = (expected: string) =>
      vi.waitFor(
        async () => expect(await outcomeOf(PROMPT_ID)).toBe(expected),
        { timeout: settleTimeoutMs() },
      );
    return { ...lost, waited, finish, fail, settles };
  }

  /** The real model loop checks the signal before it asks the model. */
  const stopsWhenAborted = () =>
    state.model.mockImplementationOnce(async ({ signal }) => {
      signal.throwIfAborted();
      throw new Error('The resumed Turn was not stopped.');
    });

  it('continues a Turn once its running tool has ended', async () => {
    const { finish, load, settles, takesNextMessage, waited } =
      await recoverTool();
    // The control plane repeats a load whose reply it lost.
    await load(false, true).expect(200);
    expect(waited).toHaveBeenCalledOnce();
    finish({
      executionStatus: 'success',
      responseParts: [{ text: 'written by the lost Turn' }],
    });
    await settles('completed');
    expect(state.model).toHaveBeenCalledTimes(2);
    expect(
      JSON.stringify(state.model.mock.calls[1]![0].resumeFromToolResults),
    ).toContain('written by the lost Turn');
    await takesNextMessage();
  });

  it.each([
    // The dead Harness reserved it but never started it.
    ['prepared', 'not_started'],
    ['executing', 'success'],
  ] as const)(
    'continues a Turn whose %s Shell lost its output receiver',
    async (brokerState, executionStatus) => {
      vi.spyOn(
        HostedWorkspaceBroker.prototype,
        'registerPublisher',
      ).mockResolvedValue('1');
      vi.spyOn(
        HostedWorkspaceBroker.prototype,
        'readSettledShellResult',
      ).mockResolvedValue(undefined);
      vi.spyOn(
        HostedWorkspaceBroker.prototype,
        'executionOwner',
      ).mockImplementation(async () =>
        ownerOf(
          vi.mocked(HostedWorkspaceBroker.prototype.prepare).mock.contexts[0],
        ),
      );
      const { cancel, finish, settles } = await recoverTool(
        { toolProfile: 'hosted-workspace-shell/1', brokerState },
        'run_shell_command',
        { command: 'sleep 5', is_background: false },
      );
      // Nothing may start it again: its receiver is gone.
      expect(HostedWorkspaceBroker.prototype.execute).toHaveBeenCalledOnce();
      expect(cancel).toHaveBeenCalledTimes(brokerState === 'prepared' ? 1 : 0);
      finish({ executionStatus, responseParts: [{ text: 'how it ended' }] });
      await settles('completed');
      expect(cancel).toHaveBeenCalledTimes(brokerState === 'prepared' ? 1 : 0);
      expect(
        JSON.stringify(state.model.mock.calls[1]![0].resumeFromToolResults),
      ).toContain('run_shell_command');
    },
  );

  it('waits for every tool of the round', async () => {
    const finish = new Map<string, (text: string) => void>();
    await loseTool(
      'read_file',
      { file_path: 'a.txt' },
      { claim: 'recover', parallel: true },
      (id) =>
        new Promise((resolve) =>
          finish.set(id, (text) =>
            resolve({ executionStatus: 'success', responseParts: [{ text }] }),
          ),
        ),
    );
    for (const id of [EXECUTION_ID, SECOND_EXECUTION_ID]) {
      await vi.waitFor(() => expect(finish.has(id)).toBe(true), {
        timeout: settleTimeoutMs(),
      });
      expect(state.model).toHaveBeenCalledOnce();
      finish.get(id)!(`result of ${id}`);
    }
    await vi.waitFor(
      async () => expect(await outcomeOf(PROMPT_ID)).toBe('completed'),
      { timeout: settleTimeoutMs() },
    );
    const resumed = JSON.stringify(
      state.model.mock.calls[1]![0].resumeFromToolResults,
    );
    expect(resumed).toContain(`result of ${EXECUTION_ID}`);
    expect(resumed).toContain(`result of ${SECOND_EXECUTION_ID}`);
  });

  it('stops the tool when the user cancels during the wait', async () => {
    const { replacement, asOwner, settles, takesNextMessage } =
      await recoverTool();
    stopsWhenAborted();
    await asOwner(
      supertest(replacement).post(`/session/${SESSION_ID}/cancel`),
    ).expect(204);
    await settles('cancelled');
    await takesNextMessage();
  });

  it('keeps a cancel whose request is saved after the tool has ended', async () => {
    const { replacement, asOwner, settles } = await recoverTool();
    stopsWhenAborted();
    const append = LocalManagedSessionAuthority.prototype.appendExecutionEvent;
    vi.spyOn(
      LocalManagedSessionAuthority.prototype,
      'appendExecutionEvent',
    ).mockImplementation(async function (
      this: LocalManagedSessionAuthority,
      ...input
    ) {
      if (input[0].operation === 'requestCancel') await settles('cancelled');
      return append.apply(this, input);
    });
    await asOwner(supertest(replacement).post(`/session/${SESSION_ID}/cancel`));
    await settles('cancelled');
  });

  it('leaves the tool to the next Harness when this one stops', async () => {
    const log = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const { replacement, waited } = await recoverTool({ instanceId: 'pod-b' });
    await replacementHeaders(
      supertest(replacement).post('/internal/hosted-harness/v1/instance:drain'),
    )
      .send({ operationId: NEXT_PROMPT_ID, expectedBootId: BOOT_ID_2 })
      .expect(202);
    await vi.waitFor(() =>
      expect(log.mock.calls.join()).toContain('was left to the next Harness'),
    );
    expect(waited.mock.calls[0]![1].aborted).toBe(false);
    expect(await outcomeOf(PROMPT_ID)).toBeUndefined();
  });

  it('leaves the tool running when a newer placement evicts the Session', async () => {
    const { finish, load, settles, waited } = await recoverTool({
      instanceId: 'pod-b',
    });
    await load(false, true, 2).expect(200);
    await vi.waitFor(() => expect(waited).toHaveBeenCalledTimes(2), {
      timeout: settleTimeoutMs(),
    });
    expect(waited.mock.calls[0]![1].aborted).toBe(false);
    finish({ executionStatus: 'success', responseParts: [{ text: 'done' }] });
    await settles('completed');
  });

  it('stops the tool at the deadline of its Turn', async () => {
    const { settles } = await recoverTool({ deadlineMs: 3_000 });
    stopsWhenAborted();
    await settles('error');
    expect(
      (await journal()).find(({ kind }) => kind === 'turn.settled')?.payload,
    ).toMatchObject({ stopReason: 'deadline_exceeded' });
  });

  it('keeps trying while the Broker cannot be reached', async () => {
    let refusals = 0;
    spyOnAcquire().mockImplementation(async function (
      this: HostedWorkspaceBroker,
    ) {
      const { mock } = vi.mocked(HostedWorkspaceBroker.prototype.execute);
      if (mock?.calls.length === 1 && ++refusals === 1)
        throw new TypeError('fetch failed');
      this.runtime = RUNTIME;
    });
    const { blocked, finish, settles } = await recoverTool();
    expect(refusals).toBeGreaterThan(1);
    expect(await blocked()).toBe(false);
    // The retry a second later does not start the 630 s again.
    const { calls } = vi.mocked(HostedWorkspaceBroker.prototype.execute).mock;
    expect(calls[1]![3]).toBeLessThan(629_500);
    finish({ executionStatus: 'success', responseParts: [{ text: 'done' }] });
    await settles('completed');
  });

  it.each([
    new HostedWorkspaceBrokerExecutionUnresolved(),
    new HostedWorkspaceBrokerRejection(403, 'runtime_access_denied'),
  ])('blocks the Turn at once when the wait ends with: %s', async (cause) => {
    const { fail, blocked, cancelTool, waited } = await recoverTool();
    fail(cause);
    await vi.waitFor(async () => expect(await blocked()).toBe(true));
    expect(waited).toHaveBeenCalledOnce();
    expect(await outcomeOf(PROMPT_ID)).toBeUndefined();
    expect(state.model).toHaveBeenCalledOnce();
    await cancelTool();
  });

  it('ends the approval a lost Turn was waiting for', async () => {
    const execute = vi.spyOn(HostedWorkspaceBroker.prototype, 'execute');
    state.model.mockImplementationOnce(
      async ({ toolTurn, signal }) =>
        toolTurn!.execute(
          [CALL],
          [
            {
              functionCall: {
                id: CALL.callId,
                name: CALL.name,
                args: CALL.args,
              },
            },
          ],
          'test-model',
          signal,
        ) as never,
    );
    const { load, blocked, takesNextMessage } = await loseTurn(
      async () => expect(await actionStates()).toEqual(['requested']),
      { approvalMode: 'default' },
    );
    await load(false).expect(200);
    expect(await blocked()).toBe(true);
    expect(await actionStates()).toHaveLength(1);

    await load().expect(200);

    expect(await actionStates()).toEqual(['requested', 'cancelled']);
    expect(await outcomeOf(PROMPT_ID)).toBe('cancelled');
    expect(execute).not.toHaveBeenCalled();
    await takesNextMessage();
  });
});
