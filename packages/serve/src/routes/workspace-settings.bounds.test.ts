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
import { makeApp } from './workspace-settings.test-helpers.js';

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

describe('POST /workspace/settings numeric bounds', () => {
  it('serves and enforces numeric bounds on review, shell output, and tool search settings', async () => {
    const { app, persistSetting, broadcastSettingsChanged } = makeApp();

    const read = await request(app).get('/workspace/settings');
    const byKey = new Map(
      read.body.settings.map((setting: { key: string }) => [
        setting.key,
        setting,
      ]),
    );
    expect(byKey.get('review.reverseAuditRounds')).toMatchObject({
      minimum: 0,
      values: { effective: 0 },
    });
    expect(byKey.get('review.reverseAuditRounds')).not.toHaveProperty(
      'maximum',
    );
    expect(byKey.get('review.approachRounds')).toMatchObject({
      minimum: 0,
      values: { effective: 0 },
    });
    expect(byKey.get('review.approachRounds')).not.toHaveProperty('maximum');
    expect(byKey.get('ui.shellOutputMaxLines')).toMatchObject({
      minimum: 0,
      values: { effective: 5 },
    });
    expect(byKey.get('ui.shellOutputMaxLines')).not.toHaveProperty('maximum');
    expect(byKey.get('tools.toolSearch.threshold')).toMatchObject({
      minimum: 0,
      maximum: 100,
      values: { effective: 0 },
    });

    // Workspace-scope review.* values are ignored by operatorReviewSettings,
    // so the review-policy bounds are exercised at the user scope that honors
    // them rather than persisting an inert workspace entry.
    for (const [key, scope, values, error] of [
      ['review.reverseAuditRounds', 'user', [-1], 'Value must be >= 0'],
      ['review.approachRounds', 'user', [-1], 'Value must be >= 0'],
      ['ui.shellOutputMaxLines', 'workspace', [-1], 'Value must be >= 0'],
      [
        'tools.toolSearch.threshold',
        'workspace',
        [-1, 101],
        (value: number) =>
          value < 0 ? 'Value must be >= 0' : 'Value must be <= 100',
      ],
    ] as const) {
      for (const value of values) {
        const res = await request(app).post('/workspace/settings').send({
          scope,
          key,
          value,
        });
        expect(res.status).toBe(400);
        expect(res.body).toMatchObject({
          code: 'invalid_value',
          error: typeof error === 'function' ? error(value) : error,
        });
      }
    }
    expect(persistSetting).not.toHaveBeenCalled();
    expect(broadcastSettingsChanged).not.toHaveBeenCalled();

    for (const [key, scope, value] of [
      ['review.reverseAuditRounds', 'user', 0],
      ['review.approachRounds', 'user', 0],
      ['ui.shellOutputMaxLines', 'workspace', 0],
      ['tools.toolSearch.threshold', 'workspace', 100],
    ] as const) {
      const res = await request(app).post('/workspace/settings').send({
        scope,
        key,
        value,
      });
      expect(res.status).toBe(200);
      expect(persistSetting).toHaveBeenCalledWith(
        '/workspace',
        scope === 'user' ? SettingScope.User : SettingScope.Workspace,
        key,
        value,
      );
    }
  });
});
