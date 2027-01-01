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
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  openManagedSession,
  type ManagedSession,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { createManagedHarnessHandle } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-factory.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import type { ManagedDeliverableStoreClient } from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import type { ToolCallRequestInfo } from '@qwen-code/qwen-code-core/core/turn.js';
import { HostedWorkspaceToolTurn } from './hosted-workspace-tool-turn.js';
import { WORKSPACE_CAPABILITY_DIGEST } from './managed-workspace-activation.js';

const broker = vi.hoisted(() => ({
  capabilityDigest: '',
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

describe('HostedWorkspaceToolTurn non-publication createdPrs recording', () => {
  let root: string;
  let session: ManagedSession;
  let harness: ReturnType<typeof createManagedHarnessHandle>;

  beforeEach(async () => {
    vi.resetAllMocks();
    broker.capabilityDigest = WORKSPACE_CAPABILITY_DIGEST;
    broker.backgroundProcessStatus.mockResolvedValue({ state: 'unknown' });
    for (const method of [
      broker.authorizeLifecycle,
      broker.warm,
      broker.resolveCapabilities,
      broker.acquire,
      broker.cancel,
      broker.release,
      broker.releaseMount,
      broker.acknowledge,
    ]) {
      method.mockResolvedValue(undefined);
    }
    broker.registerPublisher.mockResolvedValue('1');
    root = await mkdtemp(path.join(tmpdir(), 'hosted-tool-turn-pr-'));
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
    session = await openManagedSession({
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
    broker.readWorkspaceContext.mockResolvedValue({
      cwdRelative: '.',
      contextRevision: '1',
    });
    broker.toolMeasurements.mockResolvedValue(undefined);
    broker.releaseToolMeasurements.mockResolvedValue(undefined);
    broker.prepare.mockImplementation(async () => randomUUID());
    harness = createManagedHarnessHandle(session);
    await harness.ensureRunnable();
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function runShell(
    recordSessionPrs: ReturnType<typeof vi.fn>,
    abortAfterExecute = false,
  ) {
    const createdPrs = [
      {
        number: 99,
        url: 'https://github.com/o/r/pull/99',
        state: 'open' as const,
        headRefName: 'feat/99',
      },
    ];
    const ac = new AbortController();
    broker.execute.mockImplementation(async () => {
      if (abortAfterExecute) ac.abort(new Error('turn cancelled'));
      return {
        executionStatus: 'success',
        responseParts: [{ text: 'https://github.com/o/r/pull/99\n' }],
        createdPrs,
      };
    });

    const deliverables = {
      recordDeliverables: vi.fn(),
      uploadDeliverableContent: vi.fn(),
      recordSessionPrs,
    } as unknown as ManagedDeliverableStoreClient;

    const committedTypes: string[] = [];
    const shellTurn = new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      harness,
      'prompt',
      async (type, messageParts, model, identity) => {
        committedTypes.push(type);
        const uuid = identity?.uuid ?? randomUUID();
        await session.sink.write({
          uuid,
          parentUuid: null,
          sessionId: session.authority.sessionHeader.sessionKey.sessionId,
          timestamp: identity?.timestamp ?? new Date().toISOString(),
          type,
          cwd: root,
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
      undefined,
      undefined,
      undefined,
      { deliverables },
    );

    const toolCall: ToolCallRequestInfo = {
      name: 'write_file',
      callId: 'call-pr',
      args: { file_path: 'pr.txt', content: 'created\n' },
      isClientInitiated: false,
      prompt_id: 'prompt',
    };
    const toolParts: Part[] = [
      {
        functionCall: {
          id: toolCall.callId,
          name: toolCall.name,
          args: toolCall.args,
        },
      },
    ];

    const result = await shellTurn.execute(
      [toolCall],
      toolParts,
      'model',
      ac.signal,
    );
    return { createdPrs, committedTypes, result };
  }

  it('records createdPrs without forwarding the turn signal when the turn cancels after execution', async () => {
    const recordSessionPrs = vi.fn().mockResolvedValue(undefined);
    const { createdPrs, committedTypes } = await runShell(
      recordSessionPrs,
      true,
    );
    expect(recordSessionPrs).toHaveBeenCalledOnce();
    expect(recordSessionPrs).toHaveBeenCalledWith({ prs: createdPrs });
    expect(committedTypes).toContain('tool_result');
  });

  it('swallows recordSessionPrs failures without failing the tool turn', async () => {
    const recordSessionPrs = vi
      .fn()
      .mockRejectedValue(new Error('session store unavailable'));
    const { createdPrs, committedTypes, result } = await runShell(
      recordSessionPrs,
      false,
    );
    expect(recordSessionPrs).toHaveBeenCalledWith({ prs: createdPrs });
    expect(committedTypes).toContain('tool_result');
    expect(result).toHaveLength(1);
  });
});
