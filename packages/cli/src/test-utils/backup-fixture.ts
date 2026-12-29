/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { onTestFinished, vi } from 'vitest';
import yargs from 'yargs';
import { backupCommand } from '../commands/backup.js';

export const repository = '1'.repeat(32);
let output: string;

export async function setupBackup() {
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'backup-cli-')),
  );
  onTestFinished(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true });
  });
  const home = path.join(root, '.qwen');
  const runtime = path.join(root, 'runtime');
  const target = path.join(root, 'backups');
  const key = path.join(root, 'key');
  vi.stubEnv('HOME', root);
  vi.stubEnv('USERPROFILE', root);
  vi.stubEnv('QWEN_HOME', home);
  vi.stubEnv('QWEN_RUNTIME_DIR', runtime);
  await fs.mkdir(home);
  await fs.mkdir(path.join(runtime, 'memories'), { recursive: true });
  await fs.mkdir(target);
  await fs.writeFile(key, randomBytes(32), { mode: 0o600 });
  await fs.writeFile(path.join(home, 'QWEN.md'), 'original');
  await fs.writeFile(path.join(home, 'oauth_creds.json'), 'excluded');
  await fs.writeFile(path.join(runtime, 'memories', 'topic.md'), 'memory');
  output = '';
  vi.spyOn(process.stdout, 'write').mockImplementation(
    (chunk, _encoding, callback) => {
      output += String(chunk);
      callback?.();
      return true;
    },
  );
  return { root, home, runtime, target, key };
}

export async function runBackup(key: string, ...args: string[]) {
  output = '';
  await yargs([
    'backup',
    ...args,
    '--repository-id',
    repository,
    '--key-file',
    key,
  ])
    .command(backupCommand)
    .exitProcess(false)
    .fail((message, error) => {
      throw error ?? new Error(message);
    })
    .parseAsync();
  return JSON.parse(output);
}
