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
import type {
  ManagedHookControl,
  ManagedHookOperationView,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-protocol.js';
import { HostedWorkspaceBroker } from './hosted-workspace-broker.js';

const NEXT_PROMPT_ID = '44444444-4444-4444-8444-444444444444';
const EXECUTION_ID = '66666666-6666-4666-8666-666666666666';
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
      claimable = true,
      approvalMode = 'yolo',
      toolProfile = FILE_PROFILE as string,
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
      .send(promptBody(PROMPT_ID))
      .expect(202);
    await vi.waitFor(reached, { timeout: settleTimeoutMs() });

    const replacement = await replacementApp();
    const load = (cancellation = true) =>
      replacementHeaders(
        supertest(replacement).post(`/session/${SESSION_ID}/load`),
      ).send({
        managedSessionStore: storeFor(BOOT_ID_2),
        toolProfile,
        hookCatalog: hookPin,
        passiveManagedRuntimeRecovery: true,
        ...(cancellation
          ? { cancellationTakeover: true, cancellationPromptId: PROMPT_ID }
          : {}),
      });
    const claimed = await load(false);
    expect(claimed.status).toBe(claimable ? 200 : 409);
    const { clientId } = claimable
      ? claimed.body
      : (await load().expect(200)).body;
    const owner = <T extends supertest.Test>(request: T) =>
      replacementHeaders(request).set('X-Qwen-Client-Id', clientId as string);
    const blocked = async () =>
      (
        await owner(
          supertest(replacement).get(`/session/${SESSION_ID}/status`),
        ).expect(200)
      ).body.recoveryBlocked;
    expect(await blocked()).toBe(true);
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
    options: { claimable?: boolean; toolProfile?: string } = {},
  ) {
    const call = { ...CALL, name, args };
    let owner: string | undefined;
    let stopped = false;
    vi.spyOn(HostedWorkspaceBroker.prototype, 'prepare').mockImplementation(
      async function (this: HostedWorkspaceBroker) {
        owner = this.runtimeSessionId;
        return EXECUTION_ID;
      },
    );
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockImplementation(
      async () => ({ state: stopped ? 'settled' : 'prepared' }),
    );
    const cancel = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'cancel')
      .mockImplementation(async () => {
        stopped = true;
      });
    const execute = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'execute')
      .mockImplementation(() => new Promise<never>(() => {}));
    state.model.mockImplementationOnce(
      async ({ toolTurn, signal }) =>
        toolTurn!.execute(
          [call as typeof CALL],
          [{ functionCall: { id: call.callId, name, args } }],
          'test-model',
          signal,
        ) as never,
    );
    const lost = await loseTurn(
      () => expect(execute).toHaveBeenCalledOnce(),
      options,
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
      expect(execute).toHaveBeenCalledOnce();
      expect(await outcomeOf(PROMPT_ID)).toBe('cancelled');
      expect(executed()).toBe(hooks);
      await lost.takesNextMessage();
    };
    const released = () => release.mock.contexts.map(ownerOf);
    return { ...lost, cancel, cancelTool, released, owner: () => owner! };
  }

  it.each([
    ['read_file', { file_path: 'a.txt' }, true],
    // Its file history is unsettled, so only the cancellation may load it.
    ['write_file', CALL.args, false],
  ])(
    'stops a running %s through the cancel route',
    async (name, args, claimable) => {
      const { cancelTool, released, owner } = await loseTool(name, args, {
        claimable,
      });
      await cancelTool();
      expect(released()).toContain(owner());
    },
  );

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
