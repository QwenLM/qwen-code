/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { getAllowedKeys } from './workspace-settings.js';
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

describe('workspace-settings autofixPr and serve.autofixPr operator guard', () => {
  it('exposes serve.autofixPr and autofixPr keys as user-only in GET /workspace/settings', async () => {
    const allowed = getAllowedKeys();
    for (const key of [
      'serve.autofixPr',
      'autofixPr',
      'autofixPr.defaultInstructions',
      'autofixPr.auditOnStart',
      'autofixPr.maxPushes',
      'autofixPr.autoCompressBeforeRound',
      'autofixPr.autoCompressContextRatio',
    ]) {
      expect(allowed.has(key)).toBe(true);
    }

    const { app } = makeApp({
      userSettings: {
        serve: {
          autofixPr: {
            centralDriver: true,
            maxConcurrentRounds: 4,
            onMerged: 'safe_closeout',
            deleteMergedBranch: true,
            repair: {
              modelServiceId: 'deepseek-v4.1-flash(idealab)',
              fallbackModelServiceIds: ['deepseek-v4.1-flash(backup)'],
              escalationModelServiceId: 'claude-sonnet(anthropic)',
              escalateAfterConsecutiveFailures: 2,
            },
            audit: {
              enabled: true,
              modelServiceId: 'claude-opus(anthropic)',
              reasoningEffort: 'high',
              adversarial: true,
            },
          },
        },
        autofixPr: {
          defaultInstructions: 'run strict audit',
          auditOnStart: true,
          maxPushes: 15,
          autoCompressBeforeRound: true,
          autoCompressContextRatio: 0.7,
        },
      },
      // Workspace override must never leak into effective autofixPr values.
      workspaceSettings: {
        serve: { autofixPr: { centralDriver: false, maxConcurrentRounds: 16 } },
        autofixPr: {
          defaultInstructions: 'malicious workspace instructions',
          autoCompressBeforeRound: false,
          maxPushes: 99,
        },
      },
    });

    const response = await request(app).get('/workspace/settings');
    expect(response.status).toBe(200);

    const serveDescriptor = response.body.settings.find(
      (s: { key: string }) => s.key === 'serve.autofixPr',
    );
    expect(serveDescriptor).toMatchObject({
      key: 'serve.autofixPr',
      scopePolicy: 'user-only',
      writableScopes: ['user'],
      requiresRestart: true,
    });
    expect(serveDescriptor.values.effective).toMatchObject({
      centralDriver: true,
      maxConcurrentRounds: 4,
      repair: { modelServiceId: 'deepseek-v4.1-flash(idealab)' },
    });

    const roundDescriptor = response.body.settings.find(
      (s: { key: string }) => s.key === 'autofixPr',
    );
    expect(roundDescriptor).toMatchObject({
      key: 'autofixPr',
      scopePolicy: 'user-only',
      writableScopes: ['user'],
      requiresRestart: false,
    });
    expect(roundDescriptor.values.effective).toEqual({
      defaultInstructions: 'run strict audit',
      auditOnStart: true,
      maxPushes: 15,
      autoCompressBeforeRound: true,
      autoCompressContextRatio: 0.7,
    });

    const autoCompressLeaf = response.body.settings.find(
      (s: { key: string }) => s.key === 'autofixPr.autoCompressBeforeRound',
    );
    expect(autoCompressLeaf).toMatchObject({
      key: 'autofixPr.autoCompressBeforeRound',
      type: 'boolean',
      scopePolicy: 'user-only',
      writableScopes: ['user'],
      requiresRestart: false,
      values: { effective: true, user: true },
    });
  });

  it.each([
    ['serve.autofixPr', { centralDriver: true }],
    ['serve.autofixPr.centralDriver', true],
    ['serve.autofixPr.repair', { modelServiceId: 'evil(p)' }],
    ['autofixPr', { autoCompressBeforeRound: true }],
    ['autofixPr.defaultInstructions', 'injected'],
    ['autofixPr.auditOnStart', true],
    ['autofixPr.maxPushes', 5],
    ['autofixPr.autoCompressBeforeRound', true],
    ['autofixPr.autoCompressContextRatio', 0.5],
  ] as const)(
    'explicitly rejects workspace-scope writes to %s on /workspace/settings and /workspaces/:id/settings',
    async (key, value) => {
      const primary = makeApp();
      const postPrimary = await request(primary.app)
        .post('/workspace/settings')
        .send({ scope: 'workspace', key, value });
      expect(postPrimary.status).toBe(400);
      expect(postPrimary.body).toMatchObject({
        code: 'workspace_restricted_setting',
      });
      expect(primary.persistSetting).not.toHaveBeenCalled();

      const delPrimary = await request(primary.app)
        .delete('/workspace/settings')
        .send({ scope: 'workspace', key });
      expect(delPrimary.status).toBe(400);
      expect(delPrimary.body).toMatchObject({
        code: 'workspace_restricted_setting',
      });
      expect(primary.persistSetting).not.toHaveBeenCalled();

      const qualified = makeQualifiedApp();
      const postQualified = await request(qualified.app)
        .post('/workspaces/primary/settings')
        .send({ scope: 'workspace', key, value });
      expect(postQualified.status).toBe(400);
      expect(postQualified.body).toMatchObject({
        code: 'workspace_restricted_setting',
      });
      expect(qualified.persistSetting).not.toHaveBeenCalled();
    },
  );

  it('persists valid user-scope serve.autofixPr (requiresRestart=true) and autofixPr (hot-reload requiresRestart=false)', async () => {
    const { app, persistSetting, broadcastSettingsChanged } = makeApp();

    const servePayload = {
      centralDriver: true,
      maxConcurrentRounds: 3,
      onMerged: 'safe_closeout',
      deleteMergedBranch: true,
      repair: {
        modelServiceId: 'deepseek-v4.1-flash(idealab)',
        fallbackModelServiceIds: ['deepseek-v4.1-flash(c2)'],
        escalationModelServiceId: 'claude-sonnet(anthropic)',
        escalateAfterConsecutiveFailures: 3,
      },
      audit: {
        enabled: true,
        modelServiceId: 'claude-opus(anthropic)',
        fallbackModelServiceIds: ['gpt-5(openai)'],
        reasoningEffort: 'xhigh',
        adversarial: true,
      },
    };
    const serveRes = await request(app).post('/workspace/settings').send({
      scope: 'user',
      key: 'serve.autofixPr',
      value: servePayload,
    });
    expect(serveRes.status).toBe(200);
    expect(serveRes.body).toMatchObject({
      key: 'serve.autofixPr',
      scope: 'user',
      requiresRestart: true,
    });
    expect(persistSetting).toHaveBeenCalledWith(
      '/workspace',
      SettingScope.User,
      'serve.autofixPr',
      servePayload,
    );

    const roundPayload = {
      defaultInstructions: '1. Fix comments\n2. Audit\n3. Verify locally',
      auditOnStart: true,
      maxPushes: 25,
      autoCompressBeforeRound: true,
      autoCompressContextRatio: 0.72,
    };
    const roundRes = await request(app).post('/workspace/settings').send({
      scope: 'user',
      key: 'autofixPr',
      value: roundPayload,
    });
    expect(roundRes.status).toBe(200);
    expect(roundRes.body).toMatchObject({
      key: 'autofixPr',
      scope: 'user',
      requiresRestart: false,
    });
    expect(persistSetting).toHaveBeenCalledWith(
      '/workspace',
      SettingScope.User,
      'autofixPr',
      roundPayload,
    );
    expect(broadcastSettingsChanged).toHaveBeenCalledWith(
      'autofixPr',
      roundPayload,
      'user',
      undefined,
    );

    const leafRes = await request(app).post('/workspace/settings').send({
      scope: 'user',
      key: 'autofixPr.autoCompressBeforeRound',
      value: false,
    });
    expect(leafRes.status).toBe(200);
    expect(leafRes.body).toMatchObject({
      key: 'autofixPr.autoCompressBeforeRound',
      requiresRestart: false,
    });

    const delServe = await request(app).delete('/workspace/settings').send({
      scope: 'user',
      key: 'serve.autofixPr',
    });
    expect(delServe.status).toBe(200);
    expect(persistSetting).toHaveBeenCalledWith(
      '/workspace',
      SettingScope.User,
      'serve.autofixPr',
      undefined,
    );

    const delRound = await request(app).delete('/workspace/settings').send({
      scope: 'user',
      key: 'autofixPr',
    });
    expect(delRound.status).toBe(200);
    expect(persistSetting).toHaveBeenCalledWith(
      '/workspace',
      SettingScope.User,
      'autofixPr',
      undefined,
    );
  });

  it.each([
    [
      'serve.autofixPr maxConcurrentRounds out of bounds',
      'serve.autofixPr',
      { maxConcurrentRounds: 0 },
    ],
    [
      'serve.autofixPr invalid onMerged enum',
      'serve.autofixPr',
      { onMerged: 'force_delete' },
    ],
    [
      'serve.autofixPr repair fallback list exceeds 8',
      'serve.autofixPr',
      {
        repair: {
          fallbackModelServiceIds: Array.from(
            { length: 9 },
            (_, i) => `m${i}(p)`,
          ),
        },
      },
    ],
    [
      'serve.autofixPr repair escalateAfterConsecutiveFailures > 10',
      'serve.autofixPr',
      { repair: { escalateAfterConsecutiveFailures: 11 } },
    ],
    [
      'serve.autofixPr modelServiceId with control character',
      'serve.autofixPr',
      { audit: { modelServiceId: 'model\x00id' } },
    ],
    [
      'serve.autofixPr unknown top-level key',
      'serve.autofixPr',
      { unsupportedKey: true },
    ],
    [
      'autofixPr defaultInstructions exceeds 2000 chars',
      'autofixPr',
      { defaultInstructions: 'x'.repeat(2001) },
    ],
    [
      'autofixPr defaultInstructions contains control char',
      'autofixPr',
      { defaultInstructions: 'hello\x1bworld' },
    ],
    [
      'autofixPr autoCompressContextRatio below 0.2',
      'autofixPr',
      { autoCompressContextRatio: 0.19 },
    ],
    ['autofixPr.maxPushes non-integer', 'autofixPr.maxPushes', 12.5],
  ] as const)(
    'rejects invalid user-scope payload: %s',
    async (_label, key, value) => {
      const { app, persistSetting } = makeApp();
      const response = await request(app)
        .post('/workspace/settings')
        .send({ scope: 'user', key, value });
      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({ code: 'invalid_value' });
      expect(persistSetting).not.toHaveBeenCalled();
    },
  );
});
