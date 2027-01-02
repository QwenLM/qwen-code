/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Regression: when the host dies without running close/dispose (SIGKILL, Worker
 * teardown), the death pipe closes and the guard must reap the registered stdio
 * server tree. Closing the pipe here is exactly the notification a SIGKILLed
 * parent produces. A released registration must NOT be killed on pipe close.
 */

import { describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { tmpdir } from 'node:os';
import {
  guardStdioProcess,
  releaseStdioProcessGuard,
  stopStdioOrphanGuard,
} from './stdioOrphanGuard.js';

const itGuard = it;

const WRAPPER_SOURCE = `
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
fs.writeFileSync(process.argv[2], String(child.pid));
setInterval(() => {}, 1000);
`;

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return predicate();
}

async function spawnWrapperTree(): Promise<{
  leader: number;
  grand: number;
  cleanup: () => Promise<void>;
}> {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'mcp-guard-'));
  const wrapper = path.join(dir, 'wrapper.cjs');
  const pidFile = path.join(dir, 'grandchild.pid');
  await fs.writeFile(wrapper, WRAPPER_SOURCE);
  const leader = spawn(process.execPath, [wrapper, pidFile], {
    stdio: 'ignore',
  });
  let grand = 0;
  await waitFor(() => {
    try {
      grand = Number(readFileSync(pidFile, 'utf8'));
      return Number.isInteger(grand) && grand > 1;
    } catch {
      return false;
    }
  }, 5000);
  return {
    leader: leader.pid as number,
    grand,
    cleanup: async () => {
      for (const pid of [grand, leader.pid as number]) {
        if (pid > 1 && isAlive(pid)) {
          try {
            process.kill(pid, 'SIGKILL');
          } catch {
            /* gone */
          }
        }
      }
      await fs.rm(dir, { recursive: true, force: true });
    },
  };
}

describe('stdio orphan guard (host death fallback)', () => {
  itGuard(
    'pipe close reaps the registered server tree including the grandchild',
    async () => {
      const tree = await spawnWrapperTree();
      try {
        expect(isAlive(tree.leader)).toBe(true);
        expect(isAlive(tree.grand)).toBe(true);
        guardStdioProcess(tree.leader);
        // Simulate the host death notification (pipe close), not a graceful close.
        stopStdioOrphanGuard();
        expect(await waitFor(() => !isAlive(tree.grand), 5000)).toBe(true);
        expect(await waitFor(() => !isAlive(tree.leader), 5000)).toBe(true);
      } finally {
        await tree.cleanup();
      }
    },
    20000,
  );

  itGuard(
    'a released registration is not killed when the pipe closes',
    async () => {
      const tree = await spawnWrapperTree();
      try {
        guardStdioProcess(tree.leader);
        releaseStdioProcessGuard(tree.leader);
        stopStdioOrphanGuard();
        await new Promise((resolve) => setTimeout(resolve, 500));
        expect(isAlive(tree.leader)).toBe(true);
        expect(isAlive(tree.grand)).toBe(true);
      } finally {
        await tree.cleanup();
      }
    },
    20000,
  );
});