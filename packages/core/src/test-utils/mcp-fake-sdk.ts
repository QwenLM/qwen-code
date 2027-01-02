/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { vi } from 'vitest';

/**
 * A stand-in for the MCP SDK client and its stdio transport, for tests that
 * run the real pool, managers and registries. A test file mocks the two SDK
 * modules with the factories below; this module imports nothing of the code
 * under test, so the factories can load it while that code is being loaded.
 */

/** One connection a fake client opened, named after the server it reached. */
export interface FakeConnection {
  /** What it has listed since it connected last. */
  listed?: Set<'prompts' | 'resources' | 'tools'>;
  /** Ends it from the server's side by closing the transport. */
  hangUp?: () => void;
  target: string;
  closed: boolean;
  /** How often it connected: a client is used again by a restart. */
  opened?: number;
  /** Ends it from the server's side; a quiet end is only seen by calls. */
  drop?: (quiet: boolean) => void;
}

/** A local server process: alive from the start of a connect until killed. */
export interface FakeProcess {
  target: string;
  close: () => Promise<void>;
  onKill?: () => void;
}

export const fake = {
  /** Connections that are open, by the server they reached. */
  live: new Set<FakeConnection>(),
  /** Local server processes that were started and not killed. */
  processes: new Set<FakeProcess>(),
  /** Connects of a target wait for these, one each, in order. */
  gates: new Map<string, Array<Promise<void>>>(),
  /** Bumped to make a server list other tools from now on. */
  version: new Map<string, number>(),
  connects: [] as string[],
  /** Connections the code under test closed, also after they had ended. */
  closes: [] as string[],
  /** Connects that got as far as an open connection. */
  connected: [] as string[],
  /** Targets a connect to which failed by itself. */
  failed: new Set<string>(),
  /** Targets whose next connection closes while it lists what it has. */
  hangsUp: new Set<string>(),
  /** Targets that accept connections and refuse to list anything on them. */
  forbidden: new Set<string>(),
  /** How long a connect without a gate takes, and whether it fails. */
  plan: (_target: string): { ticks: number; fail: boolean | Error } => ({
    ticks: 0,
    fail: false,
  }),
  /** Answers a tool call that reached a server; `lost` rejects without it. */
  call: async (
    _connection: FakeConnection,
    _args: Record<string, unknown>,
    _lost: Promise<never>,
  ): Promise<void> => {},
};

export function resetFake(): void {
  fake.live.clear();
  fake.processes.clear();
  fake.gates.clear();
  fake.version.clear();
  fake.connects.length = 0;
  fake.closes.length = 0;
  fake.connected.length = 0;
  fake.failed.clear();
  fake.hangsUp.clear();
  fake.forbidden.clear();
  fake.plan = () => ({ ticks: 0, fail: false });
  fake.call = async () => {};
}

/** Holds the next connect to `target` until `open()` or `fail()`. */
export function holdConnect(target: string) {
  let open: () => void = () => {};
  let fail: (error: Error) => void = () => {};
  const gate = new Promise<void>((resolve, reject) => {
    open = resolve;
    fail = reject;
  });
  gate.catch(() => {});
  const queue = fake.gates.get(target) ?? [];
  queue.push(gate);
  fake.gates.set(target, queue);
  return { open, fail: () => fail(new Error(`${target} is down`)) };
}

function fakeClient() {
  const self: FakeConnection & Record<string, unknown> = {
    target: '',
    closed: false,
  };
  let stop: (error: Error) => void = () => {};
  let stopped: Promise<never>;
  let process: FakeProcess | undefined;
  const toolName = () =>
    `${self.target}_v${fake.version.get(self.target) ?? 0}`;
  let forbidden = false;
  const list = (kind: 'prompts' | 'resources' | 'tools') => {
    if (!fake.live.has(self)) throw new Error('Connection closed');
    if (forbidden) {
      fake.failed.add(self.target);
      throw Object.assign(new Error('Forbidden'), { status: 403 });
    }
    self.listed?.add(kind);
  };
  const readResource = async ({ uri }: { uri: string }) => ({
    contents: [{ uri, text: `resource from ${self.target}` }],
  });
  Object.assign(self, {
    connect: async (
      transport: Partial<FakeProcess> & { url?: URL; _url?: URL },
    ) => {
      const url = transport._url ?? transport.url;
      self.target =
        transport.target ??
        (url ? new URL(String(url)).pathname.slice(1) : 'sdk');
      self.closed = false;
      fake.connects.push(self.target);
      stopped = new Promise<never>((_, reject) => {
        stop = reject;
      });
      stopped.catch(() => {});
      if (transport.target !== undefined) {
        // Starting the transport starts the process, as the SDK does; only
        // closing the transport ends it.
        process = transport as FakeProcess;
        process.onKill = () => stop(new Error('Connection closed'));
        fake.processes.add(process);
      }
      const gate = fake.gates.get(self.target)?.shift();
      try {
        if (gate) await Promise.race([gate, stopped]);
      } catch (error) {
        if (!self.closed) fake.failed.add(self.target);
        throw error;
      }
      self.listed = new Set();
      forbidden = fake.forbidden.has(self.target);
      const plan = fake.plan(self.target);
      for (let i = 0; i < plan.ticks; i++) {
        await Promise.race([
          new Promise((resolve) => setImmediate(resolve)),
          stopped,
        ]);
      }
      if (plan.fail) {
        fake.failed.add(self.target);
        throw plan.fail === true
          ? new Error(`${self.target} is down`)
          : plan.fail;
      }
      self.opened = (self.opened ?? 0) + 1;
      fake.live.add(self);
      fake.connected.push(self.target);
    },
    close: async () => {
      fake.closes.push(self.target);
      self.closed = true;
      fake.live.delete(self);
      stop(new Error('Connection closed'));
      await process?.close();
    },
    drop: (quiet: boolean) => {
      fake.live.delete(self);
      if (process) fake.processes.delete(process);
      stop(new Error('Connection closed'));
      if (!quiet) {
        (self['onerror'] as (error: Error) => void)(new Error('EPIPE'));
      }
    },
    callTool: async (params: { arguments?: Record<string, unknown> }) => {
      if (!fake.live.has(self)) throw new Error('Not connected');
      await fake.call(self, params.arguments ?? {}, stopped);
      return { content: [{ type: 'text', text: self.target }] };
    },
    registerCapabilities: vi.fn(),
    setRequestHandler: vi.fn(),
    setNotificationHandler: vi.fn(),
    getServerCapabilities: () => ({ tools: {}, resources: {}, prompts: {} }),
    getInstructions: () => `use ${self.target}`,
    readResource,
    request: async (request: { method: string; params?: { uri: string } }) => {
      if (request.method === 'prompts/list') {
        list('prompts');
        if (fake.hangsUp.delete(self.target)) {
          self.hangUp?.();
          throw new Error('Connection closed');
        }
        return { prompts: [{ name: toolName() }] };
      }
      if (request.method === 'resources/list') {
        list('resources');
        return {
          resources: [{ uri: `x://${toolName()}`, name: toolName() }],
        };
      }
      if (request.method === 'resources/read' && request.params) {
        return readResource(request.params);
      }
      throw Object.assign(new Error('Method not found'), { code: -32601 });
    },
    listResources: async () => ({
      resources: [{ uri: `x://${toolName()}`, name: toolName() }],
    }),
    listPrompts: async () => ({ prompts: [{ name: toolName() }] }),
    listTools: async () => ({
      tools: [{ name: toolName(), annotations: { readOnlyHint: true } }],
    }),
  });
  const end = self.drop!;
  const close = () => (self['onclose'] as () => void)();
  self.hangUp = () => {
    end(true);
    close();
  };
  // The end of a process closes its transport as well, unless it is to be
  // quiet. An end during the listing always does: a listing that fails without
  // it leaves the server connected with what the other listings returned.
  self.drop = (quiet) => {
    end(quiet);
    if (self.listed?.size !== 3 || (process && !quiet)) close();
  };
  const listTools = self['listTools'] as () => Promise<unknown>;
  self['listTools'] = async () => {
    list('tools');
    return listTools();
  };
  return self;
}

/** Factory for `vi.mock('@modelcontextprotocol/client', ...)`. */
export async function fakeClientModule(
  importOriginal: () => Promise<unknown>,
): Promise<Record<string, unknown>> {
  return {
    ...((await importOriginal()) as Record<string, unknown>),
    Client: vi.fn(fakeClient),
  };
}

/** Factory for `vi.mock('@modelcontextprotocol/client/stdio', ...)`. */
export function fakeStdioModule(): Record<string, unknown> {
  return {
    StdioClientTransport: vi.fn((params: { command: string }) => {
      const process: FakeProcess = {
        target: params.command,
        close: async () => {
          fake.processes.delete(process);
          process.onKill?.();
        },
      };
      return process;
    }),
  };
}

/** Implementation for the mocked `mcpToTool` of `@google/genai`. */
export function fakeMcpToTool(client: {
  listTools: () => Promise<{ tools: Array<{ name: string }> }>;
}) {
  return {
    tool: async () => ({
      functionDeclarations: (await client.listTools()).tools.map((tool) => ({
        name: tool.name,
        parametersJsonSchema: { type: 'object' },
      })),
    }),
  };
}
