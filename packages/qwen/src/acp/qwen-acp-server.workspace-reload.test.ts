/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  PERMISSIONS_SET_RULES_METHOD as setRules,
  SERVE_CONTROL_EXT_METHODS as methods,
} from '@qwen-code/acp-protocol/child/methods.js';
import { runLogger } from '@qwen-code/core';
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
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

it('replaces one list and reloads only permissions in the selected scope', async () => {
  const { cwd, file, server, fanout } = await setup();
  await writeFile(file, '{/* keep */"permissions":{"ask":["Read"]}}');
  const params = { cwd, scope: 'user', ruleType: 'deny', rules: ['WebFetch'] };
  const warn = vi.spyOn(runLogger, 'warn').mockImplementation(() => {});
  fanout.mockResolvedValueOnce([
    { sessionId: 'stale', ok: false, failedScopes: ['permissions'] },
  ]);
  expect(await server.extMethod(setRules, params)).toMatchObject({
    user: { rules: { deny: ['WebFetch'] } },
  });
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('stale'));
  expect(fanout).toHaveBeenCalledWith({
    scopes: ['permissions'],
    onBusy: 'skip',
  });
  const workspace = { ...params, scope: 'workspace' };
  expect(
    await server.extMethod(setRules, {
      ...workspace,
      rules: [' WebFetch ', 'Write', 'Write'],
    }),
  ).toMatchObject({
    workspace: {
      path: file,
      rules: { ask: ['Read'], deny: ['WebFetch', 'Write'] },
    },
    merged: { deny: ['WebFetch', 'Write'] },
  });
  expect(fanout).toHaveBeenLastCalledWith({
    cwd,
    scopes: ['permissions'],
    onBusy: 'skip',
  });
  expect(
    await server.extMethod(setRules, { ...workspace, rules: [] }),
  ).toMatchObject({
    workspace: { rules: { deny: [] } },
    merged: { deny: ['WebFetch'] },
  });
  expect(await readFile(file, 'utf8')).toContain('/* keep */');
});

it('rejects retired tool names without persisting or reloading', async () => {
  const { cwd, file, server, fanout } = await setup();
  for (const scope of ['user', 'workspace']) {
    await expect(
      server.extMethod(setRules, {
        cwd,
        scope,
        ruleType: 'deny',
        rules: ['run_shell_command(git *)'],
      }),
    ).rejects.toMatchObject({
      code: -32602,
      message: expect.stringContaining('Bash'),
    });
  }
  expect(await readFile(file, 'utf8')).toBe('{}');
  await expect(
    readFile(path.join(root, 'home', '.qwen', 'settings.json')),
  ).rejects.toMatchObject({ code: 'ENOENT' });
  expect(fanout).not.toHaveBeenCalled();
});

it('refuses a workspace settings directory linked outside the project', async () => {
  const { cwd, file, server, fanout } = await setup();
  const outside = path.join(root, 'outside');
  await rename(path.dirname(file), outside);
  await symlink(outside, path.dirname(file), 'junction');
  await expect(
    server.extMethod(setRules, {
      cwd,
      scope: 'workspace',
      ruleType: 'allow',
      rules: ['Read'],
    }),
  ).rejects.toThrow('outside its write scope');
  expect(await readFile(path.join(outside, 'settings.json'), 'utf8')).toBe(
    '{}',
  );
  expect(fanout).not.toHaveBeenCalled();
});

it('resolves existing rules in responses while preserving disk placeholders and malformed entries', async () => {
  const { cwd, file, server } = await setup();
  vi.stubEnv('RULE_DIR', 'docs');
  await writeFile(
    file,
    '{"permissions":{"allow":["Read($RULE_DIR/**)"],"deny":["Bash("]}}',
  );
  await writeFile(
    path.join(root, 'defaults.json'),
    '{"permissions":{"ask":["Write($RULE_DIR/**)"]}}',
  );
  const rules = ['Bash(', 'WebFetch'];
  expect(
    await server.extMethod(setRules, {
      cwd,
      scope: 'workspace',
      ruleType: 'deny',
      rules,
    }),
  ).toMatchObject({
    workspace: { rules: { allow: ['Read(docs/**)'], deny: rules } },
    merged: { allow: ['Read(docs/**)'], ask: ['Write(docs/**)'], deny: rules },
  });
  expect(await readFile(file, 'utf8')).toContain('Read($RULE_DIR/**)');
});

it('rejects invalid writes before changing disk or sessions', async () => {
  const { cwd, file, server, fanout } = await setup();
  const params = {
    cwd,
    scope: 'workspace',
    ruleType: 'allow',
    rules: ['Read'],
  };
  for (const change of [
    { cwd: root },
    { rules: ['Bash('] },
    { rules: [' '] },
    { rules: [1] },
    { rules: ['x'.repeat(513)] },
    { rules: Array(501).fill('Read') },
  ]) {
    await expect(
      server.extMethod(setRules, { ...params, ...change }),
    ).rejects.toMatchObject({ code: -32602 });
  }
  const handler = createWorkspaceReload(
    { reloadSettingsForAllSessions: fanout },
    cwd,
    () => false,
  );
  await expect(handler.setPermissionRules(params)).rejects.toMatchObject({
    code: -32005,
  });
  expect(await readFile(file, 'utf8')).toBe('{}');
  expect(fanout).not.toHaveBeenCalled();
});

it('defaults a permission change without a scope to the current workspace', async () => {
  const { cwd, server, fanout } = await setup();
  const ack = await server.extMethod(methods.workspaceChange, {
    v: 1,
    revision: 1,
    kind: 'permissions',
    tightening: false,
    cwd,
  });
  expect(ack).toEqual({ v: 1, revision: 1, acknowledged: true });
  expect(fanout).toHaveBeenCalledWith({
    cwd,
    scopes: ['permissions'],
    onBusy: 'skip',
  });
});

it('only acknowledges successful permission changes without writing on siblings', async () => {
  const { cwd, file, server, fanout } = await setup();
  const change = {
    v: 1,
    cwd,
    revision: 2,
    kind: 'permissions',
    scope: 'user',
    tightening: false,
  };
  expect(await server.extMethod(methods.workspaceChange, change)).toEqual({
    v: 1,
    revision: 2,
    acknowledged: true,
  });
  expect(fanout).toHaveBeenCalledWith({
    scopes: ['permissions'],
    onBusy: 'skip',
  });
  fanout.mockResolvedValueOnce([{ ok: false, failedScopes: ['permissions'] }]);
  await expect(
    server.extMethod(methods.workspaceChange, {
      ...change,
      scope: 'workspace',
      tightening: true,
    }),
  ).rejects.toThrow();
  expect(fanout).toHaveBeenLastCalledWith({
    cwd,
    scopes: ['permissions'],
    onBusy: 'interrupt',
  });
  expect(await readFile(file, 'utf8')).toBe('{}');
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
