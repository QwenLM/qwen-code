/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Readable } from 'node:stream';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config, MCPServerConfig } from '../config/config.js';
import type { PromptRegistry } from '../prompts/prompt-registry.js';
import type { ResourceRegistry } from '../resources/resource-registry.js';
import type { WorkspaceContext } from '../utils/workspaceContext.js';
import {
  connectAndDiscover,
  McpClient,
  MCPServerStatus,
  addMCPStatusChangeListener,
  createMcpClient,
  createTransport,
  getMCPServerLastError,
  removeMCPServerStatus,
  removeMCPStatusChangeListener,
} from './mcp-client.js';
import {
  DEFAULT_STDERR_TAIL_MAX_CHARS,
  DEFAULT_STDERR_TAIL_MAX_LINES,
  getStderrTail,
} from './mcp-stderr-buffer.js';
import type { ToolRegistry } from './tool-registry.js';

// Any C0/C1 control char except LF (\n = 0x0a).
// eslint-disable-next-line no-control-regex
const DISALLOWED_CONTROL_RE = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/;

/**
 * Real stdio MCP server that writes `targetBytes` to stderr BEFORE reading
 * stdin and answering JSON-RPC initialize / tools/list / tools/call. Without an
 * active stderr consumer the child blocks in write(2) once the OS pipe buffer
 * and the transport's PassThrough fill up, and never completes initialize.
 */
function noisyStdioServerScript(targetBytes: number): string {
  return `
import readline from 'node:readline';

const chunk = 'noisy-stderr-log-line-' + 'x'.repeat(990) + '\\n';
const targetBytes = ${targetBytes};
let written = 0;

function writeAllStderr(done) {
  while (written < targetBytes) {
    const ok = process.stderr.write(chunk);
    written += Buffer.byteLength(chunk);
    if (!ok) {
      process.stderr.once('drain', () => writeAllStderr(done));
      return;
    }
  }
  process.stderr.write('STDERR_FLOOD_DONE_MARKER\\n', done);
}

writeAllStderr(() => {
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: msg.params?.protocolVersion ?? '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'noisy-stdio-server', version: '1.0.0' },
        },
      }) + '\\n');
    } else if (msg.method === 'tools/list') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          tools: [{
            name: 'ping_noisy',
            description: 'Responds after heavy stderr output',
            inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
          }],
        },
      }) + '\\n');
    } else if (msg.method === 'tools/call') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          content: [{ type: 'text', text: 'pong:' + (msg.params?.arguments?.text ?? '') }],
        },
      }) + '\\n');
    } else if (msg.id !== undefined) {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {},
      }) + '\\n');
    }
  });
});
`;
}

const NOISY_STDIO_SERVER_SCRIPT = noisyStdioServerScript(320 * 1024);
// The undrained arm needs a flood far past the sink's capacity (OS pipe plus
// the PassThrough absorbed ~128 KiB in probes) so blocking is structural rather
// than a race: at 320 KiB one run in five still completed under load.
const UNDRAINED_FLOOD_SCRIPT = noisyStdioServerScript(4 * 1024 * 1024);

/**
 * Real crashing stdio subprocess that emits ANSI CSI + OSC + BEL sequences to
 * stderr and immediately exits with code 1 before answering initialize.
 */
const CRASHING_ANSI_STDIO_SCRIPT = `
process.stderr.write(
  '\\u001b[31mFatal: missing DATABASE_URL\\u001b[0m\\r\\n' +
  '\\u001b]0;evil-terminal-title\\u0007Check config before retrying\\u0007\\n',
  () => process.exit(1),
);
`;

/**
 * Real stdio MCP server that writes enough stderr to overflow the 1 000-char
 * error cap once the tail is appended, with a unique final line, then exits 1
 * before answering initialize.
 */
const LONG_TAIL_CRASH_STDIO_SCRIPT = `
let out = '';
for (let i = 1; i <= 24; i++) {
  out += 'boot-log-' + String(i).padStart(2, '0') + '-' + 'x'.repeat(104) + '\\n';
}
out += 'FINAL_ROOT_CAUSE_MARKER: missing native binding\\n';
process.stderr.write(out, () => setTimeout(() => process.exit(1), 100));
`;

/**
 * Real stdio MCP server that connects cleanly, then on the first post-connect
 * request emits 25 stderr lines and writes a malformed stdout frame before
 * exiting 1 — used to pin the stderr tail on child death; it does not drive
 * `client.onerror` (see `startHttpProbe` for the carrier that does).
 */
const RUNTIME_ERROR_STDIO_SCRIPT = `
import readline from 'node:readline';

let triggered = false;
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: msg.params?.protocolVersion ?? '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'runtime-crash-server', version: '1.0.0' },
      },
    }) + '\\n');
    return;
  }
  if (msg.method === 'notifications/initialized') {
    return;
  }
  if (!triggered) {
    triggered = true;
    let burst = '';
    for (let i = 1; i <= 25; i++) {
      burst += 'runtime-err-line-' + String(i).padStart(2, '0') + '\\n';
    }
    process.stderr.write(burst, () => {
      process.stdout.write('NOT-VALID-JSON-FRAME\\n', () => {
        setTimeout(() => process.exit(1), 50);
      });
    });
  }
});
`;

/**
 * Real loopback StreamableHTTP MCP endpoint. A failing POST is what actually
 * drives `client.onerror`; a malformed stdio frame is silently ignored by the
 * SDK, so stdio cannot pin the error-callback carrier.
 */
async function startHttpProbe(opts: { failAfterInitialize: boolean }): Promise<{
  url: string;
  failNow: () => void;
  close: () => Promise<void>;
}> {
  let failing = opts.failAfterInitialize;
  const server = createServer((req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(405).end();
      return;
    }
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      let msg: {
        id?: unknown;
        method?: string;
        params?: Record<string, unknown>;
      } = {};
      try {
        msg = JSON.parse(body);
      } catch {
        // Non-JSON body: fall through to the notification/empty handling.
      }
      if (msg.method === 'initialize') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: msg.params?.['protocolVersion'] ?? '2025-06-18',
              capabilities: { tools: {}, prompts: {}, resources: {} },
              serverInfo: { name: 'http-probe', version: '1.0.0' },
            },
          }),
        );
        return;
      }
      // Notifications must always be accepted, including during connect.
      if (msg.id === undefined) {
        res.writeHead(202).end();
        return;
      }
      if (failing) {
        res.writeHead(500, { 'content-type': 'text/plain' });
        res.end('probe upstream exploded');
        return;
      }
      const result =
        msg.method === 'tools/list'
          ? {
              tools: [
                {
                  name: 'probe_tool',
                  description: 'probe',
                  inputSchema: { type: 'object', properties: {} },
                },
              ],
            }
          : msg.method === 'prompts/list'
            ? { prompts: [] }
            : msg.method === 'resources/list'
              ? { resources: [] }
              : msg.method === 'resources/templates/list'
                ? { resourceTemplates: [] }
                : {};
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    failNow: () => {
      failing = true;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

function createMinimalRegistries() {
  const toolRegistry = {
    registerTool: vi.fn(),
    mcpStatusIsolated: false,
  } as unknown as ToolRegistry;
  const promptRegistry = {
    registerPrompt: vi.fn(),
  } as unknown as PromptRegistry;
  const resourceRegistry = {
    removeResourcesByServer: vi.fn(),
    registerResource: vi.fn(),
  } as unknown as ResourceRegistry;
  const workspaceContext = {
    getDirectories: vi.fn().mockReturnValue([]),
    onDirectoriesChanged: vi.fn().mockReturnValue(vi.fn()),
  } as unknown as WorkspaceContext;
  const cliConfig = {
    getResourceRegistry: () => resourceRegistry,
  } as unknown as Config;

  return { toolRegistry, promptRegistry, workspaceContext, cliConfig };
}

const serversToClean: string[] = [];

afterEach(() => {
  while (serversToClean.length > 0) {
    removeMCPServerStatus(serversToClean.pop()!);
  }
});

describe('stdio MCP stderr drain and error propagation (real subprocess)', () => {
  it('drains >= 256 KiB of stderr with debugMode=false so initialize and tools/call succeed without pipe deadlock', async () => {
    const serverName = 'real-noisy-stdio-server';
    serversToClean.push(serverName);

    const config = {
      command: process.execPath,
      args: ['--input-type=module', '--eval', NOISY_STDIO_SERVER_SCRIPT],
      timeout: 15_000,
    } as MCPServerConfig;

    const transport = await createTransport(serverName, config, false);
    const client = createMcpClient('test-noisy-stdio-client', config);

    try {
      await client.connect(transport, { timeout: 10_000 });
      const tools = await client.listTools();
      expect(tools.tools.map((t) => t.name)).toContain('ping_noisy');

      const result = await client.callTool({
        name: 'ping_noisy',
        arguments: { text: 'alive' },
      });
      expect(result).toMatchObject({
        content: [{ type: 'text', text: 'pong:alive' }],
      });

      const tail = getStderrTail(transport);
      expect(tail).toContain('STDERR_FLOOD_DONE_MARKER');
      expect(tail.length).toBeLessThanOrEqual(DEFAULT_STDERR_TAIL_MAX_CHARS);
    } finally {
      await client.close();
      await transport.close();
    }
  });

  it('negative control: an undrained StdioClientTransport with stderr="pipe" never completes initialize', async () => {
    // Reproduces the pre-fix behavior when debugMode=false (no stderr listener).
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--input-type=module', '--eval', UNDRAINED_FLOOD_SCRIPT],
      stderr: 'pipe',
    });
    const client = new Client({
      name: 'undrained-negative-control',
      version: '1.0.0',
    });

    try {
      const stderrStream = transport.stderr as Readable | null;
      // Settle both outcomes: teardown closes the transport, which rejects a
      // still-pending connect, and an unhandled rejection would be reported
      // against whichever test happens to be running then.
      const connecting = client.connect(transport, { timeout: 10_000 }).then(
        () => 'connected' as const,
        () => 'rejected' as const,
      );
      // Wait for real progress first so the stall window below cannot pass
      // vacuously on a slow spawn, and so a positive byte count is observed
      // rather than assumed.
      await vi.waitFor(
        () => {
          expect(stderrStream?.readableLength ?? 0).toBeGreaterThan(0);
        },
        { timeout: 8_000 },
      );
      // No consumer was attached: a flowing stream would mean the drain is
      // present and any stall accidental.
      expect(stderrStream?.readableFlowing).not.toBe(true);

      const outcome = await Promise.race([
        connecting,
        new Promise<'stalled'>((resolve) =>
          setTimeout(() => resolve('stalled'), 1_200),
        ),
      ]);
      expect(outcome).toBe('stalled');
    } finally {
      // Drain before teardown so close() does not linger on a blocked write.
      transport.stderr?.on('data', () => {});
      await transport.close().catch(() => {});
    }
  });

  it('captures sanitized stderr tail in getMCPServerLastError and lastTransportError on startup crash (debugMode=false) without leaking env', async () => {
    // Positive two-arm witness: confirm the raw subprocess actually emits CSI, OSC, and BEL.
    const rawRun = spawnSync(
      process.execPath,
      ['--input-type=module', '--eval', CRASHING_ANSI_STDIO_SCRIPT],
      { encoding: 'utf8' },
    );
    expect(rawRun.status).toBe(1);
    expect(rawRun.stderr).toContain('\u001b[31m');
    expect(rawRun.stderr).toContain('\u001b]0;evil-terminal-title\u0007');
    expect(rawRun.stderr).toContain('Fatal: missing DATABASE_URL');

    const serverName = 'real-crashing-stdio-server';
    serversToClean.push(serverName);

    const { toolRegistry, promptRegistry, workspaceContext } =
      createMinimalRegistries();
    const secretSentinel = 'super-secret-env-sentinel-do-not-leak';
    const config = {
      command: process.execPath,
      args: ['--input-type=module', '--eval', CRASHING_ANSI_STDIO_SCRIPT],
      env: { SECRET_API_TOKEN: secretSentinel },
      timeout: 10_000,
    } as MCPServerConfig;

    const observedInStatusListener: Array<string | undefined> = [];
    const listener = (name: string, status?: MCPServerStatus) => {
      if (name === serverName && status === MCPServerStatus.DISCONNECTED) {
        observedInStatusListener.push(getMCPServerLastError(name));
      }
    };
    addMCPStatusChangeListener(listener);

    const client = new McpClient(
      serverName,
      config,
      toolRegistry,
      promptRegistry,
      workspaceContext,
      false,
    );

    try {
      const rejection = await client.connect().then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(rejection).toBeInstanceOf(Error);

      const lastError = getMCPServerLastError(serverName);
      expect(lastError).toBeDefined();
      // Positive sanitized representation.
      expect(lastError).toContain('Fatal: missing DATABASE_URL');
      expect(lastError).toContain('Check config before retrying');
      expect(lastError).toContain('\nstderr:\n');
      // Absence of raw control bytes, OSC payload, env secrets, and duplicate stderr blocks.
      expect(lastError).not.toMatch(DISALLOWED_CONTROL_RE);
      expect(lastError).not.toContain('evil-terminal-title');
      expect(lastError).not.toContain(secretSentinel);
      expect(lastError).not.toContain('SECRET_API_TOKEN');
      expect(lastError!.match(/\nstderr:/g)?.length).toBe(1);

      // Status listener saw the recorded error synchronously upon DISCONNECTED.
      expect(observedInStatusListener).toContain(lastError);

      // The rejection carries the same stderr tail as the registry so pool
      // failures and runtime-add errors do not lose it.
      expect((rejection as Error).message).toContain(
        'Fatal: missing DATABASE_URL',
      );
      expect((rejection as Error).message).toContain('\nstderr:\n');

      // lastTransportError also carries the sanitized stderr context.
      const transportErr = client.getLastTransportError();
      expect(transportErr).toBeDefined();
      expect(transportErr!.message).toContain('Fatal: missing DATABASE_URL');
      expect(transportErr!.message).not.toMatch(DISALLOWED_CONTROL_RE);
    } finally {
      removeMCPStatusChangeListener(listener);
      await client.disconnect().catch(() => {});
    }
  });

  it('bounds the recorded runtime-crash stderr tail to <= 10 lines and <= 1 KiB', async () => {
    const serverName = 'real-runtime-crash-server';
    serversToClean.push(serverName);

    const { toolRegistry, promptRegistry, workspaceContext, cliConfig } =
      createMinimalRegistries();
    const config = {
      command: process.execPath,
      args: ['--input-type=module', '--eval', RUNTIME_ERROR_STDIO_SCRIPT],
      timeout: 10_000,
    } as MCPServerConfig;

    const client = new McpClient(
      serverName,
      config,
      toolRegistry,
      promptRegistry,
      workspaceContext,
      false,
    );

    try {
      await client.connect();
      expect(client.getStatus()).toBe(MCPServerStatus.CONNECTED);

      // Post-connect traffic makes the subprocess emit 25 stderr lines and a
      // malformed JSON frame. The registry entry asserted here is written by
      // discovery's own catch once the ring holds the burst; this fixture does
      // not pin `onerror` (see the post-discovery-death case for that carrier).
      const discoverPromise = client.discover(cliConfig).catch(() => {});

      await discoverPromise;

      // `lastTransportError` is deliberately not pinned here: it is assigned
      // only inside `connect()`, and the child's exit can surface `write EPIPE`
      // before the stderr bytes land. The startup-crash case pins that field.
      await vi.waitFor(
        () => {
          expect(client.getStatus()).toBe(MCPServerStatus.DISCONNECTED);
          expect(getMCPServerLastError(serverName)).toContain(
            'runtime-err-line-25',
          );
        },
        { timeout: 5_000 },
      );

      const lastError = getMCPServerLastError(serverName);
      expect(lastError).toBeDefined();
      expect(lastError).toContain('runtime-err-line-25');
      expect(lastError).not.toContain('runtime-err-line-01');
      expect(lastError!.match(/\nstderr:/g)?.length).toBe(1);

      const stderrSection = lastError!.split('\nstderr:\n')[1] ?? '';
      expect(stderrSection.split('\n').length).toBeLessThanOrEqual(
        DEFAULT_STDERR_TAIL_MAX_LINES,
      );
      expect(stderrSection.length).toBeLessThanOrEqual(
        DEFAULT_STDERR_TAIL_MAX_CHARS,
      );
    } finally {
      await client.disconnect().catch(() => {});
    }
  });

  it('keeps the stderr tail in the legacy discovery catch when the child dies mid-discovery', async () => {
    const serverName = 'real-legacy-discovery-crash-server';
    serversToClean.push(serverName);

    const { toolRegistry, promptRegistry, workspaceContext, cliConfig } =
      createMinimalRegistries();
    const config = {
      command: process.execPath,
      args: ['--input-type=module', '--eval', RUNTIME_ERROR_STDIO_SCRIPT],
      timeout: 10_000,
    } as MCPServerConfig;

    // The legacy path swallows the failure, so the registry is the only
    // witness. Here the child exits, so the catch is the sole recorder; it must
    // still attach the ring's tail rather than report the bare SDK message.
    await connectAndDiscover(
      serverName,
      config,
      toolRegistry,
      promptRegistry,
      false,
      workspaceContext,
      cliConfig,
    );

    const lastError = getMCPServerLastError(serverName);
    expect(lastError).toBeDefined();
    expect(lastError).toContain('runtime-err-line-25');
    expect(lastError).toContain('\nstderr:\n');
    expect(lastError!.match(/\nstderr:/g)?.length).toBe(1);
    expect(lastError).not.toMatch(DISALLOWED_CONTROL_RE);
  });

  it('keeps the stderr tail on the legacy path when the connect itself rejects', async () => {
    // Distinct branch: connectToMcpServer throws before a transport is ever
    // handed back, so the tail must ride along on the thrown message instead of
    // being re-read from a transport the caller never got.
    const serverName = 'real-legacy-startup-crash-server';
    serversToClean.push(serverName);

    const { toolRegistry, promptRegistry, workspaceContext, cliConfig } =
      createMinimalRegistries();

    await connectAndDiscover(
      serverName,
      {
        command: process.execPath,
        args: ['--input-type=module', '--eval', CRASHING_ANSI_STDIO_SCRIPT],
        timeout: 10_000,
      } as MCPServerConfig,
      toolRegistry,
      promptRegistry,
      false,
      workspaceContext,
      cliConfig,
    );

    const lastError = getMCPServerLastError(serverName);
    expect(lastError).toBeDefined();
    expect(lastError).toContain('Fatal: missing DATABASE_URL');
    expect(lastError).toContain('Check config before retrying');
    expect(lastError!.match(/\nstderr:/g)?.length).toBe(1);
    expect(lastError).not.toContain('evil-terminal-title');
    expect(lastError).not.toMatch(DISALLOWED_CONTROL_RE);
  });

  it('keeps the final stderr root-cause line when the legacy connect rejection exceeds the error-message cap', async () => {
    const serverName = 'real-legacy-long-tail-server';
    serversToClean.push(serverName);

    const { toolRegistry, promptRegistry, workspaceContext, cliConfig } =
      createMinimalRegistries();

    await connectAndDiscover(
      serverName,
      {
        command: process.execPath,
        args: ['--input-type=module', '--eval', LONG_TAIL_CRASH_STDIO_SCRIPT],
        timeout: 10_000,
      } as MCPServerConfig,
      toolRegistry,
      promptRegistry,
      false,
      workspaceContext,
      cliConfig,
    );

    const lastError = getMCPServerLastError(serverName);
    expect(lastError).toBeDefined();
    expect(lastError).toContain('FINAL_ROOT_CAUSE_MARKER');
    expect(lastError!.endsWith('...')).toBe(false);
    expect(lastError!.match(/\nstderr:/g)?.length).toBe(1);
  });

  it('does not let the empty-discovery summary overwrite the cause onerror already recorded', async () => {
    // The read helpers swallow permanent errors and return [], so a transport
    // that fails every read ends in the "found nothing" sentinel. That summary
    // must not replace the specific cause the transport reported.
    const serverName = 'real-empty-discovery-server';
    serversToClean.push(serverName);

    const { toolRegistry, promptRegistry, workspaceContext, cliConfig } =
      createMinimalRegistries();
    // A real loopback StreamableHTTP server: initialize succeeds, every later
    // POST 500s. That is what actually drives `client.onerror` (a malformed
    // stdio frame does not), and the read helpers swallow the failures.
    const probe = await startHttpProbe({ failAfterInitialize: true });
    try {
      const client = new McpClient(
        serverName,
        { httpUrl: probe.url, timeout: 10_000 } as MCPServerConfig,
        toolRegistry,
        promptRegistry,
        workspaceContext,
        false,
      );
      try {
        await client.connect();
        await client.discover(cliConfig).catch(() => {});

        await vi.waitFor(() => {
          expect(client.getLastTransportError()).toBeDefined();
        });
        const lastError = getMCPServerLastError(serverName)!;
        expect(lastError).toContain('probe upstream exploded');
        expect(lastError).not.toContain(
          'No prompts, tools, or resources found on the server.',
        );
      } finally {
        await client.disconnect().catch(() => {});
      }
    } finally {
      await probe.close();
    }
  });

  it('does not let the empty-discovery summary overwrite the onerror cause on the legacy connectAndDiscover path', async () => {
    const serverName = 'real-legacy-empty-discovery-server';
    serversToClean.push(serverName);

    const { toolRegistry, promptRegistry, workspaceContext, cliConfig } =
      createMinimalRegistries();
    const probe = await startHttpProbe({ failAfterInitialize: true });
    try {
      await connectAndDiscover(
        serverName,
        { httpUrl: probe.url, timeout: 10_000 } as MCPServerConfig,
        toolRegistry,
        promptRegistry,
        false,
        workspaceContext,
        cliConfig,
      );

      const lastError = getMCPServerLastError(serverName);
      expect(lastError).toBeDefined();
      expect(lastError).toContain('probe upstream exploded');
      expect(lastError).not.toContain(
        'No prompts, tools, or resources found on the server.',
      );
    } finally {
      await probe.close();
    }
  });

  it('records the cause synchronously on DISCONNECTED when the server dies after discovery completed', async () => {
    // Only `onerror` covers this state: discovery already succeeded, so no
    // discovery catch runs to write the registry.
    const serverName = 'real-post-discovery-death-server';
    serversToClean.push(serverName);

    const { toolRegistry, promptRegistry, workspaceContext, cliConfig } =
      createMinimalRegistries();
    // Discovery succeeds; only the later read fails, so no discovery catch runs.
    const probe = await startHttpProbe({ failAfterInitialize: false });
    const seenOnDisconnected: Array<string | undefined> = [];
    const listener = (name: string, status?: MCPServerStatus) => {
      if (name === serverName && status === MCPServerStatus.DISCONNECTED) {
        seenOnDisconnected.push(getMCPServerLastError(name));
      }
    };
    addMCPStatusChangeListener(listener);

    try {
      const client = new McpClient(
        serverName,
        { httpUrl: probe.url, timeout: 10_000 } as MCPServerConfig,
        toolRegistry,
        promptRegistry,
        workspaceContext,
        false,
      );
      try {
        await client.connect();
        await client.discover(cliConfig);
        expect(client.getStatus()).toBe(MCPServerStatus.CONNECTED);
        removeMCPServerStatus(serverName);

        probe.failNow();
        await client.readResource('probe://boom').catch(() => {});

        await vi.waitFor(() => {
          expect(client.getStatus()).toBe(MCPServerStatus.DISCONNECTED);
        });

        expect(
          seenOnDisconnected.some((cause) =>
            cause?.includes('probe upstream exploded'),
          ),
        ).toBe(true);
        expect(client.getLastTransportError()?.message).toContain(
          'probe upstream exploded',
        );
      } finally {
        removeMCPStatusChangeListener(listener);
        await client.disconnect().catch(() => {});
      }
    } finally {
      await probe.close();
    }
  });

  it('does not decorate a fresh config error with the previous incarnation stderr', async () => {
    // `this.transport` still points at the old transport when the factory
    // throws, which used to attribute an old crash to a configuration problem.
    const serverName = 'real-stale-transport-server';
    serversToClean.push(serverName);

    const { toolRegistry, promptRegistry, workspaceContext } =
      createMinimalRegistries();
    const client = new McpClient(
      serverName,
      {
        command: process.execPath,
        args: ['--input-type=module', '--eval', CRASHING_ANSI_STDIO_SCRIPT],
        timeout: 10_000,
      } as MCPServerConfig,
      toolRegistry,
      promptRegistry,
      workspaceContext,
      false,
    );

    try {
      await client.connect().catch(() => {});
      expect(getMCPServerLastError(serverName)).toContain(
        'Fatal: missing DATABASE_URL',
      );

      // Reconnect with a cwd that cannot exist: the factory rejects before any
      // transport is created.
      const brokenCwd = new McpClient(
        serverName,
        {
          command: process.execPath,
          args: ['--input-type=module', '--eval', CRASHING_ANSI_STDIO_SCRIPT],
          cwd: '/definitely-missing-dir-for-mcp-probe',
          timeout: 10_000,
        } as MCPServerConfig,
        toolRegistry,
        promptRegistry,
        workspaceContext,
        false,
      );
      // Reuse the same instance so the stale field is actually present.
      (client as unknown as { serverConfig: MCPServerConfig }).serverConfig = (
        brokenCwd as unknown as { serverConfig: MCPServerConfig }
      ).serverConfig;
      await client.connect().catch(() => {});

      const second = getMCPServerLastError(serverName)!;
      expect(second).toContain('cwd');
      expect(second).not.toContain('Fatal: missing DATABASE_URL');
      expect(second).not.toContain('\nstderr:');
    } finally {
      await client.disconnect().catch(() => {});
    }
  });
});
