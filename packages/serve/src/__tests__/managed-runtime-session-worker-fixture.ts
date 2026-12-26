/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach } from 'vitest';
import type { SessionUpdate } from '@agentclientprotocol/sdk';
import type { BridgeExecutionEngine } from '@qwen-code/acp-bridge/bridgeOptions';
import type { AcpChannel, ChannelFactory } from '@qwen-code/acp-bridge/channel';
import { ProcessRegistry } from '@qwen-code/acp-bridge/processRegistry';
import { createSpawnChannelFactory } from '@qwen-code/acp-bridge/spawnChannel';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  createAcpSessionBridge,
  type AcpSessionBridge,
} from '../acp-session-bridge.js';
import { createManagedEngineChannelFactory } from '../managed-engine-channel-factory.js';

// Real `qwen --acp` children and their Runtime workers, run from source
// through tsx; workspace packages resolve to their sources too.
export const CLI_ENTRY = fileURLToPath(
  new URL('../../../cli/src/cli.ts', import.meta.url),
);
export const CLI_TSCONFIG = fileURLToPath(
  new URL('../../../cli/tsconfig.json', import.meta.url),
);
export const TSX_LOADER = pathToFileURL(
  createRequire(import.meta.url).resolve('tsx/esm'),
).href;
const MODEL = 'm5-fixture';

type ModelTurn =
  | { readonly text: string }
  | {
      readonly toolCalls: ReadonlyArray<{
        readonly name: string;
        readonly args: Record<string, unknown>;
      }>;
    };

interface ModelRequest {
  readonly stream?: boolean;
  readonly tools?: Array<{ function?: { name?: string } }>;
  readonly messages?: Array<{ role?: string; content?: unknown }>;
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** The command lines of every process below `root`. */
export function descendantArgs(root: number): string[] {
  const children = new Map<number, Array<{ pid: number; args: string }>>();
  for (const line of execFileSync('ps', ['-eo', 'pid=,ppid=,args='], {
    encoding: 'utf8',
    // A loaded CI shard's process table exceeds execFileSync's 1 MiB default.
    maxBuffer: 16 * 1024 * 1024,
  }).split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/u.exec(line);
    if (!match) continue;
    const parent = Number(match[2]);
    const siblings = children.get(parent) ?? [];
    siblings.push({ pid: Number(match[1]), args: match[3]! });
    children.set(parent, siblings);
  }
  const found: string[] = [];
  const pending = [root];
  while (pending.length > 0) {
    for (const child of children.get(pending.pop()!) ?? []) {
      found.push(child.args);
      pending.push(child.pid);
    }
  }
  return found;
}

export async function waitFor<T>(
  probe: () => Promise<T | undefined> | T | undefined,
  timeoutMs = 20_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() >= deadline) throw new Error('Timed out waiting.');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

export function useManagedRuntimeWorker() {
  let root: string;
  let workspace: string;
  let server: Server;
  let turns: ModelTurn[];
  let modelRequests: ModelRequest[];
  let bridge: AcpSessionBridge | undefined;
  let registry: ProcessRegistry;
  let sourceEnv: NodeJS.ProcessEnv;
  let settingsFile: string;
  let started: Record<BridgeExecutionEngine, AcpChannel[]>;
  const strayPids: number[] = [];

  beforeEach(async () => {
    root = await realpath(await mkdtemp(path.join(tmpdir(), 'qwen-m5-')));
    workspace = path.join(root, 'workspace');
    const qwenHome = path.join(root, 'config');
    await mkdir(workspace);
    await mkdir(qwenHome);
    turns = [];
    modelRequests = [];
    let callSequence = 0;
    server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      // The local context-window probe sends bodyless GET /v1/models and
      // GET /props; this mock only serves chat completions.
      if (req.method !== 'POST') {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end('{}');
        return;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString()) as ModelRequest;
      // 非流式的后台提取也会声明结构化输出工具，不能消耗主会话预设的回复。
      const conversation = body.stream === true && body.tools !== undefined;
      if (conversation) modelRequests.push(body);
      const turn = (conversation ? turns.shift() : undefined) ?? {
        text: 'DONE',
      };
      const deltas: Array<[Record<string, unknown>, string | null]> =
        'text' in turn
          ? [
              [{ role: 'assistant', content: turn.text }, null],
              [{}, 'stop'],
            ]
          : [
              [
                {
                  role: 'assistant',
                  tool_calls: turn.toolCalls.map((call, index) => ({
                    index,
                    id: `call_${++callSequence}`,
                    type: 'function',
                    function: {
                      name: call.name,
                      arguments: JSON.stringify(call.args),
                    },
                  })),
                },
                null,
              ],
              [{}, 'tool_calls'],
            ];
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      for (const [delta, finishReason] of deltas) {
        res.write(
          `data: ${JSON.stringify({
            id: 'fixture',
            object: 'chat.completion.chunk',
            created: 0,
            model: MODEL,
            choices: [{ index: 0, delta, finish_reason: finishReason }],
          })}\n\n`,
        );
      }
      res.end('data: [DONE]\n\n');
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No address');
    const baseUrl = `http://127.0.0.1:${address.port}/v1`;
    settingsFile = path.join(qwenHome, 'settings.json');
    await writeFile(
      settingsFile,
      JSON.stringify({
        security: { auth: { selectedType: 'openai' } },
        model: { name: MODEL },
        // Every file write and command asks, so the host's approval flow is
        // visible to the test.
        tools: { approvalMode: 'default' },
        telemetry: { enabled: false },
        privacy: { usageStatisticsEnabled: false },
        modelProviders: {
          openai: [{ id: MODEL, envKey: 'OPENAI_API_KEY', baseUrl }],
        },
      }),
    );
    sourceEnv = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.startsWith('VITEST')),
    );
    Object.assign(sourceEnv, {
      HOME: root,
      QWEN_HOME: qwenHome,
      QWEN_RUNTIME_DIR: path.join(root, 'runtime'),
      QWEN_CLI_ENTRY: CLI_ENTRY,
      NODE_OPTIONS: `--import ${TSX_LOADER}`,
      TSX_TSCONFIG_PATH: CLI_TSCONFIG,
      OPENAI_API_KEY: 'm5-fixture-key',
      OPENAI_BASE_URL: baseUrl,
      NO_PROXY: '127.0.0.1,localhost',
      no_proxy: '127.0.0.1,localhost',
      NO_COLOR: '1',
    });
    registry = new ProcessRegistry();
    started = { legacy: [], managed: [] };
    const record =
      (
        target: BridgeExecutionEngine,
        factory: ChannelFactory,
      ): ChannelFactory =>
      async (...args) => {
        const channel = await factory(...args);
        started[target].push(channel);
        return channel;
      };
    const options = { sourceEnv, processRegistry: registry };
    bridge = createAcpSessionBridge({
      boundWorkspace: workspace,
      sessionScope: 'thread',
      channelIdleTimeoutMs: 0,
      initializeTimeoutMs: 60_000,
      executionEngines: {
        legacy: record('legacy', createSpawnChannelFactory(options)),
        managed: record('managed', createManagedEngineChannelFactory(options)),
        select: () => 'managed',
      },
    });
  });

  afterEach(async () => {
    await bridge?.shutdown();
    bridge = undefined;
    await registry.shutdown();
    for (const pid of strayPids.splice(0)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Already gone.
      }
    }
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  });

  async function newSession(): Promise<string> {
    const session = await bridge!.spawnOrAttach({
      workspaceCwd: workspace,
      sessionScope: 'thread',
    });
    return session.sessionId;
  }

  /** Sends a prompt, approving every permission the host asks for. */
  async function prompt(sessionId: string, updates?: SessionUpdate[]) {
    const permissions: string[] = [];
    const events = bridge!.subscribeEvents(sessionId);
    const watching = (async () => {
      for await (const event of events) {
        if (event.type === 'permission_request') {
          const data = event.data as {
            requestId: string;
            toolCall: { _meta?: { toolName?: string } };
            options: Array<{ optionId: string; kind: string }>;
          };
          permissions.push(data.toolCall._meta?.toolName ?? '');
          bridge!.respondToPermission(data.requestId, {
            outcome: {
              outcome: 'selected',
              optionId: data.options.find(
                (option) => option.kind === 'allow_once',
              )!.optionId,
            },
          });
        }
        if (event.type === 'session_update' && updates) {
          updates.push((event.data as { update: SessionUpdate }).update);
        }
        if (event.type === 'turn_complete' || event.type === 'turn_error') {
          return;
        }
      }
    })();
    try {
      const response = await bridge!.sendPrompt(sessionId, {
        sessionId,
        prompt: [{ type: 'text', text: 'go' }],
      });
      await watching;
      return { stopReason: response.stopReason, permissions };
    } finally {
      if (updates) await watching;
      else void watching.catch(() => undefined);
    }
  }

  /** The session's Managed Session log, as the child left it. */
  async function readManagedLog(sessionId: string): Promise<string> {
    const transcript = new SessionService(workspace, {
      runtimeBaseDir: path.join(root, 'runtime'),
    }).getSessionTranscriptPath(sessionId);
    return waitFor(async () => {
      const text = await readFile(transcript, 'utf8').catch(() => undefined);
      return text !== undefined && text.length > 0 ? text : undefined;
    });
  }

  /** A shell command that records the worker's pid, command and parent. */
  function recordWorker(file: string, then = ''): Record<string, unknown> {
    return {
      command:
        `printf '%s\\n%s\\n%s\\n' "$PPID" "$(ps -o ppid= -p "$PPID" | tr -d ' ')"` +
        ` "$(ps -o args= -p "$PPID")" > ${JSON.stringify(file)}${then}`,
      description: 'record the worker',
    };
  }

  async function readWorker(file: string) {
    const [pid, parent, args] = await waitFor(async () => {
      const lines = (await readFile(file, 'utf8').catch(() => '')).split('\n');
      return lines.length >= 3 && lines[2] ? lines : undefined;
    });
    const worker = { pid: Number(pid), parent: Number(parent), args };
    strayPids.push(worker.pid);
    return worker;
  }

  return {
    newSession,
    prompt,
    readManagedLog,
    recordWorker,
    readWorker,
    strayPids,
    current: () => ({
      root,
      workspace,
      server,
      turns,
      modelRequests,
      registry,
      settingsFile,
      started,
      get bridge() {
        return bridge;
      },
      set bridge(value: AcpSessionBridge | undefined) {
        bridge = value;
      },
    }),
  };
}
