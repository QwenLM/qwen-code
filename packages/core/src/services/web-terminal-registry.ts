/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import os from 'node:os';
import type { Terminal } from '@xterm/headless';
import { loadPty, type PtyLoadResult } from '../utils/getPty.js';
import { collectPtyProcessTree } from '../utils/pty-process-tree.js';
import { getErrorMessage } from '../utils/errors.js';
import {
  DEFAULT_WRITE_QUEUE_BYTES,
  getPtyBudgetStats,
  processPtyBudget,
} from '../utils/bun-pty.js';
import {
  createDebugLogger,
  isDebugLogFileEnabled,
} from '../utils/debugLogger.js';
import { loadXtermHeadless } from '../utils/load-xterm-headless.js';
import {
  getPtyInputQueueBytes,
  PTY_INPUT_QUEUE_FIELDS,
  type PtyInputQueueBytes,
  type PtyInputQueueInternals,
} from './pty-input-queue.js';
import {
  disposeConoutWorker,
  noteConPtyHostReleased,
  releaseConPtyHost,
} from './conpty-host.js';
import {
  resolveSessionExecutionPolicy,
  wrapCommandWithExecutionPolicy,
  type CommandExecutionPolicy,
} from './shell-execution-policy.js';

/**
 * Minimal PTY surface used by the web terminal registry. Backed by node-pty.
 */
export interface WebTerminalPty {
  readonly pid: number;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(): void;
  /**
   * Release node-pty's Windows conout worker without signalling the shell pid.
   * Used after the shell has exited, where `kill()` would reach a possibly
   * recycled pid, and on the live-release path where a deferred `kill()` would
   * otherwise strand the worker. When the kill is still deferred (the shell
   * has not emitted its first output byte) it disposes only the worker, leaving
   * the native ConPTY close to the queued `kill()` — see `disposeConoutWorker`
   * and `releaseConPtyHost`. No-op off Windows. See #11303.
   */
  releaseHost?(): void;
}

export interface WebTerminalSnapshot {
  output: string;
  exited: boolean;
  exitCode?: number;
  workspaceCwd: string;
  handlesPrimaryDa?: boolean;
  /**
   * Set when the PTY backend terminated the session itself — a resource
   * budget was exhausted (bounded write queue). The failure is
   * the terminal state; `exitCode` is deliberately absent because no native
   * exit status belongs to it.
   */
  failed?: boolean;
  failureMessage?: string;
}

export interface CreateWebTerminalOptions {
  terminalId?: string;
  workspaceCwd: string;
  /** Trusted session/workspace root used to anchor executionPolicy subdirs. */
  sessionRoot?: string;
  env?: Readonly<NodeJS.ProcessEnv>;
  command?: { file: string; args: string[] };
  executionPolicy?: CommandExecutionPolicy;
}

export interface CreateWebTerminalResult {
  terminalId: string;
}

export type WebTerminalWriteResult = 'written' | 'backpressure' | 'unavailable';

/** Upper bound on replayed scrollback per PTY session (roughly 4 MB). */
const MAX_BUFFER_CHUNKS = 4000;
const MAX_BUFFER_BYTES = 4 * 1024 * 1024;
const MAX_BUFFERED_INPUT_BYTES = 256 * 1024;
const MAX_INPUT_FRAME_BYTES = 1024 * 1024;
export const MAX_CONCURRENT_WEB_TERMINALS = 8;
/**
 * The end evidence for a terminal the PTY backend ended by failure. The
 * backend has already torn the process tree down, so the terminal is
 * definitively gone; this registry-defined code lets the hold settle instead
 * of wedging on an unprovable end. It is not a claimed process exit status.
 */
export const WEB_TERMINAL_FAILURE_EXIT_CODE = 1;
/** Reclaim a PTY session after this long with no connected listener. */
const IDLE_RECLAIM_MS = 15 * 60 * 1000;

interface PtySession {
  pty: WebTerminalPty;
  workspaceCwd: string;
  buffer: string[];
  bufferBytes: number;
  measureBufferedInputBytes(): PtyInputQueueBytes;
  maxInputQueueBytes?: number;
  exited: boolean;
  exitCode?: number;
  /** Set once the PTY backend terminated this session on a resource limit. */
  failure?: { message: string };
  outputListeners: Set<(data: string) => void>;
  exitListeners: Set<(e: { exitCode: number; signal?: number }) => void>;
  failureListeners: Set<(message: string) => void>;
  reclaimTimer?: ReturnType<typeof setTimeout>;
  dataDisposable?: { dispose(): void };
  exitDisposable?: { dispose(): void };
  errorDisposable?: { dispose(): void };
  queryTerminal?: Terminal;
  queryReplyDisposable?: { dispose(): void };
  /**
   * Set once the PTY-side resources above have been freed. The exit-time
   * release frees them while the session stays in the map for scrollback
   * replay, so a later `release()` — tab close, workspace drain, `dispose()`,
   * idle reclaim — must not free them a second time. See #11353.
   */
  ptyResourcesReleased: boolean;
}

interface SpawnedWebTerminalPty extends WebTerminalPty, PtyInputQueueInternals {
  write(data: string | Buffer): void;
  _isReady?: boolean;
  onData(callback: (data: string) => void): { dispose(): void } | undefined;
  onExit(
    callback: (e: { exitCode: number; signal?: number }) => void,
  ): { dispose(): void } | undefined;
  /**
   * EventEmitter surface; used for structured PTY resource failures. The
   * return value is backend-specific — node-pty's Terminal proxies the
   * listener to its master socket and returns undefined, an EventEmitter
   * returns the emitter itself — so it is NOT a Disposable contract; see
   * subscribeToPtyError.
   */
  on?(event: 'error', listener: (err: Error) => void): unknown;
  off?(event: 'error', listener: (err: Error) => void): unknown;
  removeListener?(event: 'error', listener: (err: Error) => void): unknown;
}

const debugLogger = createDebugLogger('WEB_TERMINAL_REGISTRY');

const getPtyLimitMessage = (err: unknown): string | undefined => {
  const code = (err as { code?: unknown }).code;
  if (code !== 'QWEN_PTY_WRITE_LIMIT') return undefined;
  return err instanceof Error ? err.message : String(err);
};

const getPtyAdmissionMessage = (err: unknown): string | undefined => {
  const failure = err as {
    code?: unknown;
    limitKind?: unknown;
    limit?: unknown;
  } | null;
  if (failure?.code !== 'QWEN_PTY_ACTIVE_LIMIT') return undefined;
  const details = [
    failure.code,
    typeof failure.limitKind === 'string' ? failure.limitKind : undefined,
    typeof failure.limit === 'number' ? `limit ${failure.limit}` : undefined,
  ]
    .filter((detail) => detail !== undefined)
    .join(', ');
  return `PTY capacity limit reached (${details}): ${getErrorMessage(err)}`;
};

/**
 * Subscribe to a PTY's `error` event and return a real Disposable. The two
 * backends disagree on what `on` hands back (see SpawnedWebTerminalPty.on), so
 * the return value must never be stored as the Disposable — an EventEmitter
 * returns the emitter itself, and calling `.dispose()` on it during release
 * crashes the host with a TypeError. A backend that does return a Disposable
 * is honored as-is; otherwise detachment goes through `off`/`removeListener`,
 * and a backend with neither leaves the subscription undisposed (the
 * pre-existing Node behavior).
 */
function subscribeToPtyError(
  pty: SpawnedWebTerminalPty,
  listener: (err: Error) => void,
): { dispose(): void } | undefined {
  if (typeof pty.on !== 'function') return undefined;
  const returned: unknown = pty.on('error', listener);
  if (
    returned !== null &&
    typeof returned === 'object' &&
    typeof (returned as { dispose?: unknown }).dispose === 'function'
  ) {
    return returned as { dispose(): void };
  }
  if (typeof pty.off === 'function') {
    const off = pty.off.bind(pty);
    return { dispose: () => off('error', listener) };
  }
  if (typeof pty.removeListener === 'function') {
    const removeListener = pty.removeListener.bind(pty);
    return { dispose: () => removeListener('error', listener) };
  }
  return undefined;
}

function killPtyTree(pty: WebTerminalPty): void {
  if (process.platform === 'win32') {
    const taskkill = `${process.env['SystemRoot'] || 'C:\\Windows'}\\System32\\taskkill.exe`;
    try {
      spawnSync(taskkill, ['/f', '/t', '/pid', String(pty.pid)], {
        windowsHide: true,
      });
    } catch {
      // Fall through to the node-pty host cleanup.
    }
  } else {
    if (pty.pid > 1) {
      for (const pid of collectPtyProcessTree(pty.pid).pids.reverse()) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // Process already exited.
        }
      }
      try {
        process.kill(-pty.pid, 'SIGKILL');
      } catch {
        // Fall through when the process group has already exited.
      }
    }
  }
  try {
    pty.kill();
  } catch {
    // Already gone.
  }
}

export function resolveWebTerminalShell(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): { file: string; args: string[] } {
  return platform === 'win32'
    ? { file: env['COMSPEC'] ?? 'cmd.exe', args: [] }
    : { file: env['SHELL'] ?? '/bin/sh', args: [] };
}

/**
 * Long-lived interactive PTY sessions keyed by `terminalId` for the browser
 * terminal WebSocket route.
 */
export class WebTerminalRegistry {
  private readonly sessions = new Map<string, PtySession>();
  private readonly creating = new Map<string, string>();
  private readonly cancelledCreations = new Set<string>();
  // Terminals this registry released while live. A released terminal and a
  // failed spawn both leave no session, but only the former has a proven
  // release receipt; the distinction keeps a failed spawn from being reported
  // as a clean exit.
  private readonly released = new Set<string>();
  // Creations that ended without a session and were not released (a failed
  // load/spawn). They carry a failure end receipt so the hold settles instead
  // of answering unknown forever — but never the clean release code.
  private readonly failedCreations = new Set<string>();
  private disposed = false;

  private readonly nextId = (() => {
    let counter = 0;
    return () => `web-term-${Date.now()}-${++counter}`;
  })();

  async create(
    options: CreateWebTerminalOptions,
  ): Promise<CreateWebTerminalResult | { error: string; retryable?: boolean }> {
    if (this.disposed) return { error: 'Web terminal registry disposed' };
    const terminalId = options.terminalId ?? this.nextId();
    if (this.sessions.has(terminalId)) {
      return { error: `Web terminal ${terminalId} already exists` };
    }
    if (this.creating.has(terminalId)) {
      return {
        error: `Web terminal ${terminalId} is being created`,
        retryable: true,
      };
    }
    const liveSessions = [...this.sessions.values()].filter(
      (session) => !session.exited && !session.failure,
    ).length;
    if (liveSessions + this.creating.size >= MAX_CONCURRENT_WEB_TERMINALS) {
      return { error: 'Web terminal limit reached', retryable: true };
    }
    this.creating.set(terminalId, options.workspaceCwd);
    // A new lifecycle revokes any stale release receipt for this id: the Web
    // Shell reuses one terminal id across panel reopenings, so an id released
    // once must not keep certifying a later failed re-spawn as a proven exit.
    // Clear only at creation admission — control() still needs the receipt of
    // an already-released terminal until it consumes it.
    this.released.delete(terminalId);
    this.failedCreations.delete(terminalId);
    let ptyLoad: PtyLoadResult;
    try {
      ptyLoad = await loadPty();
    } catch (error) {
      this.finishCreating(terminalId);
      return {
        error: `PTY not available: PTY support failed to load on ${os.platform()}/${os.arch()}: ${getErrorMessage(error)}`,
      };
    }
    if (this.cancelledCreations.has(terminalId)) {
      this.finishCreating(terminalId);
      return { error: 'Web terminal creation cancelled' };
    }
    if (this.disposed) {
      this.finishCreating(terminalId);
      return { error: 'Web terminal registry disposed' };
    }
    if (!ptyLoad.impl) {
      this.finishCreating(terminalId);
      // loadPty() reports an absent backend and an unloadable one (a prebuild
      // that fails to dlopen) the same way, so name the cause that same call
      // recorded instead of claiming no module was found.
      const loadError = ptyLoad.loadError;
      return {
        error: `PTY not available: no loadable PTY backend (@lydell/node-pty or node-pty) for ${os.platform()}/${os.arch()}${loadError ? `: ${loadError}` : ''}`,
      };
    }
    const ptyImpl = ptyLoad.impl;

    const env = { ...(options.env ?? process.env) };
    const { file, args } =
      options.command ?? resolveWebTerminalShell(process.platform, env);
    delete env['NO_COLOR'];
    delete env['FORCE_COLOR'];
    delete env['npm_config_prefix'];
    const useBundledConpty = os.platform() === 'win32';
    // PowerShell can probe primary DA before a browser attaches. The bundled
    // backend needs a server answer; renderer-dependent queries stay client-owned.
    let queryTerminal: Terminal | undefined;
    if (useBundledConpty) {
      // `loadXtermHeadless` is a suspension point AFTER the getPty() re-checks
      // above: a release()/releaseWorkspace()/dispose() landing during it must
      // cancel the spawn here, or create() would leak a PTY the caller already
      // gave up on. The rejection arm is folded into the same re-check — no
      // responder is still a valid terminal, but a cancelled one is not.
      const headlessModule = await loadXtermHeadless().catch(() => undefined);
      if (this.cancelledCreations.has(terminalId)) {
        this.finishCreating(terminalId);
        return { error: 'Web terminal creation cancelled' };
      }
      if (this.disposed) {
        this.finishCreating(terminalId);
        return { error: 'Web terminal registry disposed' };
      }
      if (headlessModule) {
        queryTerminal = new headlessModule.Terminal({
          allowProposedApi: true,
          cols: 80,
          rows: 24,
          scrollback: 0,
          logLevel: 'off',
        });
      }
      // Without headless, the browser answers live DA; startup may time out.
    }
    let spawned: SpawnedWebTerminalPty;
    let proc: WebTerminalPty;
    let queryReplyDisposable: { dispose(): void } | undefined;
    const sessionRef: { current?: PtySession } = {};
    const earlyOutput: string[] = [];
    let earlyExit: { exitCode: number; signal?: number } | undefined;
    let earlyFailure: string | undefined;
    const handleFailure = (message: string) => {
      const session = sessionRef.current;
      if (!session) {
        earlyFailure = message;
        return;
      }
      if (session.failure) return;
      session.failure = { message };
      // Failure remains exclusive even if a real exit was observed first.
      session.exited = false;
      delete session.exitCode;
      // Logical failure stops further I/O. Release the session's resources
      // without signalling a pid whose native exit may already be recorded.
      setImmediate(() => this.releasePtyResources(session));
      for (const listener of [...session.failureListeners]) {
        try {
          listener(message);
        } catch {
          // One disconnected client must not suppress other clients' failure
          // notifications or the already scheduled resource release.
        }
      }
    };
    const handleData = (data: string) => {
      const session = sessionRef.current;
      if (!session) {
        earlyOutput.push(data);
        return;
      }
      if (queryTerminal) {
        try {
          queryTerminal.write(data);
        } catch {
          // Terminal disposed mid-stream (release raced a trailing chunk).
        }
      }
      let buffered = data;
      if (Buffer.byteLength(buffered) > MAX_BUFFER_BYTES) {
        buffered = Buffer.from(buffered)
          .subarray(-MAX_BUFFER_BYTES)
          .toString('utf8');
        while (Buffer.byteLength(buffered) > MAX_BUFFER_BYTES)
          buffered = buffered.slice(1);
        session.buffer = [];
        session.bufferBytes = 0;
      }
      session.buffer.push(buffered);
      session.bufferBytes += Buffer.byteLength(buffered);
      while (
        session.buffer.length > MAX_BUFFER_CHUNKS ||
        session.bufferBytes > MAX_BUFFER_BYTES
      ) {
        const dropped = session.buffer.shift();
        if (dropped !== undefined) {
          session.bufferBytes -= Buffer.byteLength(dropped);
        }
      }
      for (const listener of session.outputListeners) listener(buffered);
    };
    const handleExit = (e: { exitCode: number; signal?: number }) => {
      const session = sessionRef.current;
      if (!session) {
        earlyExit = e;
        return;
      }
      // `failed` is the exclusive terminal state: a native exit that races
      // a resource failure (the backend's parked-exit path) must not also
      // latch `exited`, or a snapshot would report both.
      if (session.failure) return;
      session.exited = true;
      session.exitCode = e.exitCode;
      for (const listener of [...session.exitListeners]) listener(e);
      // Nothing needs the PTY once the shell is gone: write() and resize()
      // already short-circuit on `exited`, and readSnapshot() replays the
      // JS-side `buffer`, not the console. Waiting for release() instead left
      // every exited web terminal holding node-pty's conout worker — and, on
      // the inbox ConPTY backend, its conhost.exe (microsoft/node-pty#965);
      // the bundled backend this registry now spawns with releases its host
      // reference at spawn, so the conhost half survives only on the inbox
      // retry fallback — for up to IDLE_RECLAIM_MS, because the
      // route keeps the session alive for scrollback and the client treats the
      // 4000 close as non-retryable, so only a tab close releases it. Exited
      // sessions also do not count against the admission cap, so accumulation
      // inside that window was unbounded. See #11303 / #11353.
      //
      // Deferred one turn rather than run inline: onExit can arrive slightly
      // before late PTY data is processed, the same race shellExecutionService
      // drains before finalizing. setImmediate runs after the poll-phase
      // callbacks already queued this tick, so trailing output still reaches
      // `buffer` before the data listener is detached. handleData is fully
      // synchronous, so one turn is enough — there is no chain to flush.
      setImmediate(() => this.releasePtyResources(session));
    };
    let dataDisposable: { dispose(): void } | undefined;
    let exitDisposable: { dispose(): void } | undefined;
    let deferredInputBytes = 0;
    let warnedInputQueue = false;
    let warnedInputQueueOnStderr = false;
    let errorDisposable: { dispose(): void } | undefined;
    const spawnPty = (useBundled: boolean) => {
      const terminalEnv = {
        ...env,
        TERM: 'xterm-256color',
        COLORTERM: 'truecolor',
        CLICOLOR: '1',
        PROMPT_EOL_MARK: '',
      };
      const effectivePolicy = resolveSessionExecutionPolicy(
        options.executionPolicy,
        options.sessionRoot ?? options.workspaceCwd,
      );
      const wrapped = wrapCommandWithExecutionPolicy(
        {
          executable: file,
          args,
          cwd: options.workspaceCwd,
          env: terminalEnv,
        },
        effectivePolicy,
      );
      return ptyImpl.module.spawn(wrapped.executable, wrapped.args, {
        name: 'xterm-256color',
        cols: 80,
        rows: 24,
        cwd: options.workspaceCwd,
        env: wrapped.env,
        // Windows: with the inbox ConPTY backend a natural shell exit orphans
        // the `conhost.exe --headless` it spawned (microsoft/node-pty#965);
        // the bundled backend releases its host reference right after spawn.
        // Mirrors the #11497 shell path. Off Windows the option is inert:
        // `useConptyDll` appears nowhere in the POSIX prebuilds.
        useConptyDll: useBundled,
      });
    };
    try {
      try {
        spawned = spawnPty(useBundledConpty) as SpawnedWebTerminalPty;
      } catch (firstError) {
        // The bundled backend adds a synchronous throw point: its conpty.dll
        // missing or unloadable. A web terminal has no child_process
        // fallback, so retry once on the inbox backend — the pre-fix leaking
        // behavior beats a terminal that cannot start at all. A failed spawn
        // produced no child process, so the retry cannot double-spawn (the
        // `ptySpawned` argument from #11497).
        if (
          !useBundledConpty ||
          getPtyAdmissionMessage(firstError) !== undefined
        )
          throw firstError;
        spawned = spawnPty(false) as SpawnedWebTerminalPty;
      }
      dataDisposable = spawned.onData(handleData);
      exitDisposable = spawned.onExit(handleExit);
      errorDisposable = subscribeToPtyError(spawned, (err: Error) => {
        const message = getPtyLimitMessage(err);
        if (message !== undefined) {
          handleFailure(message);
          return;
        }
        const code = (err as { code?: unknown }).code;
        // EIO/EAGAIN on a dead child is the expected teardown race node-pty
        // deliberately swallows; the session converges through the exit path.
        if (code === 'EIO' || code === 'EAGAIN') return;
        // Anything else must not escape this emit either: a throw here leaves
        // the backend's fs callback as an uncaught exception and kills the
        // whole serve daemon. Route it to the diagnostic sink — the same
        // fallback the backend itself uses when nobody listens.
        debugLogger.warn(`web terminal pty error: ${getErrorMessage(err)}`);
      });
      proc = {
        pid: spawned.pid,
        write: (data) => {
          const deferred = spawned._isReady === false;
          spawned.write(Buffer.from(data));
          if (deferred) deferredInputBytes += Buffer.byteLength(data);
        },
        resize: (cols, rows) => spawned.resize(cols, rows),
        kill: () => {
          spawned.kill();
          // Mirror the cancel path (shellExecutionService.performCancelKill):
          // node-pty's WindowsTerminal.kill() defers its whole teardown while
          // `_isReady` is false, so note the close only when kill() really ran.
          // release() then disposes the worker a deferred kill left behind,
          // without double-closing a pseudo-console kill() already closed.
          if (spawned._isReady !== false) {
            noteConPtyHostReleased(spawned);
          }
        },
        releaseHost: () => {
          // Branches on `_isReady` alone, and release() reaches it from BOTH
          // arms — the live one and the already-exited one — with a different
          // reason on each.
          //
          // LIVE: node-pty's WindowsTerminal.kill() defers its whole teardown
          // while `_isReady` is false, so killPtyTree has just queued a kill()
          // in `_deferreds`. That queued teardown runs the native
          // ClosePseudoConsole when it fires, so closing the pseudo-console
          // here would double-close the same HPCON. Dispose only the conout
          // worker now — the one resource a deferred kill can strand, and an
          // idempotent one — and leave the native close to the queued kill().
          //
          // EXITED: no kill() ran and nothing is queued, because release() only
          // calls killPtyTree on the live arm. The native exit-watcher has
          // already erased the baton, so a native close here would no-op rather
          // than double-close; the conout worker is still the one resource
          // node-pty never releases on a natural exit, and this branch frees
          // it. Same outcome releaseConPtyHost would have had on that arm,
          // reached for a different reason.
          if (spawned._isReady === false) {
            disposeConoutWorker(spawned);
            return;
          }
          releaseConPtyHost(spawned);
        },
      };
      if (queryTerminal) {
        queryReplyDisposable = queryTerminal.onData((reply) => {
          // Only primary DA is independent of the browser's size, modes and theme.
          if (reply !== '\x1b[?1;2c') return;
          try {
            proc.write(reply);
          } catch {
            // A reply racing shell exit finds a dead PTY — drop it.
          }
        });
      }
    } catch (error) {
      queryReplyDisposable?.dispose();
      queryTerminal?.dispose();
      this.finishCreating(terminalId);
      const admissionMessage = getPtyAdmissionMessage(error);
      if (admissionMessage !== undefined) {
        debugLogger.warn(admissionMessage);
        return { error: admissionMessage };
      }
      return { error: 'Failed to spawn shell' };
    }

    const session: PtySession = {
      pty: proc,
      workspaceCwd: options.workspaceCwd,
      buffer: [],
      bufferBytes: 0,
      maxInputQueueBytes:
        ptyImpl.name === 'qwen-bun-pty' ? DEFAULT_WRITE_QUEUE_BYTES : undefined,
      measureBufferedInputBytes: () => {
        if (spawned._isReady === false) return deferredInputBytes;
        deferredInputBytes = 0;
        const bytes = getPtyInputQueueBytes(spawned);
        if (bytes === undefined && !warnedInputQueue) {
          const message = `Web terminal ${JSON.stringify(terminalId)}: cannot inspect ${ptyImpl.name} input queue; expected ${PTY_INPUT_QUEUE_FIELDS.join(', ')}. Input admission is unavailable.`;
          if (isDebugLogFileEnabled() && debugLogger.isEnabled()) {
            warnedInputQueue = true;
            debugLogger.warn(message);
          } else if (!warnedInputQueueOnStderr) {
            // The default serve daemon has no bound debug-log session.
            warnedInputQueueOnStderr = true;
            process.stderr.write(message + '\n');
          }
        }
        return bytes;
      },
      exited: false,
      outputListeners: new Set(),
      exitListeners: new Set(),
      failureListeners: new Set(),
      dataDisposable,
      exitDisposable,
      errorDisposable,
      queryTerminal,
      queryReplyDisposable,
      ptyResourcesReleased: false,
    };
    sessionRef.current = session;
    this.sessions.set(terminalId, session);
    this.finishCreating(terminalId);
    for (const data of earlyOutput) handleData(data);
    if (earlyExit) handleExit(earlyExit);
    if (earlyFailure !== undefined) handleFailure(earlyFailure);
    this.scheduleReclaim(terminalId, session);

    return { terminalId };
  }

  addOutputListener(
    terminalId: string,
    listener: (data: string) => void,
  ): (() => void) | undefined {
    const session = this.sessions.get(terminalId);
    if (!session) return undefined;
    session.outputListeners.add(listener);
    this.clearReclaim(session);
    return () => {
      if (this.sessions.get(terminalId) !== session) return;
      session.outputListeners.delete(listener);
      if (session.outputListeners.size === 0)
        this.scheduleReclaim(terminalId, session);
    };
  }

  addExitListener(
    terminalId: string,
    listener: (e: { exitCode: number; signal?: number }) => void,
  ): (() => void) | undefined {
    const session = this.sessions.get(terminalId);
    if (!session) return undefined;
    session.exitListeners.add(listener);
    return () => session.exitListeners.delete(listener);
  }

  /** Observe a backend-side resource failure (bounded hold / write queue). */
  addFailureListener(
    terminalId: string,
    listener: (message: string) => void,
  ): (() => void) | undefined {
    const session = this.sessions.get(terminalId);
    if (!session) return undefined;
    session.failureListeners.add(listener);
    return () => {
      if (this.sessions.get(terminalId) === session)
        session.failureListeners.delete(listener);
    };
  }

  /**
   * Whether a terminal is mid-creation: admitted by the caller but not yet
   * registered. A missing snapshot during this window is not a proven exit.
   */
  isCreating(terminalId: string): boolean {
    return this.creating.has(terminalId);
  }

  /** Read buffered output and exit state when a browser tab reconnects. */
  readSnapshot(terminalId: string): WebTerminalSnapshot | undefined {
    const session = this.sessions.get(terminalId);
    if (!session) return undefined;
    return {
      output: session.buffer.join(''),
      exited: session.exited,
      workspaceCwd: session.workspaceCwd,
      ...(session.queryTerminal ? { handlesPrimaryDa: true } : {}),
      ...(session.exitCode !== undefined ? { exitCode: session.exitCode } : {}),
      ...(session.failure
        ? { failed: true, failureMessage: session.failure.message }
        : {}),
    };
  }

  /**
   * Read only the lifecycle state, without materializing the scrollback.
   * Admission and maintenance polls need just these booleans; joining the
   * whole replay buffer for them is O(scrollback) per call.
   */
  readState(
    terminalId: string,
  ): { exited: boolean; failed: boolean; exitCode?: number } | undefined {
    const session = this.sessions.get(terminalId);
    if (!session) return undefined;
    if (session.failure) {
      return {
        exited: false,
        failed: true,
        exitCode: WEB_TERMINAL_FAILURE_EXIT_CODE,
      };
    }
    return {
      exited: session.exited,
      failed: false,
      ...(session.exitCode !== undefined ? { exitCode: session.exitCode } : {}),
    };
  }

  /**
   * Whether this registry released the terminal while it was live. A released
   * terminal has a proven release receipt; a failed spawn leaves no session
   * but was never released, so it must not be reported as a clean exit.
   */
  isReleased(terminalId: string): boolean {
    return this.released.has(terminalId);
  }

  /** Whether a creation ended without a session and was not released (a failed
   * load/spawn). It carries a failure end, never the clean release code. */
  isFailedCreation(terminalId: string): boolean {
    return this.failedCreations.has(terminalId);
  }

  /**
   * Drops the release/failed-creation receipts after a one-shot user-shell
   * command releases its terminal, so a later terminal-status read on the
   * reused id does not mistake the command's completion for a terminal exit.
   */
  forgetExitReceipt(terminalId: string): void {
    this.released.delete(terminalId);
    this.failedCreations.delete(terminalId);
  }

  write(terminalId: string, data: string): WebTerminalWriteResult {
    const session = this.sessions.get(terminalId);
    if (!session || session.exited || session.failure) return 'unavailable';
    const bytes = Buffer.byteLength(data);
    const isRecoveryControl =
      data.length === 1 && '\x03\x04\x1a\x1c'.includes(data);
    if (!isRecoveryControl && bytes > MAX_INPUT_FRAME_BYTES) {
      return 'backpressure';
    }
    // Ordinary input leaves one native queue for other PTYs; recovery controls
    // may use that reserve without exceeding the backend process limit.
    if (
      session.maxInputQueueBytes !== undefined &&
      getPtyBudgetStats().writeQueueBytes + bytes >
        processPtyBudget.totalWriteQueueBytes -
          (isRecoveryControl ? 0 : DEFAULT_WRITE_QUEUE_BYTES)
    ) {
      return 'backpressure';
    }
    if (!isRecoveryControl || session.maxInputQueueBytes !== undefined) {
      const bufferedBytes = session.measureBufferedInputBytes();
      if (
        session.maxInputQueueBytes !== undefined &&
        (bytes > session.maxInputQueueBytes ||
          (typeof bufferedBytes === 'number' &&
            bufferedBytes + bytes > session.maxInputQueueBytes))
      ) {
        return 'backpressure';
      }
      if (!isRecoveryControl) {
        if (bufferedBytes === undefined) return 'unavailable';
        if (
          bufferedBytes === 'saturated' ||
          (bufferedBytes !== 0 &&
            bufferedBytes + bytes > MAX_BUFFERED_INPUT_BYTES)
        ) {
          return 'backpressure';
        }
      }
    }
    try {
      session.pty.write(data);
      return 'written';
    } catch {
      return 'unavailable';
    }
  }

  resize(terminalId: string, cols: number, rows: number): boolean {
    const session = this.sessions.get(terminalId);
    if (!session || session.exited || session.failure) return false;
    try {
      session.pty.resize(cols, rows);
      return true;
    } catch {
      return false;
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const terminalId of [...this.sessions.keys()])
      this.release(terminalId);
  }

  release(terminalId: string, workspaceCwd?: string): boolean {
    const creatingWorkspaceCwd = this.creating.get(terminalId);
    if (creatingWorkspaceCwd !== undefined) {
      if (workspaceCwd !== undefined && workspaceCwd !== creatingWorkspaceCwd) {
        return false;
      }
      this.cancelledCreations.add(terminalId);
      return true;
    }
    const session = this.sessions.get(terminalId);
    if (
      !session ||
      (workspaceCwd !== undefined && workspaceCwd !== session.workspaceCwd)
    ) {
      return false;
    }
    this.clearReclaim(session);
    this.sessions.delete(terminalId);
    this.released.add(terminalId);
    if (!session.exited && !session.failure) {
      for (const listener of session.exitListeners) {
        listener({ exitCode: 143, signal: 15 });
      }
    }
    session.outputListeners.clear();
    session.exitListeners.clear();
    session.failureListeners.clear();
    if (!session.exited && !session.failure) {
      // killPtyTree has to run before releasePtyResources: its pty.kill()
      // defers the whole teardown while `_isReady` is false, so a terminal
      // released before its shell's first output byte (tab closed during slow
      // pwsh startup, or a workspace drain) still has a kill() queued in
      // node-pty's `_deferreds`. The wrapper's kill() notes the close only when
      // it really ran; releaseHost then disposes the worker a deferred kill
      // would strand, and skips the native close so the queued kill() stays the
      // single closer — never a second close.
      //
      // A failed session skips this on purpose: the backend already
      // terminated the whole tree before reporting the failure, so
      // re-signaling the pid would reach a possibly recycled one — the same
      // reason the exited path never signals.
      killPtyTree(session.pty);
    }
    this.releasePtyResources(session);
    return true;
  }

  releaseWorkspace(workspaceCwd: string): void {
    for (const [terminalId, creatingWorkspaceCwd] of this.creating) {
      if (creatingWorkspaceCwd === workspaceCwd) {
        this.release(terminalId, workspaceCwd);
      }
    }
    for (const [terminalId, session] of this.sessions) {
      if (session.workspaceCwd === workspaceCwd) {
        this.release(terminalId, workspaceCwd);
      }
    }
  }

  private finishCreating(terminalId: string): void {
    // A creation that ends without a session must leave a provable end receipt
    // so the hold settles instead of answering unknown forever: a cancelled
    // creation was released (clean release code), a failed load/spawn is a
    // failure end. A successful creation already has its session, so no receipt.
    if (!this.sessions.has(terminalId)) {
      if (this.cancelledCreations.has(terminalId)) {
        this.released.add(terminalId);
      } else {
        this.failedCreations.add(terminalId);
      }
    }
    this.creating.delete(terminalId);
    this.cancelledCreations.delete(terminalId);
  }

  /**
   * Free a session's PTY-side resources exactly once: detach the data/exit
   * listeners, dispose the bundled-backend query responder, then release the
   * ConPTY host / conout worker that node-pty strands on a natural exit.
   * Without the second half every terminal the user exits leaks a worker for
   * the life of the CLI — the same defect the shell-tool path has. On the
   * bundled ConPTY backend this registry spawns with, the host reference is
   * already released at spawn, so only the conout worker is left to free here;
   * the conhost.exe half survives solely on the inbox spawn-failure retry,
   * where the native baton is already gone. See releaseConPtyHost and #11303.
   *
   * Deliberately leaves the session's map entry and its `buffer` alone, and
   * never signals the pid: on the exited path the shell is gone and its pid may
   * be recycled, which is why #11313 added `releaseHost` instead of reusing
   * `kill()`. Keeping the entry is what lets `readSnapshot()` still replay the
   * scrollback after an exit-time release.
   *
   * Called from `handleExit` (deferred one turn, so an exited web terminal
   * stops holding the worker for the whole idle-reclaim window — #11353) and
   * from `release()` on both of its arms, where the flag keeps a release that
   * follows an exit-time release from disposing anything twice.
   */
  private releasePtyResources(session: PtySession): void {
    if (session.ptyResourcesReleased) return;
    session.ptyResourcesReleased = true;
    session.dataDisposable?.dispose();
    session.exitDisposable?.dispose();
    session.errorDisposable?.dispose();
    session.queryReplyDisposable?.dispose();
    session.queryTerminal?.dispose();
    session.pty.releaseHost?.();
  }

  private clearReclaim(session: PtySession): void {
    if (session.reclaimTimer) {
      clearTimeout(session.reclaimTimer);
      session.reclaimTimer = undefined;
    }
  }

  private scheduleReclaim(terminalId: string, session: PtySession): void {
    if (session.reclaimTimer) clearTimeout(session.reclaimTimer);
    session.reclaimTimer = setTimeout(() => {
      if (
        !this.disposed &&
        this.sessions.get(terminalId) === session &&
        session.outputListeners.size === 0
      ) {
        this.release(terminalId);
      }
    }, IDLE_RECLAIM_MS);
    session.reclaimTimer.unref?.();
  }
}
