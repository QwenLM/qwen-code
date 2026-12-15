/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { SessionUpdate } from '@agentclientprotocol/sdk';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import { localManagedSessionKey } from '@qwen-code/qwen-code-core/utils/sessionStorageUtils.js';
import { parseHarnessCheckpointV1 } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-checkpoint.js';
import type { HarnessCheckpointV1 } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-checkpoint.js';
import type { ManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import {
  isAlive,
  useManagedRuntimeWorker,
  waitFor,
} from './__tests__/managed-runtime-session-worker-fixture.js';

const RUNTIME_TOOLS = ['edit', 'read_file', 'run_shell_command', 'write_file'];

/** The command lines of every process below `root`. */
function descendantArgs(root: number): string[] {
  const children = new Map<number, Array<{ pid: number; args: string }>>();
  for (const line of execFileSync('ps', ['-eo', 'pid=,ppid=,args='], {
    encoding: 'utf8',
    // A loaded CI shard's process table exceeds execFileSync's 1 MiB default.
    maxBuffer: 16 * 1024 * 1024,
  }).split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/u.exec(line);
    if (!match) continue;
    const parent = Number(match[2]);
    const siblings = children.get(parent) ?? [];
    siblings.push({ pid: Number(match[1]), args: match[3]! });
    children.set(parent, siblings);
  }
  const found: string[] = [];
  const pending = [root];
  while (pending.length > 0) {
    for (const child of children.get(pending.pop()!) ?? []) {
      found.push(child.args);
      pending.push(child.pid);
    }
  }
  return found;
}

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

  /** The durable outcome behind the newest tool.receipt on these log lines. */
  async function readLatestOutcome(
    lines: Array<{
      managedSession?: {
        kind?: string;
        payload?: { toolOutcomeRef?: ManagedSessionDurableRef };
      };
    }>,
    sessionId: string,
  ): Promise<{ executionStatus: string }> {
    const { root, workspace } = current();
    const sessionKey = localManagedSessionKey(workspace, sessionId);
    const resources = LocalManagedSessionResourceStore.create({
      runtimeBaseDir: path.join(root, 'runtime'),
      sessionKey,
    });
    const refs = lines
      .filter((line) => line.managedSession?.kind === 'tool.receipt')
      .map((line) => line.managedSession!.payload!.toolOutcomeRef!);
    const envelope = JSON.parse(
      (await resources.read(refs[refs.length - 1]! as never)).toString(),
    ) as { result?: { executionStatus?: string } };
    return { executionStatus: envelope.result?.executionStatus ?? 'unknown' };
  }

  it('prepares and asks in the host, and runs the tools in the session worker', async () => {
    const { root, workspace, turns, modelRequests, bridge } = current();
    const sessionId = await newSession();
    const written = path.join(workspace, 'written.txt');
    const shellOut = path.join(workspace, 'shell.txt');
    turns.push(
      {
        toolCalls: [
          {
            name: 'write_file',
            args: { file_path: written, content: 'from the worker\n' },
          },
          { name: 'run_shell_command', args: recordWorker(shellOut) },
        ],
      },
      {
        toolCalls: [
          {
            name: 'edit',
            args: {
              file_path: written,
              old_string: 'from the worker',
              new_string: 'edited in the worker',
            },
          },
          { name: 'read_file', args: { file_path: written } },
        ],
      },
      { text: 'DONE' },
    );

    const result = await prompt(sessionId);
    expect(result.stopReason).toBe('end_turn');
    // The host's own approval flow asked before each write and the command.
    expect(result.permissions).toEqual([
      'write_file',
      'run_shell_command',
      'edit',
    ]);
    expect(await readFile(written, 'utf8')).toBe('edited in the worker\n');

    // The command ran under the session's Runtime worker, whose parent is the
    // Managed child, not under the host itself.
    const worker = await readWorker(shellOut);
    expect(worker.args).toContain('managed-runtime-worker');
    const managedChild = worker.parent;
    expect(managedChild).not.toBe(worker.pid);
    expect(isAlive(worker.pid)).toBe(true);

    // The model was offered exactly the Runtime-backed tools, and read the
    // worker's results.
    for (const request of modelRequests) {
      expect(request.tools?.map((tool) => tool.function?.name).sort()).toEqual(
        RUNTIME_TOOLS,
      );
    }
    const results = (modelRequests.at(-1)?.messages ?? []).filter(
      (message) => message.role === 'tool',
    );
    expect(results).toHaveLength(4);
    // The read returned the file as the worker's edit left it.
    expect(JSON.stringify(results.at(-1)?.content)).toContain(
      'edited in the worker',
    );

    // Closing the session stops its worker before the session ends.
    await bridge!.closeSession(sessionId);
    expect(isAlive(worker.pid)).toBe(false);

    // Every call's evidence is durable: admitted before dispatch, settled as
    // it ended, and the batch closed behind it before the model continued.
    const log = await readManagedLog(sessionId);
    const count = (needle: string) => log.split(needle).length - 1;
    expect(count('"tool.intent"')).toBe(4);
    expect(count('"tool.receipt"')).toBe(4);
    expect(count('"durable_wait"')).toBeGreaterThanOrEqual(1);
    expect(count('"turn_complete"')).toBeGreaterThanOrEqual(1);

    // The batch closed behind the results: a consumed turn_settled
    // checkpoint names every call settled with its outcome.
    const checkpointRefs = log
      .split('\n')
      .filter(Boolean)
      .map(
        (line) =>
          JSON.parse(line) as {
            managedSession?: { kind?: string; payload?: { stateRef?: never } };
          },
      )
      .filter((line) => line.managedSession?.kind === 'checkpoint.committed')
      .map((line) => line.managedSession!.payload!.stateRef!);
    const resources = LocalManagedSessionResourceStore.create({
      runtimeBaseDir: path.join(root, 'runtime'),
      sessionKey: localManagedSessionKey(workspace, sessionId),
    });
    const checkpoints: HarnessCheckpointV1[] = [];
    for (const ref of checkpointRefs) {
      // parse, not JSON.parse: the decoded body must satisfy the schema, so
      // a renamed or dropped field fails here rather than passing vacuously.
      checkpoints.push(parseHarnessCheckpointV1(await resources.read(ref)));
    }
    const closed = checkpoints
      .reverse()
      .find(
        (checkpoint) =>
          checkpoint.continuation.phase === 'turn_settled' &&
          Array.isArray(checkpoint.tools?.items),
      );
    const closedItems = closed?.tools?.items;
    expect(closedItems).toBeDefined();
    expect(closedItems!.length).toBe(4);
    expect(
      closedItems!.every(
        (item) =>
          item.state === 'settled' &&
          item.consumed === true &&
          item.outcomeRef !== null,
      ),
    ).toBe(true);
  }, 120_000);

  it('starts no worker for a session that calls no tool', async () => {
    const { turns, started, bridge, registry } = current();
    const sessionId = await newSession();
    turns.push({ text: 'NO_TOOLS' });
    expect((await prompt(sessionId)).stopReason).toBe('end_turn');
    const [managed] = started.managed;
    expect(managed).toBeDefined();
    // While the idle session lives, no worker runs below this test.
    expect(
      descendantArgs(process.pid).filter((args) =>
        args.includes('managed-runtime-worker'),
      ),
    ).toEqual([]);
    await bridge!.closeSession(sessionId);
    expect(await managed.exited).toEqual({ exitCode: 0, signalCode: null });
    await managed.registryReleased;
    expect(registry.committedProcessCount).toBe(0);
  }, 120_000);

  it('stops a running command when the session is cancelled', async () => {
    const { workspace, turns, bridge } = current();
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
    await bridge!.cancelSession(sessionId);
    expect((await running).stopReason).toBe('cancelled');
    // The worker settled the call only after the command stopped.
    expect(isAlive(sleepPid)).toBe(false);
    expect(isAlive(worker.pid)).toBe(true);
    // The cancellation settled as a receipt too, and its outcome says how
    // the call ended — read from the outcome itself, not a substring.
    const cancelledLog = await readManagedLog(sessionId);
    expect(cancelledLog).toContain('"tool.intent"');
    expect(cancelledLog).toContain('"tool.receipt"');
    const outcome = await readLatestOutcome(
      cancelledLog
        .split('\n')
        .filter(Boolean)
        .map(
          (line) =>
            JSON.parse(line) as {
              managedSession?: {
                kind?: string;
                payload?: { toolOutcomeRef?: ManagedSessionDurableRef };
              };
            },
        ),
      sessionId,
    );
    expect(outcome.executionStatus).toBe('cancelled');

    // The same worker serves the session's next call.
    const nextOut = path.join(workspace, 'next.txt');
    turns.push(
      {
        toolCalls: [{ name: 'run_shell_command', args: recordWorker(nextOut) }],
      },
      { text: 'DONE' },
    );
    expect((await prompt(sessionId)).stopReason).toBe('end_turn');
    expect((await readWorker(nextOut)).pid).toBe(worker.pid);
  }, 120_000);

  it('does not finish a kernel cancellation while a Managed tool is unresolved', async () => {
    const { workspace, turns, modelRequests, sourceEnv, bridge } = current();
    sourceEnv['QWEN_CODE_ENABLE_UNIFIED_AGENT_LOOP'] = 'acp=1';
    sourceEnv['QWEN_CODE_ENABLE_EVENT_BUS_AGENT_LOOP'] = 'acp=1';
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
    const finished = vi.fn();
    void running.then(finished, finished);
    const worker = await readWorker(shellOut);
    const sleepPid = Number(
      await waitFor(
        async () =>
          (await readFile(sleeper, 'utf8').catch(() => '')).trim() || undefined,
      ),
    );
    strayPids.push(sleepPid);
    const requestsBefore = modelRequests.length;
    process.kill(worker.pid, 'SIGSTOP');
    const cancelling = bridge!.cancelSession(sessionId);
    void cancelling.catch(() => undefined);
    try {
      await new Promise((resolve) => setTimeout(resolve, 11_000));
      expect(finished).not.toHaveBeenCalled();
      expect(isAlive(sleepPid)).toBe(true);
    } finally {
      process.kill(worker.pid, 'SIGKILL');
    }
    const unknownOutcome = {
      data: { errorKind: 'managed_runtime_outcome_unknown' },
    };
    await expect(running).rejects.toMatchObject(unknownOutcome);
    await cancelling;
    await expect(prompt(sessionId)).rejects.toMatchObject(unknownOutcome);
    expect(modelRequests).toHaveLength(requestsBefore);
  }, 120_000);

  async function holdReadFilePostHook() {
    const { workspace, settingsFile } = current();
    const ready = path.join(workspace, 'hook.ready');
    const release = path.join(workspace, 'hook.release');
    const settings = JSON.parse(await readFile(settingsFile, 'utf8')) as object;
    await writeFile(
      settingsFile,
      JSON.stringify({
        ...settings,
        hooks: {
          PostToolUse: [
            {
              matcher: 'read_file',
              hooks: [
                {
                  type: 'command',
                  command:
                    `touch ${JSON.stringify(ready)}; ` +
                    `while [ ! -f ${JSON.stringify(release)} ]; do sleep 0.05; done; printf '{}'`,
                },
              ],
            },
          ],
        },
      }),
    );
    return { ready, release };
  }

  it('cancels after Runtime settlement without publishing pending post-tool output', async () => {
    const { workspace, turns, modelRequests, sourceEnv, bridge } = current();
    sourceEnv['QWEN_CODE_ENABLE_UNIFIED_AGENT_LOOP'] = 'acp=1';
    sourceEnv['QWEN_CODE_ENABLE_EVENT_BUS_AGENT_LOOP'] = 'acp=1';
    const { ready, release } = await holdReadFilePostHook();
    const sessionId = await newSession();
    const file = path.join(workspace, 'input.txt');
    const knownOutput = 'content already returned by Runtime';
    const expectCancelledToolMessage = () => {
      const toolMessages = modelRequests
        .at(-1)
        ?.messages?.filter(({ role }) => role === 'tool');
      expect(toolMessages).toHaveLength(1);
      expect(JSON.stringify(toolMessages)).toContain('[Operation Cancelled]');
      expect(JSON.stringify(toolMessages)).not.toContain(knownOutput);
    };
    await writeFile(file, knownOutput);
    turns.push({
      toolCalls: [{ name: 'read_file', args: { file_path: file } }],
    });
    const updates: SessionUpdate[] = [];
    const running = prompt(sessionId, updates);
    void running.catch(() => undefined);
    try {
      await waitFor(() => existsSync(ready) || undefined);
      expect(await readManagedLog(sessionId)).toContain('"tool.receipt"');
      const cancelling = bridge!.cancelSession(sessionId);
      void cancelling.catch(() => undefined);
      const cancelled = vi.fn();
      void running.then(cancelled, () => undefined);
      await waitFor(() => cancelled.mock.calls[0]?.[0], 13_000);
      expect((await running).stopReason).toBe('cancelled');
      await cancelling;
      expect(
        updates.flatMap((update) =>
          update.sessionUpdate === 'tool_call_update' &&
          update._meta?.['toolName'] === 'read_file' &&
          (update.status === 'completed' || update.status === 'failed')
            ? [update.status]
            : [],
        ),
      ).toEqual(['failed']);
      expect(
        updates.map((update) => update._meta?.['toolLifecycle']),
      ).toContainEqual(
        expect.objectContaining({
          toolName: 'read_file',
          phase: 'ended',
          outcome: 'cancelled',
          executionStatus: 'success',
        }),
      );
      expect(JSON.stringify(updates)).not.toContain(knownOutput);
      turns.push({ text: 'CONTINUED' });
      expect((await prompt(sessionId)).stopReason).toBe('end_turn');
      expectCancelledToolMessage();
    } finally {
      await writeFile(release, '');
      await running.catch(() => undefined);
    }

    await bridge!.closeSession(sessionId);
    await bridge!.loadSession({ sessionId, workspaceCwd: workspace });
    turns.push({ text: 'RESTORED' });
    expect((await prompt(sessionId)).stopReason).toBe('end_turn');
    expectCancelledToolMessage();
  }, 120_000);

  it.each([
    { mode: 'kernel cancellation', eventBus: 'acp=1', cancel: true },
    { mode: 'kernel error', eventBus: 'acp=1', cancel: false },
    { mode: 'shared error', eventBus: '0', cancel: false },
  ])(
    'reports an unknown outcome with a settled sibling still in a post-tool hook ($mode)',
    async ({ eventBus, cancel }) => {
      const { workspace, turns, modelRequests, sourceEnv, bridge } = current();
      sourceEnv['QWEN_CODE_ENABLE_UNIFIED_AGENT_LOOP'] = 'acp=1';
      sourceEnv['QWEN_CODE_ENABLE_EVENT_BUS_AGENT_LOOP'] = eventBus;
      const { ready, release } = await holdReadFilePostHook();
      const sessionId = await newSession();
      const marker = path.join(workspace, 'worker.txt');
      turns.push(
        {
          toolCalls: [
            { name: 'run_shell_command', args: recordWorker(marker) },
          ],
        },
        { text: 'READY' },
      );
      expect((await prompt(sessionId)).stopReason).toBe('end_turn');
      const worker = await readWorker(marker);
      const fifo = path.join(workspace, 'wait.fifo');
      execFileSync('mkfifo', [fifo]);
      const file = path.join(workspace, 'fixture.txt');
      await writeFile(file, 'fixture');
      turns.push({
        toolCalls: [
          { name: 'read_file', args: { file_path: file } },
          {
            name: 'run_shell_command',
            args: {
              command: `cat ${JSON.stringify(fifo)}`,
              description: 'Wait for the fixture',
            },
          },
        ],
      });
      const running = prompt(sessionId);
      const rejected = vi.fn();
      void running.catch(rejected);
      const unknownOutcome = {
        data: { errorKind: 'managed_runtime_outcome_unknown' },
      };
      try {
        await waitFor(() => existsSync(ready) || undefined);
        await waitFor(
          () =>
            descendantArgs(worker.pid).some((args) => args.includes(fifo)) ||
            undefined,
        );
        process.kill(worker.pid, 'SIGKILL');
        const cancelling = cancel
          ? bridge!.cancelSession(sessionId)
          : undefined;
        void cancelling?.catch(() => undefined);
        const error = await waitFor(() => rejected.mock.calls[0]?.[0], 13_000);
        expect(error).toMatchObject(unknownOutcome);
        await cancelling;
        const requestsBefore = modelRequests.length;
        await expect(prompt(sessionId)).rejects.toMatchObject(unknownOutcome);
        expect(modelRequests).toHaveLength(requestsBefore);
      } finally {
        if (isAlive(worker.pid)) process.kill(worker.pid, 'SIGKILL');
        await writeFile(release, '');
        await running.catch(() => undefined);
      }
    },
    120_000,
  );
});
