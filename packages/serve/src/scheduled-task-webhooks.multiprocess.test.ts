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
import {
  loadScheduledTaskWebhooks,
  upsertScheduledTaskWebhookRecord,
} from './scheduled-task-webhooks.js';
const packageDir = process.cwd();
const sourceUrl = pathToFileURL(
  path.resolve(packageDir, 'src/scheduled-task-webhooks.ts'),
).href;
const tsxCli = createRequire(import.meta.url).resolve('tsx/cli');
function runChild(script: string, runtimeDir?: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, [tsxCli, '-e', script], {
      cwd: packageDir,
      env: {
        ...process.env,
        ...(runtimeDir ? { QWEN_RUNTIME_DIR: runtimeDir } : {}),
      },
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
        : reject(new Error(`child exited ${code}: ${stderr}`)),
    );
  });
}
async function waitForFile(file: string): Promise<void> {
  while (!(await fsp.stat(file).catch(() => null))) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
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
      const writer = (prefix: string) =>
        runChild(
          `(async()=>{const fs=await import('node:fs');const {Storage}=await import('@qwen-code/qwen-code-core/config/storage.js');const {upsertScheduledTaskWebhookRecord}=await import(${JSON.stringify(sourceUrl)});Storage.setRuntimeBaseDir(${JSON.stringify(scratch)});fs.writeFileSync(${JSON.stringify(readyDir)}+'/'+${JSON.stringify(prefix)},'ready');const deadline=Date.now()+10000;while(!['other','writer-a','writer-b'].every((n)=>fs.existsSync(${JSON.stringify(readyDir)}+'/'+n))){if(Date.now()>deadline)throw new Error('barrier timeout');await new Promise((r)=>setTimeout(r,5));}await Promise.all(Array.from({length:20},(_,i)=>upsertScheduledTaskWebhookRecord(${JSON.stringify(workspace)},{taskId:${JSON.stringify(prefix)}+'-'+i,sessionId:'sess-'+${JSON.stringify(prefix)}+'-'+i,enabled:true,authMode:'bearer'})));})().catch((e)=>{console.error(e);process.exit(1);});`,
          scratch,
        );
      await Promise.all([
        fsp.writeFile(path.join(readyDir, 'other'), 'ready'),
        writer('writer-a'),
        writer('writer-b'),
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
  it('does not reclaim a webhook store lock while its owner pid is alive', async () => {
    const scratch = await fsp.mkdtemp(path.join(os.tmpdir(), 'sched-lock-'));
    try {
      const workspace = path.join(scratch, 'workspace');
      const ready = path.join(scratch, 'ready');
      await fsp.mkdir(workspace, { recursive: true });
      Storage.setRuntimeBaseDir(scratch);
      const child = runChild(
        `(async()=>{const fs=await import('node:fs');const {Storage}=await import('@qwen-code/qwen-code-core/config/storage.js');const {upsertScheduledTaskWebhookRecord}=await import(${JSON.stringify(sourceUrl)});Storage.setRuntimeBaseDir(${JSON.stringify(scratch)});let n=0;await upsertScheduledTaskWebhookRecord(${JSON.stringify(workspace)},{taskId:'a',sessionId:'sess-a',enabled:true,authMode:'bearer'},Date.now(),{assertCanCommit:()=>{n+=1;if(n===1){fs.writeFileSync(${JSON.stringify(ready)},'1');Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,5600);}}});})().catch((e)=>{console.error(e);process.exit(1);});`,
        scratch,
      );
      await waitForFile(ready);
      await upsertScheduledTaskWebhookRecord(workspace, {
        taskId: 'b',
        sessionId: 'sess-b',
        enabled: true,
        authMode: 'bearer',
      });
      await child;
      expect(
        (await loadScheduledTaskWebhooks(workspace))
          .map((record) => record.taskId)
          .sort(),
      ).toEqual(['a', 'b']);
    } finally {
      Storage.setRuntimeBaseDir(null);
      await fsp.rm(scratch, { recursive: true, force: true });
    }
  }, 30_000);
});
