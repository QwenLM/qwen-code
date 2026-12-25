/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import type { Part } from '@google/genai';
import { expect, it, vi } from 'vitest';
import {
  openManagedSession,
  type ManagedSession,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { createManagedHarnessHandle } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-factory.js';
import { createHttpManagedSessionStores } from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import {
  HOSTED_TOOL_INPUT_ORDER,
  HostedHookSession,
} from './hosted-hook-session.js';
import { HookEventName } from '@qwen-code/qwen-code-core/hooks/types.js';
import { type HostedWorkspaceBroker } from './hosted-workspace-broker.js';
import type { HostedWorkspaceToolTurn } from './hosted-workspace-tool-turn.js';
import type { HostedApprovalWaiters } from './hosted-tool-approval.js';
import { resolveHostedAction } from './hosted-tool-approval.js';
import { HostedSkillCatalog } from './hosted-skill-catalog.js';
import {
  calls,
  parts,
  answer,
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
const { createTurn, actionIds, requested, checkpoint, hookSession } =
  setupHostedWorkspaceToolTurnFixture(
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

it.each([false, true])(
  'loads a > 60 KiB Skill with chunked PostToolUse/PostToolBatch inputs and recovers (matching hook: %s)',
  async (matchingHook) => {
    const remote = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:1',
      sessionKey: session.authority.sessionHeader.sessionKey,
      writerId: 'test',
    });
    const publish = session.resources.publish.bind(session.resources);
    const publishedKinds: string[] = [];
    vi.spyOn(session.resources, 'publish').mockImplementation(
      async (kind, bytes) => {
        publishedKinds.push(kind);
        await remote.resourceStore.publish(kind, bytes);
        return publish(kind, bytes);
      },
    );
    const largeSkillBody = `# Large Skill\n\n${'中文和English混合指令内容。'.repeat(2200)}`;
    expect(Buffer.byteLength(largeSkillBody, 'utf8')).toBeGreaterThan(
      64 * 1024,
    );
    const skills = new HostedSkillCatalog([
      {
        name: 'large-skill',
        description: 'Large skill exceeding 60 KiB.',
        body: largeSkillBody,
      },
    ]);
    const pin = {
      catalogId: 'large-skill-hooks',
      catalogRevision: 1,
      definitionDigest: 'b'.repeat(64),
    };
    const seenExecuteInputs: Array<{
      hookId: string;
      input: Record<string, unknown>;
    }> = [];
    const control = vi.fn<HostedWorkspaceBroker['hookControl']>(
      async (operation) => {
        if (operation.kind === 'hook-execute') {
          seenExecuteInputs.push({
            hookId: operation.hookId,
            input: operation.input as unknown as Record<string, unknown>,
          });
        }
        return {
          operationId: operation.operationId,
          state: 'settled',
          ...(operation.kind === 'hook-catalog'
            ? {
                catalog: {
                  ...pin,
                  hooks: matchingHook
                    ? [
                        {
                          hookId: 'post-use',
                          eventName: HookEventName.PostToolUse,
                          sequential: false,
                          async: false,
                          onceKey: null,
                          failClosed: true,
                          config: { type: 'command' as const },
                        },
                        {
                          hookId: 'post-batch',
                          eventName: HookEventName.PostToolBatch,
                          sequential: false,
                          async: false,
                          onceKey: null,
                          failClosed: true,
                          config: { type: 'command' as const },
                        },
                      ]
                    : [],
                },
              }
            : { result: { success: true, outcome: 'success', duration: 0 } }),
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
      hookControl: control,
    } as unknown as HostedWorkspaceBroker;
    const createHooks = () =>
      new HostedHookSession(
        { baseUrl: 'http://127.0.0.1:1', token: 'test' },
        session,
        pin,
        hookBroker,
      );
    const skillCall = {
      ...calls[0],
      name: 'skill',
      args: { skill: 'large-skill' },
    };
    const skillParts = [
      {
        functionCall: {
          id: skillCall.callId,
          name: skillCall.name,
          args: skillCall.args,
        },
      },
    ];
    turn = createTurn(false, { mode: 'yolo' }, createHooks(), skills);
    const responses = await turn.execute(
      [skillCall],
      skillParts,
      'model',
      new AbortController().signal,
    );
    expect(turn.hookStopReason).toBeUndefined();
    expect(responses[0].functionResponse?.response?.['output']).toBe(
      skills.response({ skill: 'large-skill' }),
    );
    expect(publishedKinds).toContain('managed-hook-input-chunks');
    expect(publishedKinds).toContain('managed-hook-input-part');
    if (matchingHook) {
      expect(seenExecuteInputs.map((entry) => entry.hookId)).toEqual([
        'post-use',
        'post-batch',
      ]);
      expect(seenExecuteInputs[0].input['tool_response']).toEqual({
        output: skills.response({ skill: 'large-skill' }),
        llmContent: skills.response({ skill: 'large-skill' }),
        returnDisplay: '',
      });
      expect(
        (
          seenExecuteInputs[1].input['tool_calls'] as Array<
            Record<string, unknown>
          >
        )[0]['tool_response'],
      ).toEqual({
        output: skills.response({ skill: 'large-skill' }),
      });
    } else {
      expect(seenExecuteInputs).toEqual([]);
    }
    const controlCallsBeforeRestore = control.mock.calls.length;
    const key = session.authority.sessionHeader.sessionKey;
    await turn.close();
    await session.close();
    session = await openManagedSession({
      runtimeBaseDir: root,
      cwd: root,
      transcriptPath: path.join(root, 'transcript.jsonl'),
      sessionId: key.sessionId,
      sessionKey: key,
      version: 'test',
      workerId: 'reopened-worker',
      activationLeaseDurationMs: 60000,
    });
    harness = createManagedHarnessHandle(session);
    await harness.ensureRunnable();
    const restored = createTurn(false, { mode: 'yolo' }, createHooks(), skills);
    turn = restored;
    const resumed = await restored.resumeHookResults(
      responses,
      'model',
      new AbortController().signal,
    );
    expect(resumed).toEqual(responses);
    expect(restored.hookStopReason).toBeUndefined();
    expect(control).toHaveBeenCalledTimes(controlCallsBeforeRestore);
  },
);
