/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, onTestFinished } from 'vitest';
import { CHILD_NOTIFICATIONS } from '../src/child/methods.js';
import { startDaemon, type Daemon } from './daemon.js';
import { createSandbox } from './sandbox.js';

const exitingChild = String.raw`
  const { createInterface } = require('node:readline');
  createInterface({ input: process.stdin }).on('line', (line) => {
    const request = JSON.parse(line);
    if (request.method === 'session/cancel') process.exit(7);
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: request.id,
      result: { protocolVersion: 1 },
    }) + '\n');
  });
`;

it('reports a closed connection while waiting for a notification', async () => {
  const sandbox = await createSandbox();
  let daemon: Daemon | undefined;
  onTestFinished(async () => {
    await daemon?.stop();
    await sandbox.cleanup();
  });
  daemon = await startDaemon(
    {
      name: 'exiting-child',
      launch: ({ env }) => ({
        command: process.execPath,
        args: ['-e', exitingChild],
        env,
      }),
      toolCalls: {},
      unsupported: {},
      waitMs: 3_000,
    },
    sandbox,
    '',
    new AbortController().signal,
  );
  await daemon.handshake;

  await Promise.all([
    expect(
      daemon.nextNotification(CHILD_NOTIFICATIONS.lastUserPrompt),
    ).rejects.toThrow('the child exited'),
    daemon.cancel('session'),
  ]);
});
