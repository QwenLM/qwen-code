/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ChildHeapPolicy } from '@qwen-code/acp-bridge/childHeapPolicy';
import type { NdJsonStreamLimits } from '@qwen-code/acp-bridge/ndJsonStream';
import type { ProcessRegistry } from '@qwen-code/acp-bridge/processRegistry';
import {
  createStderrForwarder,
  prepareAcpChildLaunch,
} from '@qwen-code/acp-bridge/spawnChannel';
import {
  StandbyChannelPool,
  type StandbyChannelPoolOptions,
} from '@qwen-code/acp-bridge/standbyChannelPool';

export const SERVE_ACP_STANDBY_ENV = 'QWEN_SERVE_ACP_STANDBY';

const DISABLED_ENV_VALUES = new Set(['0', 'false', 'off', 'no']);

export function isServeAcpStandbyEnabled(input: {
  enabled: boolean;
  env?: Readonly<NodeJS.ProcessEnv>;
}): boolean {
  if (!input.enabled) return false;
  const raw = (input.env ?? process.env)[SERVE_ACP_STANDBY_ENV];
  if (typeof raw === 'string') {
    const normalized = raw.trim().toLowerCase();
    if (DISABLED_ENV_VALUES.has(normalized)) {
      return false;
    }
  }
  return true;
}

export interface ServeAcpStandbyPoolOptions {
  readonly enabled: boolean;
  readonly env: Readonly<NodeJS.ProcessEnv>;
  readonly resolveEnv?: (standbyCwd: string) => Readonly<NodeJS.ProcessEnv>;
  /**
   * The daemon's shared child env overrides. Applying them at warmup keeps the
   * standby fingerprint equal to a cold spawn's for every workspace that uses
   * the same shared overrides; per-channel private keys stay excluded and are
   * delivered in the bind frame instead.
   */
  readonly childEnvOverrides?: Readonly<Record<string, string | undefined>>;
  readonly processRegistry: ProcessRegistry;
  readonly childHeapPolicy?: ChildHeapPolicy;
  readonly pipeLimits?: NdJsonStreamLimits;
  readonly extraArgs?: readonly string[];
  readonly onDiagnosticLine?: (
    line: string,
    level?: 'info' | 'warn' | 'error',
  ) => void;
  readonly poolOverrides?: Partial<
    Pick<
      StandbyChannelPoolOptions,
      | 'initialWarmupDelayMs'
      | 'replenishDelayMs'
      | 'readyTimeoutMs'
      | 'claimTimeoutMs'
      | 'idleTtlMs'
      | 'baseBackoffMs'
      | 'maxBackoffMs'
      | 'maxConsecutiveFailures'
      | 'spawnProcess'
    >
  >;
}

/**
 * Creates a daemon-scoped single-slot ACP standby pool backed by an isolated
 * empty temporary directory so parked workers never inspect any user workspace.
 */
export function createServeAcpStandbyPool(
  options: ServeAcpStandbyPoolOptions,
): StandbyChannelPool | undefined {
  if (
    !isServeAcpStandbyEnabled({ enabled: options.enabled, env: options.env })
  ) {
    return undefined;
  }

  let standbyCwd: string | undefined;
  let disposed = false;
  const ensureStandbyDir = (): string | undefined => {
    if (disposed) return undefined;
    if (standbyCwd !== undefined) return standbyCwd;
    try {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-acp-standby-'));
      if (process.platform !== 'win32') {
        fs.chmodSync(dir, 0o700);
      }
      standbyCwd = dir;
      return dir;
    } catch (error) {
      options.onDiagnosticLine?.(
        `ACP standby disabled: failed to create neutral standby directory: ${error instanceof Error ? error.message : String(error)}`,
        'warn',
      );
      return undefined;
    }
  };

  const removeStandbyDir = () => {
    disposed = true;
    const dir = standbyCwd;
    if (dir === undefined) return;
    standbyCwd = undefined;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of empty standby dir.
    }
  };

  const policy = options.childHeapPolicy?.snapshot();
  const enforcedCeiling =
    policy?.mode === 'enforce' &&
    policy.perChildCeilingMb !== null &&
    Number.isInteger(policy.perChildCeilingMb) &&
    policy.perChildCeilingMb > 0
      ? policy.perChildCeilingMb
      : undefined;

  return new StandbyChannelPool({
    processRegistry: options.processRegistry,
    childHeapPolicy: options.childHeapPolicy,
    onDiagnosticLine: options.onDiagnosticLine,
    createStandbyStderrSink: (pid) =>
      createStderrForwarder({
        prefix: `[serve pid=${pid} cwd=<standby>] `,
        onDiagnosticLine: options.onDiagnosticLine,
      }),
    resolveLaunchSpec: () => {
      const dir = ensureStandbyDir();
      if (!dir) return undefined;
      try {
        const sourceEnv = options.resolveEnv
          ? options.resolveEnv(dir)
          : options.env;
        const launch = prepareAcpChildLaunch({
          sourceEnv,
          childEnvOverrides: options.childEnvOverrides,
          enforcedCeiling,
          extraArgs: options.extraArgs,
        });
        return {
          execPath: process.execPath,
          cliEntry: launch.cliEntry,
          nodeArgs: launch.nodeArgs,
          cliArgs: launch.cliArgs,
          childEnv: launch.childEnv,
          standbyCwd: dir,
          pipeLimits: options.pipeLimits,
        };
      } catch (error) {
        // Rethrow so the pool accounts for the failure (backoff + breaker);
        // swallowing here would silently disable pre-warming for the daemon's
        // lifetime with no diagnostic.
        options.onDiagnosticLine?.(
          `ACP standby launch spec unavailable: ${error instanceof Error ? error.message : String(error)}`,
          'warn',
        );
        throw error;
      }
    },
    onDispose: removeStandbyDir,
    ...options.poolOverrides,
  });
}
