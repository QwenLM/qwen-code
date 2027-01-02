/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import {
  ClientSideConnection,
  ndJsonStream,
  type SessionNotification,
} from '@agentclientprotocol/sdk';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-protocol/child/methods.js';
import { describe, expect, it, onTestFinished } from 'vitest';
import {
  reply,
  startFakeModel,
  toolCall,
  type Step,
} from './helpers/fake-model.js';
import {
  fakeProviderSettings,
  killGroup,
  newSandbox,
  qwen,
} from './helpers/run-qwen.js';
import type { Sandbox } from './helpers/sandbox.js';

const SHELL_HISTORY = SERVE_CONTROL_EXT_METHODS.sessionShellHistory;
const SESSION_CLOSE = SERVE_CONTROL_EXT_METHODS.sessionClose;
const REWIND_SNAPSHOTS = 'qwen/status/session/rewind_snapshots';
const CAPABILITY = 'shell-history-e2e-cap';

interface ChildHandle {
  connection: ClientSideConnection;
  updates: SessionNotification[];
  ask(sessionId: string, text: string): Promise<string>;
  kill(): Promise<void>;
}

async function spawnAcpChild(
  sandbox: Sandbox,
  baseUrl: string,
  options?: {
    extraSettings?: Record<string, unknown>;
    onPermission?: (
      options: Array<{ kind: string; optionId: string }>,
    ) => Promise<string>;
  },
): Promise<ChildHandle> {
  await sandbox.writeUserSettings({
    ...fakeProviderSettings(baseUrl),
    ...options?.extraSettings,
  });
  const cli = qwen('--acp');
  const child = spawn(cli.command, cli.args, {
    cwd: sandbox.project,
    detached: true,
    stdio: ['pipe', 'pipe', 'ignore'],
    env: {
      ...sandbox.env,
      QWEN_CODE_PRIVATE_ACP_CAPABILITY: CAPABILITY,
      QWEN_CODE_PRIVATE_EXTERNAL_TOOL_GUARD: 'required-v1',
    },
  });
  const exited = new Promise<void>((resolve) =>
    child.once('close', () => resolve()),
  );
  onTestFinished(async () => {
    killGroup(child.pid);
    await exited;
  });

  const updates: SessionNotification[] = [];
  const connection = new ClientSideConnection(
    () => ({
      sessionUpdate: async (update) => void updates.push(update),
      requestPermission: async ({ options: permOptions }) => {
        const optionId = options?.onPermission
          ? await options.onPermission(permOptions)
          : permOptions.find((o) => o.kind === 'allow_once')!.optionId;
        return { outcome: { outcome: 'selected', optionId } };
      },
      extNotification: async () => {},
      extMethod: async (method) =>
        method.endsWith('prepare')
          ? { allowed: true }
          : { messages: [], items: [] },
    }),
    ndJsonStream(
      Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
    ),
  );

  await connection.initialize({
    protocolVersion: 1,
    clientCapabilities: {},
    _meta: {
      'qwen-code/private-parent-capability': CAPABILITY,
      'qwen.daemon.channelLiveness': { v: 1 },
    },
  });

  return {
    connection,
    updates,
    async ask(sessionId: string, text: string) {
      const messageId = randomUUID();
      await connection.prompt({
        sessionId,
        messageId,
        prompt: [{ type: 'text', text }],
      });
      return messageId;
    },
    async kill() {
      killGroup(child.pid);
      await exited;
    },
  };
}

describe('qwen/control/session/shell_history E2E', () => {
  it('handles empty history, consecutive records, silent injection, restart survival, and non-turn accounting', async () => {
    const sandbox = await newSandbox();
    const fake = await startFakeModel([
      reply('A-1'),
      reply('A-2'),
      reply('A-3'),
    ]);
    onTestFinished(() => fake.close());

    let child = await spawnAcpChild(sandbox, fake.baseUrl);
    const { sessionId } = await child.connection.newSession({
      cwd: sandbox.project,
      mcpServers: [],
    });

    // Empty history: inject two consecutive records before the very first turn.
    const updatesBefore = child.updates.length;
    expect(
      await child.connection.extMethod(SHELL_HISTORY, {
        sessionId,
        command: 'echo FIRST-CMD',
        output: 'FIRST-OUT',
        exitCode: 0,
      }),
    ).toEqual({ sessionId, injected: true });
    expect(
      await child.connection.extMethod(SHELL_HISTORY, {
        sessionId,
        command: 'echo SECOND-CMD',
        output: 'SECOND-OUT',
        exitCode: 0,
      }),
    ).toEqual({ sessionId, injected: true });

    // No model request and no user-visible message updates emitted.
    expect(fake.requests).toHaveLength(0);
    const nonCommandUpdates = child.updates
      .slice(updatesBefore)
      .filter((u) => u.update.sessionUpdate !== 'available_commands_update');
    expect(nonCommandUpdates).toEqual([]);
    expect(JSON.stringify(child.updates)).not.toContain('FIRST-CMD');
    expect(JSON.stringify(child.updates)).not.toContain('SECOND-CMD');

    // First real prompt sees both records in order.
    const firstPromptId = await child.ask(sessionId, 'Q-ONE');
    const firstPayload = JSON.stringify(fake.requests[0]!.messages);
    expect(firstPayload).toContain('FIRST-CMD');
    expect(firstPayload).toContain('FIRST-OUT');
    expect(firstPayload).toContain('SECOND-CMD');
    expect(firstPayload).toContain('SECOND-OUT');
    expect(firstPayload.indexOf('FIRST-CMD')).toBeLessThan(
      firstPayload.indexOf('SECOND-CMD'),
    );

    // Shell history records do not count as conversation turns for rewind.
    const snapshots = (await child.connection.extMethod(REWIND_SNAPSHOTS, {
      sessionId,
    })) as { snapshots: Array<{ promptId: string }> };
    expect(snapshots.snapshots.map((s) => s.promptId)).toEqual([firstPromptId]);

    // Inject another record then SIGKILL immediately (no subsequent turn).
    expect(
      await child.connection.extMethod(SHELL_HISTORY, {
        sessionId,
        command: 'echo PERSIST-CMD',
        output: 'PERSIST-OUT',
        exitCode: 0,
      }),
    ).toEqual({ sessionId, injected: true });
    await child.kill();

    // Restart and loadSession: replay hides it, next model request still sees it.
    child = await spawnAcpChild(sandbox, fake.baseUrl);
    await child.connection.loadSession({
      sessionId,
      cwd: sandbox.project,
      mcpServers: [],
    });
    const replayText = JSON.stringify(child.updates);
    expect(replayText).not.toContain('FIRST-CMD');
    expect(replayText).not.toContain('PERSIST-CMD');

    await child.ask(sessionId, 'Q-AFTER-RESTART');
    const afterRestart = JSON.stringify(fake.requests.at(-1)!.messages);
    expect(afterRestart).toContain('FIRST-CMD');
    expect(afterRestart).toContain('PERSIST-CMD');
    expect(afterRestart).toContain('PERSIST-OUT');
  });

  it.each([false, true])(
    'skips UserPromptSubmit hooks (blocking=%s) and does not expand @path references',
    async (blocking) => {
      const sandbox = await newSandbox();
      const fake = await startFakeModel([reply('A-1'), reply('A-2')]);
      onTestFinished(() => fake.close());

      const hookLog = path.join(sandbox.root, 'hook.log');
      const hookScript = path.join(sandbox.root, 'user-prompt-hook.sh');
      await fs.writeFile(
        hookScript,
        `#!/bin/sh\ninput=$(cat)\necho "$input" >> '${hookLog}'\ncase "$input" in *CMD-MARK*) ${
          blocking ? 'echo blocked >&2; exit 2' : 'exit 0'
        };; esac\n`,
        { mode: 0o755 },
      );
      const secretFile = path.join(sandbox.project, 'secret.txt');
      await fs.writeFile(secretFile, 'SECRET-FILE-CONTENT-MARKER\n');

      const extraSettings = {
        hooks: {
          UserPromptSubmit: [
            { hooks: [{ type: 'command', command: hookScript }] },
          ],
        },
      };

      let child = await spawnAcpChild(sandbox, fake.baseUrl, { extraSettings });
      const { sessionId } = await child.connection.newSession({
        cwd: sandbox.project,
        mcpServers: [],
      });

      await child.ask(sessionId, 'Q-ONE');
      const logBefore = await fs.readFile(hookLog, 'utf8');
      expect(logBefore).toContain('Q-ONE');

      const atRefs = `check @secret.txt and @${secretFile} here`;
      expect(
        await child.connection.extMethod(SHELL_HISTORY, {
          sessionId,
          command: 'echo CMD-MARK',
          output: `OUT-MARK ${atRefs}`,
          exitCode: 0,
        }),
      ).toEqual({ sessionId, injected: true });

      expect(fake.requests).toHaveLength(1);
      const logAfter = await fs.readFile(hookLog, 'utf8');
      expect(logAfter).not.toContain('CMD-MARK');

      // Kill and restart before the next prompt to confirm durable persistence.
      await child.kill();
      child = await spawnAcpChild(sandbox, fake.baseUrl, { extraSettings });
      await child.connection.loadSession({
        sessionId,
        cwd: sandbox.project,
        mcpServers: [],
      });
      expect(JSON.stringify(child.updates)).not.toContain('CMD-MARK');

      await child.ask(sessionId, 'Q-TWO');
      const payload = JSON.stringify(fake.requests.at(-1)!.messages);
      expect(payload).toContain('CMD-MARK');
      expect(payload).toContain('OUT-MARK');
      expect(payload).not.toContain('SECRET-FILE-CONTENT-MARKER');
    },
  );

  it('returns immediately while a turn is running and flushes before the next prompt', async () => {
    const sandbox = await newSandbox();
    const targetFile = path.join(sandbox.project, 'note.txt');
    const fake = await startFakeModel([
      toolCall('Write', { file_path: targetFile, content: 'v1\n' }),
      reply('TURN-1-DONE'),
      reply('TURN-2-DONE'),
    ]);
    onTestFinished(() => fake.close());

    let releasePermission!: () => void;
    let permissionArrived!: () => void;
    const permissionReady = new Promise<void>((resolve) => {
      permissionArrived = resolve;
    });
    const permissionGate = new Promise<void>((resolve) => {
      releasePermission = resolve;
    });

    const child = await spawnAcpChild(sandbox, fake.baseUrl, {
      onPermission: async (permOptions) => {
        permissionArrived();
        await permissionGate;
        return permOptions.find((o) => o.kind === 'allow_once')!.optionId;
      },
    });
    const { sessionId } = await child.connection.newSession({
      cwd: sandbox.project,
      mcpServers: [],
    });

    // Start turn 1 and hold it mid-turn at the permission gate.
    const turn1 = child.ask(sessionId, 'Q-BUSY-1');
    await permissionReady;

    // Shell history arrives mid-turn and must resolve immediately without waiting for turn 1.
    expect(
      await child.connection.extMethod(SHELL_HISTORY, {
        sessionId,
        command: 'echo MID-TURN-CMD',
        output: 'MID-TURN-OUT',
        exitCode: 0,
      }),
    ).toEqual({ sessionId, injected: true });

    releasePermission();
    await turn1;

    // Send turn 2 immediately with no delay: flushBeforePrompt guarantees visibility.
    await child.ask(sessionId, 'Q-BUSY-2');
    const payload = JSON.stringify(fake.requests.at(-1)!.messages);
    expect(payload).toContain('MID-TURN-CMD');
    expect(payload).toContain('MID-TURN-OUT');
    expect(payload).toContain('Q-BUSY-1');
  });

  it('survives immediate SIGKILL right after a mid-turn prompt response completes (0ms settle delay)', async () => {
    const sandbox = await newSandbox();
    const targetFile = path.join(sandbox.project, 'kill-zero.txt');
    const fake = await startFakeModel([
      toolCall('Write', { file_path: targetFile, content: 'v1\n' }),
      reply('TURN-1-DONE'),
      reply('TURN-2-AFTER-KILL'),
    ]);
    onTestFinished(() => fake.close());

    let releasePermission!: () => void;
    let permissionArrived!: () => void;
    const permissionReady = new Promise<void>((resolve) => {
      permissionArrived = resolve;
    });
    const permissionGate = new Promise<void>((resolve) => {
      releasePermission = resolve;
    });

    let child = await spawnAcpChild(sandbox, fake.baseUrl, {
      onPermission: async (permOptions) => {
        permissionArrived();
        await permissionGate;
        return permOptions.find((o) => o.kind === 'allow_once')!.optionId;
      },
    });
    const { sessionId } = await child.connection.newSession({
      cwd: sandbox.project,
      mcpServers: [],
    });

    const turn1 = child.ask(sessionId, 'Q-KILL-ZERO');
    await permissionReady;

    expect(
      await child.connection.extMethod(SHELL_HISTORY, {
        sessionId,
        command: 'echo ZERO-MS-KILL-CMD',
        output: 'ZERO-MS-KILL-OUT',
        exitCode: 0,
      }),
    ).toEqual({ sessionId, injected: true });

    releasePermission();
    await turn1;
    // Kill immediately with 0ms delay after turn 1 resolves.
    await child.kill();

    child = await spawnAcpChild(sandbox, fake.baseUrl);
    await child.connection.loadSession({
      sessionId,
      cwd: sandbox.project,
      mcpServers: [],
    });
    await child.ask(sessionId, 'Q-AFTER-ZERO-MS-KILL');
    const payload = JSON.stringify(fake.requests.at(-1)!.messages);
    expect(payload).toContain('ZERO-MS-KILL-CMD');
    expect(payload).toContain('ZERO-MS-KILL-OUT');
  });

  it('flushes a record queued during a cancelled turn ahead of an immediate next prompt (0ms delay)', async () => {
    const sandbox = await newSandbox();
    const fake = await startFakeModel([
      { kind: 'hang', text: 'PARTIAL-CANCELLED' },
      reply('NEXT-PROMPT-REPLY'),
    ]);
    onTestFinished(() => fake.close());

    const child = await spawnAcpChild(sandbox, fake.baseUrl);
    const { sessionId } = await child.connection.newSession({
      cwd: sandbox.project,
      mcpServers: [],
    });

    const turn1 = child.connection.prompt({
      sessionId,
      messageId: randomUUID(),
      prompt: [{ type: 'text', text: 'Q-HANG-CANCEL' }],
    });
    // Wait until the hanging turn's model request has actually started streaming.
    const deadline = Date.now() + 5_000;
    while (fake.requests.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(fake.requests).toHaveLength(1);

    expect(
      await child.connection.extMethod(SHELL_HISTORY, {
        sessionId,
        command: 'echo CANCEL-TURN-CMD',
        output: 'CANCEL-TURN-OUT',
        exitCode: 0,
      }),
    ).toEqual({ sessionId, injected: true });

    await child.connection.cancel({ sessionId });
    const cancelledRes = await turn1;
    expect(cancelledRes.stopReason).toBe('cancelled');

    // Immediately (0ms delay) send the next prompt; it must already see the queued record.
    await child.ask(sessionId, 'Q-IMMEDIATE-AFTER-CANCEL');
    const nextPayload = JSON.stringify(fake.requests.at(-1)!.messages);
    expect(nextPayload).toContain('CANCEL-TURN-CMD');
    expect(nextPayload).toContain('CANCEL-TURN-OUT');
  });

  it('persists a mid-turn queued record on graceful session close and keeps history valid after reload', async () => {
    const sandbox = await newSandbox();
    const targetFile = path.join(sandbox.project, 'close-midturn.txt');
    const fake = await startFakeModel([
      reply('TURN-1-OK'),
      toolCall('Write', { file_path: targetFile, content: 'pending\n' }),
      reply('TURN-3-AFTER-CLOSE'),
    ]);
    onTestFinished(() => fake.close());

    let permissionArrived!: () => void;
    const permissionReady = new Promise<void>((resolve) => {
      permissionArrived = resolve;
    });
    const neverAllow = new Promise<string>(() => {});

    let child = await spawnAcpChild(sandbox, fake.baseUrl, {
      onPermission: async () => {
        permissionArrived();
        return neverAllow;
      },
    });
    const { sessionId } = await child.connection.newSession({
      cwd: sandbox.project,
      mcpServers: [],
    });

    await child.ask(sessionId, 'Q-BEFORE-CLOSE');
    const parkedTurn = child
      .ask(sessionId, 'Q-PARKED-FOR-CLOSE')
      .catch(() => {});
    await permissionReady;

    expect(
      await child.connection.extMethod(SHELL_HISTORY, {
        sessionId,
        command: 'echo CLOSE-MIDTURN-CMD',
        output: 'CLOSE-MIDTURN-OUT',
        exitCode: 0,
      }),
    ).toEqual({ sessionId, injected: true });

    const closeRes = await child.connection.extMethod(SESSION_CLOSE, {
      sessionId,
      requireFlush: true,
    });
    expect(closeRes).toMatchObject({ sessionId, closed: true });
    await parkedTurn;
    await child.kill();

    child = await spawnAcpChild(sandbox, fake.baseUrl);
    await child.connection.loadSession({
      sessionId,
      cwd: sandbox.project,
      mcpServers: [],
    });
    await child.ask(sessionId, 'Q-AFTER-CLOSE-RELOAD');
    const reloadedPayload = JSON.stringify(fake.requests.at(-1)!.messages);
    expect(reloadedPayload).toContain('CLOSE-MIDTURN-CMD');
    expect(reloadedPayload).toContain('CLOSE-MIDTURN-OUT');
  });

  it('preserves file read deduplication and Edit baseline, and works after /compact', async () => {
    const sandbox = await newSandbox();
    const targetFile = path.join(sandbox.project, 'editable.txt');
    await fs.writeFile(targetFile, 'old line\n');

    const script: Step[] = [
      // Turn 1: Read file
      toolCall('Read', { file_path: targetFile }),
      reply('READ-DONE'),
      // Turn 2 (after shell_history): re-Read unchanged file (must dedup), then Edit
      toolCall('Read', { file_path: targetFile }),
      toolCall('Edit', {
        file_path: targetFile,
        old_string: 'old line',
        new_string: 'new line',
      }),
      reply('EDIT-DONE'),
      // Turn 3: /compact summary
      reply('<summary>COMPACTED-SUMMARY</summary>'),
      // Turn 4 (after post-compact shell_history): verify model sees it
      reply('POST-COMPACT-DONE'),
      // Turn 5 (after restart)
      reply('POST-RESTART-DONE'),
    ];
    const fake = await startFakeModel(script);
    onTestFinished(() => fake.close());

    let child = await spawnAcpChild(sandbox, fake.baseUrl);
    const { sessionId } = await child.connection.newSession({
      cwd: sandbox.project,
      mcpServers: [],
    });

    await child.ask(sessionId, 'read editable.txt');
    await child.connection.extMethod(SHELL_HISTORY, {
      sessionId,
      command: 'echo BETWEEN-READ-AND-EDIT',
      output: 'OK',
      exitCode: 0,
    });
    await child.ask(sessionId, 're-read then edit editable.txt');
    // The second Read after shell_history must still hit Read dedup via preserved readMtimeMs.
    const postSecondRead = JSON.stringify(fake.requests[3]!.messages);
    expect(postSecondRead).toContain('unchanged since your last Read');
    expect(await fs.readFile(targetFile, 'utf8')).toBe('new line\n');

    await child.ask(sessionId, '/compact');
    await child.connection.extMethod(SHELL_HISTORY, {
      sessionId,
      command: 'echo AFTER-COMPACT-CMD',
      output: 'AFTER-COMPACT-OUT',
      exitCode: 0,
    });
    await child.ask(sessionId, 'Q-AFTER-COMPACT');
    const afterCompact = JSON.stringify(fake.requests.at(-1)!.messages);
    expect(afterCompact).toContain('AFTER-COMPACT-CMD');
    expect(afterCompact).toContain('AFTER-COMPACT-OUT');

    await child.kill();
    child = await spawnAcpChild(sandbox, fake.baseUrl);
    await child.connection.loadSession({
      sessionId,
      cwd: sandbox.project,
      mcpServers: [],
    });
    await child.ask(sessionId, 'Q-AFTER-COMPACT-RESTART');
    const afterRestart = JSON.stringify(fake.requests.at(-1)!.messages);
    expect(afterRestart).toContain('AFTER-COMPACT-CMD');
    expect(afterRestart).toContain('AFTER-COMPACT-OUT');
  });
});
