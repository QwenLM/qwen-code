/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, vi } from 'vitest';
import { type ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { createManagedHarnessHandle } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-factory.js';
import { type ManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import {
  HOSTED_TOOL_INPUT_ORDER,
  HostedHookSession,
  hostedHookOccurrenceId,
} from './hosted-hook-session.js';
import { HookEventName } from '@qwen-code/qwen-code-core/hooks/types.js';
import { type HostedWorkspaceBroker } from './hosted-workspace-broker.js';
import {
  HostedWorkspaceToolTurn,
  HostedToolRecoveryRequiredError,
} from './hosted-workspace-tool-turn.js';
import { HostedApprovalWaiters } from './hosted-tool-approval.js';
import {
  calls,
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
const { createTurn, hookSession } = useHostedWorkspaceToolTurnFixture(
  broker,
  enablement,
  fixtureAccessors,
);

it.each<{
  event: HookEventName;
  deny: boolean;
  denySibling?: HookEventName;
  failResult?: boolean;
  bothEvents?: boolean;
  unstartedSibling?: boolean;
  cancelledSizePlan?: 'not_started_proven' | 'settled';
  bounded?: boolean;
}>([
  { event: HookEventName.PermissionRequest, deny: false },
  {
    event: HookEventName.PermissionRequest,
    deny: false,
    unstartedSibling: true,
  },
  { event: HookEventName.PreToolUse, deny: false, bounded: true },
  { event: HookEventName.PermissionRequest, deny: false, bounded: true },
  ...(['not_started_proven', 'settled'] as const).map((cancelledSizePlan) => ({
    event: HookEventName.PermissionRequest,
    deny: false,
    cancelledSizePlan,
  })),
  { event: HookEventName.PreToolUse, deny: false },
  { event: HookEventName.PreToolUse, deny: true },
  {
    event: HookEventName.PreToolUse,
    deny: false,
    denySibling: HookEventName.PermissionRequest,
  },
  {
    event: HookEventName.PreToolUse,
    deny: false,
    denySibling: HookEventName.PreToolUse,
  },
  { event: HookEventName.PreToolUse, deny: false, failResult: true },
  { event: HookEventName.PermissionRequest, deny: false, bothEvents: true },
])(
  'refuses a durable malformed $event rewrite for the entire batch (deny: $deny, sibling: $denySibling, fault: $failResult, concurrent marker reads: $bothEvents, unstarted sibling: $unstartedSibling, cancelled size plan: $cancelledSizePlan, bounded: $bounded) across reconstruction',
  async ({
    event,
    deny,
    denySibling,
    failResult,
    bothEvents,
    unstartedSibling,
    cancelledSizePlan,
    bounded,
  }) => {
    const pin = {
      catalogId: 'unicode',
      catalogRevision: 1,
      definitionDigest: 'a'.repeat(64),
    };
    const malformed = { command: 'echo \ud800' };
    const hookControl = vi.fn<HostedWorkspaceBroker['hookControl']>(
      async (operation) => ({
        operationId: operation.operationId,
        state: 'settled',
        ...(operation.kind === 'hook-catalog'
          ? {
              catalog: {
                ...pin,
                hooks: [
                  ...new Set([
                    event,
                    ...(denySibling ? [denySibling] : []),
                    ...(bothEvents
                      ? [
                          HookEventName.PreToolUse,
                          HookEventName.PermissionRequest,
                        ]
                      : []),
                    ...(cancelledSizePlan ? [HookEventName.PreToolUse] : []),
                    HookEventName.PostToolBatch,
                  ]),
                ].flatMap((eventName) => {
                  const hook = {
                    hookId: eventName,
                    eventName,
                    matcher:
                      bothEvents || unstartedSibling
                        ? undefined
                        : 'run_shell_command',
                    sequential: bounded ?? false,
                    async: false,
                    failClosed: true,
                    onceKey: null,
                    config: { type: 'command' as 'command' | 'function' },
                  };
                  if (bounded && event === HookEventName.PermissionRequest)
                    return [{ ...hook, hookId: `${eventName}:metadata` }, hook];
                  if (
                    cancelledSizePlan &&
                    (eventName === HookEventName.PreToolUse ||
                      eventName === HookEventName.PermissionRequest)
                  ) {
                    const oversized = {
                      ...hook,
                      hookId: `${eventName}:oversized-plan`,
                      matcher: calls[1].name,
                      config: {
                        type: 'command' as const,
                        name: 'x'.repeat(61 * 1024),
                      },
                    };
                    return eventName === HookEventName.PreToolUse
                      ? [oversized]
                      : [hook, oversized];
                  }
                  return [hook];
                }),
              },
            }
          : {
              result: {
                success: true,
                outcome: 'success',
                duration: 0,
                output:
                  bounded && event === HookEventName.PermissionRequest
                    ? {
                        hookSpecificOutput:
                          operation.kind === 'hook-execute' &&
                          operation.hookId.endsWith(':metadata')
                            ? {
                                decision: {
                                  behavior: 'allow',
                                  message: 'x'.repeat(40 * 1024),
                                },
                              }
                            : {
                                updatedInput: {
                                  command: 'x'.repeat(40 * 1024),
                                  description: '\ud800',
                                },
                              },
                      }
                    : bounded
                      ? {
                          hookSpecificOutput: {
                            tool_input: { description: '\ud800' },
                            padding: 'x'.repeat(40 * 1024),
                          },
                        }
                      : {
                          hookSpecificOutput:
                            operation.kind === 'hook-execute' &&
                            operation.hookId === HookEventName.PermissionRequest
                              ? {
                                  decision: {
                                    behavior:
                                      denySibling &&
                                      operation.kind === 'hook-execute' &&
                                      'tool_use_id' in operation.input &&
                                      operation.input.tool_use_id ===
                                        'denied-sibling'
                                        ? 'deny'
                                        : 'allow',
                                    ...(event ===
                                      HookEventName.PermissionRequest &&
                                    'tool_name' in operation.input &&
                                    operation.input.tool_name ===
                                      'run_shell_command'
                                      ? { updatedInput: malformed }
                                      : {}),
                                  },
                                }
                              : {
                                  ...(denySibling &&
                                  operation.kind === 'hook-execute' &&
                                  'tool_use_id' in operation.input &&
                                  operation.input.tool_use_id ===
                                    'denied-sibling'
                                    ? denySibling === HookEventName.PreToolUse
                                      ? {
                                          permissionDecision: 'deny',
                                          permissionDecisionReason:
                                            'recorded policy denial',
                                        }
                                      : {}
                                    : event === HookEventName.PreToolUse
                                      ? {
                                          updatedInput: malformed,
                                          ...(deny
                                            ? { permissionDecision: 'deny' }
                                            : {}),
                                        }
                                      : {}),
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
    const makeHooks = () => {
      const created = new HostedHookSession(
        { baseUrl: 'http://127.0.0.1:1', token: 'test' },
        session,
        pin,
        hookBroker,
      );
      if (cancelledSizePlan)
        created.setMessagesProvider(() => [
          { text: 'x'.repeat(8 * 1024 * 1024 + 1) },
        ]);
      return created;
    };
    const approval = {
      mode:
        event === HookEventName.PermissionRequest ||
        denySibling === HookEventName.PermissionRequest ||
        bothEvents
          ? ('default' as const)
          : ('yolo' as const),
    };
    const hooks = makeHooks();
    turn = createTurn(true, approval, hooks);
    const shellCall = {
      ...calls[0],
      name: 'run_shell_command',
      args: { command: bounded ? 'x'.repeat(40 * 1024) : 'echo valid' },
    };
    const batch = denySibling
      ? [{ ...shellCall, callId: 'denied-sibling' }, shellCall]
      : [shellCall, calls[1]];
    if (unstartedSibling || cancelledSizePlan) {
      await hooks.ensureReady();
      const sibling = batch[1];
      const occurrenceId = hostedHookOccurrenceId(
        HookEventName.PermissionRequest,
        `prompt:${sibling.callId}`,
      );
      const original = session.authority.commitExtensionRecord.bind(
        session.authority,
      );
      const crash = vi
        .spyOn(session.authority, 'commitExtensionRecord')
        .mockImplementation(async (...args) => {
          const result = await original(...args);
          const record = args[1].record as {
            hookExecutionId?: string;
            hookId?: string;
            run: { execution: string };
          };
          if (
            record.hookId === '__plan__' &&
            record.hookExecutionId === occurrenceId &&
            record.run.execution ===
              (cancelledSizePlan === 'settled' ? 'dispatch_started' : 'intent')
          )
            throw new Error('crash after plan commit');
          return result;
        });
      try {
        await expect(
          hooks.fire(
            HookEventName.PermissionRequest,
            `prompt:${sibling.callId}`,
            {
              tool_name: sibling.name,
              tool_input: sibling.args,
              tool_use_id: sibling.callId,
              prompt_id: 'prompt',
            },
            new AbortController().signal,
            undefined,
            undefined,
            HOSTED_TOOL_INPUT_ORDER,
          ),
        ).rejects.toThrow('crash after plan');
      } finally {
        crash.mockRestore();
      }
      const marker = await hooks.status(occurrenceId, true);
      if (cancelledSizePlan === 'settled')
        expect(marker.resultRef).not.toBeNull();
      else expect(marker.resultRef).toBeNull();
      expect(marker.run).toMatchObject({
        state: 'cancelled',
        execution: cancelledSizePlan ?? 'not_started_proven',
      });
      if (cancelledSizePlan) {
        const plan = JSON.parse(
          (await session.resources.read(marker.planRef)).toString(),
        );
        expect(plan).toMatchObject({
          refusedInputDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
          hooks: [],
        });
        expect(plan.input.tool_use_id).toBeUndefined();
      }
    }
    const publish = bounded
      ? vi.spyOn(session.resources, 'publish')
      : undefined;
    const originalCommit = commit;
    if (failResult)
      commit = async (...args) => {
        if (args[0] === 'tool_result')
          throw new Error('store unavailable while refusing rewrite');
        return originalCommit(...args);
      };
    if (failResult) turn = createTurn(true, approval, hooks);
    const settle = vi.spyOn(harness, 'settleConsumedRuntimeContinuation');
    const execution = turn.execute(
      batch,
      batch.map((call) => ({
        functionCall: { id: call.callId, name: call.name, args: call.args },
      })),
      'model',
      new AbortController().signal,
    );
    if (failResult) {
      const error = await execution.catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(HostedToolRecoveryRequiredError);
      expect((error as HostedToolRecoveryRequiredError).cause).toEqual(
        new Error('store unavailable while refusing rewrite'),
      );
      await expect(turn.finish()).rejects.toBeInstanceOf(
        HostedToolRecoveryRequiredError,
      );
      expect(settle).not.toHaveBeenCalled();
      expect(hooks.mountHeld).toBe(true);
      expect((await session.sink.project()).map((entry) => entry.type)).toEqual(
        ['assistant'],
      );
      expect(broker.execute).not.toHaveBeenCalled();
      return;
    }
    const responses = await execution;
    expect(
      responses[denySibling ? 1 : 0].functionResponse?.response?.['error'],
    ).toContain('unpaired UTF-16 surrogate');
    if (denySibling)
      expect(responses[0].functionResponse?.response?.['error']).toBe(
        denySibling === HookEventName.PermissionRequest
          ? 'PermissionRequest Hook denied the call.'
          : 'recorded policy denial',
      );
    else
      expect(responses[1].functionResponse?.response?.['error']).toContain(
        cancelledSizePlan
          ? 'Hook data exceeds the 60 KiB'
          : unstartedSibling
            ? 'PermissionRequest Hook denied the call.'
            : 'not executed',
      );
    if (bounded) {
      for (const [kind, bytes] of publish!.mock.calls)
        if (kind === 'managed-hook-result')
          expect(bytes.length).toBeLessThanOrEqual(60 * 1024);
      const marker = session.authority.extensionRecord(
        'hook_execution',
        hostedHookOccurrenceId(event, `prompt:${shellCall.callId}`),
      )!.record as { resultRef: ManagedSessionDurableRef };
      const saved = JSON.parse(
        (await session.resources.read(marker.resultRef)).toString(),
      );
      expect(saved.output).toMatchObject({
        reason: expect.stringContaining('60 KiB'),
        stopReason:
          'Hosted Shell description contains an unpaired UTF-16 surrogate. Provide valid Unicode and retry.',
      });
      if (event === HookEventName.PermissionRequest) {
        expect(saved.output.hookSpecificOutput).toEqual({
          decision: { behavior: 'deny', interrupt: true },
        });
        expect(broker.acquire).toHaveBeenCalledOnce();
      } else expect(saved.output.hookSpecificOutput).toBeUndefined();
    }
    expect(broker.prepare).not.toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();
    const history = await session.sink.project();
    expect(history.map((entry) => entry.type)).toEqual([
      'assistant',
      'tool_result',
    ]);
    const executed = hookControl.mock.calls.filter(
      ([operation]) => operation.kind === 'hook-execute',
    );
    expect(
      executed.map(
        ([operation]) => operation.kind === 'hook-execute' && operation.hookId,
      ),
    ).toEqual(
      denySibling === HookEventName.PermissionRequest
        ? [
            HookEventName.PreToolUse,
            HookEventName.PreToolUse,
            HookEventName.PermissionRequest,
          ]
        : denySibling
          ? [event, event]
          : bothEvents
            ? [
                HookEventName.PreToolUse,
                HookEventName.PreToolUse,
                HookEventName.PermissionRequest,
                HookEventName.PermissionRequest,
              ]
            : bounded && event === HookEventName.PermissionRequest
              ? [`${event}:metadata`, event]
              : [event],
    );
    const restored = createTurn(true, approval, makeHooks());
    const count = hookControl.mock.calls.length;
    const markerRefs = bothEvents
      ? new Set(
          [HookEventName.PermissionRequest, HookEventName.PreToolUse].flatMap(
            (eventName) => {
              const record = session.authority.extensionRecord(
                'hook_execution',
                hostedHookOccurrenceId(eventName, `prompt:${shellCall.callId}`),
              )!.record as {
                inputRef: ManagedSessionDurableRef;
                resultRef: ManagedSessionDurableRef;
              };
              return [record.inputRef, record.resultRef].map(
                (ref) => ref.resourceId,
              );
            },
          ),
        )
      : undefined;
    const read = session.resources.read.bind(session.resources);
    let unblock = () => {};
    const gate = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    const reads: string[] = [];
    const spy = bothEvents
      ? vi.spyOn(session.resources, 'read').mockImplementation(async (ref) => {
          if (markerRefs!.has(ref.resourceId)) {
            reads.push(ref.resourceId);
            await gate;
          }
          return read(ref);
        })
      : undefined;
    const resuming = restored.resumeHookResults(
      responses,
      'model',
      new AbortController().signal,
    );
    const drained = Promise.allSettled([resuming]);
    try {
      if (bothEvents)
        await vi.waitFor(() => expect(reads).toHaveLength(4), {
          timeout: 10_000,
        });
    } finally {
      unblock();
      await drained;
      spy?.mockRestore();
    }
    expect(await resuming).toEqual(responses);
    expect(
      await restored.resumeHookResults(
        responses,
        'model',
        new AbortController().signal,
      ),
    ).toEqual(responses);
    expect(hookControl).toHaveBeenCalledTimes(count);
    expect(await session.sink.project()).toEqual(history);
    await turn.finish();
    if (event === HookEventName.PreToolUse) {
      expect(settle).toHaveBeenCalledOnce();
      expect((await harness.ensureRunnable()).continuation.phase).toBe(
        'before_model',
      );
      expect(hooks.mountHeld).toBe(true);
    }
    if (unstartedSibling) {
      const originalView = session.authority.extensionRecord.bind(
        session.authority,
      );
      const blocked = vi
        .spyOn(session.authority, 'extensionRecord')
        .mockImplementation((domain, id) => {
          const entry = originalView(domain, id);
          if (
            entry &&
            domain === 'hook_execution' &&
            id ===
              hostedHookOccurrenceId(
                HookEventName.PermissionRequest,
                `prompt:${batch[1].callId}`,
              )
          ) {
            const record = entry.record as { run: Record<string, unknown> };
            return {
              ...entry,
              record: {
                ...record,
                run: {
                  ...record.run,
                  state: 'recovery_blocked',
                  reason: 'handler_unavailable',
                },
              },
            };
          }
          return entry;
        });
      try {
        await expect(
          createTurn(true, approval, makeHooks()).resumeHookResults(
            responses,
            'model',
            new AbortController().signal,
          ),
        ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
      } finally {
        blocked.mockRestore();
      }
    }
    await restored.close();
  },
);

it.each(['live arguments', 'persisted error text'] as const)(
  'rejects contradictory Unicode refusal evidence: %s',
  async (mismatch) => {
    const hooks = hookSession(vi.fn());
    const call = {
      ...calls[0],
      name: 'run_shell_command',
      args: { command: '\ud800' },
    };
    turn = createTurn(true, undefined, hooks);
    const assistant = [
      {
        functionCall: {
          id: call.callId,
          name: call.name,
          args:
            mismatch === 'live arguments'
              ? { command: 'different\ud800' }
              : call.args,
        },
      },
    ];
    if (mismatch === 'live arguments') {
      await expect(
        turn.execute([call], assistant, 'model', new AbortController().signal),
      ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
    } else {
      const responses = await turn.execute(
        [call],
        assistant,
        'model',
        new AbortController().signal,
      );
      const tampered = structuredClone(responses);
      tampered[0].functionResponse!.response!['error'] = 'different error';
      await expect(
        createTurn(true, undefined, hooks).resumeHookResults(
          tampered,
          'model',
          new AbortController().signal,
        ),
      ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
      await expect(
        createTurn(true, undefined, hooks).resumeHookResults(
          responses,
          'model',
          new AbortController().signal,
        ),
      ).resolves.toEqual(responses);
    }
    expect((await session.sink.project()).map((entry) => entry.type)).toEqual([
      'assistant',
      'tool_result',
    ]);
    expect(broker.execute).not.toHaveBeenCalled();
    expect(hooks.fire).not.toHaveBeenCalled();
  },
);

it('keeps Unicode refusal replay blocked by a real unresolved sibling Hook', async () => {
  const pin = {
    catalogId: 'unresolved',
    catalogRevision: 1,
    definitionDigest: 'a'.repeat(64),
  };
  const hookControl = vi.fn<HostedWorkspaceBroker['hookControl']>(
    async (operation) => ({
      operationId: operation.operationId,
      ...(operation.kind === 'hook-catalog'
        ? {
            state: 'settled' as const,
            catalog: {
              ...pin,
              hooks: [
                {
                  hookId: 'unresolved',
                  eventName: HookEventName.PermissionRequest,
                  sequential: false,
                  async: false,
                  failClosed: true,
                  onceKey: null,
                  config: { type: 'command' as const },
                },
              ],
            },
          }
        : { state: 'outcome_unknown' as const }),
    }),
  );
  const hookBroker = {
    ...broker,
    runtimeSessionId: 'prompt',
    hookControl,
    runtime: {
      bindingId: 'binding',
      generation: '1',
      workspaceGeneration: '1',
    },
  } as unknown as HostedWorkspaceBroker;
  const makeHooks = () =>
    new HostedHookSession(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      pin,
      hookBroker,
    );
  const hooks = makeHooks();
  const malformed = {
    ...calls[0],
    name: 'run_shell_command',
    args: { command: '\ud800' },
  };
  const batch = [malformed, calls[1]];
  turn = createTurn(true, undefined, hooks);
  const responses = await turn.execute(
    batch,
    batch.map((call) => ({
      functionCall: {
        id: call.callId,
        name: call.name,
        args: call.args,
      },
    })),
    'model',
    new AbortController().signal,
  );
  const sibling = batch[1];
  await expect(
    hooks.fire(
      HookEventName.PermissionRequest,
      `prompt:${sibling.callId}`,
      {
        tool_name: sibling.name,
        tool_input: sibling.args,
        tool_use_id: sibling.callId,
        prompt_id: 'prompt',
      },
      new AbortController().signal,
    ),
  ).rejects.toThrow('Hosted Hook requires reconciliation');
  const child = session.authority
    .extensionRecordsInDomain('hook_execution')
    .map(
      (entry) =>
        entry.record as { hookId: string; run: Record<string, unknown> },
    )
    .find((record) => record.hookId === 'unresolved')!;
  expect(child.run).toMatchObject({
    state: 'recovery_blocked',
    execution: 'outcome_unknown',
  });
  const marker = await hooks.status(
    hostedHookOccurrenceId(
      HookEventName.PermissionRequest,
      `prompt:${sibling.callId}`,
    ),
    true,
  );
  expect(marker.resultRef).toBeNull();
  expect(marker.run.execution).toBe('dispatch_started');
  await expect(
    createTurn(true, undefined, makeHooks()).resumeHookResults(
      responses,
      'model',
      new AbortController().signal,
    ),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  expect(broker.execute).not.toHaveBeenCalled();
});
