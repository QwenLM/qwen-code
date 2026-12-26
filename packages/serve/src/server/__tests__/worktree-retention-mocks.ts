/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { expect, vi } from 'vitest';

export interface FailedJsonWriteGate {
  filePath: string | undefined;
  failAfterWrite: boolean;
  threwAfterWrite: boolean;
}

export interface CaptureGateState {
  barrier: { captured: () => void; release: Promise<void> } | undefined;
  fails: boolean;
}

export interface AppearingDirectoryGate {
  worktreePath: string | undefined;
}

export interface CaptureInitGate {
  worktreePath: string | undefined;
  home: string | undefined;
  sourceRepo: string | undefined;
  objectStore: string | undefined;
  sidecarPath: string | undefined;
  initializeAfterBinding: boolean;
  initialized: boolean;
}

export async function mockAtomicFileWrite(
  importOriginal: () => Promise<
    typeof import('@qwen-code/qwen-code-core/utils/atomicFileWrite.js')
  >,
  failedJsonWrite: FailedJsonWriteGate,
) {
  const actual = await importOriginal();
  return {
    ...actual,
    atomicWriteJSON: vi.fn(
      async (
        filePath: string,
        data: unknown,
        options?: Parameters<typeof actual.atomicWriteJSON>[2],
      ) => {
        if (filePath === failedJsonWrite.filePath) {
          if (failedJsonWrite.failAfterWrite) {
            failedJsonWrite.filePath = undefined;
            failedJsonWrite.failAfterWrite = false;
            failedJsonWrite.threwAfterWrite = true;
            await actual.atomicWriteJSON(filePath, data, options);
            throw new Error('injected post-write persistence failure');
          }
          throw new Error('injected binding persistence failure');
        }
        return actual.atomicWriteJSON(filePath, data, options);
      },
    ),
  };
}

export async function mockWorktreeSnapshotService(
  importOriginal: () => Promise<
    typeof import('@qwen-code/qwen-code-core/services/worktree-snapshot-service.js')
  >,
  gates: {
    captureGate: CaptureGateState;
    appearingDirectory?: AppearingDirectoryGate;
    captureInit?: CaptureInitGate;
  },
) {
  const actual = await importOriginal();
  const capture = actual.captureWorktreeSnapshot;
  return {
    ...actual,
    captureWorktreeSnapshot: vi.fn(
      async (options: Parameters<typeof actual.captureWorktreeSnapshot>[0]) => {
        if (gates.captureGate.fails) {
          throw new Error('injected capture failure');
        }
        const result = await capture(options);
        if (gates.captureGate.barrier) {
          gates.captureGate.barrier.captured();
          await gates.captureGate.barrier.release;
        }
        return result;
      },
    ),
    ...(gates.appearingDirectory
      ? {
          selectWorktreeSnapshot: vi.fn(
            async (
              options: Parameters<typeof actual.selectWorktreeSnapshot>[0],
            ) => {
              const result = await actual.selectWorktreeSnapshot(options);
              if (result && gates.appearingDirectory?.worktreePath) {
                fs.mkdirSync(gates.appearingDirectory.worktreePath, {
                  recursive: true,
                });
                gates.appearingDirectory.worktreePath = undefined;
              }
              return result;
            },
          ),
        }
      : {}),
    ...(gates.captureInit
      ? {
          verifyRestoredWorktreeSnapshot: vi.fn(
            async (
              options: Parameters<
                typeof actual.verifyRestoredWorktreeSnapshot
              >[0],
            ) => {
              const matches =
                await actual.verifyRestoredWorktreeSnapshot(options);
              const init = gates.captureInit!;
              if (matches && init.initializeAfterBinding) {
                expect(init.sidecarPath).toBeDefined();
                const { readWorktreeSessionStrict } = await import(
                  '@qwen-code/qwen-code-core/services/worktreeSessionService.js'
                );
                const record = await readWorktreeSessionStrict(
                  init.sidecarPath!,
                );
                if (
                  record.state !== 'valid' ||
                  record.session.worktreeRemoved === undefined
                ) {
                  return matches;
                }
              }
              if (
                matches &&
                init.worktreePath !== undefined &&
                !init.initialized &&
                path.resolve(options.worktreePath) ===
                  path.resolve(init.worktreePath)
              ) {
                expect(init.home).toBeDefined();
                expect(init.sourceRepo).toBeDefined();
                expect(init.objectStore).toBeDefined();
                execFileSync(
                  'git',
                  ['clone', '--bare', init.sourceRepo!, init.objectStore!],
                  {
                    cwd: options.worktreePath,
                    encoding: 'utf8',
                    env: {
                      PATH: process.env['PATH'],
                      HOME: init.home!,
                      GIT_CONFIG_GLOBAL: '/dev/null',
                      GIT_CONFIG_SYSTEM: '/dev/null',
                    },
                    stdio: 'pipe',
                  },
                );
                init.initialized = true;
              }
              return matches;
            },
          ),
        }
      : {}),
  };
}
