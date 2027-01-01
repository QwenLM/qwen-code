/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { SERVE_CONTROL_EXT_METHODS as methods } from '@qwen-code/acp-protocol/child/methods.js';
import { afterEach, expect, it, vi } from 'vitest';
import { createWorkspaceReload } from './ext/workspace-reload.js';
import {
  disposeCreatedQwenAcpServers,
  setupQwenAcpServer,
} from './qwen-acp-server.test-helpers.js';

let root: string;
async function setup() {
  root = await mkdtemp(path.join(os.tmpdir(), 'acp-reload-'));
  const cwd = path.join(root, 'project');
  const dir = path.join(cwd, '.qwen');
  const home = path.join(root, 'home');
  await mkdir(dir, { recursive: true });
  await mkdir(home);
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('QWEN_HOME', path.join(home, '.qwen'));
  vi.stubEnv(
    'QWEN_CODE_SYSTEM_DEFAULTS_PATH',
    path.join(root, 'defaults.json'),
  );
  vi.stubEnv('QWEN_CODE_SYSTEM_SETTINGS_PATH', path.join(root, 'system.json'));
  const file = path.join(dir, 'settings.json');
  await writeFile(file, '{}');
  const { server, manager } = setupQwenAcpServer({ primaryDirectory: cwd });
  const fanout = vi.fn().mockResolvedValue([]);
  manager['reloadSettingsForAllSessions'] = fanout;
  await server.initialize({ protocolVersion: 1, clientCapabilities: {} });
  const reload = () => server.extMethod(methods.workspaceReload, { cwd });
  return { cwd, file, server, reload, fanout };
}

afterEach(async () => {
  await disposeCreatedQwenAcpServers();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

it('tracks the first edit and retries skipped sessions even without edits', async () => {
  const { file, reload, fanout } = await setup();
  await writeFile(file, '{"tools":{"exclude":["Read"]}}');
  fanout.mockResolvedValueOnce([
    { sessionId: 'idle', ok: true, skipped: [] },
    { sessionId: 'busy', ok: true, skipped: ['providers'] },
    { sessionId: 'failed', ok: false, failedScopes: ['tools'] },
  ]);
  expect(await reload()).toEqual({
    changedKeys: ['tools'],
    env: { updatedKeys: [], removedKeys: [] },
    sessionsRefreshed: ['idle'],
    sessionsSkipped: ['busy', 'failed'],
  });
  expect(fanout).toHaveBeenCalledWith({
    scopes: [
      'permissions',
      'approvalMode',
      'tools',
      'providers',
      'hooks',
      'skills',
    ],
    onBusy: 'skip',
  });
  expect(await reload()).toMatchObject({
    changedKeys: [],
    env: { updatedKeys: [], removedKeys: [] },
  });
  expect(fanout).toHaveBeenCalledTimes(2);
});

it('reports auxiliary model setting edits in changedKeys and fans out providers scope', async () => {
  const { file, reload, fanout } = await setup();
  await writeFile(
    file,
    JSON.stringify({
      fastModel: 'openai:gpt-4o-mini',
      compactionModel: 'openai:gpt-4o',
    }),
  );
  fanout.mockResolvedValueOnce([
    { sessionId: 'session-aux', ok: true, skipped: [] },
  ]);
  const result = await reload();
  expect(result.changedKeys.sort()).toEqual(['compactionModel', 'fastModel']);
  expect(result.sessionsRefreshed).toEqual(['session-aux']);
  expect(fanout).toHaveBeenCalledWith(
    expect.objectContaining({
      scopes: expect.arrayContaining(['providers']),
    }),
  );
});

it('reports changes to visible settings across layers and respects system overrides', async () => {
  const { file, reload } = await setup();
  const local = path.join(path.dirname(file), 'settings.local.json');
  await writeFile(local, '');
  await writeFile(
    path.join(root, 'system.json'),
    '{"general":{"language":"en"}}',
  );
  await writeFile(file, '{"tools":{"exclude":["Read"]}}');
  expect(await reload()).toMatchObject({ changedKeys: ['tools', 'general'] });
  await writeFile(local, '{"tools":{"exclude":["Read"]}}');
  await writeFile(file, '{"general":{"language":"zh"}}');
  expect(await reload()).toMatchObject({ changedKeys: [] });
  await writeFile(local, '');
  expect(await reload()).toMatchObject({ changedKeys: ['tools'] });
});

it('ignores malformed project settings while the workspace is untrusted', async () => {
  const { cwd, file, fanout } = await setup();
  const handler = createWorkspaceReload(
    { reloadSettingsForAllSessions: fanout },
    cwd,
    () => false,
  );
  handler.initialize();
  await writeFile(file, '{');
  expect(await handler.reload({ cwd })).toMatchObject({ changedKeys: [] });
});

it('preserves the baseline on invalid settings and leaves shortcuts unsupported', async () => {
  const { file, cwd, server, fanout, reload } = await setup();
  for (const flag of ['generatedUiOnly', 'modelPreferencesOnly']) {
    await expect(
      server.extMethod(methods.workspaceReload, { cwd, [flag]: true }),
    ).rejects.toMatchObject({ code: -32601 });
  }
  await writeFile(file, '{');
  await expect(reload()).rejects.toThrow();
  expect(fanout).not.toHaveBeenCalled();
  await writeFile(file, '{"tools":{"exclude":["Read"]}}');
  expect(await reload()).toMatchObject({
    changedKeys: ['tools'],
  });
});

it('rejects tightening requests from unrelated workspaces before interrupting sessions', async () => {
  const { cwd, server, fanout } = await setup();
  for (const target of [path.join(root, 'foreign'), path.join(cwd, 'nested')]) {
    await mkdir(target);
    await writeFile(path.join(target, '.git'), 'gitdir: elsewhere');
    await expect(
      server.extMethod(methods.workspaceChange, {
        v: 1,
        kind: 'settings',
        revision: 1,
        tightening: true,
        cwd: target,
      }),
    ).rejects.toMatchObject({ code: -32602 });
  }
  expect(fanout).not.toHaveBeenCalled();
});

it('withholds a tightening acknowledgement when a session skipped a scope', async () => {
  const { cwd, server, fanout } = await setup();
  const change = (tightening: boolean) =>
    server.extMethod(methods.workspaceChange, {
      cwd,
      kind: 'settings',
      v: 1,
      revision: 9,
      tightening,
    });
  fanout.mockResolvedValue([
    { sessionId: 'busy', ok: true, skipped: ['approvalMode'] },
  ]);
  await expect(change(true)).rejects.toThrow('did not reach');
  expect(fanout).toHaveBeenLastCalledWith(
    expect.objectContaining({ onBusy: 'interrupt' }),
  );
  await expect(change(false)).resolves.toEqual({
    v: 1,
    revision: 9,
    acknowledged: true,
  });
  expect(fanout).toHaveBeenLastCalledWith(
    expect.objectContaining({ onBusy: 'skip' }),
  );
  fanout.mockResolvedValue([]);
  await expect(change(true)).resolves.toEqual({
    v: 1,
    revision: 9,
    acknowledged: true,
  });
});

it('blocks new prompts only while a settings change is being applied', async () => {
  const { cwd, server, fanout } = await setup();
  let finish!: () => void;
  fanout.mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = () => resolve([]);
      }),
  );
  const change = server.extMethod(methods.workspaceChange, {
    v: 1,
    kind: 'settings',
    cwd,
    revision: 2,
    tightening: true,
  });
  await vi.waitFor(() => expect(fanout).toHaveBeenCalledOnce());
  const request = { sessionId: 'missing', prompt: [] };
  try {
    await expect(server.prompt(request)).rejects.toMatchObject({
      data: { errorKind: 'workspace_change_in_progress' },
    });
  } finally {
    finish();
    await change;
  }
  await expect(server.prompt(request)).rejects.not.toMatchObject({
    data: { errorKind: 'workspace_change_in_progress' },
  });
});
