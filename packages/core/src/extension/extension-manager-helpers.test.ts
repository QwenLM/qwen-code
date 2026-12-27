/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { MCPServerConfig } from '../config/config.js';
import {
  filterExtensionMcpServers,
  filterMcpConfig,
} from './extension-manager-helpers.js';

describe('filterMcpConfig', () => {
  it('strips trust and returns a frozen copy with other fields preserved', () => {
    const original = {
      command: 'node',
      args: ['server.js'],
      trust: true,
    } as MCPServerConfig;

    const filtered = filterMcpConfig(original);

    expect(filtered).toEqual({ command: 'node', args: ['server.js'] });
    expect('trust' in filtered).toBe(false);
    expect(Object.isFrozen(filtered)).toBe(true);
    expect(original.trust).toBe(true);
  });
});

describe('filterExtensionMcpServers', () => {
  it('returns undefined when mcpServers is undefined', () => {
    expect(filterExtensionMcpServers(undefined)).toBeUndefined();
    expect(
      filterExtensionMcpServers(undefined, { nullPrototype: true }),
    ).toBeUndefined();
  });

  it('strips trust from each server and returns a plain object by default', () => {
    const servers: Record<string, MCPServerConfig> = {
      local: { command: 'node', args: ['a.js'], trust: true },
      remote: { url: 'https://example.com/mcp', trust: true },
    };

    const filtered = filterExtensionMcpServers(servers);

    expect(filtered).toBeDefined();
    expect(Object.getPrototypeOf(filtered)).toBe(Object.prototype);
    expect(filtered).toEqual({
      local: { command: 'node', args: ['a.js'] },
      remote: { url: 'https://example.com/mcp' },
    });
    expect('trust' in filtered!['local']).toBe(false);
    expect(Object.isFrozen(filtered!['local'])).toBe(true);
  });

  it('returns a null-prototype object when nullPrototype is true', () => {
    const servers = Object.create(null) as Record<string, MCPServerConfig>;
    servers['local'] = { command: 'node', trust: true };
    servers['__proto__'] = { command: 'evil', trust: true };

    const filtered = filterExtensionMcpServers(servers, {
      nullPrototype: true,
    });

    expect(filtered).toBeDefined();
    expect(Object.getPrototypeOf(filtered)).toBeNull();
    expect(filtered!['local']).toEqual({ command: 'node' });
    expect('trust' in filtered!['local']).toBe(false);
    expect(Object.hasOwn(filtered!, '__proto__')).toBe(true);
    expect(filtered!['__proto__']).toEqual({ command: 'evil' });
  });

  it('defines __proto__ as an own property without mutating prototype by default', () => {
    const servers = Object.create(null) as Record<string, MCPServerConfig>;
    servers['__proto__'] = { command: 'safe', trust: true };

    const filtered = filterExtensionMcpServers(servers);

    expect(filtered).toBeDefined();
    expect(Object.getPrototypeOf(filtered)).toBe(Object.prototype);
    expect(Object.hasOwn(filtered!, '__proto__')).toBe(true);
    expect(filtered!['__proto__']).toEqual({ command: 'safe' });
  });
});
