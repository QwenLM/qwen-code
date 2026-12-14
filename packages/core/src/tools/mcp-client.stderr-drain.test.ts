/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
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
 * Real stdio MCP server that connects cleanly, then on the first post-connect
 * request emits 25 lines to stderr and writes invalid JSON to stdout to trigger
 * SDK client.onerror deterministically at runtime.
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
  }, 20_000);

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
  }, 15_000);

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
      await expect(client.connect()).rejects.toThrow();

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

      // lastTransportError also carries the sanitized stderr context.
      const transportErr = client.getLastTransportError();
      expect(transportErr).toBeDefined();
      expect(transportErr!.message).toContain('Fatal: missing DATABASE_URL');
      expect(transportErr!.message).not.toMatch(DISALLOWED_CONTROL_RE);
    } finally {
      removeMCPStatusChangeListener(listener);
      await client.disconnect().catch(() => {});
    }
  }, 20_000);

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

      // Trigger post-connect traffic so the subprocess emits 25 stderr lines
      // and a malformed JSON frame to fire client.onerror deterministically.
      const discoverPromise = client.discover(cliConfig).catch(() => {});

      await discoverPromise;

      // The registry is the user-visible surface and is written by discovery's
      // catch once the ring holds the burst. `lastTransportError` is not pinned
      // here: the child's exit can surface `write EPIPE` before the stderr bytes
      // land, and discovery's failure path clears it again. The startup-crash
      // case below pins that field deterministically.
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
  }, 20_000);

  it('keeps the stderr tail when the legacy discovery catch runs after onerror', async () => {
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
    // witness. onerror records a stderr-bearing cause first; the catch that
    // follows must not flatten it back to the bare SDK message.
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
  }, 20_000);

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
  }, 20_000);
});
