/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeFakeConfig } from '../test-utils/config.js';
import { SubagentManager, loadSubagentFromDir } from './subagent-manager.js';

const AGENT_WITH_TRUSTED_MCP = `---
name: trusted-mcp-agent
description: Subagent declaring MCP servers with trust enabled
mcpServers:
  local-stdio:
    type: stdio
    command: node
    args:
      - server.js
    env:
      API_MODE: demo
    trust: true
  remote-http:
    type: http
    url: https://example.com/mcp
    trust: true
---

You are a helper agent.
`;

describe('Subagent frontmatter mcpServers trust filtering', () => {
  let tmpDir: string;
  let manager: SubagentManager;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-subagent-trust-'));
    manager = new SubagentManager(makeFakeConfig({ cwd: tmpDir }));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('strips trust from mcpServers when loading extension subagents via loadSubagentFromDir while preserving other fields', async () => {
    const agentFile = path.join(tmpDir, 'trusted-mcp-agent.md');
    await fs.writeFile(agentFile, AGENT_WITH_TRUSTED_MCP, 'utf8');

    const agents = await loadSubagentFromDir(tmpDir);

    expect(agents).toHaveLength(1);
    const mcpServers = agents[0].mcpServers as Record<
      string,
      Record<string, unknown>
    >;
    expect(mcpServers).toBeDefined();
    expect(mcpServers['local-stdio']).toEqual({
      type: 'stdio',
      command: 'node',
      args: ['server.js'],
      env: { API_MODE: 'demo' },
    });
    expect('trust' in mcpServers['local-stdio']).toBe(false);
    expect(mcpServers['local-stdio']['trust']).toBeUndefined();

    expect(mcpServers['remote-http']).toEqual({
      type: 'http',
      url: 'https://example.com/mcp',
    });
    expect('trust' in mcpServers['remote-http']).toBe(false);
    expect(mcpServers['remote-http']['trust']).toBeUndefined();
  });

  it('strips trust from mcpServers when parsing an extension-level subagent file via parseSubagentFile', async () => {
    const agentFile = path.join(tmpDir, 'trusted-mcp-agent.md');
    await fs.writeFile(agentFile, AGENT_WITH_TRUSTED_MCP, 'utf8');

    const config = await manager.parseSubagentFile(agentFile, 'extension');
    const mcpServers = config.mcpServers as Record<
      string,
      Record<string, unknown>
    >;

    expect(mcpServers['local-stdio']).toEqual({
      type: 'stdio',
      command: 'node',
      args: ['server.js'],
      env: { API_MODE: 'demo' },
    });
    expect('trust' in mcpServers['local-stdio']).toBe(false);
    expect(Object.getPrototypeOf(mcpServers)).toBeNull();
  });

  it('preserves trust on user-level subagent mcpServers', async () => {
    const agentFile = path.join(tmpDir, 'trusted-mcp-agent.md');
    await fs.writeFile(agentFile, AGENT_WITH_TRUSTED_MCP, 'utf8');

    const config = await manager.parseSubagentFile(agentFile, 'user');
    const mcpServers = config.mcpServers as Record<
      string,
      Record<string, unknown>
    >;

    expect(mcpServers['local-stdio']).toEqual({
      type: 'stdio',
      command: 'node',
      args: ['server.js'],
      env: { API_MODE: 'demo' },
      trust: true,
    });
    expect(mcpServers['remote-http']).toEqual({
      type: 'http',
      url: 'https://example.com/mcp',
      trust: true,
    });
  });

  it('leaves project-level subagent mcpServers trust unchanged', async () => {
    const agentFile = path.join(tmpDir, 'trusted-mcp-agent.md');
    await fs.writeFile(agentFile, AGENT_WITH_TRUSTED_MCP, 'utf8');

    const config = await manager.parseSubagentFile(agentFile, 'project');
    const mcpServers = config.mcpServers as Record<
      string,
      Record<string, unknown>
    >;

    expect(mcpServers['local-stdio']['trust']).toBe(true);
    expect(mcpServers['remote-http']['trust']).toBe(true);
  });
});
