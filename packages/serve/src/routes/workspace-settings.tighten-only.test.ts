/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, it, expect, vi } from 'vitest';
import request from 'supertest';
import {
  loadSettings,
  SettingScope,
} from '@qwen-code/settings/config/settings.js';
import {
  makeApp,
  makeQualifiedApp,
} from './workspace-settings.test-helpers.js';

vi.mock('@qwen-code/settings/config/settings.js', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@qwen-code/settings/config/settings.js')
    >();
  const loadSettings = vi.fn();
  return { ...actual, loadSettings, readSettingsSnapshot: loadSettings };
});

beforeEach(() => {
  vi.mocked(loadSettings).mockReturnValue({
    merged: {},
    user: { settings: {} },
    workspace: { settings: {} },
    forScope: vi.fn().mockReturnValue({ settings: {} }),
  } as never);
});

describe('setting descriptor scopePolicy and numeric bounds', () => {
  it.each([
    'general.displayLanguage',
    'advisorModel',
    'advisorMaxUses',
    'tools.workflowsEnabled',
    'tools.lspEnabled',
    'goals.modelProposed',
    'serve.maxSessions',
  ])(
    'marks workspace-restricted setting %s as user-only on both settings routes',
    async (key) => {
      for (const { app, path } of [
        { app: makeApp().app, path: '/workspace/settings' },
        { app: makeQualifiedApp().app, path: '/workspaces/primary/settings' },
      ]) {
        const response = await request(app).get(path);
        expect(response.status).toBe(200);
        const descriptor = response.body.settings.find(
          (setting: { key: string }) => setting.key === key,
        );
        expect(descriptor).toMatchObject({ key, scopePolicy: 'user-only' });
      }
    },
  );

  it('marks tighten-only settings with scopePolicy tighten-only and omits it on unrestricted settings', async () => {
    const { app } = makeApp();
    const response = await request(app).get('/workspace/settings');
    expect(response.status).toBe(200);
    const tightenOnly = response.body.settings.find(
      (setting: { key: string }) => setting.key === 'tools.workflowNameOnly',
    );
    expect(tightenOnly).toMatchObject({
      key: 'tools.workflowNameOnly',
      scopePolicy: 'tighten-only',
    });

    const unrestricted = response.body.settings.find(
      (setting: { key: string }) => setting.key === 'tools.webSearch.timeoutMs',
    );
    expect(unrestricted).toBeDefined();
    expect(unrestricted).not.toHaveProperty('scopePolicy');
  });

  it('forwards schema minimum and maximum bounds including zero minimums', async () => {
    const { app } = makeApp();
    const response = await request(app).get('/workspace/settings');
    expect(response.status).toBe(200);
    const byKey = new Map<
      string,
      { minimum?: number; maximum?: number; key: string }
    >(
      response.body.settings.map(
        (setting: { key: string; minimum?: number; maximum?: number }) => [
          setting.key,
          setting,
        ],
      ),
    );

    expect(byKey.get('tools.webSearch.timeoutMs')).toMatchObject({
      minimum: 1,
      maximum: 600000,
    });
    expect(byKey.get('tools.webSearch.maxPerSession')).toMatchObject({
      minimum: 1,
      maximum: 10000,
    });
    expect(byKey.get('general.cleanupPeriodDays')).toMatchObject({
      minimum: 0,
    });
    expect(byKey.get('general.cleanupPeriodDays')).not.toHaveProperty(
      'maximum',
    );
    expect(byKey.get('serve.maxSessions')).toMatchObject({
      minimum: 0,
    });
    expect(byKey.get('worktree.maxRetained')).toMatchObject({
      minimum: 0,
      maximum: Number.MAX_SAFE_INTEGER,
    });
    expect(byKey.get('general.sessionRecapAwayThresholdMinutes')).toMatchObject(
      {
        minimum: 1,
      },
    );
    expect(byKey.get('visionBridgeTimeoutMs')).toMatchObject({
      minimum: 1,
      maximum: 2147483647,
    });
  });
});

describe('tighten-only workspace writes', () => {
  // The descriptor advertises `tighten-only`, so a write the merge strips must
  // not answer 200: it would persist a committable dead key and GET would then
  // serve `workspace: false` beside `effective: true`, painting the lock as off.
  function seedScopes(scopes: {
    user?: Record<string, unknown>;
    system?: Record<string, unknown>;
    systemDefaults?: Record<string, unknown>;
    workspace?: Record<string, unknown>;
  }) {
    const user = scopes.user ?? {};
    const workspace = scopes.workspace ?? {};
    vi.mocked(loadSettings).mockReturnValue({
      merged: { ...user, ...workspace },
      user: { settings: user },
      workspace: { settings: workspace },
      system: { settings: scopes.system ?? {} },
      systemDefaults: { settings: scopes.systemDefaults ?? {} },
      forScope: vi.fn().mockReturnValue({ settings: {} }),
    } as never);
  }

  it('rejects a loosening workspace write and persists nothing', async () => {
    const { app, persistSetting } = makeApp();
    seedScopes({ user: { tools: { workflowNameOnly: true } } });

    const res = await request(app).post('/workspace/settings').send({
      scope: 'workspace',
      key: 'tools.workflowNameOnly',
      value: false,
    });

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'workspace_tighten_only_setting' });
    expect(res.body.error).toContain('loosen the User value');
    expect(persistSetting).not.toHaveBeenCalled();
  });

  it('still accepts the tightening workspace write', async () => {
    const { app, persistSetting } = makeApp();
    seedScopes({});

    const res = await request(app).post('/workspace/settings').send({
      scope: 'workspace',
      key: 'tools.workflowNameOnly',
      value: true,
    });

    expect(res.status).toBe(200);
    expect(persistSetting).toHaveBeenCalledWith(
      '/workspace',
      SettingScope.Workspace,
      'tools.workflowNameOnly',
      true,
    );
  });

  it('clears a workspace tightening by deleting the key, not persisting the default', async () => {
    const { app, persistSetting } = makeApp();
    seedScopes({ workspace: { tools: { workflowNameOnly: true } } });

    const res = await request(app).post('/workspace/settings').send({
      scope: 'workspace',
      key: 'tools.workflowNameOnly',
      value: false,
    });

    expect(res.status).toBe(200);
    // Persisting `false` would leave a key the merge keeps stripping and the
    // panel keeps badging; the override must be removed instead.
    expect(persistSetting).toHaveBeenCalledWith(
      '/workspace',
      SettingScope.Workspace,
      'tools.workflowNameOnly',
      undefined,
    );
    // The reply must describe what happened on disk: the override is gone, so
    // `unset` is the contract field, not a `value` the caller would re-apply.
    expect(res.body).toMatchObject({ unset: true });
    expect(res.body).not.toHaveProperty('value');
  });

  it('refuses an equal-value write when no workspace override exists to clear', async () => {
    const { app, persistSetting } = makeApp();
    seedScopes({ user: { tools: { workflowNameOnly: true } } });

    const res = await request(app).post('/workspace/settings').send({
      scope: 'workspace',
      key: 'tools.workflowNameOnly',
      value: true,
    });

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'workspace_tighten_only_setting' });
    expect(persistSetting).not.toHaveBeenCalled();
  });

  it('clears the override on the qualified route too', async () => {
    const { app, persistSetting } = makeQualifiedApp();
    seedScopes({ workspace: { tools: { workflowNameOnly: true } } });

    const res = await request(app).post('/workspaces/primary/settings').send({
      scope: 'workspace',
      key: 'tools.workflowNameOnly',
      value: false,
    });

    expect(res.status).toBe(200);
    expect(persistSetting).toHaveBeenCalledWith(
      '/workspace',
      SettingScope.Workspace,
      'tools.workflowNameOnly',
      undefined,
      expect.anything(),
    );
    expect(res.body).toMatchObject({ unset: true });
    expect(res.body).not.toHaveProperty('value');
  });

  it('rejects any workspace write when System scope sets the key', async () => {
    const { app, persistSetting } = makeApp();
    seedScopes({ system: { tools: { workflowNameOnly: false } } });

    const res = await request(app).post('/workspace/settings').send({
      scope: 'workspace',
      key: 'tools.workflowNameOnly',
      value: true,
    });

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'workspace_tighten_only_setting' });
    expect(res.body.error).toContain('System scope settings also set it');
    expect(persistSetting).not.toHaveBeenCalled();
  });

  it('clears an override that System later made dead instead of trapping it', async () => {
    const { app, persistSetting } = makeApp();
    // System set the key after the workspace stored its tightening, so the
    // merge strips the workspace value. `system-sets` short-circuits before any
    // strictness comparison, so no incoming value can reach the `same` clear.
    seedScopes({
      system: { tools: { workflowNameOnly: false } },
      workspace: { tools: { workflowNameOnly: true } },
    });

    const res = await request(app).post('/workspace/settings').send({
      scope: 'workspace',
      key: 'tools.workflowNameOnly',
      value: true,
    });

    expect(res.status).toBe(200);
    expect(persistSetting).toHaveBeenCalledWith(
      '/workspace',
      SettingScope.Workspace,
      'tools.workflowNameOnly',
      undefined,
    );
    expect(res.body).toMatchObject({ unset: true });
    expect(res.body).not.toHaveProperty('value');
  });

  it('leaves user scope untouched', async () => {
    const { app, persistSetting } = makeApp();
    seedScopes({ user: { tools: { workflowNameOnly: true } } });

    const res = await request(app).post('/workspace/settings').send({
      scope: 'user',
      key: 'tools.workflowNameOnly',
      value: false,
    });

    expect(res.status).toBe(200);
    expect(persistSetting).toHaveBeenCalledWith(
      '/workspace',
      SettingScope.User,
      'tools.workflowNameOnly',
      false,
    );
  });

  it('rejects the loosening write on the qualified route too', async () => {
    const { app, persistSetting } = makeQualifiedApp();
    seedScopes({ user: { tools: { workflowNameOnly: true } } });

    const res = await request(app).post('/workspaces/primary/settings').send({
      scope: 'workspace',
      key: 'tools.workflowNameOnly',
      value: false,
    });

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'workspace_tighten_only_setting' });
    expect(persistSetting).not.toHaveBeenCalled();
  });

  it('uses the SystemDefaults baseline when no user value is set', async () => {
    const { app, persistSetting } = makeApp();
    seedScopes({ systemDefaults: { tools: { workflowNameOnly: true } } });

    const res = await request(app).post('/workspace/settings').send({
      scope: 'workspace',
      key: 'tools.workflowNameOnly',
      value: false,
    });

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'workspace_tighten_only_setting' });
    expect(res.body.error).toContain('SystemDefaults');
    expect(persistSetting).not.toHaveBeenCalled();
  });

  it('still accepts a workspace tightening above the SystemDefaults baseline', async () => {
    const { app, persistSetting } = makeApp();
    seedScopes({ systemDefaults: { tools: { workflowNameOnly: false } } });

    const res = await request(app).post('/workspace/settings').send({
      scope: 'workspace',
      key: 'tools.workflowNameOnly',
      value: true,
    });

    expect(res.status).toBe(200);
    expect(persistSetting).toHaveBeenCalledWith(
      '/workspace',
      SettingScope.Workspace,
      'tools.workflowNameOnly',
      true,
    );
  });
});
