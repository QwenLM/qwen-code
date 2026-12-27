/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatRecord } from '@qwen-code/qwen-code-core';
import { getSubagentSessionDir } from '@qwen-code/qwen-code-core/agents/agent-transcript.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { slimToolResultDisplay } from '@qwen-code/qwen-code-core/utils/tool-result-display-envelope.js';
import { SessionNotFoundError } from '@qwen-code/acp-bridge/bridgeErrors';
import type { WorkspaceRuntime } from './workspace-registry.js';
import {
  createVirtualSubagentSessionId,
  parseVirtualSubagentSessionId,
  preferTerminalTaskStatus,
  VirtualSubagentSessions,
} from './virtual-subagent-sessions.js';

const tempDirs: string[] = [];

it.each([
  new Error('bridge disconnected'),
  new SessionNotFoundError('parent', undefined, 'session_closing'),
])(
  'does not read persisted detail when the live parent fails with %s',
  async (error) => {
    const runtime = {
      bridge: {
        getSessionTasksStatus: async () => {
          throw error;
        },
      },
    } as unknown as WorkspaceRuntime;
    await expect(
      new VirtualSubagentSessions().resolve(runtime, 'parent', 'agent'),
    ).rejects.toBe(error);
  },
);

it.each(['running', 'paused'])(
  'keeps a terminal task status over non-terminal %s metrics',
  (metricsStatus) => {
    expect(preferTerminalTaskStatus(metricsStatus, 'completed')).toBe(
      'completed',
    );
  },
);

afterEach(async () => {
  await Promise.all(
    tempDirs
      .splice(0)
      .map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

function record(
  uuid: string,
  parentUuid: string | null,
  type: 'user' | 'assistant',
  text: string,
): ChatRecord {
  return {
    uuid,
    parentUuid,
    sessionId: 'parent-session',
    timestamp: new Date().toISOString(),
    type,
    cwd: '/workspace',
    version: 'test',
    message: {
      role: type === 'assistant' ? 'model' : 'user',
      parts: [{ text }],
    },
  };
}

function activeTarget(sessions: VirtualSubagentSessions): {
  refreshLive: () => Promise<void>;
  subscribers: number;
} {
  const targets = (
    sessions as unknown as {
      targets: Map<
        string,
        { refreshLive: () => Promise<void>; subscribers: number }
      >;
    }
  ).targets;
  const target = targets.values().next().value;
  if (!target) throw new Error('Expected an active virtual subagent target');
  return target;
}

describe('VirtualSubagentSessions', () => {
  it('rejects invalid, oversized, or non-round-trippable id parts', () => {
    expect(() =>
      createVirtualSubagentSessionId('parent session', 'agent-1'),
    ).toThrow('valid id parts');
    expect(() =>
      createVirtualSubagentSessionId('parent/session', 'agent-1'),
    ).toThrow('valid id parts');
    expect(() =>
      createVirtualSubagentSessionId('parent:session', 'agent-1'),
    ).toThrow('valid id parts');
    expect(() =>
      createVirtualSubagentSessionId('parent.session', 'agent-1'),
    ).toThrow('valid id parts');
    expect(() => createVirtualSubagentSessionId('', 'agent-1')).toThrow(
      'valid id parts',
    );
    expect(() =>
      createVirtualSubagentSessionId('a'.repeat(501), 'agent-1'),
    ).toThrow('valid id parts');
    expect(() => createVirtualSubagentSessionId('parent-session', '')).toThrow(
      'valid id parts',
    );
    expect(() =>
      createVirtualSubagentSessionId('parent-session', 'a'.repeat(501)),
    ).toThrow('valid id parts');
    expect(() =>
      createVirtualSubagentSessionId('parent-session', '界'.repeat(493)),
    ).toThrow('exceeds 2000 characters');
    expect(() =>
      createVirtualSubagentSessionId('parent-session', '\ud800'),
    ).toThrow('valid id parts');
  });

  it.each([
    ['a'.repeat(500), 696],
    [`${'界'.repeat(492)}aa`, 2_000],
  ])(
    'round-trips an agent id at an accepted length boundary',
    (agentId, expectedSessionIdLength) => {
      const sessionId = createVirtualSubagentSessionId(
        'parent-session',
        agentId,
      );

      expect(sessionId).toHaveLength(expectedSessionIdLength);
      expect(parseVirtualSubagentSessionId(sessionId)).toEqual({
        parentSessionId: 'parent-session',
        agentId,
      });
    },
  );

  it.each([
    ['non-canonical parent encoding', true, false],
    ['non-canonical agent encoding', false, true],
  ])('rejects %s', (_name, padParent, padAgent) => {
    const sessionId = createVirtualSubagentSessionId(
      'parent-session',
      'agent-1',
    );
    const [parentPart, agentPart] = sessionId
      .slice('subagent.'.length)
      .split('.');
    const nonCanonicalSessionId = `subagent.${parentPart}${padParent ? '=' : ''}.${agentPart}${padAgent ? '=' : ''}`;

    expect(
      parseVirtualSubagentSessionId(nonCanonicalSessionId),
    ).toBeUndefined();
  });

  it('rejects a non-canonical agent encoding that decodes as garbage', () => {
    const sessionId = createVirtualSubagentSessionId(
      'parent-session',
      'agent-1',
    );
    const [parentPart] = sessionId.slice('subagent.'.length).split('.');

    expect(
      parseVirtualSubagentSessionId(`subagent.${parentPart}.garbage`),
    ).toBeUndefined();
  });

  it('rejects a parent part outside the strict charset', () => {
    const parentPart = Buffer.from('../foo', 'utf8').toString('base64url');
    const agentPart = Buffer.from('agent-1', 'utf8').toString('base64url');

    expect(
      parseVirtualSubagentSessionId(`subagent.${parentPart}.${agentPart}`),
    ).toBeUndefined();
  });

  it('rejects an oversized parent part above the part length cap', () => {
    const parentPart = Buffer.from('a'.repeat(600), 'utf8').toString(
      'base64url',
    );
    const agentPart = Buffer.from('agent-1', 'utf8').toString('base64url');

    expect(
      parseVirtualSubagentSessionId(`subagent.${parentPart}.${agentPart}`),
    ).toBeUndefined();
  });

  it('rejects an oversized session id at the parse-side total length cap', () => {
    // Both decoded parts sit exactly at the part length cap, so only the
    // total length check can reject this id.
    const parentPart = Buffer.from('a'.repeat(500), 'utf8').toString(
      'base64url',
    );
    const agentPart = Buffer.from('界'.repeat(500), 'utf8').toString(
      'base64url',
    );
    const sessionId = `subagent.${parentPart}.${agentPart}`;

    expect(sessionId).toHaveLength(2677);
    expect(parseVirtualSubagentSessionId(sessionId)).toBeUndefined();
  });

  it.each(['general-purpose-agent:8', 'general-purpose-agent/8'])(
    'round-trips an existing agent id containing reserved characters: %s',
    (agentId) => {
      const sessionId = createVirtualSubagentSessionId(
        'parent-session',
        agentId,
      );

      expect(parseVirtualSubagentSessionId(sessionId)).toEqual({
        parentSessionId: 'parent-session',
        agentId,
      });
    },
  );

  it.each(['fork-agent-1', 'general-purpose-agent:8'])(
    'resolves an out-of-band task by agent task id: %s',
    async (taskId) => {
      const runtime = {
        workspaceId: 'workspace-1',
        workspaceCwd: '/workspace',
        env: { mode: 'parent-process', overlayKeys: [] },
        bridge: {
          getSessionTasksStatus: async () => ({
            v: 1 as const,
            sessionId: 'parent-session',
            now: Date.now(),
            tasks: [
              {
                kind: 'agent' as const,
                id: taskId,
                label: 'Review current changes',
                description: 'Review current changes',
                status: 'running' as const,
                startTime: Date.now(),
                runtimeMs: 1,
                outputFile: `/tmp/${taskId}.jsonl`,
                isBackgrounded: true,
              },
            ],
          }),
        },
      } as unknown as WorkspaceRuntime;

      const resolved = await new VirtualSubagentSessions().resolve(
        runtime,
        'parent-session',
        taskId,
      );

      expect(resolved).toMatchObject({
        taskId,
        title: 'Review current changes',
        status: 'running',
      });
      expect(parseVirtualSubagentSessionId(resolved!.sessionId)).toEqual({
        parentSessionId: 'parent-session',
        agentId: taskId,
      });
    },
  );

  it('resolves, fully loads, and independently streams an agent transcript', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-subagent-'));
    tempDirs.push(dir);
    const outputFile = path.join(dir, 'agent.jsonl');
    await fs.writeFile(
      outputFile,
      `${JSON.stringify(record('one', null, 'user', 'task'))}\n${JSON.stringify(
        {
          ...record('two', 'one', 'assistant', 'first'),
          timestamp: new Date(1_000).toISOString(),
          agentRunId: 'run-one',
          agentRound: 1,
        },
      )}\n`,
    );
    await fs.writeFile(
      `${outputFile}.stream`,
      `${JSON.stringify({
        v: 1,
        runId: 'run-one',
        round: 1,
        text: 'completed round duplicate',
        thought: false,
        timestamp: 500,
      })}\n${JSON.stringify({
        v: 1,
        runId: 'run-one',
        round: 2,
        text: 'already streaming',
        thought: false,
        timestamp: Date.now(),
      })}\n`,
    );

    const runtime = {
      workspaceId: 'workspace-1',
      workspaceCwd: '/workspace',
      sessionRuntimeBaseDir: Storage.getRuntimeBaseDir(),
      env: { mode: 'parent-process', overlayKeys: [] },
      bridge: {
        getSessionTasksStatus: async () => ({
          v: 1 as const,
          sessionId: 'parent-session',
          now: Date.now(),
          tasks: [
            {
              kind: 'agent' as const,
              id: 'general-purpose-call-1',
              label: 'agent: research',
              description: 'research',
              status: 'running' as const,
              startTime: Date.now(),
              runtimeMs: 1,
              stats: {
                totalTokens: 321,
                toolUses: 2,
                durationMs: 4_500,
              },
              outputFile,
              isBackgrounded: false,
              toolUseId: 'call-1',
            },
          ],
        }),
      },
    } as unknown as WorkspaceRuntime;
    const sessions = new VirtualSubagentSessions();
    const resolved = await sessions.resolve(
      runtime,
      'parent-session',
      'call-1',
    );

    expect(resolved?.title).toBe('agent: research');
    expect(resolved).toMatchObject({
      taskId: 'general-purpose-call-1',
      status: 'running',
      durationMs: 4_500,
      totalTokens: 321,
    });
    expect(parseVirtualSubagentSessionId(resolved!.sessionId)).toEqual({
      parentSessionId: 'parent-session',
      agentId: 'general-purpose-call-1',
    });

    const loaded = await sessions.load(runtime, resolved!.sessionId, 'detail');
    expect(loaded).toMatchObject({
      sessionId: resolved!.sessionId,
      attached: true,
      clientId: 'detail',
      historyHasMore: false,
    });
    expect(loaded?.compactedReplay.length).toBeGreaterThan(0);
    expect(JSON.stringify(loaded?.compactedReplay)).toContain(
      'already streaming',
    );
    expect(JSON.stringify(loaded?.compactedReplay)).not.toContain(
      'completed round duplicate',
    );

    const abort = new AbortController();
    const stream = await sessions.subscribe(runtime, resolved!.sessionId, {
      signal: abort.signal,
      lastEventId: loaded?.lastEventId,
    });
    const iterator = stream![Symbol.asyncIterator]();
    expect((await iterator.next()).value?.type).toBe('replay_complete');
    const nestedCall: ChatRecord = {
      ...record('nested-call', 'two', 'assistant', ''),
      message: {
        role: 'model',
        parts: [{ functionCall: { id: 'nested', name: 'agent', args: {} } }],
      },
    };
    const nestedReadiness = (ready: boolean): ChatRecord => ({
      ...record(
        ready ? 'nested-ready' : 'nested-creating',
        ready ? 'nested-creating' : 'nested-call',
        'assistant',
        '',
      ),
      type: 'system',
      message: undefined,
      subtype: 'agent_session_ready',
      systemPayload: { callId: 'nested', subagentSessionReady: ready },
    });
    await fs.appendFile(
      outputFile,
      [nestedCall, nestedReadiness(false)]
        .map((entry) => JSON.stringify(entry) + '\n')
        .join(''),
    );
    await activeTarget(sessions).refreshLive();
    expect(JSON.stringify((await iterator.next()).value)).toContain(
      '"toolCallId":"nested"',
    );
    expect(JSON.stringify((await iterator.next()).value)).toContain(
      '"subagentSessionReady":false',
    );
    await fs.appendFile(
      outputFile,
      JSON.stringify(nestedReadiness(true)) + '\n',
    );
    await activeTarget(sessions).refreshLive();
    const readyUpdate = JSON.stringify((await iterator.next()).value);
    expect(readyUpdate).toContain('"toolCallId":"nested"');
    expect(readyUpdate).toContain('"subagentSessionReady":true');
    const readyReload = await sessions.load(runtime, resolved!.sessionId);
    expect(JSON.stringify(readyReload?.compactedReplay)).toContain(
      '"subagentSessionReady":true',
    );
    await fs.rm(`${outputFile}.stream`);
    await activeTarget(sessions).refreshLive();
    await fs.writeFile(
      `${outputFile}.stream`,
      `${JSON.stringify({
        v: 1,
        runId: 'run-two',
        round: 1,
        text: `resumed round live ${'x'.repeat(512)}`,
        thought: false,
        timestamp: Date.now(),
      })}\n`,
    );
    await activeTarget(sessions).refreshLive();
    const streamed = await iterator.next();
    const reloaded = await sessions.load(runtime, resolved!.sessionId);
    await fs.writeFile(
      outputFile,
      `${JSON.stringify({
        ...record('replacement', null, 'assistant', 'replacement canonical'),
        timestamp: new Date(100).toISOString(),
      })}\n`,
    );
    await activeTarget(sessions).refreshLive();
    const replaced = await iterator.next();
    await fs.writeFile(
      `${outputFile}.stream`,
      `${JSON.stringify({
        v: 1,
        text: 'stream after rewind',
        thought: false,
        timestamp: 200,
      })}\n`,
    );
    await activeTarget(sessions).refreshLive();
    const afterRewind = await iterator.next();
    abort.abort();
    await iterator.return?.();
    expect(streamed?.value).toMatchObject({ type: 'session_update' });
    expect(JSON.stringify(reloaded?.compactedReplay)).toContain(
      'resumed round live',
    );
    expect(JSON.stringify(replaced?.value)).toContain('replacement canonical');
    expect(JSON.stringify(afterRewind.value)).toContain('stream after rewind');
  });

  it('releases the subscriber count when the initial refresh fails', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-subagent-'));
    tempDirs.push(dir);
    // The property under test: any non-ENOENT failure of the initial refresh
    // releases the subscriber count (readNewRecords swallows only ENOENT and
    // rethrows the rest). A NUL byte makes Node's path argument validation throw
    // a non-ENOENT error on any fs access, deterministically on every platform
    // (the EISDIR-via-directory trick is not portable to Windows).
    const outputFile = path.join(dir, 'invalid\0transcript');
    const runtime = {
      workspaceId: 'workspace-refresh-error',
      workspaceCwd: '/workspace',
      sessionRuntimeBaseDir: Storage.getRuntimeBaseDir(),
      env: { mode: 'parent-process', overlayKeys: [] },
      bridge: {
        getSessionTasksStatus: async () => ({
          v: 1 as const,
          sessionId: 'parent-session',
          now: Date.now(),
          tasks: [
            {
              kind: 'agent' as const,
              id: 'agent-error',
              label: 'agent',
              description: 'agent',
              status: 'running' as const,
              startTime: Date.now(),
              runtimeMs: 1,
              outputFile,
              isBackgrounded: false,
              toolUseId: 'call-error',
            },
          ],
        }),
      },
    } as unknown as WorkspaceRuntime;
    const sessions = new VirtualSubagentSessions();
    const sessionId = createVirtualSubagentSessionId(
      'parent-session',
      'agent-error',
    );
    const stream = await sessions.subscribe(runtime, sessionId, {
      signal: new AbortController().signal,
    });

    await expect(stream![Symbol.asyncIterator]().next()).rejects.toThrow();
    expect(activeTarget(sessions).subscribers).toBe(0);
  });

  it('isolates cached targets by workspace runtime', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-subagent-'));
    tempDirs.push(dir);
    const makeRuntime = async (workspaceId: string, text: string) => {
      const outputFile = path.join(dir, `${workspaceId}.jsonl`);
      await fs.writeFile(
        outputFile,
        `${JSON.stringify(record('one', null, 'user', text))}\n`,
      );
      await fs.writeFile(
        `${outputFile}.stream`,
        `${JSON.stringify({
          v: 1,
          round: 1,
          text: `${text} stale stream`,
          thought: false,
          timestamp: Date.now(),
        })}\n`,
      );
      return {
        workspaceId,
        workspaceCwd: `/workspace/${workspaceId}`,
        sessionRuntimeBaseDir: Storage.getRuntimeBaseDir(),
        env: { mode: 'parent-process', overlayKeys: [] },
        bridge: {
          getSessionTasksStatus: async () => ({
            v: 1 as const,
            sessionId: 'parent-session',
            now: Date.now(),
            tasks: [
              {
                kind: 'agent' as const,
                id: 'agent-1',
                label: 'agent',
                description: 'agent',
                status: 'completed' as const,
                startTime: Date.now(),
                runtimeMs: 1,
                outputFile,
                isBackgrounded: false,
                toolUseId: 'call-1',
              },
            ],
          }),
        },
      } as unknown as WorkspaceRuntime;
    };
    const firstRuntime = await makeRuntime('workspace-1', 'first workspace');
    const secondRuntime = await makeRuntime('workspace-2', 'second workspace');
    const sessionId = 'subagent.cGFyZW50LXNlc3Npb24.YWdlbnQtMQ';
    const sessions = new VirtualSubagentSessions();

    const first = await sessions.load(firstRuntime, sessionId);
    const second = await sessions.load(secondRuntime, sessionId);

    expect(first?.workspaceCwd).toBe('/workspace/workspace-1');
    expect(second?.workspaceCwd).toBe('/workspace/workspace-2');
    expect(JSON.stringify(second?.compactedReplay)).toContain(
      'second workspace',
    );
    expect(JSON.stringify(second?.compactedReplay)).not.toContain(
      'first workspace',
    );
    expect(JSON.stringify(second?.compactedReplay)).not.toContain(
      'stale stream',
    );
  });

  it('keeps later canonical rounds when one streamed round is reconciled', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-subagent-'));
    tempDirs.push(dir);
    const outputFile = path.join(dir, 'agent.jsonl');
    await fs.writeFile(
      outputFile,
      `${JSON.stringify(record('one', null, 'user', 'task'))}\n`,
    );
    await fs.writeFile(
      `${outputFile}.stream`,
      `${JSON.stringify({
        v: 1,
        runId: 'run-batch',
        round: 1,
        text: 'streamed first round',
        thought: false,
        timestamp: Date.now(),
      })}\n`,
    );
    const runtime = {
      workspaceId: 'workspace-batch',
      workspaceCwd: '/workspace',
      sessionRuntimeBaseDir: Storage.getRuntimeBaseDir(),
      env: { mode: 'parent-process', overlayKeys: [] },
      bridge: {
        getSessionTasksStatus: async () => ({
          v: 1 as const,
          sessionId: 'parent-session',
          now: Date.now(),
          tasks: [
            {
              kind: 'agent' as const,
              id: 'agent-batch',
              label: 'agent',
              description: 'agent',
              status: 'running' as const,
              startTime: Date.now(),
              runtimeMs: 1,
              outputFile,
              isBackgrounded: false,
              toolUseId: 'call-batch',
            },
          ],
        }),
      },
    } as unknown as WorkspaceRuntime;
    const sessions = new VirtualSubagentSessions();
    const resolved = await sessions.resolve(
      runtime,
      'parent-session',
      'call-batch',
    );
    const loaded = await sessions.load(runtime, resolved!.sessionId);
    const abort = new AbortController();
    const stream = await sessions.subscribe(runtime, resolved!.sessionId, {
      signal: abort.signal,
      lastEventId: loaded!.lastEventId,
    });
    const iterator = stream![Symbol.asyncIterator]();
    expect((await iterator.next()).value?.type).toBe('replay_complete');

    await fs.appendFile(
      outputFile,
      `${JSON.stringify({
        ...record('two', 'one', 'assistant', 'streamed first round'),
        agentRunId: 'run-batch',
        agentRound: 1,
      })}\n${JSON.stringify({
        ...record('three', 'two', 'assistant', 'canonical second round'),
        agentRunId: 'run-batch',
        agentRound: 2,
      })}\n`,
    );

    const update = await iterator.next();
    abort.abort();
    await iterator.return?.();
    expect(JSON.stringify(update.value)).toContain('canonical second round');
  });

  it('does not replay a second load snapshot again on subscribe', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-subagent-'));
    tempDirs.push(dir);
    const outputFile = path.join(dir, 'agent.jsonl');
    await fs.writeFile(
      outputFile,
      `${JSON.stringify(record('one', null, 'user', 'task'))}\n`,
    );
    const runtime = {
      workspaceId: 'workspace-reload',
      workspaceCwd: '/workspace',
      sessionRuntimeBaseDir: Storage.getRuntimeBaseDir(),
      env: { mode: 'parent-process', overlayKeys: [] },
      bridge: {
        getSessionTasksStatus: async () => ({
          v: 1 as const,
          sessionId: 'parent-session',
          now: Date.now(),
          tasks: [
            {
              kind: 'agent' as const,
              id: 'agent-reload',
              label: 'agent',
              description: 'agent',
              status: 'running' as const,
              startTime: Date.now(),
              runtimeMs: 1,
              outputFile,
              isBackgrounded: false,
              toolUseId: 'call-reload',
            },
          ],
        }),
      },
    } as unknown as WorkspaceRuntime;
    const sessions = new VirtualSubagentSessions();
    const resolved = await sessions.resolve(
      runtime,
      'parent-session',
      'call-reload',
    );
    await sessions.load(runtime, resolved!.sessionId);
    await fs.appendFile(
      outputFile,
      `${JSON.stringify({
        ...record('two', 'one', 'assistant', 'between snapshots'),
        agentRunId: 'run-reload',
        agentRound: 1,
      })}\n`,
    );

    const loaded = await sessions.load(runtime, resolved!.sessionId);
    expect(JSON.stringify(loaded!.compactedReplay)).toContain(
      'between snapshots',
    );
    await fs.writeFile(
      `${outputFile}.stream`,
      `${JSON.stringify({
        v: 1,
        runId: 'run-reload',
        round: 1,
        text: 'between snapshots',
        thought: false,
        timestamp: Date.now(),
      })}\n`,
    );
    const abort = new AbortController();
    const stream = await sessions.subscribe(runtime, resolved!.sessionId, {
      signal: abort.signal,
      lastEventId: loaded!.lastEventId,
    });
    const iterator = stream![Symbol.asyncIterator]();
    const replayed: unknown[] = [];
    for (;;) {
      const next = await iterator.next();
      if (next.value?.type === 'replay_complete') break;
      replayed.push(next.value);
    }
    abort.abort();
    await iterator.return?.();
    expect(JSON.stringify(replayed)).not.toContain('between snapshots');
  });

  it('keeps task status while supplementing terminal metrics', async () => {
    const runtimeDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-subagent-runtime-'),
    );
    tempDirs.push(runtimeDir);
    const workspaceCwd = path.join(runtimeDir, 'workspace');
    const projectDir = Storage.runWithRuntimeBaseDir(
      runtimeDir,
      workspaceCwd,
      () => new Storage(workspaceCwd).getProjectDir(),
    );
    const parentSessionId = 'running-parent';
    const toolCallId = 'call-running';
    const outputFile = path.join(runtimeDir, 'running-agent.jsonl');
    await fs.mkdir(path.join(projectDir, 'chats'), { recursive: true });
    await fs.writeFile(
      path.join(projectDir, 'chats', `${parentSessionId}.jsonl`),
      `${JSON.stringify({
        ...record('result', null, 'user', ''),
        sessionId: parentSessionId,
        type: 'tool_result',
        toolCallResult: slimToolResultDisplay({
          callId: toolCallId,
          status: 'success',
          resultDisplay: {
            type: 'task_execution',
            status: 'running',
            result: 'r'.repeat(10_000),
            executionSummary: { totalTokens: 999 },
          },
        }),
      })}\n`,
    );
    expect(
      await fs.readFile(
        path.join(projectDir, 'chats', `${parentSessionId}.jsonl`),
        'utf8',
      ),
    ).toContain('$qwenDisplayEnvelope');
    await fs.writeFile(
      outputFile,
      `${JSON.stringify(record('child', null, 'user', 'task'))}\n`,
    );
    let taskStatus: 'running' | 'completed' = 'running';
    const runtime = {
      workspaceId: 'running-workspace',
      workspaceCwd,
      sessionRuntimeBaseDir: runtimeDir,
      env: {
        mode: 'runtime-overlay',
        overlayKeys: ['QWEN_RUNTIME_DIR'],
        effectiveEnv: { QWEN_RUNTIME_DIR: runtimeDir },
      },
      bridge: {
        getSessionTasksStatus: async () => ({
          v: 1 as const,
          sessionId: parentSessionId,
          now: Date.now(),
          tasks: [
            {
              kind: 'agent' as const,
              id: 'general-purpose-running',
              label: 'running agent',
              description: 'running agent',
              status: taskStatus,
              startTime: Date.now(),
              runtimeMs: 1,
              stats: { totalTokens: 123, toolUses: 1, durationMs: 500 },
              outputFile,
              isBackgrounded: false,
              toolUseId: toolCallId,
            },
          ],
        }),
      },
    } as unknown as WorkspaceRuntime;

    const sessions = new VirtualSubagentSessions();
    const resolved = await sessions.resolve(
      runtime,
      parentSessionId,
      toolCallId,
    );

    expect(resolved).toMatchObject({
      status: 'running',
      durationMs: 500,
      totalTokens: 123,
    });
    const loaded = await sessions.load(runtime, resolved!.sessionId);
    const abort = new AbortController();
    const stream = await sessions.subscribe(runtime, resolved!.sessionId, {
      signal: abort.signal,
      lastEventId: loaded!.lastEventId,
    });
    const iterator = stream![Symbol.asyncIterator]();
    expect((await iterator.next()).value?.type).toBe('replay_complete');

    taskStatus = 'completed';
    await fs.appendFile(
      outputFile,
      `${JSON.stringify(
        record('final', 'child', 'assistant', 'final canonical output'),
      )}\n`,
    );
    expect(
      await sessions.resolve(runtime, parentSessionId, toolCallId),
    ).toMatchObject({ status: 'completed', totalTokens: 999 });
    await activeTarget(sessions).refreshLive();
    const finalUpdate = await iterator.next();
    expect(JSON.stringify(finalUpdate?.value)).toContain(
      'final canonical output',
    );

    await fs.appendFile(
      `${outputFile}.stream`,
      `${JSON.stringify({
        v: 1,
        round: 1,
        text: 'must not be polled after completion',
        thought: false,
        timestamp: Date.now(),
      })}\n`,
    );
    const next = iterator.next();
    let settled = false;
    void next.then(() => {
      settled = true;
    });
    vi.useFakeTimers();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(settled).toBe(false);
    vi.useRealTimers();
    abort.abort();
    await next;
    await iterator.return?.();
  });

  it('keeps terminal legacy sidecar status over the background launch result', async () => {
    const runtimeDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-subagent-runtime-'),
    );
    tempDirs.push(runtimeDir);
    const workspaceCwd = path.join(runtimeDir, 'workspace');
    const projectDir = Storage.runWithRuntimeBaseDir(
      runtimeDir,
      workspaceCwd,
      () => new Storage(workspaceCwd).getProjectDir(),
    );
    const parentSessionId = 'legacy-parent';
    const toolCallId = 'call-old';
    const prompt = 'legacy launch prompt';
    await fs.mkdir(path.join(projectDir, 'chats'), { recursive: true });
    await fs.writeFile(
      path.join(projectDir, 'chats', `${parentSessionId}.jsonl`),
      `${JSON.stringify({
        ...record('root', null, 'assistant', ''),
        sessionId: parentSessionId,
        message: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: toolCallId,
                name: 'agent',
                args: {
                  description: 'legacy task',
                  prompt,
                  subagent_type: 'general-purpose',
                },
              },
            },
          ],
        },
      })}\n${JSON.stringify({
        ...record('result', 'root', 'user', ''),
        sessionId: parentSessionId,
        type: 'tool_result',
        toolCallResult: {
          callId: toolCallId,
          status: 'success',
          resultDisplay: {
            type: 'task_execution',
            status: 'background',
            tokenCount: 123,
            executionSummary: {
              totalDurationMs: 88_610,
              totalTokens: 1_234,
              inputTokens: 1_000,
              outputTokens: 234,
              cachedTokens: 800,
            },
          },
        },
      })}\n`,
    );
    const sessionDir = getSubagentSessionDir(projectDir, parentSessionId);
    await fs.mkdir(sessionDir, { recursive: true });
    const outputFile = path.join(
      sessionDir,
      'agent-general-purpose-random.jsonl',
    );
    await fs.writeFile(
      outputFile,
      `${JSON.stringify({
        ...record('child', null, 'user', prompt),
        sessionId: parentSessionId,
      })}\n`,
    );
    await fs.writeFile(
      outputFile.replace(/\.jsonl$/, '.meta.json'),
      JSON.stringify({
        agentId: 'general-purpose-random',
        agentType: 'general-purpose',
        description: 'legacy task',
        parentSessionId,
        parentAgentId: null,
        createdAt: new Date().toISOString(),
        status: 'completed',
      }),
    );
    const runtime = {
      workspaceId: 'legacy-workspace',
      workspaceCwd,
      sessionRuntimeBaseDir: runtimeDir,
      env: {
        mode: 'runtime-overlay',
        overlayKeys: ['QWEN_RUNTIME_DIR'],
        effectiveEnv: { QWEN_RUNTIME_DIR: runtimeDir },
      },
      bridge: {
        getSessionTasksStatus: async () => ({
          v: 1 as const,
          sessionId: parentSessionId,
          now: Date.now(),
          tasks: [
            {
              kind: 'agent' as const,
              id: 'general-purpose-random',
              label: 'legacy task',
              description: 'legacy task',
              status: 'completed' as const,
              startTime: Date.now(),
              runtimeMs: 1,
              outputFile,
              isBackgrounded: true,
            },
          ],
        }),
      },
    } as unknown as WorkspaceRuntime;

    const resolved = await new VirtualSubagentSessions().resolve(
      runtime,
      parentSessionId,
      toolCallId,
    );

    expect(parseVirtualSubagentSessionId(resolved!.sessionId)?.agentId).toBe(
      'general-purpose-random',
    );
    expect(resolved).toMatchObject({
      status: 'completed',
      durationMs: 88_610,
      totalTokens: 1_234,
      inputTokens: 1_000,
      outputTokens: 234,
      cachedTokens: 800,
    });
  });
});

it.each([
  { unloaded: false, dead: false },
  { unloaded: true, dead: false },
  { unloaded: false, dead: true },
  { unloaded: true, dead: true },
])(
  'resolves a workflow dispatch with owner state %j',
  async ({ unloaded, dead }) => {
    const runtimeDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-workflow-detail-'),
    );
    tempDirs.push(runtimeDir);
    const workspaceCwd = path.join(runtimeDir, 'workspace');
    const projectDir = Storage.runWithRuntimeBaseDir(
      runtimeDir,
      workspaceCwd,
      () => new Storage(workspaceCwd).getProjectDir(),
    );
    const parentSessionId = 'workflow-parent';
    const agentId = 'workflow-agent-1234';
    const sessionDir = getSubagentSessionDir(projectDir, parentSessionId);
    await fs.mkdir(sessionDir, { recursive: true });
    const outputFile = path.join(sessionDir, `agent-${agentId}.jsonl`);
    await fs.writeFile(
      outputFile,
      `${JSON.stringify({ ...record('prompt', null, 'user', 'Inspect workflow activity'), sessionId: parentSessionId })}\n`,
    );
    const metaPath = outputFile.replace(/\.jsonl$/, '.meta.json');
    const meta = {
      agentId,
      agentType: 'reviewer',
      description: 'Inspect workflow activity',
      parentSessionId,
      parentAgentId: null,
      createdAt: new Date(1_000).toISOString(),
      status: 'running',
      isBackgrounded: false,
      workflowOwner: {
        pid: dead ? 2147483647 : process.pid,
        hostname: os.hostname(),
      },
    };
    await fs.writeFile(metaPath, JSON.stringify(meta));
    const runtime = {
      workspaceId: 'workflow-workspace',
      workspaceCwd,
      sessionRuntimeBaseDir: runtimeDir,
      env: {
        mode: 'runtime-overlay',
        overlayKeys: ['QWEN_RUNTIME_DIR'],
        effectiveEnv: { QWEN_RUNTIME_DIR: runtimeDir },
      },
      bridge: {
        getSessionTasksStatus: async () => {
          if (unloaded) throw new SessionNotFoundError(parentSessionId);
          return {
            v: 1,
            sessionId: parentSessionId,
            now: Date.now(),
            tasks: [],
          };
        },
      },
    } as unknown as WorkspaceRuntime;
    const sessions = new VirtualSubagentSessions();
    if (!dead) {
      await fs.writeFile(
        metaPath,
        JSON.stringify({
          ...meta,
          workflowOwner: {
            pid: 2147483647,
            hostname: `${os.hostname()}-other-host`,
          },
        }),
      );
      expect(
        await sessions.resolve(runtime, parentSessionId, agentId),
      ).toMatchObject({ status: 'running' });
      await fs.writeFile(
        metaPath,
        JSON.stringify({ ...meta, workflowOwner: undefined }),
      );
      expect(
        await sessions.resolve(runtime, parentSessionId, agentId),
      ).toMatchObject({ status: 'running' });
      await fs.writeFile(metaPath, JSON.stringify(meta));
    }
    const running = await sessions.resolve(runtime, parentSessionId, agentId);
    expect(running).toMatchObject({
      taskId: agentId,
      status: dead ? 'failed' : 'running',
    });
    expect(parseVirtualSubagentSessionId(running!.sessionId)).toEqual({
      parentSessionId,
      agentId,
    });
    expect(
      await sessions.resolve(runtime, 'another-parent', agentId),
    ).toBeUndefined();
    const loaded = await sessions.load(runtime, running!.sessionId);
    expect(JSON.stringify(loaded)).toContain('Inspect workflow activity');
    expect(loaded?.hasActivePrompt).toBe(!dead);
    const intervals = vi.spyOn(globalThis, 'setInterval');
    const cleared = vi.spyOn(globalThis, 'clearInterval');
    const abort = new AbortController();
    const stream = await sessions.subscribe(runtime, running!.sessionId, {
      signal: abort.signal,
      lastEventId: 0,
    });
    const iterator = stream![Symbol.asyncIterator]();
    try {
      await iterator.next();
      expect(
        intervals.mock.calls.filter((call) => call[1] === 250),
      ).toHaveLength(dead ? 0 : 1);
      if (!dead) {
        await fs.writeFile(
          metaPath,
          JSON.stringify({
            ...meta,
            workflowOwner: { ...meta.workflowOwner, pid: 2147483647 },
          }),
        );
        expect(
          await sessions.resolve(runtime, parentSessionId, agentId),
        ).toMatchObject({ status: 'failed' });
        expect(cleared).toHaveBeenCalled();
        expect(
          (await sessions.load(runtime, running!.sessionId))?.hasActivePrompt,
        ).toBe(false);
      }
    } finally {
      abort.abort();
      await iterator.return?.();
      intervals.mockRestore();
      cleared.mockRestore();
    }

    await fs.writeFile(
      metaPath,
      JSON.stringify({
        ...meta,
        status: 'completed',
        lastUpdatedAt: new Date(2_000).toISOString(),
      }),
    );
    expect(
      await sessions.resolve(runtime, parentSessionId, agentId),
    ).toMatchObject({
      taskId: agentId,
      status: 'completed',
      durationMs: 1_000,
    });
  },
);

describe('VirtualSubagentSessions.detachClient', () => {
  it('closes only the detaching client subscriber, stops polling on the last detach, and isolates workspaces', async () => {
    const tmpA = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-vs-detach-a-'));
    const tmpB = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-vs-detach-b-'));
    tempDirs.push(tmpA, tmpB);

    const parentSessionId = 'parent-detach';
    const agentId = 'agent-detach';
    const outputFileA = path.join(tmpA, 'agent.jsonl');
    const outputFileB = path.join(tmpB, 'agent.jsonl');
    await fs.writeFile(
      outputFileA,
      `${JSON.stringify(record('u1', null, 'user', 'start A'))}\n`,
    );
    await fs.writeFile(
      outputFileB,
      `${JSON.stringify(record('u1', null, 'user', 'start B'))}\n`,
    );

    const makeRuntime = (workspaceId: string, outputFile: string) =>
      ({
        workspaceId,
        workspaceCwd: path.dirname(outputFile),
        sessionRuntimeBaseDir: path.dirname(outputFile),
        bridge: {
          getSessionTasksStatus: async () => ({
            tasks: [
              {
                kind: 'agent',
                id: agentId,
                label: 'Inspect',
                status: 'running',
                outputFile,
                startTime: 1_000,
              },
            ],
          }),
        },
      }) as unknown as WorkspaceRuntime;

    const runtimeA = makeRuntime('ws-a', outputFileA);
    const runtimeB = makeRuntime('ws-b', outputFileB);
    const sessions = new VirtualSubagentSessions();
    const virtualId = createVirtualSubagentSessionId(parentSessionId, agentId);

    // Uncached target or missing clientId is a safe no-op returning 0.
    expect(
      sessions.detachClient(runtimeA, virtualId, 'subagent-detail:a'),
    ).toBe(0);
    expect(sessions.detachClient(runtimeA, virtualId, undefined)).toBe(0);

    const abortA = new AbortController();
    const abortB = new AbortController();
    const abortOtherWs = new AbortController();
    const iterA = (await sessions.subscribe(runtimeA, virtualId, {
      signal: abortA.signal,
      clientId: 'subagent-detail:a',
      lastEventId: 0,
    }))![Symbol.asyncIterator]();
    const iterB = (await sessions.subscribe(runtimeA, virtualId, {
      signal: abortB.signal,
      clientId: 'subagent-detail:b',
      lastEventId: 0,
    }))![Symbol.asyncIterator]();
    const iterOtherWs = (await sessions.subscribe(runtimeB, virtualId, {
      signal: abortOtherWs.signal,
      clientId: 'subagent-detail:a',
      lastEventId: 0,
    }))![Symbol.asyncIterator]();

    const cleared = vi.spyOn(globalThis, 'clearInterval');
    try {
      const drainInitial = async (
        iter: AsyncIterator<unknown>,
      ): Promise<void> => {
        for (;;) {
          const step = await iter.next();
          expect(step.done).toBe(false);
          if (
            typeof step.value === 'object' &&
            step.value !== null &&
            (step.value as { type?: unknown }).type === 'replay_complete'
          ) {
            return;
          }
        }
      };
      await Promise.all([
        drainInitial(iterA),
        drainInitial(iterB),
        drainInitial(iterOtherWs),
      ]);

      // Missing clientId does not touch any open subscribers.
      expect(sessions.detachClient(runtimeA, virtualId, undefined)).toBe(0);

      // Detach client A on ws-a: closes iterA, keeps iterB and ws-b's client A alive.
      const pendingA = iterA.next();
      const pendingB = iterB.next();
      const pendingOtherWs = iterOtherWs.next();

      expect(
        sessions.detachClient(runtimeA, virtualId, 'subagent-detail:a'),
      ).toBe(1);
      expect(await pendingA).toEqual({ value: undefined, done: true });

      // Sibling on ws-a and same clientId on ws-b still receive appended updates.
      await fs.appendFile(
        outputFileA,
        `${JSON.stringify(record('a1', 'u1', 'assistant', 'still alive on B'))}\n`,
      );
      await fs.appendFile(
        outputFileB,
        `${JSON.stringify(record('a1', 'u1', 'assistant', 'still alive on ws-b'))}\n`,
      );
      const targets = (
        sessions as unknown as {
          targets: Map<string, { refreshLive: () => Promise<void> }>;
        }
      ).targets;
      await targets.get(`ws-a:${virtualId}`)!.refreshLive();
      await targets.get(`ws-b:${virtualId}`)!.refreshLive();

      const evB = await pendingB;
      expect(evB.done).toBe(false);
      expect(JSON.stringify(evB.value)).toContain('still alive on B');
      const evOtherWs = await pendingOtherWs;
      expect(evOtherWs.done).toBe(false);
      expect(JSON.stringify(evOtherWs.value)).toContain('still alive on ws-b');

      // Detach last client on ws-a: closes iterB and stops the polling timer.
      cleared.mockClear();
      const finalB = iterB.next();
      expect(
        sessions.detachClient(runtimeA, virtualId, 'subagent-detail:b'),
      ).toBe(1);
      expect(await finalB).toEqual({ value: undefined, done: true });
      expect(cleared).toHaveBeenCalled();
    } finally {
      abortA.abort();
      abortB.abort();
      abortOtherWs.abort();
      await iterA.return?.();
      await iterB.return?.();
      await iterOtherWs.return?.();
      cleared.mockRestore();
    }
  });

  it('aborts an in-flight subscribe if detachClient arrives while refreshLive is pending', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-vs-inflight-'));
    tempDirs.push(tmp);
    const parentSessionId = 'parent-inflight';
    const agentId = 'agent-inflight';
    const outputFile = path.join(tmp, 'agent.jsonl');
    await fs.writeFile(
      outputFile,
      `${JSON.stringify(record('u1', null, 'user', 'hello'))}\n`,
    );

    const runtime = {
      workspaceId: 'ws-inflight',
      workspaceCwd: tmp,
      sessionRuntimeBaseDir: tmp,
      bridge: {
        getSessionTasksStatus: async () => ({
          tasks: [
            {
              kind: 'agent',
              id: agentId,
              label: 'Inflight',
              status: 'running',
              outputFile,
              startTime: 1_000,
            },
          ],
        }),
      },
    } as unknown as WorkspaceRuntime;

    const sessions = new VirtualSubagentSessions();
    const virtualId = createVirtualSubagentSessionId(parentSessionId, agentId);
    await sessions.load(runtime, virtualId, 'subagent-detail:race');

    const target = activeTarget(sessions);
    let releaseRefresh!: () => void;
    const refreshGate = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    const origRefresh = target.refreshLive.bind(target);
    target.refreshLive = async () => {
      await refreshGate;
      await origRefresh();
    };

    const abort = new AbortController();
    const iter = (await sessions.subscribe(runtime, virtualId, {
      signal: abort.signal,
      clientId: 'subagent-detail:race',
      lastEventId: 0,
    }))![Symbol.asyncIterator]();

    const firstNext = iter.next();
    // Wait a tick so iterate() enters refreshLive() and registers inFlightSubscribes.
    await new Promise((r) => setTimeout(r, 10));
    expect(target.subscribers).toBe(1);

    expect(
      sessions.detachClient(runtime, virtualId, 'subagent-detail:race'),
    ).toBe(1);
    releaseRefresh();

    expect(await firstNext).toEqual({ value: undefined, done: true });
    expect(target.subscribers).toBe(0);
  });
});
