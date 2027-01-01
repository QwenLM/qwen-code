/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { exchange } from './transport.js';

const device = process.env['QWEN_CLONE_DEVICE'];
const inode = process.env['QWEN_CLONE_INODE'];
declare const QWEN_CLONE_VERSION: string;
const qwenVersion = QWEN_CLONE_VERSION;
if (process.platform !== 'linux' || !device || !inode || !qwenVersion) {
  process.exitCode = 1;
} else {
  process.stderr.write('workspaceGitClone:1\n');
  const controller = new AbortController();
  process.once('SIGTERM', () => controller.abort());
  try {
    process.stdout.write(
      await exchange(
        process.stdin,
        {
          root: '/tmp/checkout',
          reservation: { device, inode, socket: '/tmp/github.sock' },
          signal: controller.signal,
          progress: (percent) => process.stderr.write(`${percent}\n`),
        },
        qwenVersion,
      ),
    );
  } catch {
    process.exitCode = 1;
  }
}
