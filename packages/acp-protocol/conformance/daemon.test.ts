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
