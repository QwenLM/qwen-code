/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionNotFoundError } from '@qwen-code/acp-bridge/bridgeErrors';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import type { WorkflowSnapshot } from '@qwen-code/qwen-code-core/agents/workflow-snapshot.js';
// Preload during Vitest collection so the first dynamic import inside
// readLocalTranscriptPage does not spend the test timeout transforming the
// replay graph under load (already allowlisted by check:serve-boundary).
import '../acp-integration/session/history-replay-page.js';
import { createSameHostBridgeOptions } from './same-host-bridge-options.js';

describe('createSameHostBridgeOptions', () => {
  const dirsToCleanup: string[] = [];

  afterEach(async () => {
    for (const dir of dirsToCleanup.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), prefix)),
    );
    dirsToCleanup.push(dir);
    return dir;
  }

  function makeFakeFsFactory(sshWorkspace?: {
    host: string;
    directory: string;
  }) {
    return {
      forContext: vi.fn(),
      ...(sshWorkspace ? { sshWorkspace } : {}),
    } as unknown as Parameters<
      typeof createSameHostBridgeOptions
    >[0]['fsFactory'];
  }

  it('disables same-host offload for SSH workspaces and injected custom fs factories', () => {
    const sshOpts = createSameHostBridgeOptions({
      workspaceCwd: '/tmp/ssh-ws',
      fsFactory: makeFakeFsFactory({ host: 'remote', directory: '/srv/app' }),
      allowSameHostToolWritesOutsideWorkspace: true,
      isWorkspaceTrusted: () => true,
      sessionRuntimeBaseDir: '/tmp/runtime',
    });
    expect(sshOpts.delegateReadTextFileToClient).toBe(false);
    expect(sshOpts.stageLargeSameHostWrites).toBeUndefined();
    expect(sshOpts.readLocalTranscriptPage).toBeUndefined();
    expect(sshOpts.readLocalWorkflowHistory).toBeUndefined();

    const customFsOpts = createSameHostBridgeOptions({
      workspaceCwd: '/tmp/local-ws',
      fsFactory: makeFakeFsFactory(),
      allowSameHostToolWritesOutsideWorkspace: false,
      isWorkspaceTrusted: () => true,
      sessionRuntimeBaseDir: '/tmp/runtime',
    });
    expect(customFsOpts.stageLargeSameHostWrites).toBeUndefined();
    expect(customFsOpts.readLocalTranscriptPage).toBeUndefined();
    expect(customFsOpts.readLocalWorkflowHistory).toBeUndefined();
  });

  it('reads local transcript pages from disk and maps missing sessions to SessionNotFoundError', async () => {
    const workspaceCwd = await makeTempDir('qws-same-host-ws-');
    const runtimeBaseDir = await makeTempDir('qws-same-host-rt-');
    const sessionId = '11111111-2222-4333-8444-555555555555';

    const storage = new Storage(workspaceCwd, runtimeBaseDir);
    const chatsDir = path.join(storage.getProjectDir(), 'chats');
    await fs.mkdir(chatsDir, { recursive: true });
    await fs.writeFile(
      path.join(chatsDir, `${sessionId}.jsonl`),
      `${JSON.stringify({
        uuid: 'rec-1',
        parentUuid: null,
        sessionId,
        timestamp: '2026-12-09T00:00:00.000Z',
        type: 'user',
        cwd: workspaceCwd,
        version: '0.29.6',
        message: { role: 'user', parts: [{ text: 'hello local transcript' }] },
      })}\n`,
      'utf8',
    );

    const opts = createSameHostBridgeOptions({
      workspaceCwd,
      fsFactory: makeFakeFsFactory(),
      allowSameHostToolWritesOutsideWorkspace: true,
      isWorkspaceTrusted: () => true,
      sessionRuntimeBaseDir: runtimeBaseDir,
    });
    expect(opts.stageLargeSameHostWrites).toBe(true);
    expect(opts.readLocalTranscriptPage).toBeDefined();

    const page = await opts.readLocalTranscriptPage!({
      sessionId,
      direction: 'backward',
      limit: 10,
    });
    expect(page.v).toBe(1);
    expect(page.sessionId).toBe(sessionId);
    expect(page.events.length).toBeGreaterThan(0);
    expect(JSON.stringify(page.events)).toContain('hello local transcript');

    await expect(
      opts.readLocalTranscriptPage!({
        sessionId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
        direction: 'backward',
        limit: 10,
      }),
    ).rejects.toBeInstanceOf(SessionNotFoundError);
  }, 30_000);

  it('reads, anchors, caches, and invalidates local workflow history snapshots', async () => {
    const workspaceCwd = await makeTempDir('qws-wf-ws-');
    const effectiveCwd = await makeTempDir('qws-wf-eff-');
    const runtimeBaseDir = await makeTempDir('qws-wf-rt-');

    const wsWorkflowsDir = new Storage(
      workspaceCwd,
      runtimeBaseDir,
    ).getWorkflowRunsDir();
    const effWorkflowsDir = new Storage(
      effectiveCwd,
      runtimeBaseDir,
    ).getWorkflowRunsDir();
    await fs.mkdir(wsWorkflowsDir, { recursive: true });
    await fs.mkdir(effWorkflowsDir, { recursive: true });

    const makeSnapshot = (
      runId: string,
      description: string,
      startTime: number,
    ): WorkflowSnapshot => ({
      runId,
      workflowName: runId,
      description,
      meta: null,
      status: 'completed',
      script: '',
      startTime,
      endTime: startTime + 100,
      phases: ['p1'],
      phaseVisits: [],
      dispatches: [],
      agentsDispatched: 0,
      agentsCompleted: 0,
      agentsRespawned: 0,
      tokensSpent: 0,
      tokenBudgetTotal: null,
      perPhaseTokens: [],
      recentLogs: [],
      events: [],
    });

    const wsFile = path.join(wsWorkflowsDir, 'wf_ws1.json');
    const effFile = path.join(effWorkflowsDir, 'wf_eff1.json');
    await fs.writeFile(
      wsFile,
      JSON.stringify(makeSnapshot('wf_ws1', 'workspace-run', 1000)),
      'utf8',
    );
    await fs.writeFile(
      effFile,
      JSON.stringify(makeSnapshot('wf_eff1', 'effective-run', 2000)),
      'utf8',
    );

    const opts = createSameHostBridgeOptions({
      workspaceCwd,
      fsFactory: makeFakeFsFactory(),
      allowSameHostToolWritesOutsideWorkspace: true,
      isWorkspaceTrusted: () => true,
      sessionRuntimeBaseDir: runtimeBaseDir,
    });

    const firstWs = await opts.readLocalWorkflowHistory!({
      workspaceCwd,
      effectiveCwd,
      anchor: 'workspace',
    });
    expect(firstWs.map((t) => t.id)).toEqual(['wf_ws1']);
    expect(firstWs[0]?.isHistorical).toBe(true);

    // Cache hit returns the exact cached array when disk signature is unchanged.
    const secondWs = await opts.readLocalWorkflowHistory!({
      workspaceCwd,
      effectiveCwd,
      anchor: 'workspace',
    });
    expect(secondWs).toBe(firstWs);

    // Effective anchor resolves its distinct storage directory.
    const effTasks = await opts.readLocalWorkflowHistory!({
      workspaceCwd,
      effectiveCwd,
      anchor: 'effective',
    });
    expect(effTasks.map((t) => t.id)).toEqual(['wf_eff1']);

    // Adding a file invalidates the cache immediately.
    await fs.writeFile(
      path.join(wsWorkflowsDir, 'wf_ws2.json'),
      JSON.stringify(makeSnapshot('wf_ws2', 'workspace-run-2', 3000)),
      'utf8',
    );
    const updatedWs = await opts.readLocalWorkflowHistory!({
      workspaceCwd,
      effectiveCwd,
      anchor: 'workspace',
    });
    expect(updatedWs).not.toBe(firstWs);
    expect(updatedWs.map((t) => t.id)).toEqual(['wf_ws2', 'wf_ws1']);

    // Deleting all files clears cache and returns empty array.
    await fs.rm(wsFile);
    await fs.rm(path.join(wsWorkflowsDir, 'wf_ws2.json'));
    const emptyWs = await opts.readLocalWorkflowHistory!({
      workspaceCwd,
      effectiveCwd,
      anchor: 'workspace',
    });
    expect(emptyWs).toEqual([]);
  });
});
