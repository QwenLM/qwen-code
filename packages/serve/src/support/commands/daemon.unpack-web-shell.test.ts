/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import yargs from 'yargs';
import { resetServeHost, setServeHost } from '../../host.js';
import { daemonCommand } from './daemon.js';

const steps = vi.hoisted((): string[] => []);
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: vi.fn(() => {
    steps.push('spawn');
    throw new Error('not started in this test');
  }),
}));

let root: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'daemon-unpack-'));
  vi.stubEnv('QWEN_HOME', root);
  vi.stubEnv('QWEN_RUNTIME_DIR', root);
  vi.stubEnv('QWEN_SERVER_TOKEN', undefined);
  vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  steps.length = 0;
  setServeHost({
    getVersion: async () => '1',
    unpackWebShell: () => {
      steps.push('unpack');
      return root;
    },
  });
});

afterEach(() => {
  process.exitCode = undefined;
  resetServeHost();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

// The time the daemon is given to start begins when it is spawned.
it.each([
  ['before it starts the daemon', [], ['unpack', 'spawn']],
  ['not with --no-web', ['--no-web'], ['spawn']],
])('daemon start unpacks Web Shell %s', async (_name, args, expected) => {
  await yargs([])
    .exitProcess(false)
    .command(daemonCommand)
    .parseAsync(['daemon', 'start', '--workspace', root, ...args]);
  expect(steps).toEqual(expected);
});
