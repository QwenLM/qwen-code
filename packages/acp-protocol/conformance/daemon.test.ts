/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, onTestFinished } from 'vitest';
import { CHILD_NOTIFICATIONS } from '../src/child/methods.js';
import { startDaemon } from './daemon.js';
import { createSandbox } from './sandbox.js';

const exitingChild = String.raw`
  const { spawn } = require('node:child_process');
  const { createInterface } = require('node:readline');
  createInterface({ input: process.stdin }).on('line', (line) => {
    const request = JSON.parse(line);
    if (request.method === 'session/cancel') {
      if (process.argv[1] === 'inherited stdout') {
        spawn(process.execPath, ['-e', 'setTimeout(() => {}, 2500)'], {
          stdio: ['ignore', 'inherit', 'ignore'],
        });
      }
      process.exit(7);
    }
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: request.id,
      result: { protocolVersion: 1 },
    }) + '\n');
  });
`;

it.each(['closed stdout', 'inherited stdout'])(
  'reports child exit while waiting for a notification (%s)',
  async (output) => {
    const sandbox = await createSandbox();
    onTestFinished(() => sandbox.cleanup());
    const daemon = await startDaemon(
      {
        name: 'exiting-child',
        launch: ({ env }) => ({
          command: process.execPath,
          args: ['-e', exitingChild, output],
          env,
        }),
        toolCalls: {},
        unsupported: {},
        waitMs: 1_000,
      },
      sandbox,
      '',
      new AbortController().signal,
    );
    onTestFinished(() => daemon.stop());
    await daemon.handshake;

    await Promise.all([
      expect(
        daemon.nextNotification(CHILD_NOTIFICATIONS.lastUserPrompt),
      ).rejects.toThrow('the child exited'),
      daemon.cancel('session'),
    ]);
  },
);

const hangingPromptChild = String.raw`
  const { createInterface } = require('node:readline');
  const pending = new Map();
  createInterface({ input: process.stdin }).on('line', (line) => {
    const request = JSON.parse(line);
    if (request.method === 'initialize') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: request.id,
        result: { protocolVersion: 1 },
      }) + '\n');
      return;
    }
    if (request.method === 'session/prompt') {
      const text = request.params?.prompt?.[0]?.text ?? '';
      if (text === 'reject') {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: request.id,
          error: { code: -32000, message: 'boom' },
        }) + '\n');
        return;
      }
      pending.set(request.params.sessionId, request.id);
      return;
    }
    if (request.method === 'session/cancel') {
      const id = pending.get(request.params.sessionId);
      if (id !== undefined && process.argv[1] === 'reject-on-cancel') {
        pending.delete(request.params.sessionId);
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id,
          error: { code: -32800, message: 'cancelled' },
        }) + '\n');
      }
    }
  });
`;

it.each(['reset', 'stop'] as const)(
  'absorbs in-flight prompt rejections on %s() without unhandledRejection',
  async (action) => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    onTestFinished(() => {
      process.off('unhandledRejection', onUnhandled);
    });

    const sandbox = await createSandbox();
    onTestFinished(() => sandbox.cleanup());
    const daemon = await startDaemon(
      {
        name: 'hanging-prompt-child',
        launch: ({ env }) => ({
          command: process.execPath,
          args: [
            '-e',
            hangingPromptChild,
            action === 'reset' ? 'reject-on-cancel' : 'ignore-cancel',
          ],
          env,
        }),
        toolCalls: {},
        unsupported: {},
        waitMs: 1_000,
      },
      sandbox,
      '',
      new AbortController().signal,
    );
    onTestFinished(() => daemon.stop());
    await daemon.handshake;

    // Normal rejected prompts inside a case still reject as expected.
    await expect(daemon.prompt('s-err', 'reject')).rejects.toMatchObject({
      code: -32000,
    });

    // Leave an unsettled prompt hanging without attaching a rejection handler.
    const turn = daemon.prompt('s-hang', 'hang');

    if (action === 'reset') {
      await daemon.reset();
    } else {
      await daemon.stop();
    }
    await new Promise((resolve) => setImmediate(resolve));

    expect(unhandled).toEqual([]);
    await expect(turn).rejects.toMatchObject(
      action === 'reset' ? { code: -32800 } : { message: /the child exited/ },
    );
  },
);

it('stops re-waiting on a timed-out prompt in subsequent resets and absorbs its exit rejection', async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  onTestFinished(() => {
    process.off('unhandledRejection', onUnhandled);
  });

  const sandbox = await createSandbox();
  onTestFinished(() => sandbox.cleanup());
  const daemon = await startDaemon(
    {
      name: 'ignoring-cancel-child',
      launch: ({ env }) => ({
        command: process.execPath,
        args: ['-e', hangingPromptChild, 'ignore-cancel'],
        env,
      }),
      toolCalls: {},
      unsupported: {},
      waitMs: 150,
    },
    sandbox,
    '',
    new AbortController().signal,
  );
  onTestFinished(() => daemon.stop());
  await daemon.handshake;

  const turn = daemon.prompt('s-stuck', 'hang');
  await daemon.reset();

  const startedAt = Date.now();
  await daemon.reset();
  expect(Date.now() - startedAt).toBeLessThan(100);

  await daemon.stop();
  await new Promise((resolve) => setImmediate(resolve));

  expect(unhandled).toEqual([]);
  await expect(turn).rejects.toThrow('the child exited');
});
