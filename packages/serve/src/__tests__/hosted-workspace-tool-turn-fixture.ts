/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Part } from '@google/genai';
import { afterEach, beforeEach, expect, vi, type Mock } from 'vitest';
import {
  openManagedSession,
  type ManagedSession,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { createManagedHarnessHandle } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-factory.js';
import type { ManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import type { ToolResultEnvelope } from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-result.js';
import {
  ManagedSessionStoreHttpError,
  type HttpToolPublicationOwner,
} from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import { parseHookExecution } from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-record.js';
import { HookEventName } from '@qwen-code/qwen-code-core/hooks/types.js';
import type { HostedExtensionToolConfig } from '../hosted-extension-tool-context.js';
import {
  HostedHookSession,
  hostedHookOccurrenceId,
} from '../hosted-hook-session.js';
import type { HostedWorkspaceBroker } from '../hosted-workspace-broker.js';
import {
  HostedWorkspaceToolTurn,
  type HostedShellTurnOptions,
} from '../hosted-workspace-tool-turn.js';
import {
  HOSTED_TOOL_APPROVAL_POLICY,
  HostedApprovalWaiters,
  type HostedApprovalMode,
  type HostedApprovalSettings,
} from '../hosted-tool-approval.js';
import { HostedSkillCatalog } from '../hosted-skill-catalog.js';
import { isSlowTestHost } from '../support/test-utils/slow-test-host.js';
import { WORKSPACE_CAPABILITY_DIGEST } from '../managed-workspace-activation.js';

import {
  HOSTED_BROKER_METHODS,
  type HostedBrokerMock,
  type HostedEnablementFlags,
} from './hosted-workspace-tool-turn-mocks.js';

export type { HostedBrokerMock, HostedEnablementFlags };
export type HostedHarness = ReturnType<typeof createManagedHarnessHandle>;
export type HostedCommit = ConstructorParameters<
  typeof HostedWorkspaceToolTurn
>[4];
export type HostedMessageFitsInline = ConstructorParameters<
  typeof HostedWorkspaceToolTurn
>[5];

export interface HostedTurnState {
  root: string;
  session: ManagedSession;
  harness: HostedHarness;
  turn: HostedWorkspaceToolTurn;
  commit: HostedCommit;
  waiters: HostedApprovalWaiters;
  expectWritesStopped: boolean;
}

export interface HostedTurnHandles {
  readonly messageFitsInline: Mock<HostedMessageFitsInline>;
  state: HostedTurnState;
}

export const calls = ['read_file', 'edit'].map((name, index) => ({
  name,
  callId: `call-${index}`,
  args: {
    file_path: 'file.txt',
    ...(index ? { old_string: 'a', new_string: 'b' } : {}),
  },
  isClientInitiated: false,
  prompt_id: 'prompt',
}));

export const parts: Part[] = calls.map((call) => ({
  functionCall: { id: call.callId, name: call.name, args: call.args },
}));

export const publishedSkills = () =>
  new HostedSkillCatalog([
    {
      name: 'review',
      description: 'Review code changes.',
      body: 'Consult scripts/review.js before reviewing.',
      base_directory: '.qwen/skills/review',
    },
  ]);

export const answer = (
  optionId: string,
  extra: Record<string, unknown> = {},
) => ({
  optionId,
  inputRevision: 1,
  policyRevision: HOSTED_TOOL_APPROVAL_POLICY,
  ...extra,
});

// requested() polls the Turn's sequential fsynced durable writes (options
// publish, action request, durable-wait checkpoint). A fixed budget for that
// chain flaked on the shared pool (#13397, #15093), so budget it through the
// slow-host policy.
export function requestedWaitBudgetMs(
  slowHost: boolean,
  runnerName: string | undefined,
): number {
  if (!slowHost) return 10_000;
  const ceiling = runnerName?.startsWith('ecs-qwen-') ? 60_000 : 15_000;
  return Math.min(20_000, ceiling - 3_000);
}

export const SLOW_HOST = isSlowTestHost();
export const BUDGET_RUNNER_NAME = process.env['RUNNER_NAME'];
export const REQUESTED_TIMEOUT_MS = requestedWaitBudgetMs(
  SLOW_HOST,
  BUDGET_RUNNER_NAME,
);

export const editA = calls[1].args;
export const editB = { ...editA, file_path: 'b.txt' };
export const editC = { ...editA, file_path: 'c.txt' };
export const permitB = () => ({
  hookSpecificOutput: {
    hookEventName: HookEventName.PermissionRequest,
    decision: { behavior: 'allow', updatedInput: editB },
  },
});
export const reportedInputs = (
  hit: { input: Record<string, unknown> } | undefined,
) =>
  (hit?.input['tool_calls'] as Array<Record<string, unknown>>).map(
    (call) => call['tool_input'],
  );

export const replaceWith = (updatedInput: unknown) => () => ({
  hookSpecificOutput: { hookEventName: HookEventName.PreToolUse, updatedInput },
});
export const allowWith = (updatedInput?: unknown) => () => ({
  hookSpecificOutput: {
    hookEventName: HookEventName.PermissionRequest,
    decision: {
      behavior: 'allow',
      ...(updatedInput === undefined ? {} : { updatedInput }),
    },
  },
});
export const hookInputs = (
  hits: ReadonlyArray<{ event: string; input: Record<string, unknown> }>,
) =>
  hits.map(({ event, input }) => [
    event,
    event === HookEventName.PostToolBatch
      ? reportedInputs({ input })[0]
      : input['tool_input'],
  ]);

export function monitorCall() {
  const call = {
    ...calls[0],
    name: 'monitor',
    callId: 'monitor-call',
    args: { command: 'tail -f build.log' },
  };
  const callParts: Part[] = [
    {
      functionCall: {
        id: call.callId,
        name: call.name,
        args: call.args,
      },
    },
  ];
  return { call, parts: callParts };
}

export function backgroundCall() {
  const call = {
    ...calls[0],
    name: 'run_shell_command',
    callId: 'background-call',
    args: { command: 'echo hi', is_background: true as const },
  };
  const callParts: Part[] = [
    {
      functionCall: {
        id: call.callId,
        name: call.name,
        args: call.args,
      },
    },
  ];
  return { call, parts: callParts };
}

export function capacityExhausted() {
  return new ManagedSessionStoreHttpError(
    429,
    'managed_tool_publication_capacity_exhausted',
    'Tool publication reservation refused at the active_captures limit',
  );
}

export function retentionExhausted() {
  return new ManagedSessionStoreHttpError(
    409,
    'managed_tool_publication_retention_exhausted',
    'Tool publication reservation refused at the session_bytes limit',
  );
}

export const CAPACITY_ANSWER =
  'This call was not started: Tool publication reservation refused at the active_captures limit. Retry after the running tools finish.';
export const BYSTANDER_ANSWER =
  'This call was not started: another call in its batch was refused before any call ran (Tool publication reservation refused at the active_captures limit). This call needs no tool output capacity, so it can be retried in a batch without the refused calls.';

export function answerText(responses: Part[]): string[] {
  return responses.map((part) =>
    String(
      (
        part.functionResponse?.response as Record<string, unknown> | undefined
      )?.['error'],
    ),
  );
}

export const foregroundShell = {
  ...calls[0],
  name: 'run_shell_command',
  callId: 'foreground-call',
  args: { command: 'echo hi' },
};
export const foregroundParts: Part[] = [
  {
    functionCall: {
      id: foregroundShell.callId,
      name: foregroundShell.name,
      args: foregroundShell.args,
    },
  },
];
export const unreachedOutcome: ToolResultEnvelope = {
  executionStatus: 'success',
  responseParts: [{ text: 'unreached' }],
  capture: null,
};

export function setupHostedWorkspaceToolTurnFixture(
  broker: HostedBrokerMock,
  enablement: HostedEnablementFlags,
  readState: () => HostedTurnState,
  onReset: (next: HostedTurnState) => void,
  messageFitsInline: Mock<HostedMessageFitsInline>,
) {
  const state = new Proxy(
    {} as HostedTurnState & {
      messageFitsInline: Mock<HostedMessageFitsInline>;
    },
    {
      get: (_target, prop) =>
        prop === 'messageFitsInline'
          ? messageFitsInline
          : readState()[prop as keyof HostedTurnState],
    },
  );

  function createTurn(
    shell = false,
    approval?: {
      mode: HostedApprovalMode;
      timeoutMs?: number;
      readSettings?: () => Promise<HostedApprovalSettings>;
      isBlocked?: () => boolean;
      permissionRules?: HostedApprovalSettings['permissionRules'];
    },
    hooks?: HostedHookSession,
    skills?: HostedSkillCatalog,
    planMode: 'none' | 'public' | 'member' = 'none',
    shellEnvironment?: Record<string, string | null>,
  ) {
    return new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      state.session,
      state.harness,
      'prompt',
      state.commit,
      state.messageFitsInline,
      shell
        ? {
            resources: state.session.resources,
            assertWritable: async () => undefined,
          }
        : undefined,
      undefined,
      approval && {
        settings: {
          mode: approval.mode,
          timeoutMs: approval.timeoutMs ?? 60_000,
          ...(approval.permissionRules
            ? { permissionRules: approval.permissionRules }
            : {}),
        },
        waiters: state.waiters,
        readSettings: approval.readSettings,
        isBlocked: approval.isBlocked,
      },
      {
        hooks,
        skills,
        publicPlanMode: planMode === 'public',
        memberPlanMode: planMode === 'member',
        shellEnvironment,
        ...(planMode === 'public'
          ? { profile: 'hosted-workspace-files/1' }
          : {}),
      },
    );
  }

  function createSearchTurn(profile = 'hosted-workspace-files/1') {
    return new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      state.session,
      state.harness,
      'prompt',
      state.commit,
      state.messageFitsInline,
      undefined,
      undefined,
      undefined,
      { profile },
    );
  }

  function createV3Turn(
    profile = 'hosted-workspace-files/3',
    hooks?: HostedHookSession,
  ) {
    return new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      state.session,
      state.harness,
      'prompt',
      state.commit,
      state.messageFitsInline,
      undefined,
      undefined,
      undefined,
      { profile, hooks },
    );
  }

  beforeEach(async () => {
    for (const method of HOSTED_BROKER_METHODS) void broker[method];
    vi.resetAllMocks();
    broker.capabilityDigest = WORKSPACE_CAPABILITY_DIGEST;
    broker.backgroundWork = undefined;
    broker.runtime = undefined;
    broker.backgroundProcessStatus.mockResolvedValue({ state: 'unknown' });
    for (const method of [
      broker.authorizeLifecycle,
      broker.warm,
      broker.resolveCapabilities,
      broker.acquire,
      broker.cancel,
      broker.release,
      broker.releaseMount,
    ])
      method.mockResolvedValue(undefined);
    const root = await mkdtemp(path.join(tmpdir(), 'hosted-tool-turn-'));
    const sessionKey = {
      tenantId: 'tenant',
      workspaceId: 'workspace',
      sessionId: randomUUID(),
    };
    const resources = LocalManagedSessionResourceStore.create({
      runtimeBaseDir: root,
      sessionKey,
    });
    const definitionRef = await resources.publish(
      'managed-definition',
      Buffer.from('{}'),
    );
    const rootSnapshotRef = await resources.publish(
      'managed-root',
      Buffer.from('{}'),
    );
    const session = await openManagedSession({
      runtimeBaseDir: root,
      cwd: root,
      transcriptPath: path.join(root, 'transcript.jsonl'),
      sessionId: sessionKey.sessionId,
      sessionKey,
      version: 'test',
      workerId: 'worker',
      activationLeaseDurationMs: 60_000,
      create: { definitionRef, rootSnapshotRef, createdBy: 'test' },
    });
    broker.fileHistory.mockResolvedValue({
      ownerSessionId: sessionKey.sessionId,
      snapshots: [],
      files: {},
    });
    const harness = createManagedHarnessHandle(session);
    await harness.ensureRunnable();
    broker.readWorkspaceContext.mockResolvedValue({
      cwdRelative: '.',
      contextRevision: '1',
    });
    broker.prepare.mockImplementation(async () => randomUUID());
    broker.execute.mockResolvedValue({
      executionStatus: 'success',
      responseParts: [{ text: 'original result' }],
    });
    const commit: HostedCommit = async (
      type,
      messageParts,
      model,
      identity,
      diagnostics,
    ) => {
      const uuid = identity?.uuid ?? randomUUID();
      await session.sink.write(
        {
          uuid,
          parentUuid: null,
          sessionId: sessionKey.sessionId,
          timestamp: identity?.timestamp ?? new Date().toISOString(),
          model,
          type,
          cwd: root,
          version: 'test',
          daemonPromptId: 'prompt',
          ...(identity?.clientInitiatedSkills
            ? { clientInitiatedSkills: true }
            : {}),
          message: {
            role: type === 'assistant' ? 'model' : 'user',
            parts: messageParts,
          },
        },
        diagnostics,
      );
      return uuid;
    };
    state.messageFitsInline.mockReturnValue(true);
    broker.registerPublisher.mockResolvedValue('1');
    broker.acknowledge.mockResolvedValue(undefined);
    const waiters = new HostedApprovalWaiters();
    onReset({
      root,
      session,
      harness,
      turn: undefined as unknown as HostedWorkspaceToolTurn,
      commit,
      waiters,
      expectWritesStopped: false,
    });
    const turn = createTurn();
    onReset({
      root,
      session,
      harness,
      turn,
      commit,
      waiters,
      expectWritesStopped: false,
    });
  });

  afterEach(async () => {
    // Restores the production default a case closed on purpose.
    enablement.childRun = true;
    enablement.monitorRun = true;
    await state.turn?.close();
    vi.restoreAllMocks();
    // A Session whose writes stopped cannot record its own close.
    if (state.expectWritesStopped)
      await expect(state.session.close()).rejects.toThrow(/writes stopped/);
    else await state.session?.close();
    await rm(state.root, { recursive: true, force: true });
  });

  function actionIds(): string[] {
    return [
      ...new Set(
        state.session.authority
          .eventsInSequenceRange(1, state.session.authority.committedSequence)
          .filter((event) => event.kind === 'action.changed')
          .map((event) => event.payload['requestId'] as string),
      ),
    ];
  }

  async function checkpoint() {
    const authorization =
      await state.session.authority.harnessRunAuthorization();
    if (authorization.status !== 'runnable') throw new Error('No checkpoint');
    return authorization.checkpoint;
  }

  async function requested(count = 1): Promise<string> {
    let requestId = '';
    // The Action request commits first and its await_action checkpoint after
    // it, each behind fsynced durable writes.
    await vi.waitFor(
      async () => {
        const ids = actionIds();
        expect(ids).toHaveLength(count);
        requestId = ids.at(-1)!;
        expect(state.session.authority.action(requestId)?.state).toBe(
          'requested',
        );
        expect((await checkpoint()).continuation.phase).toBe('await_action');
      },
      { timeout: REQUESTED_TIMEOUT_MS },
    );
    return requestId;
  }

  async function toolResults() {
    return (await state.session.sink.project())
      .filter((record) => record.type === 'tool_result')
      .map((record) =>
        record.message?.parts?.map((part) => part.functionResponse?.id),
      );
  }

  async function toolResultErrors() {
    return (await state.session.sink.project())
      .filter((record) => record.type === 'tool_result')
      .flatMap((record) => record.message?.parts ?? [])
      .map((part) => part.functionResponse?.response?.['error']);
  }

  function hookSession(fire: HostedHookSession['fire']): HostedHookSession {
    return {
      fire,
      recordBackgroundShell: vi.fn(),
      broker: { ...broker, runtimeSessionId: 'prompt' },
      acquire: () => broker.acquire(),
    } as unknown as HostedHookSession;
  }

  function durableHooks(
    outputs: Partial<
      Record<HookEventName, (input: Record<string, unknown>) => unknown>
    >,
    oversized?: HookEventName,
  ) {
    const pin = {
      catalogId: 'recorded-input',
      catalogRevision: 1,
      definitionDigest: 'a'.repeat(64),
    };
    const seen: Array<{ event: string; input: Record<string, unknown> }> = [];
    const hookControl = vi.fn<HostedWorkspaceBroker['hookControl']>(
      async (operation) => {
        if (operation.kind === 'hook-catalog')
          return {
            operationId: operation.operationId,
            state: 'settled',
            catalog: {
              ...pin,
              hooks: Object.keys(outputs).map((eventName) => ({
                hookId: eventName,
                eventName: eventName as HookEventName,
                sequential: false,
                async: false,
                failClosed: true,
                onceKey: null,
                config: {
                  type:
                    eventName === oversized
                      ? ('function' as const)
                      : ('command' as const),
                },
              })),
            },
          };
        if (operation.kind !== 'hook-execute')
          throw new Error(`Unexpected ${operation.kind}`);
        const input = operation.input as unknown as Record<string, unknown>;
        seen.push({ event: operation.hookId, input });
        const output = outputs[operation.hookId as HookEventName]?.(input);
        return {
          operationId: operation.operationId,
          state: 'settled',
          result: {
            success: true,
            outcome: 'success',
            duration: 0,
            ...(output === undefined
              ? {}
              : { output: output as Record<string, unknown> }),
          },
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
    const create = () => {
      const hooks = new HostedHookSession(
        { baseUrl: 'http://127.0.0.1:1', token: 'test' },
        state.session,
        pin,
        hookBroker,
      );
      hooks.setMessagesProvider(() => [
        { text: 'x'.repeat(8 * 1024 * 1024 + 1) },
      ]);
      return hooks;
    };
    return { create, seen };
  }

  async function savedHook(event: HookEventName, occurrenceId: string) {
    const marker = state.session.authority.extensionRecord(
      'hook_execution',
      hostedHookOccurrenceId(event, occurrenceId),
    )!;
    const record = parseHookExecution(marker.record);
    const read = async (ref: ManagedSessionDurableRef) =>
      JSON.parse(
        (await state.session.resources.read(ref)).toString(),
      ) as Record<string, unknown>;
    return {
      marker,
      plan: await read(record.planRef),
      result: record.resultRef ? await read(record.resultRef) : undefined,
    };
  }

  async function toolInputOf(ref: ManagedSessionDurableRef): Promise<unknown> {
    return JSON.parse(
      JSON.parse((await state.session.resources.read(ref)).toString())
        .payloadJson,
    ).input;
  }

  function backgroundTurnRig(
    outcome: ToolResultEnvelope,
    options: {
      attached?: boolean;
      lane?: HostedShellTurnOptions;
      notStartedProven?: boolean;
      reserveRefused?: boolean;
      refuse?: (executionCallId: string | undefined) => Error | undefined;
      fitsInline?: (type: string) => boolean;
      publicationMissing?: boolean;
      foregroundOnly?: boolean;
      extensionConfig?: HostedExtensionToolConfig;
      closeResults?: ReadonlyArray<'NOT_STARTED' | 'MISSING'>;
      executionCallIds?: readonly string[];
      hooks?: HostedHookSession;
      approval?: 'default';
    } = {},
  ) {
    enablement.childRun = true;
    const order: string[] = [];
    const closed: string[] = [];
    const publications = new Map<string, string>();
    const refused = new Set<string>();
    const orchestrator = {
      calls: [] as Array<readonly [string, unknown]>,
      record(id: string) {
        return options.attached === true
          ? {
              ...({} as Record<string, unknown>),
              startReceiptRef: {
                resourceId: `receipt-${id}`,
                kind: 'managed-runtime-receipt',
                schemaVersion: 1,
                byteLength: 1,
                digest: 'a'.repeat(64),
              },
            }
          : undefined;
      },
      async admit(params: unknown) {
        orchestrator.calls.push(['admit', params]);
      },
      async dispatchStarted(id: string, runtime: unknown) {
        orchestrator.calls.push(['dispatchStarted', { id, runtime }]);
      },
      async attach(id: string, runtime: unknown, receipt: unknown) {
        orchestrator.calls.push(['attach', { id, runtime, receipt }]);
      },
      async settleFailed(id: string, params: unknown) {
        orchestrator.calls.push(['settleFailed', { id, params }]);
      },
    };
    const owner = {
      owner: async () => ({ writerId: 'worker', writerGeneration: 1 }),
      rememberAdmission: vi.fn(),
      request: vi.fn(async (route: string, body: unknown) => {
        const operation = (body as { operation?: string }).operation;
        if (route === '/grants' && operation === 'reserve') {
          order.push('reserve');
          if (options.reserveRefused === true)
            throw new ManagedSessionStoreHttpError(
              500,
              'store_unavailable',
              'reserve refused',
            );
          const binding = (
            body as {
              binding?: { executionCallId?: string; publicationId?: string };
            }
          ).binding;
          if (binding?.executionCallId && binding.publicationId)
            publications.set(binding.executionCallId, binding.publicationId);
          const refusal = options.refuse?.(binding?.executionCallId);
          if (refusal) {
            if (binding?.publicationId) refused.add(binding.publicationId);
            throw refusal;
          }
          return { state: 'OPEN' };
        }
        if (route === '/grants' && operation === 'renew') {
          order.push('renew');
          return { state: 'OPEN' };
        }
        if (route === '/grants' && operation === 'close_not_started') {
          order.push('close_not_started');
          const publicationId = String(
            (body as { publicationId?: string }).publicationId,
          );
          closed.push(publicationId);
          if (refused.has(publicationId))
            throw new ManagedSessionStoreHttpError(
              400,
              'invalid_request',
              'The request is invalid.',
            );
          const closeResult =
            options.closeResults?.[
              order.filter((item) => item === 'close_not_started').length - 1
            ];
          if (options.publicationMissing || closeResult === 'MISSING')
            throw new ManagedSessionStoreHttpError(
              404,
              'publication_not_found',
              'Publication does not exist',
            );
          return {
            state:
              closeResult ??
              (options.notStartedProven === false ? 'RUNNING' : 'NOT_STARTED'),
          };
        }
        throw new Error('Unexpected publication route ' + route);
      }),
    } as unknown as HttpToolPublicationOwner;
    broker.prepareV3.mockImplementation(async () => {
      const index = broker.prepareV3.mock.calls.length - 1;
      return {
        executionCallId: options.executionCallIds?.[index] ?? 'shell-execution',
        runtimeBindingId: `binding-${index + 1}`,
        bindingGeneration: '1',
      };
    });
    broker.executeV3.mockImplementation(async () => {
      order.push('execute');
      expect(state.session.authority.latestCheckpoint?.boundary).toBe(
        'durable_wait',
      );
      return outcome;
    });
    broker.acknowledgeV3.mockImplementation(async () => {
      order.push('ack');
      expect(state.session.authority.latestCheckpoint?.boundary).toBeNull();
    });
    const rigTurn = new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      state.session,
      state.harness,
      'prompt',
      async (type, messageParts, model, identity) => {
        order.push(type);
        const uuid = identity?.uuid ?? randomUUID();
        await state.session.sink.write({
          uuid,
          parentUuid: null,
          sessionId: state.session.authority.sessionHeader.sessionKey.sessionId,
          timestamp: identity?.timestamp ?? new Date().toISOString(),
          type,
          cwd: state.root,
          version: 'test',
          daemonPromptId: 'prompt',
          model,
          message: {
            role: type === 'assistant' ? 'model' : 'user',
            parts: messageParts,
          },
        });
        return uuid;
      },
      (type: string) => options.fitsInline?.(type) ?? true,
      { owner, captureBytes: 1024 * 1024 },
      undefined,
      options.approval
        ? {
            settings: { mode: options.approval, timeoutMs: 100 },
            waiters: state.waiters,
          }
        : undefined,
      {
        hooks: options.hooks,
        childRuns: orchestrator as never,
        backgroundLane: options.lane,
        foregroundOnly: options.foregroundOnly,
        extensionConfig: options.extensionConfig,
      },
    );
    return {
      order,
      closed,
      publications,
      orchestrator,
      turn: rigTurn,
      lane: options.lane,
    };
  }

  function monitorTurnRig(
    outcome: ToolResultEnvelope,
    opts: {
      notStartedProven?: boolean;
      lane?: HostedShellTurnOptions;
      reserveRefused?: boolean;
      capacityRefused?: boolean;
      foregroundOnly?: boolean;
    } = {},
  ) {
    enablement.childRun = true;
    enablement.monitorRun = true;
    const order: string[] = [];
    const options = {
      resources: {} as never,
      assertWritable: async () => {},
      monitorLoops: undefined as Map<string, unknown> | undefined,
      publisher: undefined as unknown,
    } as unknown as HostedShellTurnOptions;
    const monitors = {
      calls: [] as Array<readonly [string, unknown]>,
      attached: new Map<string, unknown>(),
      record(id: string) {
        return monitors.attached.get(id);
      },
      lastAdmit: undefined as Record<string, unknown> | undefined,
      async admit(params: Record<string, unknown>) {
        monitors.calls.push(['admit', params]);
        monitors.lastAdmit = params;
      },
      async dispatchStarted(id: string, runtime: unknown) {
        monitors.calls.push(['dispatchStarted', { id, runtime }]);
      },
      async attach(id: string, runtime: unknown, receipt: unknown) {
        monitors.calls.push(['attach', { id, runtime, receipt }]);
        const argsRef = await state.session.resources.publish(
          'managed-tool-args',
          Buffer.from(
            JSON.stringify(monitors.lastAdmit?.['args'] ?? {}),
            'utf8',
          ),
        );
        const bound = runtime as {
          runtimeBindingId: string;
          generation: string;
        };
        monitors.attached.set(id, {
          monitorId: id,
          ownerScopeId:
            state.session.authority.sessionHeader.sessionKey.sessionId,
          commandRef: argsRef,
          maxEvents: (monitors.lastAdmit?.['maxEvents'] as number) ?? 100,
          idleTimeoutMs:
            (monitors.lastAdmit?.['idleTimeoutMs'] as number) ?? 300_000,
          debounceMs: (monitors.lastAdmit?.['debounceMs'] as number) ?? 1_000,
          startReceiptRef: {
            resourceId: `receipt-${id}`,
            kind: 'managed-runtime-receipt',
            schemaVersion: 1,
            byteLength: 2,
            digest: 'a'.repeat(64),
          },
          observationSequence: 0,
          lastObservationRef: null,
          notifiedThrough: 0,
          stopReason: null,
          outputRef: null,
          run: {
            state: 'running',
            reason: null,
            definition: null,
            executionCallId: id,
            effectId: null,
            dispatchId: null,
            deliveryId: null,
            execution: 'running_attached',
            runtime: bound,
            delivery: null,
          },
        });
      },
      async settleFailed(id: string, params: unknown) {
        monitors.calls.push(['settleFailed', { id, params }]);
      },
    };
    const owner = {
      owner: async () => ({ writerId: 'worker', writerGeneration: 1 }),
      rememberAdmission: vi.fn(),
      request: vi.fn(async (route: string, body: unknown) => {
        const operation = (body as { operation?: string }).operation;
        if (route === '/grants' && operation === 'reserve') {
          order.push('reserve');
          if (opts.reserveRefused === true)
            throw new ManagedSessionStoreHttpError(
              500,
              'store_unavailable',
              'reserve refused',
            );
          if (opts.capacityRefused === true) throw capacityExhausted();
          return { state: 'OPEN' };
        }
        if (route === '/grants' && operation === 'renew') {
          order.push('renew');
          return { state: 'OPEN' };
        }
        if (route === '/grants' && operation === 'close_not_started') {
          order.push('close_not_started');
          if (opts.capacityRefused === true)
            throw new ManagedSessionStoreHttpError(
              400,
              'invalid_request',
              'The request is invalid.',
            );
          return {
            state: opts.notStartedProven === false ? 'RUNNING' : 'NOT_STARTED',
          };
        }
        throw new Error('Unexpected publication route ' + route);
      }),
    } as unknown as HttpToolPublicationOwner;
    broker.prepareV3.mockResolvedValue({
      executionCallId: 'monitor-execution',
      runtimeBindingId: 'binding-1',
      bindingGeneration: '1',
    });
    broker.executeV3.mockImplementation(async () => {
      order.push('execute');
      expect(state.session.authority.latestCheckpoint?.boundary).toBe(
        'durable_wait',
      );
      return outcome;
    });
    broker.acknowledgeV3.mockImplementation(async () => {
      order.push('ack');
      expect(state.session.authority.latestCheckpoint?.boundary).toBeNull();
    });
    const rigTurn = new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      state.session,
      state.harness,
      'prompt',
      async (type, messageParts, model, identity) => {
        order.push(type);
        const uuid = identity?.uuid ?? randomUUID();
        await state.session.sink.write({
          uuid,
          parentUuid: null,
          sessionId: state.session.authority.sessionHeader.sessionKey.sessionId,
          timestamp: identity?.timestamp ?? new Date().toISOString(),
          type,
          cwd: state.root,
          version: 'test',
          daemonPromptId: 'prompt',
          model,
          message: {
            role: type === 'assistant' ? 'model' : 'user',
            parts: messageParts,
          },
        });
        return uuid;
      },
      () => true,
      { owner, captureBytes: 1024 * 1024 },
      opts.lane !== undefined ? undefined : options,
      undefined,
      {
        childRuns: {
          admit: async () => {},
          dispatchStarted: async () => {},
          attach: async () => {},
          settleFailed: async () => {},
          record: () => undefined,
        } as never,
        monitors: monitors as never,
        backgroundLane: opts.lane,
        foregroundOnly: opts.foregroundOnly,
      },
    );
    return { order, monitors, options: opts.lane ?? options, turn: rigTurn };
  }

  function brokerStatusThroughCancel(
    override?: (id: string, cancelled: boolean) => unknown,
  ) {
    broker.status.mockImplementation(async (id: string) => {
      const cancelled = broker.cancel.mock.calls.some(
        ([cancelledId]) => cancelledId === id,
      );
      if (override) {
        const nextState = override(id, cancelled);
        if (nextState !== null) return nextState;
      }
      if (!cancelled) return { state: 'prepared' };
      return {
        state: 'settled',
        executionStatus: /^(shell|monitor)-/.test(id)
          ? 'not_started'
          : 'cancelled',
      };
    });
  }

  async function runtimeItemStates(): Promise<string[]> {
    const authorization =
      await state.session.authority.harnessRunAuthorization();
    if (authorization.status !== 'runnable') return [authorization.status];
    return (authorization.checkpoint.tools?.items ?? []).map(
      (item) => item.state,
    );
  }

  async function toolResultCount(): Promise<number> {
    return (await state.session.sink.project()).filter(
      (record) => record.type === 'tool_result',
    ).length;
  }

  return {
    createTurn,
    createSearchTurn,
    createV3Turn,
    actionIds,
    requested,
    checkpoint,
    toolResults,
    toolResultErrors,
    hookSession,
    durableHooks,
    savedHook,
    toolInputOf,
    backgroundTurnRig,
    monitorTurnRig,
    brokerStatusThroughCancel,
    runtimeItemStates,
    toolResultCount,
  };
}
