/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Part } from '@google/genai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HookEventName } from '@qwen-code/qwen-code-core/hooks/types.js';
import type { ToolCallRequestInfo } from '@qwen-code/qwen-code-core/core/turn.js';
import {
  openManagedSession,
  type ManagedSession,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { createManagedHarnessHandle } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-factory.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import type {
  ManagedDeliverableRecord,
  ManagedDeliverableRecordItem,
  ManagedDeliverableStoreClient,
} from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import type { DeliverableFileChunkResult } from './managed-runtime-provider-protocol.js';
import type { HostedHookSession } from './hosted-hook-session.js';
import {
  createHostedDeliverableTrackingState,
  type HostedDeliverableTrackingState,
} from './hosted-deliverable-publisher.js';
import { HostedWorkspaceToolTurn } from './hosted-workspace-tool-turn.js';

const broker = vi.hoisted(() => ({
  fileHistory: vi.fn(),
  warm: vi.fn().mockResolvedValue(undefined),
  acquire: vi.fn().mockResolvedValue(undefined),
  prepare: vi.fn(),
  execute: vi.fn(),
  cancel: vi.fn().mockResolvedValue(undefined),
  release: vi.fn().mockResolvedValue(undefined),
  readDeliverableFileChunk: vi.fn(),
}));

vi.mock('./hosted-workspace-broker.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./hosted-workspace-broker.js')>()),
  HostedWorkspaceBroker: class {
    resolveCapabilities = async () => {};
    readonly runtimeSessionId = 'prompt-deliverables';
    readonly capabilityDigest = `sha256:${'a'.repeat(64)}`;
    readonly runtime = {
      bindingId: 'binding-1',
      generation: '1',
      provisionerKind: 'local-process',
    };
    fileHistory = broker.fileHistory;
    warm = broker.warm;
    acquire = broker.acquire;
    prepare = broker.prepare;
    execute = broker.execute;
    cancel = broker.cancel;
    release = broker.release;
    readDeliverableFileChunk = broker.readDeliverableFileChunk;
  },
}));

async function collectBody(
  body: Uint8Array | ReadableStream<Uint8Array>,
): Promise<Buffer> {
  if (body instanceof Uint8Array) return Buffer.from(body);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

describe('HostedWorkspaceToolTurn deliverables & record_artifact gating', () => {
  let rootDir: string;
  let session: ManagedSession;
  let sessionKey: { tenantId: string; workspaceId: string; sessionId: string };
  let recordedItems: Array<{
    promptId?: string;
    items: readonly ManagedDeliverableRecordItem[];
  }>;
  let uploadedBytes: Array<{
    deliverableId: string;
    bytes: Buffer;
    mimeType?: string;
  }>;
  let deliverablesStore: ManagedDeliverableStoreClient;

  beforeEach(async () => {
    vi.resetAllMocks();
    vi.unstubAllEnvs();
    broker.warm.mockResolvedValue(undefined);
    broker.acquire.mockResolvedValue(undefined);
    broker.cancel.mockResolvedValue(undefined);
    broker.release.mockResolvedValue(undefined);
    rootDir = await mkdtemp(path.join(tmpdir(), 'qwen-hosted-deliverables-'));
    sessionKey = {
      tenantId: 'tenant-1',
      workspaceId: 'workspace-1',
      sessionId: randomUUID(),
    };
    const resources = LocalManagedSessionResourceStore.create({
      runtimeBaseDir: rootDir,
      sessionKey,
    });
    session = await openManagedSession({
      runtimeBaseDir: rootDir,
      cwd: rootDir,
      transcriptPath: path.join(rootDir, 'transcript.jsonl'),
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
    await createManagedHarnessHandle(session).ensureCheckpoint();
    recordedItems = [];
    uploadedBytes = [];
    deliverablesStore = {
      async recordDeliverables(req) {
        recordedItems.push({
          promptId: req.promptId,
          items: req.deliverables,
        });
        return {
          turnId: 'turn-1',
          deliverables: req.deliverables.map(
            (item, idx): ManagedDeliverableRecord => ({
              id: `deliv_${recordedItems.length}_${idx + 1}`,
              revision: 1,
              storage: item.storage ?? 'workspace',
              content_status: item.contentStatus ?? 'none',
              workspace_path: item.workspacePath,
            }),
          ),
        };
      },
      async uploadDeliverableContent(req) {
        const bytes = await collectBody(req.body);
        uploadedBytes.push({
          deliverableId: req.deliverableId,
          bytes,
          mimeType: req.mimeType,
        });
        return {
          id: req.deliverableId,
          revision: 1,
          storage: 'workspace',
          content_status: 'available',
          size_bytes: bytes.byteLength,
          sha256: createHash('sha256').update(bytes).digest('hex'),
        };
      },
    };
    broker.fileHistory.mockResolvedValue({
      ownerSessionId: sessionKey.sessionId,
      snapshots: [],
      files: {},
    });
    let prepareSeq = 0;
    broker.prepare.mockImplementation(async () => `exec-${++prepareSeq}`);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await session?.close();
    await rm(rootDir, { recursive: true, force: true });
  });

  function createTurn(options: {
    profile?: string;
    recordArtifactEnabled?: boolean;
    deliverableMaxContentBytes?: number;
    deliverableTracking?: HostedDeliverableTrackingState;
    hooks?: HostedHookSession;
  }): HostedWorkspaceToolTurn {
    return new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      createManagedHarnessHandle(session),
      'prompt-deliverables',
      async (type, parts, model, identity) => {
        const uuid = identity?.uuid ?? randomUUID();
        await session.sink.write({
          uuid,
          parentUuid: null,
          sessionId: sessionKey.sessionId,
          daemonPromptId: 'prompt-deliverables',
          timestamp: identity?.timestamp ?? new Date().toISOString(),
          model,
          type,
          cwd: rootDir,
          version: 'test',
          message: { role: type === 'assistant' ? 'model' : 'user', parts },
        });
        return uuid;
      },
      () => true,
      undefined,
      undefined,
      undefined,
      {
        profile: options.profile ?? 'hosted-workspace-files/1',
        deliverables: deliverablesStore,
        deliverableTracking: options.deliverableTracking,
        recordArtifactEnabled: options.recordArtifactEnabled,
        deliverableMaxContentBytes: options.deliverableMaxContentBytes,
        hooks: options.hooks,
      },
    );
  }

  function toolCall(
    name: string,
    callId: string,
    args: Record<string, unknown>,
  ): ToolCallRequestInfo {
    return {
      name,
      callId,
      args,
      isClientInitiated: false,
      prompt_id: 'prompt-deliverables',
    } as ToolCallRequestInfo;
  }

  it('keeps frozen WorkspaceToolProfiles default declarations unchanged when record_artifact is off', async () => {
    for (const profile of [
      'hosted-workspace-files/1',
      'hosted-workspace-external-files/1',
      'hosted-workspace-read/1',
    ]) {
      const turn = createTurn({ profile });
      const names = (await turn.declarations(new AbortController().signal)).map(
        (d) => d.name,
      );
      expect(names).not.toContain('record_artifact');
    }
  });

  it('declares opt-in record_artifact on writable profiles while excluding hosted-workspace-read/1 and external-files/1', async () => {
    const filesTurn = createTurn({
      profile: 'hosted-workspace-files/1',
      recordArtifactEnabled: true,
    });
    expect(
      (await filesTurn.declarations(new AbortController().signal)).map(
        (d) => d.name,
      ),
    ).toContain('record_artifact');

    const readTurn = createTurn({
      profile: 'hosted-workspace-read/1',
      recordArtifactEnabled: true,
    });
    expect(
      (await readTurn.declarations(new AbortController().signal)).map(
        (d) => d.name,
      ),
    ).not.toContain('record_artifact');

    const externalTurn = createTurn({
      profile: 'hosted-workspace-external-files/1',
      recordArtifactEnabled: true,
    });
    expect(
      (await externalTurn.declarations(new AbortController().signal)).map(
        (d) => d.name,
      ),
    ).not.toContain('record_artifact');
  });

  it('publishes write_file deliverables and streams workspace bytes without polluting tool outcome', async () => {
    const reportBytes = Buffer.from('# Quarterly Report\n');
    broker.execute.mockResolvedValueOnce({
      executionStatus: 'success',
      responseParts: [
        { type: 'text', text: 'Successfully created and wrote to new file.' },
      ],
      artifacts: [
        {
          title: 'report.md',
          kind: 'file',
          storage: 'workspace',
          workspacePath: 'reports/report.md',
          mimeType: 'text/markdown',
          sizeBytes: reportBytes.byteLength,
        },
      ],
    });
    broker.readDeliverableFileChunk.mockResolvedValueOnce({
      status: 'ok',
      workspacePath: 'reports/report.md',
      sizeBytes: reportBytes.byteLength,
      offset: 0,
      bytesBase64: reportBytes.toString('base64'),
      eof: true,
      fingerprint: 'fp-report',
      mimeType: 'text/markdown',
    } satisfies DeliverableFileChunkResult);

    const turn = createTurn({ profile: 'hosted-workspace-files/1' });
    const signal = new AbortController().signal;
    await turn.declarations(signal);
    const call = toolCall('write_file', 'call-write-1', {
      file_path: 'reports/report.md',
      content: reportBytes.toString('utf8'),
    });
    const parts: Part[] = [
      { functionCall: { id: call.callId, name: call.name, args: call.args } },
    ];

    const responses = await turn.execute([call], parts, 'test-model', signal);
    expect(responses).toHaveLength(1);
    expect(responses[0]?.functionResponse?.response).not.toHaveProperty(
      'artifacts',
    );
    expect(recordedItems).toHaveLength(1);
    expect(recordedItems[0]).toEqual({
      promptId: 'prompt-deliverables',
      items: [
        expect.objectContaining({
          title: 'report.md',
          storage: 'workspace',
          source: 'tool',
          workspacePath: 'reports/report.md',
          toolName: 'write_file',
          toolCallId: 'call-write-1',
        }),
      ],
    });
    expect(uploadedBytes).toHaveLength(1);
    expect(uploadedBytes[0]!.bytes.equals(reportBytes)).toBe(true);
  });

  it('consumes PostToolUse and PostToolUseFailure hookSpecificOutput.artifacts[] including oversized workspace files', async () => {
    const chartBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]);
    broker.execute
      .mockResolvedValueOnce({
        executionStatus: 'success',
        responseParts: [{ type: 'text', text: 'read ok' }],
      })
      .mockResolvedValueOnce({
        executionStatus: 'error',
        responseParts: [{ type: 'text', text: 'failed read' }],
        error: { message: 'missing file' },
      });
    broker.readDeliverableFileChunk
      .mockResolvedValueOnce({
        status: 'ok',
        workspacePath: 'out/chart.png',
        sizeBytes: chartBytes.byteLength,
        offset: 0,
        bytesBase64: chartBytes.toString('base64'),
        eof: true,
        fingerprint: 'fp-chart',
        mimeType: 'image/png',
      } satisfies DeliverableFileChunkResult)
      .mockResolvedValueOnce({
        status: 'oversized',
        workspacePath: 'out/huge.bin',
        sizeBytes: 50 * 1024 * 1024,
      } satisfies DeliverableFileChunkResult);

    const fire = vi.fn(async (event: HookEventName) => {
      if (event === HookEventName.PostToolUse) {
        return {
          hookSpecificOutput: {
            artifacts: [
              {
                title: 'chart.png',
                kind: 'image',
                storage: 'workspace',
                workspacePath: 'out/chart.png',
              },
              {
                title: 'huge.bin',
                kind: 'file',
                storage: 'workspace',
                workspacePath: 'out/huge.bin',
              },
            ],
          },
        };
      }
      if (event === HookEventName.PostToolUseFailure) {
        return {
          hookSpecificOutput: {
            artifacts: [
              {
                title: 'Failure Report',
                kind: 'link',
                storage: 'external_url',
                url: 'https://example.com/builds/99',
              },
            ],
          },
        };
      }
      return undefined;
    });
    const fakeHooks = {
      broker: {
        resolveCapabilities: async () => {},
        runtimeSessionId: 'hooks-owner',
        capabilityDigest: `sha256:${'a'.repeat(64)}`,
        runtime: {
          bindingId: 'binding-1',
          generation: '1',
          provisionerKind: 'local-process',
        },
        fileHistory: broker.fileHistory,
        warm: broker.warm,
        acquire: broker.acquire,
        prepare: broker.prepare,
        execute: broker.execute,
        cancel: broker.cancel,
        release: broker.release,
        readDeliverableFileChunk: broker.readDeliverableFileChunk,
      },
      fire,
      acquire: vi.fn().mockResolvedValue(undefined),
      drain: vi.fn().mockResolvedValue(undefined),
      ensureReady: vi.fn().mockResolvedValue(undefined),
      hasHooks: vi.fn().mockReturnValue(true),
      close: vi.fn().mockResolvedValue(undefined),
    } as unknown as HostedHookSession;

    const turn = createTurn({
      profile: 'hosted-workspace-files/1',
      hooks: fakeHooks,
    });
    const signal = new AbortController().signal;
    await turn.declarations(signal);

    const okCall = toolCall('read_file', 'call-read-ok', {
      file_path: 'a.txt',
    });
    const failCall = toolCall('read_file', 'call-read-fail', {
      file_path: 'missing.txt',
    });
    const responses = await turn.execute(
      [okCall, failCall],
      [
        {
          functionCall: {
            id: okCall.callId,
            name: okCall.name,
            args: okCall.args,
          },
        },
        {
          functionCall: {
            id: failCall.callId,
            name: failCall.name,
            args: failCall.args,
          },
        },
      ],
      'test-model',
      signal,
    );

    // Neither hook artifact nor oversized workspace file interrupts tool completion.
    expect(responses).toHaveLength(2);
    expect(recordedItems).toHaveLength(3);
    expect(recordedItems[0]!.items[0]).toMatchObject({
      source: 'hook',
      hookEventName: HookEventName.PostToolUse,
      toolCallId: 'call-read-ok',
      toolName: 'read_file',
      workspacePath: 'out/chart.png',
    });
    expect(recordedItems[1]!.items[0]).toMatchObject({
      source: 'hook',
      hookEventName: HookEventName.PostToolUse,
      workspacePath: 'out/huge.bin',
      contentStatus: 'oversized',
      sizeBytes: 50 * 1024 * 1024,
    });
    expect(recordedItems[2]!.items[0]).toMatchObject({
      source: 'hook',
      hookEventName: HookEventName.PostToolUseFailure,
      toolCallId: 'call-read-fail',
      storage: 'external_url',
      url: 'https://example.com/builds/99',
    });
    expect(uploadedBytes).toHaveLength(1);
    expect(uploadedBytes[0]!.bytes.equals(chartBytes)).toBe(true);
  });

  it('executes opt-in record_artifact and publishes its artifact metadata and content', async () => {
    const csvBytes = Buffer.from('col1,col2\n1,2\n');
    broker.execute.mockResolvedValueOnce({
      executionStatus: 'success',
      responseParts: [{ type: 'text', text: 'Recorded artifact "data.csv".' }],
      artifacts: [
        {
          title: 'data.csv',
          kind: 'file',
          storage: 'workspace',
          workspacePath: 'data.csv',
          sizeBytes: csvBytes.byteLength,
        },
      ],
    });
    broker.readDeliverableFileChunk.mockResolvedValueOnce({
      status: 'ok',
      workspacePath: 'data.csv',
      sizeBytes: csvBytes.byteLength,
      offset: 0,
      bytesBase64: csvBytes.toString('base64'),
      eof: true,
      fingerprint: 'fp-csv',
      mimeType: 'text/csv',
    } satisfies DeliverableFileChunkResult);

    const turn = createTurn({
      profile: 'hosted-workspace-files/1',
      recordArtifactEnabled: true,
    });
    const signal = new AbortController().signal;
    await turn.declarations(signal);
    const call = toolCall('record_artifact', 'call-rec-1', {
      title: 'Sales Data',
      workspacePath: 'data.csv',
    });
    const responses = await turn.execute(
      [call],
      [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
      'test-model',
      signal,
    );
    expect(responses).toHaveLength(1);
    expect(responses[0]?.functionResponse?.response).toMatchObject({
      executionStatus: 'success',
    });
    expect(recordedItems).toHaveLength(1);
    expect(recordedItems[0]!.items[0]).toMatchObject({
      title: 'data.csv',
      source: 'tool',
      toolName: 'record_artifact',
      toolCallId: 'call-rec-1',
      workspacePath: 'data.csv',
    });
    expect(uploadedBytes).toHaveLength(1);
    expect(uploadedBytes[0]!.bytes.equals(csvBytes)).toBe(true);
  });

  it('skips updateOnly probes for untracked source edits when record_artifact is disabled, but updates previously recorded deliverables', async () => {
    const reportBytes = Buffer.from('# v1\n');
    const reportV2Bytes = Buffer.from('# v2\n');
    broker.execute
      .mockResolvedValueOnce({
        executionStatus: 'success',
        responseParts: [{ type: 'text', text: 'edited app.ts' }],
        artifacts: [
          {
            title: 'app.ts',
            kind: 'file',
            storage: 'workspace',
            workspacePath: 'src/app.ts',
            updateOnly: true,
          },
        ],
      })
      .mockResolvedValueOnce({
        executionStatus: 'success',
        responseParts: [{ type: 'text', text: 'wrote report.md' }],
        artifacts: [
          {
            title: 'report.md',
            kind: 'file',
            storage: 'workspace',
            workspacePath: 'reports/report.md',
          },
        ],
      })
      .mockResolvedValueOnce({
        executionStatus: 'success',
        responseParts: [{ type: 'text', text: 'updated report.md' }],
        artifacts: [
          {
            title: 'report.md',
            kind: 'file',
            storage: 'workspace',
            workspacePath: 'reports/report.md',
            updateOnly: true,
          },
        ],
      });
    broker.readDeliverableFileChunk
      .mockResolvedValueOnce({
        status: 'ok',
        workspacePath: 'reports/report.md',
        sizeBytes: reportBytes.byteLength,
        offset: 0,
        bytesBase64: reportBytes.toString('base64'),
        eof: true,
        fingerprint: 'fp-v1',
        mimeType: 'text/markdown',
      } satisfies DeliverableFileChunkResult)
      .mockResolvedValueOnce({
        status: 'ok',
        workspacePath: 'reports/report.md',
        sizeBytes: reportV2Bytes.byteLength,
        offset: 0,
        bytesBase64: reportV2Bytes.toString('base64'),
        eof: true,
        fingerprint: 'fp-v2',
        mimeType: 'text/markdown',
      } satisfies DeliverableFileChunkResult);

    const turn = createTurn({
      profile: 'hosted-workspace-files/1',
      deliverableTracking: createHostedDeliverableTrackingState(true),
    });
    const signal = new AbortController().signal;
    await turn.declarations(signal);
    const calls = [
      toolCall('edit', 'call-edit-ts', { file_path: 'src/app.ts' }),
      toolCall('write_file', 'call-write-md', {
        file_path: 'reports/report.md',
      }),
      toolCall('write_file', 'call-update-md', {
        file_path: 'reports/report.md',
      }),
    ];
    await turn.execute(
      calls,
      calls.map((c) => ({
        functionCall: { id: c.callId, name: c.name, args: c.args },
      })),
      'test-model',
      signal,
    );

    // Ordinary src/app.ts edit skipped recordDeliverables completely;
    // reports/report.md was recorded once and then updated via updateOnly probe.
    expect(recordedItems.map((entry) => entry.items[0]?.workspacePath)).toEqual(
      ['reports/report.md', 'reports/report.md'],
    );
    expect(recordedItems[1]?.items[0]?.updateOnly).toBe(true);
    expect(uploadedBytes).toHaveLength(2);
  });

  it('skips untracked updateOnly probes even when record_artifact and hooks are enabled, and preserves tracked paths across turns', async () => {
    const v1 = Buffer.from('export const v = 1;\n');
    const v2 = Buffer.from('export const v = 2;\n');
    const fakeHooks = {
      broker: {
        resolveCapabilities: async () => {},
        runtimeSessionId: 'hooks-owner',
        capabilityDigest: `sha256:${'a'.repeat(64)}`,
        runtime: {
          bindingId: 'binding-1',
          generation: '1',
          provisionerKind: 'local-process',
        },
        fileHistory: broker.fileHistory,
        warm: broker.warm,
        acquire: broker.acquire,
        prepare: broker.prepare,
        execute: broker.execute,
        cancel: broker.cancel,
        release: broker.release,
        readDeliverableFileChunk: broker.readDeliverableFileChunk,
      },
      fire: vi.fn().mockResolvedValue(undefined),
      acquire: vi.fn().mockResolvedValue(undefined),
      drain: vi.fn().mockResolvedValue(undefined),
      ensureReady: vi.fn().mockResolvedValue(undefined),
      hasHooks: vi.fn().mockReturnValue(true),
      close: vi.fn().mockResolvedValue(undefined),
    } as unknown as HostedHookSession;

    broker.execute
      .mockResolvedValueOnce({
        executionStatus: 'success',
        responseParts: [{ type: 'text', text: 'edited app.ts' }],
        artifacts: [
          {
            title: 'app.ts',
            kind: 'file',
            storage: 'workspace',
            workspacePath: 'src/app.ts',
            updateOnly: true,
          },
        ],
      })
      .mockResolvedValueOnce({
        executionStatus: 'success',
        responseParts: [{ type: 'text', text: 'recorded app.ts' }],
        artifacts: [
          {
            title: 'app.ts',
            kind: 'file',
            storage: 'workspace',
            workspacePath: 'src/app.ts',
          },
        ],
      })
      .mockResolvedValueOnce({
        executionStatus: 'success',
        responseParts: [{ type: 'text', text: 'edited other.ts' }],
        artifacts: [
          {
            title: 'other.ts',
            kind: 'file',
            storage: 'workspace',
            workspacePath: 'src/other.ts',
            updateOnly: true,
          },
        ],
      })
      .mockResolvedValueOnce({
        executionStatus: 'success',
        responseParts: [{ type: 'text', text: 'updated app.ts' }],
        artifacts: [
          {
            title: 'app.ts',
            kind: 'file',
            storage: 'workspace',
            workspacePath: 'src/app.ts',
            updateOnly: true,
          },
        ],
      });
    broker.readDeliverableFileChunk
      .mockResolvedValueOnce({
        status: 'ok',
        workspacePath: 'src/app.ts',
        sizeBytes: v1.byteLength,
        offset: 0,
        bytesBase64: v1.toString('base64'),
        eof: true,
        fingerprint: 'fp-app-v1',
        mimeType: 'text/typescript',
      } satisfies DeliverableFileChunkResult)
      .mockResolvedValueOnce({
        status: 'ok',
        workspacePath: 'src/app.ts',
        sizeBytes: v2.byteLength,
        offset: 0,
        bytesBase64: v2.toString('base64'),
        eof: true,
        fingerprint: 'fp-app-v2',
        mimeType: 'text/typescript',
      } satisfies DeliverableFileChunkResult);

    const tracking = createHostedDeliverableTrackingState(true);
    const signal = new AbortController().signal;

    // Turn 1: untracked edit skips probe even with record_artifact + hooks on;
    // explicit record_artifact then registers src/app.ts in shared tracking.
    const turn1 = createTurn({
      profile: 'hosted-workspace-files/1',
      recordArtifactEnabled: true,
      deliverableTracking: tracking,
      hooks: fakeHooks,
    });
    await turn1.declarations(signal);
    const turn1Calls = [
      toolCall('edit', 'call-edit-untracked', { file_path: 'src/app.ts' }),
      toolCall('record_artifact', 'call-record-app', {
        title: 'app.ts',
        workspacePath: 'src/app.ts',
      }),
    ];
    await turn1.execute(
      turn1Calls,
      turn1Calls.map((c) => ({
        functionCall: { id: c.callId, name: c.name, args: c.args },
      })),
      'test-model',
      signal,
    );

    // Turn 2: fresh turn instance sharing session tracking skips untracked
    // src/other.ts but updates tracked src/app.ts.
    const turn2 = createTurn({
      profile: 'hosted-workspace-files/1',
      recordArtifactEnabled: true,
      deliverableTracking: tracking,
      hooks: fakeHooks,
    });
    await turn2.declarations(signal);
    const turn2Calls = [
      toolCall('edit', 'call-edit-other', { file_path: 'src/other.ts' }),
      toolCall('edit', 'call-edit-tracked', { file_path: 'src/app.ts' }),
    ];
    await turn2.execute(
      turn2Calls,
      turn2Calls.map((c) => ({
        functionCall: { id: c.callId, name: c.name, args: c.args },
      })),
      'test-model',
      signal,
    );

    expect(recordedItems.map((entry) => entry.items[0]?.workspacePath)).toEqual(
      ['src/app.ts', 'src/app.ts'],
    );
    expect(recordedItems[0]?.items[0]?.updateOnly).toBeUndefined();
    expect(recordedItems[1]?.items[0]?.updateOnly).toBe(true);
    expect(uploadedBytes).toHaveLength(2);
    expect(uploadedBytes[1]!.bytes.equals(v2)).toBe(true);
  });
});
