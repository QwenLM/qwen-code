/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  openManagedSession,
  type ManagedSession,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { createManagedHarnessHandle } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-factory.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import { decodeDelegationLaunchEnvelope } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-delegation-operations.js';
import { ManagedSessionConflictError } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-authority.js';
import { HostedChildAgentSession } from './hosted-child-agent-session.js';
import {
  admitHostedDelegation,
  hostedDelegationArgumentError,
  hostedDelegationTool,
} from './hosted-session-delegation.js';

let root: string;
let session: ManagedSession;
let children: HostedChildAgentSession;
let sessionKey: { tenantId: string; workspaceId: string; sessionId: string };

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'hosted-delegation-stack-'));
  sessionKey = {
    tenantId: 'tenant-1',
    workspaceId: 'workspace-a',
    sessionId: `parent-${randomUUID()}`,
  };
  const resources = LocalManagedSessionResourceStore.create({
    runtimeBaseDir: root,
    sessionKey,
  });
  session = await openManagedSession({
    runtimeBaseDir: root,
    cwd: root,
    transcriptPath: path.join(root, 'transcript.jsonl'),
    sessionId: sessionKey.sessionId,
    sessionKey,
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
  children = new HostedChildAgentSession(
    { authority: session.authority, resources: session.resources },
    sessionKey,
  );
  await createManagedHarnessHandle(session).ensureCheckpoint();
});

afterEach(async () => {
  await session.close();
  await rm(root, { recursive: true, force: true });
});

describe('hosted local stacked worktree delegation', () => {
  it('exposes baseSessionId and dependsOnSessionIds only when local worktree delegation is enabled', () => {
    expect(hostedDelegationTool(false, false)).toBeUndefined();
    const crossOnly = hostedDelegationTool(true, false)?.parametersJsonSchema;
    expect(crossOnly).toHaveProperty('properties.workspace');
    expect(crossOnly).not.toHaveProperty('properties.baseSessionId');
    expect(crossOnly).not.toHaveProperty('properties.dependsOnSessionIds');

    const localOnly = hostedDelegationTool(false, true)?.parametersJsonSchema;
    expect(localOnly).toHaveProperty('properties.baseSessionId');
    expect(localOnly).toHaveProperty('properties.dependsOnSessionIds');
    expect(localOnly).not.toHaveProperty('properties.name');

    const both = hostedDelegationTool(true, true)?.parametersJsonSchema;
    expect(both).toHaveProperty('properties.baseSessionId');
    expect(both).toHaveProperty('properties.dependsOnSessionIds');
  });

  it('validates the closed stacked projection and rejects self, cross-workspace and invalid IDs', () => {
    const base = { isolation: 'worktree', prompt: 'Build' };
    const sixteen = Array.from({ length: 16 }, (_, i) => `child-${i}`);
    for (const valid of [
      { ...base, baseSessionId: 'child-a' },
      { ...base, dependsOnSessionIds: ['child-a', 'child-a'] },
      {
        ...base,
        baseSessionId: 'child-a',
        dependsOnSessionIds: ['child-b', 'child-a'],
      },
      { ...base, baseSessionId: 'child-0', dependsOnSessionIds: sixteen },
    ]) {
      expect(
        hostedDelegationArgumentError(valid, 'workspace-a', session.authority),
      ).toBeUndefined();
    }

    for (const invalid of [
      { ...base, baseSessionId: sessionKey.sessionId },
      { ...base, dependsOnSessionIds: [sessionKey.sessionId] },
      { ...base, baseSessionId: null },
      { ...base, baseSessionId: '' },
      { ...base, baseSessionId: ' child-a' },
      { ...base, baseSessionId: 'child-a ' },
      { ...base, baseSessionId: 'child\na' },
      { ...base, baseSessionId: 'x'.repeat(257) },
      { ...base, dependsOnSessionIds: [] },
      { ...base, dependsOnSessionIds: 'child-a' },
      { ...base, dependsOnSessionIds: [123] },
      { ...base, dependsOnSessionIds: Array.from({ length: 17 }, () => 'a') },
      { ...base, baseSessionId: 'child-extra', dependsOnSessionIds: sixteen },
      { ...base, baseRef: 'main' },
      {
        workspace: 'workspace-b',
        prompt: 'Cross',
        baseSessionId: 'child-a',
      },
      {
        workspace: 'workspace-b',
        prompt: 'Cross',
        dependsOnSessionIds: ['child-a'],
      },
      {
        workspace: 'workspace-a',
        sessionId: 'child-a',
        prompt: 'Continue',
        baseSessionId: 'child-a',
      },
    ]) {
      expect(
        hostedDelegationArgumentError(
          invalid,
          'workspace-a',
          session.authority,
        ),
      ).toBeDefined();
    }

    const overMerged = hostedDelegationArgumentError(
      { ...base, baseSessionId: 'child-extra', dependsOnSessionIds: sixteen },
      'workspace-a',
      session.authority,
    );
    expect(overMerged).toContain(
      'at most 16 distinct non-self IDs in total including baseSessionId',
    );
    expect(overMerged).toContain('duplicates allowed');
  });

  it('persists stacked references in the launch envelope and rejects altered replay input', async () => {
    const args = {
      isolation: 'worktree',
      prompt: 'Stack on A',
      baseSessionId: 'child-a',
      dependsOnSessionIds: ['child-b', 'child-a'],
    };
    const first = await admitHostedDelegation(children, {
      childRunId: 'prompt:call-stack',
      ownerScopeId: sessionKey.sessionId,
      authority: session.authority,
      completion: 'sent',
      sourcePromptId: 'prompt',
      args,
      available: true,
      closing: false,
    });
    expect('inputRef' in first).toBe(true);
    if (!('inputRef' in first)) return;
    expect(
      decodeDelegationLaunchEnvelope(
        await session.resources.read(first.inputRef),
      ),
    ).toEqual({
      sourcePromptId: 'prompt',
      targetWorkspaceId: 'workspace-a',
      targetSessionId: null,
      name: null,
      isolation: 'worktree',
      prompt: 'Stack on A',
      baseSessionId: 'child-a',
      dependsOnSessionIds: ['child-b', 'child-a'],
    });

    // Identical replay succeeds without rewriting the launch record.
    const replay = await admitHostedDelegation(children, {
      childRunId: 'prompt:call-stack',
      ownerScopeId: sessionKey.sessionId,
      authority: session.authority,
      completion: 'sent',
      sourcePromptId: 'prompt',
      args,
      available: true,
      closing: false,
    });
    expect(replay).toEqual(first);

    // Changing baseSessionId or dependsOnSessionIds on replay conflicts.
    await expect(
      admitHostedDelegation(children, {
        childRunId: 'prompt:call-stack',
        ownerScopeId: sessionKey.sessionId,
        authority: session.authority,
        completion: 'sent',
        sourcePromptId: 'prompt',
        args: { ...args, baseSessionId: 'child-c' },
        available: true,
        closing: false,
      }),
    ).rejects.toThrow(ManagedSessionConflictError);
  });
});
