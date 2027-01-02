/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { setImmediate as afterPoll } from 'node:timers/promises';
import { stripVTControlCharacters } from 'node:util';
import {
  WebTerminalRegistry,
  WEB_TERMINAL_FAILURE_EXIT_CODE,
} from '@qwen-code/qwen-code-core/services/web-terminal-registry.js';
import type {
  ManagedTerminalLook,
  ManagedTerminalOperationView,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-terminal-protocol.js';
import { WebSocketServer } from 'ws';
import { createTerminalWsHandler } from './routes/terminal.js';
import type { ManagedToolExecutor } from './managed-runtime-tool-executor.js';
import type { ManagedRuntimeRequestIdentity } from './managed-runtime-attestation-contract.js';
import { getShellConfiguration } from '@qwen-code/qwen-code-core/utils/shell-utils.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { ManagedContextMount } from './managed-context-worker.js';

const debugLogger = createDebugLogger('MANAGED_RUNTIME_TERMINAL');

/**
 * The user-terminal upgrade route of a terminal-capable Managed Runtime
 * worker. Only the control plane's relay reaches it, authenticated with the
 * same bearer/lease identity as every owned worker route; Session-level
 * authorization is enforced by the relay before it opens this connection.
 */
export const MANAGED_RUNTIME_TERMINAL_ROUTE = Object.freeze({
  key: 'terminal',
  method: 'GET',
  path: '/internal/managed-runtime/v3/terminal',
  protocolVersion: 3,
  cacheControl: 'no-store',
} as const);

/** Per-Session terminal cap within the worker-wide registry limit. */
export const MAX_MANAGED_SESSION_TERMINALS = 4;

/**
 * The exit receipt WebTerminalRegistry.release() reports for a live PTY it
 * terminates (128 + SIGTERM). The hold's wire contract rejects an `exited`
 * answer whose evidence is entirely null, so a released terminal must carry
 * this proven code rather than a bare end. Kept in sync with the registry's
 * release() exit listener; a test pins the two together.
 */
export const TERMINAL_RELEASE_EXIT_CODE = 143;

/**
 * Thrown when a user-shell command is rejected before admission into
 * `commands` and before any process is spawned, so the control plane can
 * safely abandon and release its terminal hold.
 */
export class UserShellNotStartedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UserShellNotStartedError';
  }
}

export interface UserShellEnvironment {
  readonly env: Readonly<NodeJS.ProcessEnv>;
  readonly cleanupPath?: string;
  dispose(): Promise<void>;
}

export type UserShellEnvironmentFactory = () => Promise<UserShellEnvironment>;

const MAX_SELECTOR_LENGTH = 256;
const RELAY_ID = /^[A-Za-z0-9._-]+$/;
const COMMAND_START_WINDOW_MS = 60_000;
const COMMAND_CLOCK_SKEW_MS = 60_000;
const COMMAND_TIMEOUT_MS = 45_000;
const COMMAND_PREVIEW_CHARS = 8192;

function commandDeadline(id: string): number | undefined {
  const timestamp = /^cmd-(\d{13})-[a-f0-9-]{36}$/.exec(id)?.[1];
  return timestamp === undefined
    ? undefined
    : Number(timestamp) + COMMAND_START_WINDOW_MS;
}

function equalSecret(a: string, b: string): boolean {
  const da = createHash('sha256').update(a).digest();
  const db = createHash('sha256').update(b).digest();
  return timingSafeEqual(da, db);
}

function refuseUpgrade(
  socket: Duplex,
  status: number,
  code: string,
  message: string,
): void {
  const body = JSON.stringify({ code, error: message });
  socket.write(
    `HTTP/1.1 ${status} ${code}\r\n` +
      'Content-Type: application/json\r\n' +
      'Cache-Control: no-store\r\n' +
      `Content-Length: ${Buffer.byteLength(body)}\r\n` +
      'Connection: close\r\n' +
      '\r\n' +
      body,
  );
  socket.destroy();
}

const OPERATION_KEYS = [
  'kind',
  'operationId',
  'sessionKey',
  'targetOperationId',
];

function parseTerminalOperation(value: unknown): ManagedTerminalLook {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('managed_terminal_invalid');
  }
  const object = value as Record<string, unknown>;
  if (
    Object.keys(object).sort().join(',') !==
    [...OPERATION_KEYS].sort().join(',')
  ) {
    throw new Error('managed_terminal_invalid');
  }
  const kind = object['kind'];
  if (kind !== 'terminal-status' && kind !== 'terminal-terminate') {
    throw new Error('managed_terminal_invalid');
  }
  const sessionKey = object['sessionKey'];
  if (
    !sessionKey ||
    typeof sessionKey !== 'object' ||
    typeof (sessionKey as Record<string, unknown>)['tenantId'] !== 'string' ||
    typeof (sessionKey as Record<string, unknown>)['sessionId'] !== 'string'
  ) {
    throw new Error('managed_terminal_invalid');
  }
  for (const key of ['operationId', 'targetOperationId'] as const) {
    const field = object[key];
    if (typeof field !== 'string' || !field || field.length > 512) {
      throw new Error('managed_terminal_invalid');
    }
  }
  return {
    kind,
    operationId: object['operationId'] as string,
    targetOperationId: object['targetOperationId'] as string,
    sessionKey: sessionKey as { tenantId: string; sessionId: string },
  };
}

type TerminalOwner = { selector: string } & (
  | { resolving: Set<(directory?: string) => void> }
  | { exitCode: number }
  | { workspaceCwd: string }
);

/**
 * Hosts the worker's interactive terminals. Terminals are tagged with the
 * Harness Session selector the relay supplies; an attach may only address a
 * terminal of the same Session, and each Session holds at most
 * MAX_MANAGED_SESSION_TERMINALS live terminals. The frame protocol is the
 * daemon Web Terminal's, delegated to the shared connection handler.
 */
export class ManagedRuntimeTerminals {
  private readonly registry = new WebTerminalRegistry();
  private readonly owners = new Map<string, TerminalOwner>();
  private readonly commands = new Map<
    string,
    { owner: string; exitCode?: number; output?: string }
  >();
  private readonly mount: ManagedContextMount;
  private readonly wss = new WebSocketServer({ noServer: true });
  private sealed = false;
  private disposed = false;

  constructor(
    private readonly identity: ManagedRuntimeRequestIdentity & {
      readonly tenantId: string;
    },
    private readonly workspace:
      | string
      | {
          readonly mountRoot: string;
          readonly executor: Pick<
            ManagedToolExecutor,
            'resolveSessionDirectory'
          >;
        },
    private readonly env: Readonly<NodeJS.ProcessEnv>,
  ) {
    this.mount = new ManagedContextMount(
      typeof workspace === 'string' ? workspace : workspace.mountRoot,
    );
  }

  async runCommand(
    owner: string,
    id: string,
    cwdRelative: string,
    command: string,
    cancellation: AbortSignal,
    createEnvironment?: UserShellEnvironmentFactory,
  ) {
    const deadline = commandDeadline(id);
    if (this.commands.has(id)) {
      throw new Error('User Shell command already admitted');
    }
    if (
      this.disposed ||
      this.sealed ||
      cancellation.aborted ||
      deadline === undefined ||
      deadline <= Date.now() ||
      deadline > Date.now() + COMMAND_START_WINDOW_MS + COMMAND_CLOCK_SKEW_MS ||
      [...this.commands.values()].some(
        (state) => state.owner === owner && state.exitCode === undefined,
      ) ||
      (cwdRelative !== '.' &&
        cwdRelative
          .split('/')
          .some(
            (part) =>
              !part || part === '.' || part === '..' || /[\\\0:]/.test(part),
          ))
    ) {
      throw new UserShellNotStartedError('User Shell admission refused');
    }
    const state: { owner: string; exitCode?: number; output?: string } = {
      owner,
    };
    this.commands.set(id, state);
    let lastOutput: string | undefined;
    const abort = () => {
      // release() deletes the session before firing the exit listener that
      // resolves the await below, so the post-await readSnapshot would return
      // undefined and drop every byte the command had already produced.
      lastOutput ??= this.registry.readSnapshot(id)?.output;
      state.exitCode ??= TERMINAL_RELEASE_EXIT_CODE;
      this.registry.release(id);
    };
    const timeout = AbortSignal.timeout(COMMAND_TIMEOUT_MS);
    const signal = AbortSignal.any([cancellation, timeout]);
    signal.addEventListener('abort', abort, { once: true });
    let environment: UserShellEnvironment | undefined;
    try {
      let env: Readonly<NodeJS.ProcessEnv>;
      if (createEnvironment === undefined) {
        env = this.env;
      } else {
        environment = await createEnvironment();
        if (!environment?.env?.['HOME']) {
          throw new Error('User Shell environment unavailable');
        }
        env = environment.env;
      }
      const cwd = await this.mount.resolve(cwdRelative);
      if (
        !cwd ||
        this.disposed ||
        state.exitCode !== undefined ||
        (environment && deadline <= Date.now())
      ) {
        throw new Error('User Shell workspace unavailable');
      }
      const shell = getShellConfiguration();
      const result = await this.registry.create({
        terminalId: id,
        workspaceCwd: cwd,
        env,
        command: {
          file: shell.executable,
          args: [...shell.argsPrefix, command],
        },
      });
      if ('error' in result) {
        throw new Error('User Shell could not start');
      }
      let snapshot = this.registry.readSnapshot(id);
      if (
        snapshot &&
        !snapshot.exited &&
        !snapshot.failed &&
        state.exitCode === undefined
      ) {
        await new Promise<void>((resolve) => {
          const stopped = this.registry.addExitListener(id, done);
          const failed = this.registry.addFailureListener(id, done);
          function done() {
            stopped?.();
            failed?.();
            resolve();
          }
        });
        snapshot = this.registry.readSnapshot(id);
      }
      if (snapshot?.exited) {
        // Native exit can precede the last queued PTY read.
        await afterPoll();
        snapshot = this.registry.readSnapshot(id);
      }
      if (snapshot?.failed) throw new Error('User Shell terminal failed');
      const output = stripVTControlCharacters(
        snapshot?.output ?? lastOutput ?? state.output ?? '',
      );
      state.exitCode ??= snapshot?.exitCode ?? TERMINAL_RELEASE_EXIT_CODE;
      return {
        output: output.slice(-COMMAND_PREVIEW_CHARS),
        exitCode: state.exitCode,
        truncated: output.length > COMMAND_PREVIEW_CHARS,
        timedOut: timeout.aborted,
        aborted: cancellation.aborted,
      };
    } finally {
      state.exitCode ??= WEB_TERMINAL_FAILURE_EXIT_CODE;
      this.registry.release(id);
      this.registry.forgetExitReceipt(id);
      signal.removeEventListener('abort', abort);
      setTimeout(
        () => this.commands.delete(id),
        Math.max(0, deadline - Date.now()),
      ).unref();
      if (environment) {
        try {
          await environment.dispose();
        } catch (error) {
          // Cleanup must not turn a completed command into an unknown outcome.
          const failure =
            error && typeof error === 'object'
              ? (error as NodeJS.ErrnoException)
              : undefined;
          const code = failure?.code || 'UNKNOWN';
          const cleanupPath =
            environment.cleanupPath ??
            (typeof failure?.path === 'string' ? failure.path : undefined);
          const detail =
            `Managed user shell environment cleanup failed (${code})` +
            `${cleanupPath ? `: ${cleanupPath}` : ''}.`;
          process.stderr.write(`${detail}\n`);
          debugLogger.warn(detail);
        }
      }
    }
  }

  /** Wires the upgrade listener of the worker's private HTTP server. */
  register(server: Server): void {
    server.on('upgrade', (req, socket, head) => {
      this.handleUpgrade(req, socket as Duplex, head);
    });
  }

  private authorize(
    req: IncomingMessage,
  ): { status: number; code: string } | undefined {
    const authorization = req.headers['authorization'];
    if (
      typeof authorization !== 'string' ||
      !authorization.startsWith('Bearer ') ||
      !equalSecret(authorization.slice('Bearer '.length), this.identity.token)
    ) {
      return { status: 401, code: 'managed_runtime_unauthorized' };
    }
    if (req.headers['cache-control'] !== 'no-store') {
      return { status: 400, code: 'managed_runtime_attestation_invalid' };
    }
    if (
      req.headers['x-qwen-managed-lease-id'] !== this.identity.leaseId ||
      req.headers['x-qwen-managed-lease-epoch'] !== String(this.identity.epoch)
    ) {
      return { status: 409, code: 'managed_runtime_identity_conflict' };
    }
    return undefined;
  }

  private liveCount(selector?: string): number {
    let live = 0;
    for (const [terminalId, owner] of this.owners) {
      if (selector !== undefined && owner.selector !== selector) continue;
      // A terminal mid-creation already charges the Session's budget; the
      // registry counts in-flight creations against its own ceiling too.
      if ('resolving' in owner || this.registry.isCreating(terminalId)) {
        live += 1;
        continue;
      }
      const state = this.registry.readState(terminalId);
      if (state && !state.exited && !state.failed) live += 1;
    }
    return live;
  }

  hasActiveTerminals(): boolean {
    if (this.liveCount() > 0) return true;
    for (const state of this.commands.values()) {
      if (state.exitCode === undefined) return true;
    }
    return false;
  }

  sealAdmission(): void {
    this.sealed = true;
  }

  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    // A malformed target (e.g. "//[") makes the WHATWG parser throw; refuse it
    // instead of letting the error escape the bare 'upgrade' listener and kill
    // the whole worker before authentication.
    let url: URL;
    try {
      url = new URL(req.url ?? '', 'http://localhost');
    } catch {
      refuseUpgrade(socket, 400, 'managed_terminal_invalid', 'Invalid target.');
      return;
    }
    if (
      req.method !== 'GET' ||
      url.pathname !== MANAGED_RUNTIME_TERMINAL_ROUTE.path
    ) {
      refuseUpgrade(socket, 404, 'not_found', 'Unknown upgrade route.');
      return;
    }
    const refusal = this.authorize(req);
    if (refusal) {
      refuseUpgrade(
        socket,
        refusal.status,
        refusal.code,
        'Managed Runtime credentials are invalid.',
      );
      return;
    }
    if (this.disposed || this.sealed) {
      refuseUpgrade(
        socket,
        503,
        'managed_runtime_unavailable',
        'Worker is closing.',
      );
      return;
    }
    const terminalId = url.searchParams.get('terminalId');
    const selector = url.searchParams.get('cwd');
    if (
      !terminalId ||
      terminalId.startsWith('cmd-') ||
      terminalId.length > MAX_SELECTOR_LENGTH ||
      !selector ||
      selector.length > MAX_SELECTOR_LENGTH ||
      (typeof this.workspace !== 'string' &&
        (!RELAY_ID.test(selector) || !RELAY_ID.test(terminalId)))
    ) {
      refuseUpgrade(
        socket,
        400,
        'managed_terminal_invalid',
        'Terminal identity is invalid.',
      );
      return;
    }
    // Admission only needs to know whether a session exists; readState
    // answers that without joining the whole scrollback (O(scrollback) per
    // upgrade otherwise).
    const state = this.registry.readState(terminalId);
    const owner = this.owners.get(terminalId);
    // Ownership is recorded before the asynchronous create completes and is
    // retained after the terminal ends, so the guard must not depend on a live
    // snapshot: otherwise a second Session could claim the id mid-create (or
    // after a release) and take over the first Session's terminal.
    if (owner && owner.selector !== selector) {
      refuseUpgrade(
        socket,
        409,
        'managed_terminal_identity_conflict',
        'Terminal belongs to another Session.',
      );
      return;
    }
    const disconnect = () => socket.destroy();
    const upgrade = (workspaceCwd?: string) => {
      socket.off('end', disconnect);
      if (socket.destroyed) return;
      if (this.disposed) {
        socket.destroy();
        return;
      }
      if (!workspaceCwd) {
        refuseUpgrade(
          socket,
          409,
          'managed_context_unavailable',
          'Terminal workspace unavailable.',
        );
        return;
      }
      socket.off('error', disconnect);
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        const workspace = { workspaceCwd, env: this.env };
        const handler = createTerminalWsHandler(this.registry, () => workspace);
        Promise.resolve(handler.onConnection(ws, req)).catch(() =>
          ws.terminate(),
        );
        // create() reserves its slot before the first await. A full registry
        // rejects without a reservation, even after a successful handshake.
        if (
          typeof this.workspace === 'string' ||
          this.registry.isCreating(terminalId) ||
          this.registry.readState(terminalId)
        ) {
          this.owners.set(terminalId, { selector, workspaceCwd });
        }
      });
    };
    if (
      owner &&
      'workspaceCwd' in owner &&
      (state ||
        this.registry.isCreating(terminalId) ||
        url.searchParams.get('release') === '1')
    ) {
      upgrade(owner.workspaceCwd);
      return;
    }
    // Node detaches the HTTP error listener on upgrade, before ws takes over.
    socket.once('error', disconnect);
    const waiting = owner && 'resolving' in owner ? owner : undefined;
    const failed = { selector, exitCode: WEB_TERMINAL_FAILURE_EXIT_CODE };
    if (!waiting && this.liveCount(selector) >= MAX_MANAGED_SESSION_TERMINALS) {
      if (typeof this.workspace !== 'string') {
        this.owners.set(terminalId, failed);
      }
      refuseUpgrade(
        socket,
        429,
        'managed_terminal_limit',
        'Session terminal limit reached.',
      );
      return;
    }
    if (typeof this.workspace === 'string') {
      upgrade(this.workspace);
      return;
    }
    const pending = waiting ?? {
      selector,
      resolving: new Set<typeof upgrade>(),
    };
    pending.resolving.add(upgrade);
    socket.once('end', disconnect);
    socket.once('close', () => {
      pending.resolving.delete(upgrade);
      if (!pending.resolving.size && this.owners.get(terminalId) === pending) {
        this.owners.set(terminalId, failed);
      }
    });
    if (waiting) return;

    // TerminalHolds.admit installs this dedicated Runtime Session before the
    // relay connects. The selector is a Harness id, never a directory.
    const key = createHash('sha256')
      .update(`${selector}:${terminalId}`)
      .digest('hex');
    this.owners.set(terminalId, pending);
    void this.workspace.executor
      .resolveSessionDirectory(`terminal-${key}`)
      .catch(() => undefined)
      .then((workspaceCwd) => {
        if (this.owners.get(terminalId) !== pending) return;
        // A proxy may already hold an outer socket. Only PTY admission can
        // replace this receipt, even if the peer just disconnected.
        this.owners.set(terminalId, failed);
        for (const attach of pending.resolving) attach(workspaceCwd);
        pending.resolving.clear();
      });
  }

  /**
   * Answers the hold's maintenance controls about one terminal. `running` is
   * registered-live; `exited` is a proven end (a native exit, or a terminal
   * this Session admitted that is no longer registered); `unknown` is anything
   * it cannot prove — never a claimed exit. The owners record is retained after
   * a terminal ends so a released/reclaimed terminal still answers `exited`
   * instead of wedging its hold.
   */
  control(value: unknown): ManagedTerminalOperationView {
    const operation = parseTerminalOperation(value);
    const terminalId = operation.targetOperationId;
    const selector = operation.sessionKey.sessionId;
    const deadline = commandDeadline(terminalId);
    if (deadline !== undefined) {
      if (operation.sessionKey.tenantId !== this.identity.tenantId) {
        return { operationId: terminalId, state: 'unknown' };
      }
      let command = this.commands.get(terminalId);
      if (command && command.owner !== selector) {
        return { operationId: terminalId, state: 'unknown' };
      }
      if (operation.kind === 'terminal-terminate') {
        if (
          !command &&
          deadline > Date.now() &&
          deadline <=
            Date.now() + COMMAND_START_WINDOW_MS + COMMAND_CLOCK_SKEW_MS
        ) {
          command = { owner: selector, exitCode: TERMINAL_RELEASE_EXIT_CODE };
          this.commands.set(terminalId, command);
          setTimeout(
            () => this.commands.delete(terminalId),
            deadline - Date.now(),
          ).unref();
        } else if (command?.exitCode === undefined && command) {
          // release() deletes the session before the waiting runCommand
          // continuation reads it, so capture the buffered output first
          // (mirrors runCommand's own abort handler).
          command.output ??= this.registry.readSnapshot(terminalId)?.output;
          command.exitCode = TERMINAL_RELEASE_EXIT_CODE;
          this.registry.release(terminalId);
        }
      }
      const exitCode =
        command?.exitCode ??
        (!command && deadline <= Date.now()
          ? TERMINAL_RELEASE_EXIT_CODE
          : undefined);
      if (exitCode !== undefined) {
        return {
          operationId: terminalId,
          state: 'exited',
          evidence: { exitCode, exitSignal: null },
        };
      }
      return command
        ? { operationId: terminalId, state: 'running', unitName: terminalId }
        : { operationId: terminalId, state: 'unknown' };
    }
    const owner = this.owners.get(terminalId);
    if (!owner || owner.selector !== selector) {
      return { operationId: terminalId, state: 'unknown' };
    }
    if (!('workspaceCwd' in owner)) {
      if ('resolving' in owner) {
        if (operation.kind === 'terminal-status') {
          return { operationId: terminalId, state: 'unknown' };
        }
        this.owners.set(terminalId, {
          selector,
          exitCode: TERMINAL_RELEASE_EXIT_CODE,
        });
        for (const attach of owner.resolving) attach();
        owner.resolving.clear();
      }
      return {
        operationId: terminalId,
        state: 'exited',
        evidence: {
          exitCode:
            'exitCode' in owner ? owner.exitCode : TERMINAL_RELEASE_EXIT_CODE,
          exitSignal: null,
        },
      };
    }
    // Only the lifecycle state is needed here; reading the full snapshot would
    // join the whole scrollback on every maintenance poll.
    const state = this.registry.readState(terminalId);
    if (state && !state.exited && !state.failed) {
      if (operation.kind === 'terminal-status') {
        return {
          operationId: terminalId,
          state: 'running',
          unitName: terminalId,
        };
      }
      this.registry.release(terminalId, owner.workspaceCwd);
      return {
        operationId: terminalId,
        state: 'exited',
        evidence: { exitCode: TERMINAL_RELEASE_EXIT_CODE, exitSignal: null },
      };
    }
    // A native exit carries its own code; a backend failure carries the
    // registry's failure end evidence, so a definitively dead terminal settles
    // its hold instead of answering unknown forever.
    if (state && state.exitCode !== undefined) {
      return {
        operationId: terminalId,
        state: 'exited',
        evidence: { exitCode: state.exitCode, exitSignal: null },
      };
    }
    // Ownership is recorded before the asynchronous create completes, so a
    // missing state here can still be a terminal mid-creation — not a proven
    // exit. Status keeps the hold; termination cancels the pending creation so
    // the shell can never start after the hold is discharged.
    if (this.registry.isCreating(terminalId)) {
      if (operation.kind === 'terminal-status') {
        return { operationId: terminalId, state: 'unknown' };
      }
      this.registry.release(terminalId, owner.workspaceCwd);
      return {
        operationId: terminalId,
        state: 'exited',
        evidence: { exitCode: TERMINAL_RELEASE_EXIT_CODE, exitSignal: null },
      };
    }
    // A released terminal has a proven release receipt. A failed spawn also
    // leaves no state but was never released, so it must not claim a clean end.
    if (!state && this.registry.isReleased(terminalId)) {
      return {
        operationId: terminalId,
        state: 'exited',
        evidence: { exitCode: TERMINAL_RELEASE_EXIT_CODE, exitSignal: null },
      };
    }
    // A failed load/spawn left a failure end receipt: settle the hold with the
    // failure code — never the clean release code — instead of unknown forever.
    if (!state && this.registry.isFailedCreation(terminalId)) {
      return {
        operationId: terminalId,
        state: 'exited',
        evidence: {
          exitCode: WEB_TERMINAL_FAILURE_EXIT_CODE,
          exitSignal: null,
        },
      };
    }
    // Anything else without provable exit evidence must not claim an end the
    // wire contract would accept as settled.
    return { operationId: terminalId, state: 'unknown' };
  }

  /** Kills every terminal; used by the worker close path. */
  dispose(): void {
    this.disposed = true;
    // registry.dispose() releases every live session before the awaiting
    // runCommand continuation reads its snapshot, so capture the buffered
    // output first (mirrors the terminate and abort handlers).
    for (const [id, state] of this.commands) {
      if (state.exitCode === undefined)
        state.output ??= this.registry.readSnapshot(id)?.output;
    }
    this.registry.dispose();
    for (const owner of this.owners.values()) {
      if ('resolving' in owner) {
        for (const attach of owner.resolving) attach();
        owner.resolving.clear();
      }
    }
    this.owners.clear();
    this.commands.clear();
    for (const client of this.wss.clients) client.terminate();
    this.wss.close();
  }
}
