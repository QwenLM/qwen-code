/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeAll, beforeEach, vi } from 'vitest';
import {
  FatalAuthenticationError,
  FatalBudgetExceededError,
  FatalCancellationError,
  FatalConfigError,
  FatalInputError,
  FatalSandboxError,
  FatalToolExecutionError,
  FatalTurnLimitedError,
} from '@qwen-code/qwen-code-core/utils/errors.js';
import {
  RELAUNCH_EXIT_CODE,
  UPDATE_COMPLETE_EXIT_CODE,
  UPDATE_COMPLETE_EXIT_CODE_ENV_VAR,
  UPDATE_ON_EXIT_MESSAGE,
  UPDATE_RELAUNCH_EXIT_CODE,
  exitCleanly,
  getRelaunchExecArgv,
  relaunchApp,
  relaunchForUpdate,
  requestUpdateOnExit,
  resolveUpdateCompleteExitCode,
  superviseInProcess,
} from './processUtils.js';
import * as cleanup from './cleanup.js';
import { REPORTED_MIGRATIONS_ENV } from '../config/shared-env-keys.js';

describe('processUtils', () => {
  const processExit = vi
    .spyOn(process, 'exit')
    .mockReturnValue(undefined as never);
  const runExitCleanup = vi.spyOn(cleanup, 'runExitCleanup');
  const originalSend = process.send;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    process.send = originalSend;
  });

  it('should run cleanup and exit with the relaunch code', async () => {
    await relaunchApp();
    expect(runExitCleanup).toHaveBeenCalledTimes(1);
    expect(processExit).toHaveBeenCalledWith(RELAUNCH_EXIT_CODE);
  });

  it('should run cleanup and exit with the update relaunch code', async () => {
    await relaunchForUpdate();
    expect(runExitCleanup).toHaveBeenCalledTimes(1);
    expect(processExit).toHaveBeenCalledWith(UPDATE_RELAUNCH_EXIT_CODE);
  });

  it('requests a deferred update from the parent process', () => {
    const send = vi.fn();
    process.send = send;

    expect(requestUpdateOnExit()).toBe(true);
    expect(send).toHaveBeenCalledWith({ type: UPDATE_ON_EXIT_MESSAGE });
  });

  it('does not request a deferred update without a parent process', () => {
    process.send = undefined;

    expect(requestUpdateOnExit()).toBe(false);
  });

  describe('getRelaunchExecArgv', () => {
    const originalGc = globalThis.gc;
    const originalExecArgv = [...process.execArgv];

    afterEach(() => {
      globalThis.gc = originalGc;
      process.execArgv = [...originalExecArgv];
    });

    it('adds --expose-gc when gc was exposed at runtime', () => {
      process.execArgv = ['--trace-warnings'];
      globalThis.gc = vi.fn() as unknown as typeof globalThis.gc;
      expect(getRelaunchExecArgv()).toEqual([
        '--trace-warnings',
        '--expose-gc',
      ]);
    });

    it('does not repeat --expose-gc from the command line', () => {
      process.execArgv = ['--expose-gc'];
      globalThis.gc = vi.fn() as unknown as typeof globalThis.gc;
      expect(getRelaunchExecArgv()).toEqual(['--expose-gc']);
    });

    it('keeps the flags as they are when gc is not exposed', () => {
      process.execArgv = ['--trace-warnings'];
      globalThis.gc = undefined;
      expect(getRelaunchExecArgv()).toEqual(['--trace-warnings']);
    });
  });

  describe('UPDATE_COMPLETE_EXIT_CODE', () => {
    const originalManaged = process.env['QWEN_CODE_MANAGED_NPM_UPDATE'];
    const originalLauncherCode = process.env[UPDATE_COMPLETE_EXIT_CODE_ENV_VAR];

    afterEach(() => {
      if (originalManaged === undefined) {
        delete process.env['QWEN_CODE_MANAGED_NPM_UPDATE'];
      } else {
        process.env['QWEN_CODE_MANAGED_NPM_UPDATE'] = originalManaged;
      }
      if (originalLauncherCode === undefined) {
        delete process.env[UPDATE_COMPLETE_EXIT_CODE_ENV_VAR];
      } else {
        process.env[UPDATE_COMPLETE_EXIT_CODE_ENV_VAR] = originalLauncherCode;
      }
    });

    it('does not collide with any FatalError exit code', () => {
      const fatalExitCodes = [
        new FatalAuthenticationError('auth').exitCode,
        new FatalInputError('input').exitCode,
        new FatalSandboxError('sandbox').exitCode,
        new FatalConfigError('config').exitCode,
        new FatalTurnLimitedError('turns').exitCode,
        new FatalToolExecutionError('tool').exitCode,
        new FatalBudgetExceededError('budget').exitCode,
        new FatalCancellationError('cancel').exitCode,
      ];
      expect(fatalExitCodes).not.toContain(UPDATE_COMPLETE_EXIT_CODE);
    });

    it('returns UPDATE_COMPLETE_EXIT_CODE and consumes the handshake env var', () => {
      delete process.env['QWEN_CODE_MANAGED_NPM_UPDATE'];
      process.env[UPDATE_COMPLETE_EXIT_CODE_ENV_VAR] = String(
        UPDATE_COMPLETE_EXIT_CODE,
      );

      expect(resolveUpdateCompleteExitCode()).toBe(UPDATE_COMPLETE_EXIT_CODE);
      expect(process.env[UPDATE_COMPLETE_EXIT_CODE_ENV_VAR]).toBeUndefined();
    });

    it('uses UPDATE_COMPLETE_EXIT_CODE when a new wrapper boots a managed npm bundle', () => {
      process.env['QWEN_CODE_MANAGED_NPM_UPDATE'] = 'true';
      process.env[UPDATE_COMPLETE_EXIT_CODE_ENV_VAR] = String(
        UPDATE_COMPLETE_EXIT_CODE,
      );

      expect(resolveUpdateCompleteExitCode()).toBe(UPDATE_COMPLETE_EXIT_CODE);
      expect(process.env[UPDATE_COMPLETE_EXIT_CODE_ENV_VAR]).toBeUndefined();
    });

    it('falls back to legacy exit code 44 for pre-fix wrappers booting a managed npm bundle', () => {
      process.env['QWEN_CODE_MANAGED_NPM_UPDATE'] = 'true';
      delete process.env[UPDATE_COMPLETE_EXIT_CODE_ENV_VAR];

      expect(resolveUpdateCompleteExitCode()).toBe(44);
    });
  });

  // Last: superviseInProcess switches module state for the rest of the file.
  describe('without a supervising parent', () => {
    const onUpdateRelaunch = vi
      .fn()
      .mockResolvedValue(UPDATE_COMPLETE_EXIT_CODE);
    const execve = vi.fn();
    const originalExecve = process.execve;

    beforeAll(() => {
      superviseInProcess(onUpdateRelaunch);
    });

    beforeEach(() => {
      process.execve = execve as unknown as typeof process.execve;
    });

    afterEach(() => {
      process.execve = originalExecve;
    });

    it('re-execs this process in place after cleanup', async () => {
      await relaunchApp();
      expect(runExitCleanup).toHaveBeenCalledTimes(1);
      expect(execve).toHaveBeenCalledWith(process.execPath, [
        process.execPath,
        ...process.execArgv,
        ...process.argv.slice(1),
      ]);
    });

    it('passes private markers only to the replacement image', async () => {
      const before = process.env[REPORTED_MIGRATIONS_ENV];
      superviseInProcess(onUpdateRelaunch, {
        [REPORTED_MIGRATIONS_ENV]: 'reported',
      });
      try {
        expect(process.env[REPORTED_MIGRATIONS_ENV]).toBe(before);
        await relaunchApp();
        expect(execve).toHaveBeenCalledOnce();
        const env = execve.mock.calls[0][2] as NodeJS.ProcessEnv;
        expect(env[REPORTED_MIGRATIONS_ENV]).toBe('reported');
        expect(
          Object.keys(process.env).filter(
            (key) =>
              key !== REPORTED_MIGRATIONS_ENV && env[key] !== process.env[key],
          ),
        ).toEqual([]);
        expect(process.env[REPORTED_MIGRATIONS_ENV]).toBe(before);
      } finally {
        superviseInProcess(onUpdateRelaunch);
      }
    });

    it('keeps gc the launcher exposed at runtime across the restart', async () => {
      const originalGc = globalThis.gc;
      globalThis.gc = vi.fn() as unknown as typeof globalThis.gc;
      try {
        await relaunchApp();
        expect(execve).toHaveBeenCalledWith(process.execPath, [
          process.execPath,
          ...process.execArgv,
          '--expose-gc',
          ...process.argv.slice(1),
        ]);
      } finally {
        globalThis.gc = originalGc;
      }
    });

    it('runs the update here and exits with its code', async () => {
      await relaunchForUpdate();
      expect(runExitCleanup).toHaveBeenCalledTimes(1);
      expect(onUpdateRelaunch).toHaveBeenCalledWith(true);
      expect(processExit).toHaveBeenCalledWith(UPDATE_COMPLETE_EXIT_CODE);
    });

    it('exits without updating when no update was requested', async () => {
      await exitCleanly(0);
      expect(onUpdateRelaunch).not.toHaveBeenCalled();
      expect(processExit).toHaveBeenCalledWith(0);
    });

    it('keeps a requested update for a clean exit only', async () => {
      expect(requestUpdateOnExit()).toBe(true);
      await exitCleanly(130);
      expect(onUpdateRelaunch).not.toHaveBeenCalled();
      expect(processExit).toHaveBeenCalledWith(130);
    });

    it('installs the kept update once, after the first clean exit', async () => {
      let finishInstall!: (code: number) => void;
      onUpdateRelaunch.mockImplementationOnce(
        () =>
          new Promise<number>((resolve) => {
            finishInstall = resolve;
          }),
      );
      const firstExit = exitCleanly(0);
      void exitCleanly(0);
      expect(onUpdateRelaunch).toHaveBeenCalledWith(false);
      expect(processExit).not.toHaveBeenCalled();

      finishInstall(UPDATE_COMPLETE_EXIT_CODE);
      await firstExit;
      expect(onUpdateRelaunch).toHaveBeenCalledTimes(1);
      expect(processExit).toHaveBeenCalledTimes(1);
      expect(processExit).toHaveBeenCalledWith(UPDATE_COMPLETE_EXIT_CODE);
    });
  });
});
