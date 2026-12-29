/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  openManagedSession,
  type ManagedSession,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import {
  HookEventName,
  HookType,
} from '@qwen-code/qwen-code-core/hooks/types.js';
import type {
  ManagedHookCatalog,
  ManagedHookControl,
  ManagedHookOperationView,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-protocol.js';
import { HostedWorkspaceBroker } from './hosted-workspace-broker.js';
import { HostedHookSession } from './hosted-hook-session.js';

const pin = {
  catalogId: 'deployment',
  catalogRevision: 1,
  definitionDigest: 'a'.repeat(64),
};
const options = { baseUrl: 'http://127.0.0.1:9999', token: 'test' };

let root: string;
let session: ManagedSession;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'qwen-hosted-hooks-batch-'));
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
  const catalog: ManagedHookCatalog = {
    ...pin,
    hooks: [
      {
        hookId: 'hook-1',
        eventName: HookEventName.UserPromptSubmit,
        sequential: false,
        async: false,
        failClosed: true,
        onceKey: null,
        config: { type: HookType.Command },
      },
      {
        hookId: 'before-tool',
        eventName: HookEventName.PreToolUse,
        sequential: false,
        async: false,
        failClosed: true,
        onceKey: null,
        config: { type: HookType.Command },
      },
    ],
  };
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
  vi.spyOn(
    HostedWorkspaceBroker.prototype,
    'authorizeLifecycle',
  ).mockResolvedValue();
  vi.spyOn(HostedWorkspaceBroker.prototype, 'hookControl').mockImplementation(
    async (
      operation: ManagedHookControl,
    ): Promise<ManagedHookOperationView> => {
      if (operation.kind === 'hook-catalog') {
        return {
          operationId: operation.operationId,
          state: 'settled',
          catalog,
        };
      }
      return {
        operationId: operation.operationId,
        state: 'settled',
        result: { success: true, outcome: 'success', duration: 1 },
      };
    },
  );
});

afterEach(async () => {
  vi.restoreAllMocks();
  await session.close();
  await rm(root, { recursive: true, force: true });
});

it('persists the PreToolUse child intent and result before the next write', async () => {
  const hooks = new HostedHookSession(options, session, pin);
  await hooks.ensureReady();
  const spy = vi.spyOn(session.authority, 'commitExtensionRecord');
  await hooks.fire(
    HookEventName.PreToolUse,
    'call-1',
    { tool_name: 'read_file' },
    new AbortController().signal,
  );
  expect(spy.mock.calls).toHaveLength(6);
  expect(
    spy.mock.calls.every(([, , , opts]) => opts?.batchWithNext !== true),
  ).toBe(true);
});

it('marks adjacent hook registration and pre-model execution commits batchWithNext while keeping dispatch durable', async () => {
  const hooks = new HostedHookSession(options, session, pin);
  const spy = vi.spyOn(session.authority, 'commitExtensionRecord');
  const controller = new AbortController();
  await hooks.ensureReady(controller.signal);

  const regBatchFlags = spy.mock.calls.map(([, req, , opts]) => ({
    domain: req.domain,
    state: (req.record as { run: { state: string } }).run.state,
    batchWithNext: opts?.batchWithNext ?? false,
  }));
  expect(regBatchFlags).toEqual([
    { domain: 'hook_registration', state: 'admitted', batchWithNext: true },
    { domain: 'hook_registration', state: 'running', batchWithNext: true },
    { domain: 'hook_registration', state: 'settled', batchWithNext: false },
  ]);

  spy.mockClear();
  await hooks.fire(
    HookEventName.SessionStart,
    'occ-empty',
    { source: 'startup' },
    controller.signal,
    undefined,
    undefined,
    undefined,
    { batchSettled: true },
  );
  expect(
    spy.mock.calls.map(([, req, , opts]) => ({
      state: (req.record as { run: { state: string } }).run.state,
      batchWithNext: opts?.batchWithNext ?? false,
    })),
  ).toEqual([
    { state: 'admitted', batchWithNext: true },
    { state: 'running', batchWithNext: true },
    { state: 'settled', batchWithNext: true },
  ]);

  spy.mockClear();
  await hooks.fire(
    HookEventName.UserPromptSubmit,
    'occ-cmd',
    { prompt: 'hi' },
    controller.signal,
    undefined,
    undefined,
    undefined,
    { batchSettled: true },
  );
  const cmdFlags = spy.mock.calls.map(([, req, , opts]) => {
    const rec = req.record as {
      hookId: string;
      run: { state: string; execution: string };
    };
    return {
      hookId: rec.hookId,
      execution: rec.run.execution,
      batchWithNext: opts?.batchWithNext ?? false,
    };
  });
  expect(cmdFlags).toEqual([
    { hookId: '__plan__', execution: 'intent', batchWithNext: true },
    { hookId: '__plan__', execution: 'dispatch_started', batchWithNext: true },
    { hookId: 'hook-1', execution: 'intent', batchWithNext: true },
    { hookId: 'hook-1', execution: 'dispatch_started', batchWithNext: false },
    { hookId: 'hook-1', execution: 'settled', batchWithNext: true },
    { hookId: '__plan__', execution: 'settled', batchWithNext: true },
  ]);

  const lifecycleHooks = new HostedHookSession(
    {
      ...options,
      lifecycleAuthority: () => ({ operationId: 'op-1', claimGeneration: 1 }),
    },
    session,
    pin,
  );
  spy.mockClear();
  await lifecycleHooks.fire(
    HookEventName.SessionEnd,
    'occ-lifecycle',
    { reason: 'close' },
    controller.signal,
    undefined,
    undefined,
    undefined,
    { batchSettled: true },
  );
  expect(spy.mock.calls).toHaveLength(3);
  expect(
    spy.mock.calls.every(([, , , opts]) => opts?.batchWithNext !== true),
  ).toBe(true);
});
