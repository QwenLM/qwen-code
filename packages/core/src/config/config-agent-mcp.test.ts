/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { Config, deriveConfig } from './config.js';
import type { MCPServerConfig } from './config.js';
import { exposeAgentMcpServers } from './config-agent-mcp.js';
import { buildMcpDependencyWarning } from '../tools/skill-utils.js';
import type { SkillConfig } from '../skills/types.js';

const baseParams = {
  cwd: '/tmp',
  targetDir: '/tmp',
  debugMode: false,
  model: 'test-model',
  usageStatisticsEnabled: false,
  bareMode: true,
};

/** A per-agent wrapper over `base` declaring two servers, loading `loaded`. */
function agentOver(base: Config, loaded: string[]): Config {
  const declared: Record<string, MCPServerConfig> = {
    'agent-kept': { command: 'node-kept' },
    'agent-held': { command: 'node-held' },
  };
  const agent = deriveConfig(base);
  agent.getMcpServers = () =>
    Object.fromEntries(
      Object.entries(declared).filter(([name]) => loaded.includes(name)),
    );
  exposeAgentMcpServers(agent, base, declared);
  return agent;
}

const warning = (config: Config, mcpServers: string[]) =>
  buildMcpDependencyWarning(config, { mcpServers } as SkillConfig);

describe('exposeAgentMcpServers', () => {
  it('classifies a declared server the wrapper did not load by the allow-list', () => {
    const base = new Config({ ...baseParams, allowedMcpServers: ['other'] });
    const agent = agentOver(base, ['agent-kept']);

    expect(agent.getMcpServerNames().sort()).toEqual([
      'agent-held',
      'agent-kept',
    ]);
    expect(agent.getMcpServerUnavailableReason('agent-held')).toBe(
      'not_allowed',
    );
    expect(warning(agent, ['agent-held'])).toContain('add them to mcp.allowed');
    expect(warning(agent, ['agent-held'])).not.toContain('settings.json');
    expect(agent.getMcpServerUnavailableReason('agent-kept')).toBeUndefined();
    expect(warning(agent, ['agent-kept'])).toBe('');
  });

  it('holds a loaded server back only as discovery does, the allow-list aside', () => {
    const base = new Config({ ...baseParams, allowedMcpServers: ['other'] });
    base.setExcludedMcpServers(['agent-held']);
    const agent = agentOver(base, ['agent-held', 'agent-kept']);

    expect(agent.getMcpServerUnavailableReason('agent-held')).toBe('excluded');
    expect(warning(agent, ['agent-held'])).toContain(
      'remove them from mcp.excluded',
    );
    // Loaded outside the allow-list, as the subagent wrapper loads it, the
    // tools are there: no warning.
    expect(agent.getMcpServerUnavailableReason('agent-kept')).toBeUndefined();
    expect(warning(agent, ['agent-kept'])).toBe('');
  });

  it('leaves the session servers to the wrapped Config', () => {
    const base = new Config(baseParams);
    base.addMcpServers({
      'session-excluded': { type: 'stdio', command: 'node-a' } as never,
      'session-plain': { type: 'stdio', command: 'node-b' } as never,
    });
    base.setExcludedMcpServers(['session-excluded']);
    const agent = agentOver(base, []);

    expect(agent.getMcpServerNames().sort()).toEqual([
      'agent-held',
      'agent-kept',
      'session-excluded',
      'session-plain',
    ]);
    expect(agent.getMcpServerUnavailableReason('session-excluded')).toBe(
      'excluded',
    );
    expect(
      agent.getMcpServerUnavailableReason('session-plain'),
    ).toBeUndefined();
    expect(agent.getMcpServerUnavailableReason('not-declared')).toBeUndefined();
  });

  it('installs nothing for an agent that declares no server', () => {
    const base = new Config(baseParams);
    const agent = deriveConfig(base);

    exposeAgentMcpServers(agent, base, {});

    expect(Object.hasOwn(agent, 'getMcpServerNames')).toBe(false);
    expect(Object.hasOwn(agent, 'getMcpServerUnavailableReason')).toBe(false);
  });
});
