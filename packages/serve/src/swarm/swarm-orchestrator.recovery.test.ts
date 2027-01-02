/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BridgeEvent } from '@qwen-code/acp-bridge/eventBus';
import { ClientMcpSenderRegistry } from '../acp-http/client-mcp-sender-registry.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import { SwarmOrchestrator, type SwarmWorktreeOperations } from './index.js';

function createFakeRuntime(baseDir: string, workspaceCwd: string) {
  let spawnCounter = 0;
  const closedSessions: string[] = [];
  const canceledSessions: string[] = [];
  const registry = new ClientMcpSenderRegistry();

  const runtime = {
    workspaceId: 'ws-test',
    workspaceCwd,
    sessionRuntimeBaseDir: baseDir,
    primary: true,
    trusted: true,
    clientMcpSenderRegistry: registry,
    bridge: {
      spawnOrAttach: vi.fn(
        async (req: {
          workspaceCwd: string;
          sessionId?: string;
          initialCwd?: { path: string };
        }) => ({
          sessionId: req.sessionId ?? `worker-session-${++spawnCounter}`,
          workspaceCwd,
          attached: false,
          currentCwd: req.initialCwd
            ? await fs.realpath(req.initialCwd.path)
            : workspaceCwd,
        }),
      ),
      sendPrompt: vi.fn(async () => ({ stopReason: 'end_turn' })),
      subscribeEvents: vi.fn(() => ({
        [Symbol.asyncIterator]: () => ({
          next: async () =>
            new Promise<{ value: BridgeEvent; done: true }>(() => {}),
        }),
      })),
      addSessionRuntimeMcpServer: vi.fn(async () => ({
        added: true,
        toolCount: 6,
      })),
      removeSessionRuntimeMcpServer: vi.fn(async () => ({ removed: true })),
      cancelSession: vi.fn(async (sid: string) => {
        canceledSessions.push(sid);
      }),
      closeSession: vi.fn(async (sid: string) => {
        closedSessions.push(sid);
      }),
      updateSessionMetadata: vi.fn(() => ({})),
    },
  } as unknown as WorkspaceRuntime;

  return { runtime, registry, closedSessions, canceledSessions };
}

describe('Swarm Wave 1 recovery, rollback, and DM idempotency guards', () => {
  let tmpDir: string;
  let workspaceCwd: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-swarm-recovery-'));
    workspaceCwd = path.join(tmpDir, 'repo');
    await fs.mkdir(workspaceCwd, { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('fails closed when resuming a branch worker whose isolated worktree is gone', async () => {
    const fake = createFakeRuntime(tmpDir, workspaceCwd);
    const worktreeOps: SwarmWorktreeOperations = {
      async createWorktree({ worktreePath }) {
        await fs.mkdir(worktreePath, { recursive: true });
      },
      async removeWorktree({ worktreePath }) {
        await fs.rm(worktreePath, { recursive: true, force: true });
      },
    };
    const swarm = new SwarmOrchestrator(fake.runtime, {
      stallWatchdogMs: 0,
      worktreeOps,
    });

    await swarm.activateSwarm('coord', { swarmId: 'demo' });
    await swarm.addWorkers('demo', 'coordinator', {
      name: 'writer',
      brief: 'edit files',
      workspace: 'branch',
    });
    // stopSwarm removes clean worktree and clears worktreePath/worktreeBranch
    await swarm.stopSwarm('coord');
    await swarm.activateSwarm('coord', { swarmId: 'demo' });

    const spawnCallsBefore = vi.mocked(fake.runtime.bridge.spawnOrAttach).mock
      .calls.length;
    await expect(
      swarm.addWorkers('demo', 'coordinator', { name: 'writer', resume: true }),
    ).rejects.toThrow('no longer available');
    expect(fake.runtime.bridge.spawnOrAttach).toHaveBeenCalledTimes(
      spawnCallsBefore,
    );

    // Also fail closed when worktreePath is still in roster but deleted on disk
    const store = swarm.getActiveSwarmForSession('coord')!.store;
    const wtDir = path.join(workspaceCwd, '.qwen', 'worktrees', 'manual-check');
    await swarm.addWorkers('demo', 'coordinator', {
      name: 'writer2',
      brief: 'edit files 2',
      workspace: 'branch',
    });
    const w2 = (await store.readRoster()).find((m) => m.name === 'writer2')!;
    const savedWtPath = w2.worktreePath!;
    const savedWtBranch = w2.worktreeBranch!;
    // Simulate crash where worktree metadata stayed in roster, then directory vanished
    await swarm.stopSwarm('coord');
    await swarm.activateSwarm('coord', { swarmId: 'demo' });
    await store.updateRoster((members) => {
      const m = members.find((x) => x.name === 'writer2');
      if (m) {
        m.worktreePath = savedWtPath;
        m.worktreeBranch = savedWtBranch;
      }
    });
    await fs.rm(savedWtPath, { recursive: true, force: true });
    await fs.rm(wtDir, { recursive: true, force: true });

    await expect(
      swarm.addWorkers('demo', 'coordinator', {
        name: 'writer2',
        resume: true,
      }),
    ).rejects.toThrow('no longer exists on disk');
    await swarm.stopSwarm('coord');
  });

  it('closes the re-attached session when resume fails during MCP attach or prompt delivery', async () => {
    const fake = createFakeRuntime(tmpDir, workspaceCwd);
    const swarm = new SwarmOrchestrator(fake.runtime, { stallWatchdogMs: 0 });
    await swarm.activateSwarm('coord', { swarmId: 'demo' });
    await swarm.addWorkers('demo', 'coordinator', {
      name: 'alice',
      brief: 'work',
    });
    await swarm.stopSwarm('coord');
    await swarm.activateSwarm('coord', { swarmId: 'demo' });

    // Failure during attachSwarmMcp closes attached session
    vi.mocked(
      fake.runtime.bridge.addSessionRuntimeMcpServer,
    ).mockRejectedValueOnce(new Error('mcp attach boom'));
    await expect(
      swarm.addWorkers('demo', 'coordinator', { name: 'alice', resume: true }),
    ).rejects.toThrow('mcp attach boom');
    expect(
      fake.closedSessions.filter((s) => s === 'worker-session-1'),
    ).toHaveLength(2); // 1 from stopSwarm + 1 from resume rollback

    // Failure during sendSessionPrompt closes attached session and restores stopped state
    vi.mocked(fake.runtime.bridge.sendPrompt).mockRejectedValueOnce(
      new Error('prompt rejected'),
    );
    await expect(
      swarm.addWorkers('demo', 'coordinator', { name: 'alice', resume: true }),
    ).rejects.toThrow('prompt rejected');
    expect(
      fake.closedSessions.filter((s) => s === 'worker-session-1'),
    ).toHaveLength(3);
    expect(fake.canceledSessions).toContain('worker-session-1');
    const alice = (
      await swarm.getActiveSwarmForSession('coord')!.store.readRoster()
    ).find((m) => m.name === 'alice');
    expect(alice?.state).toBe('stopped');
    await swarm.stopSwarm('coord');
  });

  it('scopes DM requestId deduplication per recipient (from, to, requestId)', async () => {
    const fake = createFakeRuntime(tmpDir, workspaceCwd);
    const swarm = new SwarmOrchestrator(fake.runtime, { stallWatchdogMs: 0 });
    await swarm.activateSwarm('coord', { swarmId: 'demo' });
    await swarm.addWorkers('demo', 'coordinator', { name: 'bob', brief: 'b' });
    await swarm.addWorkers('demo', 'coordinator', {
      name: 'carol',
      brief: 'c',
    });

    const toBob = await swarm.sendAgentDirectMessage('demo', 'coordinator', {
      to: 'bob',
      text: 'Note for bob',
      requestId: 'shared-req-1',
    });
    const toCarol = await swarm.sendAgentDirectMessage('demo', 'coordinator', {
      to: 'carol',
      text: 'Note for carol',
      requestId: 'shared-req-1',
    });
    const toBobDup = await swarm.sendAgentDirectMessage('demo', 'coordinator', {
      to: 'bob',
      text: 'Note for bob',
      requestId: 'shared-req-1',
    });

    expect(toBob.deduplicated).toBe(false);
    expect(toCarol.deduplicated).toBe(false);
    expect(toCarol.seq).not.toBe(toBob.seq);
    expect(toBobDup.deduplicated).toBe(true);
    expect(toBobDup.seq).toBe(toBob.seq);

    const allDms = await swarm
      .getActiveSwarmForSession('coord')!
      .store.readDirectMessages();
    expect(allDms).toHaveLength(2);
    expect(allDms.map((d) => d.to)).toEqual(['bob', 'carol']);
    await swarm.stopSwarm('coord');
  });

  it('rolls back a worker cleanly when appendPost fails after spawnSwarmWorker succeeds', async () => {
    const fake = createFakeRuntime(tmpDir, workspaceCwd);
    const removedWorktrees: string[] = [];
    const swarm = new SwarmOrchestrator(fake.runtime, {
      stallWatchdogMs: 0,
      worktreeOps: {
        async createWorktree({ worktreePath }) {
          await fs.mkdir(worktreePath, { recursive: true });
        },
        async removeWorktree({ worktreePath }) {
          removedWorktrees.push(worktreePath);
          await fs.rm(worktreePath, { recursive: true, force: true });
        },
      },
    });
    await swarm.activateSwarm('coord', { swarmId: 'demo' });
    const store = swarm.getActiveSwarmForSession('coord')!.store;
    vi.spyOn(store, 'appendPost').mockRejectedValueOnce(new Error('disk full'));

    await expect(
      swarm.addWorkers('demo', 'coordinator', {
        name: 'writer',
        brief: 'do work',
        workspace: 'branch',
      }),
    ).rejects.toThrow('disk full');

    expect(fake.closedSessions).toContain('worker-session-1');
    expect(removedWorktrees).toHaveLength(1);
    expect(
      fake.registry.hasFirstPartySession('swarm', 'worker-session-1'),
    ).toBe(false);
    expect((await store.readRoster()).map((m) => m.name)).toEqual([
      'coordinator',
    ]);
    await swarm.stopSwarm('coord');
  });
});
