/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const capturedRestarter = vi.hoisted(() => ({
  fn: undefined as ((launcher: string) => Promise<void>) | undefined,
}));

vi.mock('./daemon-update-restart.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./daemon-update-restart.js')>();
  return {
    ...actual,
    createDaemonUpdateRestarter: vi.fn((options) => {
      const restarter = actual.createDaemonUpdateRestarter(options);
      capturedRestarter.fn = restarter;
      return restarter;
    }),
  };
});

import { createDaemonUpdateRestarter } from './daemon-update-restart.js';
import { parseServeFastPathArgs } from './fast-path.js';
import {
  runQwenServe,
  validateAndCanonicalizeWorkspaceInput,
  type RunHandle,
} from './run-qwen-serve.js';
import './server.js';
import './core-runtime.js';
import '@qwen-code/settings/config/settings.js';

const execve = vi.fn<NonNullable<typeof process.execve>>();

function stubProcessExecve(): PropertyDescriptor | undefined {
  const original = Object.getOwnPropertyDescriptor(process, 'execve');
  Object.defineProperty(process, 'execve', {
    value: execve,
    configurable: true,
    writable: true,
  });
  return original;
}

function restoreProcessExecve(original: PropertyDescriptor | undefined): void {
  if (original) Object.defineProperty(process, 'execve', original);
  else delete (process as unknown as { execve?: unknown }).execve;
}

function extractWorkspaceArgs(argv: readonly string[]): string[] {
  const values: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--workspace' && i + 1 < argv.length) {
      values.push(argv[++i]!);
    }
  }
  return values;
}

describe.skipIf(process.platform === 'win32')(
  'update restart late filesystem changes during close()',
  () => {
    let tmpDir: string;
    let launcher: string;
    let handle: RunHandle | undefined;
    let originalExecve: PropertyDescriptor | undefined;

    beforeEach(async () => {
      execve.mockReset();
      execve.mockReturnValue(undefined as never);
      capturedRestarter.fn = undefined;
      originalExecve = stubProcessExecve();
      vi.stubEnv('QWEN_SERVE_NO_PERSISTENT_REGISTRATION', '1');
      tmpDir = await mkdtemp(path.join(os.tmpdir(), 'qws-late-fs-'));
      vi.stubEnv('QWEN_RUNTIME_DIR', path.join(tmpDir, 'runtime'));
      launcher = path.join(tmpDir, 'cli-entry.js');
      await writeFile(launcher, '');
    });

    afterEach(async () => {
      if (handle) {
        await handle.close().catch(() => undefined);
        handle = undefined;
      }
      restoreProcessExecve(originalExecve);
      vi.unstubAllEnvs();
      await rm(tmpDir, { recursive: true, force: true });
    });

    it.each([
      ['moved-away', false],
      ['symlink-to-primary', true],
    ] as const)(
      'restarts with only P when secondary D changes on disk during close (%s)',
      async (scenario, linkToPrimary) => {
        const runDir = path.join(tmpDir, scenario);
        const primary = path.join(runDir, 'P');
        const secondary = path.join(runDir, 'D');
        await mkdir(primary, { recursive: true });
        await mkdir(secondary);

        handle = await runQwenServe(
          {
            port: 0,
            hostname: '127.0.0.1',
            mode: 'http-bridge',
            workspace: [primary, secondary],
            serveWebShell: false,
          },
          {
            preheatBridge: false,
            daemonLogBaseDir: path.join(runDir, 'debug'),
            updateRestartArgv: [
              'serve',
              '--workspace',
              primary,
              '--workspace',
              secondary,
              '--port',
              '0',
            ],
          },
        );
        await handle.runtimeReady;

        const originalPort = Number(new URL(handle.url).port);
        const canonicalPrimary = fs.realpathSync.native(primary);
        handle.server.once('close', () => {
          fs.renameSync(secondary, `${secondary}-moved`);
          if (linkToPrimary) fs.symlinkSync(primary, secondary);
        });

        expect(capturedRestarter.fn).toBeTypeOf('function');
        await capturedRestarter.fn!(launcher);
        handle = undefined;

        expect(execve).toHaveBeenCalledTimes(1);
        const [, execArgs] = execve.mock.calls[0] as [string, string[]];
        const cliArgs = execArgs.slice(execArgs.indexOf(launcher) + 1);
        expect(extractWorkspaceArgs(cliArgs)).toEqual([canonicalPrimary]);

        const parsed = parseServeFastPathArgs(cliArgs, {});
        expect(parsed.kind).toBe('serve');
        if (parsed.kind !== 'serve') return;
        const rawWorkspace = parsed.options.workspace;
        const parsedWorkspaces = Array.isArray(rawWorkspace)
          ? rawWorkspace
          : rawWorkspace
            ? [rawWorkspace]
            : [];
        expect(parsedWorkspaces).toEqual([canonicalPrimary]);

        handle = await runQwenServe(
          {
            port: originalPort,
            hostname: '127.0.0.1',
            mode: 'http-bridge',
            workspace: parsed.options.workspace,
            serveWebShell: false,
          },
          {
            preheatBridge: false,
            daemonLogBaseDir: path.join(runDir, 'next-debug'),
          },
        );
        await handle.runtimeReady;
        expect((await fetch(`${handle.url}/health`)).status).toBe(200);
        await handle.close();
        handle = undefined;
      },
    );
  },
);

describe.skipIf(process.platform === 'win32')(
  'post-close registry fallback',
  () => {
    it('warns and keeps pre-close workspaces when the live registry re-read throws', async () => {
      const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'qws-reg-fallback-'));
      let originalExecve: PropertyDescriptor | undefined;
      try {
        execve.mockReset();
        execve.mockReturnValue(undefined as never);
        originalExecve = stubProcessExecve();
        const primary = path.join(tmpDir, 'primary');
        const secondary = path.join(tmpDir, 'secondary');
        await mkdir(primary);
        await mkdir(secondary);
        const launcherPath = path.join(tmpDir, 'launcher.js');
        await writeFile(launcherPath, '');
        let reads = 0;
        const warnings: string[] = [];
        const restart = createDaemonUpdateRestarter({
          argv: ['serve', '--workspace', primary, '--workspace', secondary],
          env: {},
          getPort: () => 4170,
          getStartupWorkspaces: () => {
            reads++;
            if (reads > 1) throw new Error('registry closed');
            return [primary, secondary];
          },
          validateWorkspace: validateAndCanonicalizeWorkspaceInput,
          logWarning: (message) => warnings.push(message),
          close: vi.fn(async () => {}),
        });

        await restart!(launcherPath);

        const [, execArgs] = execve.mock.calls[0] as [string, string[]];
        expect(extractWorkspaceArgs(execArgs)).toEqual([
          fs.realpathSync.native(primary),
          fs.realpathSync.native(secondary),
        ]);
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toContain('could not be re-read');
        expect(warnings[0]).toContain('registry closed');
      } finally {
        restoreProcessExecve(originalExecve);
        await rm(tmpDir, { recursive: true, force: true });
      }
    });
  },
);
