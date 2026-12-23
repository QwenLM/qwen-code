/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * The recovery settle's timers must stay ref'd. In-process tests cannot pin
 * that: the vitest worker keeps its own handles alive, so an `.unref()` mutant
 * stays green there. This cell runs the real function in a bare `node` child
 * whose only other timer is deliberately unref'd, mirroring production right
 * after `close()` released the listener, monitors and log. Ref'd settle timers
 * reach the sentinel; unref'd ones let the child exit first.
 */
describe('closeDaemonForUpdateRestart loop liveness (real subprocess)', () => {
  it('keeps the event loop alive until the sweep settles', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qwen-restart-liveness-'));
    try {
      const sentinel = join(dir, 'resolved.txt');
      const moduleUrl = pathToFileURL(
        join(
          fileURLToPath(new URL('.', import.meta.url)),
          'daemon-update-restart.ts',
        ),
      ).href;
      const driver = join(dir, 'driver.mjs');
      writeFileSync(
        driver,
        [
          `import { writeFileSync } from 'node:fs';`,
          `const mod = await import(${JSON.stringify(moduleUrl)});`,
          `let reaped = false;`,
          // Deliberately unref'd: the fixture must not stand in for the
          // settle's own timer in keeping this process alive.
          `setTimeout(() => { reaped = true; }, 150).unref();`,
          `const target = {`,
          `  killAllSync() {},`,
          `  get activeProcessCount() { return reaped ? 0 : 1; },`,
          `};`,
          `await mod.closeDaemonForUpdateRestart({`,
          `  lifecycle: {`,
          `    close: async () => { throw new Error('post-listener teardown failed'); },`,
          `    isListenerClosed: () => true,`,
          `  },`,
          `  hasBlockingShutdownState: () => false,`,
          `  getCleanupTargets: () => [target],`,
          `  logWarning: () => {},`,
          `});`,
          `writeFileSync(${JSON.stringify(sentinel)}, 'resolved');`,
        ].join('\n'),
      );

      const child = spawn(process.execPath, ['--import', 'tsx', driver], {
        cwd: process.cwd(),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      child.stdout.on('data', (b: Buffer) => (out += b.toString()));
      child.stderr.on('data', (b: Buffer) => (out += b.toString()));
      const killer = setTimeout(() => child.kill('SIGKILL'), 30_000);
      const code = await new Promise<number | null>((resolve) =>
        child.once('exit', (c) => resolve(c)),
      );
      clearTimeout(killer);

      expect(existsSync(sentinel), `child output: ${out}`).toBe(true);
      expect(readFileSync(sentinel, 'utf8')).toBe('resolved');
      expect(code, `child output: ${out}`).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
