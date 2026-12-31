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
import {
  descendantArgs,
  isAlive,
  useManagedRuntimeWorker,
  waitFor,
} from './__tests__/managed-runtime-session-worker-fixture.js';

describe.skipIf(process.platform === 'win32')(
  'Managed Runtime tools — post-tool hooks',
  () => {
    const {
      current,
      newSession,
      prompt,
      readManagedLog,
      readWorker,
      recordWorker,
    } = useManagedRuntimeWorker();

    async function holdReadFilePostHook() {
      const { workspace, settingsFile } = current();
      const ready = path.join(workspace, 'hook.ready');
      const release = path.join(workspace, 'hook.release');
      const settings = JSON.parse(
        await readFile(settingsFile, 'utf8'),
      ) as object;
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
      const { workspace, turns, modelRequests, bridge } = current();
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
      { mode: 'cancellation', cancel: true },
      { mode: 'error', cancel: false },
    ])(
      'reports an unknown outcome with a settled sibling still in a post-tool hook ($mode)',
      async ({ cancel }) => {
        const { workspace, turns, modelRequests, bridge } = current();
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
          const error = await waitFor(
            () => rejected.mock.calls[0]?.[0],
            13_000,
          );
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
  },
);
