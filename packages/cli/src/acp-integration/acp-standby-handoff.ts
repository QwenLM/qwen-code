/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { timingSafeEqual } from 'node:crypto';
import type { Readable, Writable } from 'node:stream';
import {
  EXTERNAL_TOOL_GUARD_PROVIDER_ATTACHED_VALUE,
  EXTERNAL_TOOL_GUARD_REQUIRED_VALUE,
} from '@qwen-code/acp-bridge/externalToolGuard';
import {
  ACP_STANDBY_BIND_MARKER,
  ACP_STANDBY_BOUND_MARKER,
  ACP_STANDBY_MAX_CONTROL_LINE_BYTES,
  ACP_STANDBY_READY_MARKER,
  PRIVATE_ACP_STANDBY_TOKEN_ENV,
} from '@qwen-code/acp-bridge/standbyChannelPool';
import { resetAcpStartupProfilerForStandbyClaim } from '../utils/acp-startup-profiler.js';

export interface AcpStandbyBindResult {
  readonly privateParentCapability?: string;
  readonly conversationsRuntime: boolean;
  readonly externalToolGuard?: typeof EXTERNAL_TOOL_GUARD_REQUIRED_VALUE;
  readonly externalToolGuardProvider?: typeof EXTERNAL_TOOL_GUARD_PROVIDER_ATTACHED_VALUE;
}

export interface AcpStandbyHandoffDeps {
  readonly env?: NodeJS.ProcessEnv;
  readonly argv?: readonly string[];
  readonly stdin?: Readable;
  readonly stdout?: Writable;
  readonly stderr?: Writable;
  readonly pid?: number;
  readonly preloadModules?: () => Promise<void>;
  readonly chdir?: (cwd: string) => void;
  readonly exit?: (code: number) => never;
  readonly onSignal?: (
    signal: NodeJS.Signals,
    handler: () => void,
  ) => () => void;
  readonly resetProfiler?: () => void;
}

function tokensMatchConstantTime(expected: string, actual: string): boolean {
  const expectedBuf = Buffer.from(expected, 'utf8');
  const actualBuf = Buffer.from(actual, 'utf8');
  if (expectedBuf.length === 0 || expectedBuf.length !== actualBuf.length) {
    return false;
  }
  return timingSafeEqual(expectedBuf, actualBuf);
}

function defaultPreloadModules(): Promise<void> {
  return Promise.all([
    import('../core/initializer.js'),
    import('./acpAgent.js'),
  ]).then(() => undefined);
}

function defaultRegisterSignal(
  signal: NodeJS.Signals,
  handler: () => void,
): () => void {
  process.on(signal, handler);
  return () => {
    process.removeListener(signal, handler);
  };
}

function readStandbyBindLine(
  stdin: Readable,
  maxBytes: number,
): Promise<
  { kind: 'line'; line: string } | { kind: 'eof' } | { kind: 'oversized' }
> {
  return new Promise((resolve) => {
    let settled = false;
    let chunks: Buffer[] = [];
    let totalBytes = 0;

    const cleanup = () => {
      stdin.removeListener('readable', onReadable);
      stdin.removeListener('end', onEof);
      stdin.removeListener('close', onEof);
      stdin.removeListener('error', onEof);
    };

    const finish = (
      result:
        | { kind: 'line'; line: string }
        | { kind: 'eof' }
        | { kind: 'oversized' },
    ) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const onReadable = () => {
      while (!settled) {
        const raw = stdin.read() as Buffer | string | null;
        if (raw === null) return;
        const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw, 'utf8');
        const nlIndex = buf.indexOf(0x0a);
        if (nlIndex !== -1) {
          const beforeNl = buf.subarray(0, nlIndex);
          const afterNl = buf.subarray(nlIndex + 1);
          totalBytes += beforeNl.length;
          if (totalBytes > maxBytes) {
            finish({ kind: 'oversized' });
            return;
          }
          chunks.push(beforeNl);
          const line = Buffer.concat(chunks)
            .toString('utf8')
            .replace(/\r$/, '');
          chunks = [];
          // Detach listeners before unshifting any bytes meant for ACP stdin.
          cleanup();
          stdin.pause();
          if (afterNl.length > 0) {
            stdin.unshift(afterNl);
          }
          settled = true;
          resolve({ kind: 'line', line });
          return;
        }
        totalBytes += buf.length;
        if (totalBytes > maxBytes) {
          finish({ kind: 'oversized' });
          return;
        }
        chunks.push(buf);
      }
    };

    const onEof = () => {
      finish({ kind: 'eof' });
    };

    stdin.on('readable', onReadable);
    stdin.on('end', onEof);
    stdin.on('close', onEof);
    stdin.on('error', onEof);
    onReadable();
  });
}

function writeLine(stream: Writable, payload: Record<string, unknown>): void {
  stream.write(`${JSON.stringify(payload)}\n`);
}

/**
 * When spawned by `StandbyChannelPool`, parks this ACP child after pre-loading
 * heavy workspace-independent modules and before any workspace settings, env
 * files, hooks, skills, or MCP servers are read.
 *
 * Returns `undefined` when not launched in standby mode.
 */
export async function maybeAwaitAcpStandbyBind(
  deps: AcpStandbyHandoffDeps = {},
): Promise<AcpStandbyBindResult | undefined> {
  const env = deps.env ?? process.env;
  const argv = deps.argv ?? process.argv;
  const rawToken = env[PRIVATE_ACP_STANDBY_TOKEN_ENV];
  delete env[PRIVATE_ACP_STANDBY_TOKEN_ENV];

  const isAcpArg =
    argv.includes('--acp') || argv.includes('--experimental-acp');
  if (
    typeof rawToken !== 'string' ||
    rawToken.length === 0 ||
    !isAcpArg ||
    argv.includes('--bare')
  ) {
    return undefined;
  }

  const stdin = deps.stdin ?? process.stdin;
  const stdout = deps.stdout ?? process.stdout;
  const pid = deps.pid ?? process.pid;
  const preloadModules = deps.preloadModules ?? defaultPreloadModules;
  const chdir = deps.chdir ?? ((cwd: string) => process.chdir(cwd));
  const exit = deps.exit ?? ((code: number) => process.exit(code));
  const onSignal = deps.onSignal ?? defaultRegisterSignal;
  const resetProfiler =
    deps.resetProfiler ?? resetAcpStartupProfilerForStandbyClaim;

  const cleanExitOnSignal = () => {
    exit(0);
  };
  const detachTerm = onSignal('SIGTERM', cleanExitOnSignal);
  const detachInt = onSignal('SIGINT', cleanExitOnSignal);
  const detachSignals = () => {
    detachTerm();
    detachInt();
  };

  try {
    await preloadModules();
  } catch (error) {
    // The daemon forwards this child's stderr; without a line here the parent
    // can only report "exited before control line" and retries the same
    // doomed preload on backoff with the real cause discarded.
    (deps.stderr ?? process.stderr).write(
      `qwen acp standby: module preload failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
    );
    detachSignals();
    return exit(1);
  }

  writeLine(stdout, { [ACP_STANDBY_READY_MARKER]: 1, pid });

  const frame = await readStandbyBindLine(
    stdin,
    ACP_STANDBY_MAX_CONTROL_LINE_BYTES,
  );
  if (frame.kind === 'eof') {
    detachSignals();
    return exit(0);
  }
  if (frame.kind === 'oversized') {
    writeLine(stdout, {
      [ACP_STANDBY_BOUND_MARKER]: 0,
      error: 'oversized_bind',
    });
    detachSignals();
    return exit(1);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(frame.line);
  } catch {
    writeLine(stdout, {
      [ACP_STANDBY_BOUND_MARKER]: 0,
      error: 'malformed_bind',
    });
    detachSignals();
    return exit(1);
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    writeLine(stdout, {
      [ACP_STANDBY_BOUND_MARKER]: 0,
      error: 'malformed_bind',
    });
    detachSignals();
    return exit(1);
  }

  const record = parsed as Record<string, unknown>;
  const token = record['token'];
  const cwd = record['cwd'];
  if (
    record[ACP_STANDBY_BIND_MARKER] !== 1 ||
    typeof token !== 'string' ||
    !tokensMatchConstantTime(rawToken, token) ||
    typeof cwd !== 'string' ||
    cwd.length === 0
  ) {
    writeLine(stdout, {
      [ACP_STANDBY_BOUND_MARKER]: 0,
      error: 'unauthorized_bind',
    });
    detachSignals();
    return exit(1);
  }

  try {
    chdir(cwd);
  } catch {
    writeLine(stdout, {
      [ACP_STANDBY_BOUND_MARKER]: 0,
      error: 'chdir_failed',
    });
    detachSignals();
    return exit(1);
  }

  detachSignals();
  resetProfiler();
  writeLine(stdout, { [ACP_STANDBY_BOUND_MARKER]: 1 });

  const privateParentCapability =
    typeof record['privateParentCapability'] === 'string' &&
    record['privateParentCapability'].length > 0
      ? record['privateParentCapability']
      : undefined;
  const conversationsRuntime = record['conversationsRuntime'] === true;
  const externalToolGuard =
    record['externalToolGuard'] === EXTERNAL_TOOL_GUARD_REQUIRED_VALUE
      ? EXTERNAL_TOOL_GUARD_REQUIRED_VALUE
      : undefined;
  const externalToolGuardProvider =
    record['externalToolGuardProvider'] ===
    EXTERNAL_TOOL_GUARD_PROVIDER_ATTACHED_VALUE
      ? EXTERNAL_TOOL_GUARD_PROVIDER_ATTACHED_VALUE
      : undefined;

  return {
    ...(privateParentCapability !== undefined
      ? { privateParentCapability }
      : {}),
    conversationsRuntime,
    ...(externalToolGuard ? { externalToolGuard } : {}),
    ...(externalToolGuardProvider ? { externalToolGuardProvider } : {}),
  };
}
