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
import {
  SWARM_MCP_SERVER_NAME,
  SwarmOrchestrator,
  SwarmStore,
  parseBoardMentions,
  type SwarmWorktreeOperations,
} from './index.js';

interface FakeEventStream {
  push(event: BridgeEvent): void;
  close(): void;
  iterable: AsyncIterable<BridgeEvent>;
}

function createFakeEventStream(): FakeEventStream {
  const queue: BridgeEvent[] = [];
  let closed = false;
  let notify: (() => void) | null = null;
  const wake = () => {
    notify?.();
    notify = null;
  };
  return {
    push(event: BridgeEvent) {
      queue.push(event);
      wake();
    },
    close() {
      closed = true;
      wake();
    },
    iterable: {
      [Symbol.asyncIterator]() {
        return {
          async next() {
            while (queue.length === 0 && !closed) {
              await new Promise<void>((resolve) => {
                notify = resolve;
              });
            }
            if (queue.length > 0) {
              return { value: queue.shift()!, done: false };
            }
            return { value: undefined as unknown as BridgeEvent, done: true };
          },
        };
      },
    },
  };
}

function createFakeRuntime(baseDir: string, workspaceCwd: string) {
  let spawnCounter = 0;
  const streams = new Map<string, FakeEventStream>();
  const prompts: Array<{ sessionId: string; text: string }> = [];
  const addedMcp: Array<{ sessionId: string; name: string }> = [];
  const removedMcp: Array<{ sessionId: string; name: string }> = [];
  const closedSessions: string[] = [];
  const modelSwitches: Array<{ sessionId: string; modelId: string }> = [];
  const registry = new ClientMcpSenderRegistry();

  const ensureStream = (sessionId: string) => {
    let s = streams.get(sessionId);
    if (!s) {
      s = createFakeEventStream();
      streams.set(sessionId, s);
    }
    return s;
  };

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
          initialCwd?: { path: string };
        }) => {
          expect(req.workspaceCwd).toBe(workspaceCwd);
          const sessionId = `worker-session-${++spawnCounter}`;
          ensureStream(sessionId);
          return {
            sessionId,
            currentCwd: req.initialCwd
              ? await fs.realpath(req.initialCwd.path)
              : workspaceCwd,
          };
        },
      ),
      sendPrompt: vi.fn(
        async (
          sessionId: string,
          req: { prompt: Array<{ text?: string }> },
        ) => {
          const text = req.prompt.map((b) => b.text ?? '').join('\n');
          prompts.push({ sessionId, text });
          return { stopReason: 'end_turn' };
        },
      ),
      subscribeEvents: vi.fn(
        (sessionId: string) => ensureStream(sessionId).iterable,
      ),
      addSessionRuntimeMcpServer: vi.fn(
        async (sessionId: string, name: string) => {
          addedMcp.push({ sessionId, name });
          return { added: true, toolCount: 5 };
        },
      ),
      removeSessionRuntimeMcpServer: vi.fn(
        async (sessionId: string, name: string) => {
          removedMcp.push({ sessionId, name });
          return { removed: true };
        },
      ),
      cancelSession: vi.fn(async () => {}),
      closeSession: vi.fn(async (sessionId: string) => {
        closedSessions.push(sessionId);
        streams.get(sessionId)?.close();
      }),
      updateSessionMetadata: vi.fn(() => ({})),
      setSessionModel: vi.fn(
        async (sessionId: string, req: { modelId: string }) => {
          modelSwitches.push({ sessionId, modelId: req.modelId });
          return { modelId: req.modelId };
        },
      ),
      getSessionContextStatus: vi.fn(async (sessionId: string) => ({
        state: {
          models: {
            currentModelId:
              modelSwitches.findLast((entry) => entry.sessionId === sessionId)
                ?.modelId ?? 'qwen-test',
            availableModels: [
              { modelId: 'qwen-test' },
              { modelId: 'qwen-pro', name: 'Pro' },
            ],
          },
        },
      })),
    },
  } as unknown as WorkspaceRuntime;

  return {
    runtime,
    registry,
    streams,
    prompts,
    addedMcp,
    removedMcp,
    closedSessions,
    modelSwitches,
    ensureStream,
  };
}

describe('SwarmOrchestrator & SwarmMcpServer (daemon-first)', () => {
  let tmpDir: string;
  let workspaceCwd: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-daemon-swarm-'));
    workspaceCwd = path.join(tmpDir, 'repo');
    await fs.mkdir(workspaceCwd, { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('parses @mentions and #refs while ignoring code blocks and emails', () => {
    const parsed = parseBoardMentions(
      'Hi @alice, please check #12 and #34. Ignore `@bob` and email user@charlie.com\n```\n@dave #99\n```\ncc @all',
    );
    expect(parsed.mentions).toEqual(['alice']);
    expect(parsed.all).toBe(true);
    expect(parsed.refs).toEqual([12, 34]);
  });

  it('preserves the workspace swarm sender when a coordinator tries to attach', async () => {
    const fake = createFakeRuntime(tmpDir, workspaceCwd);
    const swarm = new SwarmOrchestrator(fake.runtime);
    fake.registry.set('swarm', async (_, message) => message, 'workspace');

    await expect(swarm.activateSwarm('coord')).rejects.toThrow(
      'already in use in another scope',
    );
    expect(fake.addedMcp).toEqual([]);
    const ping = { jsonrpc: '2.0', id: 1, method: 'ping' };
    await expect(
      fake.registry.lookup('swarm')!(ping, { sessionId: 'sibling' }),
    ).resolves.toEqual(ping);
  });

  it('reserves swarm through teardown and releases it even if removal fails', async () => {
    const fake = createFakeRuntime(tmpDir, workspaceCwd);
    const swarm = new SwarmOrchestrator(fake.runtime);
    await swarm.activateSwarm('coord');
    let failRemoval!: (error: Error) => void;
    const remove = vi.mocked(fake.runtime.bridge.removeSessionRuntimeMcpServer);
    remove.mockReturnValueOnce(
      new Promise((_, reject) => {
        failRemoval = reject;
      }),
    );
    const stopping = swarm.stopSwarm('coord');
    try {
      await vi.waitFor(() => expect(remove).toHaveBeenCalledOnce());
      expect(fake.registry.lookup('swarm')).toBeUndefined();
      expect(fake.registry.tryReserveScope('swarm')).toBeUndefined();
    } finally {
      failRemoval(new Error('child unavailable'));
      await stopping;
    }
    fake.registry.reserveScope('swarm')();
  });

  it('releases the swarm name after a failed coordinator attach', async () => {
    const fake = createFakeRuntime(tmpDir, workspaceCwd);
    const swarm = new SwarmOrchestrator(fake.runtime);
    vi.mocked(
      fake.runtime.bridge.addSessionRuntimeMcpServer,
    ).mockRejectedValueOnce(new Error('attach failed'));
    await expect(swarm.activateSwarm('coord')).rejects.toThrow('attach failed');
    fake.registry.reserveScope('swarm')();
  });

  it('reserves the coordinator and ID before the first write and restores the selected history', async () => {
    const fake = createFakeRuntime(tmpDir, workspaceCwd);
    const swarm = new SwarmOrchestrator(fake.runtime);
    const starts = await Promise.allSettled([
      swarm.activateSwarm('one', { swarmId: 'shared' }),
      swarm.activateSwarm('two', { swarmId: 'shared' }),
      swarm.activateSwarm('one', { swarmId: 'other' }),
    ]);
    expect(starts.map((r) => r.status)).toEqual([
      'fulfilled',
      'rejected',
      'rejected',
    ]);
    await expect(
      swarm.activateSwarm('two', { swarmId: 'shared' }),
    ).rejects.toThrow('already in use');
    await expect(swarm.stopSwarm('two')).resolves.toEqual({ stopped: false });
    await swarm.postMessageForSession('one', { text: 'first' });
    await fs.appendFile(
      path.join(tmpDir, 'swarms', 'one', 'shared', 'board.jsonl'),
      '{"seq":',
    );
    await swarm.postMessageForSession('one', { text: 'second' });
    expect(await swarm.getSnapshot('one')).toMatchObject({
      head: 2,
      posts: [{ text: 'first' }, { text: 'second' }],
    });
    await swarm.stopSwarm('one');
    expect(
      await swarm.activateSwarm('one', { goal: 'new goal' }),
    ).toMatchObject({
      head: 0,
      swarm: { swarmId: expect.not.stringMatching(/^shared$/) },
    });
    await swarm.stopSwarm('one');
    await swarm.activateSwarm('one', { swarmId: 'shared' });
    await swarm.stopSwarm('one');
    expect(await swarm.getSnapshot('one')).toMatchObject({
      state: 'persisted',
      head: 2,
      swarm: { swarmId: 'shared' },
    });
    await expect(
      SwarmStore.openLatest(tmpDir, 'one', 'shared', '/elsewhere'),
    ).rejects.toThrow('workspace');
  });

  it('bounds concurrent worker registration and releases bindings when sessions end', async () => {
    const fake = createFakeRuntime(tmpDir, workspaceCwd);
    const swarm = new SwarmOrchestrator(fake.runtime, { stallWatchdogMs: 0 });
    await swarm.activateSwarm('coord', { swarmId: 'demo' });
    const add = (name: string, n = 1) =>
      swarm.addWorkers('demo', 'coordinator', { name, brief: 'check', n });
    await expect(add('huge', Number.MAX_SAFE_INTEGER)).rejects.toThrow(
      'workers',
    );
    await add('reader', 7);
    const final = await Promise.allSettled([add('one'), add('two')]);
    expect(final.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const worker = 'worker-session-1';
    await expect(swarm.activateSwarm(worker)).rejects.toThrow(
      'already belongs',
    );
    const event = (type: string) =>
      fake.ensureStream(worker).push({ type } as BridgeEvent);
    const readMember = async () =>
      (await swarm.getStatus('demo', 'coordinator')).members.find(
        (m) => m.name === 'reader-1',
      );
    event('permission_request');
    await vi.waitFor(async () =>
      expect((await readMember())?.awaitingApproval).toBe(true),
    );
    event('permission_resolved');
    await vi.waitFor(async () =>
      expect((await readMember())?.awaitingApproval).toBe(false),
    );
    event('turn_error');
    await vi.waitFor(async () =>
      expect((await readMember())?.state).toBe('stopped'),
    );
    const paused = await swarm.getSnapshot('coord');
    if (paused.unchanged || paused.state !== 'live')
      throw new Error('Missing live snapshot');
    expect(
      paused.members.find((member) => member.name === 'reader-1')
        ?.canReceiveDirectMessage,
    ).toBe(true);
    event('session_died');
    await vi.waitFor(async () =>
      expect(
        await swarm.getSnapshot('coord', { etag: paused.etag }),
      ).toMatchObject({
        unchanged: false,
        members: expect.arrayContaining([
          expect.objectContaining({
            name: 'reader-1',
            state: 'stopped',
            canReceiveDirectMessage: false,
          }),
        ]),
      }),
    );
    expect(fake.registry.hasFirstPartySession('swarm', worker)).toBe(false);
    await add('replacement');
    fake.ensureStream('coord').push({ type: 'session_closed' } as BridgeEvent);
    await vi.waitFor(() =>
      expect(swarm.getActiveSwarmForSession('coord')).toBeUndefined(),
    );
    expect(fake.registry.hasFirstPartySession('swarm', 'coord')).toBe(false);
  });

  it('only marks admitted private prompts as sent and reports verified plan progress', async () => {
    const fake = createFakeRuntime(tmpDir, workspaceCwd);
    const swarm = new SwarmOrchestrator(fake.runtime, { stallWatchdogMs: 0 });
    await swarm.activateSwarm('coord', { swarmId: 'demo' });
    expect(await swarm.listModels('demo', true)).toMatchObject({
      currentModel: 'qwen-test',
      models: [
        { id: 'qwen-test', isCurrent: true },
        { id: 'qwen-pro', label: 'Pro' },
      ],
    });
    const task = {
      id: 'api',
      title: 'API',
      owners: ['reviewer'],
      status: 'done' as const,
    };
    const update = (verified: boolean) =>
      swarm.updatePlan('demo', 'coordinator', {
        upsertWorkItems: [
          verified ? { ...task, verificationState: 'passed' } : task,
        ],
      });
    expect((await update(false)).doneWorkItems).toBe(0);
    expect((await update(true)).doneWorkItems).toBe(1);
    await swarm.addWorkers('demo', 'coordinator', {
      name: 'reviewer',
      brief: 'check',
    });
    const events = vi.fn();
    swarm.subscribe(events);
    vi.mocked(fake.runtime.bridge.sendPrompt).mockRejectedValueOnce(
      new Error('queue full'),
    );
    await expect(
      swarm.sendDirectMessageForSession('coord', {
        memberName: 'reviewer',
        text: 'note',
      }),
    ).rejects.toThrow('queue full');
    expect(events).not.toHaveBeenCalled();
    const store = swarm.getActiveSwarmForSession('coord')!.store;
    vi.spyOn(store, 'updateRoster').mockRejectedValueOnce(
      new Error('disk full'),
    );
    await expect(swarm.stopSwarm('coord')).rejects.toThrow('disk full');
    expect(fake.closedSessions).toEqual(['worker-session-1']);
    expect(swarm.getActiveSwarmForSession('coord')).toBeUndefined();
  });

  it('closes an unregistered worker when the requested model was declined', async () => {
    const fake = createFakeRuntime(tmpDir, workspaceCwd);
    const swarm = new SwarmOrchestrator(fake.runtime);
    await swarm.activateSwarm('coord', { swarmId: 'demo' });
    vi.mocked(fake.runtime.bridge.spawnOrAttach).mockResolvedValueOnce({
      sessionId: 'declined',
      modelApplied: false,
    } as Awaited<ReturnType<typeof fake.runtime.bridge.spawnOrAttach>>);
    await expect(
      swarm.addWorkers('demo', 'coordinator', {
        name: 'reviewer',
        brief: 'check',
        model: 'other',
      }),
    ).rejects.toThrow('requested Swarm worker model');
    expect(fake.closedSessions).toEqual(['declined']);
    expect((await swarm.getStatus('demo', 'coordinator')).members).toHaveLength(
      1,
    );
    await swarm.stopSwarm('coord');
  });

  it('rolls back an isolated worker if the bound bridge rejects spawn', async () => {
    const { runtime } = createFakeRuntime(tmpDir, workspaceCwd);
    const removeWorktree = vi.fn(async () => {});
    const orchestrator = new SwarmOrchestrator(runtime, {
      stallWatchdogMs: 0,
      worktreeOps: {
        async createWorktree({ worktreePath }) {
          await fs.mkdir(worktreePath, { recursive: true });
        },
        removeWorktree,
      },
    });
    await orchestrator.activateSwarm('coord', { swarmId: 'demo' });
    vi.mocked(runtime.bridge.spawnOrAttach).mockRejectedValueOnce(
      new Error('spawn rejected'),
    );
    await expect(
      orchestrator.addWorkers('demo', 'coordinator', {
        name: 'reviewer',
        brief: 'Review',
        workspace: 'branch',
      }),
    ).rejects.toThrow('spawn rejected');
    expect(removeWorktree).toHaveBeenCalledWith(
      expect.objectContaining({ branchName: 'swarm/demo/reviewer' }),
    );
    await orchestrator.stopSwarm('coord');
  });

  it('attaches first-party role-scoped MCP servers, enforces identity/guards, wakes peers, and cleans up on kill/stop', async () => {
    const fake = createFakeRuntime(tmpDir, workspaceCwd);
    const worktreeCreated: string[] = [];
    const worktreeRemoved: string[] = [];
    const worktreeOps: SwarmWorktreeOperations = {
      async createWorktree({ worktreePath }) {
        worktreeCreated.push(worktreePath);
        await fs.mkdir(worktreePath, { recursive: true });
      },
      async removeWorktree({ worktreePath }) {
        worktreeRemoved.push(worktreePath);
        await fs.rm(worktreePath, { recursive: true, force: true });
      },
    };

    const orchestrator = new SwarmOrchestrator(fake.runtime, {
      stallWatchdogMs: 0,
      worktreeOps,
    });

    // 1. Activate Swarm on coordinator session
    const activated = await orchestrator.activateSwarm('coord-1', {
      title: 'Refactor Auth',
      goal: 'Coordinate parallel auth refactor',
    });
    expect(activated.state).toBe('live');
    expect(activated.unchanged).toBe(false);
    expect(
      await orchestrator.getSnapshot('coord-1', { swarmId: 'other' }),
    ).toMatchObject({ state: 'not_found' });
    expect(fake.prompts[0]?.text).toBe('Coordinate parallel auth refactor');
    expect(fake.runtime.bridge.sendPrompt).toHaveBeenCalledWith(
      'coord-1',
      expect.anything(),
      undefined,
      expect.objectContaining({
        promptId: expect.stringMatching(/^swarm:activate:swarm-/),
        modelPrompt: expect.stringContaining('Swarm Coordinator Activated'),
      }),
    );
    expect(fake.addedMcp).toEqual([
      { sessionId: 'coord-1', name: SWARM_MCP_SERVER_NAME },
    ]);

    // 2. Coordinator MCP exposes all 6 tools (including swarm_plan and swarm_workflow)
    const mcpDispatch = fake.registry.lookup(SWARM_MCP_SERVER_NAME);
    expect(mcpDispatch).toBeDefined();
    const coordSender = (payload: unknown) =>
      mcpDispatch!(payload, { sessionId: 'coord-1' });
    const coordToolsResp = (await coordSender({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
    })) as { result: { tools: Array<{ name: string }> } };
    expect(coordToolsResp.result.tools.map((t) => t.name)).toEqual([
      'swarm',
      'swarm_plan',
      'read_plan',
      'swarm_workflow',
      'post_message',
      'send_direct_message',
      'read_board',
      'search_board',
      'inspect_worker_diff',
      'swarm_wait',
    ]);

    expect(coordToolsResp.result.tools[0]).toMatchObject({
      inputSchema: {
        properties: { workspace: { enum: ['inherit', 'branch'] } },
      },
    });

    // 3. Rejects Object.prototype keys and coordinator model switch via MCP
    const protoResp = (await coordSender!({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'swarm',
        arguments: { action: 'add', name: 'toString', brief: 'bad' },
      },
    })) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    expect(protoResp.result.isError).toBe(true);
    expect(protoResp.result.content[0]?.text).toContain('prototype');

    const coordModelResp = (await coordSender!({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'swarm',
        arguments: { action: 'model', name: 'coordinator', model: 'm2' },
      },
    })) as { result: { isError?: boolean } };
    expect(coordModelResp.result.isError).toBe(true);

    expect(
      await coordSender({
        jsonrpc: '2.0',
        id: 27,
        method: 'tools/call',
        params: {
          name: 'swarm_plan',
          arguments: { threads: [{ id: 'incomplete' }] },
        },
      }),
    ).toMatchObject({ result: { isError: true } });

    // 4. Coordinator adds an isolated-worktree worker via MCP
    const addResp = (await coordSender!({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'swarm',
        arguments: {
          action: 'add',
          name: 'builder',
          brief: 'Implement token rotation',
          workspace: 'share',
        },
      },
    })) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    expect(addResp.result.isError).toBeUndefined();
    expect(await orchestrator.getSnapshot('coord-1')).toMatchObject({
      members: expect.arrayContaining([
        expect.objectContaining({ name: 'builder', workspaceMode: 'branch' }),
      ]),
    });
    expect(worktreeCreated).toHaveLength(1);
    expect(path.dirname(worktreeCreated[0]!)).toBe(
      path.join(workspaceCwd, '.qwen', 'worktrees'),
    );
    expect(fake.addedMcp).toContainEqual({
      sessionId: 'worker-session-1',
      name: SWARM_MCP_SERVER_NAME,
    });

    // 5. Worker MCP only exposes 4 tools (never swarm_plan) & binds identity to "builder"
    const workerDispatch = fake.registry.lookup(SWARM_MCP_SERVER_NAME);
    expect(workerDispatch).toBeDefined();
    const workerSender = (payload: unknown) =>
      workerDispatch!(payload, { sessionId: 'worker-session-1' });
    const workerToolsResp = (await workerSender({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/list',
    })) as { result: { tools: Array<{ name: string }> } };
    expect(workerToolsResp.result.tools.map((t) => t.name)).toEqual([
      'swarm',
      'read_plan',
      'claim_work_item',
      'post_message',
      'send_direct_message',
      'read_board',
      'search_board',
      'inspect_worker_diff',
      'apply_worker_patch',
      'swarm_wait',
    ]);

    // Worker attempting to call swarm_plan directly is rejected
    const planReject = (await workerSender!({
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: { name: 'swarm_plan', arguments: { goal: 'hijack' } },
    })) as { result: { isError?: boolean } };
    expect(planReject.result.isError).toBe(true);

    // 6. Coordinator finishes turn -> parks via non-blocking swarm_wait
    fake.ensureStream('coord-1').push({
      type: 'turn_complete',
    } as unknown as BridgeEvent);
    await new Promise((r) => setTimeout(r, 10));

    const waitResp = (await coordSender!({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'swarm_wait', arguments: { since: 1 } },
    })) as { result: { content: Array<{ text: string }> } };
    expect(waitResp.result.content[0]?.text).toContain('Deferred park armed');

    // 7. Worker posts @coordinator -> wakes parked coordinator automatically
    const promptsBeforeWake = fake.prompts.length;
    const postResp = (await workerSender!({
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: {
        name: 'post_message',
        arguments: { text: '@coordinator Done rotating tokens, see #1' },
      },
    })) as { result: { content: Array<{ text: string }> } };
    expect(postResp.result.content[0]?.text).toContain('Posted #2');
    expect(fake.prompts.length).toBe(promptsBeforeWake + 1);
    expect(fake.prompts[fake.prompts.length - 1]?.sessionId).toBe('coord-1');
    expect(fake.prompts[fake.prompts.length - 1]?.text).toContain('@builder');

    // 8. Direct message goes only to worker session and NOT to board.jsonl
    const dmRes = await orchestrator.sendDirectMessageForSession('coord-1', {
      memberName: 'builder',
      text: 'Private note for builder',
    });
    expect(dmRes.workerSessionId).toBe('worker-session-1');
    const snapAfterDm = await orchestrator.getSnapshot('coord-1');
    expect(snapAfterDm.unchanged).toBe(false);
    if (!snapAfterDm.unchanged && snapAfterDm.state !== 'not_found') {
      expect(snapAfterDm.posts).toHaveLength(2);
    }

    // 9. Worker turn completes -> switch model -> kill worker removes worktree
    fake.ensureStream('worker-session-1').push({
      type: 'turn_complete',
    } as unknown as BridgeEvent);
    await new Promise((r) => setTimeout(r, 10));

    const switchResp = (await coordSender!({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: {
        name: 'swarm',
        arguments: { action: 'model', name: 'builder', model: 'qwen-pro' },
      },
    })) as { result: { content: Array<{ text: string }> } };
    expect(switchResp.result.content[0]?.text).toContain('qwen-pro');
    expect(fake.modelSwitches).toEqual([
      { sessionId: 'worker-session-1', modelId: 'qwen-pro' },
    ]);

    const listModels = {
      jsonrpc: '2.0',
      id: 18,
      method: 'tools/call',
      params: {
        name: 'swarm',
        arguments: { action: 'models', sessionId: 'coord-1' },
      },
    };
    expect(await workerSender(listModels)).toMatchObject({
      result: {
        content: [{ text: expect.stringContaining('Current model: qwen-pro') }],
      },
    });
    expect(await coordSender(listModels)).toMatchObject({
      result: {
        content: [
          { text: expect.stringContaining('Current model: qwen-test') },
        ],
      },
    });

    const killResp = (await coordSender!({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'swarm', arguments: { action: 'kill', name: 'builder' } },
    })) as { result: { content: Array<{ text: string }> } };
    expect(killResp.result.content[0]?.text).toContain(
      'isolated worktree removed',
    );
    expect(worktreeRemoved).toHaveLength(1);
    expect(fake.closedSessions).toContain('worker-session-1');

    // 10. Stop detaches coordinator MCP and persists snapshot cleanly
    const stopRes = await orchestrator.stopSwarm('coord-1');
    expect(stopRes.stopped).toBe(true);
    expect(fake.removedMcp).toContainEqual({
      sessionId: 'coord-1',
      name: SWARM_MCP_SERVER_NAME,
    });

    const persisted = await SwarmStore.readPersistedSnapshot(tmpDir, 'coord-1');
    expect(persisted.state).toBe('persisted');
  });

  it('reports resumed workers as unreachable and still cleans their checkout on kill', async () => {
    const fake = createFakeRuntime(tmpDir, workspaceCwd);
    const worktreeRemoved: string[] = [];
    const worktreeOps: SwarmWorktreeOperations = {
      async createWorktree({ worktreePath }) {
        await fs.mkdir(worktreePath, { recursive: true });
      },
      async removeWorktree({ worktreePath }) {
        worktreeRemoved.push(worktreePath);
        await fs.rm(worktreePath, { recursive: true, force: true });
      },
    };
    const swarm = new SwarmOrchestrator(fake.runtime, {
      stallWatchdogMs: 0,
      worktreeOps,
    });
    const memberState = async (name: string) =>
      (await swarm.getStatus('demo', 'coordinator')).members.find(
        (m) => m.name === name,
      )?.state;

    await swarm.activateSwarm('coord', { swarmId: 'demo' });
    for (const name of ['builder', 'reviewer']) {
      await swarm.addWorkers('demo', 'coordinator', {
        name,
        brief: `Rotate tokens: ${name}`,
        workspace: 'branch',
      });
    }

    // A died worker loses its MCP binding but keeps its isolated checkout.
    fake.ensureStream('worker-session-1').push({
      type: 'session_died',
    } as unknown as BridgeEvent);
    await vi.waitFor(async () =>
      expect(await memberState('builder')).toBe('stopped'),
    );
    expect(await swarm.killWorker('demo', 'coordinator', 'builder')).toEqual({
      name: 'builder',
      worktreeRemoved: true,
    });
    expect(worktreeRemoved).toHaveLength(1);

    // Stop closes the surviving worker; the roster survives for the resume.
    await swarm.stopSwarm('coord');
    expect(worktreeRemoved).toHaveLength(2);
    await swarm.activateSwarm('coord', { swarmId: 'demo' });

    const promptsBeforeWake = fake.prompts.length;
    const posted = await swarm.postMessage('demo', 'coordinator', {
      text: '@reviewer are you still there?',
    });
    expect(posted.warnings).toEqual(['Member @reviewer has no live session']);
    expect(fake.prompts.slice(promptsBeforeWake)).toEqual([]);
    await expect(
      swarm.sendDirectMessageForSession('coord', {
        memberName: 'reviewer',
        text: 'ping',
      }),
    ).rejects.toThrow('no active daemon session');
    // Its checkout went with the stop, so kill must not report a cleanup error.
    expect(await swarm.killWorker('demo', 'coordinator', 'reviewer')).toEqual({
      name: 'reviewer',
    });
  });

  it('keeps a post durable and rolls the wake claim back when the bridge rejects the prompt', async () => {
    const fake = createFakeRuntime(tmpDir, workspaceCwd);
    const swarm = new SwarmOrchestrator(fake.runtime, { stallWatchdogMs: 0 });
    const events = vi.fn();
    swarm.subscribe(events);
    await swarm.activateSwarm('coord', { swarmId: 'demo' });
    await swarm.addWorkers('demo', 'coordinator', {
      name: 'reviewer',
      brief: 'check',
    });
    const reviewer = async () =>
      (await swarm.getActiveSwarmForSession('coord')!.store.readRoster()).find(
        (m) => m.name === 'reviewer',
      )!;
    const waitingEvents = () =>
      events.mock.calls.filter(
        ([event]) => (event as { reason?: string }).reason === 'member_waiting',
      ).length;

    // The worker parks first, so the next post is what has to wake it.
    fake.ensureStream('worker-session-1').push({
      type: 'turn_complete',
    } as unknown as BridgeEvent);
    await vi.waitFor(async () =>
      expect(await reviewer()).toMatchObject({
        state: 'waiting',
        lastDeliveredSeq: 1,
      }),
    );

    // A rejected admission must not fail the durable post, lose the wake, or
    // pin the member in `working` without a queued prompt.
    vi.mocked(fake.runtime.bridge.sendPrompt).mockRejectedValueOnce(
      new Error('queue full'),
    );
    const posted = await swarm.postMessage('demo', 'coordinator', {
      text: '@reviewer please look',
    });
    expect(posted.seq).toBe(2);
    expect(posted.warnings).toEqual(['Could not wake @reviewer: queue full']);
    expect(await reviewer()).toMatchObject({
      state: 'waiting',
      lastDeliveredSeq: 1,
    });

    // The requeued wake is retried off the member's own event stream; a second
    // rejection must not tear that subscription down.
    const parked = waitingEvents();
    vi.mocked(fake.runtime.bridge.sendPrompt).mockRejectedValueOnce(
      new Error('queue full'),
    );
    fake.ensureStream('worker-session-1').push({
      type: 'turn_complete',
    } as unknown as BridgeEvent);
    await vi.waitFor(() => expect(waitingEvents()).toBe(parked + 1));
    expect(await reviewer()).toMatchObject({
      state: 'waiting',
      lastDeliveredSeq: 1,
    });

    // With the bridge healthy again the still-unseen post is delivered.
    fake.ensureStream('worker-session-1').push({
      type: 'turn_complete',
    } as unknown as BridgeEvent);
    await vi.waitFor(async () =>
      expect((await reviewer()).lastDeliveredSeq).toBe(2),
    );
    expect(
      fake.prompts.filter((p) => p.sessionId === 'worker-session-1').at(-1)
        ?.text,
    ).toContain('please look');
    await swarm.stopSwarm('coord');
  });

  it('clamps an out-of-range swarm_wait since so a later mention still wakes', async () => {
    const fake = createFakeRuntime(tmpDir, workspaceCwd);
    const swarm = new SwarmOrchestrator(fake.runtime, { stallWatchdogMs: 0 });
    await swarm.activateSwarm('coord', { swarmId: 'demo' });
    await swarm.addWorkers('demo', 'coordinator', {
      name: 'reviewer',
      brief: 'check',
    });
    const store = () => swarm.getActiveSwarmForSession('coord')!.store;
    const reviewer = async () =>
      (await store().readRoster()).find((m) => m.name === 'reviewer')!;

    fake.ensureStream('worker-session-1').push({
      type: 'turn_complete',
    } as unknown as BridgeEvent);
    await vi.waitFor(async () =>
      expect((await reviewer()).state).toBe('waiting'),
    );

    const head = (await store().readBoard()).at(-1)!.seq;
    const parked = await swarm.wait('demo', 'reviewer', { since: head + 90 });
    expect(parked).toMatchObject({ parked: true, waitSince: head });
    expect((await reviewer()).waitSince).toBe(head);

    // Every later wake decision reads the persisted cursor, so the clamp has
    // to survive into delivery rather than only into this reply.
    await swarm.postMessage('demo', 'coordinator', {
      text: '@reviewer please look',
    });
    await vi.waitFor(async () =>
      expect((await reviewer()).lastDeliveredSeq).toBe(head + 1),
    );
    expect(
      fake.prompts.filter((p) => p.sessionId === 'worker-session-1').at(-1)
        ?.text,
    ).toContain('please look');
    await swarm.stopSwarm('coord');
  });

  it('ignores tilde fences and an unclosed fence when extracting mentions', () => {
    expect(parseBoardMentions('~~~\n@all #99\n~~~\nhi @alice')).toEqual({
      mentions: ['alice'],
      all: false,
      refs: [],
    });
    expect(parseBoardMentions('```\n@dave')).toEqual({
      mentions: [],
      all: false,
      refs: [],
    });
  });

  it('ignores indented code but keeps mentions in list continuations', () => {
    const post = [
      'Example:',
      '',
      '    @dave #42',
      '\t@all #99',
      '',
      '- Review',
      '    @alice #1',
    ].join('\n');
    expect(parseBoardMentions(post)).toEqual({
      mentions: ['alice'],
      all: false,
      refs: [1],
    });
  });

  it('refuses filesystem aliases of the active-swarm marker', async () => {
    const fake = createFakeRuntime(tmpDir, workspaceCwd);
    const swarm = new SwarmOrchestrator(fake.runtime, { stallWatchdogMs: 0 });
    for (const swarmId of ['active.json', 'Active.JSON', 'active.json.']) {
      await expect(swarm.activateSwarm('coord', { swarmId })).rejects.toThrow(
        'Invalid swarm id',
      );
    }
    // Nothing may be created where the marker file belongs: a directory there
    // makes every later read of this session's swarm fail.
    await expect(
      fs.stat(path.join(tmpDir, 'swarms', 'coord', 'active.json')),
    ).rejects.toThrow();
    await swarm.activateSwarm('coord', { swarmId: 'demo' });
    await swarm.stopSwarm('coord');
    await expect(
      swarm.activateSwarm('coord', { swarmId: 'Active.JSON' }),
    ).rejects.toThrow('Invalid swarm id');
    expect(await SwarmStore.getActiveSwarmId(tmpDir, 'coord')).toBe('demo');
  });

  it('merges plan threads by id and removes only the named ones', async () => {
    const fake = createFakeRuntime(tmpDir, workspaceCwd);
    const swarm = new SwarmOrchestrator(fake.runtime, { stallWatchdogMs: 0 });
    await swarm.activateSwarm('coord', { swarmId: 'demo' });
    const plan = async () =>
      (await swarm.getActiveSwarmForSession('coord')!.store.readPlan())!;
    const group = (id: string, title: string, workItemIds: string[] = []) => ({
      id,
      title,
      workItemIds,
    });

    await swarm.updatePlan('demo', 'coordinator', {
      threads: [group('t1', 'Api'), group('t2', 'Docs')],
    });
    // No tool hands the current thread list back to the coordinator, so a patch
    // naming one group must not drop the others.
    await swarm.updatePlan('demo', 'coordinator', {
      threads: [group('t3', 'Web')],
    });
    expect((await plan()).threads.map((thread) => thread.id)).toEqual([
      't1',
      't2',
      't3',
    ]);

    await swarm.updatePlan('demo', 'coordinator', {
      threads: [group('t2', 'Docs v2', ['w1'])],
      removeThreadIds: ['t1'],
    });
    expect((await plan()).threads).toEqual([
      group('t2', 'Docs v2', ['w1']),
      group('t3', 'Web'),
    ]);
    await swarm.stopSwarm('coord');
  });

  it('keeps an unseen mention deliverable after a sparse seqs read', async () => {
    const fake = createFakeRuntime(tmpDir, workspaceCwd);
    const swarm = new SwarmOrchestrator(fake.runtime, { stallWatchdogMs: 0 });
    await swarm.activateSwarm('coord', { swarmId: 'demo' });
    await swarm.addWorkers('demo', 'coordinator', {
      name: 'reviewer',
      brief: 'check',
    });
    const reviewer = async () =>
      (await swarm.getActiveSwarmForSession('coord')!.store.readRoster()).find(
        (m) => m.name === 'reviewer',
      )!;

    fake.ensureStream('worker-session-1').push({
      type: 'turn_complete',
    } as unknown as BridgeEvent);
    await vi.waitFor(async () =>
      expect((await reviewer()).state).toBe('waiting'),
    );

    await swarm.postMessage('demo', 'coordinator', { text: '@reviewer first' });
    await vi.waitFor(async () =>
      expect((await reviewer()).lastDeliveredSeq).toBe(2),
    );
    // The member is mid-turn, so this mention waits for its turn to end.
    await swarm.postMessage('demo', 'coordinator', {
      text: '@reviewer second',
    });

    // Following a #seq reference returns a sparse selection; it must not mark
    // the posts below it delivered.
    await swarm.readBoard('demo', 'reviewer', { seqs: [3] });
    expect((await reviewer()).lastDeliveredSeq).toBe(2);

    fake.ensureStream('worker-session-1').push({
      type: 'turn_complete',
    } as unknown as BridgeEvent);
    await vi.waitFor(async () =>
      expect((await reviewer()).lastDeliveredSeq).toBe(3),
    );
    expect(
      fake.prompts.filter((p) => p.sessionId === 'worker-session-1').at(-1)
        ?.text,
    ).toContain('second');
    await swarm.stopSwarm('coord');
  });

  it('hands the stall wake back when the coordinator prompt is rejected', async () => {
    const fake = createFakeRuntime(tmpDir, workspaceCwd);
    const swarm = new SwarmOrchestrator(fake.runtime, { stallWatchdogMs: 5 });
    await swarm.activateSwarm('coord', { swarmId: 'demo' });
    const active = () => swarm.getActiveSwarmForSession('coord')!;
    const coordinator = async () =>
      (await active().store.readRoster()).find(
        (m) => m.name === 'coordinator',
      )!;
    const coordPrompts = () =>
      vi
        .mocked(fake.runtime.bridge.sendPrompt)
        .mock.calls.filter(([sessionId]) => sessionId === 'coord').length;

    await swarm.updatePlan('demo', 'coordinator', {
      upsertWorkItems: [
        { id: 'w1', title: 'Ship', owners: ['coordinator'], status: 'queued' },
      ],
    });
    vi.mocked(fake.runtime.bridge.sendPrompt).mockRejectedValueOnce(
      new Error('queue full'),
    );
    fake.ensureStream('coord').push({
      type: 'turn_complete',
    } as unknown as BridgeEvent);

    await vi.waitFor(() => expect(coordPrompts()).toBe(1));
    await vi.waitFor(async () =>
      expect((await coordinator()).state).toBe('waiting'),
    );
    expect(active().lastStallWakeHead).toBe(-1);

    // A later stall on the same activation must still be able to wake it.
    await swarm.postMessage('demo', 'coordinator', { text: 'anything left?' });
    await vi.waitFor(() => expect(coordPrompts()).toBe(2));
    expect(await coordinator()).toMatchObject({ state: 'working' });
    expect(active().lastStallWakeHead).toBe(1);
    await swarm.stopSwarm('coord');
  });

  it('pins the coordinator only while an activation goal is in flight', async () => {
    const fake = createFakeRuntime(tmpDir, workspaceCwd);
    const swarm = new SwarmOrchestrator(fake.runtime, { stallWatchdogMs: 0 });
    const events: string[] = [];
    const unsubscribe = swarm.subscribe((ev) => events.push(ev.reason));
    await swarm.activateSwarm('coord', { swarmId: 'demo' });
    const coordinator = async () =>
      (await swarm.getActiveSwarmForSession('coord')!.store.readRoster()).find(
        (m) => m.name === 'coordinator',
      )!;
    expect(await coordinator()).toMatchObject({ state: 'waiting' });

    // A rejected goal from 'waiting' must roll back to 'waiting'.
    vi.mocked(fake.runtime.bridge.sendPrompt).mockRejectedValueOnce(
      new Error('queue full'),
    );
    await expect(
      swarm.activateSwarm('coord', { goal: 'rejected from waiting' }),
    ).rejects.toThrow('queue full');
    expect(await coordinator()).toMatchObject({ state: 'waiting' });

    await swarm.activateSwarm('coord', { goal: 'second goal' });
    expect(await coordinator()).toMatchObject({ state: 'working' });
    expect(events).toContain('member_working');
    expect(events).toContain('member_waiting');

    // A rejected goal while already 'working' must preserve 'working'.
    vi.mocked(fake.runtime.bridge.sendPrompt).mockRejectedValueOnce(
      new Error('queue full'),
    );
    await expect(
      swarm.activateSwarm('coord', { goal: 'rejected goal' }),
    ).rejects.toThrow('queue full');
    expect(await coordinator()).toMatchObject({ state: 'working' });
    unsubscribe();
    await swarm.stopSwarm('coord');
  });

  it('keeps coordinator working when a queued goal starts via pending_prompt_started', async () => {
    const fake = createFakeRuntime(tmpDir, workspaceCwd);
    const swarm = new SwarmOrchestrator(fake.runtime, { stallWatchdogMs: 40 });
    const events: string[] = [];
    const unsubscribe = swarm.subscribe((ev) => events.push(ev.reason));
    await swarm.activateSwarm('coord', { swarmId: 'demo', goal: 'first goal' });
    await swarm.updatePlan('demo', 'coordinator', {
      upsertWorkItems: [
        { id: 'w1', title: 'Ship', owners: ['coordinator'], status: 'running' },
      ],
    });
    await swarm.postMessage('demo', 'coordinator', { text: 'kickoff' });
    await swarm.activateSwarm('coord', { goal: 'queued goal' });

    const coordPrompts = () =>
      vi
        .mocked(fake.runtime.bridge.sendPrompt)
        .mock.calls.filter(([sessionId]) => sessionId === 'coord').length;
    const coordinator = async () =>
      (await swarm.getActiveSwarmForSession('coord')!.store.readRoster()).find(
        (m) => m.name === 'coordinator',
      )!;
    expect(coordPrompts()).toBe(2);

    fake.ensureStream('coord').push({
      type: 'turn_complete',
    } as unknown as BridgeEvent);
    await vi.waitFor(() => expect(events).toContain('member_waiting'), {
      interval: 5,
    });

    fake.ensureStream('coord').push({
      type: 'pending_prompt_started',
    } as unknown as BridgeEvent);
    await vi.waitFor(
      async () => expect((await coordinator()).state).toBe('working'),
      { interval: 5 },
    );

    await new Promise((r) => setTimeout(r, 100));
    expect(events).toContain('member_working');
    expect(coordPrompts()).toBe(2);
    expect(swarm.getActiveSwarmForSession('coord')!.lastStallWakeHead).toBe(-1);
    unsubscribe();
    await swarm.stopSwarm('coord');
  });

  it('revives a stopped coordinator when a queued prompt starts after a turn error', async () => {
    const fake = createFakeRuntime(tmpDir, workspaceCwd);
    const swarm = new SwarmOrchestrator(fake.runtime, { stallWatchdogMs: 40 });
    const events: string[] = [];
    const unsubscribe = swarm.subscribe((ev) => events.push(ev.reason));
    await swarm.activateSwarm('coord', { swarmId: 'demo', goal: 'first goal' });
    await swarm.updatePlan('demo', 'coordinator', {
      upsertWorkItems: [
        { id: 'w1', title: 'Ship', owners: ['coordinator'], status: 'running' },
      ],
    });
    const coordinator = async () =>
      (await swarm.getActiveSwarmForSession('coord')!.store.readRoster()).find(
        (m) => m.name === 'coordinator',
      )!;
    const coordPrompts = () =>
      vi
        .mocked(fake.runtime.bridge.sendPrompt)
        .mock.calls.filter(([sessionId]) => sessionId === 'coord').length;
    expect(coordPrompts()).toBe(1);
    const workingEvents = () =>
      events.filter((r) => r === 'member_working').length;

    fake.ensureStream('coord').push({
      type: 'turn_error',
    } as unknown as BridgeEvent);
    await vi.waitFor(() => expect(events).toContain('member_stopped'), {
      interval: 5,
    });

    // The bridge promotes the next queued prompt past the failed turn, so the
    // member is running again and the armed watchdog must not double-prompt.
    const workingBefore = workingEvents();
    fake.ensureStream('coord').push({
      type: 'pending_prompt_started',
    } as unknown as BridgeEvent);
    await vi.waitFor(() => expect(workingEvents()).toBe(workingBefore + 1), {
      interval: 5,
    });

    await new Promise((r) => setTimeout(r, 100));
    expect((await coordinator()).state).toBe('working');
    expect(coordPrompts()).toBe(1);
    expect(events).not.toContain('stall_wake_coordinator');
    expect(swarm.getActiveSwarmForSession('coord')!.lastStallWakeHead).toBe(-1);
    unsubscribe();
    await swarm.stopSwarm('coord');
  });

  it('prevents a stale concurrent goal rejection from clobbering an accepted goal', async () => {
    const fake = createFakeRuntime(tmpDir, workspaceCwd);
    const swarm = new SwarmOrchestrator(fake.runtime, { stallWatchdogMs: 0 });
    await swarm.activateSwarm('coord', { swarmId: 'demo' });
    const coordinator = async () =>
      (await swarm.getActiveSwarmForSession('coord')!.store.readRoster()).find(
        (m) => m.name === 'coordinator',
      )!;

    let rejectFirst!: (err: Error) => void;
    let resolveFirstStarted!: () => void;
    const firstStarted = new Promise<void>((r) => {
      resolveFirstStarted = r;
    });
    vi.mocked(fake.runtime.bridge.sendPrompt).mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectFirst = reject;
          resolveFirstStarted();
        }),
    );

    const firstPromise = swarm.activateSwarm('coord', { goal: 'stale reject' });
    await firstStarted;
    await swarm.activateSwarm('coord', { goal: 'accepted goal' });
    expect(await coordinator()).toMatchObject({ state: 'working' });

    rejectFirst(new Error('queue full'));
    await expect(firstPromise).rejects.toThrow('queue full');
    expect(await coordinator()).toMatchObject({ state: 'working' });

    // If two concurrent goals BOTH reject from waiting, roll back cleanly.
    fake.ensureStream('coord').push({
      type: 'turn_complete',
    } as unknown as BridgeEvent);
    await vi.waitFor(async () =>
      expect((await coordinator()).state).toBe('waiting'),
    );
    let rejectA!: (err: Error) => void;
    let rejectB!: (err: Error) => void;
    let startedA!: () => void;
    let startedB!: () => void;
    const waitA = new Promise<void>((r) => {
      startedA = r;
    });
    const waitB = new Promise<void>((r) => {
      startedB = r;
    });
    vi.mocked(fake.runtime.bridge.sendPrompt)
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectA = reject;
            startedA();
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectB = reject;
            startedB();
          }),
      );
    const pA = swarm.activateSwarm('coord', { goal: 'reject A' });
    await waitA;
    const pB = swarm.activateSwarm('coord', { goal: 'reject B' });
    await waitB;
    rejectA(new Error('fail A'));
    await expect(pA).rejects.toThrow('fail A');
    expect(await coordinator()).toMatchObject({ state: 'working' });
    rejectB(new Error('fail B'));
    await expect(pB).rejects.toThrow('fail B');
    expect(await coordinator()).toMatchObject({ state: 'waiting' });

    await swarm.stopSwarm('coord');
  });

  it('rolls a worker back when its brief is rejected before admission', async () => {
    const fake = createFakeRuntime(tmpDir, workspaceCwd);
    const swarm = new SwarmOrchestrator(fake.runtime, { stallWatchdogMs: 0 });
    await swarm.activateSwarm('coord', { swarmId: 'demo' });
    const memberNames = async () =>
      (await swarm.getActiveSwarmForSession('coord')!.store.readRoster()).map(
        (m) => m.name,
      );

    vi.mocked(fake.runtime.bridge.sendPrompt).mockRejectedValueOnce(
      new Error('queue full'),
    );
    await expect(
      swarm.addWorkers('demo', 'coordinator', {
        name: 'reviewer',
        brief: 'check',
      }),
    ).rejects.toThrow('queue full');

    // The member never received its brief, so it must not stay in the roster
    // holding a live-worker slot that can never be woken.
    expect(await memberNames()).toEqual(['coordinator']);
    expect(fake.closedSessions).toContain('worker-session-1');

    // The name is reusable, so the coordinator can retry the same add.
    await swarm.addWorkers('demo', 'coordinator', {
      name: 'reviewer',
      brief: 'check',
    });
    expect(await memberNames()).toEqual(['coordinator', 'reviewer']);
    await swarm.stopSwarm('coord');
  });

  it('keeps a mention skipped by a truncated read deliverable', async () => {
    const fake = createFakeRuntime(tmpDir, workspaceCwd);
    const swarm = new SwarmOrchestrator(fake.runtime, { stallWatchdogMs: 0 });
    await swarm.activateSwarm('coord', { swarmId: 'demo' });
    await swarm.addWorkers('demo', 'coordinator', {
      name: 'reviewer',
      brief: 'check',
    });
    const reviewer = async () =>
      (await swarm.getActiveSwarmForSession('coord')!.store.readRoster()).find(
        (m) => m.name === 'reviewer',
      )!;

    fake.ensureStream('worker-session-1').push({
      type: 'turn_complete',
    } as unknown as BridgeEvent);
    await vi.waitFor(async () =>
      expect((await reviewer()).state).toBe('waiting'),
    );

    await swarm.postMessage('demo', 'coordinator', { text: '@reviewer first' });
    await vi.waitFor(async () =>
      expect((await reviewer()).lastDeliveredSeq).toBe(2),
    );
    // The member is mid-turn, so this mention waits for its turn to end.
    await swarm.postMessage('demo', 'coordinator', {
      text: '@reviewer second',
    });
    await swarm.postMessage('demo', 'coordinator', { text: 'unrelated' });

    // A `limit` window shows only the newest post; the mention it skipped must
    // stay deliverable instead of being marked read.
    const page = await swarm.readBoard('demo', 'reviewer', { limit: 1 });
    expect(page.messages.map((m) => m.text)).toEqual(['unrelated']);
    expect((await reviewer()).lastDeliveredSeq).toBe(2);
    expect((await reviewer()).lastReadSeq).toBe(4);

    fake.ensureStream('worker-session-1').push({
      type: 'turn_complete',
    } as unknown as BridgeEvent);
    await vi.waitFor(async () =>
      expect((await reviewer()).lastDeliveredSeq).toBe(4),
    );
    expect(
      fake.prompts.filter((p) => p.sessionId === 'worker-session-1').at(-1)
        ?.text,
    ).toContain('second');
    await swarm.stopSwarm('coord');
  });

  it('rolls an activation back when the coordinator stream cannot be bound', async () => {
    const fake = createFakeRuntime(tmpDir, workspaceCwd);
    const swarm = new SwarmOrchestrator(fake.runtime, { stallWatchdogMs: 0 });
    vi.mocked(fake.runtime.bridge.subscribeEvents).mockImplementation(() => {
      throw new Error('subscriber limit reached');
    });

    await expect(
      swarm.activateSwarm('coord', { swarmId: 'demo' }),
    ).rejects.toThrow('subscribe');
    // An activation nobody can observe must not stay live with its binding.
    expect(swarm.getActiveSwarmForSession('coord')).toBeUndefined();
    expect(fake.removedMcp.map((m) => m.sessionId)).toContain('coord');
  });

  it('rebinds a member whose event stream the bus dropped', async () => {
    const fake = createFakeRuntime(tmpDir, workspaceCwd);
    const swarm = new SwarmOrchestrator(fake.runtime, { stallWatchdogMs: 0 });
    await swarm.activateSwarm('coord', { swarmId: 'demo' });
    await swarm.addWorkers('demo', 'coordinator', {
      name: 'alice',
      brief: 'check',
    });
    const alice = async () =>
      (await swarm.getActiveSwarmForSession('coord')!.store.readRoster()).find(
        (m) => m.name === 'alice',
      )!;

    // A fresh stream per subscription, so a rebind can restore observation.
    const subscribes = vi.mocked(fake.runtime.bridge.subscribeEvents);
    expect(subscribes).toHaveBeenCalledTimes(2);
    subscribes.mockImplementation((sessionId: string) => {
      const stream = createFakeEventStream();
      fake.streams.set(sessionId, stream);
      return stream.iterable;
    });

    // An evicted consumer gets a terminal frame and then a closed stream.
    fake.ensureStream('worker-session-1').push({
      type: 'client_evicted',
    } as unknown as BridgeEvent);
    await vi.waitFor(() => expect(subscribes).toHaveBeenCalledTimes(3));

    fake.streams
      .get('worker-session-1')!
      .push({ type: 'session_closed' } as unknown as BridgeEvent);
    await vi.waitFor(async () => expect((await alice()).state).toBe('stopped'));
    expect(fake.removedMcp.map((m) => m.sessionId)).toContain(
      'worker-session-1',
    );
    await swarm.stopSwarm('coord');
  });

  it('reclaims a member that cannot be observed again', async () => {
    const fake = createFakeRuntime(tmpDir, workspaceCwd);
    const swarm = new SwarmOrchestrator(fake.runtime, { stallWatchdogMs: 0 });
    await swarm.activateSwarm('coord', { swarmId: 'demo' });
    await swarm.addWorkers('demo', 'coordinator', {
      name: 'alice',
      brief: 'check',
    });
    const alice = async () =>
      (await swarm.getActiveSwarmForSession('coord')!.store.readRoster()).find(
        (m) => m.name === 'alice',
      )!;

    // A bus that refuses another subscription leaves no way back.
    vi.mocked(fake.runtime.bridge.subscribeEvents).mockImplementation(() => {
      throw new Error('subscriber limit reached');
    });
    fake.ensureStream('worker-session-1').push({
      type: 'client_evicted',
    } as unknown as BridgeEvent);
    await vi.waitFor(async () => expect((await alice()).state).toBe('stopped'));
    expect(fake.closedSessions).toContain('worker-session-1');
    expect(fake.removedMcp.map((m) => m.sessionId)).toContain(
      'worker-session-1',
    );
    expect(swarm.getActiveSwarmForSession('coord')).toBeDefined();

    // Losing the coordinator's stream ends the swarm rather than stranding it.
    fake.ensureStream('coord').push({
      type: 'client_evicted',
    } as unknown as BridgeEvent);
    await vi.waitFor(() =>
      expect(swarm.getActiveSwarmForSession('coord')).toBeUndefined(),
    );
  });

  it('propagates sub-session lineage and initial @name display labels for coordinator and worker spawns', async () => {
    const fake = createFakeRuntime(tmpDir, workspaceCwd);
    const swarm = new SwarmOrchestrator(fake.runtime, { stallWatchdogMs: 0 });
    await swarm.activateSwarm('coord', { swarmId: 'demo' });

    // Coordinator spawns a top-level worker -> parentSessionId is coordinatorSessionId
    await swarm.addWorkers('demo', 'coordinator', {
      name: 'builder',
      brief: 'Build feature',
    });
    expect(fake.runtime.bridge.spawnOrAttach).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        parentSessionId: 'coord',
        sourceType: 'sub_session',
        sourceId: 'demo',
      }),
    );
    expect(fake.runtime.bridge.updateSessionMetadata).toHaveBeenNthCalledWith(
      1,
      'worker-session-1',
      { displayName: '@builder', titleSource: 'auto' },
    );

    // Worker spawns a helper -> parentSessionId is the calling worker's sessionId
    await swarm.addWorkers('demo', 'builder', {
      name: 'helper',
      brief: 'Verify edge cases',
    });
    expect(fake.runtime.bridge.spawnOrAttach).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        parentSessionId: 'worker-session-1',
        sourceType: 'sub_session',
        sourceId: 'demo',
      }),
    );
    expect(fake.runtime.bridge.updateSessionMetadata).toHaveBeenNthCalledWith(
      2,
      'worker-session-2',
      { displayName: '@helper', titleSource: 'auto' },
    );

    // Throwing updateSessionMetadata does not fail worker spawn
    vi.mocked(fake.runtime.bridge.updateSessionMetadata).mockImplementationOnce(
      () => {
        throw new Error('metadata store unavailable');
      },
    );
    const resilient = await swarm.addWorkers('demo', 'coordinator', {
      name: 'auditor',
      brief: 'Audit changes',
    });
    expect(resilient.added).toEqual([
      { name: 'auditor', sessionId: 'worker-session-3' },
    ]);
    await swarm.stopSwarm('coord');
  });
});
