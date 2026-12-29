/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { SessionUpdate } from '@agentclientprotocol/sdk';
import { createSpawnChannelFactory } from '@qwen-code/acp-bridge/spawnChannel';
import { getProjectHash } from '@qwen-code/qwen-code-core/utils/paths.js';
import { createAcpSessionBridge } from './acp-session-bridge.js';
import { createManagedEngineChannelFactory } from './managed-engine-channel-factory.js';
import { testInternals } from './managed-runtime-ledger.js';
import {
  CLI_ENTRY,
  CLI_TSCONFIG,
  TSX_LOADER,
  isAlive,
  useManagedRuntimeWorker,
  waitFor,
} from './__tests__/managed-runtime-session-worker-fixture.js';

describe.skipIf(process.platform === 'win32')('Managed Runtime tools', () => {
  const {
    current,
    newSession,
    prompt,
    readManagedLog,
    readWorker,
    recordWorker,
    strayPids,
  } = useManagedRuntimeWorker();

  it('stops the worker and its command when the Managed child dies', async () => {
    const { workspace, turns } = current();
    const sessionId = await newSession();
    const shellOut = path.join(workspace, 'shell.txt');
    const sleeper = path.join(workspace, 'sleeper.pid');
    turns.push({
      toolCalls: [
        {
          name: 'run_shell_command',
          args: recordWorker(
            shellOut,
            `; echo $$ > ${JSON.stringify(sleeper)}; exec sleep 120`,
          ),
        },
      ],
    });
    const running = prompt(sessionId);
    void running.catch(() => undefined);
    const worker = await readWorker(shellOut);
    const sleepPid = Number(
      await waitFor(
        async () =>
          (await readFile(sleeper, 'utf8').catch(() => '')).trim() || undefined,
      ),
    );
    strayPids.push(sleepPid);

    // Kill only the Managed child: no shutdown of its own runs, and the
    // worker sits in a process group of its own.
    process.kill(worker.parent, 'SIGKILL');
    await waitFor(() =>
      !isAlive(worker.pid) && !isAlive(sleepPid) ? true : undefined,
    );
    await expect(running).rejects.toThrow();
    // M5c.3's first half: the worker's disconnect-driven close swept its
    // ledger too — the file is gone with the groups it named, not left
    // behind for a later child's startup sweep.
    await waitFor(async () =>
      (await managedRuntimeLedgerFiles()).length === 0 ? true : undefined,
    );
  }, 120_000);

  it('blocks the session when a call outcome cannot be learned', async () => {
    const { workspace, turns, modelRequests, bridge } = current();
    const sessionId = await newSession();
    const shellOut = path.join(workspace, 'shell.txt');
    const sleeper = path.join(workspace, 'sleeper.pid');
    const laterWrite = path.join(workspace, 'later.txt');
    const updates: SessionUpdate[] = [];
    turns.push({
      toolCalls: [
        {
          name: 'run_shell_command',
          args: recordWorker(
            shellOut,
            `; echo $$ > ${JSON.stringify(sleeper)}; exec sleep 120`,
          ),
        },
        {
          name: 'write_file',
          args: { file_path: laterWrite, content: 'must not run' },
        },
      ],
    });
    const running = prompt(sessionId, updates);
    void running.catch(() => undefined);
    const worker = await readWorker(shellOut);
    const sleepPid = Number(
      await waitFor(
        async () =>
          (await readFile(sleeper, 'utf8').catch(() => '')).trim() || undefined,
      ),
    );
    strayPids.push(sleepPid);
    const requestsBefore = modelRequests.length;

    // The worker dies mid-call: whether the command took effect is unknown.
    process.kill(worker.pid, 'SIGKILL');
    const unknownOutcome = {
      data: { errorKind: 'managed_runtime_outcome_unknown' },
    };
    await expect(running).rejects.toMatchObject(unknownOutcome);
    const toolUpdates = updates.filter(
      (update) =>
        update.sessionUpdate === 'tool_call' ||
        update.sessionUpdate === 'tool_call_update',
    );
    const runningShell = toolUpdates.find(
      (update) =>
        update.status === 'in_progress' &&
        update._meta?.['toolName'] === 'run_shell_command',
    );
    expect(runningShell).toBeDefined();
    const shellStatuses = toolUpdates
      .filter(({ toolCallId }) => toolCallId === runningShell?.toolCallId)
      .map(({ status }) => status);
    expect(shellStatuses).not.toContain('failed');
    expect(shellStatuses).not.toContain('completed');
    // The model was not asked to continue with an invented result, and the
    // session refuses another turn.
    expect(modelRequests).toHaveLength(requestsBefore);
    turns.push({ text: 'SHOULD_NOT_RUN' });
    await expect(prompt(sessionId)).rejects.toMatchObject(unknownOutcome);
    expect(modelRequests).toHaveLength(requestsBefore);

    await bridge!.closeSession(sessionId);
    // The durable form of the block: admitted before dispatch, never settled,
    // and the log answers nothing for it.
    const blockedLog = await readManagedLog(sessionId);
    const events = blockedLog
      .trim()
      .split('\n')
      .map(
        (line) =>
          (
            JSON.parse(line) as {
              managedSession?: { kind: string; payload: { role?: string } };
            }
          ).managedSession,
      );
    expect(
      events.filter((event) => event?.kind === 'tool.intent'),
    ).toHaveLength(1);
    expect(events).not.toContainEqual(
      expect.objectContaining({ kind: 'tool.receipt' }),
    );
    expect(events).not.toContainEqual(
      expect.objectContaining({
        kind: 'message.committed',
        payload: expect.objectContaining({ role: 'tool_result' }),
      }),
    );
    expect(existsSync(laterWrite)).toBe(false);
    expect(blockedLog).toContain('"durable_wait"');
  }, 120_000);

  /** The ledger files any worker of this project left behind. */
  async function managedRuntimeLedgerFiles(): Promise<string[]> {
    const { root } = current();
    const found: string[] = [];
    const tmpRoot = path.join(root, 'runtime', 'tmp');
    for (const entry of await readdir(tmpRoot).catch(() => [] as string[])) {
      const directory = path.join(tmpRoot, entry, 'managed-runtime');
      for (const file of await readdir(directory).catch(() => [] as string[])) {
        found.push(path.join(directory, file));
      }
    }
    return found;
  }

  it('sweeps the worker ledger when the worker is killed mid-call', async () => {
    const { workspace, turns } = current();
    const sessionId = await newSession();
    const shellOut = path.join(workspace, 'shell.txt');
    const sleeper = path.join(workspace, 'sleeper.pid');
    turns.push({
      toolCalls: [
        {
          name: 'run_shell_command',
          args: recordWorker(
            shellOut,
            `; echo $$ > ${JSON.stringify(sleeper)}; exec sleep 120` +
              ' # intentional-sleep: hold the worker Shell for the crash witness',
          ),
        },
      ],
    });
    const running = prompt(sessionId);
    void running.catch(() => undefined);
    const worker = await readWorker(shellOut);
    const sleepPid = Number(
      await waitFor(
        async () =>
          (await readFile(sleeper, 'utf8').catch(() => '')).trim() || undefined,
      ),
    );
    strayPids.push(sleepPid);

    // While the Shell runs, its process group is durable on disk: the ledger
    // names it for whoever must sweep after a crash.
    const ledgerDuringRun = await waitFor(async () => {
      const files = await managedRuntimeLedgerFiles();
      return files.length > 0
        ? files.map((file) => path.basename(file))
        : undefined;
    });

    // Mid-call, the worker dies; answering for the call is impossible.
    process.kill(worker.pid, 'SIGKILL');
    await expect(running).rejects.toMatchObject({
      data: { errorKind: 'managed_runtime_outcome_unknown' },
    });

    // The ledger is swept: the worker's truth is gone once its groups are.
    expect(ledgerDuringRun).toHaveLength(1);
    await waitFor(async () => {
      const files = await managedRuntimeLedgerFiles();
      return files.length === 0 ? true : undefined;
    });
  }, 120_000);

  it('sweeps a stale worker ledger and its orphan group when the next child starts', async () => {
    const fixture = current();
    const { root, workspace, turns, server, registry } = fixture;
    // First, prove the engine boots and prompts over a clean ledger dir.
    const sessionId = await newSession();
    turns.push({ text: 'DONE' });
    expect((await prompt(sessionId)).stopReason).toBe('end_turn');

    // Debris left by a child and worker that both died: a ledger naming a
    // dead worker and a live orphaned Shell group that holds it.
    const orphan = spawn('sleep', ['300'], {
      detached: true,
      stdio: 'ignore',
    });
    orphan.unref();
    orphan.on('exit', () => undefined);
    if (orphan.pid === undefined) throw new Error('spawn failed');
    strayPids.push(orphan.pid);
    const ledgerDir = path.join(
      root,
      'runtime',
      'tmp',
      getProjectHash(workspace),
      'managed-runtime',
    );
    await mkdir(ledgerDir, { recursive: true });
    const workFile = path.join(ledgerDir, 'orphan-worker.json');
    testInternals.writeLedgerDocument(
      workFile,
      {
        pid: 42424242,
        pgid: 42424242,
        hostPid: 42424243,
        incarnation: 'incarnation-9',
        startedAt: Date.now(),
      },
      [
        {
          pgid: orphan.pid,
          callId: 'call-orphan',
          startedAt: Date.now(),
        },
      ],
    );

    // Nothing currently alive will deal with it, and the bridge goes down.
    await fixture.bridge!.shutdown();
    fixture.bridge = undefined;
    expect(existsSync(workFile)).toBe(true);
    expect(isAlive(orphan.pid)).toBe(true);

    // The next engine's first environment proves the ledger's truth before
    // any new Managed work runs.
    const sourceEnv: NodeJS.ProcessEnv = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.startsWith('VITEST')),
    );
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No address');
    Object.assign(sourceEnv, {
      HOME: root,
      QWEN_HOME: path.join(root, 'config'),
      QWEN_RUNTIME_DIR: path.join(root, 'runtime'),
      QWEN_CLI_ENTRY: CLI_ENTRY,
      NODE_OPTIONS: `--import ${TSX_LOADER}`,
      TSX_TSCONFIG_PATH: CLI_TSCONFIG,
      OPENAI_API_KEY: 'm5-fixture-key',
      OPENAI_BASE_URL: `http://127.0.0.1:${address.port}/v1`,
      NO_PROXY: '127.0.0.1,localhost',
      no_proxy: '127.0.0.1,localhost',
      NO_COLOR: '1',
    });
    fixture.bridge = createAcpSessionBridge({
      boundWorkspace: workspace,
      sessionScope: 'thread',
      channelIdleTimeoutMs: 0,
      initializeTimeoutMs: 60_000,
      executionEngines: {
        legacy: createSpawnChannelFactory({
          sourceEnv,
          processRegistry: registry,
        }),
        managed: createManagedEngineChannelFactory({
          sourceEnv,
          processRegistry: registry,
        }),
        select: () => 'managed',
      },
    });
    const restartedSessionId = await newSession();
    // The next engine runs a real tool call while the stale sweep may still
    // be pending: fresh Managed work is genuinely admitted inside that
    // window.
    turns.push(
      {
        toolCalls: [
          {
            name: 'read_file',
            args: { file_path: path.join(workspace, 'written-by-test.txt') },
          },
        ],
      },
      { text: 'DONE' },
    );
    await writeFile(path.join(workspace, 'written-by-test.txt'), 'seed\n');
    const restarted = await prompt(restartedSessionId);
    expect(restarted.stopReason).toBe('end_turn');
    // The debris is gone — its groups were swept by the new child's sweep
    // of its stale ledgers, and the live restarted worker's own ledger is
    // allowed to exist while its session stays open. The sweep is
    // fire-and-forget, so both postconditions are polled, not sampled once.
    await waitFor(async () =>
      (await managedRuntimeLedgerFiles()).includes(workFile) ? undefined : true,
    );
    await waitFor(() => (!isAlive(orphan.pid!) ? true : undefined));
    await fixture.bridge!.closeSession(restartedSessionId);
    expect(await managedRuntimeLedgerFiles()).toEqual([]);
  }, 120_000);
});
