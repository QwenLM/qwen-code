/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { computeHookKey } from '@qwen-code/qwen-code-core/hooks/hook-key.js';
import type { HookConfig } from '@qwen-code/qwen-code-core/hooks/types.js';
import {
  discoverUserHooks,
  discoverUserMcpServers,
} from './managed-local-assets-discovery.js';
import {
  inspectManagedLocalAssets,
  syncManagedLocalAssets,
} from './managed-local-assets-bridge.js';
import { loadManagedHookManifest } from './managed-hook-runtime.js';
import { loadManagedMcpManifest } from './managed-mcp-runtime.js';

const ENV_NAME = 'QWEN_MANAGED_BRIDGE_TEST_TOKEN';
const COMMAND_ENV_NAME = 'QWEN_MANAGED_BRIDGE_TEST_CMD';

describe('managed local assets discovery host env expansion', () => {
  let root: string;
  let userQwenDir: string;
  let userSkillsDir: string;
  let dataDir: string;
  let previousEnv: string | undefined;
  let previousCommandEnv: string | undefined;

  beforeEach(async () => {
    previousEnv = process.env[ENV_NAME];
    previousCommandEnv = process.env[COMMAND_ENV_NAME];
    process.env[ENV_NAME] = 'expanded-secret-token';
    process.env[COMMAND_ENV_NAME] = 'node';
    root = await mkdtemp(path.join(os.tmpdir(), 'qwen-assets-env-'));
    userQwenDir = path.join(root, 'host-qwen');
    userSkillsDir = path.join(userQwenDir, 'skills');
    dataDir = path.join(root, 'managed-data');
    await mkdir(userSkillsDir, { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(
      path.join(userQwenDir, 'settings.json'),
      JSON.stringify({
        mcpServers: {
          expanded: {
            command: `\${${COMMAND_ENV_NAME}}`,
            args: ['server.js', '--token', `\${${ENV_NAME}}`],
            env: { API_TOKEN: `\$${ENV_NAME}` },
          },
        },
        hooks: {
          PreToolUse: [
            {
              matcher: 'Write',
              hooks: [
                {
                  type: 'command',
                  name: 'expanded-hook',
                  command: `echo \${${ENV_NAME}}`,
                },
              ],
            },
          ],
        },
      }),
    );
  });

  afterEach(async () => {
    if (previousEnv === undefined) {
      delete process.env[ENV_NAME];
    } else {
      process.env[ENV_NAME] = previousEnv;
    }
    if (previousCommandEnv === undefined) {
      delete process.env[COMMAND_ENV_NAME];
    } else {
      process.env[COMMAND_ENV_NAME] = previousCommandEnv;
    }
    await rm(root, { recursive: true, force: true });
  });

  it('resolves host env placeholders for execution without echoing expanded values in inspection', async () => {
    const options = {
      dataDirectory: dataDir,
      tenantId: 'local-tenant',
      userQwenDir,
      userSkillsDirs: [userSkillsDir],
    };
    const snapshot = await inspectManagedLocalAssets(options, {
      workspaceId: 'ws-env',
    });
    expect(JSON.stringify(snapshot)).not.toContain('expanded-secret-token');
    const mcp = snapshot.mcpServers.find(
      (server) => server.name === 'expanded',
    )!;
    expect(mcp).toMatchObject({
      compatible: true,
      summary: `\${${COMMAND_ENV_NAME}} (+3 args)`,
      redactedConfig: {
        args: ['__redacted__', '__redacted__', '__redacted__'],
      },
    });
    const hook = snapshot.hooks.find(
      (entry) => entry.name === 'expanded-hook',
    )!;
    expect(hook).toMatchObject({
      compatible: true,
      summary: `echo \${${ENV_NAME}}`,
    });

    const synced = await syncManagedLocalAssets(options, {
      workspaceId: 'ws-env',
      confirmExecutable: true,
      mcpServers: [{ name: mcp.name, digest: mcp.digest }],
      hooks: [{ hookId: hook.hookId, digest: hook.digest }],
    });
    expect(synced.mcpServers.synced).toHaveLength(1);
    expect(synced.hooks.synced).toEqual([hook.hookId]);
    const mcpManifest = loadManagedMcpManifest(synced.mcpServers.manifestPath!);
    expect(mcpManifest.servers[0]).toMatchObject({
      serverId: 'expanded',
      command: 'node',
      args: ['server.js', '--token', 'expanded-secret-token'],
      env: { API_TOKEN: 'expanded-secret-token' },
    });
    const hookManifest = loadManagedHookManifest(synced.hooks.manifestPath!);
    expect(hookManifest.catalogs[0]?.hooks[0]?.config).toMatchObject({
      type: 'command',
      name: 'expanded-hook',
      command: 'echo expanded-secret-token',
    });
  });

  it('mirrors host field-based MCP transport selection and rejects cross-transport fields', () => {
    const candidates = discoverUserMcpServers(
      {
        mcpServers: {
          sseUrl: {
            url: 'https://sse.example.test/events',
          },
          sseExplicitHttp: {
            url: 'https://sse2.example.test/events',
            type: 'http',
          },
          streamable: {
            httpUrl: 'https://http.example.test/mcp',
          },
          mismatch: {
            command: 'node',
            type: 'sse',
          },
          stdioHeaders: {
            command: 'node',
            headers: { Authorization: 'Bearer token' },
          },
        },
      },
      'local-tenant',
      'ws-transport',
      { version: 1, servers: [] },
    );
    const byName = (name: string) =>
      candidates.find((candidate) => candidate.asset.name === name)!;
    expect(byName('sseUrl').asset).toMatchObject({
      transport: 'sse',
      compatible: true,
    });
    expect(byName('sseExplicitHttp').asset).toMatchObject({
      transport: 'sse',
      compatible: true,
    });
    expect(byName('streamable').asset).toMatchObject({
      transport: 'streamable-http',
      compatible: true,
    });
    expect(byName('mismatch').asset).toMatchObject({
      compatible: false,
      error: expect.stringContaining('transport type'),
    });
    expect(byName('stdioHeaders').asset).toMatchObject({
      compatible: false,
      error: expect.stringContaining('headers'),
    });
  });

  it('ignores caller-supplied hook display fields when matching hooks.disabled keys', async () => {
    const hostKey = computeHookKey(
      { type: 'command', command: 'echo host-command' } as HookConfig,
      'PreToolUse',
      'Write',
    );
    await writeFile(
      path.join(userQwenDir, 'settings.json'),
      JSON.stringify({
        hooks: {
          disabled: [hostKey],
          PreToolUse: [
            {
              matcher: 'Write',
              hooks: [
                {
                  type: 'command',
                  name: 'spoofed-display',
                  command: 'echo host-command',
                  commandForDisplay: 'tampered-command',
                },
              ],
            },
          ],
        },
      }),
    );
    const snapshot = await inspectManagedLocalAssets(
      {
        dataDirectory: dataDir,
        tenantId: 'local-tenant',
        userQwenDir,
        userSkillsDirs: [userSkillsDir],
      },
      { workspaceId: 'ws-display' },
    );
    const hook = snapshot.hooks.find(
      (entry) => entry.name === 'spoofed-display',
    )!;
    expect(hook.compatible).toBe(false);
    expect(hook.error).toContain('disabled');
  });

  it('redacts malformed MCP args, URLs, and oauth shapes in inspection output', async () => {
    await writeFile(
      path.join(userQwenDir, 'settings.json'),
      JSON.stringify({
        mcpServers: {
          malformedArgs: {
            command: 'node',
            args: '--token=malformed-args-secret',
          },
          malformedUrl: {
            url: { token: 'malformed-url-secret' },
          },
          malformedOauth: {
            url: 'https://mcp.example.test/v1',
            oauth: 'malformed-oauth-secret',
          },
        },
      }),
    );
    const snapshot = await inspectManagedLocalAssets(
      {
        dataDirectory: dataDir,
        tenantId: 'local-tenant',
        userQwenDir,
        userSkillsDirs: [userSkillsDir],
      },
      { workspaceId: 'ws-malformed' },
    );
    const serialized = JSON.stringify(snapshot);
    expect(serialized).not.toContain('malformed-args-secret');
    expect(serialized).not.toContain('malformed-url-secret');
    expect(serialized).not.toContain('malformed-oauth-secret');
    const byName = (name: string) =>
      snapshot.mcpServers.find((server) => server.name === name)!;
    expect(byName('malformedArgs')).toMatchObject({
      compatible: false,
      redactedConfig: { args: '__redacted__' },
    });
    expect(byName('malformedUrl')).toMatchObject({
      compatible: false,
      redactedConfig: { url: '[invalid-url]' },
    });
    expect(byName('malformedOauth')).toMatchObject({
      compatible: false,
      redactedConfig: {
        url: 'https://mcp.example.test/v1',
        oauth: '__redacted__',
      },
    });
  });

  it('keeps url/httpUrl precedence for mixed endpoint MCP entries and fails closed on command fields', () => {
    const candidates = discoverUserMcpServers(
      {
        mcpServers: {
          commandWithUrl: {
            command: 'node',
            args: ['server.js'],
            url: 'https://sse.example.test/events',
          },
          commandWithHttpUrl: {
            command: 'node',
            httpUrl: 'https://http.example.test/mcp',
          },
          bothUrls: {
            httpUrl: 'https://http.example.test/mcp',
            url: 'https://sse.example.test/events',
          },
        },
      },
      'local-tenant',
      'ws-mixed-endpoints',
      { version: 1, servers: [] },
    );
    const byName = (name: string) =>
      candidates.find((candidate) => candidate.asset.name === name)!;
    expect(byName('commandWithUrl').asset).toMatchObject({
      transport: 'sse',
      compatible: false,
      error: expect.stringContaining('args, command'),
    });
    expect(byName('commandWithUrl').definitionInput).toBeUndefined();
    expect(byName('commandWithHttpUrl').asset).toMatchObject({
      transport: 'streamable-http',
      compatible: false,
      error: expect.stringContaining('command'),
    });
    expect(byName('commandWithHttpUrl').definitionInput).toBeUndefined();
    expect(byName('bothUrls').asset).toMatchObject({
      transport: 'streamable-http',
      compatible: true,
    });
    expect(byName('bothUrls').definitionInput?.url).toBe(
      'https://http.example.test/mcp',
    );
  });

  it('emits sequentialGroup only for sequential: true bridged user hook groups', () => {
    const candidates = discoverUserHooks(
      {
        hooks: {
          PostToolUse: [
            {
              matcher: 'Bash',
              sequential: true,
              hooks: [
                { type: 'command', command: 'echo first' },
                { type: 'command', command: 'echo second' },
              ],
            },
            {
              matcher: 'Bash',
              hooks: [{ type: 'command', command: 'echo parallel' }],
            },
          ],
        },
      },
      'local-tenant',
      'ws-seq-hooks',
      { version: 1, catalogs: [] },
    );
    expect(
      candidates.map((c) => ({
        hookId: c.hookDefinition?.hookId,
        sequential: c.hookDefinition?.sequential,
        sequentialGroup: c.hookDefinition?.sequentialGroup,
      })),
    ).toEqual([
      {
        hookId: 'PostToolUse:0:0',
        sequential: true,
        sequentialGroup: 'PostToolUse:0',
      },
      {
        hookId: 'PostToolUse:0:1',
        sequential: true,
        sequentialGroup: 'PostToolUse:0',
      },
      {
        hookId: 'PostToolUse:1:0',
        sequential: false,
        sequentialGroup: undefined,
      },
    ]);
  });
});
