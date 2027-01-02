/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Config } from '../../config/config.js';
import { StreamEventType, type LlmChat } from '../../core/llm-chat.js';
import { modelChunk, streamOf } from '../../test-utils/model-fixtures.js';
import { AgentCore } from '../runtime/agent-core.js';
import { AgentStatus } from '../runtime/agent-types.js';
import { InProcessBackend } from './InProcessBackend.js';

describe('in-process shell delivery', () => {
  let cwd: string;
  let backend: InProcessBackend;
  let config: Config;
  beforeEach(async () => {
    cwd = mkdtempSync(join(tmpdir(), 'qwen-teammate-shell-'));
    config = new Config({
      cwd,
      targetDir: cwd,
      debugMode: false,
      model: 'qwen3.8-flash',
      usageStatisticsEnabled: false,
      bareMode: true,
    });
    const tools = await config.createToolRegistry(undefined, {
      skipDiscovery: true,
    });
    vi.spyOn(config, 'getToolRegistry').mockReturnValue(tools);
    backend = new InProcessBackend(config);
    await backend.init();
  });
  afterEach(async () => {
    await backend.cleanup();
    vi.restoreAllMocks();
    rmSync(cwd, { recursive: true, force: true });
  });

  async function start(send: ReturnType<typeof vi.fn>, initialTask = 'begin') {
    vi.spyOn(AgentCore.prototype, 'createChat').mockResolvedValue({
      sendMessageStream: send,
      addHistory: vi.fn(),
      getHistory: () => [],
      getHistoryToolCallFingerprints: () => new Map(),
    } as unknown as LlmChat);
    await backend.spawnAgent({
      agentId: 'worker',
      command: 'node',
      args: [],
      cwd,
      inProcess: {
        agentName: 'worker',
        initialTask,
        runtimeConfig: {
          promptConfig: { systemPrompt: 'test' },
          modelConfig: { model: 'qwen3.8-flash' },
          runConfig: { max_turns: 4 },
          toolConfig: { tools: [] },
        },
      },
    });
    return backend.getAgent('worker')!;
  }
  const reply = {
    type: StreamEventType.CHUNK,
    value: modelChunk([{ text: 'done' }]),
  };
  function registerShell() {
    const shells = config.getBackgroundShellRegistry();
    shells.register({
      shellId: 'job',
      ownerAgentId: 'worker',
      command: 'echo done',
      cwd,
      outputPath: join(cwd, 'job.output'),
      status: 'running',
      startTime: 1000,
      abortController: new AbortController(),
    });
    return shells;
  }
  function completeShell() {
    registerShell().complete('job', 0, 2000);
  }

  it('keeps an old shell out of a same-id replacement during tool preparation', async () => {
    const old = await start(vi.fn(() => streamOf(reply)));
    await old.waitForCompletion();
    const shells = registerShell();
    const session = vi.fn();
    shells.setNotificationCallback(session);
    backend.stopAgent('worker');

    let registered: boolean | undefined;
    vi.spyOn(AgentCore.prototype, 'prepareTools').mockImplementationOnce(
      async () => {
        registered = shells.hasAgentNotificationCallback('worker');
        shells.complete('job', 0, 2000);
        return [{ name: 'read_file' }];
      },
    );
    const send = vi.fn().mockImplementation(() => streamOf(reply));
    const agent = await start(send);
    await agent.waitForCompletion();
    expect(registered).toBe(false);
    expect(session).toHaveBeenCalledOnce();
    expect(session.mock.calls[0][1]).toContain('<task-id>job</task-id>');
    expect(send).toHaveBeenCalledOnce();
    expect(JSON.stringify(send.mock.calls[0][1].message)).toContain('begin');
    expect(agent.getStatus()).toBe(AgentStatus.IDLE);
    expect(shells.hasAgentNotificationCallback('worker')).toBe(true);
  });

  it('accepts a shell after startup without an initial task', async () => {
    const send = vi.fn(() => streamOf(reply));
    const agent = await start(send, '');
    completeShell();
    await agent.waitForCompletion();
    expect(send).toHaveBeenCalledOnce();
    expect(agent.getStatus()).toBe(AgentStatus.IDLE);
  });

  it.each(['abort', 'stop', 'stopAll', 'cleanup', 'consumed'])(
    'returns only unread shells on %s',
    async (action) => {
      let release!: () => void;
      const hold = new Promise<void>((resolve) => {
        release = resolve;
      });
      const send = vi
        .fn()
        .mockImplementationOnce(async function* () {
          await hold;
          yield reply;
        })
        .mockImplementation(() => streamOf(reply));
      const agent = await start(send);
      const shells = config.getBackgroundShellRegistry();
      const session = vi.fn();
      shells.setNotificationCallback(session);
      let cleanup: Promise<void> | undefined;
      try {
        await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
        expect(agent.getStatus()).toBe(AgentStatus.RUNNING);
        completeShell();
        expect(shells.get('job')?.notified).toBe(true);
        expect(session).not.toHaveBeenCalled();
        if (action === 'cleanup') {
          cleanup = backend.cleanup();
        } else if (action === 'stop') backend.stopAgent('worker');
        else if (action === 'stopAll') backend.stopAll();
        else if (action === 'abort') agent.abort();
        if (action !== 'consumed') expect(session).toHaveBeenCalledOnce();
        if (action !== 'abort' && action !== 'consumed')
          expect(shells.hasAgentNotificationCallback('worker')).toBe(false);
      } finally {
        release();
        await agent.waitForCompletion();
        await cleanup;
      }
      agent.abort();
      const notices = agent
        .getMessages()
        .filter((item) =>
          String(item.content).includes('<task-id>job</task-id>'),
        );
      expect(notices).toHaveLength(action === 'consumed' ? 1 : 0);
      shells.setNotificationCallback(session);
      if (action === 'consumed') {
        expect(send).toHaveBeenCalledTimes(2);
        expect(JSON.stringify(send.mock.calls[1])).toContain(
          '<task-id>job</task-id>',
        );
        expect(session).not.toHaveBeenCalled();
      } else {
        expect(send).toHaveBeenCalledOnce();
        expect(session).toHaveBeenCalledOnce();
        expect(session.mock.calls[0][1]).toContain('<task-id>job</task-id>');
      }
    },
  );
  it('retires the route on a failed follow-up after idle', async () => {
    const send = vi
      .fn()
      .mockImplementationOnce(() => streamOf(reply))
      .mockRejectedValueOnce(new Error('failed follow-up'));
    const agent = await start(send);
    await agent.waitForCompletion();
    const shells = config.getBackgroundShellRegistry();
    expect(agent.getStatus()).toBe(AgentStatus.IDLE);
    expect(shells.hasAgentNotificationCallback('worker')).toBe(true);
    const session = vi.fn();
    shells.setNotificationCallback(session);
    completeShell();
    await agent.waitForCompletion();
    expect(agent.getStatus()).toBe(AgentStatus.FAILED);
    expect(session).toHaveBeenCalledOnce();
    expect(shells.hasAgentNotificationCallback('worker')).toBe(false);
  });
});
