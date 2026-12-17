/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  request,
  createServeApp,
  stopCreatedApps,
  fakeBridge,
  makeWorkspaceRuntimeForTest,
  baseOpts,
} from './__tests__/server-test-fixture.js';
import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import { loadSettings as loadModelSettings } from '@qwen-code/settings/config/settings.js';
import { updateModelContextWindow } from './model-configuration.js';
import * as path from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { type ServeOptions } from './types.js';
import type { DaemonWorkspaceService } from './workspace-service/types.js';
import { createWorkspaceRegistry } from './workspace-registry.js';

describe('GET /workspace/mcp/:server/tools', () => {
  it('returns tools for a valid server name', async () => {
    const bridge = fakeBridge();
    const app = createServeApp(baseOpts, undefined, { bridge });
    const res = await request(app)
      .get('/workspace/mcp/my-server/tools')
      .set('Host', `127.0.0.1:${baseOpts.port}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ serverName: 'my-server' });
    expect(bridge.workspaceMcpToolsCalls).toEqual(['my-server']);
  });

  it('decodes URL-encoded server names', async () => {
    const bridge = fakeBridge();
    const app = createServeApp(baseOpts, undefined, { bridge });
    const res = await request(app)
      .get('/workspace/mcp/my%20server/tools')
      .set('Host', `127.0.0.1:${baseOpts.port}`);
    expect(res.status).toBe(200);
    expect(bridge.workspaceMcpToolsCalls).toEqual(['my server']);
  });

  it('400 when server name exceeds length limit', async () => {
    const bridge = fakeBridge();
    const app = createServeApp(baseOpts, undefined, { bridge });
    const longName = 'a'.repeat(300);
    const res = await request(app)
      .get(`/workspace/mcp/${longName}/tools`)
      .set('Host', `127.0.0.1:${baseOpts.port}`);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_server_name');
    expect(bridge.workspaceMcpToolsCalls).toHaveLength(0);
  });
});

describe('GET /workspace/mcp/:server/resources', () => {
  it('returns resources for a valid server name', async () => {
    const bridge = fakeBridge();
    const app = createServeApp(baseOpts, undefined, { bridge });
    const res = await request(app)
      .get('/workspace/mcp/my-server/resources')
      .set('Host', `127.0.0.1:${baseOpts.port}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ serverName: 'my-server', resources: [] });
    expect(bridge.workspaceMcpResourcesCalls).toEqual(['my-server']);
  });

  it('decodes URL-encoded server names', async () => {
    const bridge = fakeBridge();
    const app = createServeApp(baseOpts, undefined, { bridge });
    const res = await request(app)
      .get('/workspace/mcp/my%20server/resources')
      .set('Host', `127.0.0.1:${baseOpts.port}`);
    expect(res.status).toBe(200);
    expect(bridge.workspaceMcpResourcesCalls).toEqual(['my server']);
  });

  it('400 when server name exceeds length limit', async () => {
    const bridge = fakeBridge();
    const app = createServeApp(baseOpts, undefined, { bridge });
    const longName = 'a'.repeat(300);
    const res = await request(app)
      .get(`/workspace/mcp/${longName}/resources`)
      .set('Host', `127.0.0.1:${baseOpts.port}`);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_server_name');
    expect(bridge.workspaceMcpResourcesCalls).toHaveLength(0);
  });
});

describe('POST /workspace/mcp/:server/restart — entryIndex validation', () => {
  const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
  const auth = (req: request.Test): request.Test =>
    req
      .set('Host', `127.0.0.1:${tokenOpts.port}`)
      .set('Authorization', 'Bearer secret');

  it('400 on entryIndex=-1', async () => {
    const bridge = fakeBridge();
    const app = createServeApp(tokenOpts, undefined, { bridge });
    const res = await auth(
      request(app).post('/workspace/mcp/docs/restart?entryIndex=-1'),
    ).send({});
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_entry_index');
    expect(bridge.restartMcpServerCalls).toHaveLength(0);
  });

  it('400 on entryIndex=abc', async () => {
    const bridge = fakeBridge();
    const app = createServeApp(tokenOpts, undefined, { bridge });
    const res = await auth(
      request(app).post('/workspace/mcp/docs/restart?entryIndex=abc'),
    ).send({});
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_entry_index');
  });

  it('400 on entryIndex=1.5', async () => {
    const bridge = fakeBridge();
    const app = createServeApp(tokenOpts, undefined, { bridge });
    const res = await auth(
      request(app).post('/workspace/mcp/docs/restart?entryIndex=1.5'),
    ).send({});
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_entry_index');
  });
});

it.each(['patch', 'delete', 'delete-workspace'] as const)(
  '%s /workspace/models reloads siblings after a user write beside a workspace bucket',
  async (method) => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'qwen-r3-scope-'));
    const home = path.join(root, 'home');
    const workspace = path.join(root, 'workspace');
    const sibling = path.join(root, 'sibling');
    await fsp.mkdir(home);
    await fsp.mkdir(path.join(workspace, '.qwen'), { recursive: true });
    await fsp.mkdir(sibling);
    const userPath = path.join(home, 'settings.json');
    const workspacePath = path.join(workspace, '.qwen/settings.json');
    for (const [k, v] of Object.entries({
      QWEN_HOME: home,
      QWEN_RUNTIME_DIR: path.join(root, 'runtime'),
      QWEN_CODE_SYSTEM_SETTINGS_PATH: path.join(root, 'system.json'),
      QWEN_CODE_SYSTEM_DEFAULTS_PATH: path.join(root, 'defaults.json'),
      QWEN_CODE_TRUSTED_FOLDERS_PATH: path.join(home, 'trusted.json'),
    }))
      vi.stubEnv(k, v);
    await fsp.writeFile(
      userPath,
      JSON.stringify({
        $version: 4,
        ...(method === 'delete-workspace'
          ? { voiceModel: 'workspace-model' }
          : {}),
        modelProviders: {
          openai: [
            { id: 'user-model', generationConfig: { contextWindowSize: 8192 } },
            { id: 'user-sibling' },
          ],
        },
      }),
    );
    await fsp.writeFile(
      workspacePath,
      JSON.stringify({
        $version: 4,
        modelProviders: { gemini: [{ id: 'workspace-model' }] },
      }),
    );
    const workspaceBefore = await fsp.readFile(workspacePath, 'utf8');
    const primaryReload = vi.fn().mockResolvedValue({ status: 'applied' });
    const siblingReload = vi.fn().mockResolvedValue({ status: 'applied' });
    const bridge = fakeBridge();
    const registry = createWorkspaceRegistry([
      makeWorkspaceRuntimeForTest({
        workspaceId: 'primary-r3',
        workspaceCwd: workspace,
        primary: true,
        bridge,
        workspaceService: {
          reloadModelProviders: primaryReload,
        } as unknown as DaemonWorkspaceService,
      }),
      makeWorkspaceRuntimeForTest({
        workspaceId: 'sibling-r3',
        workspaceCwd: sibling,
        primary: false,
        bridge: fakeBridge(),
        workspaceService: {
          reloadModelProviders: siblingReload,
        } as unknown as DaemonWorkspaceService,
      }),
    ]);
    const load = () =>
      loadModelSettings(workspace, {
        skipLoadEnvironment: true,
        workspaceTrusted: true,
      });
    const app = createServeApp(
      { ...baseOpts, token: 'tkn', workspace },
      undefined,
      {
        bridge,
        workspaceRegistry: registry,
        persistSettings: async (_cwd, writes, assertOpen) =>
          load().setValues(writes, undefined, assertOpen),
        updateModelContextWindow: async (_cwd, key, size, assertOpen) =>
          updateModelContextWindow(load(), key, size, assertOpen),
      },
    );
    try {
      const listed = await request(app)
        .get('/workspace/models')
        .set('Authorization', 'Bearer tkn')
        .set('Host', '127.0.0.1:4170');
      expect(listed.status).toBe(200);
      const target = listed.body.models.find(
        (m: { modelId: string }) =>
          m.modelId ===
          (method === 'delete-workspace' ? 'workspace-model' : 'user-model'),
      );
      const query =
        method === 'patch'
          ? request(app).patch('/workspace/models')
          : request(app).delete('/workspace/models');
      const res = await query
        .set('Authorization', 'Bearer tkn')
        .set('Host', '127.0.0.1:4170')
        .send(
          method === 'patch'
            ? { key: target.key, contextWindowSize: 65536 }
            : target,
        );
      const after = JSON.parse(await fsp.readFile(userPath, 'utf8'));
      expect(res.status).toBe(200);
      expect(res.body.runtimeSync.status).toBe('applied');
      if (method === 'delete-workspace') {
        expect(
          JSON.parse(await fsp.readFile(workspacePath, 'utf8')).modelProviders,
        ).toEqual({ gemini: [] });
        expect(after.voiceModel).toBe('');
        expect(
          after.modelProviders.openai.map((m: { id: string }) => m.id),
        ).toEqual(['user-model', 'user-sibling']);
      } else {
        expect(await fsp.readFile(workspacePath, 'utf8')).toBe(workspaceBefore);
      }
      if (method === 'patch')
        expect(
          after.modelProviders.openai[0].generationConfig.contextWindowSize,
        ).toBe(65536);
      else if (method === 'delete')
        expect(
          after.modelProviders.openai.map((m: { id: string }) => m.id),
        ).toEqual(['user-sibling']);
      expect(primaryReload).toHaveBeenCalledOnce();
      expect(siblingReload).toHaveBeenCalledOnce();
    } finally {
      await stopCreatedApps();
      vi.unstubAllEnvs();
      await fsp.rm(root, { recursive: true, force: true });
    }
  },
);
