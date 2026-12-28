/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import { localManagedSessionKey } from '@qwen-code/qwen-code-core/utils/sessionStorageUtils.js';
import { parseHarnessCheckpointV1 } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-checkpoint.js';
import type { HarnessCheckpointV1 } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-checkpoint.js';
import {
  descendantArgs,
  isAlive,
  useManagedRuntimeWorker,
} from './__tests__/managed-runtime-session-worker-fixture.js';

const RUNTIME_TOOLS = ['edit', 'read_file', 'run_shell_command', 'write_file'];

describe.skipIf(process.platform === 'win32')('Managed Runtime tools', () => {
  const {
    current,
    newSession,
    prompt,
    readManagedLog,
    readWorker,
    recordWorker,
  } = useManagedRuntimeWorker();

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
});
