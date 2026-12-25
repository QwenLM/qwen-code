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
import { describe, expect, it } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { loadScheduledTaskWebhooks } from './scheduled-task-webhooks.js';

const packageDir = process.cwd();
const sourceUrl = pathToFileURL(
  path.resolve(packageDir, 'src/scheduled-task-webhooks.ts'),
).href;
const tsxCli = createRequire(import.meta.url).resolve('tsx/cli');

function runWriter(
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
  fs.writeFileSync(${JSON.stringify(readyDir)} + '/' + ${JSON.stringify(prefix)}, 'ready');
  const deadline = Date.now() + 10000;
  while (!['other', 'writer-a', 'writer-b'].every((name) => fs.existsSync(${JSON.stringify(readyDir)} + '/' + name))) {
    if (Date.now() > deadline) throw new Error('barrier timeout');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  await Promise.all(Array.from({ length: 20 }, (_, i) => upsertScheduledTaskWebhookRecord(${JSON.stringify(workspace)}, {
    taskId: ${JSON.stringify(prefix)} + '-' + i,
    sessionId: 'sess-' + ${JSON.stringify(prefix)} + '-' + i,
    enabled: true,
    authMode: 'bearer',
  })));
})().catch((error) => { console.error(error); process.exit(1); });
`;
  return new Promise<void>((resolve, reject) => {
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
    child.on('exit', (code) =>
      code === 0
        ? resolve()
        : reject(new Error(`writer exited ${code}: ${stderr}`)),
    );
  });
}

describe('scheduled task webhook multi-process storage', () => {
  it('preserves concurrent webhook writes from two separate processes', async () => {
    const scratch = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'sched-webhook-mp-'),
    );
    try {
      const workspace = path.join(scratch, 'workspace');
      const readyDir = path.join(scratch, 'ready');
      await Promise.all([
        fsp.mkdir(workspace, { recursive: true }),
        fsp.mkdir(readyDir, { recursive: true }),
      ]);
      await Promise.all([
        fsp.writeFile(path.join(readyDir, 'other'), 'ready'),
        runWriter(scratch, workspace, 'writer-a', readyDir),
        runWriter(scratch, workspace, 'writer-b', readyDir),
      ]);
      Storage.setRuntimeBaseDir(scratch);
      const records = await loadScheduledTaskWebhooks(workspace);
      expect(records).toHaveLength(40);
      expect(new Set(records.map((record) => record.taskId)).size).toBe(40);
    } finally {
      Storage.setRuntimeBaseDir(null);
      await fsp.rm(scratch, { recursive: true, force: true });
    }
  }, 30_000);
});
