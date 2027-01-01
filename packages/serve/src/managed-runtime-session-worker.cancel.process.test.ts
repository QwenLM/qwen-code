/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import { localManagedSessionKey } from '@qwen-code/qwen-code-core/utils/sessionStorageUtils.js';
import type { ManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import {
  isAlive,
  useManagedRuntimeWorker,
  waitFor,
} from './__tests__/managed-runtime-session-worker-fixture.js';

describe.skipIf(process.platform === 'win32')(
  'Managed Runtime tools — cancellation',
  () => {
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
            (await readFile(sleeper, 'utf8').catch(() => '')).trim() ||
            undefined,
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
          toolCalls: [
            { name: 'run_shell_command', args: recordWorker(nextOut) },
          ],
        },
        { text: 'DONE' },
      );
      expect((await prompt(sessionId)).stopReason).toBe('end_turn');
      expect((await readWorker(nextOut)).pid).toBe(worker.pid);
    }, 120_000);

    it('does not finish a kernel cancellation while a Managed tool is unresolved', async () => {
      const { workspace, turns, modelRequests, bridge } = current();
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
            (await readFile(sleeper, 'utf8').catch(() => '')).trim() ||
            undefined,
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
  },
);
