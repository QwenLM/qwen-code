/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_OPENAI_BASE_URL } from '@qwen-code/qwen-code-core/core/openaiContentGenerator/constants.js';
import { getModelPreferenceKey } from '@qwen-code/qwen-code-core/models/model-preferences.js';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import {
  loadSettings,
  readSettingsSnapshot,
  SettingScope,
} from '@qwen-code/settings/config/settings.js';
import { listModelConfigurations } from './model-configuration.js';
import {
  parseModelConfigurationPatch,
  planModelConfigurationPatch,
} from './model-configuration-edit.js';
import {
  computeSessionModelPolicyChannel,
  policyOptions,
} from './session-model-policy.js';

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
      '__proto__',
      'constructor',
      'prototype',
    ]) {
      expect(
        parseModelConfigurationPatch({ key: SAMPLE_KEY, modelId: bad }),
      ).toMatchObject({ ok: false, code: 'invalid_model_id' });
    }
  });

  it('accepts a modelId exactly at the 256-character limit', () => {
    const id = 'm'.repeat(256);
    expect(
      parseModelConfigurationPatch({ key: SAMPLE_KEY, modelId: id }),
    ).toEqual({
      ok: true,
      key: SAMPLE_KEY,
      patch: { modelId: id },
    });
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

  function policyChannel(
    loaded: ReturnType<typeof load>,
    labelPrefix: string,
  ): string {
    const option = policyOptions(loaded, 'serve.newSessionModel', {}).find(
      (o) => o.label.startsWith(labelPrefix),
    );
    expect(option).toBeDefined();
    return option!.value;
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
    const oldChannel = policyChannel(beforeLoaded, 'Old Display · openai · ');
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
    const newChannel = policyChannel(load(), 'New Display · openai · ');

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
      serve: { newSessionModel: 'user-policy-must-stay' },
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
    const wsOldChannel = policyChannel(load(), 'ws-model · openai · ');
    writeWorkspace({
      ...readWorkspace(),
      serve: { newSessionModel: wsOldChannel },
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
    expect(readUser().serve.newSessionModel).toBe('user-policy-must-stay');
    expect(readWorkspace().model.name).toBe('ws-model-v2');
    expect(readWorkspace().fastModel).toBe('openai:ws-model-v2');
    expect(readWorkspace().serve.newSessionModel).toBe(
      policyChannel(load(), 'ws-model-v2 · openai · '),
    );
  });

  it('migrates serve.newSessionModel when envKey changes on a selectable model', () => {
    const baseUrl = 'https://api.example/v1';
    writeUser({
      modelProviders: {
        openai: [{ id: 'gpt-4o', baseUrl, envKey: 'OLD_KEY' }],
      },
    });
    const oldChannel = policyChannel(load(), 'gpt-4o · openai · ');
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

    const newChannel = policyChannel(load(), 'gpt-4o · openai · ');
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

  it('migrates User session policy hashes using merged workspace auth overrides', () => {
    writeUser({
      security: {
        auth: {
          selectedType: 'openai',
          baseUrl: 'https://user-auth.example.com/v1',
        },
      },
      modelProviders: {
        openai: [{ id: 'gpt-no-url', name: 'Gpt No Url' }],
      },
      serve: { newSessionModel: 'placeholder' },
    });
    writeWorkspace({
      security: {
        auth: { baseUrl: 'https://ws-auth.example.com/v1' },
      },
    });

    const before = load();
    const storedOption = policyOptions(before, 'serve.newSessionModel', {})
      .filter((o) => o.label.startsWith('Gpt No Url · openai · '))
      .at(0);
    expect(storedOption).toBeDefined();
    const stored = storedOption!.value;
    writeUser({ ...readUser(), serve: { newSessionModel: stored } });

    const loaded = load();
    const key = listModelConfigurations(loaded)[0]!.key;
    const plan = planModelConfigurationPatch(loaded, key, {
      modelId: 'gpt-renamed',
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.writes).toContainEqual({
      scope: SettingScope.User,
      key: 'serve.newSessionModel',
      value: expect.any(String),
    });
    loaded.setValues(plan.writes);

    const saved = readUser();
    const after = load();
    const expectedNewOption = policyOptions(after, 'serve.newSessionModel', {})
      .filter((o) => o.label.startsWith('Gpt No Url · openai · '))
      .at(0);
    expect(expectedNewOption).toBeDefined();
    expect(saved.serve.newSessionModel).toBe(expectedNewOption!.value);
    expect(saved.serve.newSessionModel).not.toBe(stored);
  });

  it('does not migrate session policies or fallbacks to a model edited into fast-only purpose', () => {
    writeUser({
      security: { auth: { selectedType: 'openai' } },
      modelFallbacks: 'chat-model',
      modelProviders: {
        openai: [
          {
            id: 'chat-model',
            name: 'Chat Model',
            baseUrl: 'https://gw.example.com/v1',
          },
        ],
      },
    });
    const before = load();
    const storedOption = policyOptions(before, 'serve.newSessionModel', {})
      .filter((o) => o.label.startsWith('Chat Model · openai · '))
      .at(0);
    expect(storedOption).toBeDefined();
    const stored = storedOption!.value;
    writeUser({
      ...readUser(),
      serve: { newSessionModel: stored, subSessionModel: stored },
    });

    const loaded = load();
    const key = listModelConfigurations(loaded)[0]!.key;
    const plan = planModelConfigurationPatch(loaded, key, {
      modelId: 'fast-model',
      purpose: 'fast',
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.writes.some((w) => w.key === 'serve.newSessionModel')).toBe(
      false,
    );
    expect(plan.writes.some((w) => w.key === 'serve.subSessionModel')).toBe(
      false,
    );
    expect(plan.writes.some((w) => w.key === 'modelFallbacks')).toBe(false);
  });

  it('renames modelId and switches wireApi while migrating selectors and session policy', () => {
    const baseUrl = 'https://gw.example.com/v1';
    writeUser({
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'gpt-chat', baseUrl },
      fastModel: `openai:gpt-chat\0${baseUrl}`,
      compactionModel: 'openai:gpt-chat',
      modelProviders: {
        openai: [
          {
            id: 'gpt-chat',
            name: 'Gpt Chat',
            baseUrl,
            envKey: 'OPENAI_API_KEY',
          },
        ],
      },
    });
    const oldChannel = policyChannel(load(), 'Gpt Chat · openai · ');
    writeUser({ ...readUser(), serve: { newSessionModel: oldChannel } });

    const loaded = load();
    const key = listModelConfigurations(loaded)[0]!.key;
    const plan = planModelConfigurationPatch(loaded, key, {
      modelId: 'gpt-resp',
      wireApi: 'responses',
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    loaded.setValues(plan.writes);

    const saved = readUser();
    expect(saved.modelProviders.openai[0]).toMatchObject({
      id: 'gpt-resp',
      wireApi: 'responses',
    });
    expect(saved.model.name).toBe('gpt-resp');
    expect(saved.fastModel).toBe(`openai-responses:gpt-resp\0${baseUrl}`);
    expect(saved.compactionModel).toBe('openai-responses:gpt-resp');
    expect(saved.serve.newSessionModel).toBe(
      policyChannel(load(), 'Gpt Chat · openai-responses · '),
    );
    expect(saved.serve.newSessionModel).not.toBe(oldChannel);
  });

  it('renames modelId and clears baseUrl while migrating pinned active selection and advisor', () => {
    const oldUrl = 'https://old.example.com/v1';
    writeUser({
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'gpt-pinned', baseUrl: oldUrl },
      advisorModel: `openai:gpt-pinned\0${oldUrl}`,
      modelProviders: {
        openai: [{ id: 'gpt-pinned', baseUrl: oldUrl }],
      },
    });
    const loaded = load();
    const key = listModelConfigurations(loaded)[0]!.key;
    const plan = planModelConfigurationPatch(loaded, key, {
      modelId: 'gpt-default',
      baseUrl: null,
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    loaded.setValues(plan.writes);

    const saved = readUser();
    expect(saved.modelProviders.openai[0].id).toBe('gpt-default');
    expect(saved.modelProviders.openai[0].baseUrl).toBeUndefined();
    expect(saved.model.name).toBe('gpt-default');
    expect(saved.model.baseUrl).toBe('');
    expect(saved.advisorModel).toBe('openai:gpt-default\0');
    expect(saved.advisorModel).toBe(
      listModelConfigurations(load())[0]!.advisorModel,
    );
  });

  it('vetoes workspace selection migration when System scope declares an incompatible selectedType', () => {
    const oldUrl = 'https://old.example/v1';
    const systemPath = path.join(home, 'system-settings.json');
    fs.writeFileSync(
      systemPath,
      JSON.stringify(
        {
          $version: 4,
          security: { auth: { selectedType: 'anthropic' } },
        },
        null,
        2,
      ),
    );
    writeUser({
      model: { name: 'gpt-sys', baseUrl: oldUrl },
      modelProviders: { openai: [{ id: 'gpt-sys', baseUrl: oldUrl }] },
    });
    writeWorkspace({ model: { name: 'gpt-sys', baseUrl: oldUrl } });

    const loaded = readSettingsSnapshot(workspace, {
      environment: {
        HOME: home,
        QWEN_HOME: home,
        QWEN_CODE_SYSTEM_SETTINGS_PATH: systemPath,
      },
      workspaceTrusted: true,
    });
    expect(loaded.merged.security?.auth?.selectedType).toBe('anthropic');
    const key = listModelConfigurations(loaded)[0]!.key;
    const plan = planModelConfigurationPatch(loaded, key, {
      modelId: 'gpt-sys-renamed',
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.writes).toContainEqual({
      scope: SettingScope.User,
      key: 'model.name',
      value: 'gpt-sys-renamed',
    });
    expect(
      plan.writes.some(
        (w) =>
          w.scope === SettingScope.Workspace &&
          (w.key === 'model.name' || w.key === 'model.baseUrl'),
      ),
    ).toBe(false);
  });

  it('rejects modelId values that do not round-trip as bare selectors or contain commas', () => {
    for (const bad of [
      'fast',
      'inherit',
      'openai:gpt-4o',
      'anthropic:claude',
      'gpt-4,mini',
    ]) {
      expect(
        parseModelConfigurationPatch({ key: SAMPLE_KEY, modelId: bad }),
      ).toMatchObject({ ok: false, code: 'invalid_model_id' });
    }
    for (const good of ['gpt-4o:online', 'openrouter/qwen3-coder:free']) {
      expect(
        parseModelConfigurationPatch({ key: SAMPLE_KEY, modelId: good }),
      ).toMatchObject({ ok: true });
    }
  });

  it('migrates endpoint-pinned aux selectors that use the effective default endpoint', () => {
    writeUser({
      fastModel: `openai:gpt-4o\0${DEFAULT_OPENAI_BASE_URL}`,
      visionModel: `openai:gpt-4o\0${DEFAULT_OPENAI_BASE_URL}`,
      modelProviders: { openai: [{ id: 'gpt-4o' }] },
    });
    const loaded = load();
    const key = listModelConfigurations(loaded)[0]!.key;
    const plan = planModelConfigurationPatch(loaded, key, {
      modelId: 'gpt-4.1',
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    loaded.setValues(plan.writes);
    const saved = readUser();
    expect(saved.fastModel).toBe(`openai:gpt-4.1\0${DEFAULT_OPENAI_BASE_URL}`);
    expect(saved.visionModel).toBe(
      `openai:gpt-4.1\0${DEFAULT_OPENAI_BASE_URL}`,
    );
  });

  it('migrates aux selectors when a rename is combined with a purpose change', () => {
    writeUser({
      fastModel: 'openai:old-model',
      modelProviders: {
        openai: [{ id: 'old-model', baseUrl: 'https://gw.example/v1' }],
      },
    });
    const loaded = load();
    const key = listModelConfigurations(loaded)[0]!.key;
    const plan = planModelConfigurationPatch(loaded, key, {
      modelId: 'new-model',
      purpose: 'fast',
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    loaded.setValues(plan.writes);
    expect(readUser().fastModel).toBe('openai:new-model');
  });

  it('pins aux selectors when renaming onto an id a sibling uses at another endpoint', () => {
    writeUser({
      visionModel: 'openai:src',
      modelProviders: {
        openai: [
          { id: 'src', baseUrl: 'https://a.example/v1' },
          { id: 'target', baseUrl: 'https://b.example/v1' },
        ],
      },
    });
    const loaded = load();
    const key = listModelConfigurations(loaded).find(
      (c) => c.modelId === 'src',
    )!.key;
    const plan = planModelConfigurationPatch(loaded, key, {
      modelId: 'target',
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    loaded.setValues(plan.writes);
    expect(readUser().visionModel).toBe('openai:target\0https://a.example/v1');
  });

  it('migrates other model-id reference stores on rename', () => {
    writeUser({
      batch: { model: 'old-model' },
      tools: { webSearch: { model: 'old-model' } },
      agents: {
        builtin: { exploreModel: 'old-model' },
        maxParallelAgentsByModel: { 'old-model': 2 },
      },
      modelPricing: { 'old-model': { input: 1, output: 2 } },
      experimental: { liveVoice: { model: 'old-model' } },
      modelProviders: {
        openai: [{ id: 'old-model', baseUrl: 'https://gw.example/v1' }],
      },
    });
    const loaded = load();
    const key = listModelConfigurations(loaded)[0]!.key;
    const plan = planModelConfigurationPatch(loaded, key, {
      modelId: 'new-model',
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    loaded.setValues(plan.writes);
    const saved = readUser();
    expect(saved.batch.model).toBe('new-model');
    expect(saved.tools.webSearch.model).toBe('new-model');
    expect(saved.agents.builtin.exploreModel).toBe('new-model');
    expect(saved.agents.maxParallelAgentsByModel).toEqual({ 'new-model': 2 });
    expect(saved.modelPricing).toEqual({
      'new-model': { input: 1, output: 2 },
    });
    expect(saved.experimental.liveVoice.model).toBe('old-model');
  });

  it('does not delete a User preference when a workspace shadows the provider', () => {
    const oldUrl = 'https://gw.example/v1';
    const prefKey = getModelPreferenceKey('openai', 'shared', oldUrl);
    writeUser({
      model: { preferences: { [prefKey]: { contextWindowSize: 12345 } } },
      modelProviders: { openai: [{ id: 'shared', baseUrl: oldUrl }] },
    });
    writeWorkspace({
      modelProviders: { openai: [{ id: 'shared', baseUrl: oldUrl }] },
    });
    const loaded = load();
    const wsKey = listModelConfigurations(loaded).find(
      (c) => c.scope === 'workspace',
    )!.key;
    const plan = planModelConfigurationPatch(loaded, wsKey, {
      modelId: 'shared-v2',
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    loaded.setValues(plan.writes);
    expect(readUser().model.preferences[prefKey]).toEqual({
      contextWindowSize: 12345,
    });
  });

  it('migrates a workspace endpoint-pinned selection that inherits the user model name', () => {
    const oldUrl = 'https://gw.example/v1';
    writeUser({
      model: { name: 'old-model', baseUrl: oldUrl },
      modelProviders: { openai: [{ id: 'old-model', baseUrl: oldUrl }] },
    });
    writeWorkspace({ model: { baseUrl: oldUrl } });
    const loaded = load();
    const key = listModelConfigurations(loaded).find(
      (c) => c.scope === 'user',
    )!.key;
    const plan = planModelConfigurationPatch(loaded, key, {
      modelId: 'new-model',
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    loaded.setValues(plan.writes);
    expect(readUser().model.name).toBe('new-model');
    expect(readWorkspace().model.name).toBe('new-model');
    expect(readWorkspace().model.baseUrl).toBe(oldUrl);
  });

  it('migrates the active selection whose baseUrl is the effective default endpoint', () => {
    writeUser({
      model: { name: 'gpt-4o', baseUrl: DEFAULT_OPENAI_BASE_URL },
      modelProviders: { openai: [{ id: 'gpt-4o' }] },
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
  });

  it('pins model.baseUrl when renaming onto an id a sibling uses at another endpoint', () => {
    writeUser({
      model: { name: 'src', baseUrl: 'https://a.example/v1' },
      modelProviders: {
        openai: [
          { id: 'src', baseUrl: 'https://a.example/v1' },
          { id: 'target', baseUrl: 'https://b.example/v1' },
        ],
      },
    });
    const loaded = load();
    const key = listModelConfigurations(loaded).find(
      (c) => c.modelId === 'src',
    )!.key;
    const plan = planModelConfigurationPatch(loaded, key, {
      modelId: 'target',
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    loaded.setValues(plan.writes);
    const saved = readUser();
    expect(saved.model.name).toBe('target');
    expect(saved.model.baseUrl).toBe('https://a.example/v1');
  });

  it('leaves session policies unchanged when editing a subscription endpoint', () => {
    const subChannel = computeSessionModelPolicyChannel(
      {
        authType: AuthType.QWEN_SUBSCRIPTION,
        id: 'qwen3-coder',
        baseUrl: 'https://old.example/v1',
        envKey: 'OLD',
      },
      { merged: load().merged },
      {},
    );
    writeUser({
      serve: { newSessionModel: subChannel },
      modelProviders: {
        'qwen-subscription': [
          {
            id: 'qwen3-coder',
            baseUrl: 'https://old.example/v1',
            envKey: 'OLD',
          },
        ],
      },
    });
    const loaded = load();
    const key = listModelConfigurations(loaded).find(
      (c) => c.authType === 'qwen-subscription',
    )!.key;
    const plan = planModelConfigurationPatch(loaded, key, {
      baseUrl: 'https://new.example/v1',
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.writes.some((w) => w.key === 'serve.newSessionModel')).toBe(
      false,
    );
  });

  it('migrates auth-qualified and endpoint-pinned modelFallbacks items', () => {
    writeUser({
      modelFallbacks:
        'openai:old-model\0https://old.example/v1, openai:old-model, backup',
      modelProviders: {
        openai: [
          { id: 'old-model', baseUrl: 'https://old.example/v1' },
          { id: 'backup', baseUrl: 'https://backup.example/v1' },
        ],
      },
    });
    const loaded = load();
    const key = listModelConfigurations(loaded).find(
      (c) => c.modelId === 'old-model',
    )!.key;
    const plan = planModelConfigurationPatch(loaded, key, {
      modelId: 'new-model',
      baseUrl: 'https://new.example/v1',
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    loaded.setValues(plan.writes);
    expect(readUser().modelFallbacks).toBe(
      'openai:new-model\0https://new.example/v1, openai:new-model, backup',
    );
  });

  it('does not rewrite the selection when renaming a non-preferred OpenAI-family sibling', () => {
    const baseUrl = 'https://gw.example/v1';
    writeUser({
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'gpt', baseUrl },
      modelProviders: {
        openai: [{ id: 'gpt', baseUrl }],
        'openai-responses': [{ id: 'gpt', baseUrl }],
      },
    });
    const loaded = load();
    const key = listModelConfigurations(loaded).find(
      (c) => c.authType === 'openai-responses',
    )!.key;
    const plan = planModelConfigurationPatch(loaded, key, {
      modelId: 'gpt-resp',
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    loaded.setValues(plan.writes);
    expect(readUser().model.name).toBe('gpt');
  });

  it('migrates model.preferences for a modelId-only rename', () => {
    const baseUrl = 'https://gw.example/v1';
    const oldKey = getModelPreferenceKey('openai', 'old-model', baseUrl);
    const newKey = getModelPreferenceKey('openai', 'new-model', baseUrl);
    writeUser({
      model: { preferences: { [oldKey]: { contextWindowSize: 4096 } } },
      modelProviders: { openai: [{ id: 'old-model', baseUrl }] },
    });
    const loaded = load();
    const key = listModelConfigurations(loaded)[0]!.key;
    const plan = planModelConfigurationPatch(loaded, key, {
      modelId: 'new-model',
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    loaded.setValues(plan.writes);
    const prefs = readUser().model.preferences;
    expect(prefs[oldKey]).toBeUndefined();
    expect(prefs[newKey]).toEqual({ contextWindowSize: 4096 });
  });

  it('does not migrate serve policies or fallbacks for non-chat purpose models', () => {
    const purposeConfigs: Array<Record<string, unknown>> = [
      { imageOnly: true, supportsImageGeneration: true },
      {
        videoOnly: true,
        videoProtocol: 'dashscope-video',
        envKey: 'VIDEO_KEY',
      },
      { voiceOnly: true },
      { realtimeOnly: true },
    ];
    for (const flags of purposeConfigs) {
      writeUser({
        modelFallbacks: 'old-model',
        modelProviders: {
          openai: [
            { id: 'old-model', baseUrl: 'https://gw.example/v1', ...flags },
          ],
        },
      });
      const loaded = load();
      const key = listModelConfigurations(loaded)[0]!.key;
      const plan = planModelConfigurationPatch(loaded, key, {
        modelId: 'new-model',
      });
      expect(plan.ok).toBe(true);
      if (!plan.ok) continue;
      expect(plan.writes.some((w) => w.key === 'modelFallbacks')).toBe(false);
      expect(plan.writes.some((w) => w.key.startsWith('serve.'))).toBe(false);
    }
  });

  it('deduplicates modelFallbacks when the renamed id already appears', () => {
    writeUser({
      modelFallbacks: 'old-model, new-model, backup',
      modelProviders: {
        openai: [
          { id: 'old-model', baseUrl: 'https://gw.example/v1' },
          { id: 'backup', baseUrl: 'https://backup.example/v1' },
        ],
      },
    });
    const loaded = load();
    const key = listModelConfigurations(loaded).find(
      (c) => c.modelId === 'old-model',
    )!.key;
    const plan = planModelConfigurationPatch(loaded, key, {
      modelId: 'new-model',
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    loaded.setValues(plan.writes);
    expect(readUser().modelFallbacks).toBe('new-model, backup');
  });

  it('migrates both session policies on an envKey-only change', () => {
    const baseUrl = 'https://gw.example/v1';
    writeUser({
      modelProviders: {
        openai: [{ id: 'gpt-4o', baseUrl, envKey: 'OLD_KEY' }],
      },
    });
    const oldChannel = policyChannel(load(), 'gpt-4o · openai · ');
    writeUser({
      ...readUser(),
      serve: { newSessionModel: oldChannel, subSessionModel: oldChannel },
    });
    const loaded = load();
    const key = listModelConfigurations(loaded)[0]!.key;
    const plan = planModelConfigurationPatch(loaded, key, {
      envKey: 'NEW_KEY',
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    loaded.setValues(plan.writes);
    const newChannel = policyChannel(load(), 'gpt-4o · openai · ');
    const saved = readUser();
    expect(saved.serve.newSessionModel).toBe(newChannel);
    expect(saved.serve.subSessionModel).toBe(newChannel);
    expect(newChannel).not.toBe(oldChannel);
  });

  it('does not migrate workspace serve policies when the workspace is untrusted', () => {
    const baseUrl = 'https://gw.example/v1';
    writeUser({
      modelProviders: { openai: [{ id: 'gpt-4o', baseUrl }] },
    });
    const oldChannel = policyChannel(load(), 'gpt-4o · openai · ');
    writeWorkspace({ serve: { newSessionModel: oldChannel } });
    const loaded = load(false);
    const key = listModelConfigurations(loaded)[0]!.key;
    const plan = planModelConfigurationPatch(loaded, key, {
      modelId: 'gpt-4.1',
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(
      plan.writes.some(
        (w) => w.scope === SettingScope.Workspace && w.key.startsWith('serve.'),
      ),
    ).toBe(false);
  });

  it('migrates a workspace baseUrl-only selection inherited from an unchanged user selection', () => {
    const oldUrl = 'https://gw.example/v1';
    const newUrl = 'https://new.example/v1';
    writeUser({
      model: { name: 'ws-model', baseUrl: oldUrl },
      modelProviders: { openai: [{ id: 'ws-model', baseUrl: oldUrl }] },
    });
    writeWorkspace({
      modelProviders: { openai: [{ id: 'ws-model', baseUrl: oldUrl }] },
    });
    const loaded = load();
    const wsKey = listModelConfigurations(loaded).find(
      (c) => c.scope === 'workspace',
    )!.key;
    const plan = planModelConfigurationPatch(loaded, wsKey, {
      baseUrl: newUrl,
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    loaded.setValues(plan.writes);
    expect(readWorkspace().model.baseUrl).toBe(newUrl);
  });

  it('migrates a workspace-declared model.name on a user-scope rename', () => {
    const oldUrl = 'https://gw.example/v1';
    writeUser({
      model: { name: 'gpt-4o', baseUrl: oldUrl },
      modelProviders: { openai: [{ id: 'gpt-4o', baseUrl: oldUrl }] },
    });
    writeWorkspace({ model: { name: 'gpt-4o', baseUrl: oldUrl } });
    const loaded = load();
    const key = listModelConfigurations(loaded).find(
      (c) => c.scope === 'user',
    )!.key;
    const plan = planModelConfigurationPatch(loaded, key, {
      modelId: 'gpt-4.1',
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.writes).toContainEqual({
      scope: SettingScope.Workspace,
      key: 'model.name',
      value: 'gpt-4.1',
    });
  });

  it('does not write a workspace model.name on a baseUrl-only edit when the workspace inherits the name', () => {
    const oldUrl = 'https://gw.example/v1';
    writeUser({
      model: { name: 'gpt-4o', baseUrl: oldUrl },
      modelProviders: { openai: [{ id: 'gpt-4o', baseUrl: oldUrl }] },
    });
    writeWorkspace({ model: { baseUrl: oldUrl } });
    const loaded = load();
    const key = listModelConfigurations(loaded).find(
      (c) => c.scope === 'user',
    )!.key;
    const plan = planModelConfigurationPatch(loaded, key, {
      baseUrl: 'https://new.example/v1',
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(
      plan.writes.some(
        (w) => w.scope === SettingScope.Workspace && w.key === 'model.name',
      ),
    ).toBe(false);
  });

  it('does not rewrite a session policy still served by a same-channel sibling', () => {
    const baseUrl = 'https://gw.example/v1';
    writeUser({
      security: { auth: { selectedType: 'openai', baseUrl } },
      modelProviders: {
        openai: [{ id: 'gpt-4o', baseUrl }, { id: 'gpt-4o' }],
      },
    });
    const oldChannel = policyChannel(load(), 'gpt-4o · openai · ');
    writeUser({ ...readUser(), serve: { newSessionModel: oldChannel } });
    const loaded = load();
    const key = listModelConfigurations(loaded).find(
      (c) => c.modelId === 'gpt-4o' && c.baseUrl === baseUrl,
    )!.key;
    const plan = planModelConfigurationPatch(loaded, key, {
      modelId: 'gpt-4.1',
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.writes.some((w) => w.key === 'serve.newSessionModel')).toBe(
      false,
    );
  });

  it('migrates aux selectors on a wireApi-only switch without renaming', () => {
    const baseUrl = 'https://gw.example/v1';
    writeUser({
      fastModel: `openai:gpt-4o\0${baseUrl}`,
      compactionModel: 'openai:gpt-4o',
      model: { name: 'gpt-4o', baseUrl },
      modelProviders: { openai: [{ id: 'gpt-4o', baseUrl }] },
    });
    const loaded = load();
    const key = listModelConfigurations(loaded)[0]!.key;
    const plan = planModelConfigurationPatch(loaded, key, {
      wireApi: 'responses',
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    loaded.setValues(plan.writes);
    const saved = readUser();
    expect(saved.fastModel).toBe(`openai-responses:gpt-4o\0${baseUrl}`);
    expect(saved.compactionModel).toBe('openai-responses:gpt-4o');
    expect(saved.model.name).toBe('gpt-4o');
  });

  it('migrates model.name when selectedType is openai-responses but the entry is openai chat', () => {
    const baseUrl = 'https://gw.example/v1';
    writeUser({
      security: { auth: { selectedType: 'openai-responses' } },
      model: { name: 'gpt-4o', baseUrl },
      modelProviders: {
        openai: [{ id: 'gpt-4o', baseUrl, wireApi: 'chat-completions' }],
      },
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
  });

  it('does not copy the user endpoint into a name-only workspace on a user baseUrl edit', () => {
    const oldUrl = 'https://usr-gw.example/v1';
    writeUser({
      model: { name: 'gpt-4o', baseUrl: oldUrl },
      modelProviders: { openai: [{ id: 'gpt-4o', baseUrl: oldUrl }] },
    });
    writeWorkspace({ model: { name: 'gpt-4o' } });
    const loaded = load();
    const key = listModelConfigurations(loaded).find(
      (c) => c.scope === 'user',
    )!.key;
    const plan = planModelConfigurationPatch(loaded, key, {
      baseUrl: 'https://new-gw.example/v1',
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(
      plan.writes.some(
        (w) => w.scope === SettingScope.Workspace && w.key === 'model.baseUrl',
      ),
    ).toBe(false);
    loaded.setValues(plan.writes);
    expect(readWorkspace().model.baseUrl).toBeUndefined();
  });

  it('migrates selectors when a route change resends the unchanged purpose', () => {
    const oldUrl = 'https://old.example/v1';
    const newUrl = 'https://new.example/v1';
    writeUser({
      fastModel: `openai:gpt-chat\0${oldUrl}`,
      modelProviders: { openai: [{ id: 'gpt-chat', baseUrl: oldUrl }] },
    });
    const loaded = load();
    const key = listModelConfigurations(loaded)[0]!.key;
    const plan = planModelConfigurationPatch(loaded, key, {
      baseUrl: newUrl,
      purpose: 'chat',
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    loaded.setValues(plan.writes);
    expect(readUser().fastModel).toBe(`openai:gpt-chat\0${newUrl}`);
  });

  it('migrates the selection and registry-default aux pin under an auth override', () => {
    const gw = 'https://gw.example/v1';
    for (const persistedBaseUrl of [gw, DEFAULT_OPENAI_BASE_URL]) {
      writeUser({
        security: { auth: { selectedType: 'openai', baseUrl: gw } },
        model: { name: 'gpt-old', baseUrl: persistedBaseUrl },
        fastModel: `openai:gpt-old\0${DEFAULT_OPENAI_BASE_URL}`,
        modelProviders: {
          openai: [{ id: 'gpt-old', envKey: 'OPENAI_API_KEY' }],
        },
      });
      const loaded = load();
      const key = listModelConfigurations(loaded)[0]!.key;
      const plan = planModelConfigurationPatch(loaded, key, {
        modelId: 'gpt-new',
      });
      expect(plan.ok).toBe(true);
      if (!plan.ok) return;
      loaded.setValues(plan.writes);
      const saved = readUser();
      expect(saved.model).toMatchObject({
        name: 'gpt-new',
        baseUrl: persistedBaseUrl,
      });
      expect(saved.fastModel).toBe(
        `openai:gpt-new\0${DEFAULT_OPENAI_BASE_URL}`,
      );
    }
  });

  it('migrates an ambient-endpoint selection and registry-default aux pin under an env override', () => {
    const gw = 'https://env-gw.example/v1';
    writeUser({
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'gpt-old', baseUrl: gw },
      fastModel: `openai:gpt-old\0${DEFAULT_OPENAI_BASE_URL}`,
      modelProviders: {
        openai: [{ id: 'gpt-old', envKey: 'OPENAI_API_KEY' }],
      },
    });
    const loaded = load();
    const key = listModelConfigurations(loaded)[0]!.key;
    const plan = planModelConfigurationPatch(
      loaded,
      key,
      { modelId: 'gpt-new' },
      { env: { OPENAI_BASE_URL: gw } },
    );
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    loaded.setValues(plan.writes);
    const saved = readUser();
    expect(saved.model).toMatchObject({ name: 'gpt-new', baseUrl: gw });
    expect(saved.fastModel).toBe(`openai:gpt-new\0${DEFAULT_OPENAI_BASE_URL}`);
  });

  it('pins an unpinned reference to the registry default rather than an env override', () => {
    const gw = 'https://env-gw.example/v1';
    writeUser({
      security: { auth: { selectedType: 'openai' } },
      fastModel: 'openai:gpt-old',
      modelProviders: {
        openai: [
          { id: 'gpt-old', envKey: 'OPENAI_API_KEY' },
          { id: 'gpt-new', baseUrl: 'https://a.example/v1' },
        ],
      },
    });
    const loaded = load();
    const key = listModelConfigurations(loaded).find(
      (c) => c.modelId === 'gpt-old',
    )!.key;
    const plan = planModelConfigurationPatch(
      loaded,
      key,
      { modelId: 'gpt-new' },
      { env: { OPENAI_BASE_URL: gw } },
    );
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    loaded.setValues(plan.writes);
    expect(readUser().fastModel).toBe(
      `openai:gpt-new\0${DEFAULT_OPENAI_BASE_URL}`,
    );
  });

  it('writes runtime preference keys for non-OpenAI default endpoints on rename', () => {
    for (const [authType, id] of [
      ['anthropic', 'claude-old'],
      ['gemini', 'gem-old'],
      ['openai-responses', 'resp-old'],
    ] as const) {
      const oldKey = getModelPreferenceKey(authType, id, undefined);
      writeUser({
        security: { auth: { selectedType: authType } },
        model: {
          name: id,
          preferences: { [oldKey]: { contextWindow: 64000 } },
        },
        modelProviders: { [authType]: [{ id }] },
      });
      const loaded = load();
      const key = listModelConfigurations(loaded)[0]!.key;
      const plan = planModelConfigurationPatch(loaded, key, {
        modelId: `${id}-new`,
      });
      expect(plan.ok).toBe(true);
      if (!plan.ok) return;
      loaded.setValues(plan.writes);
      const prefs = readUser().model.preferences;
      expect(prefs[oldKey]).toBeUndefined();
      expect(
        prefs[getModelPreferenceKey(authType, `${id}-new`, undefined)],
      ).toEqual({ contextWindow: 64000 });
      expect(Object.keys(prefs)).toHaveLength(1);
    }
  });

  it('discovers a legacy vendor-default preference key under an auth baseUrl override', () => {
    const legacyKey = getModelPreferenceKey(
      'anthropic',
      'claude-old',
      'https://api.anthropic.com',
    );
    const gw = 'https://gw.example/v1';
    writeUser({
      security: { auth: { selectedType: 'anthropic', baseUrl: gw } },
      model: {
        name: 'claude-old',
        preferences: { [legacyKey]: { contextWindow: 32000 } },
      },
      modelProviders: { anthropic: [{ id: 'claude-old' }] },
    });
    const loaded = load();
    const key = listModelConfigurations(loaded)[0]!.key;
    const plan = planModelConfigurationPatch(loaded, key, {
      modelId: 'claude-new',
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    loaded.setValues(plan.writes);
    const prefs = readUser().model.preferences;
    expect(prefs[legacyKey]).toBeUndefined();
    expect(prefs[getModelPreferenceKey('anthropic', 'claude-new', gw)]).toEqual(
      { contextWindow: 32000 },
    );
  });

  it('cleans every stale preference key variant when migrating', () => {
    const gw = 'https://gw.example/v1';
    const runtimeKey = getModelPreferenceKey('anthropic', 'claude-old', gw);
    const legacyKey = getModelPreferenceKey(
      'anthropic',
      'claude-old',
      'https://api.anthropic.com',
    );
    const explicitKey = getModelPreferenceKey(
      'anthropic',
      'claude-old',
      undefined,
    );
    writeUser({
      security: { auth: { selectedType: 'anthropic', baseUrl: gw } },
      model: {
        name: 'claude-old',
        preferences: {
          [runtimeKey]: { contextWindow: 48000 },
          [legacyKey]: { contextWindow: 32000 },
          [explicitKey]: { contextWindow: 16000 },
        },
      },
      modelProviders: { anthropic: [{ id: 'claude-old' }] },
    });
    const loaded = load();
    const key = listModelConfigurations(loaded)[0]!.key;
    const plan = planModelConfigurationPatch(loaded, key, {
      modelId: 'claude-new',
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    loaded.setValues(plan.writes);
    const prefs = readUser().model.preferences;
    expect(Object.keys(prefs)).toEqual([
      getModelPreferenceKey('anthropic', 'claude-new', gw),
    ]);
    expect(prefs[getModelPreferenceKey('anthropic', 'claude-new', gw)]).toEqual(
      { contextWindow: 48000 },
    );
  });

  it('does not steal a sibling preference key that matches a legacy vendor default', () => {
    const siblingKey = getModelPreferenceKey(
      'anthropic',
      'claude-x',
      'https://api.anthropic.com',
    );
    writeUser({
      security: { auth: { selectedType: 'anthropic' } },
      model: { preferences: { [siblingKey]: { contextWindow: 96000 } } },
      modelProviders: {
        anthropic: [
          { id: 'claude-x' },
          { id: 'claude-x', baseUrl: 'https://api.anthropic.com' },
        ],
      },
    });
    const loaded = load();
    const key = listModelConfigurations(loaded).find(
      (c) =>
        c.authType === 'anthropic' && c.modelId === 'claude-x' && !c.baseUrl,
    )!.key;
    const plan = planModelConfigurationPatch(loaded, key, {
      modelId: 'claude-y',
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.writes.some((w) => w.key === 'model.preferences')).toBe(false);
  });

  it('keeps a default-endpoint preference served by an explicit default-URL sibling', () => {
    const prefKey = getModelPreferenceKey(
      'openai',
      'gpt-4o',
      DEFAULT_OPENAI_BASE_URL,
    );
    writeUser({
      model: { preferences: { [prefKey]: { contextWindow: 48000 } } },
      modelProviders: {
        openai: [
          { id: 'gpt-4o' },
          { id: 'gpt-4o', baseUrl: DEFAULT_OPENAI_BASE_URL },
        ],
      },
    });
    const loaded = load();
    const key = listModelConfigurations(loaded).find(
      (c) => c.modelId === 'gpt-4o' && !c.baseUrl,
    )!.key;
    const plan = planModelConfigurationPatch(loaded, key, {
      modelId: 'gpt-4.1',
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.writes.some((w) => w.key === 'model.preferences')).toBe(false);
  });

  it('updates webSearch and explore protocol prefixes on a wireApi switch', () => {
    const baseUrl = 'https://gw.example/v1';
    writeUser({
      tools: { webSearch: { model: 'openai:gpt-4o' } },
      agents: { builtin: { exploreModel: 'openai:gpt-4o' } },
      modelProviders: { openai: [{ id: 'gpt-4o', baseUrl }] },
    });
    const loaded = load();
    const key = listModelConfigurations(loaded)[0]!.key;
    const plan = planModelConfigurationPatch(loaded, key, {
      wireApi: 'responses',
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    loaded.setValues(plan.writes);
    const saved = readUser();
    expect(saved.tools.webSearch.model).toBe('openai-responses:gpt-4o');
    expect(saved.agents.builtin.exploreModel).toBe('openai-responses:gpt-4o');
  });

  it('migrates protocol-qualified selectors when another protocol keeps the old id', () => {
    writeUser({
      providerProtocol: { alt: 'anthropic' },
      tools: { webSearch: { model: 'openai:shared' } },
      agents: { builtin: { exploreModel: 'openai:shared' } },
      modelProviders: {
        openai: [{ id: 'shared', baseUrl: 'https://a.example/v1' }],
        alt: [{ id: 'shared', baseUrl: 'https://b.example/v1' }],
      },
    });
    const loaded = load();
    const key = listModelConfigurations(loaded).find(
      (c) => c.authType === 'openai' && c.modelId === 'shared',
    )!.key;
    const plan = planModelConfigurationPatch(loaded, key, {
      modelId: 'shared-v2',
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    loaded.setValues(plan.writes);
    const saved = readUser();
    expect(saved.tools.webSearch.model).toBe('openai:shared-v2');
    expect(saved.agents.builtin.exploreModel).toBe('openai:shared-v2');
  });

  it('migrates model grades, recall side-query model, and prompt hook models on rename', () => {
    writeUser({
      agents: {
        modelGrades: {
          fast: 'fast',
          legacy: 'old-model',
          qualified: 'openai:old-model',
        },
      },
      omni: { memory: { recall: { sideQuery: { model: 'old-model' } } } },
      hooks: {
        PreToolUse: [
          {
            matcher: 'run_shell_command',
            hooks: [
              { type: 'prompt', prompt: 'check', model: 'openai:old-model' },
              { type: 'command', command: 'echo ok' },
            ],
          },
        ],
      },
      modelProviders: {
        openai: [{ id: 'old-model', baseUrl: 'https://gw.example/v1' }],
      },
    });
    const loaded = load();
    const key = listModelConfigurations(loaded)[0]!.key;
    const plan = planModelConfigurationPatch(loaded, key, {
      modelId: 'new-model',
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    loaded.setValues(plan.writes);
    const saved = readUser();
    expect(saved.agents.modelGrades).toEqual({
      fast: 'fast',
      legacy: 'new-model',
      qualified: 'openai:new-model',
    });
    expect(saved.omni.memory.recall.sideQuery.model).toBe('new-model');
    expect(saved.hooks.PreToolUse[0].hooks[0].model).toBe('openai:new-model');
    expect(saved.hooks.PreToolUse[0].hooks[1]).toEqual({
      type: 'command',
      command: 'echo ok',
    });
  });

  it('keeps User sibling references when a workspace supplies the provider protocol', () => {
    writeUser({
      modelFallbacks: 'old-model',
      modelProviders: {
        alt: [
          { id: 'old-model', baseUrl: 'https://a.example/v1' },
          { id: 'old-model', baseUrl: 'https://b.example/v1' },
        ],
      },
    });
    writeWorkspace({ providerProtocol: { alt: 'openai' } });
    const loaded = load();
    const key = listModelConfigurations(loaded).find(
      (c) =>
        c.authType === 'openai' &&
        c.modelId === 'old-model' &&
        c.baseUrl === 'https://a.example/v1',
    )!.key;
    const plan = planModelConfigurationPatch(loaded, key, {
      modelId: 'new-model',
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.writes.some((w) => w.key === 'modelFallbacks')).toBe(false);
  });

  const ambiguousSelectorCases: Array<[string, Record<string, unknown>]> = [
    ['webSearch', { tools: { webSearch: { model: 'src' } } }],
    ['explore', { agents: { builtin: { exploreModel: 'openai:src' } } }],
    ['modelGrades', { agents: { modelGrades: { fast: 'src' } } }],
  ];
  it.each(ambiguousSelectorCases)(
    'rejects ambiguous %s migration when a sibling already holds the new id',
    (_name, refs) => {
      writeUser({
        ...refs,
        modelProviders: {
          openai: [
            { id: 'target', baseUrl: 'https://b.example/v1', envKey: 'K' },
            { id: 'src', baseUrl: 'https://a.example/v1', envKey: 'K' },
          ],
        },
      });
      const loaded = load();
      const key = listModelConfigurations(loaded).find(
        (c) => c.modelId === 'src',
      )!.key;
      const plan = planModelConfigurationPatch(loaded, key, {
        modelId: 'target',
      });
      expect(plan).toMatchObject({
        ok: false,
        status: 409,
        code: 'ambiguous_model_route',
      });
    },
  );

  it('rejects a rename whose undeclared endpoint equals a sibling default URL', () => {
    writeUser({
      modelProviders: {
        openai: [
          { id: 'target', baseUrl: DEFAULT_OPENAI_BASE_URL },
          { id: 'src' },
        ],
      },
    });
    const loaded = load();
    const key = listModelConfigurations(loaded).find(
      (c) => c.modelId === 'src' && !c.baseUrl,
    )!.key;
    expect(
      planModelConfigurationPatch(loaded, key, { modelId: 'target' }),
    ).toMatchObject({
      ok: false,
      status: 409,
      code: 'duplicate_model_route',
    });
  });
});
