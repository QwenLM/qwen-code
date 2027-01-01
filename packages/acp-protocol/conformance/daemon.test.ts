/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, onTestFinished } from 'vitest';
import {
  CHILD_NOTIFICATIONS,
  SERVE_CONTROL_EXT_METHODS,
} from '../src/child/methods.js';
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
      { modelBaseUrl: '', videoBaseUrl: '', videoCaFile: '' },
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
      { modelBaseUrl: '', videoBaseUrl: '', videoCaFile: '' },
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

const orderedChild = String.raw`
  const { createInterface } = require('node:readline');
  createInterface({ input: process.stdin }).on('line', (line) => {
    const { id, method } = JSON.parse(line);
    const answer = { jsonrpc: '2.0', id, result: { protocolVersion: 1 } };
    const event = { jsonrpc: '2.0', method: process.argv[1], params: {} };
    const messages = method === 'initialize' ? [answer] : [event, answer, event];
    process.stdout.write(
      messages.map((message) => JSON.stringify(message) + '\n').join(''),
    );
  });
`;

it('keeps wire order and received messages until reset', async () => {
  const method = CHILD_NOTIFICATIONS.sessionGenerationEvent;
  const sandbox = await createSandbox();
  onTestFinished(() => sandbox.cleanup());
  const daemon = await startDaemon(
    {
      name: 'ordered-child',
      launch: ({ env }) => ({
        command: process.execPath,
        args: ['-e', orderedChild, method],
        env,
      }),
      toolCalls: {},
      unsupported: {},
      waitMs: 1_000,
    },
    sandbox,
    { modelBaseUrl: '', videoBaseUrl: '', videoCaFile: '' },
    new AbortController().signal,
  );
  onTestFinished(() => daemon.stop());
  await daemon.handshake;

  const answer = await daemon.request(
    SERVE_CONTROL_EXT_METHODS.sessionGenerationStart,
    {},
  );
  const before = await daemon.nextMessage('notification', method);
  const after = await daemon.nextMessage('notification', method);
  expect(before.sequence).toBeLessThan(daemon.sequenceOf(answer));
  expect(after.sequence).toBeGreaterThan(daemon.sequenceOf(answer));

  const nextNotification = () => daemon.nextNotification(method, undefined, 0);
  expect(daemon.hasReceived('notification', method)).toBe(true);
  await expect(nextNotification()).rejects.toMatchObject({
    received: [before, after],
  });

  await daemon.reset();
  expect(daemon.hasReceived('notification', method)).toBe(false);
  await expect(nextNotification()).rejects.toMatchObject({ received: [] });
});
