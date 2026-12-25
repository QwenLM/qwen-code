/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Part } from '@google/genai';
import { expect, it, vi } from 'vitest';
import { type ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { createManagedHarnessHandle } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-factory.js';
import { createHttpManagedSessionStores } from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import {
  HOSTED_TOOL_INPUT_ORDER,
  HostedHookSession,
} from './hosted-hook-session.js';
import { HookEventName } from '@qwen-code/qwen-code-core/hooks/types.js';
import { type HostedWorkspaceBroker } from './hosted-workspace-broker.js';
import { HostedWorkspaceToolTurn } from './hosted-workspace-tool-turn.js';
import {
  HostedApprovalWaiters,
  resolveHostedAction,
} from './hosted-tool-approval.js';
import {
  calls,
  parts,
  answer,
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
const { createTurn, actionIds, requested, checkpoint, hookSession } =
  useHostedWorkspaceToolTurnFixture(broker, enablement, fixtureAccessors);

it.each(['assistant-commit', 'second-call'] as const)(
  'settles every tool refusal when cancelled before a new Hook plan (%s)',
  async (window) => {
    const controller = new AbortController();
    const reason = new Error('turn cancelled');
    const pin = {
      catalogId: 'pre-cancel',
      catalogRevision: 1,
      definitionDigest: 'a'.repeat(64),
    };
    const hookControl = vi.fn<HostedWorkspaceBroker['hookControl']>(
      async (operation) => {
        if (operation.kind === 'hook-catalog')
          return {
            operationId: operation.operationId,
            state: 'settled',
            catalog: {
              ...pin,
              hooks: [
                {
                  hookId: 'before',
                  eventName: HookEventName.PreToolUse,
                  sequential: false,
                  async: false,
                  failClosed: true,
                  onceKey: null,
                  config: { type: 'command' },
                },
              ],
            },
          };
        expect(operation.kind).toBe('hook-execute');
        controller.abort(reason);
        return {
          operationId: operation.operationId,
          state: 'settled',
          result: { success: true, outcome: 'success', duration: 0 },
        };
      },
    );
    const hookBroker = {
      ...broker,
      runtimeSessionId: 'prompt',
      runtime: {
        bindingId: 'binding',
        generation: '1',
        workspaceGeneration: '1',
      },
      hookControl,
    } as unknown as HostedWorkspaceBroker;
    const hooks = new HostedHookSession(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      pin,
      hookBroker,
    );
    await hooks.ensureReady();
    if (window === 'assistant-commit') {
      const originalCommit = commit;
      commit = async (...args) => {
        const id = await originalCommit(...args);
        if (args[0] === 'assistant') controller.abort(reason);
        return id;
      };
    }
    turn = createTurn(false, { mode: 'yolo' }, hooks);
    await expect(
      turn.execute(calls, parts, 'model', controller.signal),
    ).rejects.toBe(reason);
    await expect(turn.finish()).resolves.toBeUndefined();
    const history = await session.sink.project();
    expect(history.map((record) => record.type)).toEqual([
      'assistant',
      'tool_result',
    ]);
    expect(history[1].message?.parts).toEqual(
      calls.map((call) => ({
        functionResponse: {
          id: call.callId,
          name: call.name,
          response: { error: 'Hook execution cancelled.' },
        },
      })),
    );
    expect(broker.prepare).not.toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();
    expect(hooks.hasPendingOperations).toBe(false);
    const restored = new HostedHookSession(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      pin,
      hookBroker,
    );
    for (const call of calls) {
      expect(
        await restored.fire(
          HookEventName.PreToolUse,
          `prompt:${call.callId}`,
          {
            tool_name: call.name,
            tool_input: call.args,
            tool_use_id: call.callId,
            permission_mode: 'yolo',
            prompt_id: 'prompt',
          },
          new AbortController().signal,
          undefined,
          undefined,
          HOSTED_TOOL_INPUT_ORDER,
        ),
      ).toMatchObject({ continue: false, reason: 'Hook execution cancelled.' });
    }
    expect(
      hookControl.mock.calls.filter(
        ([operation]) => operation.kind === 'hook-execute',
      ),
    ).toHaveLength(window === 'assistant-commit' ? 0 : 1);
  },
);

it('recovers committed tool results through the Hook owner acquisition', async () => {
  const hooks = hookSession(vi.fn());
  const acquire = vi.spyOn(hooks, 'acquire');
  const restored = createTurn(false, undefined, hooks);
  await restored.resumeCommittedResults();
  expect(acquire).toHaveBeenCalledOnce();
  expect(broker.acquire).toHaveBeenCalledOnce();
});

it('refuses tool dispatch when fail-closed permission evaluation is combined with an allow', async () => {
  const pin = {
    catalogId: 'permission-test',
    catalogRevision: 1,
    definitionDigest: 'a'.repeat(64),
  };
  const hookBroker = {
    ...broker,
    runtimeSessionId: 'prompt',
    runtime: {
      bindingId: 'binding',
      generation: '1',
      workspaceGeneration: '1',
    },
    hookControl: vi.fn<HostedWorkspaceBroker['hookControl']>(
      async (operation) => ({
        operationId: operation.operationId,
        state: 'settled' as const,
        ...(operation.kind === 'hook-catalog'
          ? {
              catalog: {
                ...pin,
                hooks: ['fail', 'allow'].map((hookId) => ({
                  hookId,
                  eventName: HookEventName.PermissionRequest,
                  sequential: false,
                  async: false,
                  failClosed: true,
                  onceKey: null,
                  config: { type: 'command' as const },
                })),
              },
            }
          : {
              result:
                operation.kind === 'hook-execute' && operation.hookId === 'fail'
                  ? {
                      success: false,
                      outcome: 'non_blocking_error' as const,
                      duration: 0,
                    }
                  : {
                      success: true,
                      outcome: 'success' as const,
                      duration: 0,
                      output: {
                        hookSpecificOutput: { decision: { behavior: 'allow' } },
                      },
                    },
            }),
      }),
    ),
  };
  const hooks = new HostedHookSession(
    { baseUrl: 'http://127.0.0.1:1', token: 'test' },
    session,
    pin,
    hookBroker as unknown as HostedWorkspaceBroker,
  );
  turn = createTurn(false, { mode: 'default' }, hooks);
  const result = await turn.execute(
    [calls[1]],
    [parts[1]],
    'model',
    new AbortController().signal,
  );
  expect(result[0].functionResponse?.response?.['error']).toBeTruthy();
  expect(broker.execute).not.toHaveBeenCalled();
  expect(broker.prepare).not.toHaveBeenCalled();
  expect(
    session.authority
      .eventsInSequenceRange(1, session.authority.committedSequence)
      .filter((event) => event.kind === 'action.changed'),
  ).toEqual([]);
});

it('asks once, after PreToolUse and PermissionRequest, about the input PreToolUse left', async () => {
  const changed = { ...calls[1].args, file_path: 'changed.txt' };
  const fire = vi
    .fn<HostedHookSession['fire']>()
    .mockImplementation(async (event) =>
      event === HookEventName.PreToolUse
        ? {
            hookSpecificOutput: { hookEventName: event, updatedInput: changed },
          }
        : undefined,
    );
  turn = createTurn(false, { mode: 'default' }, hookSession(fire));
  const running = turn.execute(
    [calls[1]],
    [parts[1]],
    'model',
    new AbortController().signal,
  );
  const approval = await requested();
  expect(
    fire.mock.calls.map(([event, , fields, , , , order]) => [
      event,
      fields['tool_input'],
      order,
    ]),
  ).toEqual([
    [HookEventName.PreToolUse, calls[1].args, HOSTED_TOOL_INPUT_ORDER],
    [HookEventName.PermissionRequest, changed, HOSTED_TOOL_INPUT_ORDER],
  ]);
  const inputRef = (await checkpoint()).approval!.invocationRef!;
  expect(
    JSON.parse(
      (
        await session.resources.read(
          session.authority.action(approval)!.optionsRef!,
        )
      ).toString(),
    ),
  ).toMatchObject({ v: 3, inputRef });
  expect(
    JSON.parse(
      JSON.parse((await session.resources.read(inputRef)).toString())
        .payloadJson,
    ).input,
  ).toEqual(changed);
  expect(broker.execute).not.toHaveBeenCalled();
  await resolveHostedAction(session, waiters, approval, answer('allow'));
  await running;
  expect(actionIds()).toEqual([approval]);
  expect(broker.execute).toHaveBeenCalledOnce();
  expect(JSON.parse(broker.execute.mock.calls[0][1]).input).toEqual(changed);
  // The Runtime is bound to exactly the input the owner approved.
  expect(
    session.authority
      .eventsInSequenceRange(1, session.authority.committedSequence)
      .find((event) => event.kind === 'tool.intent')?.payload['argsRef'],
  ).toEqual(inputRef);
  expect(fire.mock.calls.map(([event]) => event)).toEqual([
    HookEventName.PreToolUse,
    HookEventName.PermissionRequest,
    HookEventName.PostToolUse,
    HookEventName.PostToolBatch,
  ]);
});

it.each(['allow', 'deny'] as const)(
  'honors a top-level PreToolUse ask before a preapproved call (%s)',
  async (decision) => {
    const fire = vi
      .fn<HostedHookSession['fire']>()
      .mockImplementation(async (event) =>
        event === HookEventName.PreToolUse
          ? { decision: 'ask', reason: 'Confirm this read.' }
          : undefined,
      );
    turn = createTurn(false, { mode: 'yolo' }, hookSession(fire));
    const running = turn.execute(
      [calls[0]],
      [parts[0]],
      'model',
      new AbortController().signal,
    );
    const approval = await requested();
    expect(
      JSON.parse(
        (
          await session.resources.read(
            session.authority.action(approval)!.optionsRef!,
          )
        ).toString(),
      ).requiresHumanDecision,
    ).toBe(true);
    expect(broker.prepare).not.toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();
    await resolveHostedAction(session, waiters, approval, answer(decision));
    await running;
    expect(broker.execute).toHaveBeenCalledTimes(decision === 'allow' ? 1 : 0);
    expect(
      fire.mock.calls.filter(([event]) => event === HookEventName.PreToolUse),
    ).toHaveLength(1);
  },
);

it.each<{
  decision: 'allow' | 'deny' | 'ask';
  oversized: boolean;
  ordered?: boolean;
}>([
  { decision: 'allow', oversized: false },
  { decision: 'deny', oversized: false },
  { decision: 'ask', oversized: false },
  { decision: 'allow', oversized: true },
  { decision: 'allow', oversized: false, ordered: true },
])(
  'restores PreToolUse context from its durable receipt without duplicate effects ($decision, oversized: $oversized, ordered: $ordered)',
  async ({ decision, oversized, ordered }) => {
    if (oversized) {
      const remote = createHttpManagedSessionStores({
        baseUrl: 'http://127.0.0.1:1',
        sessionKey: session.authority.sessionHeader.sessionKey,
        writerId: 'test',
      });
      const publish = session.resources.publish.bind(session.resources);
      vi.spyOn(session.resources, 'publish').mockImplementation(
        async (kind, bytes) => {
          await remote.resourceStore.publish(kind, bytes);
          return publish(kind, bytes);
        },
      );
      messageFitsInline.mockImplementation(
        (_type, content) =>
          Buffer.byteLength(JSON.stringify(content)) <= 60 * 1024,
      );
    }
    const pin = {
      catalogId: 'pre-context',
      catalogRevision: 1,
      definitionDigest: 'a'.repeat(64),
    };
    const hookControl = vi.fn<HostedWorkspaceBroker['hookControl']>(
      async (operation) => ({
        operationId: operation.operationId,
        state: 'settled',
        ...(operation.kind === 'hook-catalog'
          ? {
              catalog: {
                ...pin,
                hooks: [
                  ...(ordered ? [HookEventName.PermissionRequest] : []),
                  HookEventName.PreToolUse,
                  HookEventName.PostToolUse,
                ].map((eventName) => ({
                  hookId: eventName,
                  eventName,
                  sequential: false,
                  async: false,
                  failClosed: true,
                  onceKey: null,
                  config: { type: 'command' as const },
                })),
              },
            }
          : {
              result: {
                success: true,
                outcome: 'success',
                duration: 0,
                output: {
                  hookSpecificOutput:
                    operation.kind === 'hook-execute' &&
                    operation.hookId === HookEventName.PermissionRequest
                      ? {
                          decision: {
                            behavior: 'allow',
                            updatedInput: {
                              file_path: 'permission.txt',
                              content: 'fixture',
                            },
                          },
                        }
                      : operation.kind === 'hook-execute' &&
                          operation.hookId === HookEventName.PreToolUse
                        ? {
                            permissionDecision: decision,
                            ...(ordered
                              ? {
                                  updatedInput: {
                                    file_path: 'pre.txt',
                                    content: 'fixture',
                                  },
                                }
                              : {}),
                            additionalContext: oversized
                              ? 'x'.repeat(36 * 1024)
                              : 'before <tool>',
                          }
                        : {
                            additionalContext: oversized
                              ? 'y'.repeat(36 * 1024)
                              : 'after tool',
                          },
                },
              },
            }),
      }),
    );
    const hookBroker = {
      ...broker,
      runtimeSessionId: 'prompt',
      runtime: {
        bindingId: 'binding',
        generation: '1',
        workspaceGeneration: '1',
      },
      hookControl,
    } as unknown as HostedWorkspaceBroker;
    const createHooks = () =>
      new HostedHookSession(
        { baseUrl: 'http://127.0.0.1:1', token: 'test' },
        session,
        pin,
        hookBroker,
      );
    const mode = ordered ? 'default' : 'yolo';
    turn = createTurn(false, { mode }, createHooks());
    const call = ordered
      ? {
          ...calls[0],
          name: 'write_file',
          args: { file_path: 'original.txt', content: 'fixture' },
        }
      : calls[0];
    const running = turn.execute(
      [call],
      [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
      'model',
      new AbortController().signal,
    );
    if (decision === 'ask')
      await resolveHostedAction(
        session,
        waiters,
        await requested(),
        answer('deny'),
      );
    const responses = await running;
    if (ordered) {
      expect(
        hookControl.mock.calls.find(
          ([operation]) =>
            operation.kind === 'hook-execute' &&
            operation.hookId === HookEventName.PreToolUse,
        )?.[0],
      ).toMatchObject({
        input: { tool_input: { file_path: 'original.txt' } },
      });
      expect(
        hookControl.mock.calls.find(
          ([operation]) =>
            operation.kind === 'hook-execute' &&
            operation.hookId === HookEventName.PermissionRequest,
        )?.[0],
      ).toMatchObject({ input: { tool_input: { file_path: 'pre.txt' } } });
      expect(
        hookControl.mock.calls
          .filter(([operation]) => operation.kind === 'hook-execute')
          .map(
            ([operation]) =>
              operation.kind === 'hook-execute' && operation.hookId,
          ),
      ).toEqual([
        HookEventName.PreToolUse,
        HookEventName.PermissionRequest,
        HookEventName.PostToolUse,
      ]);
      expect(JSON.parse(broker.execute.mock.calls[0][1])).toMatchObject({
        input: { file_path: 'permission.txt' },
      });
      expect(
        hookControl.mock.calls.find(
          ([operation]) =>
            operation.kind === 'hook-execute' &&
            operation.hookId === HookEventName.PostToolUse,
        )?.[0],
      ).toMatchObject({
        input: { tool_input: { file_path: 'permission.txt' } },
      });
    }
    const contexts = responses.filter((part) => typeof part.text === 'string');
    expect(contexts).toEqual(
      decision === 'ask' || oversized
        ? []
        : [
            { text: 'before &lt;tool&gt;' },
            ...(decision === 'allow' ? [{ text: 'after tool' }] : []),
          ],
    );
    if (oversized) {
      expect(turn.hookStopReason).toContain('context');
      await turn.finish();
      const authorization = await harness.ensureRunnable();
      expect(authorization.continuation.phase).toBe('turn_settled');
      expect(authorization.tools?.items[0]).toMatchObject({
        state: 'settled',
        consumed: false,
      });
    }
    const history = await session.sink.project();
    const controls = hookControl.mock.calls.length;
    const restored = createTurn(false, { mode }, createHooks());
    expect(
      await restored.resumeHookResults(
        responses,
        'model',
        new AbortController().signal,
      ),
    ).toEqual(responses);
    expect(await session.sink.project()).toEqual(history);
    if (oversized) expect(restored.hookStopReason).toBe(turn.hookStopReason);
    expect(hookControl).toHaveBeenCalledTimes(controls);
    expect(broker.execute).toHaveBeenCalledTimes(decision === 'allow' ? 1 : 0);
  },
);

it('validates Hook-modified arguments before dispatch', async () => {
  const fire = vi
    .fn<HostedHookSession['fire']>()
    .mockImplementation(async (event) =>
      event === HookEventName.PreToolUse
        ? {
            hookSpecificOutput: {
              hookEventName: event,
              updatedInput: { file_path: '../outside' },
            },
          }
        : undefined,
    );
  turn = createTurn(false, { mode: 'yolo' }, hookSession(fire));
  const responses = await turn.execute(
    [calls[0]],
    [parts[0]],
    'model',
    new AbortController().signal,
  );
  expect(responses[0].functionResponse?.response?.['error']).toContain(
    'relative',
  );
  expect(broker.prepare).not.toHaveBeenCalled();
  expect(fire.mock.calls.map(([event]) => event)).toEqual([
    HookEventName.PreToolUse,
    HookEventName.PostToolBatch,
  ]);
});

it.each([
  [{ decision: 'block', reason: 'policy' }, 'policy'],
  [
    {
      hookSpecificOutput: {
        hookEventName: HookEventName.PreToolUse,
        permissionDecision: 'deny',
        permissionDecisionReason: 'policy',
      },
    },
    'policy',
  ],
  [
    {
      continue: false,
      stopReason: 'halt',
      hookSpecificOutput: {
        hookEventName: HookEventName.PreToolUse,
        permissionDecisionReason: 'needs approval',
      },
    },
    'halt',
  ],
] as const)(
  'does not execute a denied tool or emit a physical post-tool event (%j)',
  async (output, error) => {
    const fire = vi
      .fn<HostedHookSession['fire']>()
      .mockImplementation(async (event) =>
        event === HookEventName.PreToolUse ? output : undefined,
      );
    turn = createTurn(false, { mode: 'yolo' }, hookSession(fire));
    const responses = await turn.execute(
      [calls[0]],
      [parts[0]],
      'model',
      new AbortController().signal,
    );
    expect(responses[0].functionResponse?.response?.['error']).toBe(error);
    expect(broker.prepare).not.toHaveBeenCalled();
    expect(fire.mock.calls.map(([event]) => event)).toEqual([
      HookEventName.PreToolUse,
      HookEventName.PostToolBatch,
    ]);
  },
);

it('recovers a failed after Hook from the committed physical receipt without executing the tool again', async () => {
  let fail = true;
  const fire = vi
    .fn<HostedHookSession['fire']>()
    .mockImplementation(async (event) => {
      if (event === HookEventName.PostToolUse && fail)
        throw new Error('Hook owner disconnected');
      return undefined;
    });
  turn = createTurn(false, { mode: 'yolo' }, hookSession(fire));
  await expect(
    turn.execute([calls[0]], [parts[0]], 'model', new AbortController().signal),
  ).rejects.toThrow('Hook owner disconnected');
  const history = await session.sink.project();
  const saved = history.find((entry) => entry.type === 'tool_result')!.message!
    .parts!;
  expect(saved[0].functionResponse?.response?.['executionStatus']).toBe(
    'success',
  );
  fail = false;
  const recovered = await turn.resumeHookResults(
    saved,
    'model',
    new AbortController().signal,
  );
  expect(recovered).toEqual(saved);
  expect(broker.execute).toHaveBeenCalledOnce();
  expect(
    fire.mock.calls.filter(([event]) => event === HookEventName.PostToolUse),
  ).toHaveLength(2);
});

it.each([
  {
    event: HookEventName.PostToolUse,
    output: { continue: false, stopReason: 'policy stop' },
  },
  {
    event: HookEventName.PostToolBatch,
    output: { continue: false, stopReason: 'policy stop' },
  },
  {
    event: HookEventName.PostToolBatch,
    output: { decision: 'deny' as const, reason: 'policy stop' },
  },
])(
  'honors $event orchestration stop while retaining the successful unconsumed receipt',
  async ({ event, output }) => {
    const fire = vi
      .fn<HostedHookSession['fire']>()
      .mockImplementation(async (actual) =>
        actual === event ? output : undefined,
      );
    const hooks = hookSession(fire);
    turn = createTurn(false, { mode: 'yolo' }, hooks);
    const responses = await turn.execute(
      [calls[0]],
      [parts[0]],
      'model',
      new AbortController().signal,
    );
    expect(responses[0].functionResponse?.response?.['error']).toBeUndefined();
    expect(turn.hookStopReason).toBe('policy stop');
    const original = (await checkpoint()).tools!.items;
    expect(original).toEqual([
      expect.objectContaining({ state: 'settled', consumed: false }),
    ]);
    const restored = createTurn(false, { mode: 'yolo' }, hooks);
    await restored.resumeHookResults(
      responses,
      'model',
      new AbortController().signal,
    );
    expect(restored.hookStopReason).toBe('policy stop');
    await turn.finish();
    expect((await checkpoint()).continuation.phase).toBe('turn_settled');
    expect((await checkpoint()).tools!.items).toEqual(original);
    expect(broker.execute).toHaveBeenCalledOnce();
  },
);

it('does not duplicate durable Hook context when resuming committed tool results', async () => {
  const fire = vi
    .fn<HostedHookSession['fire']>()
    .mockImplementation(async (event) =>
      event === HookEventName.PostToolUse
        ? { hookSpecificOutput: { additionalContext: 'after-tool context' } }
        : undefined,
    );
  turn = createTurn(false, { mode: 'yolo' }, hookSession(fire));
  const response = await turn.execute(
    [calls[0]],
    [parts[0]],
    'model',
    new AbortController().signal,
  );
  const before = await session.sink.project();
  expect(response.at(-1)).toEqual({ text: 'after-tool context' });
  expect(before.filter((entry) => entry.type === 'tool_result')).toHaveLength(
    2,
  );
  expect(
    await turn.resumeHookResults(
      response,
      'model',
      new AbortController().signal,
    ),
  ).toEqual(response);
  expect(await session.sink.project()).toEqual(before);
  expect(broker.execute).toHaveBeenCalledOnce();
});

it('preserves native success in after and batch Hooks when oversized output is omitted', async () => {
  const fire = vi.fn<HostedHookSession['fire']>().mockResolvedValue(undefined);
  turn = createTurn(false, { mode: 'yolo' }, hookSession(fire));
  broker.execute.mockResolvedValue({
    executionStatus: 'success',
    responseParts: [{ text: 'x'.repeat(70 * 1024) }],
  });
  const results = await turn.execute(
    [calls[0]],
    [parts[0]],
    'model',
    new AbortController().signal,
  );
  expect(results[0].functionResponse?.response).toMatchObject({
    executionStatus: 'success',
    outputOmitted: true,
    error: expect.any(String),
  });
  expect(fire.mock.calls.map(([event]) => event)).toContain(
    HookEventName.PostToolUse,
  );
  expect(fire.mock.calls.map(([event]) => event)).not.toContain(
    HookEventName.PostToolUseFailure,
  );
  expect(
    fire.mock.calls.find(
      ([event]) => event === HookEventName.PostToolBatch,
    )?.[2],
  ).toMatchObject({ tool_calls: [{ status: 'success' }] });
});

it('preserves a bounded Shell failure without an error field in after and batch Hooks', async () => {
  const fire = vi.fn<HostedHookSession['fire']>().mockResolvedValue(undefined);
  turn = createTurn(false, { mode: 'yolo' }, hookSession(fire));
  await turn.execute(
    [calls[0]],
    [parts[0]],
    'model',
    new AbortController().signal,
  );
  fire.mockClear();
  const saved: Part[] = [
    {
      functionResponse: {
        id: calls[0].callId,
        name: calls[0].name,
        response: {
          executionStatus: 'error',
          outputOmitted: true,
          summary: 'The Shell result was saved in its immutable capture.',
        },
      },
    },
  ];
  await turn.resumeHookResults(saved, 'model', new AbortController().signal);
  expect(fire.mock.calls.map(([event]) => event)).toContain(
    HookEventName.PostToolUseFailure,
  );
  expect(
    fire.mock.calls.find(
      ([event]) => event === HookEventName.PostToolBatch,
    )?.[2],
  ).toMatchObject({ tool_calls: [{ status: 'error' }] });
  expect(broker.execute).toHaveBeenCalledOnce();
});
