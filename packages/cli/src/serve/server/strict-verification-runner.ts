/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import { access, realpath } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import { delimiter, dirname, isAbsolute, relative, sep } from 'node:path';
import type {
  AuditSessionRunRequest,
  AuditSessionRunResult,
} from './autofix-post-fix-audit.js';

const MAX_VERIFIER_STDOUT_BYTES = 16384;
// Pipeline rounds enforce `auditTimeoutMs` via `request.signal`; this cap only
// bounds direct callers that supply an untimed AbortSignal.
const DEFAULT_FALLBACK_TIMEOUT_MS = 1_200_000;
const KILL_GRACE_MS = 3_000;

const SAFE_VERIFIER_ENV_KEYS = [
  'HOME',
  'USER',
  'LOGNAME',
  'TMPDIR',
  'TMP',
  'TEMP',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'TERM',
  'LD_LIBRARY_PATH',
  'PLAYWRIGHT_BROWSERS_PATH',
  'XDG_CACHE_HOME',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'COREPACK_HOME',
  'PNPM_HOME',
  'npm_config_cache',
  'JAVA_HOME',
  'SYSTEMROOT',
  'SystemRoot',
  'COMSPEC',
  'ComSpec',
  'PATHEXT',
  'APPDATA',
  'LOCALAPPDATA',
  'USERPROFILE',
] as const;

export function buildStrictVerifierEnv(
  hostEnv: Readonly<NodeJS.ProcessEnv> = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    NO_COLOR: '1',
    CI: '1',
  };
  for (const key of SAFE_VERIFIER_ENV_KEYS) {
    const val = hostEnv[key];
    if (typeof val === 'string' && val.length > 0) {
      env[key] = val;
    }
  }
  const nodeBinDir = dirname(process.execPath);
  const existingPath =
    typeof hostEnv['PATH'] === 'string' && hostEnv['PATH'].length > 0
      ? hostEnv['PATH']
      : typeof hostEnv['Path'] === 'string' && hostEnv['Path'].length > 0
        ? hostEnv['Path']
        : '/usr/local/bin:/usr/bin:/bin';
  const segments = existingPath.split(delimiter).filter(Boolean);
  env['PATH'] = segments.includes(nodeBinDir)
    ? existingPath
    : [nodeBinDir, ...segments].join(delimiter);
  return env;
}

function blockedResult(
  prKey: string,
  headSha: string,
  evidence: string,
): AuditSessionRunResult {
  return {
    outputText: '',
    realVerification: {
      prKey,
      headSha,
      status: 'blocked',
      evidence,
    },
  };
}

function terminateChildGroup(
  child: ReturnType<typeof spawn>,
  signal: NodeJS.Signals,
): void {
  const pid = child.pid;
  if (!pid) return;
  if (process.platform !== 'win32') {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // Fall back to direct child kill when the process group already exited.
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Already exited.
  }
}

export async function runStrictVerifier(
  executable: string,
  request: AuditSessionRunRequest,
  hostEnv: Readonly<NodeJS.ProcessEnv> = {},
): Promise<AuditSessionRunResult> {
  const { prKey, headSha, worktreePath, signal, runtime } = request;
  if (
    !worktreePath ||
    !runtime.trusted ||
    !isAbsolute(executable) ||
    request.stage !== 'real_verification'
  ) {
    return blockedResult(
      prKey,
      headSha,
      'Trusted verifier requires a trusted workspace, checkout path, and absolute executable path.',
    );
  }
  let binary: string;
  let checkout: string;
  let workspaceRoot: string;
  try {
    binary = await realpath(executable);
    await access(binary, fsConstants.X_OK);
    checkout = await realpath(worktreePath);
    workspaceRoot = await realpath(runtime.workspaceCwd);
  } catch {
    return blockedResult(
      prKey,
      headSha,
      'Trusted verifier executable is missing or not executable.',
    );
  }
  for (const root of [checkout, workspaceRoot]) {
    const rel = relative(root, binary);
    if (!isAbsolute(rel) && !rel.startsWith(`..${sep}`)) {
      return blockedResult(
        prKey,
        headSha,
        'Trusted verifier executable must live outside the PR checkout and workspace.',
      );
    }
  }
  try {
    runtime.generationGuard?.assertOpen();
  } catch {
    return blockedResult(
      prKey,
      headSha,
      'Workspace generation closed before running trusted verifier.',
    );
  }

  const payload = JSON.stringify({
    prKey,
    headSha,
    checkout,
    ...(request.baseRefName ? { baseRefName: request.baseRefName } : {}),
    ...(request.headRefName ? { headRefName: request.headRefName } : {}),
  });

  const outcome = await new Promise<
    | { readonly kind: 'ok'; readonly stdout: string }
    | { readonly kind: 'blocked'; readonly reason: string }
  >((resolve) => {
    if (signal.aborted) {
      resolve({
        kind: 'blocked',
        reason: 'Trusted verifier cancelled before start.',
      });
      return;
    }

    const child = spawn(binary, [payload], {
      cwd: dirname(binary),
      env: buildStrictVerifierEnv(hostEnv),
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let settled = false;
    let stdoutBytes = 0;
    const stdoutChunks: Buffer[] = [];
    let overflowed = false;
    let aborted = false;
    let timedOut = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    const finish = (
      res:
        | { readonly kind: 'ok'; readonly stdout: string }
        | { readonly kind: 'blocked'; readonly reason: string },
    ) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      clearTimeout(fallbackTimer);
      if (killTimer) clearTimeout(killTimer);
      resolve(res);
    };

    const requestStop = () => {
      terminateChildGroup(child, 'SIGTERM');
      if (!killTimer) {
        killTimer = setTimeout(() => {
          terminateChildGroup(child, 'SIGKILL');
        }, KILL_GRACE_MS);
        killTimer.unref?.();
      }
    };

    const onAbort = () => {
      aborted = true;
      requestStop();
    };
    signal.addEventListener('abort', onAbort, { once: true });

    const fallbackTimer = setTimeout(() => {
      timedOut = true;
      requestStop();
    }, DEFAULT_FALLBACK_TIMEOUT_MS);
    fallbackTimer.unref?.();

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_VERIFIER_STDOUT_BYTES) {
        overflowed = true;
        requestStop();
        return;
      }
      stdoutChunks.push(chunk);
    });
    // Drain stderr so a chatty verifier never deadlocks on a full pipe.
    child.stderr?.resume();

    child.on('error', () => {
      finish({
        kind: 'blocked',
        reason: 'Trusted verifier process failed to start.',
      });
    });

    child.on('close', (code, exitSignal) => {
      if (overflowed || aborted || timedOut) {
        terminateChildGroup(child, 'SIGKILL');
      }
      if (overflowed) {
        finish({
          kind: 'blocked',
          reason: `Trusted verifier stdout exceeded ${MAX_VERIFIER_STDOUT_BYTES} byte limit.`,
        });
        return;
      }
      if (aborted || timedOut) {
        finish({
          kind: 'blocked',
          reason: timedOut
            ? 'Trusted verifier timed out.'
            : 'Trusted verifier was cancelled.',
        });
        return;
      }
      if (code !== 0) {
        finish({
          kind: 'blocked',
          reason:
            code !== null
              ? `Trusted verifier exited with code ${code}.`
              : `Trusted verifier terminated by signal ${exitSignal ?? 'unknown'}.`,
        });
        return;
      }
      finish({
        kind: 'ok',
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
      });
    });
  });

  if (outcome.kind === 'blocked') {
    return blockedResult(prKey, headSha, outcome.reason);
  }

  try {
    runtime.generationGuard?.assertOpen();
  } catch {
    return blockedResult(
      prKey,
      headSha,
      'Workspace generation closed during trusted verifier run.',
    );
  }

  try {
    return { outputText: '', realVerification: JSON.parse(outcome.stdout) };
  } catch {
    return blockedResult(
      prKey,
      headSha,
      'Trusted verifier stdout was not valid JSON.',
    );
  }
}
