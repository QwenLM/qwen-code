/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Config } from '../config/config.js';
import { Storage } from '../config/storage.js';
import { canDeleteWorkflowRunArtifacts } from './workflow-artifact-liveness.js';
import {
  writeWorkflowCheckpoint,
  type WorkflowCheckpoint,
} from './workflow-checkpoint.js';

const RUN_ID = 'wf_abcd';

function checkpoint(pid: number, hostname = os.hostname()): WorkflowCheckpoint {
  return {
    v: 1,
    runId: RUN_ID,
    sessionId: 'session',
    pid,
    hostname,
    startTime: 1,
    script: 'return 1;',
    meta: null,
    description: 'test',
    tokenBudgetTotal: null,
  };
}

describe('canDeleteWorkflowRunArtifacts', () => {
  let root: string;
  let config: Config;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'wf-liveness-'));
    config = { storage: new Storage(root) } as Config;
    await fs.mkdir(
      path.dirname(config.storage.getWorkflowRunJournalPath(RUN_ID)),
      { recursive: true },
    );
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('allows cleanup when no checkpoint exists', async () => {
    await expect(canDeleteWorkflowRunArtifacts(config, RUN_ID)).resolves.toBe(
      true,
    );
  });

  it('allows cleanup for a checkpoint written by this process', async () => {
    await writeWorkflowCheckpoint(config, checkpoint(process.pid));
    await expect(canDeleteWorkflowRunArtifacts(config, RUN_ID)).resolves.toBe(
      true,
    );
  });

  it('blocks cleanup while a foreign writer is alive', async () => {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)']);
    try {
      await writeWorkflowCheckpoint(config, checkpoint(child.pid!));
      await expect(canDeleteWorkflowRunArtifacts(config, RUN_ID)).resolves.toBe(
        false,
      );
    } finally {
      child.kill();
    }
  });

  it('allows cleanup once the foreign writer has exited', async () => {
    const child = spawn(process.execPath, ['-e', 'process.exit(0)']);
    const pid = child.pid!;
    await new Promise<void>((resolve) => child.on('close', () => resolve()));
    await writeWorkflowCheckpoint(config, checkpoint(pid));
    await expect(canDeleteWorkflowRunArtifacts(config, RUN_ID)).resolves.toBe(
      true,
    );
  });

  it('blocks cleanup for a checkpoint from another host', async () => {
    const child = spawn(process.execPath, ['-e', 'process.exit(0)']);
    const pid = child.pid!;
    await new Promise<void>((resolve) => child.on('close', () => resolve()));
    await writeWorkflowCheckpoint(config, checkpoint(pid, 'other-host'));
    await expect(canDeleteWorkflowRunArtifacts(config, RUN_ID)).resolves.toBe(
      false,
    );
  });

  it('blocks cleanup when the checkpoint cannot be verified', async () => {
    const dir = path.join(
      path.dirname(config.storage.getWorkflowRunJournalPath(RUN_ID)),
    );
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'checkpoint.json'), 'not json');
    await expect(canDeleteWorkflowRunArtifacts(config, RUN_ID)).resolves.toBe(
      false,
    );
  });
});
