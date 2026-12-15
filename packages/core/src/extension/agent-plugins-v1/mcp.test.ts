/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AGENT_PLUGIN_MCP_SCHEMA,
  loadAgentPluginMcpServers,
  validateAgentPluginStdioRuntimePaths,
} from './mcp.js';

const http = (url: string) => ({ type: 'streamable-http', url });
const loadedHttp = (httpUrl: string) => ({ httpUrl, agentPluginV1: true });

describe('Agent Plugins v1 MCP', () => {
  let pluginRoot: string;
  let pluginDataRoot: string;

  beforeEach(() => {
    pluginRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-plugin-'));
    pluginDataRoot = path.join(
      fs.mkdtempSync(path.join(os.tmpdir(), 'agent-plugin-data-parent-')),
      'data',
    );
    fs.mkdirSync(path.join(pluginRoot, 'bin'), { recursive: true });
    fs.mkdirSync(path.join(pluginRoot, 'work'), { recursive: true });
    fs.writeFileSync(path.join(pluginRoot, 'bin', 'server'), 'server');
  });

  afterEach(() => {
    fs.rmSync(pluginRoot, { recursive: true, force: true });
    fs.rmSync(path.dirname(pluginDataRoot), { recursive: true, force: true });
  });

  function writeMcp(
    mcpServers: Record<string, unknown>,
    { file = path.join(pluginRoot, 'mcp.json'), extra = {} } = {},
  ): void {
    fs.writeFileSync(
      file,
      JSON.stringify({
        $schema: AGENT_PLUGIN_MCP_SCHEMA,
        mcpServers,
        ...extra,
      }),
    );
  }

  const load = (
    options?: { createDataDir?: boolean },
    dataRoot = pluginDataRoot,
  ) => loadAgentPluginMcpServers(pluginRoot, dataRoot, options);

  it('requires MCP to target the same release as the plugin', async () => {
    const servers = {
      plain: http('https://plain.example.com'),
      remote: {
        ...http('https://example.com'),
        extensions: { 'org.example': { enabled: true } },
      },
      invalid: {
        ...http('https://example.com'),
        extensions: { 'org.example': null },
      },
    };
    const draft = () =>
      loadAgentPluginMcpServers(pluginRoot, pluginDataRoot, {
        schemaVersion: '1.1.0',
      });
    writeMcp(servers);
    expect(await draft()).toEqual({});
    writeMcp(servers, {
      extra: {
        $schema: 'https://agent-plugins.org/schemas/1.1.0/mcp.schema.json',
      },
    });
    expect(await load()).toEqual({});
    expect(await draft()).toEqual({
      plain: loadedHttp('https://plain.example.com'),
      remote: loadedHttp('https://example.com'),
    });
  });

  it('maps valid stdio and Streamable HTTP entries independently', async () => {
    const resolvedPluginRoot = fs.realpathSync.native(pluginRoot);
    const resolvedDataRoot = path.join(
      fs.realpathSync.native(path.dirname(pluginDataRoot)),
      path.basename(pluginDataRoot),
    );
    writeMcp({
      local: {
        type: 'stdio',
        command: './bin/server',
        args: ['${PLUGIN_ROOT}/input', '${PLUGIN_DATA}/state'],
        env: { CACHE: '${PLUGIN_DATA}/cache' },
        cwd: '${PLUGIN_ROOT}/work',
      },
      remote: {
        ...http('https://example.com/mcp'),
        headers: {
          'X-Plugin': 'portable',
          Authorization: 'removed',
          'Content-Type': 'removed',
        },
      },
      unsupported: { type: 'sse', url: 'https://example.com/sse' },
      invalid: { type: 'stdio', command: '../escape' },
    });

    const servers = await load({ createDataDir: true });

    expect(Object.keys(servers)).toEqual(['local', 'remote']);
    expect(servers['local']).toMatchObject({
      command: path.join(resolvedPluginRoot, 'bin', 'server'),
      args: [`${resolvedPluginRoot}/input`, `${resolvedDataRoot}/state`],
      cwd: path.join(resolvedPluginRoot, 'work'),
      agentPluginV1: true,
    });
    expect(servers['local']?.env).toMatchObject({
      PLUGIN_ROOT: resolvedPluginRoot,
      PLUGIN_DATA: resolvedDataRoot,
      CACHE: `${resolvedDataRoot}/cache`,
    });
    expect(servers['remote']).toEqual({
      httpUrl: 'https://example.com/mcp',
      headers: { 'X-Plugin': 'portable' },
      agentPluginV1: true,
    });
    expect(fs.statSync(pluginDataRoot).isDirectory()).toBe(true);
  });

  it('creates stdio cwd directories inside PLUGIN_DATA', async () => {
    writeMcp({
      local: {
        type: 'stdio',
        command: './bin/server',
        cwd: '${PLUGIN_DATA}/work',
      },
    });

    const server = (await load({ createDataDir: true }))['local'];

    expect(server).toBeDefined();
    expect(fs.statSync(server!.cwd!).isDirectory()).toBe(true);
    expect(() => validateAgentPluginStdioRuntimePaths(server!)).not.toThrow();
  });

  it('disables all MCP on a top-level error', async () => {
    writeMcp({}, { extra: { unknown: true } });
    expect(await load()).toEqual({});
  });

  it('rejects unsafe HTTP endpoints and reserved environment variables', async () => {
    writeMcp({
      insecure: http('http://example.com/mcp'),
      reserved: {
        type: 'stdio',
        command: 'node',
        env: { PLUGIN_ROOT: 'override' },
      },
      loopback: http('http://127.0.0.1:3000/mcp'),
    });
    expect(await load()).toEqual({
      loopback: loadedHttp('http://127.0.0.1:3000/mcp'),
    });
  });

  it('expands variables once and isolates escaping package paths', async () => {
    const resolvedPluginRoot = fs.realpathSync.native(pluginRoot);
    const literalDataRoot = path.join(
      path.dirname(pluginDataRoot),
      '${PLUGIN_ROOT}',
    );
    const resolvedLiteralDataRoot = path.join(
      fs.realpathSync.native(path.dirname(literalDataRoot)),
      path.basename(literalDataRoot),
    );
    writeMcp({
      singlePass: {
        type: 'stdio',
        command: 'node',
        args: ['${PLUGIN_DATA}'],
        env: { LITERAL: '${PLUGIN_ROOT}/${UNKNOWN}' },
        cwd: '${PLUGIN_DATA}/work',
      },
      badCommand: { type: 'stdio', command: './../escape' },
      driveRelativeCommand: { type: 'stdio', command: 'C:escape' },
      badCwd: { type: 'stdio', command: 'node', cwd: './../escape' },
    });

    const servers = await load(undefined, literalDataRoot);

    expect(Object.keys(servers)).toEqual(['singlePass']);
    expect(servers['singlePass']?.args).toEqual([resolvedLiteralDataRoot]);
    expect(servers['singlePass']?.args?.[0]).toContain('${PLUGIN_ROOT}');
    expect(servers['singlePass']?.env?.['LITERAL']).toBe(
      `${resolvedPluginRoot}/${'${UNKNOWN}'}`,
    );
    expect(servers['singlePass']?.cwd).toBe(
      path.join(resolvedLiteralDataRoot, 'work'),
    );
  });

  it('keeps HTTP servers when the stdio data directory cannot be created', async () => {
    const fileParent = path.join(path.dirname(pluginDataRoot), 'file');
    fs.writeFileSync(fileParent, 'not a directory');
    writeMcp({
      local: { type: 'stdio', command: 'node' },
      remote: http('https://example.com/mcp'),
    });

    expect(
      await load({ createDataDir: true }, path.join(fileParent, 'data')),
    ).toEqual({ remote: loadedHttp('https://example.com/mcp') });
  });

  it('validates remote URL and headers per entry', async () => {
    writeMcp({
      credentials: http('https://user@example.com/mcp'),
      fragment: http('https://example.com/mcp#fragment'),
      duplicateHeader: {
        ...http('https://example.com/mcp'),
        headers: { 'X-Test': 'one', 'x-test': 'two' },
      },
      invalidHeader: {
        ...http('https://example.com/mcp'),
        headers: { 'X-Test': 'bad\nvalue' },
      },
      ipv6Loopback: http('http://[::1]:3000/mcp'),
    });

    expect(await load()).toEqual({
      ipv6Loopback: loadedHttp('http://[::1]:3000/mcp'),
    });
  });

  it('retains valid prototype-named servers and headers as own fields', async () => {
    const headers: Record<string, unknown> = {};
    Object.defineProperty(headers, '__proto__', {
      value: 'literal',
      enumerable: true,
    });
    const entries: Record<string, unknown> = {};
    Object.defineProperty(entries, '__proto__', {
      value: { ...http('https://example.com/mcp'), headers },
      enumerable: true,
    });
    writeMcp(entries);

    const servers = await load();

    expect(Object.hasOwn(servers, '__proto__')).toBe(true);
    expect(
      Object.hasOwn(servers['__proto__']?.headers ?? {}, '__proto__'),
    ).toBe(true);
  });

  it.runIf(process.platform !== 'win32')(
    'loads an mcp.json symlink contained in the plugin',
    async () => {
      const inside = path.join(pluginRoot, 'inside-mcp.json');
      writeMcp({ local: { type: 'stdio', command: 'node' } }, { file: inside });
      fs.symlinkSync(inside, path.join(pluginRoot, 'mcp.json'));

      expect(await load()).toMatchObject({
        local: { command: 'node', agentPluginV1: true },
      });
    },
  );

  it.runIf(process.platform !== 'win32')(
    'disables MCP when mcp.json is a symlink escape',
    async () => {
      const outside = `${pluginRoot}-outside-mcp.json`;
      writeMcp({}, { file: outside });
      fs.symlinkSync(outside, path.join(pluginRoot, 'mcp.json'));
      expect(await load()).toEqual({});
      fs.rmSync(outside, { force: true });
    },
  );

  it.runIf(process.platform !== 'win32')(
    'revalidates linked stdio paths immediately before launch',
    async () => {
      writeMcp({
        local: {
          type: 'stdio',
          command: './bin/server',
          cwd: '${PLUGIN_ROOT}/work',
        },
      });
      const server = (await load({ createDataDir: true }))['local'];
      expect(server).toBeDefined();
      expect(() => validateAgentPluginStdioRuntimePaths(server!)).not.toThrow();

      const outside = `${pluginRoot}-outside-server`;
      fs.writeFileSync(outside, 'outside');
      fs.rmSync(path.join(pluginRoot, 'bin', 'server'));
      fs.symlinkSync(outside, path.join(pluginRoot, 'bin', 'server'));

      expect(() => validateAgentPluginStdioRuntimePaths(server!)).toThrow(
        'outside plugin root',
      );
      fs.rmSync(outside, { force: true });
    },
  );
});
