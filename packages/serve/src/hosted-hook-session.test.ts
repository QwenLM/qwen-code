/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { WORKSPACE_CAPABILITY_DIGEST } from './managed-workspace-activation.js';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  openManagedSession,
  type ManagedSession,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import { createHttpManagedSessionStores } from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import {
  HookEventName,
  HookType,
} from '@qwen-code/qwen-code-core/hooks/types.js';
import type {
  ManagedHookCatalog,
  ManagedHookControl,
  ManagedHookOperationView,
  ManagedHookResult,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-protocol.js';
import {
  HostedWorkspaceBroker,
  HostedWorkspaceBrokerRejection,
} from './hosted-workspace-broker.js';
import {
  HOSTED_TOOL_INPUT_ORDER,
  HostedHookSession,
  HostedHookInputConflictError,
  HostedHookRecoveryRequiredError,
  parseHostedHookPin,
  hostedConfigScopedOwnerId,
  hostedHookOccurrenceId,
  isHostedConfigScopedOwner,
  readHostedHookInput,
  readHostedHookPlanInput,
  semanticInputDigest,
  type HostedToolInputOrder,
} from './hosted-hook-session.js';
import { ManagedHookRuntime } from './managed-hook-runtime.js';
import { HostedMcpSession } from './hosted-mcp-session.js';
import {
  commitHostedMcpSettings,
  selectedMcpServers,
} from './hosted-mcp-settings.js';
import * as stdio from './support/utils/stdioHelpers.js';
import { HttpHookRunner } from '@qwen-code/qwen-code-core/hooks/httpHookRunner.js';
import { parseHookExecution } from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-record.js';
import { ManagedHookActivationController } from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-activation.js';
import { isSlowTestHost } from './support/test-utils/slow-test-host.js';

// The absent-owner release refusal is reported on the module's debug
// logger only, and that channel is silent unless a debug session is active:
// capture it at the factory so the diagnostic cannot disappear unnoticed.
const hostedHookDebug = vi.hoisted(() => vi.fn());

vi.mock(
  '@qwen-code/qwen-code-core/utils/debugLogger.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/utils/debugLogger.js')
      >();
    return {
      ...actual,
      createDebugLogger: (tag?: string) => {
        const logger = actual.createDebugLogger(tag);
        return tag === 'HOSTED_HOOK_SESSION'
          ? { ...logger, debug: hostedHookDebug }
          : logger;
      },
    };
  },
);

let root: string;
let session: ManagedSession;
let hooks: HostedHookSession;
let requests: ManagedHookControl[];
let catalog: ManagedHookCatalog;
let replies: Map<string, ManagedHookOperationView>;
let execute: (
  operation: Extract<ManagedHookControl, { kind: 'hook-execute' }>,
) => Promise<ManagedHookResult>;
const pin = {
  catalogId: 'deployment',
  catalogRevision: 1,
  definitionDigest: 'a'.repeat(64),
};
const options = { baseUrl: 'http://127.0.0.1:9999', token: 'test' };

const signal = () => new AbortController().signal;

beforeEach(async () => {
  hostedHookDebug.mockClear();
  root = await mkdtemp(path.join(tmpdir(), 'qwen-hosted-hooks-'));
  const key = {
    tenantId: 'tenant',
    workspaceId: 'workspace',
    sessionId: randomUUID(),
  };
  const resources = LocalManagedSessionResourceStore.create({
    runtimeBaseDir: root,
    sessionKey: key,
  });
  session = await openManagedSession({
    runtimeBaseDir: root,
    cwd: root,
    transcriptPath: path.join(root, 'session.jsonl'),
    sessionId: key.sessionId,
    sessionKey: key,
    version: 'test',
    workerId: 'worker',
    activationLeaseDurationMs: 60_000,
    create: {
      definitionRef: await resources.publish(
        'managed-definition',
        Buffer.from('{}'),
      ),
      rootSnapshotRef: await resources.publish(
        'managed-root',
        Buffer.from('{}'),
      ),
      createdBy: 'test',
    },
  });
  requests = [];
  replies = new Map();
  catalog = {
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
  };
  execute = async () => ({
    success: true,
    outcome: 'success',
    duration: 1,
    output: { hookSpecificOutput: { additionalContext: 'checked' } },
  });
  vi.spyOn(HostedWorkspaceBroker.prototype, 'warm').mockResolvedValue();
  vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockImplementation(
    async function (this: HostedWorkspaceBroker) {
      this.runtime = {
        bindingId: 'binding',
        generation: '1',
        workspaceGeneration: '1',
      };
      Object.defineProperty(this, 'acquired', {
        value: true,
        configurable: true,
      });
    },
  );
  vi.spyOn(HostedWorkspaceBroker.prototype, 'release').mockImplementation(
    async function (this: HostedWorkspaceBroker) {
      Object.defineProperty(this, 'acquired', {
        value: false,
        configurable: true,
      });
    },
  );
  vi.spyOn(HostedWorkspaceBroker.prototype, 'hookControl').mockImplementation(
    async (operation) => {
      requests.push(operation);
      if (operation.kind === 'hook-catalog')
        return {
          operationId: operation.operationId,
          state: 'settled',
          catalog: structuredClone(catalog),
        };
      if (operation.kind === 'hook-status' || operation.kind === 'hook-cancel')
        return (
          replies.get(operation.targetOperationId) ?? {
            operationId: operation.targetOperationId,
            state: 'outcome_unknown',
          }
        );
      expect(
        session.authority.extensionRecord(
          'hook_execution',
          operation.operationId,
        )?.run.execution,
      ).toBe('dispatch_started');
      if (operation.kind !== 'hook-execute')
        throw new Error('Unexpected control.');
      const result = await execute(operation);
      const view: ManagedHookOperationView = {
        operationId: operation.operationId,
        state: 'settled',
        result,
      };
      replies.set(operation.operationId, view);
      return view;
    },
  );
  hooks = new HostedHookSession(options, session, pin);
});

async function reopenSession(): Promise<void> {
  const key = session.authority.sessionHeader.sessionKey;
  await session.close();
  session = await openManagedSession({
    runtimeBaseDir: root,
    cwd: root,
    transcriptPath: path.join(root, 'session.jsonl'),
    sessionId: key.sessionId,
    sessionKey: key,
    version: 'test',
    workerId: 'replacement',
    activationLeaseDurationMs: 60_000,
  });
}

afterEach(async () => {
  await session.close();
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

it.each([HookEventName.SessionEnd, HookEventName.SessionDelete])(
  'restores the original lifecycle Hook owner before dispatching %s after Broker restart',
  async (eventName) => {
    let lifecycle = false;
    let ownerPresent = true;
    hooks = new HostedHookSession(
      {
        ...options,
        lifecycleAuthority: () =>
          lifecycle
            ? { operationId: 'close-original', claimGeneration: 2 }
            : undefined,
      },
      session,
      pin,
    );
    catalog = { ...catalog, hooks: [{ ...catalog.hooks[0], eventName }] };
    const acquire = vi.mocked(HostedWorkspaceBroker.prototype.acquire);
    const originalAcquire = acquire.getMockImplementation()!;
    acquire.mockImplementation(async function (
      this: HostedWorkspaceBroker,
      expected,
    ) {
      if (lifecycle) {
        expect(expected).toEqual({
          runtimeBindingId: 'binding',
          generation: '1',
        });
        expect(hooks.hasPendingOperations).toBe(true);
      }
      await originalAcquire.call(this, expected);
      ownerPresent = true;
    });
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'authorizeLifecycle',
    ).mockResolvedValue();
    const control = vi.mocked(HostedWorkspaceBroker.prototype.hookControl);
    const originalControl = control.getMockImplementation()!;
    control.mockImplementation(async function (
      this: HostedWorkspaceBroker,
      operation,
    ) {
      if (operation.kind === 'hook-execute' && !ownerPresent)
        throw new HostedWorkspaceBrokerRejection(
          404,
          'runtime_session_not_found',
        );
      return originalControl.call(this, operation);
    });
    await hooks.ensureReady();
    const originalRuntimeSessionId = hooks.broker.runtimeSessionId;
    ownerPresent = false;
    lifecycle = true;
    acquire.mockClear();
    const output = await hooks.fire(
      eventName,
      'lifecycle-after-restart',
      {},
      signal(),
    );
    expect(output?.hookSpecificOutput?.['additionalContext']).toBe('checked');
    expect(acquire).toHaveBeenCalledExactlyOnceWith({
      runtimeBindingId: 'binding',
      generation: '1',
    });
    expect(hooks.broker.runtimeSessionId).toBe(originalRuntimeSessionId);
    expect(hooks.broker.runtime).toEqual({
      bindingId: 'binding',
      generation: '1',
      workspaceGeneration: '1',
    });
    expect(
      vi.mocked(HostedWorkspaceBroker.prototype.warm),
    ).toHaveBeenCalledOnce();
    expect(
      await hooks.fire(eventName, 'lifecycle-after-restart', {}, signal()),
    ).toEqual(output);
    expect(
      requests.filter((request) => request.kind === 'hook-execute'),
    ).toHaveLength(1);
    expect(hooks.hasPendingOperations).toBe(false);
  },
);

it('recognises every owner id its own builder produces (R1-6)', () => {
  // The producers and the predicate must agree: a renamed prefix or a
  // different hashed tuple at any construction site would otherwise leave
  // the predicate compiling and returning false, handing every detach the
  // terminal arm and bringing the R13-1 tombstone back with the suite green.
  const sessionKey = {
    tenantId: 'tenant',
    workspaceId: 'workspace',
    sessionId: 'session',
  };
  for (const revision of [1, 2, 17])
    expect(
      isHostedConfigScopedOwner(
        hostedConfigScopedOwnerId(sessionKey, revision),
      ),
    ).toBe(true);
  // The round trip above moves builder and predicate together, so it cannot
  // see a reordered tuple or a renamed prefix — while every id already
  // persisted under the old derivation stops matching what a reload
  // computes. One literal pins the derivation itself (R3-3).
  expect(hostedConfigScopedOwnerId(sessionKey, 1)).toBe(
    'extensions-components-ce4d6156e1132eef477c4c5a8cb8f1813945abdfe281612862d3575d8efc2de4',
  );
  expect(isHostedConfigScopedOwner('hooks-activation-1')).toBe(false);
  expect(isHostedConfigScopedOwner('turn-ordinary')).toBe(false);
});

it('keeps a lifecycle Hook intent retryable when its original owner cannot be restored', async () => {
  let lifecycle = false;
  hooks = new HostedHookSession(
    {
      ...options,
      lifecycleAuthority: () =>
        lifecycle
          ? { operationId: 'close-original', claimGeneration: 2 }
          : undefined,
    },
    session,
    pin,
  );
  catalog = {
    ...catalog,
    hooks: [{ ...catalog.hooks[0], eventName: HookEventName.SessionEnd }],
  };
  vi.spyOn(
    HostedWorkspaceBroker.prototype,
    'authorizeLifecycle',
  ).mockResolvedValue();
  await hooks.ensureReady();
  lifecycle = true;
  const refusal = new HostedWorkspaceBrokerRejection(
    409,
    'workspace_close_identity_unverified',
  );
  const acquire = vi.mocked(HostedWorkspaceBroker.prototype.acquire);
  const originalAcquire = acquire.getMockImplementation()!;
  acquire.mockRejectedValue(refusal);
  await expect(
    hooks.fire(HookEventName.SessionEnd, 'owner-refused', {}, signal()),
  ).rejects.toBe(refusal);
  const children = session.authority
    .extensionRecordsInDomain('hook_execution')
    .map((entry) => parseHookExecution(entry.record))
    .filter((record) => record.hookId !== '__plan__');
  expect(children).toHaveLength(1);
  expect(children[0].run.execution).toBe('intent');
  expect(children[0].run.reason).toBeNull();
  expect(
    requests.filter((request) => request.kind === 'hook-execute'),
  ).toHaveLength(0);
  acquire.mockImplementation(originalAcquire);
  expect(
    (await hooks.fire(HookEventName.SessionEnd, 'owner-refused', {}, signal()))
      ?.hookSpecificOutput?.['additionalContext'],
  ).toBe('checked');
  expect(
    requests.filter((request) => request.kind === 'hook-execute'),
  ).toHaveLength(1);
});

it('preserves an uncertain lifecycle Hook outcome after original-owner restoration', async () => {
  let lifecycle = false;
  hooks = new HostedHookSession(
    {
      ...options,
      lifecycleAuthority: () =>
        lifecycle
          ? { operationId: 'close-original', claimGeneration: 2 }
          : undefined,
    },
    session,
    pin,
  );
  catalog = {
    ...catalog,
    hooks: [{ ...catalog.hooks[0], eventName: HookEventName.SessionEnd }],
  };
  vi.spyOn(
    HostedWorkspaceBroker.prototype,
    'authorizeLifecycle',
  ).mockResolvedValue();
  await hooks.ensureReady();
  lifecycle = true;
  const control = vi.mocked(HostedWorkspaceBroker.prototype.hookControl);
  const originalControl = control.getMockImplementation()!;
  let dispatched = 0;
  control.mockImplementation(async function (
    this: HostedWorkspaceBroker,
    operation,
  ) {
    if (operation.kind === 'hook-execute') {
      dispatched++;
      throw new TypeError('reply lost after possible worker effect');
    }
    return originalControl.call(this, operation);
  });
  await expect(
    hooks.fire(HookEventName.SessionEnd, 'unknown-original', {}, signal()),
  ).rejects.toBeInstanceOf(HostedHookRecoveryRequiredError);
  await expect(
    hooks.fire(HookEventName.SessionEnd, 'unknown-original', {}, signal()),
  ).rejects.toBeInstanceOf(HostedHookRecoveryRequiredError);
  const child = session.authority
    .extensionRecordsInDomain('hook_execution')
    .map((entry) => parseHookExecution(entry.record))
    .find((record) => record.hookId !== '__plan__')!;
  expect(child.run).toMatchObject({
    state: 'recovery_blocked',
    execution: 'outcome_unknown',
    reason: 'outcome_unknown',
  });
  expect(dispatched).toBe(1);
});

it('commits a pinned plan before dispatch and replays the original occurrence after reconstruction', async () => {
  const output = await hooks.fire(
    HookEventName.PreToolUse,
    'call-1',
    { tool_name: 'read_file' },
    signal(),
  );
  expect(output?.hookSpecificOutput?.['additionalContext']).toBe('checked');
  const replacement = new HostedHookSession(options, session, pin);
  expect(
    await replacement.fire(
      HookEventName.PreToolUse,
      'call-1',
      { tool_name: 'read_file' },
      signal(),
    ),
  ).toEqual(output);
  expect(
    requests.filter((request) => request.kind === 'hook-execute'),
  ).toHaveLength(1);
  await expect(
    replacement.fire(
      HookEventName.PreToolUse,
      'call-1',
      { tool_name: 'write_file' },
      signal(),
    ),
  ).rejects.toThrow('input conflict');
  expect(session.authority.taskViews()).toEqual([]);
});

async function savedPlan(occurrenceId: string) {
  const marker = parseHookExecution(
    session.authority.extensionRecord(
      'hook_execution',
      hostedHookOccurrenceId(HookEventName.PreToolUse, occurrenceId),
    )!.record,
  );
  return JSON.parse(
    (await session.resources.read(marker.planRef)).toString(),
  ) as { input: Record<string, unknown>; refusedInputDigest?: string };
}

it('resumes a saved occurrence on the fields an earlier release built, and plans new ones on the current fields', async () => {
  const earlier = { tool_name: 'read_file', tool_input: { file_path: 'c' } };
  const current = { tool_name: 'read_file', tool_input: { file_path: 'b' } };
  const output = await hooks.fire(
    HookEventName.PreToolUse,
    'call-1',
    earlier,
    signal(),
  );
  const replacement = new HostedHookSession(options, session, pin);
  expect(
    await replacement.fire(
      HookEventName.PreToolUse,
      'call-1',
      current,
      signal(),
      undefined,
      earlier,
    ),
  ).toEqual(output);
  await expect(
    replacement.fire(
      HookEventName.PreToolUse,
      'call-1',
      current,
      signal(),
      undefined,
      { ...earlier, tool_input: { file_path: 'a' } },
    ),
  ).rejects.toThrow(HostedHookInputConflictError);
  await replacement.fire(
    HookEventName.PreToolUse,
    'call-2',
    current,
    signal(),
    undefined,
    earlier,
  );
  expect((await savedPlan('call-2')).input).toMatchObject(current);
  expect(
    requests.flatMap((request) =>
      request.kind === 'hook-execute'
        ? [(request.input as unknown as Record<string, unknown>)['tool_input']]
        : [],
    ),
  ).toEqual([earlier.tool_input, current.tool_input]);
});

it('resumes an oversized saved occurrence only on the digest of the fields it was planned for', async () => {
  catalog = {
    ...catalog,
    hooks: [{ ...catalog.hooks[0], config: { type: HookType.Function } }],
  };
  hooks.setMessagesProvider(() => [{ text: 'x'.repeat(8 * 1024 * 1024 + 1) }]);
  const earlier = { tool_name: 'read_file', tool_input: { file_path: 'c' } };
  const output = await hooks.fire(
    HookEventName.PreToolUse,
    'call-1',
    earlier,
    signal(),
  );
  const saved = await savedPlan('call-1');
  expect(saved.refusedInputDigest).toBe(semanticInputDigest(earlier));
  expect(saved.input).not.toHaveProperty('tool_input');
  const replacement = new HostedHookSession(options, session, pin);
  const current = { ...earlier, tool_input: { file_path: 'b' } };
  expect(
    await replacement.fire(
      HookEventName.PreToolUse,
      'call-1',
      current,
      signal(),
      undefined,
      // Only the Session-level fields differ, which the digest leaves out.
      { ...earlier, session_id: 'other', timestamp: 'later', messages: [] },
    ),
  ).toEqual(output);
  await expect(
    replacement.fire(
      HookEventName.PreToolUse,
      'call-1',
      current,
      signal(),
      undefined,
      { ...earlier, tool_use_id: 'call-2' },
    ),
  ).rejects.toThrow(HostedHookInputConflictError);
  expect(
    requests.filter((request) => request.kind === 'hook-execute'),
  ).toHaveLength(0);
  expect(await savedPlan('call-1')).toEqual(saved);
});

it.each([false, true])(
  'saves a tool input order on the plan and resumes the occurrence only under that order (oversized: %s)',
  async (oversized) => {
    if (oversized) {
      catalog = {
        ...catalog,
        hooks: [{ ...catalog.hooks[0], config: { type: HookType.Function } }],
      };
      hooks.setMessagesProvider(() => [
        { text: 'x'.repeat(8 * 1024 * 1024 + 1) },
      ]);
    }
    const fields = { tool_name: 'read_file', tool_input: { file_path: 'a' } };
    const fire = (owner: HostedHookSession, order?: string) =>
      owner.fire(
        HookEventName.PreToolUse,
        'call-1',
        fields,
        signal(),
        undefined,
        undefined,
        order as HostedToolInputOrder | undefined,
      );
    const output = await fire(hooks, HOSTED_TOOL_INPUT_ORDER);
    const saved = await savedPlan('call-1');
    expect(saved).toMatchObject({ toolInputOrder: HOSTED_TOOL_INPUT_ORDER });
    if (oversized)
      expect(saved.refusedInputDigest).toBe(semanticInputDigest(fields));
    const replacement = new HostedHookSession(options, session, pin);
    expect(await fire(replacement, HOSTED_TOOL_INPUT_ORDER)).toEqual(output);
    for (const order of [undefined, 'pre-permission/1'])
      await expect(fire(replacement, order)).rejects.toThrow(
        HostedHookInputConflictError,
      );
    const dispatched = requests.filter(
      (request) => request.kind === 'hook-execute',
    );
    expect(dispatched).toHaveLength(oversized ? 0 : 1);
    // The order is the plan's own: no Hook ever receives it.
    for (const request of dispatched)
      expect(JSON.stringify(request)).not.toContain(HOSTED_TOOL_INPUT_ORDER);
    expect(await savedPlan('call-1')).toEqual(saved);
  },
);

it('never resumes an occurrence saved without an order under one, or the reverse', async () => {
  const fields = { tool_name: 'read_file', tool_input: { file_path: 'a' } };
  const output = await hooks.fire(
    HookEventName.PreToolUse,
    'call-1',
    fields,
    signal(),
  );
  expect(await savedPlan('call-1')).not.toHaveProperty('toolInputOrder');
  await expect(
    hooks.fire(
      HookEventName.PreToolUse,
      'call-1',
      fields,
      signal(),
      undefined,
      undefined,
      HOSTED_TOOL_INPUT_ORDER,
    ),
  ).rejects.toThrow(HostedHookInputConflictError);
  expect(
    await hooks.fire(HookEventName.PreToolUse, 'call-1', fields, signal()),
  ).toEqual(output);
  expect(
    requests.filter((request) => request.kind === 'hook-execute'),
  ).toHaveLength(1);
});

it('consumes once at intent even when execution fails', async () => {
  catalog = {
    ...catalog,
    hooks: [{ ...catalog.hooks[0], onceKey: 'once-before' }],
  };
  execute = async () => ({
    success: false,
    outcome: 'non_blocking_error',
    duration: 0,
    error: 'failed',
  });
  const first = await hooks.fire(
    HookEventName.PreToolUse,
    'call-1',
    {},
    signal(),
  );
  expect(first?.decision).toBe('block');
  expect(
    await hooks.fire(HookEventName.PreToolUse, 'call-2', {}, signal()),
  ).toBeUndefined();
  expect(
    requests.filter((request) => request.kind === 'hook-execute'),
  ).toHaveLength(1);
});

it('keeps only the first matching hook for a shared once key in one plan', async () => {
  catalog = {
    ...catalog,
    hooks: ['first', 'second'].map((hookId) => ({
      ...catalog.hooks[0],
      hookId,
      plannerKey: hookId,
      onceKey: 'shared-once-key',
    })),
  };
  await hooks.fire(HookEventName.PreToolUse, 'call-1', {}, signal());
  const dispatched = requests.filter(
    (request) => request.kind === 'hook-execute',
  );
  expect(dispatched.map((request) => request.hookId)).toEqual(['first']);
  expect(hooks.hasPendingOperations).toBe(false);
  await hooks.fire(HookEventName.PreToolUse, 'call-2', {}, signal());
  expect(
    requests.filter((request) => request.kind === 'hook-execute'),
  ).toHaveLength(1);
});

it('consumes once without stranding concurrent permission occurrences', async () => {
  catalog = {
    ...catalog,
    hooks: [
      {
        ...catalog.hooks[0],
        eventName: HookEventName.PermissionRequest,
        onceKey: 'permission-once',
      },
    ],
  };
  await Promise.all(
    ['call-1', 'call-2'].map((id) =>
      hooks.fire(
        HookEventName.PermissionRequest,
        id,
        { tool_name: 'write_file', tool_use_id: id },
        signal(),
      ),
    ),
  );
  expect(
    requests.filter((request) => request.kind === 'hook-execute'),
  ).toHaveLength(1);
  expect(hooks.hasPendingOperations).toBe(false);
  expect(
    session.authority
      .extensionRecordsInDomain('hook_execution')
      .filter((record) => record.recordId.startsWith('hook-plan-')),
  ).toHaveLength(2);
});

it.each([false, true])(
  'keeps fail-closed permission denial when an allowing Hook runs first: %s',
  async (allowFirst) => {
    const hookIds = allowFirst ? ['allow', 'fail'] : ['fail', 'allow'];
    catalog = {
      ...catalog,
      hooks: hookIds.map((hookId) => ({
        ...catalog.hooks[0],
        hookId,
        eventName: HookEventName.PermissionRequest,
      })),
    };
    execute = async (operation) =>
      operation.hookId === 'fail'
        ? {
            success: false,
            outcome: 'non_blocking_error',
            duration: 0,
            error: 'evaluation failed',
          }
        : {
            success: true,
            outcome: 'success',
            duration: 0,
            output: {
              continue: true,
              hookSpecificOutput: { decision: { behavior: 'allow' } },
            },
          };
    const output = await hooks.fire(
      HookEventName.PermissionRequest,
      'call-1',
      { tool_name: 'write_file' },
      signal(),
    );
    expect(output?.hookSpecificOutput?.['decision']).toMatchObject({
      behavior: 'deny',
      interrupt: true,
    });
    const restored = new HostedHookSession(options, session, pin);
    expect(
      await restored.fire(
        HookEventName.PermissionRequest,
        'call-1',
        { tool_name: 'write_file' },
        signal(),
      ),
    ).toEqual(output);
    expect(
      requests.filter((request) => request.kind === 'hook-execute'),
    ).toHaveLength(2);
  },
);

it('refuses a queued new occurrence after its predecessor loses the outcome', async () => {
  execute = async () => {
    throw new Error('lost reply');
  };
  const results = await Promise.allSettled(
    ['call-1', 'call-2'].map((id) =>
      hooks.fire(HookEventName.PreToolUse, id, {}, signal()),
    ),
  );
  for (const result of results) {
    expect(result.status).toBe('rejected');
    if (result.status === 'rejected')
      expect(result.reason).toBeInstanceOf(HostedHookRecoveryRequiredError);
  }
  expect(
    requests.filter((request) => request.kind === 'hook-execute'),
  ).toHaveLength(1);
  expect(
    session.authority.extensionRecord(
      'hook_execution',
      hostedHookOccurrenceId(HookEventName.PreToolUse, 'call-2'),
    ),
  ).toBeUndefined();
});

it('does not redispatch an unknown side effect', async () => {
  execute = async () => {
    throw new Error('lost reply');
  };
  await expect(
    hooks.fire(HookEventName.PreToolUse, 'call-1', {}, signal()),
  ).rejects.toBeInstanceOf(HostedHookRecoveryRequiredError);
  const replacement = new HostedHookSession(options, session, pin);
  await expect(
    replacement.fire(HookEventName.PreToolUse, 'call-1', {}, signal()),
  ).rejects.toBeInstanceOf(HostedHookRecoveryRequiredError);
  expect(
    requests.filter((request) => request.kind === 'hook-execute'),
  ).toHaveLength(1);
});

it.each([
  { cancel: false, matchingBinding: true },
  { cancel: true, matchingBinding: true },
  { cancel: false, matchingBinding: false },
])(
  'restores only the original broker owner for lookup (cancel=$cancel, matchingBinding=$matchingBinding)',
  async ({ cancel, matchingBinding }) => {
    execute = async () => {
      throw new Error('lost reply');
    };
    await expect(
      hooks.fire(HookEventName.PreToolUse, 'lost', {}, signal()),
    ).rejects.toBeInstanceOf(HostedHookRecoveryRequiredError);
    let restored = false;
    const acquire = vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire');
    const originalAcquire = acquire.getMockImplementation()!;
    acquire.mockImplementation(async function (this: HostedWorkspaceBroker) {
      expect(this.runtimeSessionId).toBe(hooks.broker.runtimeSessionId);
      await originalAcquire.call(this);
      if (!matchingBinding) this.runtime!.bindingId = 'replacement';
      restored = true;
    });
    acquire.mockClear();
    const control = vi.spyOn(HostedWorkspaceBroker.prototype, 'hookControl');
    const originalControl = control.getMockImplementation()!;
    let lookups = 0;
    control.mockImplementation(async function (
      this: HostedWorkspaceBroker,
      operation,
    ) {
      if (
        operation.kind === 'hook-status' ||
        operation.kind === 'hook-cancel'
      ) {
        lookups++;
        expect(this.runtimeSessionId).toBe(hooks.broker.runtimeSessionId);
        if (!restored)
          throw new HostedWorkspaceBrokerRejection(
            404,
            'runtime_session_not_found',
          );
        return {
          operationId: operation.targetOperationId,
          state: 'settled',
          result: { success: true, outcome: 'success', duration: 0 },
        };
      }
      return originalControl.call(this, operation);
    });
    const replacement = new HostedHookSession(options, session, pin);
    const marker = await replacement.status('lost', cancel);
    expect(acquire).toHaveBeenCalledOnce();
    expect(lookups).toBe(matchingBinding ? 2 : 1);
    expect(marker.resultRef !== null).toBe(matchingBinding);
    expect(replacement.hasPendingOperations).toBe(!matchingBinding);
    expect(
      requests.filter((request) => request.kind === 'hook-execute'),
    ).toHaveLength(1);
  },
);

it('hands its mount back after a recovery block once its Hook work is proven, and claims it again (#13800)', async () => {
  vi.spyOn(HostedWorkspaceBroker.prototype, 'mountClaim').mockReturnValue(
    'hook-claim',
  );
  const releaseMount = vi
    .spyOn(HostedWorkspaceBroker.prototype, 'releaseMount')
    .mockResolvedValue();
  await hooks.fire(HookEventName.PreToolUse, 'call-1', {}, signal());
  const acquire = vi.mocked(HostedWorkspaceBroker.prototype.acquire);
  acquire.mockClear();
  await hooks.acquire();
  expect(acquire).not.toHaveBeenCalled();
  await hooks.mountHandback()!();
  expect(releaseMount).toHaveBeenCalledWith('hook-claim');
  // The owner's lease stays booked for the close's full release, and the
  // next acquire claims the handed-back mount again.
  expect(hooks.mountHeld).toBe(true);
  await hooks.acquire();
  expect(acquire).toHaveBeenCalledOnce();
});

it('keeps its mount while a Hook outcome is unknown (#13800)', async () => {
  vi.spyOn(HostedWorkspaceBroker.prototype, 'mountClaim').mockReturnValue(
    'hook-claim',
  );
  const releaseMount = vi.spyOn(
    HostedWorkspaceBroker.prototype,
    'releaseMount',
  );
  execute = async () => {
    throw new Error('lost reply');
  };
  await expect(
    hooks.fire(HookEventName.PreToolUse, 'call-1', {}, signal()),
  ).rejects.toBeInstanceOf(HostedHookRecoveryRequiredError);
  // The Broker cannot see a Hook run, so the lane's own proof gates it.
  await expect(hooks.mountHandback()!()).rejects.toThrow(/unproven/);
  expect(releaseMount).not.toHaveBeenCalled();
  const linked = new HostedHookSession(
    options,
    session,
    pin,
    new HostedWorkspaceBroker(
      options,
      session.authority.sessionHeader.sessionKey,
      'mcp-shared',
    ),
  );
  // A shared MCP broker's mount goes back through its owner.
  expect(linked.mountHandback()).toBeUndefined();
});

it('still disowns a shared broker while holding the mount', async () => {
  await hooks.fire(HookEventName.PreToolUse, 'call-1', {}, signal());
  expect(hooks.mountHeld).toBe(true);
  const shared = hooks.broker;
  // The no-argument handover keeps the same broker, so the mount stays valid.
  expect(() => hooks.delegateBrokerToMcp()).not.toThrow();
  expect(hooks.broker).toBe(shared);
  // Disown hands the release to MCP: close must not release the shared broker
  // again. Without ownsBroker=false, close releases it (a double release).
  const release = vi.mocked(HostedWorkspaceBroker.prototype.release);
  release.mockClear();
  await hooks.close();
  expect(release).not.toHaveBeenCalled();
});

it('aggregates parallel results in plan order rather than reply order', async () => {
  catalog = {
    ...catalog,
    hooks: [catalog.hooks[0], { ...catalog.hooks[0], hookId: 'second' }],
  };
  execute = async (operation) => {
    if (operation.hookId === 'before')
      await new Promise((resolve) => setTimeout(resolve, 20));
    return {
      success: true,
      outcome: 'success',
      duration: 0,
      output: { hookSpecificOutput: { additionalContext: operation.hookId } },
    };
  };
  const output = await hooks.fire(
    HookEventName.PreToolUse,
    'call-1',
    {},
    signal(),
  );
  expect(output?.hookSpecificOutput?.['additionalContext']).toBe(
    'before\nsecond',
  );
});

it('passes committed effective inputs to sequential hooks and preserves aliases', async () => {
  catalog = {
    ...catalog,
    hooks: [
      { ...catalog.hooks[0], sequential: true, matcher: 'Read' },
      {
        ...catalog.hooks[0],
        hookId: 'second',
        sequential: true,
        matcher: 'Read',
      },
    ],
  };
  execute = async (operation) => {
    if (operation.hookId === 'second')
      expect(operation.input).toMatchObject({
        tool_input: { file_path: 'changed' },
      });
    return {
      success: true,
      outcome: 'success',
      duration: 0,
      output: {
        hookSpecificOutput: { updatedInput: { file_path: 'changed' } },
      },
    };
  };
  await hooks.fire(
    HookEventName.PreToolUse,
    'call-1',
    { tool_name: 'read_file', tool_input: { file_path: 'original' } },
    signal(),
  );
  expect(
    requests.filter((request) => request.kind === 'hook-execute'),
  ).toHaveLength(2);
});

it('rejects malformed or unpinned catalog requests', () => {
  expect(() => parseHostedHookPin({ ...pin, catalogRevision: 0 })).toThrow();
  expect(() =>
    parseHostedHookPin({ ...pin, command: 'echo injected' }),
  ).toThrow();
});

it.each([
  {
    event: HookEventName.UserPromptSubmit,
    fields: { prompt: 'original' },
    output: { additionalContext: 'context' },
    expected: { prompt: 'original\n\ncontext' },
  },
  {
    event: HookEventName.UserPromptExpansion,
    fields: { prompt: 'original' },
    output: { additionalContext: 'context' },
    expected: { prompt: 'original\n\ncontext' },
  },
  {
    event: HookEventName.PreToolUse,
    fields: { tool_input: { original: true, changed: false } },
    output: { tool_input: { changed: true } },
    expected: { tool_input: { original: true, changed: true } },
  },
])(
  'preserves native sequential input composition for $event',
  async ({ event, fields, output, expected }) => {
    catalog = {
      ...catalog,
      hooks: ['first', 'second'].map((hookId) => ({
        ...catalog.hooks[0],
        hookId,
        eventName: event,
        sequential: true,
      })),
    };
    execute = async (operation) => {
      if (operation.hookId === 'second')
        expect(operation.input).toMatchObject(expected);
      return {
        success: true,
        outcome: 'success',
        duration: 0,
        output: { hookSpecificOutput: output },
      };
    };
    await hooks.fire(event, 'compose', fields, signal());
    expect(
      requests.filter((request) => request.kind === 'hook-execute'),
    ).toHaveLength(2);
  },
);

it.each([
  [
    'replaces the tool input with a PreToolUse updatedInput',
    { updatedInput: { changed: true }, tool_input: { legacy: true } },
    { changed: true },
  ],
  [
    'keeps the tool input for an invalid PreToolUse updatedInput',
    { updatedInput: ['not', 'an', 'object'] },
    { original: true },
  ],
])('%s like the local runner', async (_label, output, expected) => {
  catalog = {
    ...catalog,
    hooks: ['first', 'second'].map((hookId) => ({
      ...catalog.hooks[0],
      hookId,
      sequential: true,
    })),
  };
  const seen: unknown[] = [];
  execute = async (operation) => {
    if (operation.hookId === 'second')
      seen.push('tool_input' in operation.input && operation.input.tool_input);
    return {
      success: true,
      outcome: 'success',
      duration: 0,
      output: { hookSpecificOutput: output },
    };
  };
  await hooks.fire(
    HookEventName.PreToolUse,
    'replacement',
    { tool_input: { original: true } },
    signal(),
  );
  expect(seen).toEqual([expected]);
});

it('does not compose failed Hook output into later sequential inputs', async () => {
  catalog = {
    ...catalog,
    hooks: ['first', 'second'].map((hookId) => ({
      ...catalog.hooks[0],
      hookId,
      sequential: true,
      failClosed: false,
    })),
  };
  execute = async (operation) => {
    if (operation.hookId === 'second')
      expect(
        'tool_input' in operation.input && operation.input.tool_input,
      ).toEqual({ original: true });
    return {
      success: false,
      outcome: 'non_blocking_error',
      duration: 0,
      output: {
        hookSpecificOutput: {
          tool_input: { unexpected: true },
          updatedInput: { unexpected: true },
        },
      },
    };
  };
  await hooks.fire(
    HookEventName.PreToolUse,
    'failed-composition',
    { tool_input: { original: true } },
    signal(),
  );
});

it('keeps the latest catalog active when an older registration is retried', async () => {
  await hooks.ensureReady();
  const original =
    session.authority.extensionRecordsInDomain('hook_registration')[0];
  const nextPin = {
    ...pin,
    catalogRevision: 2,
    definitionDigest: 'b'.repeat(64),
  };
  catalog = { ...catalog, ...nextPin };
  await hooks.configure('registration-2', nextPin, 1);
  await hooks.configure(original.recordId, pin, 0);
  expect(hooks.getCatalog()).toMatchObject(nextPin);
  await hooks.fire(HookEventName.PreToolUse, 'call-1', {}, signal());
  expect(
    session.authority.extensionRecord(
      'hook_execution',
      hostedHookOccurrenceId(HookEventName.PreToolUse, 'call-1'),
    )?.record,
  ).toMatchObject({ registrationId: 'registration-2' });
});

it('dispatches a recovered intent through its original Runtime Session', async () => {
  const owner = hooks.broker.runtimeSessionId;
  const originalCommit = session.authority.commitExtensionRecord.bind(
    session.authority,
  );
  const commit = vi
    .spyOn(session.authority, 'commitExtensionRecord')
    .mockImplementation(async (command, request, actor) => {
      const record = request.record as {
        hookId?: string;
        run: { execution: string };
      };
      if (
        record.hookId === 'before' &&
        record.run.execution === 'dispatch_started'
      )
        throw new Error('crash before dispatch');
      return originalCommit(command, request, actor);
    });
  await expect(
    hooks.fire(HookEventName.PreToolUse, 'call-1', {}, signal()),
  ).rejects.toThrow('crash before dispatch');
  commit.mockRestore();
  const control = vi.spyOn(HostedWorkspaceBroker.prototype, 'hookControl');
  const originalControl = control.getMockImplementation()!;
  let recoveredOwner: string | undefined;
  control.mockImplementation(function (this: HostedWorkspaceBroker, operation) {
    if (operation.kind === 'hook-execute')
      recoveredOwner = this.runtimeSessionId;
    return originalControl.call(this, operation);
  });
  await reopenSession();
  const replacement = new HostedHookSession(options, session, pin);
  expect(replacement.broker.runtimeSessionId).not.toBe(owner);
  await replacement.fire(HookEventName.PreToolUse, 'call-1', {}, signal());
  expect(recoveredOwner).toBe(owner);
  expect(
    requests.filter((request) => request.kind === 'hook-execute'),
  ).toHaveLength(1);
});

it('cancels a saved marker by its external id and never dispatches its cancelled intent', async () => {
  const originalCommit = session.authority.commitExtensionRecord.bind(
    session.authority,
  );
  const commit = vi
    .spyOn(session.authority, 'commitExtensionRecord')
    .mockImplementation(async (command, request, actor) => {
      const record = request.record as {
        hookId?: string;
        run: { execution: string };
      };
      if (
        record.hookId === 'before' &&
        record.run.execution === 'dispatch_started'
      )
        throw new Error('crash before dispatch');
      return originalCommit(command, request, actor);
    });
  await expect(
    hooks.fire(HookEventName.PreToolUse, 'call-1', {}, signal()),
  ).rejects.toThrow('crash before dispatch');
  commit.mockRestore();
  const marker = await hooks.status('call-1', true);
  expect(marker.run.state).toBe('cancelled');
  expect(hooks.hasCompletedOccurrence(HookEventName.PreToolUse, 'call-1')).toBe(
    true,
  );
  expect(
    (await hooks.fire(HookEventName.PreToolUse, 'call-1', {}, signal()))
      ?.decision,
  ).toBe('block');
  expect(
    requests.filter((request) => request.kind === 'hook-execute'),
  ).toHaveLength(0);
  const child = session.authority
    .extensionRecordsInDomain('hook_execution')
    .find((entry) => entry.recordId !== marker.hookExecutionId)!;
  expect(child.run).toMatchObject({
    state: 'cancelled',
    execution: 'not_started_proven',
  });
});

it('cancels a Hook while the dispatch acquisition is held, before dispatch_started', async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered!: () => void;
  const enteredPromise = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const executionBroker = vi
    .spyOn(
      HostedHookSession.prototype as unknown as {
        executionBroker: (record: unknown) => Promise<unknown>;
      },
      'executionBroker',
    )
    .mockImplementation(async () => {
      entered();
      await held;
      return {
        runtime: {
          bindingId: 'fg13d-binding',
          generation: '1',
          workspaceGeneration: '1',
        },
      } as never;
    });
  const dispatched: unknown[] = [];
  const originalCommit = session.authority.commitExtensionRecord.bind(
    session.authority,
  );
  const commit = vi
    .spyOn(session.authority, 'commitExtensionRecord')
    .mockImplementation(async (command, request, actor) => {
      const record = request.record as {
        hookId?: string;
        run?: { execution?: string };
      };
      if (
        record.hookId !== '__plan__' &&
        record.run?.execution === 'dispatch_started'
      )
        dispatched.push(command);
      return originalCommit(command, request, actor);
    });
  const firing = hooks.fire(HookEventName.PreToolUse, 'call-1', {}, signal());
  await enteredPromise;
  // The acquisition has not returned, so the Hook execution record is still
  // at intent and dispatch_started has never been committed. The status
  // marker itself is the plan record, not the Hook execution.
  const marker = await hooks.status('call-1');
  const childExecution = () =>
    session.authority
      .extensionRecordsInDomain('hook_execution')
      .find((entry) => entry.recordId !== marker.hookExecutionId)!;
  expect(childExecution().run.execution).toBe('intent');
  const cancelled = await hooks.status('call-1', true);
  expect(cancelled.cancelRequested).toBe(true);
  // The in-flight perform is still held at the acquisition, so the child
  // record cannot settle until it resumes.
  expect(childExecution().run.execution).toBe('intent');
  release();
  expect((await firing)?.decision).toBe('block');
  expect(dispatched).toEqual([]);
  expect(childExecution().run).toMatchObject({
    state: 'cancelled',
    execution: 'not_started_proven',
  });
  expect(
    requests.filter((request) => request.kind === 'hook-execute'),
  ).toHaveLength(0);
  expect(hooks.hasPendingOperations).toBe(false);
  executionBroker.mockRestore();
  commit.mockRestore();
});

it('applies failClosed when a lost reply is settled through status after reconstruction', async () => {
  execute = async () => {
    throw new Error('lost reply');
  };
  await expect(
    hooks.fire(HookEventName.PreToolUse, 'call-1', {}, signal()),
  ).rejects.toBeInstanceOf(HostedHookRecoveryRequiredError);
  const execution = requests.find(
    (request) => request.kind === 'hook-execute',
  )!;
  replies.set(execution.operationId, {
    operationId: execution.operationId,
    state: 'settled',
    result: {
      success: false,
      outcome: 'non_blocking_error',
      duration: 0,
      error: 'timeout',
    },
  });
  await reopenSession();
  const replacement = new HostedHookSession(options, session, pin);
  const statuses = await Promise.all([
    replacement.status('call-1'),
    replacement.status('call-1'),
  ]);
  expect(statuses.map((record) => record.run.state)).toEqual([
    'settled',
    'settled',
  ]);
  expect(replacement.hasPendingOperations).toBe(false);
  expect(
    (await replacement.fire(HookEventName.PreToolUse, 'call-1', {}, signal()))
      ?.decision,
  ).toBe('block');
  expect(
    requests.filter((request) => request.kind === 'hook-execute'),
  ).toHaveLength(1);
  await replacement.close();
  const release = vi.mocked(HostedWorkspaceBroker.prototype.release);
  expect(release).toHaveBeenCalledOnce();
  expect(release.mock.instances[0]).toMatchObject({
    runtimeSessionId: hooks.broker.runtimeSessionId,
  });
});

function heldHookExecution() {
  return new Promise<(result: ManagedHookResult) => void>((started) => {
    execute = () => new Promise((finish) => started(finish));
  });
}

it('waits for Runtime admission before acknowledging an async Hook', async () => {
  catalog = { ...catalog, hooks: [{ ...catalog.hooks[0], async: true }] };
  const admitted = heldHookExecution();
  let finish: ((result: ManagedHookResult) => void) | undefined;
  let completed = false;
  const firing = hooks
    .fire(HookEventName.PreToolUse, 'call-1', {}, signal())
    .then((result) => {
      completed = true;
      return result;
    });
  try {
    finish = await Promise.race([
      admitted,
      firing.then(() => {
        throw new Error('Hook completed before Runtime admission.');
      }),
    ]);
    expect(completed).toBe(false);
    finish!({ success: true, outcome: 'success', duration: 0 });
    await firing;
    expect(completed).toBe(true);
  } finally {
    finish?.({ success: false, outcome: 'cancelled', duration: 0 });
    await Promise.allSettled([firing]);
  }
});

it('rejects async prompt Hooks instead of leaving a detached model request', async () => {
  catalog = {
    ...catalog,
    hooks: [
      {
        ...catalog.hooks[0],
        async: true,
        config: { type: HookType.Prompt, prompt: 'Decide' },
      },
    ],
  };
  await expect(hooks.ensureReady()).rejects.toThrow('Hook catalog unavailable');
  expect(
    session.authority.extensionRecordsInDomain('hook_registration'),
  ).toHaveLength(0);
});

it('settles a Prompt Hook of a lost Harness only when its Turn is cancelled', async () => {
  const config = { type: HookType.Prompt as const, prompt: 'Decide' };
  catalog = { ...catalog, hooks: [{ ...catalog.hooks[0], config }] };
  const prompt = vi.fn(() => new Promise<never>(() => {}));
  void hooks
    .fire(HookEventName.PreToolUse, 'call-1', {}, signal(), prompt)
    .catch(() => undefined);
  await vi.waitFor(() => expect(prompt).toHaveBeenCalledOnce());

  const replacement = new HostedHookSession(options, session, pin);
  const run = () =>
    session.authority
      .extensionRecordsInDomain('hook_execution')
      .map((entry) => parseHookExecution(entry.record))
      .find((record) => record.hookId !== '__plan__')!.run;
  await replacement.reconcileUnsettled();
  expect(run()).toMatchObject({
    state: 'recovery_blocked',
    execution: 'outcome_unknown',
  });
  expect(replacement.hasPendingOperations).toBe(true);

  await replacement.reconcileUnsettled(undefined, Date.now() + 1_000);
  expect(run()).toMatchObject({ state: 'cancelled', execution: 'settled' });
  expect(replacement.hasPendingOperations).toBe(false);
  expect(prompt).toHaveBeenCalledOnce();
});

it('rejects a changed input while the same occurrence is still running', async () => {
  const admitted = heldHookExecution();
  let finish: ((result: ManagedHookResult) => void) | undefined;
  const firing = hooks.fire(
    HookEventName.PreToolUse,
    'call-1',
    { tool_name: 'read_file' },
    signal(),
  );
  try {
    finish = await Promise.race([
      admitted,
      firing.then(() => {
        throw new Error('Hook completed before Runtime admission.');
      }),
    ]);
    await expect(
      hooks.fire(
        HookEventName.PreToolUse,
        'call-1',
        { tool_name: 'write_file' },
        signal(),
      ),
    ).rejects.toThrow(HostedHookInputConflictError);
    expect(hooks.hasPendingOperations).toBe(true);
    finish!({ success: true, outcome: 'success', duration: 0 });
    await firing;
    expect(hooks.hasPendingOperations).toBe(false);
  } finally {
    finish?.({ success: false, outcome: 'cancelled', duration: 0 });
    await Promise.allSettled([firing]);
  }
});

it('rejects another tool input order while the same occurrence is still running', async () => {
  let finish: ((result: ManagedHookResult) => void) | undefined;
  execute = () =>
    new Promise((resolve) => {
      finish = resolve;
    });
  const fields = { tool_name: 'read_file' };
  const firing = hooks.fire(
    HookEventName.PreToolUse,
    'call-1',
    fields,
    signal(),
    undefined,
    undefined,
    HOSTED_TOOL_INPUT_ORDER,
  );
  await vi.waitFor(() => expect(finish).toBeDefined(), {
    timeout: isSlowTestHost() ? 30_000 : 1_000,
  });
  await expect(
    hooks.fire(HookEventName.PreToolUse, 'call-1', fields, signal()),
  ).rejects.toThrow(HostedHookInputConflictError);
  finish!({ success: true, outcome: 'success', duration: 0 });
  await firing;
  expect(
    requests.filter((request) => request.kind === 'hook-execute'),
  ).toHaveLength(1);
});

it('cancels an active occurrence and does not dispatch later sequential hooks', async () => {
  catalog = {
    ...catalog,
    hooks: [
      { ...catalog.hooks[0], sequential: true },
      { ...catalog.hooks[0], sequential: true, hookId: 'second' },
    ],
  };
  const admitted = heldHookExecution();
  let finish: ((result: ManagedHookResult) => void) | undefined;
  const firing = hooks.fire(HookEventName.PreToolUse, 'call-1', {}, signal());
  try {
    finish = await Promise.race([
      admitted,
      firing.then(() => {
        throw new Error('Hook completed before Runtime admission.');
      }),
    ]);
    const cancelled = await hooks.status('call-1', true);
    expect(cancelled.cancelRequested).toBe(true);
    finish!({ success: false, outcome: 'cancelled', duration: 0 });
    expect((await firing)?.decision).toBe('block');
    expect(
      requests.filter((request) => request.kind === 'hook-execute'),
    ).toHaveLength(1);
    expect((await hooks.status('call-1')).run.state).toBe('cancelled');
    expect(hooks.hasPendingOperations).toBe(false);
  } finally {
    finish?.({ success: false, outcome: 'cancelled', duration: 0 });
    await Promise.allSettled([firing]);
  }
});

it('refuses an ambiguous external occurrence id', async () => {
  await hooks.fire(HookEventName.PreToolUse, 'shared', {}, signal());
  await hooks.fire(HookEventName.Notification, 'shared', {}, signal());
  await expect(hooks.status('shared')).rejects.toThrow('ambiguous');
});

it('refuses a replacement binding while resuming a later intent on the original Runtime Session', async () => {
  catalog = {
    ...catalog,
    hooks: [
      { ...catalog.hooks[0], sequential: true },
      { ...catalog.hooks[0], sequential: true, hookId: 'second' },
    ],
  };
  const originalCommit = session.authority.commitExtensionRecord.bind(
    session.authority,
  );
  const commit = vi
    .spyOn(session.authority, 'commitExtensionRecord')
    .mockImplementation(async (command, request, actor) => {
      const record = request.record as {
        hookId?: string;
        run: { execution: string };
      };
      if (
        record.hookId === 'second' &&
        record.run.execution === 'dispatch_started'
      )
        throw new Error('crash before second dispatch');
      return originalCommit(command, request, actor);
    });
  await expect(
    hooks.fire(HookEventName.PreToolUse, 'call-1', {}, signal()),
  ).rejects.toThrow('crash before second dispatch');
  commit.mockRestore();
  vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockImplementation(
    async function (this: HostedWorkspaceBroker) {
      this.runtime = {
        bindingId: 'replacement',
        generation: '2',
        workspaceGeneration: '2',
      };
    },
  );
  const replacement = new HostedHookSession(options, session, pin);
  await expect(
    replacement.fire(HookEventName.PreToolUse, 'call-1', {}, signal()),
  ).rejects.toBeInstanceOf(HostedHookRecoveryRequiredError);
  expect(
    requests.filter((request) => request.kind === 'hook-execute'),
  ).toHaveLength(1);
});

it('cancels a detached child after its async marker has admitted it', async () => {
  catalog = { ...catalog, hooks: [{ ...catalog.hooks[0], async: true }] };
  const control = vi.spyOn(HostedWorkspaceBroker.prototype, 'hookControl');
  const originalControl = control.getMockImplementation()!;
  control.mockImplementation(async function (
    this: HostedWorkspaceBroker,
    operation,
  ) {
    if (operation.kind === 'hook-execute') {
      requests.push(operation);
      const running: ManagedHookOperationView = {
        operationId: operation.operationId,
        state: 'running',
      };
      replies.set(operation.operationId, running);
      return running;
    }
    if (operation.kind === 'hook-cancel')
      replies.set(operation.targetOperationId, {
        operationId: operation.targetOperationId,
        state: 'settled',
        result: { success: false, outcome: 'cancelled', duration: 0 },
      });
    return originalControl.call(this, operation);
  });
  await hooks.fire(HookEventName.PreToolUse, 'call-1', {}, signal());
  expect(hooks.hasPendingOperations).toBe(false);
  const nextPin = {
    ...pin,
    catalogRevision: 2,
    definitionDigest: 'b'.repeat(64),
  };
  catalog = { ...catalog, ...nextPin };
  await hooks.configure('async-replacement', nextPin, 1);
  expect(hooks.getCatalog()).toMatchObject(nextPin);
  expect(hooks.hasCompletedOccurrence(HookEventName.PreToolUse, 'call-1')).toBe(
    true,
  );
  await hooks.status('call-1', true);
  await vi.waitFor(
    () =>
      expect(
        session.authority
          .extensionRecordsInDomain('hook_execution')
          .filter((record) => !record.recordId.startsWith('hook-plan-'))
          .map((record) => record.run.state),
      ).toEqual(['cancelled']),
    { timeout: isSlowTestHost() ? 30_000 : 1_000 },
  );
  expect(
    requests.filter((request) => request.kind === 'hook-cancel').length,
  ).toBeGreaterThan(0);
});

it.each([
  'managed_hook_handler_unavailable',
  'managed_hook_command_isolation_unavailable',
])(
  'keeps %s blocked without marking an effect as dispatched or retrying it',
  async (code) => {
    const control = vi.spyOn(HostedWorkspaceBroker.prototype, 'hookControl');
    const originalControl = control.getMockImplementation()!;
    control.mockImplementation(async function (
      this: HostedWorkspaceBroker,
      operation,
    ) {
      if (operation.kind === 'hook-execute') {
        requests.push(operation);
        return {
          operationId: operation.operationId,
          state: 'settled',
          error: { code },
        };
      }
      return originalControl.call(this, operation);
    });
    await expect(
      hooks.fire(HookEventName.PreToolUse, 'call-1', {}, signal()),
    ).rejects.toBeInstanceOf(HostedHookRecoveryRequiredError);
    const child = session.authority
      .extensionRecordsInDomain('hook_execution')
      .find(
        (entry) =>
          entry.recordId.startsWith('hook-') &&
          !entry.recordId.startsWith('hook-plan-'),
      )!;
    expect(child.run).toMatchObject({
      state: 'recovery_blocked',
      execution: 'not_started_proven',
      reason: 'handler_unavailable',
    });
    expect(hooks.hasPendingOperations).toBe(true);
    await expect(
      hooks.fire(HookEventName.PreToolUse, 'call-1', {}, signal()),
    ).rejects.toBeInstanceOf(HostedHookRecoveryRequiredError);
    expect(
      requests.filter((request) => request.kind === 'hook-execute'),
    ).toHaveLength(1);
    await hooks.status('call-1', true);
    expect(hooks.hasPendingOperations).toBe(false);
  },
);

it('fences a module-evaluation timeout as outcome_unknown, never not_started_proven', async () => {
  const control = vi.spyOn(HostedWorkspaceBroker.prototype, 'hookControl');
  const originalControl = control.getMockImplementation()!;
  control.mockImplementation(async function (
    this: HostedWorkspaceBroker,
    operation,
  ) {
    if (operation.kind === 'hook-execute') {
      requests.push(operation);
      return {
        operationId: operation.operationId,
        state: 'settled',
        error: { code: 'managed_hook_module_evaluation_timeout' },
      };
    }
    return originalControl.call(this, operation);
  });
  await expect(
    hooks.fire(HookEventName.PreToolUse, 'call-1', {}, signal()),
  ).rejects.toBeInstanceOf(HostedHookRecoveryRequiredError);
  const child = session.authority
    .extensionRecordsInDomain('hook_execution')
    .find(
      (entry) =>
        entry.recordId.startsWith('hook-') &&
        !entry.recordId.startsWith('hook-plan-'),
    )!;
  expect(child.run).toMatchObject({
    state: 'recovery_blocked',
    execution: 'outcome_unknown',
    reason: 'outcome_unknown',
  });
  expect(hooks.hasPendingOperations).toBe(true);
  await expect(
    hooks.fire(HookEventName.PreToolUse, 'call-1', {}, signal()),
  ).rejects.toBeInstanceOf(HostedHookRecoveryRequiredError);
  expect(
    requests.filter((request) => request.kind === 'hook-execute'),
  ).toHaveLength(1);
});

it('reconciles an evaluation-timeout fence once the Runtime republishes a result', async () => {
  const control = vi.spyOn(HostedWorkspaceBroker.prototype, 'hookControl');
  const originalControl = control.getMockImplementation()!;
  let executedId = '';
  control.mockImplementation(async function (
    this: HostedWorkspaceBroker,
    operation,
  ) {
    if (operation.kind === 'hook-execute') {
      requests.push(operation);
      executedId = operation.operationId;
      return {
        operationId: operation.operationId,
        state: 'settled',
        error: { code: 'managed_hook_module_evaluation_timeout' },
      };
    }
    return originalControl.call(this, operation);
  });
  await expect(
    hooks.fire(HookEventName.PreToolUse, 'call-1', {}, signal()),
  ).rejects.toBeInstanceOf(HostedHookRecoveryRequiredError);
  const fenced = session.authority
    .extensionRecordsInDomain('hook_execution')
    .find(
      (entry) =>
        entry.recordId.startsWith('hook-') &&
        !entry.recordId.startsWith('hook-plan-'),
    )!;
  expect(fenced.run).toMatchObject({
    state: 'recovery_blocked',
    execution: 'outcome_unknown',
    reason: 'outcome_unknown',
  });
  expect(hooks.hasPendingOperations).toBe(true);
  // The fence is not terminal: once the evaluation definitively ends the
  // Runtime republishes the receipt with what is then provable — the
  // callback never ran — and the next status reconciles the record, so the
  // Session stays usable and deletable.
  replies.set(executedId, {
    operationId: executedId,
    state: 'settled',
    result: { success: false, outcome: 'timeout', duration: 0 },
  });
  await hooks.status('call-1', true);
  const reconciled = parseHookExecution(
    session.authority
      .extensionRecordsInDomain('hook_execution')
      .find(
        (entry) =>
          entry.recordId.startsWith('hook-') &&
          !entry.recordId.startsWith('hook-plan-'),
      )!.record,
  );
  expect(reconciled.run).toMatchObject({
    state: 'settled',
    execution: 'settled',
  });
  expect(reconciled.resultRef).not.toBeNull();
  expect(hooks.hasPendingOperations).toBe(false);
  await hooks.drain();
  await hooks.close();
});

it('reconciles an evaluation-timeout fence on the turn path once the Runtime republishes', async () => {
  const control = vi.spyOn(HostedWorkspaceBroker.prototype, 'hookControl');
  const originalControl = control.getMockImplementation()!;
  let first = true;
  control.mockImplementation(async function (
    this: HostedWorkspaceBroker,
    operation,
  ) {
    if (operation.kind === 'hook-execute' && first) {
      first = false;
      requests.push(operation);
      return {
        operationId: operation.operationId,
        state: 'settled',
        error: { code: 'managed_hook_module_evaluation_timeout' },
      };
    }
    return originalControl.call(this, operation);
  });
  await expect(
    hooks.fire(HookEventName.PreToolUse, 'call-1', {}, signal()),
  ).rejects.toBeInstanceOf(HostedHookRecoveryRequiredError);
  const fencedId = session.authority
    .extensionRecordsInDomain('hook_execution')
    .find(
      (entry) =>
        entry.recordId.startsWith('hook-') &&
        !entry.recordId.startsWith('hook-plan-'),
    )!.recordId;
  expect(hooks.hasPendingOperations).toBe(true);
  // The receipt the Runtime republishes once the abandoned evaluation ends
  // reconciles on the next turn itself: the fence clears without waiting for
  // a DELETE-path drain, and the new occurrence dispatches.
  replies.set(fencedId, {
    operationId: fencedId,
    state: 'settled',
    result: { success: false, outcome: 'timeout', duration: 0 },
  });
  await hooks.fire(HookEventName.PreToolUse, 'call-2', {}, signal());
  const dispatched = requests.filter(
    (request) => request.kind === 'hook-execute',
  );
  expect(dispatched).toHaveLength(2);
  expect(dispatched[1].operationId).not.toBe(dispatched[0].operationId);
  expect(
    requests.filter((request) => request.kind === 'hook-status'),
  ).toHaveLength(1);
  expect(hooks.hasPendingOperations).toBe(false);
  const fenced = parseHookExecution(
    session.authority.extensionRecord('hook_execution', fencedId)!.record,
  );
  expect(fenced.run).toMatchObject({ state: 'settled', execution: 'settled' });
  await hooks.drain();
  await hooks.close();
});

it('polls an unreconciled fenced child once per turn, through its marker', async () => {
  const control = vi.spyOn(HostedWorkspaceBroker.prototype, 'hookControl');
  const originalControl = control.getMockImplementation()!;
  control.mockImplementation(async function (
    this: HostedWorkspaceBroker,
    operation,
  ) {
    if (operation.kind === 'hook-execute') {
      requests.push(operation);
      return {
        operationId: operation.operationId,
        state: 'settled',
        error: { code: 'managed_hook_module_evaluation_timeout' },
      };
    }
    return originalControl.call(this, operation);
  });
  await expect(
    hooks.fire(HookEventName.PreToolUse, 'call-1', {}, signal()),
  ).rejects.toBeInstanceOf(HostedHookRecoveryRequiredError);
  const fencedId = session.authority
    .extensionRecordsInDomain('hook_execution')
    .find(
      (entry) =>
        entry.recordId.startsWith('hook-') &&
        !entry.recordId.startsWith('hook-plan-'),
    )!.recordId;
  // The fence never reconciles: the marker's fan-out already polls the child,
  // so the pass must not pay a second broker round-trip for the same record.
  await expect(
    hooks.fire(HookEventName.PreToolUse, 'call-2', {}, signal()),
  ).rejects.toBeInstanceOf(HostedHookRecoveryRequiredError);
  const statuses = requests.filter((request) => request.kind === 'hook-status');
  expect(statuses).toHaveLength(1);
  expect(statuses[0]).toMatchObject({ targetOperationId: fencedId });
});

it('stops reconciling fences as soon as the firing turn aborts', async () => {
  const control = vi.spyOn(HostedWorkspaceBroker.prototype, 'hookControl');
  const originalControl = control.getMockImplementation()!;
  let fence = true;
  control.mockImplementation(async function (
    this: HostedWorkspaceBroker,
    operation,
  ) {
    if (operation.kind === 'hook-execute' && fence) {
      fence = false;
      requests.push(operation);
      return {
        operationId: operation.operationId,
        state: 'settled',
        error: { code: 'managed_hook_module_evaluation_timeout' },
      };
    }
    return originalControl.call(this, operation);
  });
  await expect(
    hooks.fire(HookEventName.PreToolUse, 'call-1', {}, signal()),
  ).rejects.toBeInstanceOf(HostedHookRecoveryRequiredError);
  expect(hooks.hasPendingOperations).toBe(true);
  // A broker that accepts the poll but never answers must not pin the turn:
  // the abort ends the reconcile instead of waiting out each broker timeout.
  let statusSeen!: () => void;
  const firstStatus = new Promise<void>((resolve) => {
    statusSeen = resolve;
  });
  let statusPolls = 0;
  control.mockImplementation(async function (
    this: HostedWorkspaceBroker,
    operation,
  ) {
    if (operation.kind === 'hook-status' || operation.kind === 'hook-cancel') {
      statusPolls += 1;
      statusSeen();
      return new Promise<ManagedHookOperationView>(() => {});
    }
    return originalControl.call(this, operation);
  });
  const fencedId = session.authority
    .extensionRecordsInDomain('hook_execution')
    .find(
      (entry) =>
        entry.recordId.startsWith('hook-') &&
        !entry.recordId.startsWith('hook-plan-'),
    )!.recordId;
  const abort = new AbortController();
  const fired = hooks.fire(
    HookEventName.PreToolUse,
    'call-2',
    {},
    abort.signal,
  );
  const settled = fired.then(
    () => 'resolved',
    (cause: unknown) => cause,
  );
  await firstStatus;
  abort.abort();
  const outcome = await Promise.race([
    settled,
    delay(2_000).then(() => 'pending' as const),
  ]);
  // The turn rejects with its own abort reason — an abandoned reconcile
  // would instead fall through to the fence's HostedHookRecoveryRequiredError
  // — and the abort leaves the fenced record and its poll count untouched.
  expect(outcome).not.toBe('pending');
  expect(outcome).not.toBe('resolved');
  expect(outcome).toBe(abort.signal.reason);
  expect(
    parseHookExecution(
      session.authority.extensionRecord('hook_execution', fencedId)!.record,
    ).run,
  ).toMatchObject({
    state: 'recovery_blocked',
    execution: 'outcome_unknown',
  });
  await delay(200);
  expect(statusPolls).toBe(1);
});

it('keeps the typed recovery refusal when the fence reconcile loses its settle write', async () => {
  const control = vi.spyOn(HostedWorkspaceBroker.prototype, 'hookControl');
  const originalControl = control.getMockImplementation()!;
  control.mockImplementation(async function (
    this: HostedWorkspaceBroker,
    operation,
  ) {
    if (operation.kind === 'hook-execute') {
      requests.push(operation);
      return {
        operationId: operation.operationId,
        state: 'settled',
        error: { code: 'managed_hook_module_evaluation_timeout' },
      };
    }
    return originalControl.call(this, operation);
  });
  await expect(
    hooks.fire(HookEventName.PreToolUse, 'call-1', {}, signal()),
  ).rejects.toBeInstanceOf(HostedHookRecoveryRequiredError);
  expect(hooks.hasPendingOperations).toBe(true);
  const fencedId = session.authority
    .extensionRecordsInDomain('hook_execution')
    .find(
      (entry) =>
        entry.recordId.startsWith('hook-') &&
        !entry.recordId.startsWith('hook-plan-'),
    )!.recordId;
  // The Runtime republished the fenced result, so the turn-path reconcile
  // settles it — but the durable write inside that settle fails transiently.
  // A generic failure must not escape fire() while the fence stands: the
  // turn's Hook outcome is still unknown, not a definite error.
  replies.set(fencedId, {
    operationId: fencedId,
    state: 'settled',
    result: { success: true, outcome: 'success', duration: 0 },
  });
  vi.spyOn(session.resources, 'publish').mockRejectedValueOnce(
    new Error('resource store gone'),
  );
  const log = vi
    .spyOn(stdio, 'writeStderrLineSafe')
    .mockImplementation(() => {});
  await expect(
    hooks.fire(HookEventName.PreToolUse, 'call-2', {}, signal()),
  ).rejects.toBeInstanceOf(HostedHookRecoveryRequiredError);
  // The fence still stands (the settle never committed), the failure was
  // reported on the daemon's default channel, and nothing dispatched.
  expect(hooks.hasPendingOperations).toBe(true);
  expect(log.mock.calls.flat().join('\n')).toContain('resource store gone');
  expect(
    parseHookExecution(
      session.authority.extensionRecord('hook_execution', fencedId)!.record,
    ).resultRef,
  ).toBeNull();
  expect(
    requests.filter((request) => request.kind === 'hook-execute'),
  ).toHaveLength(1);
});

it('never tombstones a healthy in-flight async Hook reconciling an unrelated fence', async () => {
  catalog = { ...catalog, hooks: [{ ...catalog.hooks[0], async: true }] };
  const control = vi.spyOn(HostedWorkspaceBroker.prototype, 'hookControl');
  const originalControl = control.getMockImplementation()!;
  control.mockImplementation(async function (
    this: HostedWorkspaceBroker,
    operation,
  ) {
    if (operation.kind === 'hook-execute') {
      requests.push(operation);
      const running: ManagedHookOperationView = {
        operationId: operation.operationId,
        state: 'running',
      };
      replies.set(operation.operationId, running);
      return running;
    }
    return originalControl.call(this, operation);
  });
  // An acknowledged async Hook: its occurrence marker settles while the child
  // keeps running at the Runtime, so the pending gate does not count it. Its
  // own perform loop keeps polling through this Session's broker.
  await hooks.fire(HookEventName.PreToolUse, 'async-1', {}, signal());
  expect(hooks.hasPendingOperations).toBe(false);
  const asyncChildId = session.authority
    .extensionRecordsInDomain('hook_execution')
    .find(
      (entry) =>
        entry.recordId.startsWith('hook-') &&
        !entry.recordId.startsWith('hook-plan-'),
    )!.recordId;
  const loopBroker = hooks.broker;
  control.mockImplementation(async function (
    this: HostedWorkspaceBroker,
    operation,
  ) {
    if (operation.kind === 'hook-execute') {
      requests.push(operation);
      return {
        operationId: operation.operationId,
        state: 'settled',
        error: { code: 'managed_hook_module_evaluation_timeout' },
      };
    }
    if (
      (operation.kind === 'hook-status' || operation.kind === 'hook-cancel') &&
      operation.targetOperationId === asyncChildId &&
      this !== loopBroker
    )
      throw new Error('broker unavailable');
    return originalControl.call(this, operation);
  });
  await expect(
    hooks.fire(HookEventName.PreToolUse, 'call-2', {}, signal()),
  ).rejects.toBeInstanceOf(HostedHookRecoveryRequiredError);
  expect(hooks.hasPendingOperations).toBe(true);
  // A reload empties this.pending — the state the tombstoning guard relied on
  // — and the reloaded Session reconciles through a different broker, whose
  // lookup of the healthy child fails transiently.
  await reopenSession();
  const reloaded = new HostedHookSession(options, session, pin);
  await expect(
    reloaded.fire(HookEventName.PreToolUse, 'call-3', {}, signal()),
  ).rejects.toBeInstanceOf(HostedHookRecoveryRequiredError);
  // The reconcile polled only the records the gate counts, so the transient
  // failure never reached the healthy child: its record is untouched.
  const asyncChild = parseHookExecution(
    session.authority.extensionRecord('hook_execution', asyncChildId)!.record,
  );
  expect(asyncChild.run).toMatchObject({
    state: 'running',
    execution: 'dispatch_started',
  });
  expect(asyncChild.resultRef).toBeNull();
  expect(reloaded.hasPendingOperations).toBe(true);
  // Settle the abandoned child before the test ends: its detached perform
  // loop polls through the prototype broker spy the next test reinstalls,
  // so a reply left running would leak hook-status calls into it. The loop's
  // own settle writes through the pre-reopen Session whose writer is gone,
  // so completion shows as the poll count freezing, not a clean drain.
  replies.set(asyncChildId, {
    operationId: asyncChildId,
    state: 'settled',
    result: { success: true, outcome: 'success', duration: 0 },
  });
  const statusPolls = () =>
    requests.filter((request) => request.kind === 'hook-status').length;
  await delay(250);
  const stopped = statusPolls();
  await delay(250);
  expect(statusPolls()).toBe(stopped);
});

it('fences a hook-cancel that lands during module evaluation as outcome_unknown', async () => {
  const key = session.authority.sessionHeader.sessionKey;
  const modulePath = path.join(root, 'stuck-cancel-handler.mjs');
  await writeFile(
    modulePath,
    `await new Promise(() => {});
     export const handler = {handlerRevision: 1, callback: async () => ({continue: true})};`,
  );
  const runtime = new ManagedHookRuntime(
    { ...key, workspaceGeneration: '1' },
    async () => root,
    {
      version: 1,
      catalogs: [
        {
          ...pin,
          tenantId: key.tenantId,
          workspaceId: key.workspaceId,
          hooks: [
            {
              ...catalog.hooks[0],
              config: { type: HookType.Function, timeout: 60_000 },
              handler: {
                handlerId: 'stuck',
                handlerRevision: 1,
                modulePath,
                exportName: 'handler',
              },
            },
          ],
        },
      ],
    },
  );
  vi.spyOn(HostedWorkspaceBroker.prototype, 'hookControl').mockImplementation(
    function (this: HostedWorkspaceBroker, operation) {
      requests.push(operation);
      return runtime.control(this.runtimeSessionId, operation);
    },
  );
  try {
    const abort = new AbortController();
    // Observe rejection before waiting for dispatch on a busy test host.
    const outcome = hooks
      .fire(HookEventName.PreToolUse, 'call-1', {}, abort.signal)
      .then(
        () => undefined,
        (cause: unknown) => cause,
      );
    await vi.waitFor(
      () =>
        expect(
          requests.filter((request) => request.kind === 'hook-execute'),
        ).toHaveLength(1),
      { timeout: isSlowTestHost() ? 30_000 : 1_000 },
    );
    abort.abort();
    expect(await outcome).toBeInstanceOf(HostedHookRecoveryRequiredError);
    const child = session.authority
      .extensionRecordsInDomain('hook_execution')
      .find(
        (entry) =>
          entry.recordId.startsWith('hook-') &&
          !entry.recordId.startsWith('hook-plan-'),
      )!;
    expect(child.run).toMatchObject({
      state: 'recovery_blocked',
      execution: 'outcome_unknown',
      reason: 'outcome_unknown',
    });
    expect(hooks.hasPendingOperations).toBe(true);
    // The never-settling evaluation keeps its Runtime hold.
    expect(runtime.hasHolds(hooks.broker.runtimeSessionId)).toBe(true);
    await expect(
      hooks.fire(HookEventName.PreToolUse, 'call-2', {}, signal()),
    ).rejects.toBeInstanceOf(HostedHookRecoveryRequiredError);
    expect(
      requests.filter((request) => request.kind === 'hook-execute'),
    ).toHaveLength(1);
  } finally {
    await runtime.close();
  }
});

it('drains async execution before lifecycle hooks and retains the Runtime owner until close', async () => {
  catalog = {
    ...catalog,
    hooks: [
      { ...catalog.hooks[0], async: true },
      {
        ...catalog.hooks[0],
        hookId: 'end',
        eventName: HookEventName.SessionEnd,
      },
    ],
  };
  const control = vi.spyOn(HostedWorkspaceBroker.prototype, 'hookControl');
  const originalControl = control.getMockImplementation()!;
  control.mockImplementation(async function (
    this: HostedWorkspaceBroker,
    operation,
  ) {
    if (operation.kind === 'hook-execute' && operation.hookId === 'before') {
      requests.push(operation);
      const running: ManagedHookOperationView = {
        operationId: operation.operationId,
        state: 'running',
      };
      replies.set(operation.operationId, running);
      return running;
    }
    if (operation.kind === 'hook-cancel')
      replies.set(operation.targetOperationId, {
        operationId: operation.targetOperationId,
        state: 'settled',
        result: { success: false, outcome: 'cancelled', duration: 0 },
      });
    return originalControl.call(this, operation);
  });
  const release = vi.spyOn(HostedWorkspaceBroker.prototype, 'release');
  await hooks.fire(HookEventName.PreToolUse, 'call-1', {}, signal());
  await hooks.drain();
  expect(release).not.toHaveBeenCalled();
  expect(
    session.authority
      .extensionRecordsInDomain('hook_execution')
      .find((entry) => !entry.recordId.startsWith('hook-plan-'))?.run.state,
  ).toBe('cancelled');
  await hooks.fire(HookEventName.SessionEnd, 'end-1', {}, signal());
  const dispatched = requests.filter(
    (request) => request.kind === 'hook-execute',
  );
  expect(dispatched.map((request) => request.hookId)).toEqual([
    'before',
    'end',
  ]);
  await hooks.close();
  expect(release).toHaveBeenCalledOnce();
  expect(release.mock.instances[0]).toBe(hooks.broker);
});

it('drains the original async Hook after its background status poll is fenced', async () => {
  catalog = { ...catalog, hooks: [{ ...catalog.hooks[0], async: true }] };
  const control = vi.spyOn(HostedWorkspaceBroker.prototype, 'hookControl');
  const originalControl = control.getMockImplementation()!;
  let hookId: string;
  let cancelled = false;
  let pollsAfterCancel = 0;
  control.mockImplementation(async function (
    this: HostedWorkspaceBroker,
    operation,
  ) {
    if (operation.kind === 'hook-execute') {
      hookId = operation.operationId;
      requests.push(operation);
      const running = { operationId: hookId, state: 'running' } as const;
      replies.set(hookId, running);
      return running;
    }
    if (operation.kind === 'hook-cancel') {
      expect(operation.targetOperationId).toBe(hookId);
      cancelled = true;
    }
    if (operation.kind === 'hook-status') {
      expect(operation.targetOperationId).toBe(hookId);
      if (!cancelled)
        throw new HostedWorkspaceBrokerRejection(
          409,
          'runtime_admission_closed',
        );
      if (++pollsAfterCancel === 2)
        replies.set(hookId, {
          operationId: hookId,
          state: 'settled',
          result: { success: false, outcome: 'cancelled', duration: 0 },
        });
    }
    return originalControl.call(this, operation);
  });
  await hooks.fire(HookEventName.PreToolUse, 'call-1', {}, signal());
  const saved = () =>
    session.authority.extensionRecord('hook_execution', hookId);
  await vi.waitFor(() => expect(saved()?.run.state).toBe('recovery_blocked'), {
    timeout: isSlowTestHost() ? 30_000 : 1_000,
  });

  await hooks.drain();

  expect(saved()?.run.state).toBe('cancelled');
  expect(parseHookExecution(saved()!.record).resultRef).not.toBeNull();
  expect(
    requests.filter((request) => request.kind === 'hook-execute'),
  ).toHaveLength(1);
});

it('names a hold-fenced current-owner release instead of leaking the refusal', async () => {
  await hooks.ensureReady();
  await hooks.acquire();
  const owned = hooks.broker.runtimeSessionId;
  vi.spyOn(HostedWorkspaceBroker.prototype, 'release').mockImplementation(
    async function (this: HostedWorkspaceBroker) {
      if (this.runtimeSessionId === owned)
        throw new HostedWorkspaceBrokerRejection(
          409,
          'managed_runtime_owner_hold_pending',
        );
    },
  );
  await expect(hooks.close()).rejects.toBeInstanceOf(
    HostedHookRecoveryRequiredError,
  );
});

it.each([
  'runtime_session_busy',
  'managed_runtime_identity_conflict',
  'managed_runtime_provider_operation_failed',
])(
  'still leaks a current-owner release refusal that is not a hold fence (%s)',
  async (code) => {
    await hooks.ensureReady();
    await hooks.acquire();
    const owned = hooks.broker.runtimeSessionId;
    const refusal = new HostedWorkspaceBrokerRejection(409, code);
    vi.spyOn(HostedWorkspaceBroker.prototype, 'release').mockImplementation(
      async function (this: HostedWorkspaceBroker) {
        if (this.runtimeSessionId === owned) throw refusal;
      },
    );
    await expect(hooks.close()).rejects.toBe(refusal);
  },
);

it('releases its broker when a tool turn acquired it after catalog restoration', async () => {
  await hooks.ensureReady();
  const replacement = new HostedHookSession(options, session, pin);
  await replacement.ensureReady();
  await replacement.broker.acquire();
  const release = vi.spyOn(HostedWorkspaceBroker.prototype, 'release');
  release.mockClear();
  await replacement.close();
  expect(release).toHaveBeenCalledOnce();
  expect(release.mock.instances[0]).toBe(replacement.broker);
});

it('drains the Hook-owned Runtime at close over a live background run (#13856)', async () => {
  await hooks.ensureReady();
  await hooks.broker.acquire();
  const release = vi.spyOn(HostedWorkspaceBroker.prototype, 'release');
  release.mockClear();
  // A Hook-configured Shell turn shares this broker and its `finish()`
  // skips the release, so a background run that outlives the turn holds
  // this Runtime: the routine arm refuses it, and only the drain stops it.
  release.mockImplementation(async (options?: { readonly drain?: boolean }) => {
    if (options?.drain !== true)
      throw new HostedWorkspaceBrokerRejection(409, 'runtime_session_held');
  });
  await hooks.close();
  expect(release.mock.calls.length).toBeGreaterThan(0);
  for (const call of release.mock.calls)
    expect(call).toEqual([{ drain: true }]);
});

it.each(['catalog', 'settled', 'lost-ack'])(
  'releases an earlier owner before acquiring a replacement (%s)',
  async (phase) => {
    const lostAck = phase === 'lost-ack';
    let owner: string | undefined;
    const acquire = vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire');
    const originalAcquire = acquire.getMockImplementation()!;
    acquire.mockImplementation(async function (this: HostedWorkspaceBroker) {
      if (owner && owner !== this.runtimeSessionId)
        throw new HostedWorkspaceBrokerRejection(
          409,
          'workspace_execution_busy',
        );
      owner = this.runtimeSessionId;
      await originalAcquire.call(this);
    });
    const release = vi.spyOn(HostedWorkspaceBroker.prototype, 'release');
    release.mockImplementation(async function (this: HostedWorkspaceBroker) {
      if (owner === this.runtimeSessionId) owner = undefined;
    });
    if (lostAck)
      execute = async () => {
        throw new Error('lost reply');
      };
    const firing =
      phase === 'catalog'
        ? hooks.ensureReady()
        : hooks.fire(HookEventName.PreToolUse, 'old', {}, signal());
    if (lostAck)
      await expect(firing).rejects.toBeInstanceOf(
        HostedHookRecoveryRequiredError,
      );
    else await firing;
    await reopenSession();
    const replacement = new HostedHookSession(options, session, pin);
    await replacement.ensureReady();
    if (lostAck) {
      await expect(replacement.acquire()).rejects.toThrow(
        'workspace_execution_busy',
      );
      expect(release).not.toHaveBeenCalled();
      const child = requests.find(
        (request) => request.kind === 'hook-execute',
      )!;
      replies.set(child.operationId, {
        operationId: child.operationId,
        state: 'settled',
        result: { success: true, outcome: 'success', duration: 0 },
      });
      expect((await replacement.status('old')).resultRef).not.toBeNull();
    }
    await replacement.acquire();
    expect(owner).toBe(replacement.broker.runtimeSessionId);
    expect(release).toHaveBeenCalledOnce();
    expect(release.mock.contexts[0]).toMatchObject({
      runtimeSessionId: hooks.broker.runtimeSessionId,
    });
    await replacement.close();
    expect(release).toHaveBeenCalledTimes(2);
    expect(owner).toBeUndefined();
    expect(
      requests.filter((request) => request.kind === 'hook-execute'),
    ).toHaveLength(phase === 'catalog' ? 0 : 1);
  },
);

it.each([
  {
    status: 404,
    code: 'runtime_session_not_found',
    allowed: true,
    retried: false,
  },
  { status: 404, code: 'other_not_found', allowed: false, retried: false },
  { status: 409, code: 'runtime_session_busy', allowed: false, retried: false },
  {
    status: 409,
    code: 'managed_runtime_identity_conflict',
    allowed: false,
    retried: false,
  },
  {
    status: 409,
    code: 'managed_runtime_provider_operation_failed',
    allowed: false,
    retried: false,
  },
  {
    status: 409,
    code: 'managed_runtime_owner_hold_pending',
    allowed: true,
    retried: true,
  },
])(
  'reconciles only absent or hold-fenced earlier owners ($code)',
  async ({ status, code, allowed, retried }) => {
    await hooks.ensureReady();
    await hooks.close();
    await reopenSession();
    const unacquired = new HostedHookSession(options, session, pin);
    await unacquired.fire(HookEventName.Notification, 'empty', {}, signal());
    expect(unacquired.broker.runtime).toBeUndefined();
    const refusal = new HostedWorkspaceBrokerRejection(status, code);
    const log = vi
      .spyOn(stdio, 'writeStderrLineSafe')
      .mockImplementation(() => {});
    const release = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'release')
      .mockImplementation(async function (this: HostedWorkspaceBroker) {
        if (this.runtimeSessionId === unacquired.broker.runtimeSessionId)
          throw refusal;
      });
    await reopenSession();
    const replacement = new HostedHookSession(options, session, pin);
    if (allowed) await replacement.acquire();
    else await expect(replacement.acquire()).rejects.toBe(refusal);
    expect(release.mock.contexts).toContainEqual(
      expect.objectContaining({
        runtimeSessionId: unacquired.broker.runtimeSessionId,
      }),
    );
    expect(Boolean(replacement.broker.runtime)).toBe(allowed);
    if (allowed) {
      if (retried) {
        // A hold-fenced earlier owner keeps its Runtime owner attached — the
        // one absorbed refusal reported on the daemon's default channel,
        // naming the owner and the refusal.
        const lines = log.mock.calls.flat().join('\n');
        expect(lines).toContain(unacquired.broker.runtimeSessionId);
        expect(lines).toContain(`${status} ${code}`);
        // A fenced owner was left attached, not booked released: the
        // absent-owner wording must never name it.
        expect(hostedHookDebug).not.toHaveBeenCalled();
        // The fence stays attached, so close reports recovery required rather
        // than letting DELETE answer 204 and drop the retry state.
        await expect(replacement.close()).rejects.toBeInstanceOf(
          HostedHookRecoveryRequiredError,
        );
        // The fence is reported before the Session's own owner is released:
        // releasing it first would leave the kept Session unable to acquire.
        expect(
          release.mock.contexts.some(
            (context): context is HostedWorkspaceBroker =>
              context instanceof HostedWorkspaceBroker &&
              context.runtimeSessionId === replacement.broker.runtimeSessionId,
          ),
        ).toBe(false);
      } else {
        // An absent owner is routine and self-healing: booked released, and
        // reported only on the debug logger, never the default channel.
        expect(log).not.toHaveBeenCalled();
        expect(hostedHookDebug).toHaveBeenCalledExactlyOnceWith(
          `qwen serve: earlier Hook owner release refused (owner absent, booked released): ${unacquired.broker.runtimeSessionId} ${status} ${code}`,
        );
        await replacement.close();
      }
      // Cleared after close() so this observes the acquire-path retry rather
      // than the pass close() already made.
      release.mockClear();
      await replacement.acquire();
      expect(
        release.mock.contexts.some(
          (context): context is HostedWorkspaceBroker =>
            context instanceof HostedWorkspaceBroker &&
            context.runtimeSessionId === unacquired.broker.runtimeSessionId,
        ),
      ).toBe(retried);
    }
  },
);

it('retries a hold-fenced earlier owner on a later turn without closing', async () => {
  await hooks.ensureReady();
  await hooks.close();
  await reopenSession();
  const unacquired = new HostedHookSession(options, session, pin);
  await unacquired.fire(HookEventName.Notification, 'empty', {}, signal());
  const fenced = unacquired.broker.runtimeSessionId;
  let attempts = 0;
  vi.spyOn(stdio, 'writeStderrLineSafe').mockImplementation(() => {});
  vi.spyOn(HostedWorkspaceBroker.prototype, 'release').mockImplementation(
    async function (this: HostedWorkspaceBroker) {
      if (this.runtimeSessionId === fenced) {
        attempts += 1;
        throw new HostedWorkspaceBrokerRejection(
          409,
          'managed_runtime_owner_hold_pending',
        );
      }
    },
  );
  await reopenSession();
  const live = new HostedHookSession(options, session, pin);
  await live.acquire();
  expect(attempts).toBe(1);
  // No close() in between: the retry has to come from the next turn's acquire,
  // which short-circuits on an already-acquired session.
  await live.fire(HookEventName.PreToolUse, 'call-1', {}, signal());
  expect(attempts).toBe(2);
});

it('keeps a live turn working when a fenced owner retry is refused again', async () => {
  await hooks.ensureReady();
  await hooks.close();
  await reopenSession();
  const unacquired = new HostedHookSession(options, session, pin);
  await unacquired.fire(HookEventName.Notification, 'empty', {}, signal());
  const fenced = unacquired.broker.runtimeSessionId;
  let attempts = 0;
  const log = vi
    .spyOn(stdio, 'writeStderrLineSafe')
    .mockImplementation(() => {});
  vi.spyOn(HostedWorkspaceBroker.prototype, 'release').mockImplementation(
    async function (this: HostedWorkspaceBroker) {
      if (this.runtimeSessionId !== fenced) return;
      attempts += 1;
      // First pass is a hold fence (absorbed); the retry answers a refusal
      // outside the tolerated set, which must not reach the live turn.
      throw new HostedWorkspaceBrokerRejection(
        409,
        attempts === 1
          ? 'managed_runtime_owner_hold_pending'
          : 'runtime_session_busy',
      );
    },
  );
  await reopenSession();
  const live = new HostedHookSession(options, session, pin);
  await live.acquire();
  expect(attempts).toBe(1);
  await live.fire(HookEventName.PreToolUse, 'call-1', {}, signal());
  expect(attempts).toBe(2);
  // The stale owner's refusal is absorbed and reported, the hook still
  // dispatches, and the Session is not left recovery-blocked.
  expect(
    requests.filter((request) => request.kind === 'hook-execute'),
  ).toHaveLength(1);
  expect(live.hasPendingOperations).toBe(false);
  expect(log.mock.calls.flat().join('\n')).toContain(fenced);
  // The owner stays fenced, so a later turn retries it again.
  await live.fire(HookEventName.PreToolUse, 'call-2', {}, signal());
  expect(attempts).toBe(3);
});

async function operate(
  managed: ManagedSession,
  target: HostedHookSession,
  id: string,
): Promise<void> {
  catalog = {
    ...catalog,
    hooks: [{ ...catalog.hooks[0], eventName: HookEventName.Notification }],
  };
  await target.ensureReady();
  await new ManagedHookActivationController(managed).runHookOperation(
    {
      operationId: id,
      occurrenceId: hostedHookOccurrenceId(HookEventName.Notification, id),
      originTurnId: null,
    },
    () => target.fire(HookEventName.Notification, id, {}, signal()),
  );
}

function released(): string[] {
  const release = vi.mocked(HostedWorkspaceBroker.prototype.release);
  const ids = release.mock.contexts.map(
    (broker) => (broker as HostedWorkspaceBroker).runtimeSessionId,
  );
  release.mockClear();
  return ids;
}

it.each([true, false])(
  'releases only load owners after Hook operations replace the activation (detached: %s)',
  async (detached) => {
    for (const id of ['a', 'b', 'c']) await operate(session, hooks, id);
    if (detached) {
      await hooks.close();
      expect(released()).toEqual([hooks.broker.runtimeSessionId]);
    }
    await reopenSession();
    const replacement = new HostedHookSession(options, session, pin);
    await operate(session, replacement, 'd');
    expect(released()).toEqual([hooks.broker.runtimeSessionId]);
    await operate(session, replacement, 'e');
    await replacement.close();
    expect(released()).toEqual([replacement.broker.runtimeSessionId]);
  },
);

it('skips the restore after a Hook operation activation fails to install', async () => {
  vi.spyOn(session.authority, 'installActivation').mockRejectedValueOnce(
    new Error('install resource failed'),
  );
  await expect(operate(session, hooks, 'a')).rejects.toThrow(
    'install resource failed',
  );
  await hooks.close();
  expect(released()).toEqual([hooks.broker.runtimeSessionId]);
});

it('skips a restore that replaces an unrestored Hook operation activation', async () => {
  const install = session.authority.installActivation.bind(session.authority);
  vi.spyOn(session.authority, 'installActivation')
    .mockImplementationOnce(install)
    .mockRejectedValueOnce(new Error('restore install failed'));
  await expect(operate(session, hooks, 'a')).rejects.toThrow(
    'restore install failed',
  );
  // The next restore derives from the first operation's own activation.
  await operate(session, hooks, 'b');
  await hooks.close();
  expect(released()).toEqual([hooks.broker.runtimeSessionId]);
});

it('lands an activation renewal after its install and skips one queued behind a committing release', async () => {
  const { authority } = session;
  const renewals: Array<Promise<unknown>> = [];
  // The renewal timer can fire while a release is still committing; inject at
  // the level every activation transition funnels through.
  const committable = authority as unknown as {
    commitActivation(input: { operation: string }): Promise<unknown>;
  };
  const commitActivation = committable.commitActivation.bind(authority);
  vi.spyOn(committable, 'commitActivation').mockImplementation((input) => {
    const pending = commitActivation(input);
    if (input.operation === 'releaseActivation') {
      renewals.push(authority.renewActivation({ leaseDurationMs: 60_000 }));
    }
    return pending;
  });
  await operate(session, hooks, 'a');
  await authority.renewActivation({ leaseDurationMs: 60_000 });
  await hooks.close();
  // The renewal fired while the release was mid-flight is dropped inside the
  // serial queue, resolving to no renewal at all.
  expect(renewals.length).toBeGreaterThan(0);
  for (const renewal of renewals) {
    await expect(renewal).resolves.toBeUndefined();
  }
  const changes = authority
    .eventsInSequenceRange(1, authority.committedSequence)
    .filter((event) => event.kind === 'activation.changed');
  // The install-time renewal commits; the late one is dropped inside the
  // serial queue rather than reviving the released activation — a renewal
  // must never record an 'active' phase after the 'released' it outlived.
  expect(changes.some((event) => event.payload['renewalSeq'] === 1)).toBe(true);
  expect(
    changes.some(
      (event, index) =>
        event.payload['renewalSeq'] !== undefined &&
        changes[index - 1].payload['phase'] === 'released' &&
        changes[index - 1].payload['activationId'] ===
          event.payload['activationId'],
    ),
  ).toBe(false);
  expect(released()).toEqual([hooks.broker.runtimeSessionId]);
});

it.each([
  ['released before another worker loads', true, false],
  ['still open when the same worker installs', false, true],
  ['released before the same worker loads again', true, true],
])(
  'still releases a load that follows an unrestored Hook operation activation (%s)',
  async (_, releasedFirst, sameWorker) => {
    await hooks.ensureReady();
    await session.replaceActivation({
      type: 'hook_operation',
      operationId: 'lost',
      occurrenceId: 'lost',
    });
    if (releasedFirst) await session.releaseActivation();
    let crashed: HostedHookSession;
    if (sameWorker) {
      const activation = await session.authority.installActivation({
        activationId: randomUUID(),
        workerId: 'worker',
        leaseDurationMs: 60_000,
      });
      crashed = new HostedHookSession(options, { ...session, activation }, pin);
    } else {
      await reopenSession();
      crashed = new HostedHookSession(options, session, pin);
    }
    await crashed.acquire();
    await reopenSession();
    const replacement = new HostedHookSession(options, session, pin);
    vi.mocked(HostedWorkspaceBroker.prototype.release).mockClear();
    await replacement.acquire();
    expect(released()).toEqual([
      hooks.broker.runtimeSessionId,
      crashed.broker.runtimeSessionId,
    ]);
  },
);

it('shares one acquisition between parallel callers', async () => {
  await hooks.ensureReady();
  await reopenSession();
  const replacement = new HostedHookSession(options, session, pin);
  const acquire = vi.mocked(HostedWorkspaceBroker.prototype.acquire);
  vi.mocked(HostedWorkspaceBroker.prototype.release).mockClear();
  acquire.mockClear();
  await Promise.all([replacement.acquire(), replacement.acquire()]);
  expect(released()).toEqual([hooks.broker.runtimeSessionId]);
  expect(acquire).toHaveBeenCalledOnce();
});

it('leaves a shared MCP broker for its owner to release', async () => {
  const shared = new HostedWorkspaceBroker(
    options,
    session.authority.sessionHeader.sessionKey,
    'mcp-shared',
  );
  const linked = new HostedHookSession(options, session, pin, shared);
  await linked.ensureReady();
  const release = vi.spyOn(HostedWorkspaceBroker.prototype, 'release');
  release.mockClear();
  await linked.close();
  expect(release).not.toHaveBeenCalled();
});

it('names a hold-fenced recovered owner on close in the shared-broker shape', async () => {
  // An acknowledged async Hook on an earlier owner: its occurrence marker
  // settles at admission, so the pending gate never counts it, but its child
  // keeps running at the Runtime — a record a restored Session's close
  // reconciles through a recovered broker.
  catalog = { ...catalog, hooks: [{ ...catalog.hooks[0], async: true }] };
  const control = vi.spyOn(HostedWorkspaceBroker.prototype, 'hookControl');
  const originalControl = control.getMockImplementation()!;
  control.mockImplementation(async function (
    this: HostedWorkspaceBroker,
    operation,
  ) {
    if (operation.kind === 'hook-execute') {
      requests.push(operation);
      const running: ManagedHookOperationView = {
        operationId: operation.operationId,
        state: 'running',
      };
      replies.set(operation.operationId, running);
      return running;
    }
    return originalControl.call(this, operation);
  });
  await hooks.fire(HookEventName.PreToolUse, 'async-a', {}, signal());
  const ownerA = hooks.broker.runtimeSessionId;
  const executed = () =>
    requests.filter((request) => request.kind === 'hook-execute');
  const childA = executed()[0]!.operationId;
  // A second load activation owns the next record: a fence the pending gate
  // counts, still on its own earlier owner.
  await reopenSession();
  const second = new HostedHookSession(options, session, pin);
  control.mockImplementation(async function (
    this: HostedWorkspaceBroker,
    operation,
  ) {
    if (operation.kind === 'hook-execute') {
      requests.push(operation);
      return {
        operationId: operation.operationId,
        state: 'settled',
        error: { code: 'managed_hook_module_evaluation_timeout' },
      };
    }
    return originalControl.call(this, operation);
  });
  await expect(
    second.fire(HookEventName.PreToolUse, 'call-b', {}, signal()),
  ).rejects.toBeInstanceOf(HostedHookRecoveryRequiredError);
  const ownerB = second.broker.runtimeSessionId;
  const childB = executed().at(-1)!.operationId;
  expect(ownerB).not.toBe(ownerA);
  // The shared-broker shape: the Hook session never releases the MCP broker,
  // so the recovered earlier owners its records name are the only releases
  // close() performs — and they need the same refusal handling.
  const shared = new HostedWorkspaceBroker(
    options,
    session.authority.sessionHeader.sessionKey,
    'mcp-shared',
  );
  const linked = new HostedHookSession(options, session, pin, shared);
  // Both records settle when close()'s drain polls them…
  for (const id of [childA, childB])
    replies.set(id, {
      operationId: id,
      state: 'settled',
      result: { success: true, outcome: 'success', duration: 0 },
    });
  // …but the first recovered owner's release is hold-fenced.
  const release = vi.spyOn(HostedWorkspaceBroker.prototype, 'release');
  release.mockClear();
  release.mockImplementation(async function (this: HostedWorkspaceBroker) {
    if (this.runtimeSessionId === ownerA)
      throw new HostedWorkspaceBrokerRejection(
        409,
        'managed_runtime_owner_hold_pending',
      );
  });
  vi.spyOn(stdio, 'writeStderrLineSafe').mockImplementation(() => {});
  await expect(linked.close()).rejects.toBeInstanceOf(
    HostedHookRecoveryRequiredError,
  );
  // The fence was absorbed and named — not leaked as a raw Broker refusal —
  // the owner behind it in the map was still released, the recorded fence
  // was retried once before close named it, and the shared MCP broker was
  // not touched.
  expect(released()).toEqual([ownerA, ownerB, ownerA]);
  // Settle confirmation for the abandoned child's detached poll loop: its
  // writer is gone, so completion shows as the poll count freezing.
  const statusPolls = () =>
    requests.filter((request) => request.kind === 'hook-status').length;
  await delay(250);
  const stopped = statusPolls();
  await delay(250);
  expect(statusPolls()).toBe(stopped);
  // The 503 invited a DELETE retry: once the Runtime hold clears, that retry
  // must re-attempt the recorded fence. The first close cleared the
  // recovered-broker map, so without the fence retry the second close throws
  // again off an empty map without attempting any release.
  release.mockResolvedValue();
  await linked.close();
  expect(released()).toEqual([ownerA]);
});

it('requires increasing revisions within each catalog namespace', async () => {
  await hooks.ensureReady();
  await expect(hooks.configure('duplicate', pin, 1)).rejects.toThrow(
    'must advance',
  );
  const next = { ...pin, catalogRevision: 2, definitionDigest: 'b'.repeat(64) };
  catalog = { ...catalog, ...next };
  await hooks.configure('next', next, 1);
  await expect(hooks.configure('rollback', pin, 2)).rejects.toThrow(
    'must advance',
  );
  const other = { ...pin, catalogId: 'other' };
  catalog = { ...catalog, ...other };
  await hooks.configure('other', other, 2);
  expect(hooks.getCatalog()).toMatchObject(other);
  await expect(hooks.configure('reuse-old-namespace', next, 3)).rejects.toThrow(
    'must advance',
  );
});

it('restores prompt execution requirements from the original plan after catalog replacement', async () => {
  catalog = {
    ...catalog,
    hooks: [
      {
        ...catalog.hooks[0],
        config: { type: HookType.Prompt, prompt: 'check' },
      },
    ],
  };
  const runner = vi
    .fn<import('./hosted-hook-session.js').HostedPromptHookRunner>()
    .mockRejectedValue(new Error('model owner lost'));
  await expect(
    hooks.fire(
      HookEventName.PreToolUse,
      'original-plan',
      { tool_name: 'read_file' },
      signal(),
      runner,
    ),
  ).rejects.toThrow('model owner lost');
  catalog = { ...catalog, catalogRevision: 2, hooks: [] };
  await hooks.configure('replacement', { ...pin, catalogRevision: 2 }, 1);
  expect(
    await hooks.needsPromptRunner(HookEventName.PreToolUse, 'original-plan'),
  ).toBe(true);
  expect(
    await hooks.needsPromptRunner(HookEventName.PreToolUse, 'new-plan'),
  ).toBe(false);
});

it('preserves the original Session message snapshot when a function occurrence is replayed', async () => {
  catalog = {
    ...catalog,
    hooks: [{ ...catalog.hooks[0], config: { type: HookType.Function } }],
  };
  const user = {
    uuid: randomUUID(),
    parentUuid: null,
    sessionId: session.authority.sessionHeader.sessionKey.sessionId,
    timestamp: new Date().toISOString(),
    type: 'user' as const,
    cwd: root,
    version: 'test',
    message: { role: 'user' as const, parts: [{ text: 'original context' }] },
  };
  await session.sink.write(user);
  await hooks.fire(HookEventName.PreToolUse, 'call-1', {}, signal());
  const dispatched = requests.find(
    (request) => request.kind === 'hook-execute',
  );
  expect(dispatched?.input).toMatchObject({ messages: [user.message] });
  await session.sink.write({
    ...user,
    uuid: randomUUID(),
    parentUuid: user.uuid,
    message: { role: 'user', parts: [{ text: 'later context' }] },
  });
  const restored = new HostedHookSession(options, session, pin);
  await restored.fire(HookEventName.PreToolUse, 'call-1', {}, signal());
  expect(
    requests.filter((request) => request.kind === 'hook-execute'),
  ).toHaveLength(1);
});

it('counts saved Stop continuations for their originating prompt after Session reopen', async () => {
  catalog = {
    ...catalog,
    hooks: [{ ...catalog.hooks[0], eventName: HookEventName.Stop }],
  };
  expect(await hooks.getStopContinuationOccurrences('prompt-1')).toEqual(
    new Set(),
  );
  const feedback = {
    hookSpecificOutput: {
      hookEventName: HookEventName.Stop,
      additionalContext: 'Run the tests.',
    },
  };
  const outcomes: Array<[string, ManagedHookResult['output']]> = [
    ['prompt-1', { decision: 'block', reason: 'Continue work.' }],
    ['prompt-1', feedback],
    ['prompt-2', { ...feedback, continue: false }],
  ];
  const guidanceId = randomUUID();
  for (const [index, [promptId, output]] of outcomes.entries()) {
    if (index === 1) {
      await session.sink.write({
        uuid: guidanceId,
        parentUuid: null,
        sessionId: session.authority.sessionHeader.sessionKey.sessionId,
        timestamp: new Date().toISOString(),
        type: 'user',
        subtype: 'mid_turn_user_message',
        daemonPromptId: promptId,
        cwd: root,
        version: 'test',
        message: { role: 'user', parts: [{ text: 'Follow-up guidance.' }] },
      });
    }
    execute = async () => ({
      success: true,
      outcome: 'success',
      duration: 0,
      output,
    });
    await hooks.fire(
      HookEventName.Stop,
      `stop-${index + 1}`,
      { prompt_id: promptId, stop_hook_active: false },
      signal(),
    );
  }

  await reopenSession();
  const restored = new HostedHookSession(options, session, pin);
  expect(await restored.getStopContinuationOccurrences('prompt-1')).toEqual(
    new Set([
      hostedHookOccurrenceId(HookEventName.Stop, 'stop-1'),
      hostedHookOccurrenceId(HookEventName.Stop, 'stop-2'),
    ]),
  );
  expect(await restored.getStopContinuationOccurrences('prompt-2')).toEqual(
    new Set(),
  );
  expect(
    await restored.getStopContinuationOccurrences('prompt-1', guidanceId),
  ).toEqual(new Set([hostedHookOccurrenceId(HookEventName.Stop, 'stop-2')]));
});

it('restores a legacy command exit 2 from a saved Stop result without dispatching it again', async () => {
  catalog = {
    ...catalog,
    hooks: [{ ...catalog.hooks[0], eventName: HookEventName.Stop }],
  };
  const output = { continue: false, stopReason: 'Retry the checks.' };
  const fields = { prompt_id: 'prompt-1', stop_hook_active: false };
  execute = async () => ({
    success: false,
    outcome: 'blocking',
    duration: 1,
    stderr: JSON.stringify(output),
    output,
  });
  const publish = session.resources.publish.bind(session.resources);
  const legacyMarker = vi
    .spyOn(session.resources, 'publish')
    .mockImplementation((kind, bytes) => {
      if (kind === 'managed-hook-result') {
        const saved = JSON.parse(Buffer.from(bytes).toString()) as {
          outcome?: string;
        };
        if (saved.outcome === undefined) {
          return publish(kind, Buffer.from(JSON.stringify({ output })));
        }
      }
      return publish(kind, bytes);
    });
  await hooks.fire(HookEventName.Stop, 'stop-1', fields, signal());
  legacyMarker.mockRestore();
  execute = async () => ({ success: true, outcome: 'success', duration: 1 });
  await hooks.fire(
    HookEventName.Stop,
    'stop-2',
    { ...fields, stop_hook_active: true },
    signal(),
  );

  await reopenSession();
  const restored = new HostedHookSession(options, session, pin);
  const continuations =
    await restored.getStopContinuationOccurrences('prompt-1');
  expect(continuations).toEqual(
    new Set([hostedHookOccurrenceId(HookEventName.Stop, 'stop-1')]),
  );
  expect(await restored.getStopContinuationOccurrences('prompt-2')).toEqual(
    new Set(),
  );
  await expect(
    restored.fire(HookEventName.Stop, 'stop-1', fields, signal()),
  ).resolves.toMatchObject({ ...output, decision: 'deny' });
  await expect(
    restored.fire(
      HookEventName.Stop,
      'stop-2',
      { ...fields, stop_hook_active: continuations.size > 0 },
      signal(),
    ),
  ).resolves.toBeUndefined();
  expect(
    requests.filter((request) => request.kind === 'hook-execute'),
  ).toHaveLength(2);
});

it.each(['status', 'fire'] as const)(
  'restores a legacy command exit 2 from a saved Stop child via %s',
  async (recovery) => {
    catalog = {
      ...catalog,
      hooks: [{ ...catalog.hooks[0], eventName: HookEventName.Stop }],
    };
    const output = { continue: false, stopReason: 'Retry the checks.' };
    const fields = { prompt_id: 'prompt-1', stop_hook_active: false };
    execute = async () => ({
      success: false,
      outcome: 'blocking',
      duration: 1,
      stderr: JSON.stringify(output),
      output,
    });
    const lost = loseFinalMarkerWrite();
    await expect(
      hooks.fire(HookEventName.Stop, 'stop-1', fields, signal()),
    ).rejects.toThrow('lost final marker write');
    lost.mockRestore();

    await reopenSession();
    const restored = new HostedHookSession(options, session, pin);
    if (recovery === 'status') await restored.status('stop-1');

    await expect(
      restored.fire(HookEventName.Stop, 'stop-1', fields, signal()),
    ).resolves.toMatchObject({ ...output, decision: 'deny' });
    expect(await restored.getStopContinuationOccurrences('prompt-1')).toEqual(
      new Set([hostedHookOccurrenceId(HookEventName.Stop, 'stop-1')]),
    );
    expect(
      requests.filter((request) => request.kind === 'hook-execute'),
    ).toHaveLength(1);
  },
);

it.each(['status', 'fire'] as const)(
  'keeps a late async Stop receipt out of the recovered decision via %s',
  async (recovery) => {
    catalog = {
      ...catalog,
      hooks: [
        { ...catalog.hooks[0], eventName: HookEventName.Stop, async: true },
      ],
    };
    const control = vi.mocked(HostedWorkspaceBroker.prototype.hookControl);
    const originalControl = control.getMockImplementation()!;
    control.mockImplementation(async function (
      this: HostedWorkspaceBroker,
      operation,
    ) {
      if (operation.kind === 'hook-execute') {
        requests.push(operation);
        return { operationId: operation.operationId, state: 'running' };
      }
      return originalControl.call(this, operation);
    });
    const fields = { prompt_id: 'prompt-1', stop_hook_active: false };
    const lost = loseFinalMarkerWrite();
    await expect(
      hooks.fire(HookEventName.Stop, 'stop-1', fields, signal()),
    ).rejects.toThrow('lost final marker write');
    lost.mockRestore();

    const dispatch = requests.find(
      (request) => request.kind === 'hook-execute',
    )!;
    const result: ManagedHookResult = {
      success: false,
      outcome: 'blocking',
      duration: 1,
      output: { decision: 'deny' },
    };
    replies.set(dispatch.operationId, {
      operationId: dispatch.operationId,
      state: 'settled',
      result,
    });
    const childRecord = () =>
      session.authority.extensionRecord('hook_execution', dispatch.operationId);
    await vi.waitFor(
      () => expect(childRecord()?.run.execution).toBe('settled'),
      { timeout: isSlowTestHost() ? 30_000 : 1_000 },
    );
    const resultRef = parseHookExecution(childRecord()!.record).resultRef!;

    await reopenSession();
    const restored = new HostedHookSession(options, session, pin);
    if (recovery === 'status') await restored.status('stop-1');
    await expect(
      restored.fire(HookEventName.Stop, 'stop-1', fields, signal()),
    ).resolves.toBeUndefined();
    expect(await restored.getStopContinuationOccurrences('prompt-1')).toEqual(
      new Set(),
    );
    expect(parseHookExecution(childRecord()!.record).resultRef).toEqual(
      resultRef,
    );
    expect(
      JSON.parse((await session.resources.read(resultRef)).toString()),
    ).toEqual(result);
    expect(
      requests.filter((request) => request.kind === 'hook-execute'),
    ).toHaveLength(1);
  },
);

it('reads each saved Stop plan once however many turns check it', async () => {
  catalog = {
    ...catalog,
    hooks: [{ ...catalog.hooks[0], eventName: HookEventName.Stop }],
  };
  for (let turn = 0; turn < 12; turn++)
    await hooks.fire(
      HookEventName.Stop,
      `stop-${turn}`,
      { prompt_id: `prompt-${turn}` },
      signal(),
    );
  const read = vi.spyOn(session.resources, 'read');
  const plans = () =>
    read.mock.calls.filter(([ref]) => ref.kind === 'managed-hook-plan').length;
  for (let turn = 12; turn < 20; turn++)
    expect(
      await hooks.getStopContinuationOccurrences(`prompt-${turn}`),
    ).toEqual(new Set());
  expect(plans()).toBe(12);
  // A replacement Harness reads them once again, then not per turn.
  const restored = new HostedHookSession(options, session, pin);
  for (let turn = 0; turn < 3; turn++)
    expect(await restored.getStopContinuationOccurrences('prompt-new')).toEqual(
      new Set(),
    );
  expect(plans()).toBe(24);
});

it(
  'drains a long settled history without rescanning it per occurrence',
  // 30 serialized fires each poll the Broker on a 100 ms tick and re-read a
  // growing journal; a contended CI runner needs well over the 60 s default.
  { timeout: 180_000 },
  async () => {
    catalog = {
      ...catalog,
      hooks: [{ ...catalog.hooks[0], eventName: HookEventName.Notification }],
    };
    for (let index = 0; index < 30; index++)
      await hooks.fire(
        HookEventName.Notification,
        `notification-${index}`,
        { message: `${index}` },
        signal(),
      );
    const scans = vi.spyOn(session.authority, 'extensionRecordsInDomain');
    const commits = vi.spyOn(session.authority, 'commitExtensionRecord');
    await hooks.drain();
    expect(commits).not.toHaveBeenCalled();
    // A fixed number of passes over the history, not one per occurrence.
    expect(scans.mock.calls.length).toBeLessThanOrEqual(3);
  },
);

it('settles an occurrence whose children were committed after an earlier status check', async () => {
  await hooks.fire(HookEventName.PreToolUse, 'call-1', {}, signal());
  // A replacement Harness checks one occurrence before another commits.
  const replacement = new HostedHookSession(options, session, pin);
  expect((await replacement.status('call-1')).resultRef).not.toBeNull();
  execute = async () => {
    throw new Error('lost reply');
  };
  await expect(
    hooks.fire(HookEventName.PreToolUse, 'call-2', {}, signal()),
  ).rejects.toBeInstanceOf(HostedHookRecoveryRequiredError);
  const child = requests.filter(
    (request) => request.kind === 'hook-execute',
  )[1]!;
  replies.set(child.operationId, {
    operationId: child.operationId,
    state: 'settled',
    result: { success: true, outcome: 'success', duration: 0 },
  });
  // Its status reads the new child's reply, so the occurrence settles.
  expect((await replacement.status('call-2')).resultRef).not.toBeNull();
});

it.each([false, true])(
  'preserves a large Session context within individual resource limits (function Hook: %s)',
  async (hasFunction) => {
    catalog = {
      ...catalog,
      hooks: hasFunction
        ? [{ ...catalog.hooks[0], config: { type: HookType.Function } }]
        : [],
    };
    const messages = Array.from({ length: 4 }, (_, index) => ({
      role: 'user',
      parts: [{ text: `${index}:` + '会话上下文'.repeat(3000) }],
    }));
    hooks.setMessagesProvider(() => messages);
    const publish = session.resources.publish.bind(session.resources);
    const resourceSizes: number[] = [];
    vi.spyOn(session.resources, 'publish').mockImplementation(
      async (kind, bytes) => {
        expect(bytes.length).toBeLessThanOrEqual(64 * 1024);
        resourceSizes.push(bytes.length);
        return publish(kind, bytes);
      },
    );
    await hooks.fire(HookEventName.PreToolUse, 'large-context', {}, signal());
    const dispatched = requests.filter(
      (request) => request.kind === 'hook-execute',
    );
    expect(dispatched).toHaveLength(hasFunction ? 1 : 0);
    if (hasFunction) expect(dispatched[0].input).toMatchObject({ messages });
    else expect(resourceSizes.every((size) => size < 4096)).toBe(true);
    const restored = new HostedHookSession(options, session, pin);
    await restored.fire(
      HookEventName.PreToolUse,
      'large-context',
      {},
      signal(),
    );
    expect(
      requests.filter((request) => request.kind === 'hook-execute'),
    ).toHaveLength(hasFunction ? 1 : 0);
  },
);

it.each([8 * 1024 * 1024 - 256, 8 * 1024 * 1024 + 1])(
  'durably refuses a %s-byte snapshot before publishing its transaction',
  async (length) => {
    catalog = {
      ...catalog,
      hooks: [{ ...catalog.hooks[0], config: { type: HookType.Function } }],
    };
    hooks.setMessagesProvider(() => [{ text: 'x'.repeat(length) }]);
    const publish = vi.spyOn(session.resources, 'publish');
    const output = await hooks.fire(
      HookEventName.PreToolUse,
      'oversized',
      {},
      signal(),
    );
    expect(output?.decision).toBe('block');
    expect(output?.reason).toContain('8 MiB');
    expect(
      requests.filter((request) => request.kind === 'hook-execute'),
    ).toHaveLength(0);
    expect(
      session.authority.extensionRecordsInDomain('hook_execution'),
    ).toHaveLength(1);
    expect(
      publish.mock.calls.some(([kind]) => kind === 'managed-hook-message-part'),
    ).toBe(false);
    expect((await hooks.status('oversized')).run.state).toBe('settled');
    expect(hooks.hasPendingOperations).toBe(false);
    const restored = new HostedHookSession(options, session, pin);
    expect(
      await restored.fire(HookEventName.PreToolUse, 'oversized', {}, signal()),
    ).toEqual(output);
  },
);

it.each([false, true])(
  'settles a real oversized Hook result with the saved fail policy (closed: %s)',
  async (failClosed) => {
    const key = session.authority.sessionHeader.sessionKey;
    const modulePath = path.join(root, 'oversized-handler.mjs');
    const counter = path.join(root, 'oversized-counter');
    await writeFile(
      modulePath,
      `import {appendFileSync} from 'node:fs';
      export const handler = {handlerRevision: 1, callback: async () => {
        appendFileSync(${JSON.stringify(counter)}, 'x');
        return {systemMessage: 'x'.repeat(70 * 1024)};
      }};`,
    );
    const runtime = new ManagedHookRuntime(
      { ...key, workspaceGeneration: '1' },
      async () => root,
      {
        version: 1,
        catalogs: [
          {
            ...pin,
            tenantId: key.tenantId,
            workspaceId: key.workspaceId,
            hooks: [
              {
                ...catalog.hooks[0],
                failClosed,
                config: { type: HookType.Function, timeout: 1000 },
                handler: {
                  handlerId: 'large',
                  handlerRevision: 1,
                  modulePath,
                  exportName: 'handler',
                },
              },
            ],
          },
        ],
      },
    );
    vi.spyOn(HostedWorkspaceBroker.prototype, 'hookControl').mockImplementation(
      function (this: HostedWorkspaceBroker, operation) {
        return runtime.control(this.runtimeSessionId, operation);
      },
    );
    try {
      const output = await hooks.fire(
        HookEventName.PreToolUse,
        'large-output',
        {},
        signal(),
      );
      expect(output?.decision).toBe(failClosed ? 'block' : undefined);
      expect(hooks.hasPendingOperations).toBe(false);
      expect((await hooks.status('large-output')).run.state).toBe('settled');
      expect(runtime.hasHolds(hooks.broker.runtimeSessionId)).toBe(false);
      const restored = new HostedHookSession(options, session, pin);
      expect(
        await restored.fire(
          HookEventName.PreToolUse,
          'large-output',
          {},
          signal(),
        ),
      ).toEqual(output);
      expect(restored.hasPendingOperations).toBe(false);
      expect(await readFile(counter, 'utf8')).toBe('x');
    } finally {
      await runtime.close();
    }
  },
);

it.each([
  [HookEventName.PreToolUse, false],
  [HookEventName.PermissionRequest, false],
  [HookEventName.PreToolUse, true],
  [HookEventName.PermissionRequest, true],
  [HookEventName.Stop, true],
] as const)(
  'persists a hard capacity refusal for fail-open %s Hooks across reconstruction (async: %s)',
  async (eventName, async) => {
    catalog = {
      ...catalog,
      hooks: [{ ...catalog.hooks[0], eventName, async, failClosed: false }],
    };
    execute = async () => ({
      success: false,
      outcome: 'blocking',
      duration: 0,
      output: {
        continue: false,
        decision: 'block',
        reason: 'Managed Hook receipt capacity is exhausted.',
        ...(eventName === HookEventName.PermissionRequest
          ? {
              hookSpecificOutput: {
                decision: { behavior: 'deny', interrupt: true },
              },
            }
          : {}),
      },
    });
    const output = await hooks.fire(eventName, 'full', {}, signal());
    if (eventName === HookEventName.PermissionRequest)
      expect(output?.hookSpecificOutput?.['decision']).toMatchObject({
        behavior: 'deny',
        interrupt: true,
      });
    else expect(output?.decision).toBe('block');
    expect(hooks.hasPendingOperations).toBe(false);
    expect((await hooks.status('full')).resultRef).not.toBeNull();
    const replacement = new HostedHookSession(options, session, pin);
    expect(await replacement.fire(eventName, 'full', {}, signal())).toEqual(
      output,
    );
    expect(
      requests.filter((request) => request.kind === 'hook-execute'),
    ).toHaveLength(1);
  },
);

it('keeps a fail-closed async Stop quota refusal when rebuilding the result', async () => {
  catalog = {
    ...catalog,
    hooks: [
      { ...catalog.hooks[0], eventName: HookEventName.Stop, async: true },
    ],
  };
  execute = async () => ({
    success: false,
    outcome: 'non_blocking_error',
    duration: 0,
    error: 'Managed hook execution quota exceeded before dispatch.',
  });
  const fields = { prompt_id: 'prompt-1', stop_hook_active: false };
  const lost = loseFinalMarkerWrite();
  await expect(
    hooks.fire(HookEventName.Stop, 'stop-1', fields, signal()),
  ).rejects.toThrow('lost final marker write');
  lost.mockRestore();

  await reopenSession();
  const restored = new HostedHookSession(options, session, pin);
  await restored.status('stop-1');
  await expect(
    restored.fire(HookEventName.Stop, 'stop-1', fields, signal()),
  ).resolves.toMatchObject({
    decision: 'block',
    reason: 'Hook evaluation failed.',
  });
  expect(await restored.getStopContinuationOccurrences('prompt-1')).toEqual(
    new Set([hostedHookOccurrenceId(HookEventName.Stop, 'stop-1')]),
  );
  expect(
    requests.filter((request) => request.kind === 'hook-execute'),
  ).toHaveLength(1);
});

it.each([false, true])(
  'settles parallel quota refusals after a lost reply using the saved fail policy (closed: %s)',
  async (failClosed) => {
    const key = session.authority.sessionHeader.sessionKey;
    let release!: () => void;
    const pending = new Promise<void>((resolve) => (release = resolve));
    const execute = vi
      .spyOn(HttpHookRunner.prototype, 'execute')
      .mockImplementation(async () => {
        await pending;
        return {
          hookConfig: { type: HookType.Http, url: 'https://example.com/hook' },
          eventName: HookEventName.PreToolUse,
          success: true,
          outcome: 'success',
          httpRequestState: 'response_received',
          duration: 1,
        };
      });
    const runtime = new ManagedHookRuntime(
      { ...key, workspaceGeneration: '1' },
      async () => root,
      {
        version: 1,
        catalogs: [
          {
            ...pin,
            tenantId: key.tenantId,
            workspaceId: key.workspaceId,
            hooks: Array.from({ length: 17 }, (_, index) => ({
              hookId: `hook-${index}`,
              eventName: HookEventName.PreToolUse,
              sequential: false,
              async: false,
              onceKey: null,
              failClosed,
              config: {
                type: HookType.Http,
                url: `https://example.com/hook-${index}`,
              },
            })),
          },
        ],
      },
    );
    let lostReplies = 0;
    vi.spyOn(HostedWorkspaceBroker.prototype, 'hookControl').mockImplementation(
      async function (this: HostedWorkspaceBroker, operation) {
        const view = await runtime.control(this.runtimeSessionId, operation);
        if (
          operation.kind === 'hook-execute' &&
          view.result?.success === false
        ) {
          release();
          if (lostReplies++ === 0) throw new Error('lost quota receipt');
        }
        return view;
      },
    );
    try {
      const output = await hooks.fire(
        HookEventName.PreToolUse,
        'quota',
        {},
        signal(),
      );
      expect(output?.decision).toBe(failClosed ? 'block' : undefined);
      expect(lostReplies).toBe(1);
      expect(hooks.hasPendingOperations).toBe(false);
      expect((await hooks.status('quota')).run.state).toBe('settled');
      expect(execute).toHaveBeenCalledTimes(16);
      expect(runtime.hasHolds(hooks.broker.runtimeSessionId)).toBe(false);
      const restored = new HostedHookSession(options, session, pin);
      expect(
        await restored.fire(HookEventName.PreToolUse, 'quota', {}, signal()),
      ).toEqual(output);
      expect(execute).toHaveBeenCalledTimes(16);
      await restored.fire(HookEventName.PreToolUse, 'next', {}, signal());
      expect(restored.hasPendingOperations).toBe(false);
      expect(execute).toHaveBeenCalledTimes(33);
    } finally {
      release();
      await runtime.close();
    }
  },
);

function enforceHostedResourceLimit() {
  const remote = createHttpManagedSessionStores({
    baseUrl: options.baseUrl,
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
}

it.each(['input', 'plan'] as const)(
  'durably refuses an oversized initial %s without dispatch or once consumption',
  async (limit) => {
    enforceHostedResourceLimit();
    const original = catalog.hooks[0];
    catalog = {
      ...catalog,
      hooks: [
        {
          ...original,
          onceKey: 'available',
          config:
            limit === 'plan'
              ? { type: HookType.Prompt, prompt: 'x'.repeat(61 * 1024) }
              : original.config,
        },
      ],
    };
    const fields = {
      tool_name: 'write_file',
      tool_input: {
        text: 'x'.repeat(limit === 'input' ? 8 * 1024 * 1024 : 1024),
        file: 'a',
      },
    };
    const publish = vi
      .mocked(session.resources.publish)
      .getMockImplementation()!;
    let failResult = true;
    vi.spyOn(session.resources, 'publish').mockImplementation(
      async (kind, bytes) => {
        if (kind === 'managed-hook-result' && failResult) {
          failResult = false;
          throw new Error('lost marker result');
        }
        return publish(kind, bytes);
      },
    );
    await expect(
      hooks.fire(HookEventName.PreToolUse, 'large-plan', fields, signal()),
    ).rejects.toThrow('lost marker result');
    const restored = new HostedHookSession(options, session, pin);
    expect((await restored.status('large-plan')).run.state).toBe('settled');
    const output = await restored.fire(
      HookEventName.PreToolUse,
      'large-plan',
      {
        tool_input: { file: 'a', text: fields.tool_input.text },
        tool_name: fields.tool_name,
      },
      signal(),
    );
    expect(output).toMatchObject({ continue: false, decision: 'block' });
    expect(restored.hasPendingOperations).toBe(false);
    await expect(
      restored.fire(
        HookEventName.PreToolUse,
        'large-plan',
        {
          ...fields,
          tool_input: { ...fields.tool_input, file: 'changed' },
        },
        signal(),
      ),
    ).rejects.toThrow('input conflict');
    expect(
      requests.filter((request) => request.kind === 'hook-execute'),
    ).toHaveLength(0);
    expect(
      session.authority
        .extensionRecordsInDomain('hook_execution')
        .map((entry) => parseHookExecution(entry.record).onceKey),
    ).toEqual([null]);
    catalog = {
      ...catalog,
      catalogRevision: 2,
      hooks: [{ ...original, onceKey: 'available' }],
    };
    await restored.configure('small-plan', { ...pin, catalogRevision: 2 }, 1);
    await restored.fire(HookEventName.PreToolUse, 'next', {}, signal());
    expect(
      requests.filter((request) => request.kind === 'hook-execute'),
    ).toHaveLength(1);
  },
);

it('preserves a multilingual Skill PostToolUse Hook input larger than 60 KiB across durable recovery', async () => {
  enforceHostedResourceLimit();
  catalog = {
    ...catalog,
    hooks: [
      {
        ...catalog.hooks[0],
        eventName: HookEventName.PostToolUse,
      },
    ],
  };
  const skillBody = '技能说明 / Skill guide\n'.repeat(3000);
  expect(Buffer.byteLength(skillBody, 'utf8')).toBeGreaterThan(64 * 1024);
  const fields = {
    tool_name: 'skill',
    tool_input: { skill: 'large-multilingual-skill' },
    tool_response: { output: skillBody },
  };
  const output = await hooks.fire(
    HookEventName.PostToolUse,
    'large-skill-input',
    fields,
    signal(),
  );
  expect(output?.decision).not.toBe('block');
  expect(output?.continue).not.toBe(false);
  const dispatched = requests.filter(
    (request) => request.kind === 'hook-execute',
  );
  expect(dispatched).toHaveLength(1);
  expect(dispatched[0].input).toMatchObject({
    tool_name: 'skill',
    tool_response: { output: skillBody },
  });
  const restored = new HostedHookSession(options, session, pin);
  expect((await restored.status('large-skill-input')).run.state).toBe(
    'settled',
  );
  expect(
    await restored.fire(
      HookEventName.PostToolUse,
      'large-skill-input',
      fields,
      signal(),
    ),
  ).toEqual(output);
  expect(
    requests.filter((request) => request.kind === 'hook-execute'),
  ).toHaveLength(1);
});

it.each([false, true])(
  'chunks > 60 KiB Hook inputs within the 8 MiB budget and reuses the input ref (matching hooks: %s)',
  async (hasHooks) => {
    enforceHostedResourceLimit();
    const original = catalog.hooks[0];
    catalog = {
      ...catalog,
      hooks: hasHooks
        ? [
            {
              ...original,
              hookId: 'cmd',
              eventName: HookEventName.PostToolUse,
            },
            {
              ...original,
              hookId: 'prompt-hook',
              eventName: HookEventName.PostToolUse,
              config: { type: HookType.Prompt, prompt: 'check skill' },
            },
            {
              ...original,
              hookId: 'fn',
              eventName: HookEventName.PostToolUse,
              config: { type: HookType.Function },
            },
          ]
        : [],
    };
    hooks.setMessagesProvider(() => [{ role: 'user', content: 'hi' }]);
    const skillBody = `中文Skill正文 ${'混合内容-abc-'.repeat(4500)}`;
    expect(Buffer.byteLength(skillBody)).toBeGreaterThan(64 * 1024);
    const fields = {
      tool_name: 'skill',
      tool_input: { skill: 'large-skill' },
      tool_use_id: 'call-large-skill',
      tool_response: { output: skillBody },
      prompt_id: 'prompt-1',
    };
    const promptInputs: unknown[] = [];
    const output = await hooks.fire(
      HookEventName.PostToolUse,
      'large-skill-call',
      fields,
      signal(),
      async (_config, _event, hookInput) => {
        promptInputs.push(hookInput);
        return {
          hookConfig: { type: HookType.Prompt, prompt: 'check skill' },
          eventName: HookEventName.PostToolUse,
          success: true,
          outcome: 'success',
          duration: 1,
        };
      },
    );
    if (hasHooks) expect(output?.continue).not.toBe(false);
    else expect(output).toBeUndefined();
    const marker = parseHookExecution(
      session.authority.extensionRecord(
        'hook_execution',
        hostedHookOccurrenceId(HookEventName.PostToolUse, 'large-skill-call'),
      )!.record,
    );
    expect(marker.inputRef.kind).toBe('managed-hook-input-chunks');
    const savedPlan = JSON.parse(
      (await session.resources.read(marker.planRef)).toString('utf8'),
    ) as { input?: unknown; inputRef?: unknown; refusedInputDigest?: unknown };
    expect(savedPlan.input).toBeUndefined();
    expect(savedPlan.refusedInputDigest).toBeUndefined();
    expect(savedPlan.inputRef).toEqual(marker.inputRef);
    const execRequests = requests.filter(
      (request) => request.kind === 'hook-execute',
    );
    expect(execRequests).toHaveLength(hasHooks ? 2 : 0);
    if (hasHooks) {
      for (const req of execRequests) {
        expect(
          (req.input as unknown as Record<string, unknown>)['tool_response'],
        ).toEqual({ output: skillBody });
      }
      expect(promptInputs).toHaveLength(1);
      expect(
        (promptInputs[0] as Record<string, unknown>)['tool_response'],
      ).toEqual({ output: skillBody });
      const children = session.authority
        .extensionRecordsInDomain('hook_execution')
        .map((entry) => parseHookExecution(entry.record))
        .filter((record) => record.hookId !== '__plan__');
      expect(children).toHaveLength(3);
      for (const child of children) {
        expect(child.inputRef).toEqual(marker.inputRef);
      }
    }
    const restored = new HostedHookSession(options, session, pin);
    expect(
      await restored.fire(
        HookEventName.PostToolUse,
        'large-skill-call',
        fields,
        signal(),
      ),
    ).toEqual(output);
    await expect(
      restored.fire(
        HookEventName.PostToolUse,
        'large-skill-call',
        { ...fields, tool_response: { output: 'tampered' } },
        signal(),
      ),
    ).rejects.toThrow(HostedHookInputConflictError);
  },
);

it('moves a <= 60 KiB input to plan.inputRef when inline plan would exceed 60 KiB', async () => {
  enforceHostedResourceLimit();
  catalog = {
    ...catalog,
    hooks: [
      {
        ...catalog.hooks[0],
        config: { type: HookType.Prompt, prompt: 'p'.repeat(35 * 1024) },
      },
    ],
  };
  const fields = {
    tool_name: 'write_file',
    tool_input: { text: 'i'.repeat(35 * 1024) },
  };
  let seenInput: unknown;
  const output = await hooks.fire(
    HookEventName.PreToolUse,
    'split-plan-input',
    fields,
    signal(),
    async (_config, _event, hookInput) => {
      seenInput = hookInput;
      return {
        hookConfig: { type: HookType.Prompt, prompt: '' },
        eventName: HookEventName.PreToolUse,
        success: true,
        outcome: 'success',
        duration: 1,
      };
    },
  );
  expect(output).toBeUndefined();
  const marker = parseHookExecution(
    session.authority.extensionRecord(
      'hook_execution',
      hostedHookOccurrenceId(HookEventName.PreToolUse, 'split-plan-input'),
    )!.record,
  );
  expect(marker.inputRef.kind).toBe('managed-hook-input');
  const savedPlan = JSON.parse(
    (await session.resources.read(marker.planRef)).toString('utf8'),
  ) as { input?: unknown; inputRef?: unknown };
  expect(savedPlan.input).toBeUndefined();
  expect(savedPlan.inputRef).toEqual(marker.inputRef);
  expect((seenInput as Record<string, unknown>)['tool_input']).toEqual(
    fields.tool_input,
  );
});

it('durably refuses when combined Hook input and Function messages exceed the 8 MiB budget', async () => {
  enforceHostedResourceLimit();
  catalog = {
    ...catalog,
    hooks: [
      {
        ...catalog.hooks[0],
        eventName: HookEventName.PostToolUse,
        config: { type: HookType.Function },
      },
    ],
  };
  hooks.setMessagesProvider(() => [{ text: 'm'.repeat(4 * 1024 * 1024) }]);
  const publish = vi.spyOn(session.resources, 'publish');
  const output = await hooks.fire(
    HookEventName.PostToolUse,
    'combined-limit',
    {
      tool_name: 'skill',
      tool_response: { output: 'i'.repeat(4 * 1024 * 1024) },
    },
    signal(),
  );
  expect(output).toMatchObject({ continue: false, decision: 'block' });
  expect(output?.reason).toContain('8 MiB');
  expect(
    requests.filter((request) => request.kind === 'hook-execute'),
  ).toHaveLength(0);
  expect(
    publish.mock.calls.some(
      ([kind]) =>
        kind === 'managed-hook-input-part' ||
        kind === 'managed-hook-message-part',
    ),
  ).toBe(false);
});

it('rejects malformed chunked Hook input manifests and plans', async () => {
  const wrongPart = await session.resources.publish(
    'managed-hook-message-part',
    Buffer.from('{}'),
  );
  const emptyManifest = await session.resources.publish(
    'managed-hook-input-chunks',
    Buffer.from(JSON.stringify({ parts: [] })),
  );
  const wrongPartManifest = await session.resources.publish(
    'managed-hook-input-chunks',
    Buffer.from(JSON.stringify({ parts: [wrongPart] })),
  );
  await expect(
    readHostedHookInput(session.resources, emptyManifest),
  ).rejects.toThrow('Hosted Hook input manifest is invalid.');
  await expect(
    readHostedHookInput(session.resources, wrongPartManifest),
  ).rejects.toThrow('Hosted Hook input manifest part kind is invalid.');
  await expect(readHostedHookPlanInput(session.resources, {})).rejects.toThrow(
    'Hosted Hook plan input is missing.',
  );
  await expect(
    readHostedHookPlanInput(session.resources, {
      input: {},
      inputRef: emptyManifest,
    }),
  ).rejects.toThrow('Hosted Hook plan cannot carry both input and inputRef.');
  await expect(
    readHostedHookPlanInput(session.resources, { inputRef: wrongPart }),
  ).rejects.toThrow('Hosted Hook plan input reference kind is invalid.');
});

function loseFinalMarkerWrite() {
  const commit = session.authority.commitExtensionRecord.bind(
    session.authority,
  );
  return vi
    .spyOn(session.authority, 'commitExtensionRecord')
    .mockImplementation((command, request, actor) => {
      const record = request.record as { hookId?: string; resultRef?: unknown };
      if (record.hookId === '__plan__' && record.resultRef)
        throw new Error('lost final marker write');
      return commit(command, request, actor);
    });
}

it.each([
  ...[false, true].flatMap((merge) =>
    [false, true].map((loseMarker) => ({
      merge,
      loseMarker,
      event: HookEventName.PreToolUse,
      padding: 0,
    })),
  ),
  ...[false, true].flatMap((loseMarker) =>
    [HookEventName.PreToolUse, HookEventName.PermissionRequest].map(
      (event) => ({
        merge: event === HookEventName.PreToolUse,
        loseMarker,
        event,
        padding: 40 * 1024,
      }),
    ),
  ),
  ...[false, true].map((loseMarker) => ({
    merge: false,
    loseMarker,
    event: HookEventName.PermissionRequest,
    padding: 0,
  })),
])(
  'stops malformed sequential Shell input and reconstructs its terminal prefix ($event, $merge, $loseMarker, $padding)',
  async ({ merge, loseMarker, event, padding }) => {
    enforceHostedResourceLimit();
    const malformed = 'x'.repeat(padding) + 'echo 😀\ud800';
    catalog = {
      ...catalog,
      hooks: ['first', 'repair'].map((hookId) => ({
        ...catalog.hooks[0],
        hookId,
        eventName: event,
        sequential: true,
        onceKey: hookId === 'repair' ? 'repair-once' : null,
      })),
    };
    execute = async (operation) => ({
      success: true,
      outcome: 'success',
      duration: 0,
      output: {
        hookSpecificOutput:
          event === HookEventName.PermissionRequest
            ? {
                decision: {
                  behavior: 'allow',
                  updatedInput: {
                    command:
                      operation.hookId === 'first'
                        ? malformed
                        : 'echo repaired',
                  },
                },
              }
            : {
                [merge ? 'tool_input' : 'updatedInput']: {
                  command:
                    operation.hookId === 'first' ? malformed : 'echo repaired',
                },
              },
      },
    });
    const input = {
      tool_name: 'run_shell_command',
      tool_input: { command: 'echo valid' },
    };
    const expected = {
      hookSpecificOutput:
        event === HookEventName.PermissionRequest
          ? { decision: { updatedInput: { command: malformed } } }
          : { updatedInput: { command: malformed } },
    };
    const publish = vi.spyOn(session.resources, 'publish');
    const lost = loseMarker ? loseFinalMarkerWrite() : undefined;
    const firing = hooks.fire(event, 'unicode', input, signal());
    if (lost) {
      await expect(firing).rejects.toThrow('lost final marker write');
      lost.mockRestore();
    } else await expect(firing).resolves.toMatchObject(expected);
    const restored = new HostedHookSession(options, session, pin);
    expect((await restored.status('unicode')).run.state).toBe('settled');
    expect(
      await restored.fire(event, 'unicode', input, signal()),
    ).toMatchObject(expected);
    expect(restored.hasPendingOperations).toBe(false);
    for (const [kind, bytes] of publish.mock.calls)
      if (kind === 'managed-hook-result')
        expect(bytes.length).toBeLessThanOrEqual(60 * 1024);
    expect(
      requests
        .filter((request) => request.kind === 'hook-execute')
        .map((request) => request.hookId),
    ).toEqual(['first']);
    expect(
      session.authority
        .extensionRecordsInDomain('hook_execution')
        .some(
          (entry) => parseHookExecution(entry.record).onceKey === 'repair-once',
        ),
    ).toBe(false);
  },
);

it.each([
  [HookEventName.PreToolUse, false],
  [HookEventName.PreToolUse, true],
  [HookEventName.PermissionRequest, false],
  [HookEventName.PermissionRequest, true],
] as const)(
  'bounds combined %s decisions without losing denial (lost marker: %s)',
  async (event, loseMarker) => {
    enforceHostedResourceLimit();
    catalog = {
      ...catalog,
      hooks: ['first', 'second'].map((hookId) => ({
        ...catalog.hooks[0],
        hookId,
        eventName: event,
        failClosed: false,
      })),
    };
    execute = async (operation) => ({
      success: true,
      outcome: 'success',
      duration: 0,
      output:
        event === HookEventName.PermissionRequest
          ? {
              hookSpecificOutput: {
                decision: {
                  behavior: operation.hookId === 'first' ? 'deny' : 'allow',
                  message: 'x'.repeat(36 * 1024),
                },
              },
            }
          : {
              decision: operation.hookId === 'first' ? 'deny' : 'allow',
              hookSpecificOutput: { additionalContext: 'x'.repeat(36 * 1024) },
            },
    });
    const lost = loseMarker ? loseFinalMarkerWrite() : undefined;
    const firing = hooks.fire(event, 'large-aggregate', {}, signal());
    if (lost) {
      await expect(firing).rejects.toThrow('lost final marker write');
      lost.mockRestore();
    } else await expect(firing).resolves.toMatchObject({ decision: 'block' });
    const restored = new HostedHookSession(options, session, pin);
    expect((await restored.status('large-aggregate')).run.state).toBe(
      'settled',
    );
    const output = await restored.fire(event, 'large-aggregate', {}, signal());
    expect(output).toMatchObject({ continue: false, decision: 'block' });
    expect(Buffer.byteLength(JSON.stringify(output))).toBeLessThan(1024);
    if (event === HookEventName.PermissionRequest)
      expect(output?.hookSpecificOutput?.['decision']).toMatchObject({
        behavior: 'deny',
      });
    expect(restored.hasPendingOperations).toBe(false);
    const children = session.authority
      .extensionRecordsInDomain('hook_execution')
      .map((entry) => parseHookExecution(entry.record))
      .filter((entry) => entry.hookId !== '__plan__');
    expect(children).toHaveLength(2);
    for (const child of children) {
      expect(child.run.execution).toBe('settled');
      const result = JSON.parse(
        (await session.resources.read(child.resultRef!)).toString(),
      );
      expect(result.success).toBe(true);
      expect(JSON.stringify(result.output).length).toBeGreaterThan(36 * 1024);
    }
    expect(
      requests.filter((request) => request.kind === 'hook-execute'),
    ).toHaveLength(2);
  },
);

it.each([false, true])(
  'stops before an oversized sequential input without consuming its once intent (lost marker: %s)',
  async (loseMarker) => {
    enforceHostedResourceLimit();
    catalog = {
      ...catalog,
      hooks: ['first', 'second', 'third'].map((hookId) => ({
        ...catalog.hooks[0],
        hookId,
        eventName: HookEventName.UserPromptSubmit,
        sequential: true,
        onceKey: hookId === 'third' ? 'third-once' : null,
      })),
    };
    execute = async () => ({
      success: true,
      outcome: 'success',
      duration: 0,
      output: {
        hookSpecificOutput: { additionalContext: 'x'.repeat(36 * 1024) },
      },
    });
    const basePrompt = 'x'.repeat(8 * 1024 * 1024 - 300 * 1024);
    const lost = loseMarker ? loseFinalMarkerWrite() : undefined;
    const firing = hooks.fire(
      HookEventName.UserPromptSubmit,
      'large-sequential',
      { prompt: basePrompt },
      signal(),
    );
    if (lost) {
      await expect(firing).rejects.toThrow('lost final marker write');
      lost.mockRestore();
    } else await expect(firing).resolves.toMatchObject({ decision: 'block' });
    const restored = new HostedHookSession(options, session, pin);
    expect((await restored.status('large-sequential')).run.state).toBe(
      'settled',
    );
    expect(
      await restored.fire(
        HookEventName.UserPromptSubmit,
        'large-sequential',
        { prompt: basePrompt },
        signal(),
      ),
    ).toMatchObject({ continue: false, decision: 'block' });
    expect(restored.hasPendingOperations).toBe(false);
    expect(
      requests
        .filter((request) => request.kind === 'hook-execute')
        .map((request) => request.hookId),
    ).toEqual(['first', 'second']);
    expect(
      session.authority
        .extensionRecordsInDomain('hook_execution')
        .some(
          (entry) => parseHookExecution(entry.record).onceKey === 'third-once',
        ),
    ).toBe(false);
    catalog = { ...catalog, catalogRevision: 2, hooks: [catalog.hooks[2]] };
    await restored.configure('only-third', { ...pin, catalogRevision: 2 }, 1);
    await restored.fire(
      HookEventName.UserPromptSubmit,
      'later',
      { prompt: 'small' },
      signal(),
    );
    expect(
      requests
        .filter((request) => request.kind === 'hook-execute')
        .map((request) => request.hookId),
    ).toEqual(['first', 'second', 'third']);
  },
);

it.each([false, true])(
  'propagates > 60 KiB sequential Hook inputs via chunked refs (lost marker: %s)',
  async (loseMarker) => {
    enforceHostedResourceLimit();
    catalog = {
      ...catalog,
      hooks: ['first', 'second', 'third'].map((hookId) => ({
        ...catalog.hooks[0],
        hookId,
        eventName: HookEventName.UserPromptSubmit,
        sequential: true,
      })),
    };
    execute = async (operation) => ({
      success: true,
      outcome: 'success',
      duration: 0,
      ...(operation.hookId === 'third'
        ? {}
        : {
            output: {
              hookSpecificOutput: { additionalContext: 'x'.repeat(25 * 1024) },
            },
          }),
    });
    const basePrompt = 'p'.repeat(40 * 1024);
    const lost = loseMarker ? loseFinalMarkerWrite() : undefined;
    const firing = hooks.fire(
      HookEventName.UserPromptSubmit,
      'chunked-sequential',
      { prompt: basePrompt },
      signal(),
    );
    if (lost) {
      await expect(firing).rejects.toThrow('lost final marker write');
      lost.mockRestore();
    } else {
      const output = await firing;
      expect(output?.continue).not.toBe(false);
    }
    const restored = new HostedHookSession(options, session, pin);
    expect((await restored.status('chunked-sequential')).run.state).toBe(
      'settled',
    );
    const settled = await restored.fire(
      HookEventName.UserPromptSubmit,
      'chunked-sequential',
      { prompt: basePrompt },
      signal(),
    );
    expect(settled?.continue).not.toBe(false);
    const execs = requests.filter((request) => request.kind === 'hook-execute');
    expect(execs.map((request) => request.hookId)).toEqual([
      'first',
      'second',
      'third',
    ]);
    expect(
      Buffer.byteLength(
        String((execs[2].input as unknown as { prompt?: string }).prompt),
      ),
    ).toBeGreaterThan(70 * 1024);
  },
);

it.each([false, true])(
  'reserves chunked Function-Hook message bytes across sequential input growth (lost marker: %s)',
  async (loseMarker) => {
    enforceHostedResourceLimit();
    catalog = {
      ...catalog,
      hooks: [
        {
          ...catalog.hooks[0],
          hookId: 'first',
          eventName: HookEventName.UserPromptSubmit,
          sequential: true,
        },
        {
          ...catalog.hooks[0],
          hookId: 'second-fn',
          eventName: HookEventName.UserPromptSubmit,
          sequential: true,
          config: { type: HookType.Function },
        },
      ],
    };
    hooks.setMessagesProvider(() => [{ text: 'm'.repeat(120 * 1024) }]);
    execute = async () => ({
      success: true,
      outcome: 'success',
      duration: 0,
      output: {
        hookSpecificOutput: { additionalContext: 'x'.repeat(30 * 1024) },
      },
    });
    // Base input + 120 KiB chunked messages fits under 8 MiB - 256 KiB, but
    // adding 30 KiB from the first hook crosses the combined budget only when
    // the full chunked message byte length is reserved (not the manifest ref).
    const basePrompt = 'p'.repeat(8 * 1024 * 1024 - 400 * 1024);
    const lost = loseMarker ? loseFinalMarkerWrite() : undefined;
    const firing = hooks.fire(
      HookEventName.UserPromptSubmit,
      'sequential-fn-budget',
      { prompt: basePrompt },
      signal(),
    );
    if (lost) {
      await expect(firing).rejects.toThrow('lost final marker write');
      lost.mockRestore();
    } else {
      await expect(firing).resolves.toMatchObject({
        continue: false,
        decision: 'block',
      });
    }
    const marker = parseHookExecution(
      session.authority.extensionRecord(
        'hook_execution',
        hostedHookOccurrenceId(
          HookEventName.UserPromptSubmit,
          'sequential-fn-budget',
        ),
      )!.record,
    );
    const savedPlan = JSON.parse(
      (await session.resources.read(marker.planRef)).toString('utf8'),
    ) as { messagesRef?: { kind: string } };
    expect(savedPlan.messagesRef?.kind).toBe('managed-hook-message-chunks');
    const restored = new HostedHookSession(options, session, pin);
    expect((await restored.status('sequential-fn-budget')).run.state).toBe(
      'settled',
    );
    expect(
      await restored.fire(
        HookEventName.UserPromptSubmit,
        'sequential-fn-budget',
        { prompt: basePrompt },
        signal(),
      ),
    ).toMatchObject({ continue: false, decision: 'block' });
    expect(
      requests
        .filter((request) => request.kind === 'hook-execute')
        .map((request) => request.hookId),
    ).toEqual(['first']);
  },
);

it.each([false, true])(
  'bounds a Harness prompt receipt using the original fail policy (closed: %s)',
  async (failClosed) => {
    enforceHostedResourceLimit();
    catalog = {
      ...catalog,
      hooks: [
        {
          ...catalog.hooks[0],
          failClosed,
          config: { type: HookType.Prompt, prompt: 'Decide' },
        },
      ],
    };
    const runner = vi
      .fn<import('./hosted-hook-session.js').HostedPromptHookRunner>()
      .mockResolvedValue({
        hookConfig: { type: HookType.Prompt, prompt: 'Decide' },
        eventName: HookEventName.PreToolUse,
        success: true,
        outcome: 'success',
        duration: 0,
        output: {
          hookSpecificOutput: { additionalContext: 'x'.repeat(70 * 1024) },
        },
      });
    const output = await hooks.fire(
      HookEventName.PreToolUse,
      'large-prompt',
      {},
      signal(),
      runner,
    );
    expect(output?.decision).toBe(failClosed ? 'block' : undefined);
    expect(hooks.hasPendingOperations).toBe(false);
    const restored = new HostedHookSession(options, session, pin);
    expect(
      await restored.fire(
        HookEventName.PreToolUse,
        'large-prompt',
        {},
        signal(),
        runner,
      ),
    ).toEqual(output);
    expect(runner).toHaveBeenCalledOnce();
  },
);

it.each([false, true])(
  'bounds assembled Unicode refusal metadata (lost marker: %s)',
  async (loseMarker) => {
    enforceHostedResourceLimit();
    catalog = {
      ...catalog,
      hooks: ['first', 'repair'].map((hookId) => ({
        ...catalog.hooks[0],
        hookId,
        sequential: true,
      })),
    };
    execute = async () => ({
      success: true,
      outcome: 'success',
      duration: 0,
      output: {
        hookSpecificOutput: {
          tool_input: { description: '\ud800' },
          padding: 'x'.repeat(40 * 1024),
        },
      },
    });
    const input = {
      tool_name: 'run_shell_command',
      tool_input: { command: 'x'.repeat(40 * 1024) },
    };
    const lost = loseMarker ? loseFinalMarkerWrite() : undefined;
    const firing = hooks.fire(
      HookEventName.PreToolUse,
      'assembled-unicode',
      input,
      signal(),
    );
    if (lost) {
      await expect(firing).rejects.toThrow('lost final marker write');
      lost.mockRestore();
    } else
      await expect(firing).resolves.toMatchObject({
        continue: false,
        decision: 'block',
      });
    const restored = new HostedHookSession(options, session, pin);
    expect((await restored.status('assembled-unicode')).run.state).toBe(
      'settled',
    );
    expect(
      await restored.fire(
        HookEventName.PreToolUse,
        'assembled-unicode',
        input,
        signal(),
      ),
    ).toMatchObject({
      decision: 'block',
      reason: expect.stringContaining('60 KiB'),
      stopReason:
        'Hosted Shell description contains an unpaired UTF-16 surrogate. Provide valid Unicode and retry.',
    });
    expect(restored.hasPendingOperations).toBe(false);
    expect(
      requests
        .filter((request) => request.kind === 'hook-execute')
        .map((request) => request.hookId),
    ).toEqual(['first']);
  },
);

it.each(['none', 'hook', 'borrowed'] as const)(
  'releases only acquired Hook owners after actual HTTP warm (%s)',
  async (mode) => {
    vi.mocked(HostedWorkspaceBroker.prototype.warm).mockRestore();
    vi.mocked(HostedWorkspaceBroker.prototype.acquire).mockRestore();
    vi.mocked(HostedWorkspaceBroker.prototype.release).mockRestore();
    const brokerRequests: Array<{
      path: string;
      owner: string;
      drain: unknown;
    }> = [];
    let held = false;
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString());
      const pathname = req.url!;
      brokerRequests.push({
        path: pathname,
        owner: body.runtimeSessionId,
        drain: body.drain ?? false,
      });
      const envelope = {
        protocolVersion: 1,
        requestId: body.requestId,
        harnessSessionId: body.harnessSessionId,
        runtimeSessionId: body.runtimeSessionId,
        scope: {
          tenantId: 'tenant',
          workspaceId: 'workspace',
          workspaceGeneration: '1',
          capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
        },
        runtime: { bindingId: 'binding', generation: '1' },
      };
      res.setHeader('Content-Type', 'application/json');
      if (pathname.endsWith('/runtimes:warm'))
        res.end(JSON.stringify(envelope));
      else if (pathname.endsWith('/tool-sessions:acquire')) {
        held = true;
        res.end(JSON.stringify({ ...envelope, acquired: true }));
      } else if (pathname.endsWith(':release') && held) {
        held = false;
        res.end(JSON.stringify({ ...envelope, released: true }));
      } else {
        res.statusCode = 404;
        res.end(JSON.stringify({ code: 'runtime_session_not_found' }));
      }
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    try {
      const port = (server.address() as { port: number }).port;
      hooks = new HostedHookSession(
        { baseUrl: `http://127.0.0.1:${port}`, token: 'test' },
        session,
        pin,
      );
      await hooks.broker.warm();
      expect(hooks.broker.runtime).toEqual({
        bindingId: 'binding',
        generation: '1',
        workspaceGeneration: '1',
      });
      if (mode === 'hook') await hooks.acquire();
      if (mode === 'borrowed') await hooks.broker.acquire();
      expect(hooks.mountHeld).toBe(mode !== 'none');
      let failure: unknown;
      try {
        await hooks.close();
      } catch (cause) {
        failure = cause;
      }
      expect(failure).toBeUndefined();
      expect(
        brokerRequests.filter((r) => r.path.endsWith(':release')),
      ).toHaveLength(mode === 'none' ? 0 : 1);
      if (mode !== 'none')
        expect(
          brokerRequests.filter((r) => r.path.endsWith(':release'))[0].drain,
        ).toBe(true);
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    }
  },
);

it('retains historical Hook ownership for cleanup without claiming a live MCP mount', async () => {
  await hooks.fire(
    HookEventName.PreToolUse,
    'historical-hook',
    { tool_name: 'read_file' },
    signal(),
  );
  await hooks.close();
  expect(hooks.mountHeld).toBe(false);
  expect(hooks.broker.acquired).toBe(false);
  expect(
    session.authority
      .extensionRecordsInDomain('hook_execution')
      .some((entry) => entry.run.runtime !== null),
  ).toBe(true);
  const mcpPin = {
    serverId: 'demo',
    serverRevision: 1,
    definitionDigest: 'a'.repeat(64),
  };
  const command = {
    operationId: randomUUID(),
    actorKey: 'b'.repeat(64),
    action: 'remove' as const,
    serverId: 'demo',
    expectedRevision: 0,
  };
  const settings = await commitHostedMcpSettings(
    session,
    command,
    selectedMcpServers([{ ...mcpPin, state: 'enabled' }], command),
  );
  const restored = new HostedMcpSession(
    options,
    session,
    [mcpPin],
    settings,
    hooks.broker,
  );
  expect(restored.mountHeld).toBe(false);
  expect(restored.broker.runtimeSessionId).toBe(hooks.broker.runtimeSessionId);
  expect(
    session.authority.extensionRecordsInDomain('mcp_configuration'),
  ).toHaveLength(0);
  const release = vi.mocked(HostedWorkspaceBroker.prototype.release);
  release.mockClear();
  await restored.closeResources({ terminal: true });
  expect(release).toHaveBeenCalledOnce();
  expect(restored.mountHeld).toBe(false);
});

function configScopedHooks() {
  return new HostedHookSession(
    options,
    session,
    pin,
    undefined,
    () => false,
    `extensions-components-${'e'.repeat(64)}`,
  );
}

it.each([
  'runtime_session_busy',
  'runtime_session_conflict',
  'workspace_writer_unproven',
  'runtime_admission_closed',
])(
  'names a refused non-terminal mount handback as recovery-required (R14-2: %s)',
  async (code) => {
    // A refused handback must leave the deterministic owner available for retry.
    const deterministic = configScopedHooks();
    await deterministic.acquire();
    expect(deterministic.mountHeld).toBe(true);
    vi.spyOn(HostedWorkspaceBroker.prototype, 'mountClaim').mockReturnValue(
      'det-claim',
    );
    vi.spyOn(HostedWorkspaceBroker.prototype, 'releaseMount').mockRejectedValue(
      new HostedWorkspaceBrokerRejection(409, code),
    );
    const release = vi.mocked(HostedWorkspaceBroker.prototype.release);
    release.mockClear();
    await expect(deterministic.close()).rejects.toBeInstanceOf(
      HostedHookRecoveryRequiredError,
    );
    expect(release).not.toHaveBeenCalled();
  },
);

it('keeps the explicit detach obligation across a lost reply and releases with the drained claim', async () => {
  const stderr = vi
    .spyOn(stdio, 'writeStderrLineSafe')
    .mockImplementation(() => {});
  const hooked = configScopedHooks();
  await hooked.acquire();
  const claim = vi
    .spyOn(hooked.broker, 'mountClaim')
    .mockReturnValue('original');
  const drain = vi.spyOn(hooked.broker, 'drain').mockResolvedValue();
  const release = vi.spyOn(hooked.broker, 'releaseMount').mockResolvedValue();
  hooked.recordBackgroundShell(hooked.broker.runtimeSessionId);
  await hooked.close({ terminal: false });
  expect(drain).not.toHaveBeenCalled();
  await hooked.acquire();
  release.mockClear();
  drain.mockRejectedValueOnce(new Error('drain reply lost'));
  await expect(hooked.close({ detach: true })).rejects.toBeInstanceOf(
    HostedHookRecoveryRequiredError,
  );
  expect(release).not.toHaveBeenCalled();
  expect(stderr).toHaveBeenLastCalledWith(
    expect.stringContaining('background drain could not be confirmed'),
  );
  release.mockRejectedValueOnce(new Error('reply lost'));
  await expect(hooked.close({ detach: true })).rejects.toBeInstanceOf(
    HostedHookRecoveryRequiredError,
  );
  expect(stderr).toHaveBeenLastCalledWith(
    expect.stringContaining('mount handback could not be confirmed'),
  );
  drain.mockImplementationOnce(async () => {
    claim.mockReturnValue('successor');
  });
  await hooked.close({ detach: true });
  expect(drain).toHaveBeenLastCalledWith('original');
  expect(release).toHaveBeenLastCalledWith('original');
  await hooked.close({ detach: true });
  expect(drain).toHaveBeenCalledTimes(3);
});

it('names a Broker-restart handback refusal as recovery-required, not a broken close (R15-2)', async () => {
  // A restarted Broker has no resident Session and cannot confirm handback.
  const deterministic = configScopedHooks();
  await deterministic.acquire();
  vi.spyOn(HostedWorkspaceBroker.prototype, 'mountClaim').mockReturnValue(
    'det-claim',
  );
  vi.spyOn(HostedWorkspaceBroker.prototype, 'releaseMount').mockRejectedValue(
    new HostedWorkspaceBrokerRejection(503, 'runtime_reconciliation_required'),
  );
  const release = vi.mocked(HostedWorkspaceBroker.prototype.release);
  release.mockClear();
  await expect(deterministic.close()).rejects.toBeInstanceOf(
    HostedHookRecoveryRequiredError,
  );
  expect(release).not.toHaveBeenCalled();
});

it('terminally releases the deterministic owner on DELETE of a reloaded, never-acquired instance (R15-4)', async () => {
  const owner = `extensions-components-${'a'.repeat(64)}`;
  const first = new HostedHookSession(
    options,
    session,
    pin,
    undefined,
    () => false,
    owner,
  );
  await first.acquire();
  vi.spyOn(HostedWorkspaceBroker.prototype, 'mountClaim').mockReturnValue(
    'det-claim',
  );
  vi.spyOn(HostedWorkspaceBroker.prototype, 'releaseMount').mockResolvedValue();
  // Detach hands the mount back and keeps the owner re-acquirable.
  await first.close();
  const releasedIds: string[] = [];
  vi.mocked(HostedWorkspaceBroker.prototype.release).mockImplementation(
    async function (this: HostedWorkspaceBroker) {
      releasedIds.push(this.runtimeSessionId);
      Object.defineProperty(this, 'acquired', {
        value: false,
        configurable: true,
      });
    },
  );
  // Reload: a fresh instance carrying the same deterministic id, never
  // acquired, so mountHeld is false. A DELETE must still terminally release the
  // owner instead of orphaning it.
  const reloaded = new HostedHookSession(
    options,
    session,
    pin,
    undefined,
    () => false,
    owner,
  );
  expect(reloaded.mountHeld).toBe(false);
  await reloaded.close({ terminal: true });
  // The close also retires the session's per-load hooks-activation-* earlier
  // owner; pin the deterministic owner's terminal release specifically.
  expect(releasedIds.filter((id) => id === owner)).toHaveLength(1);
});

it('absorbs a 404 on terminal release of a never-acquired deterministic owner (R17-1)', async () => {
  const owner = `extensions-components-${'e'.repeat(64)}`;
  // A reloaded instance that never acquired: mountHeld stays false and no
  // Runtime Session row exists under the deterministic id, so the Broker's
  // terminal release answers 404. close() must book the owner released and
  // resolve instead of letting the refusal escape and wedging the session
  // undeletable.
  const absent = new HostedHookSession(
    options,
    session,
    pin,
    undefined,
    () => false,
    owner,
  );
  expect(absent.mountHeld).toBe(false);
  vi.mocked(HostedWorkspaceBroker.prototype.release).mockRejectedValue(
    new HostedWorkspaceBrokerRejection(404, 'runtime_session_not_found'),
  );
  await absent.close({ terminal: true });
});

it('absorbs a 503 reconciliation on terminal release of a never-acquired deterministic owner (R17-1)', async () => {
  // After a Broker restart a never-acquired deterministic owner can answer 503
  // reconciliation-required; that is benign for an un-acquired owner too.
  const restarted = new HostedHookSession(
    options,
    session,
    pin,
    undefined,
    () => false,
    `extensions-components-${'d'.repeat(64)}`,
  );
  expect(restarted.mountHeld).toBe(false);
  // Only the deterministic owner's terminal release answers 503; the per-load
  // earlier-owner releases resolve so the witness isolates the terminal arm.
  const restartedOwner = `extensions-components-${'d'.repeat(64)}`;
  vi.mocked(HostedWorkspaceBroker.prototype.release).mockImplementation(
    async function (this: HostedWorkspaceBroker) {
      if (this.runtimeSessionId === restartedOwner)
        throw new HostedWorkspaceBrokerRejection(
          503,
          'runtime_reconciliation_required',
        );
      Object.defineProperty(this, 'acquired', {
        value: false,
        configurable: true,
      });
    },
  );
  await restarted.close({ terminal: true });
});

it('keeps a shared Hook+MCP deterministic owner re-acquirable on a non-terminal close (R14-1)', async () => {
  // The load builds the MCP first and hands its broker to the Hook, so the
  // Hook borrows (ownsBroker=false) and the MCP owns the shared deterministic
  // owner. A detach closes the Hook (which must not release a broker it does
  // not own) then the MCP (which must hand the mount back, not tombstone).
  const owner = `extensions-components-${'f'.repeat(64)}`;
  const shared = new HostedWorkspaceBroker(
    options,
    session.authority.sessionHeader.sessionKey,
    owner,
  );
  const mcpShared = new HostedMcpSession(
    options,
    session,
    [],
    undefined,
    shared,
    true,
  );
  const hooksShared = new HostedHookSession(options, session, pin, shared);
  // Fire a Hook so the shared owner acquires and holds the mount.
  await hooksShared.fire(
    HookEventName.PreToolUse,
    'shared-hook',
    { tool_name: 'read_file' },
    signal(),
  );
  expect(hooksShared.mountHeld).toBe(true);
  vi.spyOn(HostedWorkspaceBroker.prototype, 'mountClaim').mockReturnValue(
    'shared-claim',
  );
  const releaseMount = vi
    .spyOn(HostedWorkspaceBroker.prototype, 'releaseMount')
    .mockResolvedValue();
  const releasedOwners = new Set<string>();
  const release = vi.mocked(HostedWorkspaceBroker.prototype.release);
  release.mockImplementation(async function (this: HostedWorkspaceBroker) {
    releasedOwners.add(this.runtimeSessionId);
  });
  await hooksShared.close();
  await mcpShared.closeResources();
  // Neither owner may terminally release the shared deterministic id a reload
  // recomputes; the mount goes back through releaseMount instead.
  expect(release).not.toHaveBeenCalled();
  expect(releaseMount).toHaveBeenCalledWith('shared-claim');
  expect(releasedOwners.has(owner)).toBe(false);
  // The reload recomputes the identical deterministic id and must re-acquire
  // it: refuse any re-acquire of a terminally released owner, exactly as
  // acquireNewSession refuses a non-ACQUIRING row.
  vi.mocked(HostedWorkspaceBroker.prototype.acquire).mockImplementation(
    async function (this: HostedWorkspaceBroker) {
      if (releasedOwners.has(this.runtimeSessionId))
        throw new HostedWorkspaceBrokerRejection(
          409,
          'runtime_session_not_acquirable',
        );
      this.runtime = {
        bindingId: 'binding',
        generation: '1',
        workspaceGeneration: '1',
      };
    },
  );
  const reloaded = new HostedWorkspaceBroker(
    options,
    session.authority.sessionHeader.sessionKey,
    owner,
  );
  await reloaded.acquire();
});

it.each([
  ['hands the mount back when it owns its broker', true],
  ['leaves a mount shared with MCP alone', false],
])('on a non-terminal close %s', async (_name, ownsBroker) => {
  const owner = `extensions-components-${'b'.repeat(64)}`;
  const shared = new HostedWorkspaceBroker(
    options,
    session.authority.sessionHeader.sessionKey,
    owner,
  );
  const closing = new HostedHookSession(
    options,
    session,
    pin,
    ownsBroker ? undefined : shared,
    () => false,
    owner,
  );
  await closing.acquire();
  vi.spyOn(HostedWorkspaceBroker.prototype, 'mountClaim').mockReturnValue(
    'close-claim',
  );
  const releaseMount = vi
    .spyOn(HostedWorkspaceBroker.prototype, 'releaseMount')
    .mockResolvedValue();
  await closing.close({ terminal: false });
  expect(releaseMount).toHaveBeenCalledTimes(ownsBroker ? 1 : 0);
});

it('refuses process Hooks and admits prompt Hooks when requirePromptHooks is set for an external package child', async () => {
  const childHooks = new HostedHookSession(
    options,
    session,
    pin,
    undefined,
    () => false,
    undefined,
    true,
  );
  await expect(childHooks.ensureReady(signal())).rejects.toThrow(
    'External package children cannot execute process Hooks.',
  );

  catalog = {
    ...pin,
    hooks: [
      {
        hookId: 'prompt-only',
        eventName: HookEventName.PreToolUse,
        sequential: false,
        async: false,
        failClosed: true,
        onceKey: null,
        config: { type: HookType.Prompt, prompt: 'Check the call.' },
      },
    ],
  };
  const promptChildHooks = new HostedHookSession(
    options,
    session,
    pin,
    undefined,
    () => false,
    undefined,
    true,
  );
  await expect(promptChildHooks.ensureReady(signal())).resolves.toBeUndefined();
});
