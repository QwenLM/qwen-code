/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getModelPreferenceKey } from '@qwen-code/qwen-code-core/models/model-preferences.js';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import {
  loadSettings,
  SettingScope,
} from '@qwen-code/settings/config/settings.js';
import { listModelConfigurations } from './model-configuration.js';
import {
  parseModelConfigurationPatch,
  planModelConfigurationPatch,
} from './model-configuration-edit.js';
import { computeSessionModelPolicyChannel } from './session-model-policy.js';

const SAMPLE_KEY = 'a'.repeat(64);

describe('parseModelConfigurationPatch modelId validation', () => {
  it('trims valid modelId values including slashes and colons', () => {
    const parsed = parseModelConfigurationPatch({
      key: SAMPLE_KEY,
      modelId: '  openrouter/qwen3-coder:free  ',
    });
    expect(parsed).toEqual({
      ok: true,
      key: SAMPLE_KEY,
      patch: { modelId: 'openrouter/qwen3-coder:free' },
    });
  });

  it('rejects null, non-string, empty, over-length, and control-character modelId values', () => {
    for (const bad of [
      null,
      123,
      '',
      '   ',
      'm'.repeat(257),
      'bad\0id',
      'bad\nid',
    ]) {
      expect(
        parseModelConfigurationPatch({ key: SAMPLE_KEY, modelId: bad }),
      ).toMatchObject({ ok: false, code: 'invalid_model_id' });
    }
  });
});

describe('planModelConfigurationPatch modelId editing and migrations', () => {
  let home: string;
  let workspace: string;
  let prevHome: string | undefined;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-model-id-home-'));
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-model-id-ws-'));
    prevHome = process.env['QWEN_HOME'];
    process.env['QWEN_HOME'] = home;
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env['QWEN_HOME'];
    else process.env['QWEN_HOME'] = prevHome;
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  function writeUser(settings: Record<string, unknown>) {
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(
      path.join(home, 'settings.json'),
      JSON.stringify({ $version: 4, ...settings }, null, 2),
    );
  }

  function writeWorkspace(settings: Record<string, unknown>) {
    fs.mkdirSync(path.join(workspace, '.qwen'), { recursive: true });
    fs.writeFileSync(
      path.join(workspace, '.qwen', 'settings.json'),
      JSON.stringify({ $version: 4, ...settings }, null, 2),
    );
  }

  function readUser() {
    return JSON.parse(
      fs.readFileSync(path.join(home, 'settings.json'), 'utf8'),
    );
  }

  function readWorkspace() {
    return JSON.parse(
      fs.readFileSync(path.join(workspace, '.qwen', 'settings.json'), 'utf8'),
    );
  }

  function load(workspaceTrusted = true) {
    return loadSettings(workspace, {
      skipLoadEnvironment: true,
      workspaceTrusted,
    });
  }

  it('rejects changing modelId on qwen-subscription entries', () => {
    writeUser({
      modelProviders: {
        'qwen-subscription': [{ id: 'qwen-image-3.0', imageOnly: true }],
      },
    });
    const loaded = load();
    const key = listModelConfigurations(loaded)[0]!.key;
    expect(
      planModelConfigurationPatch(loaded, key, { modelId: 'renamed-sub' }),
    ).toMatchObject({ ok: false, status: 400, code: 'invalid_model_id' });
  });

  it('rejects renaming modelId into an existing duplicate route with 409', () => {
    const baseUrl = 'https://api.example/v1';
    writeUser({
      modelProviders: {
        openai: [
          { id: 'model-a', baseUrl },
          { id: 'model-b', baseUrl },
        ],
      },
    });
    const loaded = load();
    const first = listModelConfigurations(loaded).find(
      (c) => c.modelId === 'model-a',
    )!;
    expect(
      planModelConfigurationPatch(loaded, first.key, { modelId: 'model-b' }),
    ).toMatchObject({ ok: false, status: 409, code: 'duplicate_model_route' });
  });

  it('atomically renames modelId, name, and baseUrl while migrating all references', () => {
    const oldUrl = 'https://old.example/v1';
    const newUrl = 'https://new.example/v1';
    const oldPrefKey = getModelPreferenceKey('openai', 'old-model', oldUrl);
    const newPrefKey = getModelPreferenceKey('openai', 'new-model', newUrl);

    writeUser({
      security: { auth: { selectedType: 'openai' } },
      model: {
        name: 'old-model',
        baseUrl: oldUrl,
        preferences: {
          [oldPrefKey]: { contextWindow: 64000 },
        },
      },
      fastModel: `openai:old-model\0${oldUrl}`,
      compactionModel: 'openai:old-model',
      visionModel: 'old-model',
      advisorModel: 'inherit',
      voiceModel: 'fast',
      modelFallbacks: 'old-model, backup-a, new-model',
      modelProviders: {
        openai: [
          {
            id: 'old-model',
            name: 'Old Display',
            baseUrl: oldUrl,
            envKey: 'OPENAI_API_KEY',
            customHeaders: { 'X-Keep': '${KEEP_TOKEN}' },
          },
          { id: 'backup-a', baseUrl: 'https://backup.example/v1' },
        ],
      },
    });

    const beforeLoaded = load();
    const oldChannel = computeSessionModelPolicyChannel(
      {
        authType: AuthType.USE_OPENAI,
        id: 'old-model',
        baseUrl: oldUrl,
        envKey: 'OPENAI_API_KEY',
      },
      { merged: beforeLoaded.user.settings },
    );
    writeUser({
      ...readUser(),
      serve: {
        newSessionModel: oldChannel,
        subSessionModel: oldChannel,
      },
    });

    const loaded = load();
    const key = listModelConfigurations(loaded).find(
      (c) => c.modelId === 'old-model',
    )!.key;
    const plan = planModelConfigurationPatch(loaded, key, {
      modelId: 'new-model',
      name: 'New Display',
      baseUrl: newUrl,
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.nextKey).not.toBe(key);

    loaded.setValues(plan.writes);
    const saved = readUser();
    const newChannel = computeSessionModelPolicyChannel(
      {
        authType: AuthType.USE_OPENAI,
        id: 'new-model',
        baseUrl: newUrl,
        envKey: 'OPENAI_API_KEY',
      },
      { merged: load().user.settings },
    );

    expect(saved.modelProviders.openai[0]).toMatchObject({
      id: 'new-model',
      name: 'New Display',
      baseUrl: newUrl,
      envKey: 'OPENAI_API_KEY',
      customHeaders: { 'X-Keep': '${KEEP_TOKEN}' },
    });
    expect(saved.model.name).toBe('new-model');
    expect(saved.model.baseUrl).toBe(newUrl);
    expect(saved.model.preferences[oldPrefKey]).toBeUndefined();
    expect(saved.model.preferences[newPrefKey]).toEqual({
      contextWindow: 64000,
    });
    expect(saved.fastModel).toBe(`openai:new-model\0${newUrl}`);
    expect(saved.compactionModel).toBe('openai:new-model');
    expect(saved.visionModel).toBe('new-model');
    expect(saved.advisorModel).toBe('inherit');
    expect(saved.voiceModel).toBe('fast');
    expect(saved.modelFallbacks).toBe('new-model, backup-a');
    expect(saved.serve.newSessionModel).toBe(newChannel);
    expect(saved.serve.subSessionModel).toBe(newChannel);
  });

  it('updates active model.name when model.baseUrl is unpinned and no sibling shares the old ID', () => {
    writeUser({
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'deepseek-chat' },
      modelProviders: {
        openai: [
          {
            id: 'deepseek-chat',
            baseUrl: 'https://api.deepseek.com/v1',
          },
        ],
      },
    });
    const loaded = load();
    const key = listModelConfigurations(loaded)[0]!.key;
    const plan = planModelConfigurationPatch(loaded, key, {
      modelId: 'deepseek-reasoner',
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    loaded.setValues(plan.writes);

    const saved = readUser();
    expect(saved.model.name).toBe('deepseek-reasoner');
    expect(saved.model.baseUrl).toBeUndefined();
  });

  it('does not rewrite unpinned or bare references when another sibling retains the old modelId', () => {
    writeUser({
      fastModel: 'openai:shared',
      visionModel: 'shared',
      compactionModel: 'openai:shared\0https://a.example/v1',
      modelFallbacks: 'shared, backup',
      modelProviders: {
        openai: [
          { id: 'shared', baseUrl: 'https://a.example/v1' },
          { id: 'shared', baseUrl: 'https://b.example/v1' },
        ],
      },
    });
    const loaded = load();
    const first = listModelConfigurations(loaded).find(
      (c) => c.baseUrl === 'https://a.example/v1',
    )!;
    const plan = planModelConfigurationPatch(loaded, first.key, {
      modelId: 'renamed-a',
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    loaded.setValues(plan.writes);

    const saved = readUser();
    expect(saved.compactionModel).toBe(
      'openai:renamed-a\0https://a.example/v1',
    );
    expect(saved.fastModel).toBe('openai:shared');
    expect(saved.visionModel).toBe('shared');
    expect(saved.modelFallbacks).toBe('shared, backup');
  });

  it('isolates workspace-owned modelId renames from User scope and pins inherited workspace selection locally', () => {
    const oldUrl = 'https://ws.example/v1';
    writeUser({
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'ws-model', baseUrl: oldUrl },
      fastModel: 'openai:ws-model',
      modelFallbacks: 'ws-model',
      modelProviders: {
        openai: [{ id: 'ws-model', baseUrl: oldUrl }],
      },
    });
    writeWorkspace({
      fastModel: 'openai:ws-model',
      modelProviders: {
        openai: [{ id: 'ws-model', baseUrl: oldUrl }],
      },
    });

    const loaded = load();
    const wsConfig = listModelConfigurations(loaded).find(
      (c) => c.scope === 'workspace',
    )!;
    const plan = planModelConfigurationPatch(loaded, wsConfig.key, {
      modelId: 'ws-model-v2',
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.writes.every((w) => w.scope === SettingScope.Workspace)).toBe(
      true,
    );

    loaded.setValues(plan.writes);
    expect(readUser().model.name).toBe('ws-model');
    expect(readUser().fastModel).toBe('openai:ws-model');
    expect(readUser().modelFallbacks).toBe('ws-model');
    expect(readWorkspace().model.name).toBe('ws-model-v2');
    expect(readWorkspace().fastModel).toBe('openai:ws-model-v2');
  });

  it('migrates serve.newSessionModel when envKey changes on a selectable model', () => {
    const baseUrl = 'https://api.example/v1';
    writeUser({
      modelProviders: {
        openai: [{ id: 'gpt-4o', baseUrl, envKey: 'OLD_KEY' }],
      },
    });
    const oldChannel = computeSessionModelPolicyChannel(
      {
        authType: AuthType.USE_OPENAI,
        id: 'gpt-4o',
        baseUrl,
        envKey: 'OLD_KEY',
      },
      { merged: load().user.settings },
    );
    writeUser({
      ...readUser(),
      serve: { newSessionModel: oldChannel, subSessionModel: 'default' },
    });

    const loaded = load();
    const key = listModelConfigurations(loaded)[0]!.key;
    const plan = planModelConfigurationPatch(loaded, key, {
      envKey: 'NEW_KEY',
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    loaded.setValues(plan.writes);

    const newChannel = computeSessionModelPolicyChannel(
      {
        authType: AuthType.USE_OPENAI,
        id: 'gpt-4o',
        baseUrl,
        envKey: 'NEW_KEY',
      },
      { merged: load().user.settings },
    );
    expect(readUser().serve.newSessionModel).toBe(newChannel);
    expect(readUser().serve.subSessionModel).toBe('default');
  });

  it('never writes model.name into an untrusted workspace scope', () => {
    const oldUrl = 'https://old.example/v1';
    writeUser({
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'gpt-4o', baseUrl: oldUrl },
      modelProviders: { openai: [{ id: 'gpt-4o', baseUrl: oldUrl }] },
    });
    writeWorkspace({ model: { name: 'gpt-4o', baseUrl: oldUrl } });

    const loaded = load(false);
    const key = listModelConfigurations(loaded)[0]!.key;
    const plan = planModelConfigurationPatch(loaded, key, {
      modelId: 'gpt-4.1',
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.writes.every((w) => w.scope === SettingScope.User)).toBe(true);
  });

  it('migrates User model.name even when workspace overrides security.auth.selectedType', () => {
    const oldUrl = 'https://old.example/v1';
    writeUser({
      model: { name: 'gpt-4o', baseUrl: oldUrl },
      modelProviders: { openai: [{ id: 'gpt-4o', baseUrl: oldUrl }] },
    });
    writeWorkspace({
      security: { auth: { selectedType: 'anthropic' } },
    });

    const loaded = load();
    const key = listModelConfigurations(loaded)[0]!.key;
    const plan = planModelConfigurationPatch(loaded, key, {
      modelId: 'gpt-4.1',
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    loaded.setValues(plan.writes);
    expect(readUser().model.name).toBe('gpt-4.1');
    expect(readWorkspace().model).toBeUndefined();
  });
});
