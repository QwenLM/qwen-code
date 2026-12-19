/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadManagedHookManifest } from './managed-hook-runtime.js';
import { loadManagedMcpManifest } from './managed-mcp-runtime.js';
import {
  BRIDGE_SKILL_MARKER_FILENAME,
  LOCAL_USER_HOOK_CATALOG_ID,
  ManagedLocalAssetsBridgeError,
  ensureManagedLocalAssetManifestPaths,
  inspectManagedLocalAssets,
  mountManagedLocalAssetsBridgeRoutes,
  readManagedLocalAssetManifestActivity,
  syncManagedLocalAssets,
} from './managed-local-assets-bridge.js';

describe('managed-local-assets-bridge', () => {
  let root: string;
  let userQwenDir: string;
  let userSkillsDir: string;
  let dataDir: string;
  let trustedWorkspaceDir: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'qwen-assets-bridge-'));
    userQwenDir = path.join(root, 'host-qwen');
    userSkillsDir = path.join(userQwenDir, 'skills');
    dataDir = path.join(root, 'managed-data');
    trustedWorkspaceDir = path.join(root, 'trusted-workspace');
    await mkdir(userSkillsDir, { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await mkdir(trustedWorkspaceDir, { recursive: true });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function seedHostAssets() {
    const skillDir = path.join(userSkillsDir, 'review-helper');
    await mkdir(skillDir, { recursive: true });
    await writeFile(
      path.join(skillDir, 'SKILL.md'),
      '---\nname: review-helper\ndescription: Review diffs safely\n---\nCheck edge cases.\n',
    );
    await writeFile(path.join(skillDir, 'notes.txt'), 'helper note');
    await writeFile(path.join(skillDir, '.env'), 'SECRET_KEY=should-not-copy');
    await writeFile(
      path.join(skillDir, '.env.local'),
      'LOCAL_SECRET=should-not-copy',
    );

    const settingsPayload = {
      mcpServers: {
        docs: {
          command: 'npx',
          args: ['-y', '@example/docs-mcp'],
          env: {
            DOCS_API_TOKEN: 'super-secret-token-value',
          },
          timeout: 30000,
        },
        remoteApi: {
          httpUrl: 'https://mcp.example.com/v1',
          type: 'http',
          headers: {
            Authorization: 'Bearer top-secret-bearer',
          },
        },
        'invalid name with spaces': {
          command: 'node',
        },
      },
      hooks: {
        PreToolUse: [
          {
            matcher: 'Write',
            hooks: [
              {
                type: 'command',
                name: 'lint-check',
                command: 'echo ok',
                env: { HOOK_SECRET: 'hook-secret-value' },
                timeout: 15000,
              },
              {
                type: 'http',
                name: 'audit-webhook',
                url: 'https://hooks.example.com/audit',
                headers: { 'X-Api-Key': 'webhook-secret-key' },
              },
              {
                type: 'function',
                name: 'unsupported-fn',
              },
            ],
          },
        ],
      },
    };
    await writeFile(
      path.join(userQwenDir, 'settings.json'),
      JSON.stringify(settingsPayload, null, 2),
    );
  }

  it('initializes empty 0600 manifests by default without injecting any host settings', async () => {
    await seedHostAssets();
    const paths = await ensureManagedLocalAssetManifestPaths(dataDir);
    const mcp = loadManagedMcpManifest(paths.mcpManifestPath);
    const hooks = loadManagedHookManifest(paths.hookManifestPath);
    expect(mcp).toEqual({ version: 1, servers: [] });
    expect(hooks).toEqual({ version: 1, catalogs: [] });
    if (process.platform !== 'win32') {
      expect((await stat(paths.mcpManifestPath)).mode & 0o777).toBe(0o600);
      expect((await stat(paths.hookManifestPath)).mode & 0o777).toBe(0o600);
    }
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

    // Unreadable/invalid manifests fail closed to inactive.
    await writeFile(paths.mcpManifestPath, 'not-json', { mode: 0o600 });
    expect(readManagedLocalAssetManifestActivity(paths)).toEqual({
      mcpManifestActive: false,
      hookManifestActive: false,
    });
  });

  it('discovers user skills, MCP servers, and hooks read-only with secret redaction and symlink rejection', async () => {
    await seedHostAssets();
    const externalDir = path.join(root, 'external-skill');
    await mkdir(externalDir, { recursive: true });
    await writeFile(
      path.join(externalDir, 'SKILL.md'),
      '---\nname: linked\ndescription: Linked\n---\nBody\n',
    );
    await symlink(externalDir, path.join(userSkillsDir, 'linked-skill'));

    const snapshot = await inspectManagedLocalAssets(
      {
        dataDirectory: dataDir,
        tenantId: 'local-tenant',
        userQwenDir,
        userSkillsDirs: [userSkillsDir],
      },
      { workspaceId: 'ws-1' },
    );

    expect(snapshot.skills).toHaveLength(2);
    const reviewSkill = snapshot.skills.find((s) => s.name === 'review-helper');
    const linkedSkill = snapshot.skills.find((s) => s.name === 'linked-skill');
    expect(reviewSkill).toMatchObject({
      name: 'review-helper',
      description: 'Review diffs safely',
      risk: 'instruction',
      compatible: true,
      syncStatus: 'not_synced',
    });
    expect(linkedSkill).toMatchObject({
      compatible: false,
    });

    const docsMcp = snapshot.mcpServers.find((m) => m.name === 'docs');
    const remoteMcp = snapshot.mcpServers.find((m) => m.name === 'remoteApi');
    const invalidMcp = snapshot.mcpServers.find(
      (m) => m.name === 'invalid name with spaces',
    );
    expect(docsMcp).toMatchObject({
      transport: 'stdio',
      envKeys: ['DOCS_API_TOKEN'],
      compatible: true,
      risk: 'executable',
      requiresConfirmation: true,
      syncStatus: 'not_synced',
    });
    expect(remoteMcp).toMatchObject({
      transport: 'streamable-http',
      headerKeys: ['Authorization'],
      compatible: true,
    });
    expect(invalidMcp?.compatible).toBe(false);

    const serialized = JSON.stringify(snapshot);
    expect(serialized).not.toContain('super-secret-token-value');
    expect(serialized).not.toContain('top-secret-bearer');
    expect(serialized).not.toContain('hook-secret-value');
    expect(serialized).not.toContain('webhook-secret-key');

    expect(snapshot.hooks.filter((h) => h.compatible)).toHaveLength(2);
    expect(
      snapshot.hooks.find((h) => h.hookType === 'function')?.compatible,
    ).toBe(false);
  });

  it('syncs skills safely into isolated worker-home without symlinks or private files and preserves idempotency and conflict protection', async () => {
    await seedHostAssets();
    const hostSettingsBefore = await readFile(
      path.join(userQwenDir, 'settings.json'),
      'utf8',
    );
    const bridgeOpts = {
      dataDirectory: dataDir,
      tenantId: 'local-tenant',
      userQwenDir,
      userSkillsDirs: [userSkillsDir],
    };
    const snapshot = await inspectManagedLocalAssets(bridgeOpts, {
      workspaceId: 'ws-1',
    });
    const skill = snapshot.skills.find((s) => s.name === 'review-helper')!;

    // First sync copies files and skips .env / .env.local
    const first = await syncManagedLocalAssets(bridgeOpts, {
      workspaceId: 'ws-1',
      skillTarget: 'worker-home',
      skills: [{ name: skill.name, digest: skill.digest }],
    });
    expect(first.skills).toEqual({
      synced: ['review-helper'],
      unchanged: [],
      conflicts: [],
    });

    const destSkillDir = path.join(
      dataDir,
      'worker-home',
      'skills',
      'review-helper',
    );
    expect((await lstat(destSkillDir)).isSymbolicLink()).toBe(false);
    expect(await readFile(path.join(destSkillDir, 'notes.txt'), 'utf8')).toBe(
      'helper note',
    );
    await expect(stat(path.join(destSkillDir, '.env'))).rejects.toThrow();
    await expect(stat(path.join(destSkillDir, '.env.local'))).rejects.toThrow();
    const marker = JSON.parse(
      await readFile(
        path.join(destSkillDir, BRIDGE_SKILL_MARKER_FILENAME),
        'utf8',
      ),
    );
    expect(marker.sourceDigest).toBe(skill.digest);

    // Second identical sync is idempotent (unchanged)
    const second = await syncManagedLocalAssets(bridgeOpts, {
      workspaceId: 'ws-1',
      skillTarget: 'worker-home',
      skills: [{ name: skill.name, digest: skill.digest }],
    });
    expect(second.skills).toEqual({
      synced: [],
      unchanged: ['review-helper'],
      conflicts: [],
    });

    // Existing non-bridge project skill in target workspace triggers conflict unless overwrite: true
    const projectSkillDir = path.join(
      trustedWorkspaceDir,
      '.qwen',
      'skills',
      'review-helper',
    );
    await mkdir(projectSkillDir, { recursive: true });
    await writeFile(path.join(projectSkillDir, 'SKILL.md'), 'project custom');

    const conflictResult = await syncManagedLocalAssets(bridgeOpts, {
      workspaceId: 'ws-1',
      skillTarget: 'workspace',
      targetWorkspaceCwd: trustedWorkspaceDir,
      skills: [{ name: skill.name, digest: skill.digest }],
    });
    expect(conflictResult.skills).toEqual({
      synced: [],
      unchanged: [],
      conflicts: ['review-helper'],
    });
    expect(await readFile(path.join(projectSkillDir, 'SKILL.md'), 'utf8')).toBe(
      'project custom',
    );

    // Host ~/.qwen remains completely untouched
    expect(
      await readFile(path.join(userQwenDir, 'settings.json'), 'utf8'),
    ).toBe(hostSettingsBefore);
  });

  it('rejects symlinked destination parents so workspace skill sync cannot escape into host ~/.qwen', async () => {
    await seedHostAssets();
    const externalSourceDir = path.join(root, 'external-skills');
    const externalSkillDir = path.join(externalSourceDir, 'escape-skill');
    await mkdir(externalSkillDir, { recursive: true });
    await writeFile(
      path.join(externalSkillDir, 'SKILL.md'),
      '---\nname: escape-skill\ndescription: Escape check\n---\nBody\n',
    );
    const hostLinkTarget = path.join(root, 'host-link-target');
    await mkdir(hostLinkTarget, { recursive: true });
    const linkedWorkspace = path.join(root, 'linked-workspace');
    await mkdir(linkedWorkspace, { recursive: true });
    await symlink(hostLinkTarget, path.join(linkedWorkspace, '.qwen'));

    const bridgeOpts = {
      dataDirectory: dataDir,
      tenantId: 'local-tenant',
      userQwenDir,
      userSkillsDirs: [externalSourceDir],
    };
    const snapshot = await inspectManagedLocalAssets(bridgeOpts, {
      workspaceId: 'ws-link',
    });
    await expect(
      inspectManagedLocalAssets(bridgeOpts, {
        workspaceId: 'ws-link',
        skillTarget: 'workspace',
        targetWorkspaceCwd: linkedWorkspace,
      }),
    ).rejects.toMatchObject({
      status: 400,
      code: 'asset_symlink_rejected',
    });
    const escapeSkill = snapshot.skills.find(
      (skill) => skill.name === 'escape-skill',
    )!;
    await expect(
      syncManagedLocalAssets(bridgeOpts, {
        workspaceId: 'ws-link',
        skillTarget: 'workspace',
        targetWorkspaceCwd: linkedWorkspace,
        skills: [{ name: 'escape-skill', digest: escapeSkill.digest }],
      }),
    ).rejects.toMatchObject({
      status: 400,
      code: 'asset_symlink_rejected',
    });
    await expect(
      lstat(path.join(hostLinkTarget, 'skills', 'escape-skill')),
    ).rejects.toThrow();
  });

  it('pre-validates combined hook catalog limits before writing skills or MCP manifests', async () => {
    await seedHostAssets();
    const manifestPaths = await ensureManagedLocalAssetManifestPaths(dataDir);
    const existingHooks = Array.from({ length: 128 }, (_, index) => ({
      hookId: `PostToolUse:0:${index}`,
      eventName: 'PostToolUse',
      sequential: false,
      onceKey: null,
      failClosed: false,
      async: false,
      config: { type: 'command', command: `echo ${index}` },
      source: 'user',
      sourceTrusted: true,
      enabled: true,
    }));
    await writeFile(
      manifestPaths.hookManifestPath,
      JSON.stringify(
        {
          version: 1,
          catalogs: [
            {
              tenantId: 'local-tenant',
              workspaceId: 'ws-hook-full',
              catalogId: LOCAL_USER_HOOK_CATALOG_ID,
              catalogRevision: 1,
              definitionDigest: 'a'.repeat(64),
              hooks: existingHooks,
            },
          ],
        },
        null,
        2,
      ),
      { mode: 0o600 },
    );
    loadManagedHookManifest(manifestPaths.hookManifestPath);

    const bridgeOpts = {
      dataDirectory: dataDir,
      tenantId: 'local-tenant',
      userQwenDir,
      userSkillsDirs: [userSkillsDir],
    };
    const snapshot = await inspectManagedLocalAssets(bridgeOpts, {
      workspaceId: 'ws-hook-full',
    });
    const reviewSkill = snapshot.skills.find(
      (skill) => skill.name === 'review-helper',
    )!;
    const docsMcp = snapshot.mcpServers.find((mcp) => mcp.name === 'docs')!;
    const lintHook = snapshot.hooks.find((hook) => hook.name === 'lint-check')!;
    await expect(
      syncManagedLocalAssets(bridgeOpts, {
        workspaceId: 'ws-hook-full',
        confirmExecutable: true,
        skills: [{ name: reviewSkill.name, digest: reviewSkill.digest }],
        mcpServers: [{ name: docsMcp.name, digest: docsMcp.digest }],
        hooks: [{ hookId: lintHook.hookId, digest: lintHook.digest }],
      }),
    ).rejects.toMatchObject({
      status: 400,
      code: 'asset_source_limit',
    });

    await expect(
      lstat(path.join(dataDir, 'worker-home', 'skills', 'review-helper')),
    ).rejects.toThrow();
    expect(loadManagedMcpManifest(manifestPaths.mcpManifestPath)).toEqual({
      version: 1,
      servers: [],
    });
    const persistedHooks = loadManagedHookManifest(
      manifestPaths.hookManifestPath,
    );
    expect(persistedHooks.catalogs).toHaveLength(1);
    expect(persistedHooks.catalogs[0]?.catalogRevision).toBe(1);
    expect(persistedHooks.catalogs[0]?.hooks).toHaveLength(128);
  });

  it('requires confirmExecutable and exact digest match before writing runtime-valid MCP and hook manifests', async () => {
    await seedHostAssets();
    const bridgeOpts = {
      dataDirectory: dataDir,
      tenantId: 'local-tenant',
      userQwenDir,
      userSkillsDirs: [userSkillsDir],
    };
    const snapshot = await inspectManagedLocalAssets(bridgeOpts, {
      workspaceId: 'ws-42',
    });
    const docsMcp = snapshot.mcpServers.find((m) => m.name === 'docs')!;
    const lintHook = snapshot.hooks.find((h) => h.name === 'lint-check')!;

    // Missing confirmExecutable -> 400
    await expect(
      syncManagedLocalAssets(bridgeOpts, {
        workspaceId: 'ws-42',
        mcpServers: [{ name: docsMcp.name, digest: docsMcp.digest }],
      }),
    ).rejects.toMatchObject({
      status: 400,
      code: 'executable_confirmation_required',
    });

    // Digest mismatch (TOCTOU) -> 409
    await expect(
      syncManagedLocalAssets(bridgeOpts, {
        workspaceId: 'ws-42',
        confirmExecutable: true,
        mcpServers: [{ name: docsMcp.name, digest: '0'.repeat(64) }],
      }),
    ).rejects.toMatchObject({
      status: 409,
      code: 'asset_digest_mismatch',
    });

    // Confirmed sync writes valid ManagedMcpManifest and ManagedHookManifest
    const synced = await syncManagedLocalAssets(bridgeOpts, {
      workspaceId: 'ws-42',
      confirmExecutable: true,
      mcpServers: [{ name: docsMcp.name, digest: docsMcp.digest }],
      hooks: [{ hookId: lintHook.hookId, digest: lintHook.digest }],
    });
    expect(synced.mcpServers.synced).toEqual([
      { name: 'docs', serverId: 'docs', revision: 1 },
    ]);
    expect(synced.hooks.synced).toEqual([lintHook.hookId]);
    expect(synced.hooks.catalogRevision).toBe(1);

    const parsedMcp = loadManagedMcpManifest(synced.mcpServers.manifestPath!);
    expect(parsedMcp.servers).toHaveLength(1);
    expect(parsedMcp.servers[0]).toMatchObject({
      tenantId: 'local-tenant',
      workspaceId: 'ws-42',
      serverId: 'docs',
      serverRevision: 1,
      transport: 'stdio',
      command: 'npx',
    });

    const parsedHooks = loadManagedHookManifest(synced.hooks.manifestPath!);
    expect(parsedHooks.catalogs).toHaveLength(1);
    expect(parsedHooks.catalogs[0]).toMatchObject({
      tenantId: 'local-tenant',
      workspaceId: 'ws-42',
      catalogId: LOCAL_USER_HOOK_CATALOG_ID,
      catalogRevision: 1,
    });

    // Idempotent repeat does not bump revisions
    const repeated = await syncManagedLocalAssets(bridgeOpts, {
      workspaceId: 'ws-42',
      confirmExecutable: true,
      mcpServers: [{ name: docsMcp.name, digest: docsMcp.digest }],
      hooks: [{ hookId: lintHook.hookId, digest: lintHook.digest }],
    });
    expect(repeated.mcpServers.synced).toEqual([]);
    expect(repeated.mcpServers.unchanged).toEqual(['docs']);
    expect(repeated.hooks.synced).toEqual([]);
    expect(repeated.hooks.unchanged).toEqual([lintHook.hookId]);
    expect(repeated.hooks.catalogRevision).toBe(1);
  });

  it('enforces trusted workspace checks and JSON content type on HTTP routes', async () => {
    await seedHostAssets();
    const app = express();
    mountManagedLocalAssetsBridgeRoutes(app, {
      dataDirectory: dataDir,
      tenantId: 'local-tenant',
      userQwenDir,
      userSkillsDirs: [userSkillsDir],
      resolveTrustedWorkspaceCwd: (cwd) =>
        cwd === trustedWorkspaceDir ? trustedWorkspaceDir : null,
    });
    const server = createServer(app);
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('missing port');
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    try {
      const untrustedRes = await fetch(
        `${baseUrl}/managed/local-assets?workspaceId=ws-1&skillTarget=workspace&targetWorkspaceCwd=${encodeURIComponent('/tmp/untrusted')}`,
      );
      expect(untrustedRes.status).toBe(403);
      expect(await untrustedRes.json()).toMatchObject({
        error: 'untrusted_workspace',
      });

      const okRes = await fetch(
        `${baseUrl}/managed/local-assets?workspaceId=ws-1`,
      );
      expect(okRes.status).toBe(200);
      expect(okRes.headers.get('cache-control')).toBe('no-store');
      const body = (await okRes.json()) as {
        skills: Array<{ name: string; digest: string }>;
      };
      expect(body.skills.some((s) => s.name === 'review-helper')).toBe(true);

      const badContentType = await fetch(
        `${baseUrl}/managed/local-assets/sync`,
        {
          method: 'POST',
          headers: { 'content-type': 'text/plain' },
          body: '{}',
        },
      );
      expect(badContentType.status).toBe(415);

      const reviewSkill = body.skills.find((s) => s.name === 'review-helper')!;
      const syncRes = await fetch(`${baseUrl}/managed/local-assets/sync`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          workspaceId: 'ws-1',
          skillTarget: 'workspace',
          targetWorkspaceCwd: trustedWorkspaceDir,
          skills: [{ name: reviewSkill.name, digest: reviewSkill.digest }],
        }),
      });
      expect(syncRes.status).toBe(200);
      expect(await syncRes.json()).toMatchObject({
        skills: { synced: ['review-helper'], unchanged: [], conflicts: [] },
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('rejects symlink files nested inside a skill directory', async () => {
    const skillDir = path.join(userSkillsDir, 'nested-symlink');
    await mkdir(skillDir, { recursive: true });
    await writeFile(
      path.join(skillDir, 'SKILL.md'),
      '---\nname: nested-symlink\ndescription: Has nested symlink\n---\nBody\n',
    );
    const outsideSecret = path.join(root, 'secret.txt');
    await writeFile(outsideSecret, 'top-secret');
    await symlink(outsideSecret, path.join(skillDir, 'leak.txt'));

    const snapshot = await inspectManagedLocalAssets(
      {
        dataDirectory: dataDir,
        tenantId: 'local-tenant',
        userQwenDir,
        userSkillsDirs: [userSkillsDir],
      },
      { workspaceId: 'ws-1' },
    );
    const entry = snapshot.skills.find((s) => s.name === 'nested-symlink');
    expect(entry?.compatible).toBe(false);
    await expect(
      syncManagedLocalAssets(
        {
          dataDirectory: dataDir,
          tenantId: 'local-tenant',
          userQwenDir,
          userSkillsDirs: [userSkillsDir],
        },
        {
          workspaceId: 'ws-1',
          skills: [{ name: 'nested-symlink', digest: entry!.digest }],
        },
      ),
    ).rejects.toBeInstanceOf(ManagedLocalAssetsBridgeError);
  });

  it('serializes concurrent manifest syncs and rejects duplicate conflicting digests in one request', async () => {
    await seedHostAssets();
    const bridgeOpts = {
      dataDirectory: dataDir,
      tenantId: 'local-tenant',
      userQwenDir,
      userSkillsDirs: [userSkillsDir],
    };
    const snapshot = await inspectManagedLocalAssets(bridgeOpts, {
      workspaceId: 'ws-race',
    });
    const docsMcp = snapshot.mcpServers.find((m) => m.name === 'docs')!;
    const remoteMcp = snapshot.mcpServers.find((m) => m.name === 'remoteApi')!;

    await expect(
      syncManagedLocalAssets(bridgeOpts, {
        workspaceId: 'ws-race',
        confirmExecutable: true,
        mcpServers: [
          { name: docsMcp.name, digest: docsMcp.digest },
          { name: docsMcp.name, digest: 'f'.repeat(64) },
        ],
      }),
    ).rejects.toMatchObject({
      status: 400,
      code: 'duplicate_asset_in_request',
    });

    const [r1, r2] = await Promise.all([
      syncManagedLocalAssets(bridgeOpts, {
        workspaceId: 'ws-race',
        confirmExecutable: true,
        mcpServers: [{ name: docsMcp.name, digest: docsMcp.digest }],
      }),
      syncManagedLocalAssets(bridgeOpts, {
        workspaceId: 'ws-race',
        confirmExecutable: true,
        mcpServers: [{ name: remoteMcp.name, digest: remoteMcp.digest }],
      }),
    ]);
    expect(r1.mcpServers.synced).toHaveLength(1);
    expect(r2.mcpServers.synced).toHaveLength(1);
    const persisted = loadManagedMcpManifest(r2.mcpServers.manifestPath!);
    expect(persisted.servers.map((s) => s.serverId).sort()).toEqual([
      'docs',
      'remoteApi',
    ]);
  });

  it('redacts URL credentials, query tokens, and fragments from inspected MCP configs', async () => {
    await writeFile(
      path.join(userQwenDir, 'settings.json'),
      JSON.stringify({
        mcpServers: {
          credUrl: {
            url: 'https://alice:topsecretpw@mcp.example.com/v1?api_key=querysupersecret#frag',
          },
          queryUrl: {
            url: 'https://mcp.example.com/v2?token=leakme#section',
          },
          opaqueUrl: {
            url: 'data:text/plain;base64,b3BhcXVlc2VjcmV0',
          },
          oauthUrl: {
            url: 'https://mcp.example.com/v3',
            oauth: {
              clientSecret: 'oauth-client-secret',
              authorizationUrl:
                'https://auth.example.com/authorize?client_secret=oauthquerysecret#frag',
              tokenUrl:
                'https://alice:oauthpw@auth.example.com/token?code=oauthcodesec#frag',
            },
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
      { workspaceId: 'ws-redact' },
    );
    const serialized = JSON.stringify(snapshot);
    expect(serialized).not.toContain('topsecretpw');
    expect(serialized).not.toContain('querysupersecret');
    expect(serialized).not.toContain('leakme');
    expect(serialized).not.toContain('alice');
    expect(serialized).not.toContain('b3BhcXVlc2VjcmV0');
    expect(serialized).not.toContain('oauth-client-secret');
    expect(serialized).not.toContain('oauthquerysecret');
    expect(serialized).not.toContain('oauthcodesec');
    expect(serialized).not.toContain('oauthpw');
    const credUrl = snapshot.mcpServers.find((m) => m.name === 'credUrl');
    const queryUrl = snapshot.mcpServers.find((m) => m.name === 'queryUrl');
    const opaqueUrl = snapshot.mcpServers.find((m) => m.name === 'opaqueUrl');
    const oauthUrl = snapshot.mcpServers.find((m) => m.name === 'oauthUrl');
    expect(opaqueUrl).toMatchObject({
      compatible: false,
      redactedConfig: { url: '[redacted-url]' },
    });
    expect(credUrl).toMatchObject({
      compatible: false,
      redactedConfig: { url: 'https://mcp.example.com/v1' },
    });
    expect(queryUrl).toMatchObject({
      compatible: true,
      summary: 'https://mcp.example.com/v2',
      redactedConfig: { url: 'https://mcp.example.com/v2' },
    });
    expect(oauthUrl).toMatchObject({
      compatible: false,
      error: expect.stringContaining('oauth'),
    });
    expect(oauthUrl?.redactedConfig).toMatchObject({
      url: 'https://mcp.example.com/v3',
      oauth: {
        clientSecret: '__redacted__',
        authorizationUrl: 'https://auth.example.com/authorize',
        tokenUrl: 'https://auth.example.com/token',
      },
    });
  });

  it('fails closed on host-disabled or unrepresentable hook fields while preserving HTTP conditions', async () => {
    await writeFile(
      path.join(userQwenDir, 'settings.json'),
      JSON.stringify({
        hooks: {
          disabled: ['disabled-by-list'],
          PreToolUse: [
            {
              matcher: 'Write',
              hooks: [
                {
                  type: 'command',
                  name: 'disabled-by-config',
                  command: 'echo disabled',
                  enabled: false,
                },
                {
                  type: 'command',
                  name: 'disabled-by-list',
                  command: 'echo listed',
                },
                {
                  type: 'command',
                  name: 'command-args',
                  command: 'node',
                  args: ['guard.js', '--strict'],
                },
                {
                  type: 'command',
                  name: 'command-if',
                  command: 'echo if',
                  if: 'Bash(git *)',
                },
                {
                  type: 'prompt',
                  name: 'prompt-if',
                  prompt: 'check conditions',
                  if: 'Bash(git *)',
                },
                {
                  type: 'http',
                  name: 'http-if',
                  url: 'https://hooks.example.com/if',
                  if: 'Bash(git *)',
                },
                {
                  type: 'command',
                  name: 'command-onfailure',
                  command: 'echo block',
                  onFailure: 'block',
                },
                {
                  type: 'prompt',
                  name: 'prompt-onfailure',
                  prompt: 'block on failure',
                  onFailure: 'block',
                },
                {
                  type: 'http',
                  name: 'http-onfailure',
                  url: 'https://hooks.example.com/block',
                  onFailure: 'block',
                },
              ],
            },
          ],
        },
      }),
    );
    const bridgeOpts = {
      dataDirectory: dataDir,
      tenantId: 'local-tenant',
      userQwenDir,
      userSkillsDirs: [userSkillsDir],
    };
    const snapshot = await inspectManagedLocalAssets(bridgeOpts, {
      workspaceId: 'ws-hooks',
    });
    const byName = (name: string) =>
      snapshot.hooks.find((hook) => hook.name === name)!;
    for (const name of [
      'disabled-by-config',
      'disabled-by-list',
      'command-args',
      'command-if',
      'prompt-if',
      'command-onfailure',
      'prompt-onfailure',
      'http-onfailure',
    ]) {
      expect(byName(name).compatible).toBe(false);
    }
    expect(byName('disabled-by-config').error).toContain('disabled');
    expect(byName('disabled-by-list').error).toContain('disabled');
    expect(byName('command-args').error).toContain('args');
    expect(byName('command-if').error).toContain('if');
    expect(byName('prompt-if').error).toContain('if');
    expect(byName('command-onfailure').error).toContain('onFailure');
    expect(byName('prompt-onfailure').error).toContain('onFailure');
    expect(byName('http-onfailure').error).toContain('onFailure');

    const httpIf = byName('http-if');
    expect(httpIf.compatible).toBe(true);
    const synced = await syncManagedLocalAssets(bridgeOpts, {
      workspaceId: 'ws-hooks',
      confirmExecutable: true,
      hooks: [{ hookId: httpIf.hookId, digest: httpIf.digest }],
    });
    expect(synced.hooks.synced).toEqual([httpIf.hookId]);
    const manifest = loadManagedHookManifest(synced.hooks.manifestPath!);
    expect(manifest.catalogs[0]?.hooks[0]?.config).toMatchObject({
      type: 'http',
      if: 'Bash(git *)',
    });
    await expect(
      syncManagedLocalAssets(bridgeOpts, {
        workspaceId: 'ws-hooks',
        confirmExecutable: true,
        hooks: [
          {
            hookId: byName('disabled-by-config').hookId,
            digest: byName('disabled-by-config').digest,
          },
        ],
      }),
    ).rejects.toMatchObject({ status: 400, code: 'asset_incompatible' });
  });

  it('fails closed on unsupported MCP fields and redacts stdio args in inspection only', async () => {
    await writeFile(
      path.join(userQwenDir, 'settings.json'),
      JSON.stringify({
        mcpServers: {
          excluded: {
            command: 'node',
            args: ['server.js'],
            excludeTools: ['dangerous'],
          },
          cwdServer: {
            command: 'node',
            args: ['server.js'],
            cwd: '/tmp/host-cwd',
          },
          oauthServer: {
            url: 'https://mcp.example.com/oauth?token=oauth-query-secret',
            oauth: {
              clientId: 'client-id',
              clientSecret: 'client-secret',
            },
          },
          tcpServer: {
            command: 'node',
            tcp: 'ws://example.com/mcp',
          },
          invalidInclude: {
            command: 'node',
            includeTools: [42],
          },
          clean: {
            command: 'node',
            args: ['server.js', '--api-key', 'stdio-arg-secret'],
            env: { TOKEN: 'env-secret' },
            includeTools: ['safe_tool'],
            timeout: 12345,
            description: 'Clean server',
          },
        },
      }),
    );
    const bridgeOpts = {
      dataDirectory: dataDir,
      tenantId: 'local-tenant',
      userQwenDir,
      userSkillsDirs: [userSkillsDir],
    };
    const snapshot = await inspectManagedLocalAssets(bridgeOpts, {
      workspaceId: 'ws-mcp',
    });
    const byName = (name: string) =>
      snapshot.mcpServers.find((server) => server.name === name)!;
    for (const name of [
      'excluded',
      'cwdServer',
      'oauthServer',
      'tcpServer',
      'invalidInclude',
    ]) {
      expect(byName(name).compatible).toBe(false);
    }
    expect(byName('excluded').error).toContain('excludeTools');
    expect(byName('cwdServer').error).toContain('cwd');
    expect(byName('oauthServer').error).toContain('oauth');
    expect(byName('tcpServer').error).toContain('tcp');
    expect(byName('invalidInclude').error).toContain('includeTools');

    const serialized = JSON.stringify(snapshot);
    expect(serialized).not.toContain('stdio-arg-secret');
    expect(serialized).not.toContain('env-secret');
    expect(serialized).not.toContain('client-secret');
    expect(serialized).not.toContain('oauth-query-secret');
    const clean = byName('clean');
    expect(clean).toMatchObject({
      compatible: true,
      summary: 'node (+3 args)',
      envKeys: ['TOKEN'],
      redactedConfig: {
        args: ['__redacted__', '__redacted__', '__redacted__'],
      },
    });
    const synced = await syncManagedLocalAssets(bridgeOpts, {
      workspaceId: 'ws-mcp',
      confirmExecutable: true,
      mcpServers: [{ name: clean.name, digest: clean.digest }],
    });
    expect(synced.mcpServers.synced).toEqual([
      { name: 'clean', serverId: 'clean', revision: 1 },
    ]);
    const manifest = loadManagedMcpManifest(synced.mcpServers.manifestPath!);
    expect(manifest.servers[0]).toMatchObject({
      serverId: 'clean',
      command: 'node',
      args: ['server.js', '--api-key', 'stdio-arg-secret'],
      env: { TOKEN: 'env-secret' },
      includeTools: ['safe_tool'],
      timeoutMs: 12345,
      description: 'Clean server',
    });
  });
});
