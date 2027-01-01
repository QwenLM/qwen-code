/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import request from 'supertest';
import { expect, it, vi } from 'vitest';
import {
  loadSettings,
  readSettingsSnapshot,
  SettingScope,
} from '@qwen-code/settings/config/settings.js';
import { getAllowedKeys } from './workspace-settings.js';
import {
  makeApp,
  makeQualifiedApp,
} from './workspace-settings.test-helpers.js';

vi.mock('@qwen-code/settings/config/settings.js', async (original) => ({
  ...(await original<
    typeof import('@qwen-code/settings/config/settings.js')
  >()),
  loadSettings: vi.fn(),
  readSettingsSnapshot: vi.fn(),
}));

const primary = '/workspace/settings';
const secondary = '/workspaces/secondary/settings';
const model = 'permissions.autoMode.classifier.stage1Model';
const timeout = 'permissions.autoMode.classifier.timeouts.stage2Ms';
const hints = 'permissions.autoMode.hints.allow';

it('requires snapshot support and a policy environment', async () => {
  for (const key of [model, timeout, hints]) {
    expect(getAllowedKeys(false, false).has(key)).toBe(false);
    expect(getAllowedKeys().has(key)).toBe(true);
  }
  for (const path of [primary, secondary]) {
    const { app, persistSettings } =
      path === primary
        ? makeApp({ policyEnvAvailable: () => false })
        : makeQualifiedApp({ sibling: 'ssh' });
    const target = {
      scope: path === primary ? 'user' : 'workspace',
      key: model,
    };
    for (const response of [
      await request(app)
        .post(path)
        .send({ ...target, value: 'fast' }),
      await request(app).delete(path).send(target),
    ]) {
      expect(response.status).toBe(400);
      expect(response.body.code).toBe('invalid_value');
    }
    expect(persistSettings).not.toHaveBeenCalled();
  }
});

it.each([primary, secondary])(
  'accepts selectors and timeout bounds, hides pins and distinguishes unavailable writes on %s',
  async (path) => {
    const qualified = makeQualifiedApp();
    const { app } = path === primary ? makeApp() : qualified;
    const settings = {
      permissions: {
        autoMode: {
          classifier: { stage1Model: 'fast\0https://private.invalid' },
        },
      },
    };
    const snapshot = {
      system: { settings: {} },
      merged: settings,
      workspace: { settings },
      user: { settings },
      forScope: () => ({ settings }),
      workspaceSettingsActive: true,
    };
    vi.mocked(loadSettings).mockReturnValue(snapshot as never);
    vi.mocked(readSettingsSnapshot).mockReturnValue(snapshot as never);
    qualified.persistSettings.mockImplementation(async (_, writes) =>
      writes(snapshot),
    );
    const { body } = await request(app).get(path).expect(200);
    expect(JSON.stringify(body)).not.toContain('private.invalid');
    expect(body.settings).toContainEqual(
      expect.objectContaining({
        key: model,
        values: expect.objectContaining({ effective: 'fast' }),
      }),
    );
    for (const [key, value] of [
      [timeout, 1000],
      [timeout, 2147483647],
      [model, 'openai:org/fast'],
      [model, 'qwen3:14b'],
    ]) {
      await request(app)
        .post(path)
        .send({ scope: 'workspace', key, value })
        .expect(200);
    }
    snapshot.workspaceSettingsActive = false;
    const response = await request(app)
      .delete(path)
      .send({ scope: 'workspace', key: model })
      .expect(403);
    expect(response.body.code).toBe('workspace_settings_unavailable');
  },
);

it.each([primary, secondary])(
  'limits Auto edits to validated leaves on %s',
  async (path) => {
    const { app, persistSettings } =
      path === primary ? makeApp() : makeQualifiedApp();
    for (const [key, value] of [
      [model, ' '],
      [model, 'openai:'],
      [model, 'x'.repeat(257)],
      [model, '__proto__'],
      [hints, ['x'.repeat(1025)]],
      [timeout, 999],
      [timeout, 1000.2],
      [timeout, 2147483648],
      [hints, ['ok', 1]],
      [hints, ['  ']],
      [hints, 'a'],
      ['permissions.autoMode', {}],
      ['permissions.autoMode.hints.deny', ['old']],
    ]) {
      await request(app)
        .post(path)
        .send({ scope: 'workspace', key, value })
        .expect(400);
    }
    expect(persistSettings).not.toHaveBeenCalled();
  },
);

it('persists only the selected leaf and unsets rather than replacing the parent', async () => {
  const afterPersist = vi.fn();
  const { app } = makeApp({ afterPersist });
  vi.mocked(loadSettings).mockReturnValue({
    system: { settings: {} },
  } as never);
  const target = { scope: 'user', key: hints };
  await request(app)
    .post(primary)
    .send({ ...target, value: ['a', 'b'] })
    .expect(200);
  await request(app).delete(primary).send(target).expect(200);
  expect(afterPersist.mock.calls).toEqual([
    ['/workspace', SettingScope.User, hints, ['a', 'b']],
    ['/workspace', SettingScope.User, hints, undefined],
  ]);
});

it.each([primary, secondary])(
  'honors System locks on read, write and reset on %s',
  async (path) => {
    const qualified = makeQualifiedApp();
    const { app } = path === primary ? makeApp() : qualified;
    const locked = {
      system: {
        settings: {
          permissions: { autoMode: { classifier: { stage1Model: 'fixed' } } },
        },
      },
      merged: {},
      workspace: { settings: {} },
      user: { settings: {} },
      forScope: () => ({ settings: {} }),
    } as never;
    vi.mocked(readSettingsSnapshot).mockReturnValue(locked);
    vi.mocked(loadSettings).mockReturnValue(locked);
    qualified.persistSettings.mockImplementation(async (_, writes) =>
      writes(locked),
    );
    const { body } = await request(app).get(path).expect(200);
    expect(body.settings).not.toContainEqual(
      expect.objectContaining({ key: model }),
    );
    expect(body.settings).toContainEqual(
      expect.objectContaining({
        key: timeout,
        minimum: 1000,
        requiresRestart: true,
        writableScopes:
          path === primary ? ['workspace', 'user'] : ['workspace'],
      }),
    );
    const target = { scope: 'workspace', key: model };
    await request(app)
      .post(path)
      .send({ ...target, value: 'other' })
      .expect(403);
    await request(app).delete(path).send(target).expect(403);
  },
);
