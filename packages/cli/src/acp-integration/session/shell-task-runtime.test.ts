/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Config } from '@qwen-code/qwen-code-core';
import {
  BackgroundShellRegistry,
  MAX_NOTIFICATION_OUTPUT_TAIL_BYTES,
  MAX_RUNTIME_OUTPUT_TAIL_BYTES,
} from '@qwen-code/qwen-code-core/services/backgroundShellRegistry.js';
import { afterEach, describe, expect, it } from 'vitest';
import { buildShellTaskRuntimeStatus } from './shell-task-runtime.js';

const tempDirs: string[] = [];
const spawned: ChildProcess[] = [];

function killTree(child: ChildProcess): void {
  if (!child.pid) return;
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      // Already exited.
    }
  }
}

afterEach(async () => {
  while (spawned.length > 0) {
    killTree(spawned.pop()!);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-shell-rt-'));
  tempDirs.push(dir);
  return dir;
}

function makeConfig(
  registry: BackgroundShellRegistry,
  tempDir: string,
  sessionId = 'session-1',
): Config {
  return {
    getBackgroundShellRegistry: () => registry,
    getSessionId: () => sessionId,
    storage: {
      getProjectTempDir: () => tempDir,
    },
  } as unknown as Config;
}

describe('buildShellTaskRuntimeStatus', () => {
  it('supports bounded tailBytes up to 64 KiB and clamps larger requests', async () => {
    const dir = await makeTempDir();
    const outputFile = path.join(dir, 'shell-bg_big.output');
    const body = `${'A'.repeat(20_000)}MIDDLE${'B'.repeat(70_000)}TAIL_END`;
    await fs.writeFile(outputFile, body, 'utf8');

    const registry = new BackgroundShellRegistry();
    registry.register({
      shellId: 'bg_big',
      command: 'node build.mjs',
      cwd: dir,
      status: 'running',
      startTime: Date.now() - 5000,
      outputPath: outputFile,
      abortController: new AbortController(),
    });
    registry.complete('bg_big', 0, Date.now());
    const config = makeConfig(registry, dir);

    const defaultRes = await buildShellTaskRuntimeStatus(
      'session-1',
      config,
      'bg_big',
    );
    expect(defaultRes.runtime?.outputTailTruncated).toBe(true);
    expect(
      Buffer.byteLength(defaultRes.runtime?.outputTail ?? '', 'utf8'),
    ).toBeLessThanOrEqual(MAX_NOTIFICATION_OUTPUT_TAIL_BYTES);
    expect(defaultRes.runtime?.outputTail).toContain('TAIL_END');
    expect(defaultRes.runtime?.memoryBytes).toBeUndefined();
    expect(defaultRes.runtime?.processState).toBeUndefined();

    const largerRes = await buildShellTaskRuntimeStatus(
      'session-1',
      config,
      'bg_big',
      { tailBytes: 1_000_000 },
    );
    expect(largerRes.runtime?.outputTailTruncated).toBe(true);
    const largerBytes = Buffer.byteLength(
      largerRes.runtime?.outputTail ?? '',
      'utf8',
    );
    expect(largerBytes).toBeGreaterThan(MAX_NOTIFICATION_OUTPUT_TAIL_BYTES);
    expect(largerBytes).toBeLessThanOrEqual(MAX_RUNTIME_OUTPUT_TAIL_BYTES);
  });

  it('refuses symlink output files and never leaks target content even with tailBytes', async () => {
    const dir = await makeTempDir();
    const secretFile = path.join(dir, 'secret.txt');
    await fs.writeFile(secretFile, 'TOP_SECRET_DATA', 'utf8');
    const symlinkOutput = path.join(dir, 'shell-bg_sym.output');
    await fs.symlink(secretFile, symlinkOutput);

    const registry = new BackgroundShellRegistry();
    registry.register({
      shellId: 'bg_sym',
      command: 'node a.js',
      cwd: dir,
      status: 'running',
      startTime: Date.now(),
      outputPath: symlinkOutput,
      abortController: new AbortController(),
    });
    registry.complete('bg_sym', 0, Date.now());

    const res = await buildShellTaskRuntimeStatus(
      'session-1',
      makeConfig(registry, dir),
      'bg_sym',
      { tailBytes: 32_768 },
    );
    expect(res.runtime?.outputTail).toBeUndefined();
    expect(res.runtime?.outputBytes).toBeUndefined();
    expect(res.runtime?.outputError).toBeDefined();
  });

  it.skipIf(process.platform === 'win32')(
    'surfaces outputRedirectedTarget without ever reading the redirected file, alongside live process health',
    async () => {
      const dir = await makeTempDir();
      const capturedOutput = path.join(dir, 'shell-bg_redir.output');
      await fs.writeFile(capturedOutput, '', 'utf8');
      const redirectedLog = path.join(dir, 'private-redirect.log');
      await fs.writeFile(
        redirectedLog,
        'MUST_NEVER_BE_READ_FROM_DISK\n',
        'utf8',
      );

      const child = spawn(
        'bash',
        [
          '-c',
          `"${process.execPath}" -e "setTimeout(() => {}, 30000);" > "${redirectedLog}" 2>&1`,
        ],
        { detached: true, stdio: 'ignore' },
      );
      spawned.push(child);

      const registry = new BackgroundShellRegistry();
      const entry = registry.register({
        shellId: 'bg_redir',
        command: `bash -c "node watch.mjs > ${redirectedLog} 2>&1"`,
        cwd: dir,
        status: 'running',
        startTime: Date.now() - 10_000,
        outputPath: capturedOutput,
        abortController: new AbortController(),
      });
      entry.pid = child.pid;

      const config = makeConfig(registry, dir);
      let res = await buildShellTaskRuntimeStatus(
        'session-1',
        config,
        'bg_redir',
      );
      const deadline = Date.now() + 5_000;
      while (
        Date.now() < deadline &&
        (!res.runtime?.childProcesses ||
          res.runtime.childProcesses.length === 0)
      ) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        res = await buildShellTaskRuntimeStatus(
          'session-1',
          config,
          'bg_redir',
        );
      }

      expect(res.runtime?.outputRedirectedTarget).toBe(redirectedLog);
      expect(res.runtime?.outputBytes).toBe(0);
      expect(res.runtime?.outputTail).toBeUndefined();
      expect(JSON.stringify(res)).not.toContain('MUST_NEVER_BE_READ_FROM_DISK');
      expect(res.runtime?.memoryBytes).toBeGreaterThan(0);
      expect(res.runtime?.processState).toBeDefined();
      expect(res.runtime?.childProcesses?.length).toBeGreaterThanOrEqual(1);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'does not block on a planted FIFO output file even when tailBytes is requested',
    async () => {
      const dir = await makeTempDir();
      const fifoPath = path.join(dir, 'shell-bg_fifo.output');
      execFileSync('mkfifo', [fifoPath]);

      const registry = new BackgroundShellRegistry();
      registry.register({
        shellId: 'bg_fifo',
        command: 'sleep 1',
        cwd: dir,
        status: 'running',
        startTime: Date.now(),
        outputPath: fifoPath,
        abortController: new AbortController(),
      });
      registry.complete('bg_fifo', 0, Date.now());

      const res = await buildShellTaskRuntimeStatus(
        'session-1',
        makeConfig(registry, dir),
        'bg_fifo',
        { tailBytes: 16_384 },
      );
      expect(res.runtime?.outputTail).toBeUndefined();
      expect(res.runtime?.outputBytes).toBeUndefined();
    },
  );
});
