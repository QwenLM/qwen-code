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
  LOCAL_USER_HOOK_CATALOG_ID,
  ensureManagedLocalAssetManifestPaths,
  readManagedLocalAssetManifestActivity,
} from './managed-local-assets-bridge.js';

describe('managed-local-assets-bridge activation reporting', () => {
  let root: string;
  let dataDir: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'qwen-assets-activation-'));
    dataDir = path.join(root, 'managed-data');
    await mkdir(dataDir, { recursive: true });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('reports bridge activation from manifest content, not from ensured path presence', async () => {
    const paths = await ensureManagedLocalAssetManifestPaths(dataDir);
    // Ensured manifests exist as real files but carry no entries.
    expect(readManagedLocalAssetManifestActivity(paths)).toEqual({
      mcpManifestActive: false,
      hookManifestActive: false,
    });

    const hookCatalog = {
      version: 1,
      catalogs: [
        {
          tenantId: 'local-tenant',
          workspaceId: 'ws-1',
          catalogId: LOCAL_USER_HOOK_CATALOG_ID,
          catalogRevision: 1,
          definitionDigest: 'b'.repeat(64),
          hooks: [
            {
              hookId: 'PostToolUse:0:0',
              eventName: 'PostToolUse',
              sequential: false,
              onceKey: null,
              failClosed: false,
              async: false,
              config: { type: 'command', command: 'echo 1' },
              source: 'user',
              sourceTrusted: true,
              enabled: true,
            },
          ],
        },
      ],
    };
    const mcpServer = {
      version: 1,
      servers: [
        {
          tenantId: 'local-tenant',
          workspaceId: 'ws-1',
          serverId: 'docs',
          serverRevision: 1,
          definitionDigest: 'c'.repeat(64),
          transport: 'stdio',
          command: 'npx',
          args: ['-y', '@example/docs-mcp'],
        },
      ],
    };

    // Asymmetric arms pin each flag to its own manifest (a swapped-operand
    // mutant cannot satisfy both).
    await writeFile(paths.hookManifestPath, JSON.stringify(hookCatalog), {
      mode: 0o600,
    });
    expect(readManagedLocalAssetManifestActivity(paths)).toEqual({
      mcpManifestActive: false,
      hookManifestActive: true,
    });

    await writeFile(paths.mcpManifestPath, JSON.stringify(mcpServer), {
      mode: 0o600,
    });
    await writeFile(
      paths.hookManifestPath,
      JSON.stringify({ version: 1, catalogs: [] }),
      { mode: 0o600 },
    );
    expect(readManagedLocalAssetManifestActivity(paths)).toEqual({
      mcpManifestActive: true,
      hookManifestActive: false,
    });

    // Unreadable/invalid manifests fail closed to inactive independently.
    await writeFile(paths.hookManifestPath, 'not-json', { mode: 0o600 });
    expect(readManagedLocalAssetManifestActivity(paths)).toEqual({
      mcpManifestActive: true,
      hookManifestActive: false,
    });

    await writeFile(paths.mcpManifestPath, 'not-json', { mode: 0o600 });
    expect(readManagedLocalAssetManifestActivity(paths)).toEqual({
      mcpManifestActive: false,
      hookManifestActive: false,
    });
  });
});
