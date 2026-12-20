/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SettingScope } from '@qwen-code/settings/config/settings.js';
import { validateBrandSetting } from '@qwen-code/serve/support/services/web-shell-brand.js';
import {
  makeApp,
  makeQualifiedApp,
} from './workspace-settings.test-helpers.js';

const name = 'ui.brand.name';
const logo = 'ui.brand.logoPath';
const primary = '/workspace/settings';
const qualified = '/workspaces/primary/settings';
const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"/>';

describe('Web Shell brand settings', () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'qwen-brand-settings-'));
    vi.stubEnv('QWEN_HOME', home);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  it('reports only operator literals, never workspace, expanded or private path values', async () => {
    const workspaceCwd = join(home, 'ws');
    mkdirSync(join(workspaceCwd, '.qwen'), { recursive: true });
    const system = join(home, 'system.json');
    const seed = (file: string, name: string, logoPath: string) =>
      writeFileSync(
        file,
        JSON.stringify({ ui: { brand: { name, logoPath } } }),
      );
    seed(join(home, 'settings.json'), '$SECRET', '  brand/team.svg  ');
    seed(system, ' System   Name ', '${SECRET}');
    seed(
      join(workspaceCwd, '.qwen', 'settings.json'),
      'Workspace spoof',
      '$SECRET',
    );
    const { app } = makeQualifiedApp({
      workspaceCwd,
      effectiveEnv: {
        QWEN_HOME: home,
        QWEN_CODE_SYSTEM_SETTINGS_PATH: system,
        SECRET: 'secret-value',
      },
    });
    const read = await request(app).get(qualified).expect(200);
    expect(read.text).not.toContain('secret-value');
    expect(read.text).not.toContain('Workspace spoof');
    for (const [key, effective, user] of [
      [name, 'System Name', '$SECRET'],
      [logo, '', 'brand/team.svg'],
    ]) {
      const row = read.body.settings.find(
        (s: { key: string }) => s.key === key,
      );
      expect(row).toMatchObject({
        scopePolicy: 'user-only',
        writableScopes: ['user'],
      });
      expect(row.values).toEqual({ effective, user });
    }
    seed(system, '', '/private/legacy.svg');
    const legacy = await request(app).get(qualified).expect(200);
    expect(legacy.text).not.toContain('/private/legacy.svg');
    expect(legacy.text).not.toContain('System Name');
  });

  it.each([name, logo])(
    'refuses workspace writes and deletes for %s on both routes',
    async (key) => {
      for (const [route, { app, persistSetting }] of [
        [primary, makeApp()],
        [qualified, makeQualifiedApp()],
      ] as const) {
        for (const method of ['post', 'delete'] as const) {
          const result = await request(app)
            [method](route)
            .send({ key, scope: 'workspace', value: '' })
            .expect(400);
          expect(result.body.code).toBe('workspace_restricted_setting');
        }
        expect(persistSetting).not.toHaveBeenCalled();
      }
    },
  );

  it('accepts user literals, explicit empty overrides and removal', async () => {
    mkdirSync(join(home, 'brand'));
    writeFileSync(join(home, 'brand/team.svg'), svg);
    const { app, persistSetting } = makeApp();
    for (const [key, input] of [
      [name, 'Team'],
      [logo, 'brand/team.svg'],
    ]) {
      for (const value of [input, '']) {
        await request(app)
          .post(primary)
          .send({ key, scope: 'user', value })
          .expect(200);
        expect(persistSetting).toHaveBeenLastCalledWith(
          '/workspace',
          SettingScope.User,
          key,
          value,
        );
      }
      await request(app)
        .delete(primary)
        .send({ key, scope: 'user' })
        .expect(200);
      expect(persistSetting).toHaveBeenLastCalledWith(
        '/workspace',
        SettingScope.User,
        key,
        undefined,
      );
    }
  });

  it('rejects placeholders, arbitrary paths and invalid SVGs without exposing paths', async () => {
    mkdirSync(join(home, 'brand'));
    writeFileSync(join(home, 'brand/team.svg'), '<svg/>');
    writeFileSync(join(home, 'outside.svg'), svg);
    const { app, persistSetting, broadcastSettingsChanged } = makeApp();
    for (const [key, value] of [
      [name, '${SECRET}'],
      [name, 'x'.repeat(81)],
      [name, '   '],
      [name, '\u001b[31m'],
      [logo, '   '],
      [logo, join(home, 'outside.svg')],
      [logo, 'brand/../outside.svg'],
      [logo, 'brand/team.svg'],
      [logo, 'brand/missing.svg'],
    ]) {
      const result = await request(app)
        .post(primary)
        .send({ key, scope: 'user', value })
        .expect(400);
      expect(result.body.code).toBe('invalid_value');
      expect(result.text).not.toContain(home);
    }
    expect(persistSetting).not.toHaveBeenCalled();
    expect(broadcastSettingsChanged).not.toHaveBeenCalled();
  });

  it('resolves brand/ against injected environment QWEN_HOME rather than process.env', () => {
    const injectedHome = join(home, 'injected');
    mkdirSync(join(injectedHome, 'brand'), { recursive: true });
    writeFileSync(join(injectedHome, 'brand/team.svg'), svg);
    expect(
      validateBrandSetting(logo, 'brand/team.svg', { QWEN_HOME: injectedHome }),
    ).toBeUndefined();
    const emptyHome = join(home, 'empty');
    mkdirSync(emptyHome, { recursive: true });
    mkdirSync(join(home, 'brand'), { recursive: true });
    writeFileSync(join(home, 'brand/team.svg'), svg);
    expect(
      validateBrandSetting(logo, 'brand/team.svg', { QWEN_HOME: emptyHome }),
    ).toMatch(/SVG/);
  });

  it('refuses a linked brand directory even when its target contains valid SVG', async () => {
    writeFileSync(join(home, 'team.svg'), svg);
    symlinkSync(home, join(home, 'brand'), 'junction');
    const { app, persistSetting } = makeApp();
    await request(app)
      .post(primary)
      .send({ key: logo, scope: 'user', value: 'brand/team.svg' })
      .expect(400);
    expect(persistSetting).not.toHaveBeenCalled();
  });
});
