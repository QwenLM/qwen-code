/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomBytes } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { logger } from '../utils/logger.js';
import { getCliNodeExecutable } from '../utils/nodeRuntime.js';
import {
  DEFAULT_MAX_STDERR_BYTES,
  StderrBuffer,
  sanitizeAndRedactStderr,
} from '../utils/stderrBuffer.js';

export interface QwenDaemonRuntime {
  baseUrl: string;
  token: string;
}

export interface QwenDaemonExitInfo {
  code: number | null;
  signal: NodeJS.Signals | null;
  stderr: string;
}

export interface QwenDaemonListenerHandle {
  dispose(): void;
}

export class QwenDaemonStartupError extends Error {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stderr: string;

  constructor(
    message: string,
    details: {
      code?: number | null;
      signal?: NodeJS.Signals | null;
      stderr?: string;
    } = {},
  ) {
    super(message);
    this.name = 'QwenDaemonStartupError';
    this.code = details.code ?? null;
    this.signal = details.signal ?? null;
    this.stderr = details.stderr ?? '';
  }
}

const STARTUP_TIMEOUT_MS = 30_000;
const STDERR_DRAIN_GRACE_MS = 100;
const LISTENING_URL = /qwen serve listening on (http:\/\/[^\s]+)/;

export class QwenDaemonProcess {
  private child: ChildProcess | null = null;
  private runtime: QwenDaemonRuntime | null = null;
  private startup: Promise<QwenDaemonRuntime> | null = null;
  private detachStderrListener: (() => void) | null = null;
  private disposeGeneration = 0;
  /** Workspace the live daemon was bound to via `serve --workspace`. */
  private boundWorkspaceCwd: string | null = null;
  /** Notified when the live daemon exits after a successful start. */
  private exitListeners = new Set<(info: QwenDaemonExitInfo) => void>();
  /**
   * Notified when the live daemon is replaced by a workspace switch, so
   * hosts still bound to the old runtime can surface the failure instead of
   * hanging against a dead port.
   */
  private supersededListeners = new Set<() => void>();

  addExitListener(
    listener: (info: QwenDaemonExitInfo) => void,
  ): QwenDaemonListenerHandle {
    this.exitListeners.add(listener);
    return { dispose: () => this.exitListeners.delete(listener) };
  }

  addSupersededListener(listener: () => void): QwenDaemonListenerHandle {
    this.supersededListeners.add(listener);
    return { dispose: () => this.supersededListeners.delete(listener) };
  }

  start(
    cliEntryPath: string,
    workspaceCwd: string,
  ): Promise<QwenDaemonRuntime> {
    // A daemon is bound to one workspace at spawn. Reusing it for a different
    // root — which a multi-root window hits as soon as a second chat opens
    // against another folder — would silently scope every session, history
    // page, and prompt to the first root instead.
    if (
      this.boundWorkspaceCwd !== null &&
      this.boundWorkspaceCwd !== workspaceCwd
    ) {
      this.resetChildState();
      for (const listener of [...this.supersededListeners]) listener();
    }
    if (
      this.runtime &&
      this.child &&
      this.child.exitCode === null &&
      this.boundWorkspaceCwd === workspaceCwd
    ) {
      return Promise.resolve(this.runtime);
    }
    if (this.startup) return this.startup;
    this.boundWorkspaceCwd = workspaceCwd;
    const childGeneration = this.disposeGeneration;

    const token = randomBytes(32).toString('hex');
    this.startup = new Promise<QwenDaemonRuntime>((resolve, reject) => {
      const child = spawn(
        getCliNodeExecutable(workspaceCwd),
        [
          cliEntryPath,
          'serve',
          '--hostname',
          '127.0.0.1',
          '--port',
          '0',
          '--workspace',
          workspaceCwd,
          '--no-web',
          '--require-auth',
          '--allow-origin',
          '*',
        ],
        {
          cwd: workspaceCwd,
          env: {
            ...process.env,
            ELECTRON_RUN_AS_NODE: '1',
            QWEN_CODE_SCRUB_ELECTRON_RUN_AS_NODE: '1',
            QWEN_SERVER_TOKEN: token,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      this.child = child;

      let settled = false;
      let stdoutOutput = '';
      const stderrBuffer = new StderrBuffer();
      const stderrLogDecoder = new StringDecoder('utf8');
      let pendingLogLine = '';
      let pendingLogLineTruncated = false;
      let stderrDetached = false;
      const emitStderrLogLine = (rawLine: string) => {
        const text = sanitizeAndRedactStderr(rawLine);
        if (!text) return;
        if (text.toLowerCase().includes('error')) {
          logger.error('[QwenDaemon]', text);
        } else {
          logger.log('[QwenDaemon]', text);
        }
      };
      const flushPendingStderrLog = () => {
        const remainder = stderrLogDecoder.end();
        if (!pendingLogLineTruncated) {
          const combined = pendingLogLine + remainder;
          if (combined.length <= DEFAULT_MAX_STDERR_BYTES) {
            emitStderrLogLine(combined);
          }
        }
        pendingLogLine = '';
        pendingLogLineTruncated = false;
      };
      const onStdout = (chunk: Buffer) => {
        stdoutOutput += chunk.toString();
        const match = LISTENING_URL.exec(stdoutOutput);
        if (match?.[1]) finish(undefined, match[1]);
      };
      const onStderr = (chunk: Buffer) => {
        stderrBuffer.append(chunk);
        const decoded = stderrLogDecoder.write(chunk);
        if (!decoded) return;
        let start = 0;
        while (start < decoded.length) {
          const nl = decoded.indexOf('\n', start);
          if (nl === -1) {
            const tail = decoded.slice(start);
            if (!pendingLogLineTruncated) {
              if (
                pendingLogLine.length + tail.length <=
                DEFAULT_MAX_STDERR_BYTES
              ) {
                pendingLogLine += tail;
              } else {
                pendingLogLine = '';
                pendingLogLineTruncated = true;
              }
            }
            break;
          }
          const segment = decoded.slice(start, nl);
          if (
            !pendingLogLineTruncated &&
            pendingLogLine.length + segment.length <= DEFAULT_MAX_STDERR_BYTES
          ) {
            emitStderrLogLine(pendingLogLine + segment);
          }
          pendingLogLine = '';
          pendingLogLineTruncated = false;
          start = nl + 1;
        }
      };
      const detachStderr = () => {
        if (stderrDetached) return;
        stderrDetached = true;
        child.stderr?.removeListener('data', onStderr);
        flushPendingStderrLog();
        if (this.detachStderrListener === detachStderr) {
          this.detachStderrListener = null;
        }
      };
      this.detachStderrListener = detachStderr;

      const waitForStderrDrain = (done: () => void) => {
        const stderrStream = child.stderr as
          | (NodeJS.ReadableStream & {
              readableEnded?: boolean;
              once?: (event: string, listener: () => void) => unknown;
              removeListener?: (event: string, listener: () => void) => unknown;
            })
          | null
          | undefined;
        if (
          !stderrStream ||
          stderrStream.readableEnded !== false ||
          typeof stderrStream.once !== 'function'
        ) {
          done();
          return;
        }
        let drained = false;
        const complete = () => {
          if (drained) return;
          drained = true;
          clearTimeout(drainTimer);
          stderrStream.removeListener?.('end', complete);
          stderrStream.removeListener?.('close', complete);
          done();
        };
        const drainTimer = setTimeout(complete, STDERR_DRAIN_GRACE_MS);
        stderrStream.once('end', complete);
        stderrStream.once('close', complete);
      };

      const finish = (error?: Error, baseUrl?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        // Stop buffering stdout once the listening URL has settled; stderr
        // stays attached with a 4KB bounded ring buffer so runtime crashes
        // still report their cause without unbounded memory growth.
        child.stdout?.removeListener('data', onStdout);
        stdoutOutput = '';
        // `dispose()` clears the shared fields, so an attempt that was already
        // replaced (a workspace switch kills the old child while it is still
        // starting) must not run it — that would tear down its successor.
        if (this.child !== child) {
          detachStderr();
          child.kill();
          reject(
            error ?? new Error('Qwen daemon was superseded during startup'),
          );
          return;
        }
        this.startup = null;
        if (error || !baseUrl) {
          this.resetChildState();
          reject(error ?? new Error('Qwen daemon did not report its URL'));
          return;
        }
        this.runtime = { baseUrl, token };
        resolve(this.runtime);
      };

      const timeout = setTimeout(
        () =>
          finish(
            new QwenDaemonStartupError('Timed out starting Qwen daemon', {
              stderr: stderrBuffer.toString(),
            }),
          ),
        STARTUP_TIMEOUT_MS,
      );

      child.stdout?.on('data', onStdout);
      child.stderr?.on('data', onStderr);
      child.once('error', (error) => finish(error));
      child.once('exit', (code, signal) => {
        if (settled) {
          // Died after a successful start. Retract the runtime so the next
          // start() respawns instead of handing out a dead base URL, and
          // report the exit — but only while this child is still the live
          // one. A superseded child (a workspace switch kills it) and a
          // dispose() kill both still fire exit; reporting those would show
          // a crash banner for a healthy replacement daemon or a panel that
          // is tearing down on purpose.
          if (this.child !== child) {
            detachStderr();
            return;
          }
          this.child = null;
          this.runtime = null;
          this.boundWorkspaceCwd = null;
          const listenersAtExit = new Set(this.exitListeners);
          waitForStderrDrain(() => {
            const stderr = stderrBuffer.toString();
            detachStderr();
            if (this.disposeGeneration !== childGeneration) {
              return;
            }
            for (const listener of listenersAtExit) {
              if (this.exitListeners.has(listener)) {
                listener({ code, signal, stderr });
              }
            }
          });
          return;
        }
        clearTimeout(timeout);
        // Stop matching LISTENING_URL once the child has exited so a late
        // stdout chunk draining before stderr ends cannot resolve start() with
        // a dead process.
        child.stdout?.removeListener('data', onStdout);
        stdoutOutput = '';
        if (this.child !== child) {
          finish(new Error('Qwen daemon was superseded during startup'));
          return;
        }
        waitForStderrDrain(() => {
          finish(
            new QwenDaemonStartupError(
              `Qwen daemon exited before startup (code=${String(code)}, signal=${String(signal)})`,
              {
                code,
                signal,
                stderr: stderrBuffer.toString(),
              },
            ),
          );
        });
      });
    });
    return this.startup;
  }

  private resetChildState(): void {
    this.detachStderrListener?.();
    this.detachStderrListener = null;
    this.child?.kill();
    this.child = null;
    this.runtime = null;
    this.startup = null;
    this.boundWorkspaceCwd = null;
  }

  dispose(): void {
    this.disposeGeneration += 1;
    this.resetChildState();
  }
}
