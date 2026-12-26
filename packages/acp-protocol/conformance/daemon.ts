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
  ClientSideConnection,
  ndJsonStream,
  RequestError,
  type InitializeRequest,
  type PromptResponse,
  type SessionNotification,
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

const DEFAULT_WAIT_MS = 10_000;

/** What the hook on the user's prompts prints for the terminal: a title. */
export const TERMINAL_SEQUENCE = '\u001b]0;conformance\u0007';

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

/** The child did not send this in time. */
export class NotReceivedError extends Error {
  constructor(
    readonly kind: MessageKind,
    readonly method: MethodName,
    /** What it sent instead. */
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
  const { command, args, env } = await child.launch({
    home: sandbox.home,
    cwd: sandbox.project,
    modelBaseUrl: services.modelBaseUrl,
    videoBaseUrl: services.videoBaseUrl,
    promptHook: `cat '${hookOutput}'`,
    env: {
      ...sandbox.env,
      NODE_EXTRA_CA_CERTS: services.videoCaFile,
      QWEN_RUNTIME_DIR: sandbox.runtimeDir,
      QWEN_CODE_SERVE: '1',
      QWEN_CODE_NO_RELAUNCH: 'true',
      QWEN_CODE_PRIVATE_ACP_CAPABILITY:
        initializeRequest._meta[PRIVATE_PARENT_CAPABILITY_META_KEY],
      QWEN_CODE_PRIVATE_EXTERNAL_TOOL_GUARD: 'required-v1',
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
  const stop = async (): Promise<void> => {
    const { pid } = childProcess;
    try {
      // The group takes the child's own children with it.
      if (pid) process.kill(ownGroup ? -pid : pid, 'SIGKILL');
    } catch {
      // Already gone.
    }
    await closed;
  };

  const waitMs = child.waitMs ?? DEFAULT_WAIT_MS;
  let received: Received[] = [];
  let nextSequence = 0;
  let updates: SessionNotification[] = [];
  let answers = new Map(DEFAULT_ANSWERS);
  /** Maps each method-not-found error to the request that produced it. */
  const notImplemented = new Map<unknown, MethodName>();
  const record = (kind: MessageKind, method: string, params: Params): void => {
    received.push({ kind, method, params, sequence: nextSequence++ });
  };

  const connection = new ClientSideConnection(
    () => ({
      sessionUpdate: async (update) => void updates.push(update),
      requestPermission: async ({ options }) => {
        const once = options.find(({ kind }) => kind === 'allow_once');
        return {
          outcome: once
            ? { outcome: 'selected', optionId: once.optionId }
            : { outcome: 'cancelled' },
        };
      },
      extMethod: async (method, params) => {
        record('request', method, params);
        const answer = answers.get(method);
        if (!answer) throw RequestError.methodNotFound(method);
        return answer(params);
      },
      extNotification: async (method, params) =>
        record('notification', method, params),
    }),
    ndJsonStream(
      Writable.toWeb(childProcess.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(childProcess.stdout) as ReadableStream<Uint8Array>,
    ),
  );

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
      const index = received.findIndex(
        (message) =>
          message.kind === kind &&
          message.method === method &&
          matches(message.params),
      );
      if (index >= 0) return received.splice(index, 1)[0]!;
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

  return {
    /** The child's answer to the handshake. */
    handshake: settled(
      connection.initialize(initializeRequest as InitializeRequest),
    ),
    notImplemented,
    waitMs,
    stop,

    /** Forgets what earlier cases received and how they answered. */
    reset(): void {
      received = [];
      updates = [];
      answers = new Map(DEFAULT_ANSWERS);
      notImplemented.clear();
    },

    /** Opens a session, under this id as the daemon can ask for one. */
    async newSession(requestedId: string = randomUUID()): Promise<string> {
      const { sessionId } = await settled(
        connection.newSession({
          cwd: sandbox.project,
          mcpServers: [],
          _meta: { [REQUESTED_SESSION_ID_META_KEY]: requestedId },
        }),
      );
      return sessionId;
    },

    prompt(
      sessionId: string,
      text: string,
      promptId: string = randomUUID(),
    ): Promise<PromptResponse> {
      const response = settled(
        connection.prompt({
          sessionId,
          prompt: [{ type: 'text', text }],
          _meta: {
            [INVOCATION_CONTEXT_META_KEY]: { version: 1, sessionId, promptId },
          },
        }),
      );
      // A case can fail before it awaits this.
      response.catch(() => {});
      return response;
    },

    cancel: (sessionId: string): Promise<void> =>
      connection.cancel({ sessionId }),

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

    /** Answers a private request from the child, for the rest of the case. */
    answer(method: MethodName, answer: Answer): void {
      answers.set(method, answer);
    },

    /** The matching message and its position in the child's stream. */
    nextMessage,
    /** The params of the next such request from the child that matches. */
    nextRequest: nextParams('request'),
    /** The params of the next such notification from the child that matches. */
    nextNotification: nextParams('notification'),
  };
}
