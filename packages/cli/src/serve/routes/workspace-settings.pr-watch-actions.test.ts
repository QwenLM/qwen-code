/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { BOUND_ACTION_TEMPLATE_MAX_CODE_POINTS } from '@qwen-code/channel-base/bound-session-prompt';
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

const ACTIONS_KEY = 'serve.sessionPrWatch.actions';

beforeEach(() => {
  vi.mocked(loadSettings).mockReturnValue({
    merged: {},
    user: { settings: {} },
    workspace: { settings: {} },
    forScope: vi.fn().mockReturnValue({ settings: {} }),
  } as never);
});

describe('serve.sessionPrWatch.actions workspace-settings contract', () => {
  it('exposes serve.sessionPrWatch.actions as a user-only Advanced object setting without restart requirement on both routes', async () => {
    for (const { app, path } of [
      { app: makeApp().app, path: '/workspace/settings' },
      { app: makeQualifiedApp().app, path: '/workspaces/primary/settings' },
    ]) {
      const response = await request(app).get(path);
      expect(response.status).toBe(200);
      const descriptor = response.body.settings.find(
        (setting: { key: string }) => setting.key === ACTIONS_KEY,
      );
      expect(descriptor).toMatchObject({
        key: ACTIONS_KEY,
        type: 'object',
        category: 'Advanced',
        scopePolicy: 'user-only',
        writableScopes: ['user'],
        requiresRestart: false,
        default: {},
      });
    }
  });

  it('persists trimmed valid templates at user scope and supports clearing and unsetting', async () => {
    const { app, persistSetting } = makeApp();
    const res = await request(app)
      .post('/workspace/settings')
      .send({
        scope: 'user',
        key: ACTIONS_KEY,
        value: {
          default: '  Inspect %repo% #%pr% before pushing.  ',
          'fix:ci_failure': '\nReproduce failing CI for %url%.\n',
          'review:head_change': '  Review %repo% #%pr%. ',
          'verify:checks_passed': 'Verify %url%.',
          new_comment: '  Summarize %sender% comment read-only. ',
        },
      });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      scope: 'user',
      key: ACTIONS_KEY,
      requiresRestart: false,
      value: {
        default: 'Inspect %repo% #%pr% before pushing.',
        'fix:ci_failure': 'Reproduce failing CI for %url%.',
        'review:head_change': 'Review %repo% #%pr%.',
        'verify:checks_passed': 'Verify %url%.',
        new_comment: 'Summarize %sender% comment read-only.',
      },
    });
    expect(persistSetting).toHaveBeenCalledWith(
      '/workspace',
      SettingScope.User,
      ACTIONS_KEY,
      {
        default: 'Inspect %repo% #%pr% before pushing.',
        'fix:ci_failure': 'Reproduce failing CI for %url%.',
        'review:head_change': 'Review %repo% #%pr%.',
        'verify:checks_passed': 'Verify %url%.',
        new_comment: 'Summarize %sender% comment read-only.',
      },
    );

    const clearRes = await request(app)
      .post('/workspace/settings')
      .send({ scope: 'user', key: ACTIONS_KEY, value: {} });
    expect(clearRes.status).toBe(200);
    expect(clearRes.body.value).toEqual({});

    const unsetRes = await request(app)
      .delete('/workspace/settings')
      .send({ scope: 'user', key: ACTIONS_KEY });
    expect(unsetRes.status).toBe(200);
    expect(persistSetting).toHaveBeenLastCalledWith(
      '/workspace',
      SettingScope.User,
      ACTIONS_KEY,
      undefined,
    );
  });

  it('rejects workspace-scope writes and unsets on both routes with workspace_restricted_setting', async () => {
    const primary = makeApp();
    const qualified = makeQualifiedApp();
    for (const [app, path, persistSetting] of [
      [primary.app, '/workspace/settings', primary.persistSetting] as const,
      [
        qualified.app,
        '/workspaces/primary/settings',
        qualified.persistSetting,
      ] as const,
    ]) {
      const postRes = await request(app)
        .post(path)
        .send({
          scope: 'workspace',
          key: ACTIONS_KEY,
          value: { default: 'Fix it' },
        });
      expect(postRes.status).toBe(400);
      expect(postRes.body).toMatchObject({
        code: 'workspace_restricted_setting',
      });

      const deleteRes = await request(app)
        .delete(path)
        .send({ scope: 'workspace', key: ACTIONS_KEY });
      expect(deleteRes.status).toBe(400);
      expect(deleteRes.body).toMatchObject({
        code: 'workspace_restricted_setting',
      });
      expect(persistSetting).not.toHaveBeenCalled();
    }
  });

  it('rejects user-scope writes and unsets on workspace-qualified routes with invalid_scope', async () => {
    const { app, persistSetting } = makeQualifiedApp();
    const postRes = await request(app)
      .post('/workspaces/primary/settings')
      .send({
        scope: 'user',
        key: ACTIONS_KEY,
        value: { default: 'Fix it' },
      });
    expect(postRes.status).toBe(400);
    expect(postRes.body).toMatchObject({ code: 'invalid_scope' });

    const deleteRes = await request(app)
      .delete('/workspaces/primary/settings')
      .send({
        scope: 'user',
        key: ACTIONS_KEY,
      });
    expect(deleteRes.status).toBe(400);
    expect(deleteRes.body).toMatchObject({ code: 'invalid_scope' });
    expect(persistSetting).not.toHaveBeenCalled();
  });

  it.each<[string, unknown]>([
    ['unknown event key', { unknown_event: 'Fix it' }],
    ['unknown role prefix', { 'admin:ci_failure': 'Fix it' }],
    ['empty template', { 'fix:ci_failure': '   ' }],
    ['non-string template value', { 'fix:ci_failure': 123 }],
    [
      'over 2000 code points',
      {
        default: 'a'.repeat(BOUND_ACTION_TEMPLATE_MAX_CODE_POINTS + 1),
      },
    ],
    ['array value', ['ci_failure']],
    ['primitive value', 'Fix it'],
    ['__proto__ key', JSON.parse('{"__proto__":"Fix it"}')],
    ['constructor key', { constructor: 'Fix it' }],
    ['prototype key', { prototype: 'Fix it' }],
    ['role-prefixed __proto__ key', { 'fix:__proto__': 'Fix it' }],
  ])('rejects invalid payload (%s) with 400 invalid_value', async (_, val) => {
    const { app, persistSetting } = makeApp();
    const res = await request(app).post('/workspace/settings').send({
      scope: 'user',
      key: ACTIONS_KEY,
      value: val,
    });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'invalid_value' });
    expect(persistSetting).not.toHaveBeenCalled();
  });

  it('accepts exactly 2000 astral code points (surrogate pairs counted as 1 code point each)', async () => {
    const { app, persistSetting } = makeApp();
    const boundary = '😀'.repeat(BOUND_ACTION_TEMPLATE_MAX_CODE_POINTS);
    const res = await request(app)
      .post('/workspace/settings')
      .send({
        scope: 'user',
        key: ACTIONS_KEY,
        value: { default: boundary },
      });
    expect(res.status).toBe(200);
    expect(persistSetting).toHaveBeenCalledOnce();
  });

  it('does not honor workspace-scope serve.sessionPrWatch.actions in effective values', async () => {
    const { app } = makeApp({
      workspaceSettings: {
        serve: {
          sessionPrWatch: {
            actions: { default: 'Untrusted workspace prompt' },
          },
        },
      },
    });
    const res = await request(app).get('/workspace/settings');
    expect(res.status).toBe(200);
    const descriptor = res.body.settings.find(
      (setting: { key: string }) => setting.key === ACTIONS_KEY,
    );
    expect(descriptor.values.effective).toEqual({});
    expect(descriptor.scopePolicy).toBe('user-only');
    expect(descriptor.writableScopes).toEqual(['user']);
  });
});
