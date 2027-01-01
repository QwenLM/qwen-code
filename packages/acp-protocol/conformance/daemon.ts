/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { setTimeout } from 'node:timers/promises';
import {
  CLIENT_METHODS,
  ClientSideConnection,
  ndJsonStream,
  RequestError,
  type AnyMessage,
  type InitializeRequest,
  type LoadSessionResponse,
  type NewSessionResponse,
  type PromptResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionNotification,
  type SessionUpdate,
} from '@agentclientprotocol/sdk';
import {
  MID_TURN_GOAL_HANDOFF_METHOD,
  MID_TURN_QUEUE_DRAIN_METHOD,
  SERVE_CONTROL_EXT_METHODS,
  START_TURN_METHOD,
} from '../src/child/methods.js';
import {
  INVOCATION_CONTEXT_META_KEY,
  PRIVATE_PARENT_CAPABILITY_META_KEY,
  REQUESTED_SESSION_ID_META_KEY,
} from '../src/child/meta-keys.js';
import type { MethodName } from '../src/child/contract.js';
import type { ChildUnderTest } from './child-under-test.js';
// The daemon's own request, as recorded; a test in acp-bridge keeps it equal
// to what the bridge sends.
import initializeRequest from './initialize-request.json' with { type: 'json' };
import type { Sandbox } from './sandbox.js';

type Params = Record<string, unknown>;
type Answer = (params: Params) => Params | Promise<Params>;
type Decide = (
  request: RequestPermissionRequest,
) => RequestPermissionResponse | Promise<RequestPermissionResponse>;

const DEFAULT_WAIT_MS = 10_000;

const STANDARD_METHODS: ReadonlySet<string> = new Set(
  Object.values(CLIENT_METHODS),
);

/** What the hook on the user's prompts prints for the terminal: a title. */
export const TERMINAL_SEQUENCE = '\u001b]0;conformance\u0007';

/** How many MCP servers the operator wants connected at most. */
export const MCP_BUDGET = 8;

// What the daemon answers unless a case says otherwise.
const DEFAULT_ANSWERS: ReadonlyArray<readonly [string, Answer]> = [
  [MID_TURN_QUEUE_DRAIN_METHOD, () => ({ messages: [], items: [] })],
  [MID_TURN_GOAL_HANDOFF_METHOD, () => ({})],
  [START_TURN_METHOD, () => ({ accepted: true })],
  [
    SERVE_CONTROL_EXT_METHODS.externalToolGuardPrepare,
    () => ({ allowed: true }),
  ],
];

export const ALLOW_ONCE: Decide = ({ options }) => {
  const once = options.find(({ kind }) => kind === 'allow_once');
  return {
    outcome: once
      ? { outcome: 'selected', optionId: once.optionId }
      : { outcome: 'cancelled' },
  };
};

/** The child did not send this in time. */
export class NotReceivedError extends Error {
  constructor(
    readonly kind: MessageKind,
    readonly method: MethodName,
    /** What the child sent during the case. */
    readonly received: readonly Received[],
    waitMs: number,
  ) {
    const sent = received.map((message) => `${message.kind} ${message.method}`);
    super(
      `no matching ${kind} ${method} from the child within ${waitMs} ms; it sent: ${sent.join(', ') || 'nothing'}`,
    );
  }
}

export type MessageKind = 'request' | 'notification';

interface Received {
  kind: MessageKind;
  method: string;
  params: Params;
  sequence: number;
}

export type Daemon = Awaited<ReturnType<typeof startDaemon>>;

/** Starts the child as the daemon does. The caller owns it during the handshake. */
export async function startDaemon(
  child: ChildUnderTest,
  sandbox: Sandbox,
  services: {
    modelBaseUrl: string;
    videoBaseUrl: string;
    /** The certificate of the video service, as a PEM file. */
    videoCaFile: string;
  },
  signal: AbortSignal,
) {
  const hookOutput = path.join(sandbox.home, 'prompt-hook.json');
  await writeFile(
    hookOutput,
    JSON.stringify({ terminalSequence: TERMINAL_SEQUENCE }),
  );
  const toolHookOutput = path.join(sandbox.home, 'tool-hook.json');
  const afterTools = (output: Params): Promise<void> =>
    writeFile(toolHookOutput, JSON.stringify(output));
  await afterTools({});
  const { command, args, env } = await child.launch({
    home: sandbox.home,
    cwd: sandbox.project,
    modelBaseUrl: services.modelBaseUrl,
    videoBaseUrl: services.videoBaseUrl,
    promptHook: `cat '${hookOutput}'`,
    toolHook: `cat '${toolHookOutput}'`,
    env: {
      ...sandbox.env,
      NODE_EXTRA_CA_CERTS: services.videoCaFile,
      QWEN_RUNTIME_DIR: sandbox.runtimeDir,
      QWEN_CODE_SERVE: '1',
      QWEN_CODE_NO_RELAUNCH: 'true',
      QWEN_CODE_PRIVATE_ACP_CAPABILITY:
        initializeRequest._meta[PRIVATE_PARENT_CAPABILITY_META_KEY],
      QWEN_CODE_PRIVATE_EXTERNAL_TOOL_GUARD: 'required-v1',
      QWEN_SERVE_MCP_CLIENT_BUDGET: String(MCP_BUDGET),
      QWEN_SERVE_MCP_BUDGET_MODE: 'warn',
    },
  });
  signal.throwIfAborted();
  const ownGroup = process.platform !== 'win32';
  const childProcess = spawn(command, args, {
    cwd: sandbox.project,
    env,
    detached: ownGroup,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  childProcess.stderr
    .setEncoding('utf8')
    .on('data', (text: string) => (stderr = (stderr + text).slice(-4000)));
  childProcess.stdin.on('error', () => {});
  const closed = new Promise<void>((resolve) => {
    childProcess.once('close', () => resolve());
    childProcess.once('error', (error) => {
      stderr += String(error);
      resolve();
    });
  });
  const waitMs = child.waitMs ?? DEFAULT_WAIT_MS;
  let received: Received[] = [];
  let unread: Received[] = [];
  let nextSequence = 0;
  let updates: SessionNotification[] = [];
  let answers = new Map(DEFAULT_ANSWERS);
  let decide = ALLOW_ONCE;
  /** Maps each method-not-found error to the request that produced it. */
  const notImplemented = new Map<unknown, MethodName>();
  /** The child's answers to requests, with their positions in its stream. */
  const answered = new WeakMap<object, number>();
  /**
   * Notes a message as it comes in. The connection starts to handle the next
   * one before it is done with this one, so a handler cannot tell the order.
   */
  const note = (message: AnyMessage): void => {
    if ('method' in message) {
      const { method } = message;
      if (STANDARD_METHODS.has(method)) return;
      const entry: Received = {
        kind: 'id' in message ? 'request' : 'notification',
        method,
        params: (message.params ?? {}) as Params,
        sequence: nextSequence++,
      };
      received.push(entry);
      unread.push(entry);
    } else if ('result' in message && message.result instanceof Object) {
      answered.set(message.result, nextSequence++);
    }
  };
  /** Unsettled prompts that still need cancel/cleanup on reset or stop. */
  const inFlightPrompts = new Map<Promise<PromptResponse>, string>();

  const { writable, readable } = ndJsonStream(
    Writable.toWeb(childProcess.stdin) as WritableStream<Uint8Array>,
    Readable.toWeb(childProcess.stdout) as ReadableStream<Uint8Array>,
  );
  const connection = new ClientSideConnection(
    () => ({
      sessionUpdate: async (update) => void updates.push(update),
      requestPermission: async (request) => decide(request),
      writeTextFile: async ({ path, content }) => {
        await writeFile(path, content);
        return {};
      },
      extMethod: async (method, params) => {
        const answer = answers.get(method);
        if (!answer) throw RequestError.methodNotFound(method);
        return answer(params);
      },
      extNotification: async () => {},
    }),
    {
      writable,
      readable: readable.pipeThrough(
        new TransformStream<AnyMessage, AnyMessage>({
          transform(message, controller) {
            note(message);
            controller.enqueue(message);
          },
        }),
      ),
    },
  );

  const canSendCancel = (): boolean =>
    !connection.signal.aborted &&
    childProcess.exitCode === null &&
    childProcess.signalCode === null;

  const waitForSettled = async (
    promises: ReadonlyArray<Promise<unknown>>,
    timeoutMs: number,
  ): Promise<void> => {
    const timer = new AbortController();
    try {
      await Promise.race([
        Promise.allSettled(promises),
        setTimeout(timeoutMs, undefined, { signal: timer.signal }).catch(
          () => {},
        ),
      ]);
    } finally {
      timer.abort();
    }
  };

  const cancelWaitMs = child.waitMs ?? DEFAULT_WAIT_MS;

  const cancelInFlight = async (): Promise<
    Array<readonly [Promise<PromptResponse>, string]>
  > => {
    const inflight = [...inFlightPrompts.entries()];
    if (inflight.length === 0) return inflight;
    const sessions = new Set<string>();
    for (const [pending, sessionId] of inflight) {
      void pending.catch(() => {});
      sessions.add(sessionId);
    }
    if (canSendCancel()) {
      await waitForSettled(
        [...sessions].map((sessionId) => connection.cancel({ sessionId })),
        cancelWaitMs,
      );
    }
    return inflight;
  };

  const stop = async (): Promise<void> => {
    const inflight = await cancelInFlight();
    const { pid } = childProcess;
    try {
      // The group takes the child's own children with it.
      if (pid) process.kill(ownGroup ? -pid : pid, 'SIGKILL');
    } catch {
      // Already gone.
    }
    await closed;
    if (inflight.length > 0) {
      await waitForSettled(
        inflight.map(([pending]) => pending),
        1_000,
      );
    }
  };

  const childExited = (cause: unknown) =>
    new Error(`the child exited; its stderr ends with:\n${stderr}`, { cause });

  /** Adds the child's last words when it died instead of answering. */
  const settled = async <T>(answer: Promise<T>): Promise<T> => {
    try {
      return await answer;
    } catch (cause) {
      if (!connection.signal.aborted) throw cause;
      throw childExited(cause);
    }
  };

  async function nextMessage(
    kind: MessageKind,
    method: MethodName,
    matches: (params: Params) => boolean = () => true,
    withinMs: number = waitMs,
  ): Promise<Received> {
    const deadline = Date.now() + withinMs;
    for (;;) {
      // A descendant can keep the ACP pipes open after the child exits.
      if (
        connection.signal.aborted ||
        childProcess.exitCode !== null ||
        childProcess.signalCode !== null
      ) {
        throw childExited(connection.signal.reason);
      }
      const index = unread.findIndex(
        (message) =>
          message.kind === kind &&
          message.method === method &&
          matches(message.params),
      );
      if (index >= 0) return unread.splice(index, 1)[0]!;
      if (Date.now() >= deadline) {
        throw new NotReceivedError(kind, method, received, withinMs);
      }
      await setTimeout(20);
    }
  }

  const nextParams =
    (kind: MessageKind) =>
    async (
      method: MethodName,
      matches?: (params: Params) => boolean,
      withinMs?: number,
    ): Promise<Params> =>
      (await nextMessage(kind, method, matches, withinMs)).params;

  /** The child's whole answer to a new session. */
  const openSession = (
    requestedId: string = randomUUID(),
    cwd: string = sandbox.project,
    meta: Params = {},
  ): Promise<NewSessionResponse> =>
    settled(
      connection.newSession({
        cwd,
        mcpServers: [],
        _meta: { [REQUESTED_SESSION_ID_META_KEY]: requestedId, ...meta },
      }),
    );

  return {
    /** The child's answer to the handshake. */
    handshake: settled(
      connection.initialize(initializeRequest as InitializeRequest),
    ),
    notImplemented,
    waitMs,
    stop,

    /** Forgets what earlier cases received and how they answered. */
    async reset(): Promise<void> {
      const inflight = await cancelInFlight();
      if (inflight.length > 0) {
        await waitForSettled(
          inflight.map(([pending]) => pending),
          cancelWaitMs,
        );
      }
      received = [];
      unread = [];
      updates = [];
      answers = new Map(DEFAULT_ANSWERS);
      decide = ALLOW_ONCE;
      notImplemented.clear();
      await afterTools({});
    },

    openSession,

    /**
     * Opens a session, under this id as the daemon can ask for one, in the
     * workspace or in this directory.
     */
    newSession: async (
      requestedId?: string,
      cwd?: string,
      meta?: Params,
    ): Promise<string> => (await openSession(requestedId, cwd, meta)).sessionId,

    /** The child sends the history as updates, unless this asks otherwise. */
    loadSession: (
      sessionId: string,
      meta?: Params,
    ): Promise<LoadSessionResponse> =>
      settled(
        connection.loadSession({
          sessionId,
          cwd: sandbox.project,
          mcpServers: [],
          ...(meta && { _meta: meta }),
        }),
      ),

    /** What the hook after a tool call prints for the rest of the case. */
    afterTools,

    async setMode(sessionId: string, modeId: string): Promise<void> {
      await settled(connection.setSessionMode({ sessionId, modeId }));
    },

    async setModel(sessionId: string, modelId: string): Promise<void> {
      await settled(
        connection.unstable_setSessionModel({ sessionId, modelId }),
      );
    },

    prompt(
      sessionId: string,
      text: string,
      promptId: string = randomUUID(),
      meta: Params = {},
    ): Promise<PromptResponse> {
      const tracked: { promise?: Promise<PromptResponse> } = {};
      const pending = (async () => {
        try {
          return await settled(
            connection.prompt({
              sessionId,
              prompt: [{ type: 'text', text }],
              _meta: {
                [INVOCATION_CONTEXT_META_KEY]: {
                  version: 1,
                  sessionId,
                  promptId,
                },
                ...meta,
              },
            }),
          );
        } finally {
          if (tracked.promise) inFlightPrompts.delete(tracked.promise);
        }
      })();
      tracked.promise = pending;
      inFlightPrompts.set(pending, sessionId);
      pending.catch(() => {});
      return pending;
    },

    cancel: (sessionId: string): Promise<void> =>
      connection.cancel({ sessionId }),

    /** The standard updates of this session during this case. */
    updates: (sessionId: string): SessionUpdate[] =>
      updates
        .filter((update) => update.sessionId === sessionId)
        .map(({ update }) => update),

    /** The agent's text in this session during this case. */
    answerText: (sessionId: string): string =>
      updates
        .map(({ sessionId: id, update }) =>
          id === sessionId &&
          update.sessionUpdate === 'agent_message_chunk' &&
          update.content.type === 'text'
            ? update.content.text
            : '',
        )
        .join(''),

    /** Sends one of the private requests. */
    async request(method: MethodName, params: Params): Promise<Params> {
      try {
        return await settled(connection.extMethod(method, params));
      } catch (error) {
        if ((error as { code?: unknown }).code === -32601) {
          notImplemented.set(error, method);
        }
        throw error;
      }
    },

    /** Where this answer to `request` was in the child's stream. */
    sequenceOf(answer: Params): number {
      const sequence = answered.get(answer);
      if (sequence === undefined) throw new Error('not an answer of the child');
      return sequence;
    },

    /** Answers a private request from the child, for the rest of the case. */
    answer(method: MethodName, answer: Answer): void {
      answers.set(method, answer);
    },

    /** Decides about permission requests, for the rest of the case. */
    onPermission(decision: Decide): void {
      decide = decision;
    },

    /** Whether the child sent this during the case, even if it was read. */
    hasReceived: (kind: MessageKind, method: MethodName): boolean =>
      received.some(
        (message) => message.kind === kind && message.method === method,
      ),

    /** The matching message and its position in the child's stream. */
    nextMessage,
    /** The params of the next such request from the child that matches. */
    nextRequest: nextParams('request'),
    /** The params of the next such notification from the child that matches. */
    nextNotification: nextParams('notification'),
  };
}
