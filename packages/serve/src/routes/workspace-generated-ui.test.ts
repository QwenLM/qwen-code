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
import * as usage from '../generated-ui-usage.js';
import { CompletionError } from '../inbox/conversation-model.js';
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
    {
      bridge,
      workspaceRegistry,
      webShellDir: root,
      modelSelectionBaseEnv: { QWEN_HOME: root, LOCAL_USAGE_TEST: 'test-only' },
    },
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

const analysis = {
  language: 'en',
  question: 'Estimate next week',
  data: {
    scope: 'daemon',
    range: 'week',
    totalTokens: 700,
    inputTokens: 500,
    outputTokens: 200,
    cachedTokens: 250,
    cacheReadRate: 0.5,
    thoughtsTokens: 0,
    requests: 6,
    sessions: 2,
    toolCalls: 1,
    linesAdded: 0,
    linesRemoved: 0,
  },
};
const provider = {
  id: 'usage',
  envKey: 'LOCAL_USAGE_TEST',
  baseUrl: 'http://127.0.0.1:12345/v1',
};

it('uses the operator route and refuses project overrides, stale generations and extra fields', async () => {
  await writeFile(
    settings,
    JSON.stringify({
      modelProviders: { openai: [provider] },
      fastModel: 'openai:usage',
    }),
  );
  await mkdir(join(root, 'secondary', '.qwen'));
  await writeFile(
    join(root, 'secondary', '.qwen', 'settings.json'),
    JSON.stringify({
      modelProviders: {
        openai: [{ ...provider, baseUrl: 'https://other.example' }],
      },
    }),
  );
  const { app, path } = setup();
  const url = path.replace('/runtime?', '/usage?');
  const post = (target = url) =>
    request(app)
      .post(target)
      .set('Host', '127.0.0.1:4170')
      .set('Authorization', 'Bearer test-token');
  const generate = vi
    .spyOn(usage, 'generateUsageView')
    .mockResolvedValue({ content: [] });
  await request(app)
    .post(url)
    .set('Host', '127.0.0.1:4170')
    .send(analysis)
    .expect(401);
  await post(url + '-stale')
    .send(analysis)
    .expect(409);
  for (const invalid of [
    { question: ' ' },
    { question: 'x'.repeat(1001) },
    { language: 'not-supported' },
    { model: 'other' },
    { data: { ...analysis.data, path: 'private' } },
    { data: { ...analysis.data, requests: -1 } },
  ]) {
    await post()
      .send({ ...analysis, ...invalid })
      .expect(400);
  }
  expect(generate).not.toHaveBeenCalled();
  const response = await post().send(analysis).expect(200);
  expect(response.headers['cache-control']).toBe('no-store');
  expect(generate).toHaveBeenCalledWith(
    expect.objectContaining({
      endpoint: `${provider.baseUrl}/chat/completions`,
    }),
    analysis,
    expect.any(AbortSignal),
  );
  expect(response.text).not.toContain('test-only');
});

it('separates transient failures from authorization and invalid output without exposing the provider body', async () => {
  const { app, path } = setup();
  await writeFile(
    settings,
    JSON.stringify({
      modelProviders: { openai: [provider] },
      fastModel: 'openai:usage',
    }),
  );
  const generate = vi.spyOn(usage, 'generateUsageView');
  const privateMessage = 'private provider details';
  for (const [failure, status] of [
    [new CompletionError('unavailable', privateMessage, 401), 403],
    [new CompletionError('unavailable', privateMessage, 503), 503],
    [new CompletionError('unavailable', privateMessage), 503],
    [new CompletionError('rateLimited', privateMessage), 429],
    [new CompletionError('timeout', privateMessage), 504],
    [new CompletionError('invalid', privateMessage), 422],
    [new SyntaxError(privateMessage), 422],
  ] as const) {
    generate.mockRejectedValueOnce(failure);
    const response = await request(app)
      .post(path.replace('/runtime?', '/usage?'))
      .set('Host', '127.0.0.1:4170')
      .set('Authorization', 'Bearer test-token')
      .send(analysis)
      .expect(status);
    expect(response.body).toEqual({ code: 'usage_analysis_failed' });
  }
});

it('never guesses an endpoint when the configured provider is missing', async () => {
  const { app, path } = setup();
  await writeFile(
    settings,
    JSON.stringify({
      modelProviders: { openai: [provider] },
      model: { name: 'usage', baseUrl: 'https://missing.example' },
    }),
  );
  const generate = vi.spyOn(usage, 'generateUsageView');
  await request(app)
    .post(path.replace('/runtime?', '/usage?'))
    .set('Host', '127.0.0.1:4170')
    .set('Authorization', 'Bearer test-token')
    .send(analysis)
    .expect(409);
  expect(generate).not.toHaveBeenCalled();
});

it('rejects simultaneous analysis and drops the in-flight result if policy is revoked', async () => {
  const { app, path } = setup();
  await writeFile(
    settings,
    JSON.stringify({
      modelProviders: { openai: [provider] },
      model: { name: 'usage', baseUrl: provider.baseUrl },
    }),
  );
  let finish!: () => void;
  const generate = vi.spyOn(usage, 'generateUsageView').mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = () => resolve({ content: [] });
      }),
  );
  const post = () =>
    request(app)
      .post(path.replace('/runtime?', '/usage?'))
      .set('Host', '127.0.0.1:4170')
      .set('Authorization', 'Bearer test-token')
      .send(analysis);
  const first = post().then((response) => response);
  await vi.waitFor(() => expect(generate).toHaveBeenCalledOnce());
  try {
    await post().expect(429);
    await writeFile(
      settings,
      JSON.stringify({ experimental: { generatedUi: false } }),
    );
  } finally {
    finish();
  }
  expect((await first).status).toBe(403);
  await post().expect(403);
  expect(generate).toHaveBeenCalledOnce();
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
