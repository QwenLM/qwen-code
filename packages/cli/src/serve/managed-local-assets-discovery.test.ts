/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  inspectManagedLocalAssets,
  syncManagedLocalAssets,
} from './managed-local-assets-bridge.js';
import { loadManagedHookManifest } from './managed-hook-runtime.js';
import { loadManagedMcpManifest } from './managed-mcp-runtime.js';

const ENV_NAME = 'QWEN_MANAGED_BRIDGE_TEST_TOKEN';

describe('managed local assets discovery host env expansion', () => {
  let root: string;
  let userQwenDir: string;
  let userSkillsDir: string;
  let dataDir: string;
  let previousEnv: string | undefined;

  beforeEach(async () => {
    previousEnv = process.env[ENV_NAME];
    process.env[ENV_NAME] = 'expanded-secret-token';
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
            command: 'node',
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
      summary: 'node (+3 args)',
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
});
