/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { access, readFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import os from 'node:os';
import { isAbsolute } from 'node:path';
import semver from 'semver';
import { isWorktreeRetentionFlushError } from './server/workspace-shutdown.js';
import { EXTERNAL_TOOL_GUARD_TOKEN_ENV } from '@qwen-code/acp-bridge/externalToolGuard';
import {
  execTrackedGhSubprocess,
  terminateAndReapActiveGhSubprocesses,
} from '@qwen-code/qwen-code-core/utils/github-prs.js';
import {
  DAEMON_UPDATE_PROCESS_STARTED_AT_ENV,
  formatExecveProcessStartedAt,
} from './daemon-identity.js';
import { findWorkspaceConflict } from './serve-option-validation.js';
import { normalizeServeFastPathArgv } from './support/utils/serve-fast-path-argv.js';
import { writeStderrLine } from './support/utils/stdioHelpers.js';

function isMissingOrNotDirectoryWorkspaceError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  if ('code' in error) {
    const code = (error as { code?: unknown }).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return true;
  }
  if (error instanceof Error) {
    return (
      error.message.includes(': directory does not exist.') ||
      error.message.includes(': exists but is not a directory.')
    );
  }
  return false;
}

function resolveRestartWorkspaceArgs(options: {
  argvWorkspaces: readonly string[];
  hasWorkspaceFlag: boolean;
  getStartupWorkspaces?: () => readonly string[] | undefined;
  validateWorkspace?: (rawWorkspace: string) => string;
  logWarning: (message: string) => void;
}): string[] {
  const liveStartupWorkspaces = options.getStartupWorkspaces?.();
  const candidates =
    liveStartupWorkspaces !== undefined && liveStartupWorkspaces.length > 0
      ? [...liveStartupWorkspaces]
      : [...options.argvWorkspaces];
  if (candidates.length === 0) return [];

  if (!options.validateWorkspace) {
    if (!options.hasWorkspaceFlag) return [];
    return candidates.flatMap((workspace) => ['--workspace', workspace]);
  }

  // Primary workspace failure must abort before `close()` so the live daemon
  // stays up and surfaces the error instead of execve-ing into an immediate crash.
  const canonicalPrimary = options.validateWorkspace(candidates[0]!);
  const surviving = [canonicalPrimary];

  for (const candidate of candidates.slice(1)) {
    let canonical: string;
    try {
      canonical = options.validateWorkspace(candidate);
    } catch (error) {
      if (isMissingOrNotDirectoryWorkspaceError(error)) {
        options.logWarning(
          `qwen serve: dropping unavailable secondary --workspace ${JSON.stringify(candidate)} on update restart: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        continue;
      }
      throw error;
    }
    const conflict = findWorkspaceConflict([...surviving, canonical]);
    if (conflict) {
      const detail =
        conflict.kind === 'duplicate'
          ? `resolves to the same directory as ${JSON.stringify(conflict.workspace)}`
          : `${JSON.stringify(conflict.child)} is nested inside ${JSON.stringify(conflict.parent)}`;
      options.logWarning(
        `qwen serve: dropping conflicting secondary --workspace ${JSON.stringify(candidate)} on update restart: ${detail}`,
      );
      continue;
    }
    surviving.push(canonical);
  }

  if (!options.hasWorkspaceFlag && surviving.length === 1) {
    return [];
  }
  return surviving.flatMap((workspace) => ['--workspace', workspace]);
}

function formatCloseError(error: unknown): string {
  if (error instanceof AggregateError && error.errors.length > 0) {
    const details = error.errors.map(formatCloseError).join('; ');
    return error.message ? `${error.message}: ${details}` : details;
  }
  return error instanceof Error ? error.message : String(error);
}

/**
 * A registry or bridge the recovery sweep can force-kill. `activeProcessCount`
 * is optional because only the process registry exposes it; when present it is
 * the reap witness the settle below waits on.
 */
interface UpdateRestartCleanupTarget {
  killAllSync(): void;
  readonly activeProcessCount?: number;
}

const RECOVERY_SETTLE_DEADLINE_MS = 1_000;
const RECOVERY_SETTLE_POLL_MS = 25;

/**
 * `execve()` keeps this PID but resets libuv's handle table, so a child
 * SIGKILLed by the sweep is never reaped by the replacement image and stays
 * `<defunct>` for the daemon's lifetime. Yield real timer turns until every
 * target that reports a count is back to zero — the registry only drops a
 * child once its root exit has been reaped. Targets without a count get the
 * same turns but no exact witness, and a wedged child cannot hang the restart
 * because its own deadline caps the wait at RECOVERY_SETTLE_DEADLINE_MS.
 *
 * These timers stay ref'd on purpose: `close()` already released the listener,
 * monitors and log, so an unref'd timer would let Node exit before the reap —
 * and before `execve()` — on a daemon with no other live handle.
 */
async function settleCleanupTargets(
  targets: ReadonlyArray<UpdateRestartCleanupTarget | undefined>,
): Promise<void> {
  const deadline = Date.now() + RECOVERY_SETTLE_DEADLINE_MS;
  do {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, RECOVERY_SETTLE_POLL_MS);
    });
    if (targets.every((target) => (target?.activeProcessCount ?? 0) === 0)) {
      return;
    }
  } while (Date.now() < deadline);
}

/**
 * Closes the daemon prior to `execve()` for an update restart. Once the
 * listening socket is confirmed closed and no blocking condition (such as an
 * active channel worker holding a service lease) remains, teardown proof errors
 * cannot be recovered by keeping the dead listener around; sweep the remaining
 * children and proceed to `execve()` so the replacement daemon comes up.
 *
 * The sweep is best-effort and can reach nothing at all for the tree that
 * raised the error: a truncated ownership snapshot rejects registry shutdown
 * only after the tracked child released itself, so the registry is already
 * empty and the descendant whose group the snapshot cut off was never known.
 * Continuing is still the deliberate invariant — a closed listener cannot be
 * restored, and aborting leaves no daemon at all.
 */
export async function closeDaemonForUpdateRestart(options: {
  lifecycle: {
    close(options?: { deferCloseUntilDrain?: () => boolean }): Promise<void>;
    isListenerClosed(): boolean;
  };
  deferCloseUntilDrain?: () => boolean;
  hasBlockingShutdownState: () => boolean;
  getCleanupTargets: () => Iterable<UpdateRestartCleanupTarget | undefined>;
  logWarning: (message: string) => void;
}): Promise<void> {
  try {
    // An aborted restart must keep the listening socket: the branch below
    // rethrows before `execve()`, so closing the listener here would leave a
    // daemon that neither restarts nor accepts connections.
    await options.lifecycle.close({
      deferCloseUntilDrain: options.deferCloseUntilDrain,
    });
  } catch (error) {
    // Restarting with an incomplete durable claim would lose ownership. Do
    // not turn that into an ordinary best-effort teardown warning.
    if (isWorktreeRetentionFlushError(error)) {
      options.logWarning(
        `qwen serve: update restart blocked by unfinished worktree ownership capture: ${formatCloseError(error)}`,
      );
      throw error;
    }
    if (
      !options.lifecycle.isListenerClosed() ||
      options.hasBlockingShutdownState()
    ) {
      throw error;
    }
    const targets = [...options.getCleanupTargets()];
    for (const target of targets) {
      try {
        target?.killAllSync();
      } catch {
        // Best-effort cleanup before execve replaces this process.
      }
    }
    await settleCleanupTargets(targets);
    options.logWarning(
      `qwen serve: continuing update restart after incomplete shutdown: ${formatCloseError(error)}`,
    );
  }
}

export function createDaemonUpdateRestarter(options: {
  argv: readonly string[];
  env: Readonly<NodeJS.ProcessEnv>;
  token?: string;
  externalToolGuardToken?: string;
  managedRuntimeBrokerUrl?: string;
  managedRuntimeBrokerToken?: string;
  managedLocalDbPassword?: string;
  /**
   * Original OS process start timestamp to preserve across `execve()` so
   * `daemon stop` / `daemon restart` continue to verify process identity even
   * after the launcher has been running for more than 10 minutes.
   */
  processStartedAt?: string;
  getPort: () => number;
  /**
   * Live startup workspaces currently registered with the daemon (primary
   * first). When provided alongside or independently of `validateWorkspace`,
   * `--workspace` arguments are rebuilt from this live set at restart time
   * instead of replaying stale boot argv.
   */
  getStartupWorkspaces?: () => readonly string[] | undefined;
  /**
   * Validates and canonicalizes each candidate `--workspace` before `close()`.
   * An invalid primary aborts before closing; missing/non-directory or
   * conflicting secondaries are dropped with a warning.
   */
  validateWorkspace?: (rawWorkspace: string) => string;
  logWarning?: (message: string) => void;
  close: () => Promise<void>;
}): ((launcher: string) => Promise<void>) | undefined {
  const execve = (
    process as typeof process & {
      execve?: (file: string, args: string[], env: NodeJS.ProcessEnv) => never;
    }
  ).execve?.bind(process);
  const argv = normalizeServeFastPathArgv(options.argv);
  if (
    !execve ||
    ['win32', 'os400'].includes(os.platform()) ||
    process.versions['bun'] ||
    argv[0] !== 'serve' ||
    argv.includes('--')
  ) {
    return undefined;
  }
  const env = { ...options.env };
  for (const key of [
    'QWEN_CODE_MANAGED_NPM_PIN',
    'QWEN_CODE_STARTUP_VERSION',
    'QWEN_CODE_RELAUNCH_ARGS',
    'QWEN_CODE_MANAGED_NPM_UPDATE_VERSION',
    'QWEN_CODE_LAUNCHER_PATH',
    'CLI_VERSION',
  ]) {
    delete env[key];
  }
  if (options.token) env['QWEN_SERVER_TOKEN'] = options.token;
  else delete env['QWEN_SERVER_TOKEN'];
  if (options.externalToolGuardToken) {
    env[EXTERNAL_TOOL_GUARD_TOKEN_ENV] = options.externalToolGuardToken;
  }
  // `qwen serve` removes the Broker pair from its environment once read, and
  // the replacement keeps this PID, so systemd never hands it the pair again.
  if (options.managedRuntimeBrokerUrl) {
    env['QWEN_MANAGED_RUNTIME_BROKER_URL'] = options.managedRuntimeBrokerUrl;
  }
  if (options.managedRuntimeBrokerToken) {
    env['QWEN_MANAGED_RUNTIME_BROKER_TOKEN'] =
      options.managedRuntimeBrokerToken;
  }
  if (options.managedLocalDbPassword !== undefined) {
    env['QWEN_MANAGED_LOCAL_DB_PASSWORD'] = options.managedLocalDbPassword;
    delete env['QWEN_MANAGED_LOCAL_DB_PASSWORD_FILE'];
  }
  delete env[DAEMON_UPDATE_PROCESS_STARTED_AT_ENV];
  if (options.processStartedAt !== undefined) {
    env[DAEMON_UPDATE_PROCESS_STARTED_AT_ENV] = formatExecveProcessStartedAt(
      process.pid,
      options.processStartedAt,
    );
  }
  const manageWorkspaces = Boolean(
    options.getStartupWorkspaces || options.validateWorkspace,
  );
  const args: string[] = [];
  let hasWorkspaceFlag = false;
  const argvWorkspaces: string[] = [];
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    const name = arg.split('=', 1)[0];
    if (
      name === '--port' ||
      name === '--token' ||
      name === '--managed-db-password'
    ) {
      if (!arg.includes('=')) index++;
      continue;
    }
    if (manageWorkspaces && name === '--workspace') {
      hasWorkspaceFlag = true;
      if (arg.includes('=')) {
        argvWorkspaces.push(arg.slice('--workspace='.length));
      } else {
        // yargs configures `--workspace` as `array: true` without `nargs: 1`,
        // so `--workspace /a /b --port 4170` consumes consecutive non-flag
        // tokens into the workspace array; strip them so no stray positional
        // args survive rewrite.
        while (index + 1 < argv.length && !argv[index + 1]!.startsWith('-')) {
          argvWorkspaces.push(argv[++index]!);
        }
      }
      continue;
    }
    if (
      /^--(?:no-)?(?:open(?:-with-auth)?|reset-local-storage)(?:=|$)/.test(arg)
    ) {
      if (
        !arg.includes('=') &&
        /^(?:true|false)$/.test(argv[index + 1] ?? '')
      ) {
        index++;
      }
      continue;
    }
    args.push(arg);
  }
  const logWarning = options.logWarning ?? writeStderrLine;
  const execArgv = [...process.execArgv];
  return async (launcher) => {
    if (!isAbsolute(launcher))
      throw new Error('Update launcher must be absolute');
    const npmLauncher = launcher.endsWith('.js');
    await access(launcher, npmLauncher ? constants.R_OK : constants.X_OK);
    if (!npmLauncher) {
      // execFile may fall back to a shell for scripts execve would reject.
      const [header] = (await readFile(launcher, 'utf8')).split('\n', 1);
      if (header !== '#!/usr/bin/env sh') {
        throw new Error('Unsupported standalone update launcher');
      }
      const { error, stdout } = await execTrackedGhSubprocess(
        launcher,
        ['--version'],
        {
          env,
          timeout: 10_000,
        },
      );
      if (error) throw error;
      if (!semver.valid(stdout.trim())) {
        throw new Error('Updated launcher did not report a valid version');
      }
    }
    const workspaceArgs = manageWorkspaces
      ? resolveRestartWorkspaceArgs({
          argvWorkspaces,
          hasWorkspaceFlag,
          getStartupWorkspaces: options.getStartupWorkspaces,
          validateWorkspace: options.validateWorkspace,
          logWarning,
        })
      : [];
    const cliArgs = [
      ...args,
      ...workspaceArgs,
      '--port',
      String(options.getPort()),
    ];
    await options.close();
    // Reap any remaining tracked `gh`/`git` subprocesses before replacing the
    // process image: execve() keeps this PID while resetting libuv's handle
    // table, so any child left alive across execve() becomes permanent <defunct>.
    await terminateAndReapActiveGhSubprocesses();
    if (npmLauncher) {
      execve(
        process.execPath,
        [process.execPath, ...execArgv, launcher, ...cliArgs],
        env,
      );
    } else {
      execve(launcher, [launcher, ...cliArgs], env);
    }
  };
}
