/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createManagedLocalSubSessionCoordinator,
  createManagedLocalSubSessionCoordinatorFromWebOptions,
} from './managed-local-sub-session.js';
import {
  createManagedLocalSubSessionClient,
  type ManagedLocalSubSessionClient,
  type ManagedStreamFrame,
} from './managed-local-sub-session-client.js';
import { createFileSubSessionTaskRegistry } from './sub-session-task-registry.js';
import {
  chunk,
  makeFakeBridge,
  turnComplete,
} from './__tests__/create-sub-session-fakes.js';

vi.mock('./support/utils/stdioHelpers.js', () => ({
  writeStderrLine: () => {},
}));

const { createSubSessionLauncher } = await import('./create-sub-session.js');

const WS = '/tmp/ws-dw1-managed';
const SECRET_SIGNING = 'secret-dw1-signing-never-leak';
const SECRET_MGMT = 'secret-dw1-mgmt-never-leak';

function makeStubManagedClient(
  overrides: Partial<ManagedLocalSubSessionClient> = {},
): ManagedLocalSubSessionClient {
  return {
    productScope: 'scope-dw1',
    tenantId: 'tenant-dw1',
    agentId: 'qwen-code',
    getWorkspace: vi.fn(async (workspaceId: string) => ({
      workspaceId,
      displayName: 'Managed Alpha',
      state: 'ACTIVE',
      canCreateSessions: true,
    })),
    getSessionOptions: vi.fn(async () => ({
      approvalMode: 'yolo',
      availableApprovalModes: ['default', 'auto-edit', 'yolo'],
      modelSelectionSupported: true,
      reasoningEffortSupported: true,
    })),
    checkPersonalWorkerAvailability: vi.fn(async () => undefined),
    createSession: vi.fn(async () => ({
      sessionId: 'ms_int_1',
      turnId: 'mt_int_1',
    })),
    getSession: vi.fn(async (sessionId: string) => ({
      sessionId,
      status: 'active',
      lastSequence: 0,
      workspaceId: 'ws_alpha',
      workspaceDisplayName: 'Managed Alpha',
      approvalMode: 'default',
    })),
    getSessionApproval: vi.fn(async () => ({
      approvalMode: 'default',
      availableApprovalModes: ['default', 'auto-edit'],
    })),
    submitTurn: vi.fn(async (input) => ({
      sessionId: input.sessionId,
      turnId: 'mt_int_2',
    })),
    cancelTurn: vi.fn(async () => undefined),
    queryTranscript: vi.fn(async () => ({
      items: [],
      events: [],
      coveredSequence: 0,
      lastSequence: 0,
    })),
    queryActions: vi.fn(async () => []),
    streamEvents: vi.fn(async function* (): AsyncIterable<ManagedStreamFrame> {
      yield {
        kind: 'event',
        event: {
          sequenceId: 1,
          turnId: 'mt_int_1',
          type: 'item.output_text.delta',
          data: { text: 'managed result ok' },
        },
      };
      yield {
        kind: 'event',
        event: {
          sequenceId: 2,
          turnId: 'mt_int_1',
          type: 'turn.completed',
          data: {},
        },
      };
    }),
    ...overrides,
  };
}

describe('createSubSessionLauncher — Managed workspace delegation (DW1 Slice 1)', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(tmpdir(), 'dw1-managed-sub-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('degrades cleanly when --managed is disabled and NEVER falls back to local WorkspaceRegistry', async () => {
    const fake = makeFakeBridge();
    const resolveWorkspace = vi.fn(() => {
      throw new Error('local WorkspaceRegistry must not be consulted');
    });
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
      runtimeBaseDir: root,
      resolveWorkspace,
      isTrusted: () => true,
    });

    await expect(
      launcher.resolveDestination('parent-1', 'managed:ws_alpha'),
    ).rejects.toThrow(/qwen serve --managed/);
    await expect(
      launcher.launch({
        callerSessionId: 'parent-1',
        prompt: 'hello',
        completion: 'first-turn',
        workspace: 'managed:ws_alpha',
        workspaceGeneration: '11111111-1111-4111-8111-111111111111',
      }),
    ).rejects.toThrow(/qwen serve --managed/);
    expect(resolveWorkspace).not.toHaveBeenCalled();
  });

  it('refuses untrusted local callers before contacting the Managed control plane', async () => {
    const fake = makeFakeBridge();
    const client = makeStubManagedClient();
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
      runtimeBaseDir: root,
      isTrusted: () => false,
      managedLocal: createManagedLocalSubSessionCoordinator({ client }),
    });

    await expect(
      launcher.resolveDestination('parent-1', 'managed:ws_alpha'),
    ).rejects.toThrow(/not trusted/i);
    expect(client.getWorkspace).not.toHaveBeenCalled();
  });

  it('refuses --team / --managed-only mode fail-closed', async () => {
    const fake = makeFakeBridge();
    const resolveWorkspace = vi.fn();
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
      runtimeBaseDir: root,
      resolveWorkspace,
      isTrusted: () => true,
      managedLocal: createManagedLocalSubSessionCoordinatorFromWebOptions({
        javaUrl: 'http://127.0.0.1:8080',
        signingKey: SECRET_SIGNING,
        tenantId: 't',
        actorId: 'a',
        agentId: 'qwen-code',
        productScope: 'scope',
        managedOnly: true,
      }),
    });

    await expect(
      launcher.resolveDestination('parent-1', 'managed:ws_alpha'),
    ).rejects.toThrow(/--team/i);
    expect(resolveWorkspace).not.toHaveBeenCalled();
  });

  it('runs first-turn, sent + notifyOnCompletion, and mixed local + managed wait_sub_sessions without leaking secrets or mutating WorkspaceRegistry', async () => {
    let releaseManaged!: () => void;
    const managedGate = new Promise<void>((resolve) => {
      releaseManaged = resolve;
    });

    const fake = makeFakeBridge({
      approvalModes: { 'parent-1': 'default' },
      events: (promptId) => [chunk('local ok'), turnComplete(promptId)],
    });
    const resolveWorkspace = vi.fn(() => {
      throw new Error('WorkspaceRegistry should not be called for managed:');
    });

    let fetchCalls = 0;
    const httpClient = createManagedLocalSubSessionClient({
      javaUrl: 'http://127.0.0.1:18080',
      signingKey: SECRET_SIGNING,
      tenantId: 'tenant-dw1',
      actorId: 'actor-dw1',
      agentId: 'qwen-code',
      productScope: 'scope-dw1',
      workerManagement: {
        publicUrl: 'http://127.0.0.1:14170',
        managementToken: SECRET_MGMT,
        tenantId: 'tenant-dw1',
        actorId: 'actor-dw1',
      },
      fetch: (async (input: RequestInfo | URL) => {
        fetchCalls += 1;
        const url = String(input);
        if (url.endsWith('/workspaces/get')) {
          return new Response(
            JSON.stringify({
              workspaceId: 'ws_alpha',
              displayName: 'Managed Alpha',
              state: 'ACTIVE',
              canCreateSessions: true,
            }),
            { status: 200 },
          );
        }
        if (url.endsWith('/session-options/query')) {
          return new Response(
            JSON.stringify({
              approvalMode: 'yolo',
              availableApprovalModes: ['default', 'auto-edit', 'yolo'],
            }),
            { status: 200 },
          );
        }
        if (url.endsWith('/sessions/create')) {
          return new Response(
            JSON.stringify({ sessionId: 'ms_mix_1', turnId: 'mt_mix_1' }),
            { status: 200 },
          );
        }
        if (url.endsWith('/events/stream')) {
          const encoder = new TextEncoder();
          const stream = new ReadableStream<Uint8Array>({
            async start(controller) {
              await managedGate;
              controller.enqueue(
                encoder.encode(
                  'data: {"sequenceId":1,"turnId":"mt_mix_1","type":"item.output_text.delta","data":{"text":"managed ok"}}\n\n' +
                    'data: {"sequenceId":2,"turnId":"mt_mix_1","type":"turn.completed","data":{}}\n\n',
                ),
              );
              controller.close();
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' },
          });
        }
        return new Response('{}', { status: 404 });
      }) as unknown as typeof globalThis.fetch,
    });

    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
      runtimeBaseDir: root,
      resolveWorkspace,
      isTrusted: () => true,
      managedLocal: createManagedLocalSubSessionCoordinator({
        client: httpClient,
        reconnectDelaysMs: [1],
      }),
    });

    const binding = await launcher.resolveDestination(
      'parent-1',
      'managed:ws_alpha',
    );
    expect(binding.managedWorkspaceId).toBe('ws_alpha');
    expect(binding.managedWorkspaceDisplayName).toBe('Managed Alpha');
    expect(binding.managedApprovalMode).toBe('default');
    expect(binding.workspaceGeneration).toHaveLength(36);
    expect(resolveWorkspace).not.toHaveBeenCalled();

    // Launch local sub-session AND Managed sub-session (sent + notifyOnCompletion).
    const localLaunch = await launcher.launch({
      callerSessionId: 'parent-1',
      prompt: 'local work',
      completion: 'sent',
    });
    const managedLaunch = await launcher.launch({
      callerSessionId: 'parent-1',
      prompt: 'managed work',
      completion: 'sent',
      notifyOnCompletion: true,
      workspace: 'managed:ws_alpha',
      workspaceGeneration: binding.workspaceGeneration,
    });
    expect(managedLaunch).toMatchObject({
      sessionId: 'ms_mix_1',
      taskId: 'ms_mix_1:mt_mix_1',
      managedWorkspaceId: 'ws_alpha',
      managedWorkspaceDisplayName: 'Managed Alpha',
      managedTurnId: 'mt_mix_1',
    });
    expect(managedLaunch.workspaceCwd).toBeUndefined();
    expect(fetchCalls).toBeGreaterThanOrEqual(4);

    // list_sub_sessions (queryOutgoing without wait) surfaces both local and Managed tasks.
    const listed = await launcher.queryOutgoing(
      { callerSessionId: 'parent-1' },
      new AbortController().signal,
    );
    expect(listed.tasks).toHaveLength(2);
    expect(
      listed.tasks.find((t) => t.taskId === managedLaunch.taskId),
    ).toMatchObject({
      managedWorkspaceId: 'ws_alpha',
      managedWorkspaceDisplayName: 'Managed Alpha',
      managedTurnId: 'mt_mix_1',
    });

    // Wait across BOTH local and Managed tasks via queryOutgoing (mode: 'all').
    const waitPromise = launcher.queryOutgoing(
      {
        callerSessionId: 'parent-1',
        mode: 'all',
        taskIds: [
          localLaunch.taskId ?? localLaunch.sessionId,
          managedLaunch.taskId!,
        ],
        timeoutMs: 5_000,
      },
      new AbortController().signal,
    );
    releaseManaged();
    const snapshot = await waitPromise;
    expect(snapshot.timedOut).toBe(false);
    expect(snapshot.tasks).toHaveLength(2);
    const managedTask = snapshot.tasks.find(
      (t) => t.taskId === managedLaunch.taskId,
    );
    expect(managedTask).toMatchObject({
      sessionId: 'ms_mix_1',
      status: 'completed',
      managedWorkspaceId: 'ws_alpha',
      managedWorkspaceDisplayName: 'Managed Alpha',
      managedTurnId: 'mt_mix_1',
    });

    // Completion notification was delivered without qwen-session:// links or secrets.
    await vi.waitFor(() => {
      expect(fake.notifications).toHaveLength(1);
    });
    const delivered = fake.notifications[0]!.notification;
    expect(delivered.displayText).toContain('Managed workspace');
    expect(delivered.displayText).not.toContain('qwen-session://');
    expect(delivered.modelText).toContain(
      '<managed-workspace-id>ws_alpha</managed-workspace-id>',
    );
    expect(delivered.modelText).not.toContain(SECRET_SIGNING);
    expect(delivered.modelText).not.toContain(SECRET_MGMT);

    // Persisted task registry on disk preserves managed metadata and contains ZERO secrets.
    const workspaceId = createFileSubSessionTaskRegistry({
      runtimeBaseDir: root,
      workspaceCwd: WS,
    }).workspaceId;
    const regDir = path.join(root, 'serve', 'sub-session-tasks', workspaceId);
    const diskContents = fs
      .readdirSync(regDir)
      .map((f) => fs.readFileSync(path.join(regDir, f), 'utf8'))
      .join('\n');
    expect(diskContents).toContain('ws_alpha');
    expect(diskContents).toContain('mt_mix_1');
    expect(diskContents).not.toContain(SECRET_SIGNING);
    expect(diskContents).not.toContain(SECRET_MGMT);
    expect(resolveWorkspace).not.toHaveBeenCalled();

    launcher.stop();
  });

  it('supports launchForPerson (/send) into managed:<workspaceId> without hitting local getNamedTarget', async () => {
    const fake = makeFakeBridge({
      approvalModes: { 'parent-1': 'default' },
    });
    const resolveWorkspace = vi.fn(() => {
      throw new Error('should not be called');
    });
    const client = makeStubManagedClient();
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
      runtimeBaseDir: root,
      resolveWorkspace,
      isTrusted: () => true,
      managedLocal: createManagedLocalSubSessionCoordinator({ client }),
    });

    const sent = await launcher.launchForPerson({
      callerSessionId: 'parent-1',
      prompt: 'hi managed',
      workspace: 'managed:ws_alpha',
    });
    expect(sent).toMatchObject({
      sessionId: 'ms_int_1',
      taskId: 'ms_int_1:mt_int_1',
      managedWorkspaceId: 'ws_alpha',
      managedTurnId: 'mt_int_1',
    });
    expect(fake.externalRecords).toHaveLength(1);
    expect(resolveWorkspace).not.toHaveBeenCalled();
    launcher.stop();
  });
});
