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
import type { ManagedHookCatalog } from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-protocol.js';
import { HostedWorkspaceBroker } from './hosted-workspace-broker.js';
import { HostedHookSession } from './hosted-hook-session.js';

const options = { baseUrl: 'http://127.0.0.1:9999', token: 'test' };
const pin = {
  catalogId: 'deployment',
  catalogRevision: 1,
  definitionDigest: 'a'.repeat(64),
};

let root: string;
let session: ManagedSession;
let catalog: ManagedHookCatalog;

async function openFreshSession(dir: string): Promise<ManagedSession> {
  const key = {
    tenantId: 'tenant',
    workspaceId: 'workspace',
    sessionId: randomUUID(),
  };
  const resources = LocalManagedSessionResourceStore.create({
    runtimeBaseDir: dir,
    sessionKey: key,
  });
  return openManagedSession({
    runtimeBaseDir: dir,
    cwd: dir,
    transcriptPath: path.join(dir, `${key.sessionId}.jsonl`),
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
}

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'qwen-hosted-hooks-child-'));
  session = await openFreshSession(root);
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
  vi.spyOn(HostedWorkspaceBroker.prototype, 'hookControl').mockImplementation(
    async (operation) => ({
      operationId: operation.operationId,
      state: 'settled',
      catalog: structuredClone(catalog),
    }),
  );
});

afterEach(async () => {
  await session.close();
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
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
  await expect(
    childHooks.ensureReady(new AbortController().signal),
  ).rejects.toThrow('External package children cannot execute process Hooks.');

  const promptSession = await openFreshSession(root);
  try {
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
      promptSession,
      pin,
      undefined,
      () => false,
      undefined,
      true,
    );
    await expect(
      promptChildHooks.ensureReady(new AbortController().signal),
    ).resolves.toBeUndefined();
  } finally {
    await promptSession.close();
  }
});
