/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdir, mkdtemp, realpath, writeFile, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { beforeEach, expect, it, vi } from 'vitest';
import {
  baseOpts,
  createServeApp,
  fakeBridge,
  makeWorkspaceRuntimeForTest,
  request,
  serverTestEnvironmentRoot,
} from '../__tests__/server-test-fixture.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import * as assets from '../support/config/generated-ui-settings.js';
import * as files from '@qwen-code/qwen-code-core/noFollowOpen';

let root: string;
let appFile: string;
let settings: string;

beforeEach(async () => {
  root = await realpath(
    await mkdtemp(join(serverTestEnvironmentRoot, 'page-')),
  );
  appFile = join(root, 'app.html');
  settings = join(root, 'settings.json');
  await mkdir(join(root, 'primary'));
  await mkdir(join(root, 'secondary'));
  vi.spyOn(assets, 'resolveGeneratedUiAssets').mockReturnValue({
    assetsDir: root,
    entry: 'main.js',
  });
});

function setup(overrides: Partial<WorkspaceRuntime> = {}) {
  const bridge = fakeBridge();
  const primary = makeWorkspaceRuntimeForTest({
    workspaceId: 'primary',
    workspaceCwd: join(root, 'primary'),
    primary: true,
    bridge,
  });
  const secondary: WorkspaceRuntime = {
    ...makeWorkspaceRuntimeForTest({
      workspaceId: 'secondary',
      workspaceCwd: join(root, 'secondary'),
      primary: false,
      bridge: fakeBridge(),
    }),
    env: {
      mode: 'runtime-overlay',
      overlayKeys: ['QWEN_HOME'],
      effectiveEnv: { QWEN_HOME: root },
    },
    ...overrides,
  };
  const workspaceRegistry = createWorkspaceRegistry([primary, secondary]);
  const app = createServeApp(
    { ...baseOpts, token: 'test-token', workspace: primary.workspaceCwd },
    undefined,
    { bridge, workspaceRegistry, webShellDir: root },
  );
  const guard =
    workspaceRegistry.getEntryByWorkspaceId('secondary')!.current!.guard;
  const path = `/workspaces/secondary/generated-ui/runtime?workspaceGeneration=${guard.id}`;
  const get = (url = path) =>
    request(app)
      .get(url)
      .set('Host', '127.0.0.1:4170')
      .set('Authorization', 'Bearer test-token');
  const head = () =>
    request(app)
      .head(path)
      .set('Host', '127.0.0.1:4170')
      .set('Authorization', 'Bearer test-token');
  return { app, guard, path, get, head };
}

it('requires operator authority and the exact current generation, then returns only installed HTML', async () => {
  await writeFile(appFile, '<main>Bundled</main>');
  const { app, path, get, guard, head } = setup();
  await request(app).get(path).set('Host', '127.0.0.1:4170').expect(401);
  await get(path.replace('secondary', 'missing')).expect(400);
  await get(path.replace('secondary', 'primary')).expect(409);
  await get(path.split('?')[0]).expect(409);
  const response = await get(`${path}&path=settings.json`).expect(200);
  expect(response.headers['cache-control']).toBe('no-store');
  expect(response.body).toEqual({
    version: 1,
    workspaceId: 'secondary',
    workspaceGeneration: guard.id,
    appHtml: '<main>Bundled</main>',
  });
  await head().expect(204);
  await writeFile(
    settings,
    JSON.stringify({ experimental: { generatedUi: false } }),
  );
  await head().expect(403);
  await get().expect(403);
  await writeFile(settings, '{');
  await get().expect(503);
  guard.close();
  await head().expect(503);
});

it('keeps the existing SSH boundary ahead of local resource access', async () => {
  const { get, head } = setup({
    routeFileSystemFactory: {
      sshWorkspace: { host: 'host', directory: '/srv/remote' },
    } as WorkspaceRuntime['routeFileSystemFactory'],
  });
  const response = await get().expect(501);
  expect(response.body.code).toBe('ssh_workspace_operation_unsupported');
  await head().expect(501);
  expect(assets.resolveGeneratedUiAssets).not.toHaveBeenCalled();
});

it.each([
  { trusted: false },
  { provenance: 'managed-scratch' as const },
  { env: { mode: 'runtime-overlay' as const, overlayKeys: [] } },
  {
    env: {
      mode: 'runtime-overlay' as const,
      overlayKeys: [],
      effectiveEnv: { QWEN_CODE_SAFE_MODE: 'true' },
    },
  },
])(
  'rejects an ineligible runtime without borrowing primary policy: %j',
  async (overrides) => {
    await writeFile(appFile, 'app');
    const { get } = setup(overrides);
    await get().expect(403);
  },
);

it('honors provider and tool settings and never reads a project App', async () => {
  await writeFile(appFile, 'app');
  const { get } = setup();
  for (const policy of [
    { experimental: { generatedUi: 'yes' } },
    { mcp: { allowed: [] } },
    { mcp: { allowed: ['other'] } },
    { mcp: { excluded: ['generated-*'] } },
    { tools: { disabled: [' generated_ui_show '] } },
    { mcpServers: { 'generated-ui': { command: 'other' } } },
  ]) {
    await writeFile(settings, JSON.stringify(policy));
    await get().expect(403);
  }
  await writeFile(settings, '{}');
  await writeFile(
    join(root, 'secondary', '.mcp.json'),
    JSON.stringify({ mcpServers: { 'generated-ui': { command: 'other' } } }),
  );
  await get().expect(403);
});

it('refuses missing or oversized files and never serves bytes after generation closure', async () => {
  const { guard, get } = setup();
  await get().expect(503);
  await writeFile(appFile, Buffer.from([0xff]));
  await get().expect(503);
  await writeFile(appFile, Buffer.alloc(1024 * 1024 + 1));
  await get().expect(503);
  await writeFile(appFile, 'private');
  const read = files.readRangeAsync;
  vi.spyOn(files, 'readRangeAsync').mockImplementationOnce(async (...args) => {
    const bytes = await read(...args);
    guard.close();
    return bytes;
  });
  const response = await get().expect(503);
  expect(response.text).not.toContain('private');
});

it.skipIf(process.platform === 'win32')(
  'does not follow a linked App',
  async () => {
    await writeFile(settings, '{}');
    await symlink(settings, appFile);
    await setup().get().expect(503);
  },
);
