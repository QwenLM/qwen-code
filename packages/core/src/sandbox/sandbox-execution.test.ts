/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ShellExecutionService } from '../services/shellExecutionService.js';
import {
  SHELL_GID_ENV,
  SHELL_UID_ENV,
  ShellPrivilegeDropError,
} from '../services/shell-privilege-drop.js';
import {
  executeSandboxRelay,
  type ExecutionSandboxPolicy,
} from './sandbox-execution.js';

const mockChown = vi.hoisted(() => vi.fn(async () => {}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, chown: mockChown };
});

describe.skipIf(process.platform === 'win32')(
  'executeSandboxRelay scratch ownership',
  () => {
    let root: string;
    let workspace: string;
    let installation: string;
    let state: string;
    let originalTmpdir: string | undefined;

    beforeEach(() => {
      vi.restoreAllMocks();
      mockChown.mockClear();
      vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
      root = mkdtempSync(path.join(os.tmpdir(), 'sandbox-execution-test-'));
      workspace = path.join(root, 'workspace');
      installation = path.join(root, 'installation');
      state = path.join(root, 'state');
      for (const dir of [workspace, installation, state]) {
        mkdirSync(dir);
      }
      originalTmpdir = process.env['TMPDIR'];
      delete process.env['TMPDIR'];
    });

    afterEach(() => {
      vi.unstubAllEnvs();
      if (originalTmpdir === undefined) {
        delete process.env['TMPDIR'];
      } else {
        process.env['TMPDIR'] = originalTmpdir;
      }
      rmSync(root, { recursive: true, force: true });
    });

    const makePolicy = (): ExecutionSandboxPolicy => ({
      workspace,
      installation,
      state,
      filesystem: 'workspace-write',
      network: 'closed',
    });

    const makePayload = () => ({
      executable: process.execPath,
      args: ['--version'],
      cwd: workspace,
      env: { PATH: '/usr/bin:/bin' },
    });

    const runRelay = () => {
      let capturedScratch = '';
      let capturedScratchMode = 0;

      const executeLaunchSpy = vi
        .spyOn(ShellExecutionService, 'executeLaunch')
        .mockImplementation(async (launch) => {
          const statusPath = launch.args[0];
          writeFileSync(
            statusPath,
            JSON.stringify({ state: 'confirmed', exitCode: 0 }),
          );
          return {
            pid: 42,
            result: Promise.resolve({
              rawOutput: Buffer.alloc(0),
              output: '',
              exitCode: 0,
              signal: null,
              error: null,
              aborted: false,
              pid: 42,
              executionMethod: 'child_process' as const,
            }),
          };
        });

      const handlePromise = executeSandboxRelay(
        makePolicy(),
        makePayload(),
        [],
        (context) => {
          capturedScratch = context.scratch;
          capturedScratchMode = statSync(context.scratch).mode & 0o777;
          return {
            executable: process.execPath,
            args: [context.statusPath],
            cwd: context.cwd,
            env: { PATH: '/usr/bin:/bin' },
          };
        },
        () => {},
        new AbortController().signal,
      );

      return {
        handlePromise,
        executeLaunchSpy,
        getCaptured: () => ({
          scratch: capturedScratch,
          mode: capturedScratchMode,
        }),
      };
    };

    const stubEuid = (uid: number) => {
      vi.spyOn(
        process as NodeJS.Process & { geteuid: () => number },
        'geteuid',
      ).mockReturnValue(uid);
    };

    it('chowns scratch to configured uid/gid while keeping 0o700 mode when running as Linux root', async () => {
      vi.stubEnv(SHELL_UID_ENV, '1000');
      vi.stubEnv(SHELL_GID_ENV, '1001');
      stubEuid(0);

      const { handlePromise, getCaptured } = runRelay();
      const handle = await handlePromise;
      await handle.result;

      const { scratch, mode } = getCaptured();
      expect(scratch).not.toBe('');
      expect(mode).toBe(0o700);
      expect(mockChown).toHaveBeenCalledOnce();
      expect(mockChown).toHaveBeenCalledWith(scratch, 1000, 1001);
      expect(existsSync(scratch)).toBe(false);
    });

    it('does not chown scratch when running as non-root', async () => {
      vi.stubEnv(SHELL_UID_ENV, '1000');
      vi.stubEnv(SHELL_GID_ENV, '1001');
      stubEuid(1000);

      const { handlePromise, getCaptured } = runRelay();
      const handle = await handlePromise;
      await handle.result;

      const { scratch, mode } = getCaptured();
      expect(mode).toBe(0o700);
      expect(mockChown).not.toHaveBeenCalled();
      expect(existsSync(scratch)).toBe(false);
    });

    it('does not chown scratch when privilege drop env vars are unset', async () => {
      stubEuid(0);

      const { handlePromise, getCaptured } = runRelay();
      const handle = await handlePromise;
      await handle.result;

      const { mode } = getCaptured();
      expect(mode).toBe(0o700);
      expect(mockChown).not.toHaveBeenCalled();
    });

    it('fails closed and cleans up temporary directories when privilege drop config is invalid', async () => {
      vi.stubEnv(SHELL_UID_ENV, '1000');
      stubEuid(0);

      const { handlePromise, executeLaunchSpy } = runRelay();
      await expect(handlePromise).rejects.toThrow(ShellPrivilegeDropError);

      expect(mockChown).not.toHaveBeenCalled();
      expect(executeLaunchSpy).not.toHaveBeenCalled();
    });
  },
);
