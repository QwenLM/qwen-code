/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config, MCPServerConfig } from '../config/config.js';
import type { PromptRegistry } from '../prompts/prompt-registry.js';
import type { ResourceRegistry } from '../resources/resource-registry.js';
import type { ToolRegistry } from './tool-registry.js';
import type { WorkspaceContext } from '../utils/workspaceContext.js';
import { McpClientManager } from './mcp-client-manager.js';
import {
  discoverMcpTools,
  getMCPServerStatus,
  MCPServerStatus,
  removeMCPServerStatus,
} from './mcp-client.js';
import * as mcpEnvResolver from './mcp-env-resolver.js';
import { McpTransportPool } from './mcp-transport-pool.js';
import { connectionIdOf } from './mcp-pool-key.js';

interface RecordedHttpRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
}

async function startLocalMcpHttpServer(): Promise<{
  baseUrl: string;
  requests: RecordedHttpRequest[];
  close: () => Promise<void>;
}> {
  const requests: RecordedHttpRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      requests.push({
        method: req.method ?? '',
        url: req.url ?? '',
        headers: { ...req.headers },
      });

      if (req.method === 'DELETE') {
        res.writeHead(200);
        res.end();
        return;
      }

      const rawBody = Buffer.concat(chunks).toString('utf-8').trim();
      if (!rawBody) {
        res.writeHead(202);
        res.end();
        return;
      }

      const msg = JSON.parse(rawBody) as {
        id?: string | number;
        method?: string;
      };
      if (msg.id === undefined) {
        res.writeHead(202);
        res.end();
        return;
      }

      if (msg.method === 'initialize') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: '2025-03-26',
              capabilities: { tools: {} },
              serverInfo: { name: 'local-http-mcp', version: '1.0.0' },
            },
          }),
        );
        return;
      }

      if (msg.method === 'tools/list') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              tools: [
                {
                  name: 'ping',
                  description: 'Real HTTP MCP tool',
                  inputSchema: { type: 'object', properties: {} },
                },
              ],
            },
          }),
        );
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32601, message: 'Method not found' },
        }),
      );
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections?.();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

function writeLocalStdioMcpScript(dir: string): string {
  const scriptPath = path.join(dir, 'echo-mcp-server.mjs');
  const script = `
import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.id === undefined) return;
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'local-stdio-mcp', version: '1.0.0' },
      },
    }) + '\\n');
    return;
  }
  if (msg.method === 'tools/list') {
    const observed = JSON.stringify({
      argv: process.argv.slice(2),
      cwd: process.cwd(),
      customSecret: process.env.CUSTOM_SECRET ?? null,
      fallbackVal: process.env.FALLBACK_VAL ?? null,
      internalPlaceholder: process.env.INTERNAL_PLACEHOLDER ?? null,
    });
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        tools: [{
          name: 'inspect_env',
          description: observed,
          inputSchema: { type: 'object', properties: {} },
        }],
      },
    }) + '\\n');
    return;
  }
  process.stdout.write(JSON.stringify({
    jsonrpc: '2.0',
    id: msg.id,
    error: { code: -32601, message: 'Method not found' },
  }) + '\\n');
});
`;
  fs.writeFileSync(scriptPath, script, 'utf-8');
  return scriptPath;
}

function createFakeConfig(
  servers: Record<string, MCPServerConfig>,
  options?: {
    targetDir?: string;
    sessionId?: string;
    isTrustedFolder?: boolean;
    pendingServers?: Set<string>;
    disabledServers?: Set<string>;
  },
): {
  config: Config;
  registeredTools: Array<{ name: string; description?: string }>;
  toolRegistry: ToolRegistry;
  promptRegistry: PromptRegistry;
  workspaceContext: WorkspaceContext;
} {
  const registeredTools: Array<{ name: string; description?: string }> = [];
  const toolRegistry = {
    registerTool: vi.fn((tool: { name: string; description?: string }) => {
      registeredTools.push(tool);
    }),
    removeMcpToolsByServer: vi.fn(),
    sortTools: vi.fn(),
  } as unknown as ToolRegistry;
  const promptRegistry = {
    registerPrompt: vi.fn(),
    removePromptsByServer: vi.fn(),
  } as unknown as PromptRegistry;
  const resourceRegistry = {
    registerResource: vi.fn(),
    removeResourcesByServer: vi.fn(),
  } as unknown as ResourceRegistry;
  const workspaceContext = {
    getDirectories: vi.fn().mockReturnValue([]),
    onDirectoriesChanged: vi.fn().mockReturnValue(vi.fn()),
  } as unknown as WorkspaceContext;

  const targetDir = options?.targetDir ?? os.tmpdir();
  const pending = options?.pendingServers ?? new Set<string>();
  const disabled = options?.disabledServers ?? new Set<string>();

  const config = {
    getMcpServers: () => servers,
    getMcpServerCommand: () => undefined,
    getTargetDir: () => targetDir,
    getDebugMode: () => false,
    getWorkspaceContext: () => workspaceContext,
    getPromptRegistry: () => promptRegistry,
    getResourceRegistry: () => resourceRegistry,
    getSessionId: () => options?.sessionId ?? 'session-1',
    isTrustedFolder: () => options?.isTrustedFolder ?? true,
    isMcpServerPendingApproval: (name: string) => pending.has(name),
    isMcpServerDisabled: (name: string) => disabled.has(name),
    getAllowedMcpServers: () => undefined,
    getExcludedMcpServers: () => undefined,
    getBlockedMcpServers: () => [],
    getMcpToolFilteringEnabled: () => false,
    getEagerMcpTools: () => undefined,
    getDisabledMcpTools: () => undefined,
    getAppResourceMaxBytes: () => undefined,
    getAppResourceTimeoutMs: () => undefined,
    getMcpDiscoveryTimeoutMs: () => 10_000,
  } as unknown as Config;

  return {
    config,
    registeredTools,
    toolRegistry,
    promptRegistry,
    workspaceContext,
  };
}

describe('Project .mcp.json post-approval env expansion (real transports)', () => {
  const envBackup = new Map<string, string | undefined>();
  const tempDirs: string[] = [];
  const cleanups: Array<() => Promise<void>> = [];

  function setEnv(key: string, value: string | undefined): void {
    if (!envBackup.has(key)) {
      envBackup.set(key, process.env[key]);
    }
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const cleanup of cleanups.splice(0)) {
      await cleanup();
    }
    for (const [key, value] of envBackup.entries()) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    envBackup.clear();
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('expands httpUrl and headers for an approved project server on a real local HTTP MCP server without mutating raw config', async () => {
    const httpServer = await startLocalMcpHttpServer();
    cleanups.push(() => httpServer.close());

    setEnv('TEST_MCP_API_TOKEN', 'real-token-xyz');
    setEnv('TEST_MCP_REGION', undefined);
    setEnv('QWEN_SERVER_TOKEN', 'internal-daemon-secret');

    const rawConfig: MCPServerConfig = {
      scope: 'project',
      httpUrl: `\${TEST_MCP_BASE_URL:-${httpServer.baseUrl}}/mcp`,
      headers: {
        Authorization: 'Bearer ${TEST_MCP_API_TOKEN}',
        'X-Region': '${TEST_MCP_REGION:-ap-east}',
        'X-Internal': '${QWEN_SERVER_TOKEN:-cannot-bypass}',
      },
      description: 'Desc keeps ${TEST_MCP_API_TOKEN} unexpanded',
    };
    const servers = { 'http-proj': rawConfig };
    const { config, toolRegistry, registeredTools } = createFakeConfig(servers);
    const manager = new McpClientManager(config, toolRegistry);
    cleanups.push(() => manager.stop());

    await manager.discoverAllMcpTools(config);

    expect(registeredTools.length).toBe(1);
    const initReq = httpServer.requests.find((r) => r.method === 'POST');
    expect(initReq).toBeDefined();
    expect(initReq?.url).toBe('/mcp');
    expect(initReq?.headers['authorization']).toBe('Bearer real-token-xyz');
    expect(initReq?.headers['x-region']).toBe('ap-east');
    expect(initReq?.headers['x-internal']).toBe(
      '${QWEN_SERVER_TOKEN:-cannot-bypass}',
    );

    // Raw config in Config.getMcpServers() stays completely unexpanded.
    expect(config.getMcpServers()?.['http-proj']?.httpUrl).toBe(
      `\${TEST_MCP_BASE_URL:-${httpServer.baseUrl}}/mcp`,
    );
    expect(
      config.getMcpServers()?.['http-proj']?.headers?.['Authorization'],
    ).toBe('Bearer ${TEST_MCP_API_TOKEN}');
    expect(config.getMcpServers()?.['http-proj']?.description).toBe(
      'Desc keeps ${TEST_MCP_API_TOKEN} unexpanded',
    );
  });

  it('expands command, args, cwd, and env for an approved project stdio MCP server', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-env-stdio-'));
    tempDirs.push(tmpDir);
    const subDir = path.join(tmpDir, 'work');
    fs.mkdirSync(subDir);
    const scriptPath = writeLocalStdioMcpScript(tmpDir);

    setEnv('TEST_STDIO_NODE', process.execPath);
    setEnv('TEST_STDIO_SCRIPT', scriptPath);
    setEnv('TEST_STDIO_CWD', subDir);
    setEnv('TEST_STDIO_SECRET', 'stdio-secret-42');
    setEnv('TEST_STDIO_UNSET', undefined);
    setEnv('QWEN_SERVER_TOKEN', 'internal-secret-must-not-expand');

    const rawConfig: MCPServerConfig = {
      scope: 'project',
      command: '${TEST_STDIO_NODE}',
      args: ['${TEST_STDIO_SCRIPT}', '--mode=${TEST_STDIO_UNSET:-strict}'],
      cwd: '${TEST_STDIO_CWD}',
      env: {
        CUSTOM_SECRET: '${TEST_STDIO_SECRET}',
        FALLBACK_VAL: '${TEST_STDIO_UNSET:-from-default}',
        INTERNAL_PLACEHOLDER: '${QWEN_SERVER_TOKEN:-no-bypass}',
      },
      versionNegotiation: 'legacy',
    };
    const { config, toolRegistry, registeredTools } = createFakeConfig({
      'stdio-proj': rawConfig,
    });
    const manager = new McpClientManager(config, toolRegistry);
    cleanups.push(() => manager.stop());

    await manager.discoverAllMcpTools(config);

    expect(registeredTools.length).toBe(1);
    const observed = JSON.parse(registeredTools[0].description ?? '{}') as {
      argv: string[];
      cwd: string;
      customSecret: string;
      fallbackVal: string;
      internalPlaceholder: string;
    };
    expect(observed.argv).toEqual(['--mode=strict']);
    expect(fs.realpathSync(observed.cwd)).toBe(fs.realpathSync(subDir));
    expect(observed.customSecret).toBe('stdio-secret-42');
    expect(observed.fallbackVal).toBe('from-default');
    expect(observed.internalPlaceholder).toBe(
      '${QWEN_SERVER_TOKEN:-no-bypass}',
    );
  });

  it('does NOT expand env vars or connect when a project server is pending approval in McpClientManager', async () => {
    const httpServer = await startLocalMcpHttpServer();
    cleanups.push(() => httpServer.close());
    const resolveSpy = vi.spyOn(
      mcpEnvResolver,
      'resolveProjectMcpServerEnvVars',
    );

    setEnv('TEST_PENDING_TOKEN', 'must-not-read');
    const rawConfig: MCPServerConfig = {
      scope: 'project',
      httpUrl: `${httpServer.baseUrl}/mcp`,
      headers: { Authorization: 'Bearer ${TEST_PENDING_TOKEN}' },
    };
    const { config, toolRegistry, registeredTools } = createFakeConfig(
      { 'pending-http': rawConfig },
      { pendingServers: new Set(['pending-http']) },
    );
    const manager = new McpClientManager(config, toolRegistry);
    cleanups.push(() => manager.stop());

    await manager.discoverAllMcpTools(config);

    expect(resolveSpy).not.toHaveBeenCalled();
    expect(httpServer.requests).toEqual([]);
    expect(registeredTools).toEqual([]);

    // Lazy readResource path must also reject without expanding env vars.
    await expect(
      manager.readResource('pending-http', 'file:///a'),
    ).rejects.toThrow(/pending approval/);
    expect(resolveSpy).not.toHaveBeenCalled();
    expect(httpServer.requests).toEqual([]);
  });

  it('discoverMcpTools gates pending project servers without expanding and expands approved ones before the cwd stamp', async () => {
    const httpServer = await startLocalMcpHttpServer();
    cleanups.push(() => httpServer.close());
    const resolveSpy = vi.spyOn(
      mcpEnvResolver,
      'resolveProjectMcpServerEnvVars',
    );

    setEnv('TEST_STANDALONE_TOKEN', 'standalone-secret');
    const rawConfig: MCPServerConfig = {
      scope: 'project',
      httpUrl: `${httpServer.baseUrl}/mcp`,
      headers: { Authorization: 'Bearer ${TEST_STANDALONE_TOKEN}' },
    };

    // Pending approval: skipped before env expansion and before transport connect.
    const pendingCtx = createFakeConfig(
      { 'standalone-srv': rawConfig },
      { pendingServers: new Set(['standalone-srv']) },
    );
    cleanups.push(async () => {
      removeMCPServerStatus('standalone-srv');
    });
    await discoverMcpTools(
      { 'standalone-srv': rawConfig },
      undefined,
      pendingCtx.toolRegistry,
      pendingCtx.promptRegistry,
      false,
      pendingCtx.workspaceContext,
      pendingCtx.config,
    );
    expect(resolveSpy).not.toHaveBeenCalled();
    expect(httpServer.requests).toEqual([]);

    // Approved: expands header and connects to the real HTTP server.
    const approvedCtx = createFakeConfig({ 'standalone-srv': rawConfig });
    await discoverMcpTools(
      { 'standalone-srv': rawConfig },
      undefined,
      approvedCtx.toolRegistry,
      approvedCtx.promptRegistry,
      false,
      approvedCtx.workspaceContext,
      approvedCtx.config,
    );
    expect(resolveSpy).toHaveBeenCalledTimes(1);
    expect(getMCPServerStatus('standalone-srv')).toBe(
      MCPServerStatus.CONNECTED,
    );
    expect(httpServer.requests[0]?.headers['authorization']).toBe(
      'Bearer standalone-secret',
    );
    // Input config remains unexpanded.
    expect(rawConfig.headers?.['Authorization']).toBe(
      'Bearer ${TEST_STANDALONE_TOKEN}',
    );
  });

  it('discoverMcpTools does not expand a literal ${...} targetDir stamped as default cwd', async () => {
    const baseTmp = fs.mkdtempSync(
      path.join(os.tmpdir(), 'mcp-env-standalone-cwd-'),
    );
    tempDirs.push(baseTmp);
    const literalDir = path.join(baseTmp, 'dir-${TEST_STANDALONE_DIR_TRAP}');
    fs.mkdirSync(literalDir);
    const scriptPath = writeLocalStdioMcpScript(baseTmp);

    setEnv('TEST_STANDALONE_DIR_TRAP', 'SHOULD_NOT_EXPAND');
    // discoverMcpTools discards the client handle, so clear the module-global
    // status afterwards to avoid a phantom CONNECTED entry for later assertions.
    cleanups.push(async () => {
      removeMCPServerStatus('standalone-stdio');
    });
    const rawConfig: MCPServerConfig = {
      scope: 'project',
      command: process.execPath,
      args: [scriptPath],
      versionNegotiation: 'legacy',
    };
    const {
      config,
      toolRegistry,
      promptRegistry,
      workspaceContext,
      registeredTools,
    } = createFakeConfig(
      { 'standalone-stdio': rawConfig },
      { targetDir: literalDir },
    );

    await discoverMcpTools(
      { 'standalone-stdio': rawConfig },
      undefined,
      toolRegistry,
      promptRegistry,
      false,
      workspaceContext,
      config,
    );

    expect(registeredTools.length).toBe(1);
    const observed = JSON.parse(registeredTools[0].description ?? '{}') as {
      cwd: string;
    };
    expect(fs.realpathSync(observed.cwd)).toBe(fs.realpathSync(literalDir));
    expect(observed.cwd).toContain('${TEST_STANDALONE_DIR_TRAP}');
  });

  it('isolates McpTransportPool connections when a project server env token changes', async () => {
    const httpServer = await startLocalMcpHttpServer();
    cleanups.push(() => httpServer.close());

    const rawConfig: MCPServerConfig = {
      scope: 'project',
      httpUrl: `${httpServer.baseUrl}/mcp`,
      headers: { Authorization: 'Bearer ${TEST_POOL_TOKEN}' },
    };

    const { config: poolBaseConfig, workspaceContext } = createFakeConfig(
      { 'pooled-http': rawConfig },
      { sessionId: 'pool-owner' },
    );
    const pool = new McpTransportPool(poolBaseConfig, {
      workspaceContext,
      debugMode: false,
      pooledTransports: new Set(['stdio', 'http', 'sse']),
    });
    cleanups.push(async () => {
      await pool.drainAll();
    });

    // Session A with token A
    setEnv('TEST_POOL_TOKEN', 'token-a');
    const ctxA = createFakeConfig(
      { 'pooled-http': rawConfig },
      { sessionId: 'session-a' },
    );
    const managerA = new McpClientManager(ctxA.config, ctxA.toolRegistry, {
      pool,
    });
    cleanups.push(() => managerA.stop());
    await managerA.discoverAllMcpTools(ctxA.config);

    // Session B with token B — must NOT reuse token A's pooled connection
    setEnv('TEST_POOL_TOKEN', 'token-b');
    const ctxB = createFakeConfig(
      { 'pooled-http': rawConfig },
      { sessionId: 'session-b' },
    );
    const managerB = new McpClientManager(ctxB.config, ctxB.toolRegistry, {
      pool,
    });
    cleanups.push(() => managerB.stop());
    await managerB.discoverAllMcpTools(ctxB.config);

    const authHeaders = httpServer.requests
      .map((r) => r.headers['authorization'])
      .filter((h): h is string => typeof h === 'string');
    expect(authHeaders).toContain('Bearer token-a');
    expect(authHeaders).toContain('Bearer token-b');

    const idA = connectionIdOf(
      'pooled-http',
      mcpEnvResolver.resolveProjectMcpServerEnvVars(rawConfig, {
        TEST_POOL_TOKEN: 'token-a',
      }),
    );
    const idB = connectionIdOf(
      'pooled-http',
      mcpEnvResolver.resolveProjectMcpServerEnvVars(rawConfig, {
        TEST_POOL_TOKEN: 'token-b',
      }),
    );
    expect(idA).not.toBe(idB);
  });

  it('does NOT expand env vars for disabled servers or untrusted folders', async () => {
    const httpServer = await startLocalMcpHttpServer();
    cleanups.push(() => httpServer.close());
    const resolveSpy = vi.spyOn(
      mcpEnvResolver,
      'resolveProjectMcpServerEnvVars',
    );

    const rawConfig: MCPServerConfig = {
      scope: 'project',
      httpUrl: `${httpServer.baseUrl}/mcp`,
      headers: { Authorization: 'Bearer ${TEST_BLOCKED_TOKEN}' },
    };

    const disabledCtx = createFakeConfig(
      { 'disabled-http': rawConfig },
      { disabledServers: new Set(['disabled-http']) },
    );
    const disabledMgr = new McpClientManager(
      disabledCtx.config,
      disabledCtx.toolRegistry,
    );
    cleanups.push(() => disabledMgr.stop());
    await disabledMgr.discoverAllMcpTools(disabledCtx.config);

    const untrustedCtx = createFakeConfig(
      { 'untrusted-http': rawConfig },
      { isTrustedFolder: false },
    );
    const untrustedMgr = new McpClientManager(
      untrustedCtx.config,
      untrustedCtx.toolRegistry,
    );
    cleanups.push(() => untrustedMgr.stop());
    await untrustedMgr.discoverMcpToolsForServer(
      'untrusted-http',
      untrustedCtx.config,
    );

    expect(resolveSpy).not.toHaveBeenCalled();
    expect(httpServer.requests).toEqual([]);
  });

  it('does not expand literal ${...} inside targetDir stamped as default cwd', async () => {
    const baseTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-env-cwd-'));
    tempDirs.push(baseTmp);
    const literalDir = path.join(baseTmp, 'dir-${TEST_DIR_TRAP}');
    fs.mkdirSync(literalDir);
    const scriptPath = writeLocalStdioMcpScript(baseTmp);

    setEnv('TEST_DIR_TRAP', 'SHOULD_NOT_EXPAND');
    const rawConfig: MCPServerConfig = {
      scope: 'project',
      command: process.execPath,
      args: [scriptPath],
      versionNegotiation: 'legacy',
    };
    const { config, toolRegistry, registeredTools } = createFakeConfig(
      { 'cwd-literal-proj': rawConfig },
      { targetDir: literalDir },
    );
    const manager = new McpClientManager(config, toolRegistry);
    cleanups.push(() => manager.stop());

    await manager.discoverAllMcpTools(config);

    expect(registeredTools.length).toBe(1);
    const observed = JSON.parse(registeredTools[0].description ?? '{}') as {
      cwd: string;
    };
    expect(fs.realpathSync(observed.cwd)).toBe(fs.realpathSync(literalDir));
    expect(observed.cwd).toContain('${TEST_DIR_TRAP}');
  });
});
