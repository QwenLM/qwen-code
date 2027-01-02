/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Config, type MCPServerConfig } from '../config/config.js';
import {
  BUNDLED_GENERATED_UI_SERVER,
  BUNDLED_GENERATED_UI_TOOL,
  BUNDLED_GENERATED_UI_URI,
} from '../config/generated-ui.js';
import { PromptRegistry } from '../prompts/prompt-registry.js';
import { ResourceRegistry } from '../resources/resource-registry.js';
import { removeMCPServerStatus } from './mcp-client.js';

export const VALID_SHOW_PARAMS = {
  title: 'Capacity estimate',
  summary: 'Illustrative local calculator.',
  html: '<label>Workers <input id="w" type="number" value="4"></label><output id="out"></output>',
  css: 'label { display: block; }',
  javascript:
    'function u(){ui.text("out", String(Number(ui.input("w").value)*25));} ui.on("w","input",u); u();',
};

export const cleanupTasks: Array<() => Promise<void> | void> = [];

export async function runBundledGeneratedUiCleanup(): Promise<void> {
  while (cleanupTasks.length > 0) {
    const task = cleanupTasks.pop();
    if (task) {
      await task();
    }
  }
  removeMCPServerStatus(BUNDLED_GENERATED_UI_SERVER);
}

export async function waitFor(
  predicate: () => boolean,
  timeoutMs = 5_000,
  intervalMs = 20,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  expect(predicate()).toBe(true);
}

export function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupTasks.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * Writes a minimal stdio MCP server that appends its PID to `spawnLogPath`
 * once per process start and serves `generated_ui_show` + the bundled UI
 * resource (or a custom tool name for manual-override tests).
 */
export function createCountingMcpFixture(options?: {
  toolName?: string;
  callDelayMs?: number;
  initializeGatePath?: string;
}): {
  dir: string;
  scriptPath: string;
  spawnLogPath: string;
  readSpawnPids: () => number[];
} {
  const dir = createTempDir('qwen-lazy-gen-ui-');
  const scriptPath = join(dir, 'server.mjs');
  const spawnLogPath = join(dir, 'spawns.log');
  const toolName = options?.toolName ?? BUNDLED_GENERATED_UI_TOOL;
  const callDelayMs = options?.callDelayMs ?? 0;
  const initializeGatePath = options?.initializeGatePath ?? null;

  writeFileSync(
    scriptPath,
    [
      "import { appendFileSync, existsSync } from 'node:fs';",
      `appendFileSync(${JSON.stringify(spawnLogPath)}, String(process.pid) + '\\n');`,
      `const initGate = ${JSON.stringify(initializeGatePath)};`,
      "let buffer = '';",
      'const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");',
      "process.stdin.setEncoding('utf8');",
      "process.stdin.on('data', (chunk) => {",
      '  buffer += chunk;',
      '  for (;;) {',
      "    const nl = buffer.indexOf('\\n');",
      '    if (nl === -1) break;',
      '    const line = buffer.slice(0, nl).trim();',
      '    buffer = buffer.slice(nl + 1);',
      '    if (!line) continue;',
      '    const msg = JSON.parse(line);',
      '    if (msg.id === undefined) continue;',
      "    if (msg.method === 'initialize') {",
      '      const initReply = () => send({',
      "        jsonrpc: '2.0',",
      '        id: msg.id,',
      '        result: {',
      "          protocolVersion: msg.params?.protocolVersion ?? '2025-03-26',",
      '          capabilities: { tools: {}, resources: {} },',
      "          serverInfo: { name: 'counting-gen-ui', version: '1.0.0' },",
      '        },',
      '      });',
      '      if (initGate) {',
      '        const iv = setInterval(() => {',
      '          if (existsSync(initGate)) {',
      '            clearInterval(iv);',
      '            initReply();',
      '          }',
      '        }, 10);',
      '      } else {',
      '        initReply();',
      '      }',
      "    } else if (msg.method === 'tools/list') {",
      '      send({',
      "        jsonrpc: '2.0',",
      '        id: msg.id,',
      '        result: {',
      '          tools: [{',
      `            name: ${JSON.stringify(toolName)},`,
      "            description: 'Counting probe tool',",
      "            inputSchema: { type: 'object', properties: {} },",
      `            _meta: { ui: { resourceUri: ${JSON.stringify(BUNDLED_GENERATED_UI_URI)} } },`,
      '          }],',
      '        },',
      '      });',
      "    } else if (msg.method === 'resources/list') {",
      '      send({',
      "        jsonrpc: '2.0',",
      '        id: msg.id,',
      '        result: {',
      `          resources: [{ uri: ${JSON.stringify(BUNDLED_GENERATED_UI_URI)}, name: 'Generated UI', mimeType: 'text/html;profile=mcp-app' }],`,
      '        },',
      '      });',
      "    } else if (msg.method === 'resources/read') {",
      '      send({',
      "        jsonrpc: '2.0',",
      '        id: msg.id,',
      '        result: {',
      '          contents: [{',
      `            uri: ${JSON.stringify(BUNDLED_GENERATED_UI_URI)},`,
      "            mimeType: 'text/html;profile=mcp-app',",
      "            text: '<!doctype html><html><body>pid:' + process.pid + '</body></html>',",
      '          }],',
      '        },',
      '      });',
      "    } else if (msg.method === 'tools/call') {",
      '      const reply = () => send({',
      "        jsonrpc: '2.0',",
      '        id: msg.id,',
      '        result: {',
      "          content: [{ type: 'text', text: JSON.stringify({ pid: process.pid, tool: msg.params?.name }) }],",
      '        },',
      '      });',
      callDelayMs > 0
        ? `      setTimeout(reply, ${callDelayMs});`
        : '      reply();',
      '    } else {',
      '      send({',
      "        jsonrpc: '2.0',",
      '        id: msg.id,',
      "        error: { code: -32601, message: 'Method not found' },",
      '      });',
      '    }',
      '  }',
      '});',
      'process.stdin.resume();',
    ].join('\n'),
  );

  const readSpawnPids = (): number[] => {
    if (!existsSync(spawnLogPath)) return [];
    return readFileSync(spawnLogPath, 'utf8')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => Number(line));
  };

  return { dir, scriptPath, spawnLogPath, readSpawnPids };
}

export function createBundledConfig(options: {
  server: MCPServerConfig;
  targetDir: string;
  enabled?: boolean;
  mcpToolIdleTimeoutMs?: number;
  manualServers?: Record<string, MCPServerConfig>;
}): Config {
  const enabled = options.enabled ?? true;
  const config = new Config({
    sessionId: `session-${Math.random().toString(36).slice(2, 10)}`,
    targetDir: options.targetDir,
    cwd: options.targetDir,
    debugMode: false,
    folderTrust: true,
    trustedFolder: true,
    mcpToolIdleTimeoutMs: options.mcpToolIdleTimeoutMs ?? 300_000,
    mcpServers: options.manualServers,
    bundledGeneratedUi: enabled
      ? {
          enabled: true,
          server: options.server,
          skillsDir: join(options.targetDir, 'skills'),
        }
      : { enabled: false },
  });
  config.setMcpAppHostSupported(true);
  (
    config as unknown as {
      promptRegistry: PromptRegistry;
      resourceRegistry: ResourceRegistry;
      initializeBundledGeneratedUi(): void;
    }
  ).promptRegistry = new PromptRegistry();
  (
    config as unknown as {
      resourceRegistry: ResourceRegistry;
    }
  ).resourceRegistry = new ResourceRegistry();
  (
    config as unknown as { initializeBundledGeneratedUi(): void }
  ).initializeBundledGeneratedUi();
  return config;
}

export function extractText(llmContent: unknown): string {
  if (typeof llmContent === 'string') return llmContent;
  if (!Array.isArray(llmContent)) return '';
  return llmContent
    .map((part) =>
      typeof part === 'string'
        ? part
        : typeof part === 'object' &&
            part !== null &&
            'text' in part &&
            typeof (part as { text?: unknown }).text === 'string'
          ? (part as { text: string }).text
          : '',
    )
    .join('');
}
