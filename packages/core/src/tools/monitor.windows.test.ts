/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { MonitorRegistry } from '../services/monitorRegistry.js';
import { MonitorTool } from './monitor.js';
import { getShellConfiguration } from '../utils/shell-utils.js';

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
}

// Exercise real Windows shells and external executable process trees. Shell builtins
// and mocked spawn calls do not reproduce the missing-output bug (#19266).
describe.skipIf(process.platform !== 'win32')(
  'MonitorTool Windows process integration',
  () => {
    let directory: string;
    let registry: MonitorRegistry;
    let tool: MonitorTool;
    let events: Array<{ text: string; status: string; processAlive: boolean }>;
    let pids: number[];

    beforeEach(() => {
      directory = mkdtempSync(path.join(os.tmpdir(), 'qwen-monitor-win-'));
      vi.stubEnv('MSYSTEM', undefined);
      vi.stubEnv('TERM', 'dumb');
      vi.stubEnv(
        'ComSpec',
        path.join(
          process.env['SystemRoot'] ?? 'C:\\Windows',
          'System32',
          'cmd.exe',
        ),
      );
      registry = new MonitorRegistry();
      events = [];
      pids = [];
      registry.setNotificationCallback((_display, text, meta) => {
        const pid = registry.get(meta.monitorId)?.pid;
        events.push({
          text,
          status: meta.status,
          processAlive: pid !== undefined && isAlive(pid),
        });
      });
      const config = {
        getTargetDir: () => directory,
        getShellExecutionSandbox: () => undefined,
        getShellExecutionConfig: () => ({}),
        getMonitorRegistry: () => registry,
        getSessionId: () => 'windows-monitor-test',
        storage: { getProjectDir: () => directory },
      } as unknown as Config;
      tool = new MonitorTool(config);
    });

    afterEach(() => {
      registry.abortAll({ notify: false });
      // The fixtures have bounded lifetimes even on failure. Clean up any
      // observed test PIDs before removing the temporary directory.
      for (const pid of pids) {
        if (isAlive(pid)) {
          try {
            execFileSync('taskkill', ['/pid', String(pid), '/f', '/t'], {
              stdio: 'ignore',
            });
          } catch {
            // A process can exit between the liveness check and taskkill.
          }
        }
      }
      vi.unstubAllEnvs();
      rmSync(directory, { recursive: true, force: true });
    });

    async function start(
      script: string,
      idleTimeoutMs = 10_000,
      command = 'node probe.cjs',
    ) {
      writeFileSync(path.join(directory, 'probe.cjs'), script);
      const result = await tool
        .build({
          command,
          idle_timeout_ms: idleTimeoutMs,
          max_events: 20,
        })
        .execute(new AbortController().signal);
      expect(result.error).toBeUndefined();
      const entry = registry.getAll()[0]!;
      expect(entry.pid).toBeDefined();
      pids.push(entry.pid!);
      return entry;
    }

    it.for(['cmd', 'powershell', 'bash'] as const)(
      'streams stdout and stderr before an external process exits via %s',
      async (shell, { skip }) => {
        if (shell === 'powershell') {
          vi.stubEnv(
            'ComSpec',
            path.join(
              process.env['SystemRoot'] ?? 'C:\\Windows',
              'System32',
              'WindowsPowerShell',
              'v1.0',
              'powershell.exe',
            ),
          );
        } else if (shell === 'bash') {
          // Prefer the actual Git for Windows executable over the WSL launcher
          // (System32/bash.exe), which may also be present on PATH.
          const gitBash = [
            process.env['ProgramFiles'],
            process.env['ProgramFiles(x86)'],
          ]
            .filter((directory): directory is string => Boolean(directory))
            .map((directory) => path.join(directory, 'Git', 'bin', 'bash.exe'))
            .find(existsSync);
          if (!gitBash) {
            skip();
            return;
          }
          vi.stubEnv('MSYSTEM', 'MINGW64');
          vi.stubEnv(
            'PATH',
            [path.dirname(gitBash), process.env['PATH'] ?? ''].join(
              path.delimiter,
            ),
          );
          expect(getShellConfiguration().executable).toBe(gitBash);
        }
        expect(getShellConfiguration().shell).toBe(shell);
        const entry = await start(
          "console.log(JSON.stringify(process.argv.slice(2)) === JSON.stringify(['ERROR', 'two words']) ? 'monitor-stdout' : 'wrong-argv'); console.error('monitor-stderr'); " +
            'setTimeout(() => {}, 1500);',
          10_000,
          'node probe.cjs "ERROR" "two words"',
        );
        await vi.waitFor(
          () => {
            expect(
              events.some(
                (e) =>
                  e.status === 'running' &&
                  e.processAlive &&
                  e.text.includes('monitor-stdout'),
              ),
            ).toBe(true);
            expect(
              events.some(
                (e) =>
                  e.status === 'running' &&
                  e.processAlive &&
                  e.text.includes('monitor-stderr'),
              ),
            ).toBe(true);
          },
          { timeout: 5000 },
        );
        await vi.waitFor(
          () => {
            expect(entry.status).toBe('completed');
            expect(entry.exitCode).toBe(0);
            expect(entry.eventCount).toBe(2);
            expect(isAlive(entry.pid!)).toBe(false);
          },
          { timeout: 5000 },
        );
      },
      20_000,
    );

    it.each(['cancel', 'idle timeout'] as const)(
      'cleans up the Windows process tree on %s',
      async (mode) => {
        const entry = await start(
          "const { spawn } = require('node:child_process'); " +
            "const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' }); " +
            "console.log('probe-pids:' + process.pid + ',' + child.pid); " +
            'setTimeout(() => {}, 30000);',
          mode === 'idle timeout' ? 2000 : 10_000,
        );
        await vi.waitFor(
          () => {
            const match = events
              .map((e) => e.text)
              .join('\n')
              .match(/probe-pids:(\d+),(\d+)/);
            expect(match).not.toBeNull();
            pids.push(Number(match![1]), Number(match![2]));
          },
          { timeout: 5000 },
        );
        expect(pids.every(isAlive)).toBe(true);
        if (mode === 'cancel') {
          // This is the same cancellation path used by TaskStopTool.
          registry.cancel(entry.monitorId, { notify: false });
          expect(entry.status).toBe('cancelled');
        } else {
          await vi.waitFor(
            () => {
              expect(entry.status).toBe('completed');
              expect(entry.error).toBe('Idle timeout');
            },
            { timeout: 5000 },
          );
        }
        await vi.waitFor(
          () => {
            expect(pids.filter(isAlive)).toEqual([]);
          },
          { timeout: 5000 },
        );
      },
      20_000,
    );
  },
);
