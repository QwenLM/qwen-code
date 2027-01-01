/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Integration coverage for #7626: real spawns, real fs, real registry —
 * no ShellExecutionService mock. Replicates the reported scenario: a
 * quiet child keeps its output file empty for its whole run, and the
 * status sidecar is what tells the model the process is still alive.
 */

import fs, { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import {
  getAgentMetaPath,
  writeAgentMeta,
} from '../agents/agent-transcript.js';
import {
  runWithAgentContext,
  runWithAgentLaunchPromptId,
} from '../agents/runtime/agent-context.js';
import { goalTurnContext } from '../goals/goal-turn-context.js';
import type { GoalTurnPermit } from '../goals/goal-protocol.js';
import { BackgroundShellRegistry } from '../services/backgroundShellRegistry.js';
import { createMockWorkspaceContext } from '../test-utils/mockWorkspaceContext.js';
import { ShellTool } from './shell.js';

const POLL_INTERVAL_MS = 100;
const SETTLE_TIMEOUT_MS = 15_000;

let tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = SETTLE_TIMEOUT_MS,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
}

function extractPath(llmContent: string, label: string): string {
  const match = llmContent.match(new RegExp(`${label}: (.+)`));
  if (!match) throw new Error(`No "${label}" line in: ${llmContent}`);
  return match[1].trim();
}

function readStatus(statusPath: string): Record<string, unknown> {
  return JSON.parse(readFileSync(statusPath, 'utf8')) as Record<
    string,
    unknown
  >;
}

function isProcessRunning(pid: number | undefined): boolean {
  if (pid === undefined) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('background shell status sidecar (integration, real spawn)', () => {
  let shellTool: ShellTool;
  let registry: BackgroundShellRegistry;
  let mockConfig: Config;
  let cwd: string;

  beforeEach(() => {
    cwd = makeTempDir('qwen-bg-status-cwd-');
    const projectTempDir = makeTempDir('qwen-bg-status-tmp-');
    registry = new BackgroundShellRegistry();

    mockConfig = {
      getCoreTools: vi.fn().mockReturnValue([]),
      getDisabledTools: () => new Set(),
      getPermissionsAllow: vi.fn().mockReturnValue([]),
      getPermissionsAsk: vi.fn().mockReturnValue([]),
      getPermissionsDeny: vi.fn().mockReturnValue([]),
      getDebugMode: vi.fn().mockReturnValue(false),
      getTargetDir: vi.fn().mockReturnValue(cwd),
      getSessionId: vi.fn().mockReturnValue('bg-status-session'),
      getJsonSchema: vi.fn(),
      getWorkspaceContext: vi
        .fn()
        .mockReturnValue(createMockWorkspaceContext(cwd)),
      storage: {
        getUserSkillsDirs: vi.fn().mockReturnValue([]),
        getProjectTempDir: vi.fn().mockReturnValue(projectTempDir),
        getProjectDir: vi.fn().mockReturnValue(projectTempDir),
      },
      getTruncateToolOutputThreshold: vi.fn().mockReturnValue(0),
      getTruncateToolOutputLines: vi.fn().mockReturnValue(0),
      isTruncateToolOutputThresholdExplicit: vi.fn().mockReturnValue(false),
      getPermissionManager: vi.fn().mockReturnValue(undefined),
      getLlmClient: vi.fn(),
      getFileSystemService: vi.fn().mockReturnValue(undefined),
      getFileHistoryService: vi.fn().mockReturnValue(undefined),
      getFileReadCache: vi.fn().mockReturnValue(undefined),
      getFileReadCacheDisabled: vi.fn().mockReturnValue(true),
      getModel: vi.fn().mockReturnValue('qwen3-coder-plus'),
      isInteractive: vi.fn().mockReturnValue(false),
      getGitCoAuthor: vi.fn().mockReturnValue({ commit: false, pr: false }),
      setApprovalMode: vi.fn(),
      getShouldUseNodePtyShell: vi.fn().mockReturnValue(false),
      getShellDefaultTimeoutMs: vi.fn().mockReturnValue(undefined),
      getShellHeartbeatIntervalMs: vi.fn().mockReturnValue(undefined),
      getBackgroundShellRegistry: vi.fn().mockReturnValue(registry),
      getBackgroundTaskRegistry: () => ({ getAncestorAgentIds: () => [] }),
    } as unknown as Config;

    shellTool = new ShellTool(mockConfig);
  });

  afterEach(async () => {
    registry.abortAll();
    await waitFor(() =>
      registry.getAll().every((task) => !isProcessRunning(task.pid)),
    );
    for (const dir of tmpDirs) {
      rmSync(dir, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      });
    }
    tmpDirs = [];
  });

  it.each(['worker', 'parent'])(
    'does not promise the session a shell routed to %s',
    (target) => {
      const shellId = 'bg_aabbccdd';
      const session = vi.fn();
      const route = vi.fn(() => true);
      registry.setNotificationCallback(session);
      registry.setAgentNotificationCallback(target, route);
      registry.register({
        shellId,
        ownerAgentId: 'worker',
        ownerAncestorAgentIds: ['parent'],
        command: 'echo ok',
        cwd,
        status: 'running',
        startTime: 1,
        outputPath: join(cwd, 'owned.output'),
        abortController: new AbortController(),
      });
      const rejection = shellTool.validateToolParams({
        command: `sleep 5 # intentional-sleep: wait for ${shellId}`,
        is_background: false,
      });
      expect(rejection).toContain('Check the status file when needed');
      expect(rejection).not.toContain('<task-notification>');
      expect(rejection).toContain('task_stop');
      registry.waitsForExit = true;
      vi.mocked(mockConfig.getJsonSchema).mockReturnValue({ type: 'object' });
      const structured = shellTool.validateToolParams({
        command: `sleep 5 # intentional-sleep: wait for ${shellId}`,
        is_background: false,
      });
      expect(structured).toContain('call ends the run and stops the command');
      expect(structured).toContain('Check the status file');
      expect(structured).not.toContain('wait for the notice');
      registry.complete(shellId, 0, 2000);
      expect(route).toHaveBeenCalledOnce();
      expect(session).not.toHaveBeenCalled();
    },
  );

  it('only blocks intentional sleep for a complete running shell id in this registry', () => {
    const shellId = 'bg_a1b2c3d4';
    const check = (reason: string) =>
      shellTool.validateToolParams({
        command: `sleep 5 # intentional-sleep: ${reason}`,
        is_background: false,
      });
    expect(check(shellId)).toBeNull();
    registry.register({
      shellId,
      command: 'npm test',
      cwd,
      status: 'running',
      startTime: Date.now(),
      outputPath: join(cwd, 'shell.output'),
      abortController: new AbortController(),
    });
    const rejection = check(`等待（${shellId}）结束`);
    expect(rejection).toContain(`Do not sleep or poll for ${shellId}`);
    expect(rejection).not.toContain('<task-notification>');
    registry.setNotificationCallback(vi.fn());
    expect(check(`wait for ${shellId}.`)).toContain(
      `<task-notification> for ${shellId}`,
    );
    for (const reason of [
      'GitHub API rate limit cooldown',
      'wait for remote CI build',
      '等待远端测试完成',
      'wait for background watcher',
      'wait for bg_12345678',
      `x${shellId} ${shellId}0 ${shellId}_extra ${shellId}-other`,
    ]) {
      expect(check(reason)).toBeNull();
    }
    registry.complete(shellId, 0, Date.now());
    expect(check(shellId)).toBeNull();
  });
  it('reports running (with pid) while a quiet child keeps the output file empty, then completed', async () => {
    // A child that produces no output for its whole life — the #7626
    // scenario in miniature. Before the sidecar, the model's only
    // signal was the 0-byte output file.
    const invocation = shellTool.build({
      command: `node -e "setTimeout(() => {}, 1500)"`,
      is_background: true,
    });
    const result = await invocation.execute(new AbortController().signal);
    const text = String(result.llmContent);
    const statusPath = extractPath(text, 'status file');
    const outputPath = extractPath(text, 'output file');

    expect(text).not.toMatch(
      /task-notification|Background tasks|\/tasks|footer/,
    );
    expect(text).toContain(
      `task_stop({ task_id: '${extractPath(text, 'id')}' })`,
    );
    const running = readStatus(statusPath);
    expect(running['status']).toBe('running');
    expect(typeof running['pid']).toBe('number');
    // The bug scenario: process alive, no output captured yet (the write
    // stream is opened lazily, so "absent" and "empty" are equivalent here).
    const capturedOutputBytes = (() => {
      try {
        return statSync(outputPath).size;
      } catch {
        return 0;
      }
    })();
    expect(capturedOutputBytes).toBe(0);

    await waitFor(() => readStatus(statusPath)['status'] !== 'running');
    const settled = readStatus(statusPath);
    expect(settled['status']).toBe('completed');
    expect(settled['exitCode']).toBe(0);
    expect(typeof settled['endTime']).toBe('string');
  });

  it('reports failed with the exit reason for a non-zero exit', async () => {
    const notify = vi.fn();
    registry.setNotificationCallback(notify);
    const invocation = shellTool.build({
      command: `node -e "process.exit(3)"`,
      is_background: true,
    });
    const result = await invocation.execute(new AbortController().signal);
    const text = String(result.llmContent);
    const statusPath = extractPath(text, 'status file');
    const id = extractPath(text, 'id');
    expect(text).toContain(
      `<task-notification> for ${id} will arrive automatically`,
    );
    expect(text).toContain('Do not sleep or poll');
    expect(text).toContain('end your turn');
    expect(text).toContain(`task_stop({ task_id: '${id}' })`);
    expect(text).not.toMatch(/Background tasks|\/tasks|footer/);

    await waitFor(() => readStatus(statusPath)['status'] !== 'running');
    expect(notify).toHaveBeenCalledWith(
      expect.any(String),
      expect.stringContaining('<task-notification>'),
      expect.objectContaining({ shellId: id }),
    );
    const settled = readStatus(statusPath);
    expect(settled['status']).toBe('failed');
    expect(String(settled['error'])).toContain('3');
  });

  it.each([0, 3])(
    'preserves exit %i if shutdown overlaps output flush',
    async (code) => {
      const streams = vi.spyOn(fs, 'createWriteStream');
      const notify = vi.fn();
      registry.setNotificationCallback(notify);
      try {
        const result = await shellTool
          .build({
            command: `node -e "console.log('final'); process.exitCode = ${code}"`,
            is_background: true,
          })
          .execute(new AbortController().signal);
        const text = String(result.llmContent);
        const statusPath = extractPath(text, 'status file');
        const outputPath = extractPath(text, 'output file');
        const output = streams.mock.results.find(
          ({ value }) => value.path === outputPath,
        )!.value;
        let beforeShutdown: unknown;
        output.once('prefinish', () => {
          beforeShutdown = readStatus(statusPath)['status'];
          registry.abortAll('daemon_shutdown');
        });
        await waitFor(() => output.closed);
        expect(beforeShutdown).toBe('running');
        expect(readStatus(statusPath)).toMatchObject({
          status: code === 0 ? 'completed' : 'failed',
          exitCode: code,
        });
        expect(readStatus(statusPath)).not.toHaveProperty('interruptedBy');
        expect(readFileSync(outputPath, 'utf8')).toContain('final');
        const expectedStatus = code === 0 ? 'completed' : 'failed';
        expect(notify.mock.calls[0]?.[2].status).toBe(expectedStatus);
      } finally {
        streams.mockRestore();
      }
    },
  );
  it('reports cancelled when the registry aborts the shell', async () => {
    const invocation = shellTool.build({
      command: `node -e "setTimeout(() => {}, 60000)"`,
      is_background: true,
    });
    const result = await invocation.execute(new AbortController().signal);
    const statusPath = extractPath(String(result.llmContent), 'status file');
    expect(readStatus(statusPath)['status']).toBe('running');

    registry.abortAll();
    await waitFor(() => readStatus(statusPath)['status'] === 'cancelled');
    expect(typeof readStatus(statusPath)['endTime']).toBe('string');
  });
  it.each([true, false])(
    'describes subagent delivery only with an owner route (%s)',
    async (routed) => {
      if (routed)
        registry.setAgentNotificationCallback(
          'general-purpose-child',
          () => true,
        );
      vi.mocked(mockConfig.isInteractive).mockReturnValue(true);
      registry.setNotificationCallback(vi.fn());
      await runWithAgentContext('general-purpose-child', async () => {
        const result = await shellTool
          .build({
            command: `node -e "setTimeout(() => {}, 1500)"`,
            is_background: true,
          })
          .execute(new AbortController().signal);
        const text = String(result.llmContent);
        const id = extractPath(text, 'id');
        expect(text).toContain('Do not sleep or poll');
        if (routed) expect(text).toContain(`<task-notification> for ${id}`);
        else {
          expect(text).not.toContain('<task-notification>');
          expect(text).toContain('Check the status file when needed');
        }
        expect(text).toContain('read the output file after completion');
        expect(text).not.toContain('/tasks');
        expect(text).not.toMatch(/update_goal|task_stop/);
        expect(
          readStatus(extractPath(text, 'status file'))['ownerAgentId'],
        ).toBe('general-purpose-child');
        expect(
          shellTool.validateToolParams({
            command: `sleep 5 # intentional-sleep: wait for ${id}`,
            is_background: false,
          }),
        ).toBeNull();
      });
    },
  );
  it.each([
    ['a one-shot run', true],
    ['an ACP session', false],
  ])('guides %s', async (_, isOneShot) => {
    registry.setNotificationCallback(vi.fn());
    registry.waitsForExit = isOneShot;
    const launch = () =>
      shellTool
        .build({ command: 'exit 0', is_background: true })
        .execute(new AbortController().signal)
        .then(({ llmContent }) => String(llmContent));
    const waits = 'it waits up to 10 minutes for the command';

    const inTurn = await launch();
    expect(inTurn).toContain('<task-notification>');
    expect(inTurn.includes(waits)).toBe(isOneShot);
    expect(inTurn.includes('tell the user what is running')).toBe(!isOneShot);
    const inAgent = await runWithAgentContext('child', launch);
    expect(inAgent.includes(waits)).toBe(isOneShot);
    // In a one-shot run a Goal cannot end its turn to wait for the notice.
    const inGoal = await goalTurnContext.run({} as GoalTurnPermit, launch);
    expect(inGoal.includes('<task-notification>')).toBe(!isOneShot);
    expect(inGoal.includes(waits)).toBe(isOneShot);
    expect(inGoal).toContain('task_stop');

    vi.mocked(mockConfig.getJsonSchema).mockReturnValue({ type: 'object' });
    const structured = 'call ends the run and stops the command';
    const withSchema = await launch();
    expect(withSchema.includes(structured)).toBe(isOneShot);
    expect(withSchema).not.toContain(waits);
    // A subagent does not make that call, and a Goal turn gets no notice.
    expect(await runWithAgentContext('child', launch)).not.toContain(
      structured,
    );
    expect(
      await goalTurnContext.run({} as GoalTurnPermit, launch),
    ).not.toContain(structured);
  });
  it('does not spawn when cancelled while owner identity is resolved', async () => {
    const sessionId = mockConfig.getSessionId();
    writeAgentMeta(
      getAgentMetaPath(
        mockConfig.storage.getProjectDir(),
        sessionId,
        'agent-delayed',
      ),
      {
        agentId: 'agent-delayed',
        agentType: 'general-purpose',
        description: 'delayed',
        parentSessionId: sessionId,
        toolUseId: 'call_delayed',
        rootPromptId: `${sessionId}########1`,
        parentAgentId: null,
        createdAt: new Date().toISOString(),
      },
    );
    let release: ((records: unknown[]) => void) | undefined;
    const readStarted = new Promise<void>((resolveStarted) => {
      (
        mockConfig as unknown as {
          getChatRecordingService: () => unknown;
        }
      ).getChatRecordingService = () => ({
        readActiveTranscriptChain: () =>
          new Promise<unknown[]>((resolve) => {
            release = resolve;
            resolveStarted();
          }),
      });
    });
    const controller = new AbortController();
    const invocation = shellTool.build({
      command: `node -e "setTimeout(() => {}, 60000)"`,
      is_background: true,
    });
    const pending = runWithAgentLaunchPromptId(
      sessionId,
      `${sessionId}########1`,
      () =>
        runWithAgentContext('agent-delayed', () =>
          invocation.execute(controller.signal),
        ),
    );
    await readStarted;
    controller.abort();
    release?.([]);
    const result = await pending;
    expect(String(result.llmContent)).toContain(
      'cancelled by user before it could start',
    );
    expect(registry.getAll()).toEqual([]);
  });
});
