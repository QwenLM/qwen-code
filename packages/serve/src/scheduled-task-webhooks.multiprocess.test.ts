/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import { promises as fsp } from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { loadScheduledTaskWebhooks } from './scheduled-task-webhooks.js';

const require = createRequire(import.meta.url);
const packageDir = process.cwd();
const sourceUrl = pathToFileURL(
  path.resolve(packageDir, 'src/scheduled-task-webhooks.ts'),
).href;
const tsxCli = require.resolve('tsx/cli');

async function runWriter(
  runtimeDir: string,
  workspace: string,
  prefix: string,
  readyDir: string,
): Promise<void> {
  const script = `
(async () => {
  const fs = await import('node:fs');
  const { Storage } = await import('@qwen-code/qwen-code-core/config/storage.js');
  const { upsertScheduledTaskWebhookRecord } = await import(${JSON.stringify(sourceUrl)});
  Storage.setRuntimeBaseDir(${JSON.stringify(runtimeDir)});
  const readyPath = ${JSON.stringify(readyDir)} + '/' + ${JSON.stringify(prefix)};
  fs.writeFileSync(readyPath, 'ready');
  const deadline = Date.now() + 10_000;
  while (!fs.existsSync(${JSON.stringify(readyDir)} + '/other') ||
         !fs.existsSync(${JSON.stringify(readyDir)} + '/writer-a') ||
         !fs.existsSync(${JSON.stringify(readyDir)} + '/writer-b')) {
    if (Date.now() > deadline) throw new Error('barrier timeout');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  await Promise.all(
    Array.from({ length: 20 }, (_, i) =>
      upsertScheduledTaskWebhookRecord(${JSON.stringify(workspace)}, {
        taskId: ${JSON.stringify(prefix)} + '-' + i,
        sessionId: 'sess-' + ${JSON.stringify(prefix)} + '-' + i,
        enabled: true,
        authMode: 'bearer',
      }),
    ),
  );
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
`;
  await new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, [tsxCli, '-e', script], {
      cwd: packageDir,
      env: { ...process.env, QWEN_RUNTIME_DIR: runtimeDir },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr?.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`writer exited ${code}: ${stderr}`));
    });
  });
}

describe('scheduled task webhook multi-process storage', () => {
  let scratch: string;
  let workspace: string;
  let readyDir: string;

  beforeEach(async () => {
    scratch = await fsp.mkdtemp(path.join(os.tmpdir(), 'sched-webhook-mp-'));
    workspace = path.join(scratch, 'workspace');
    readyDir = path.join(scratch, 'ready');
    await Promise.all([
      fsp.mkdir(workspace, { recursive: true }),
      fsp.mkdir(readyDir, { recursive: true }),
    ]);
  });

  afterEach(async () => {
    Storage.setRuntimeBaseDir(null);
    await fsp.rm(scratch, { recursive: true, force: true });
  });

  it('preserves concurrent webhook writes from two separate processes', async () => {
    const otherReady = `${readyDir}/other`;
    await Promise.all([
      fsp.writeFile(otherReady, 'ready'),
      runWriter(scratch, workspace, 'writer-a', readyDir),
      runWriter(scratch, workspace, 'writer-b', readyDir),
    ]).catch(async (error) => {
      throw error;
    });
    Storage.setRuntimeBaseDir(scratch);
    const records = await loadScheduledTaskWebhooks(workspace);
    expect(records).toHaveLength(40);
    expect(new Set(records.map((record) => record.taskId)).size).toBe(40);
  }, 30_000);
});
