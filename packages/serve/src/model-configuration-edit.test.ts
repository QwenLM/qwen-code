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
import { DEFAULT_OPENAI_BASE_URL } from '@qwen-code/qwen-code-core/core/openaiContentGenerator/constants.js';
import {
  loadSettings,
  SettingScope,
} from '@qwen-code/settings/config/settings.js';
import { listModelConfigurations } from './model-configuration.js';
import {
  parseModelConfigurationPatch,
  planModelConfigurationPatch,
  type ModelConfigurationPatch,
} from './model-configuration-edit.js';

const SAMPLE_KEY = 'a'.repeat(64);

describe('parseModelConfigurationPatch', () => {
  it('accepts valid combined and single-field patches and trims/normalizes values', () => {
    const parsed = parseModelConfigurationPatch({
      key: SAMPLE_KEY,
      name: '  Custom GPT  ',
      baseUrl: '  https://api.example.com/v1/  ',
      envKey: '  CUSTOM_API_KEY  ',
      wireApi: 'responses',
      purpose: 'fast',
      contextWindowSize: 131072,
    });
    expect(parsed).toEqual({
      ok: true,
      key: SAMPLE_KEY,
      patch: {
        name: 'Custom GPT',
        baseUrl: 'https://api.example.com/v1',
        envKey: 'CUSTOM_API_KEY',
        wireApi: 'responses',
        purpose: 'fast',
        contextWindowSize: 131072,
      },
    });
  });

  it('normalizes empty strings and nulls as field clear markers', () => {
    const parsed = parseModelConfigurationPatch({
      key: SAMPLE_KEY,
      name: '   ',
      baseUrl: '',
      envKey: null,
      wireApi: null,
      contextWindowSize: null,
    });
    expect(parsed).toEqual({
      ok: true,
      key: SAMPLE_KEY,
      patch: {
        name: null,
        baseUrl: null,
        envKey: null,
        wireApi: null,
        contextWindowSize: null,
      },
    });
  });

  it.each([
    { body: { key: SAMPLE_KEY }, code: 'empty_patch' },
    { body: { key: 'short', name: 'A' }, code: 'invalid_key' },
  ])('rejects malformed patch ($code)', ({ body, code }) => {
    expect(parseModelConfigurationPatch(body)).toMatchObject({
      ok: false,
      code,
    });
  });

  it.each([
    'ftp://api.example/v1',
    'https://user:pass@api.example/v1',
    'https://api.example/v1?api_key=secret',
    'https://api.example/v1#frag',
    'http://127.0.0.1:11434/v1',
    'http://localhost:8000/v1',
    'http://169.254.169.254/v1',
    'not-a-url',
  ])('rejects unsafe or private baseUrl %s by default', (baseUrl) => {
    expect(
      parseModelConfigurationPatch({ key: SAMPLE_KEY, baseUrl }),
    ).toMatchObject({
      ok: false,
      code: 'invalid_base_url',
    });
  });

  it('allows private baseUrl when allowPrivateBaseUrl is enabled, while still rejecting credentials/query/fragment', () => {
    expect(
      parseModelConfigurationPatch(
        { key: SAMPLE_KEY, baseUrl: 'http://127.0.0.1:11434/v1/' },
        { allowPrivateBaseUrl: true },
      ),
    ).toEqual({
      ok: true,
      key: SAMPLE_KEY,
      patch: { baseUrl: 'http://127.0.0.1:11434/v1' },
    });
    expect(
      parseModelConfigurationPatch(
        { key: SAMPLE_KEY, baseUrl: 'http://127.0.0.1:11434/v1?foo=bar' },
        { allowPrivateBaseUrl: true },
      ),
    ).toMatchObject({ ok: false, code: 'invalid_base_url' });
  });

  it.each(['1BAD', 'BAD-KEY', 'HAS SPACE', 'KEY$1', 42])(
    'rejects invalid envKey %s',
    (envKey) => {
      expect(
        parseModelConfigurationPatch({ key: SAMPLE_KEY, envKey }),
      ).toMatchObject({ ok: false, code: 'invalid_env_key' });
    },
  );

  it.each([
    { patch: { name: 'bad\nname' }, code: 'invalid_name' },
    { patch: { videoProtocol: 'other' }, code: 'invalid_video_protocol' },
    { patch: { wireApi: 'legacy' }, code: 'invalid_wire_api' },
    { patch: { purpose: 'realtime' }, code: 'invalid_model_purpose' },
    { patch: { contextWindowSize: 0 }, code: 'invalid_context_window' },
  ])('rejects invalid field ($code)', ({ patch, code }) => {
    expect(
      parseModelConfigurationPatch({ key: SAMPLE_KEY, ...patch }),
    ).toMatchObject({ ok: false, code });
  });
});

describe('planModelConfigurationPatch & listModelConfigurations metadata', () => {
  let home: string;
  let workspace: string;
  let prevHome: string | undefined;

  const writeUser = (data: Record<string, unknown>) => {
    fs.writeFileSync(
      path.join(home, 'settings.json'),
      JSON.stringify({ $version: 4, ...data }),
    );
  };

  const writeWorkspace = (data: Record<string, unknown>) => {
    fs.mkdirSync(path.join(workspace, '.qwen'), { recursive: true });
    fs.writeFileSync(
      path.join(workspace, '.qwen', 'settings.json'),
      JSON.stringify({ $version: 4, ...data }),
    );
  };

  const load = () =>
    loadSettings(workspace, {
      skipLoadEnvironment: true,
      workspaceTrusted: true,
    });

  const readSaved = () =>
    JSON.parse(fs.readFileSync(path.join(home, 'settings.json'), 'utf8'));

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-mcedit-home-'));
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-mcedit-ws-'));
    prevHome = process.env['QWEN_HOME'];
    process.env['QWEN_HOME'] = home;
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env['QWEN_HOME'];
    else process.env['QWEN_HOME'] = prevHome;
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  it('exposes wireApi, scope, and all purpose variants from listModelConfigurations', () => {
    writeUser({
      modelProviders: {
        openai: [
          { id: 'chat-m' },
          { id: 'resp-m', wireApi: 'responses', fastOnly: true },
          { id: 'vis-m', visionOnly: true },
        ],
        anthropic: [{ id: 'claude-m' }],
      },
    });
    writeWorkspace({
      modelProviders: {
        gemini: [{ id: 'gem-m', imageOnly: true }],
      },
    });

    const configs = listModelConfigurations(load());
    expect(configs.find((c) => c.modelId === 'chat-m')).toMatchObject({
      wireApi: 'chat-completions',
      scope: 'user',
      purpose: 'chat',
    });
    expect(configs.find((c) => c.modelId === 'resp-m')).toMatchObject({
      wireApi: 'responses',
      scope: 'user',
      purpose: 'fast',
    });
    expect(configs.find((c) => c.modelId === 'vis-m')).toMatchObject({
      wireApi: 'chat-completions',
      scope: 'user',
      purpose: 'vision',
    });
    const claude = configs.find((c) => c.modelId === 'claude-m');
    expect(claude).toMatchObject({
      scope: 'user',
      purpose: 'chat',
    });
    expect(claude?.wireApi).toBeUndefined();
    const gem = configs.find((c) => c.modelId === 'gem-m');
    expect(gem).toMatchObject({
      scope: 'workspace',
      purpose: 'image',
    });
    expect(gem?.wireApi).toBeUndefined();
  });

  it('edits fields in-place, preserves raw placeholders and sibling fields, and never scrubs fallbacks or aux models', () => {
    process.env['EDIT_SECRET_TOKEN'] = 'top-secret';
    try {
      writeUser({
        modelFallbacks: 'gpt-4o,other-model',
        fastModel: 'openai:gpt-4o',
        advisorModel: 'openai:gpt-4o\0https://old.example/v1',
        modelProviders: {
          openai: [
            {
              id: 'gpt-4o',
              name: 'Old Name',
              baseUrl: 'https://old.example/v1',
              envKey: 'OLD_KEY',
              apiKey: '${EDIT_SECRET_TOKEN}',
              generationConfig: {
                samplingParams: { temperature: 0.2 },
                contextWindowSize: 65536,
              },
            },
          ],
        },
      });

      const loaded = load();
      const target = listModelConfigurations(loaded)[0]!;
      const plan = planModelConfigurationPatch(loaded, target.key, {
        name: 'New Name',
        baseUrl: 'https://new.example/v1',
        envKey: 'NEW_KEY',
        wireApi: 'responses',
        purpose: 'vision',
        contextWindowSize: 131072,
      });
      expect(plan.ok).toBe(true);
      if (!plan.ok) return;
      expect(plan.nextKey).not.toBe(target.key);
      expect(plan.writes.map((w) => w.key)).toEqual(['modelProviders']);

      loaded.setValues(plan.writes);
      const saved = readSaved();
      expect(saved.modelProviders.openai[0]).toEqual({
        id: 'gpt-4o',
        name: 'New Name',
        baseUrl: 'https://new.example/v1',
        envKey: 'NEW_KEY',
        wireApi: 'responses',
        visionOnly: true,
        apiKey: '${EDIT_SECRET_TOKEN}',
        generationConfig: {
          samplingParams: { temperature: 0.2 },
          contextWindowSize: 131072,
        },
      });
      expect(saved.modelFallbacks).toBe('gpt-4o,other-model');
      expect(saved.fastModel).toBe('openai:gpt-4o');
      expect(saved.advisorModel).toBe('openai:gpt-4o\0https://old.example/v1');
      expect(listModelConfigurations(load())[0]?.key).toBe(plan.nextKey);
    } finally {
      delete process.env['EDIT_SECRET_TOKEN'];
    }
  });

  it('toggles mutually exclusive purpose flags accurately including image supportsImageGeneration', () => {
    writeUser({
      modelProviders: {
        openai: [{ id: 'multi', baseUrl: 'https://api.example/v1' }],
      },
    });

    const applyPurpose = (
      purpose: 'chat' | 'fast' | 'vision' | 'image' | 'voice',
    ) => {
      const loaded = load();
      const key = listModelConfigurations(loaded)[0]!.key;
      const plan = planModelConfigurationPatch(loaded, key, { purpose });
      expect(plan.ok).toBe(true);
      if (plan.ok) loaded.setValues(plan.writes);
      return readSaved().modelProviders.openai[0];
    };

    expect(applyPurpose('image')).toMatchObject({
      imageOnly: true,
      supportsImageGeneration: true,
    });
    const afterFast = applyPurpose('fast');
    expect(afterFast.fastOnly).toBe(true);
    expect(afterFast.imageOnly).toBeUndefined();
    // Each purpose save reads the persisted route, so a flag added by an earlier
    // image save is indistinguishable from a pre-existing one. Keeping it avoids
    // silently dropping image_gen capability the dialog cannot restore.
    expect(afterFast.supportsImageGeneration).toBe(true);

    const afterVoice = applyPurpose('voice');
    expect(afterVoice.voiceOnly).toBe(true);
    expect(afterVoice.fastOnly).toBeUndefined();

    const afterChat = applyPurpose('chat');
    expect(afterChat.voiceOnly).toBeUndefined();
    expect(afterChat.fastOnly).toBeUndefined();
    expect(afterChat.visionOnly).toBeUndefined();
    expect(afterChat.imageOnly).toBeUndefined();
  });

  it('does not redirect a user video binding when editing a workspace route', () => {
    const baseUrl = 'https://old.example/api/v1';
    const videoModel = 'openai:clip\0' + baseUrl;
    writeUser({ videoModel });
    writeWorkspace({
      videoModel,
      modelProviders: {
        openai: [
          {
            id: 'clip',
            baseUrl,
            videoOnly: true,
            envKey: 'KEY',
            videoProtocol: 'dashscope-video',
          },
        ],
      },
    });
    const loaded = load();
    const key = listModelConfigurations(loaded)[0]!.key;
    const result = planModelConfigurationPatch(loaded, key, {
      baseUrl: 'https://new.example/api/v1',
    });
    if (!result.ok) throw new Error(result.error);
    expect(result.writes.filter((write) => write.key === 'videoModel')).toEqual(
      [
        {
          scope: SettingScope.Workspace,
          key: 'videoModel',
          value: 'openai:clip\0https://new.example/api/v1',
        },
      ],
    );
  });

  it('moves the exact video binding and retains its legacy credential reference', () => {
    const baseUrl = 'https://old.example/api/v1';
    const envKey = 'K'.repeat(134);
    writeUser({
      videoModel: 'openai:clip\0' + baseUrl,
      fastModel: 'openai:clip\0https://other.example/v1',
      modelProviders: {
        openai: [
          {
            id: 'clip',
            baseUrl,
            envKey,
            videoOnly: true,
            videoProtocol: 'dashscope-video',
          },
        ],
      },
    });
    const loaded = load();
    const key = listModelConfigurations(loaded)[0]!.key;
    const result = planModelConfigurationPatch(loaded, key, {
      baseUrl: 'https://new.example/api/v1',
    });
    if (!result.ok) throw new Error(result.error);
    loaded.setValues(result.writes);
    expect(readSaved()).toMatchObject({
      videoModel: 'openai:clip\0https://new.example/api/v1',
      fastModel: 'openai:clip\0https://other.example/v1',
      modelProviders: { openai: [{ envKey }] },
    });
  });

  it('keeps video settings only on dedicated routes and requires a complete endpoint', () => {
    writeUser({
      modelProviders: {
        openai: [
          {
            id: 'clip',
            baseUrl: 'https://video.example/api/v1',
            supportsImageGeneration: true,
            envKey: 'VIDEO_KEY',
          },
        ],
      },
    });
    const edit = (patch: ModelConfigurationPatch) => {
      const loaded = load();
      const key = listModelConfigurations(loaded)[0]!.key;
      const result = planModelConfigurationPatch(loaded, key, patch);
      if (result.ok) loaded.setValues(result.writes);
      return result;
    };
    expect(edit({ videoProtocol: 'dashscope-video' })).toMatchObject({
      ok: false,
      code: 'invalid_video_model',
    });
    expect(edit({ purpose: 'video' })).toMatchObject({
      ok: false,
      code: 'invalid_video_model',
    });
    expect(
      edit({ purpose: 'video', videoProtocol: 'dashscope-video' }).ok,
    ).toBe(true);
    expect(readSaved().modelProviders.openai[0]).toMatchObject({
      videoOnly: true,
      videoProtocol: 'dashscope-video',
    });
    expect(edit({ envKey: null }).ok).toBe(false);
    expect(edit({ videoProtocol: 'openai-videos' }).ok).toBe(true);
    expect(readSaved().modelProviders.openai[0].videoProtocol).toBe(
      'openai-videos',
    );
    expect(edit({ purpose: 'chat' }).ok).toBe(true);
    expect(readSaved().modelProviders.openai[0].videoOnly).toBeUndefined();
    expect(readSaved().modelProviders.openai[0].videoProtocol).toBeUndefined();
    expect(readSaved().modelProviders.openai[0].supportsImageGeneration).toBe(
      true,
    );
  });

  it('preserves realtimeOnly on non-purpose patches and clears it only on a purpose toggle', () => {
    writeUser({
      modelProviders: {
        openai: [
          {
            id: 'realtime-m',
            baseUrl: 'https://api.example/v1',
            realtimeOnly: true,
          },
        ],
      },
    });

    const applyPatch = (patch: ModelConfigurationPatch) => {
      const loaded = load();
      const key = listModelConfigurations(loaded)[0]!.key;
      const plan = planModelConfigurationPatch(loaded, key, patch);
      expect(plan.ok).toBe(true);
      if (plan.ok) loaded.setValues(plan.writes);
      return readSaved().modelProviders.openai[0];
    };

    const afterName = applyPatch({ name: 'Renamed Realtime' });
    expect(afterName.name).toBe('Renamed Realtime');
    expect(afterName.realtimeOnly).toBe(true);

    const afterContext = applyPatch({ contextWindowSize: 65536 });
    expect(afterContext.generationConfig.contextWindowSize).toBe(65536);
    expect(afterContext.realtimeOnly).toBe(true);

    const afterChat = applyPatch({ purpose: 'chat' });
    expect(afterChat.realtimeOnly).toBeUndefined();
  });

  it('keeps a pre-existing supportsImageGeneration flag when leaving image purpose', () => {
    writeUser({
      modelProviders: {
        openai: [
          {
            id: 'img-capable',
            baseUrl: 'https://api.example/v1',
            supportsImageGeneration: true,
          },
        ],
      },
    });

    const applyPurpose = (purpose: 'chat' | 'image') => {
      const loaded = load();
      const key = listModelConfigurations(loaded)[0]!.key;
      const plan = planModelConfigurationPatch(loaded, key, { purpose });
      expect(plan.ok).toBe(true);
      if (plan.ok) loaded.setValues(plan.writes);
      return readSaved().modelProviders.openai[0];
    };

    const afterImage = applyPurpose('image');
    expect(afterImage.imageOnly).toBe(true);
    expect(afterImage.supportsImageGeneration).toBe(true);

    const afterChat = applyPurpose('chat');
    expect(afterChat.imageOnly).toBeUndefined();
    expect(afterChat.supportsImageGeneration).toBe(true);
  });

  it('rejects wireApi on non-OpenAI providers and voice+responses combinations', () => {
    writeUser({
      modelProviders: {
        anthropic: [{ id: 'claude-4' }],
        openai: [{ id: 'asr-1', voiceOnly: true }],
      },
    });
    const loaded = load();
    const configs = listModelConfigurations(loaded);
    const claude = configs.find((c) => c.modelId === 'claude-4')!;
    const asr = configs.find((c) => c.modelId === 'asr-1')!;

    expect(
      planModelConfigurationPatch(loaded, claude.key, { wireApi: 'responses' }),
    ).toMatchObject({ ok: false, status: 400, code: 'invalid_wire_api' });

    expect(
      planModelConfigurationPatch(loaded, asr.key, { wireApi: 'responses' }),
    ).toMatchObject({ ok: false, status: 400, code: 'invalid_voice_model' });
  });

  it('rejects duplicate route collisions with 409', () => {
    writeUser({
      modelProviders: {
        openai: [
          { id: 'shared', baseUrl: 'https://a.example/v1' },
          { id: 'shared', baseUrl: 'https://b.example/v1' },
        ],
      },
    });
    const loaded = load();
    const first = listModelConfigurations(loaded)[0]!;
    expect(
      planModelConfigurationPatch(loaded, first.key, {
        baseUrl: 'https://b.example/v1',
      }),
    ).toMatchObject({ ok: false, status: 409, code: 'duplicate_model_route' });
  });

  it('atomically migrates model.preferences and active model.baseUrl in the same scope when baseUrl changes', () => {
    const oldUrl = 'https://old.example/v1';
    const newUrl = 'https://new.example/v1';
    const oldPrefKey = getModelPreferenceKey('openai', 'gpt-4o', oldUrl);
    const newPrefKey = getModelPreferenceKey('openai', 'gpt-4o', newUrl);
    const otherPrefKey = getModelPreferenceKey('openai', 'other', oldUrl);

    writeUser({
      security: { auth: { selectedType: 'openai' } },
      model: {
        name: 'gpt-4o',
        baseUrl: oldUrl,
        preferences: {
          [oldPrefKey]: { contextWindow: 90000, reasoning: { enabled: true } },
          [otherPrefKey]: { contextWindow: 32000 },
        },
      },
      modelProviders: {
        openai: [{ id: 'gpt-4o', baseUrl: oldUrl }],
      },
    });

    const loaded = load();
    const key = listModelConfigurations(loaded)[0]!.key;
    const plan = planModelConfigurationPatch(loaded, key, { baseUrl: newUrl });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.settingScope).toBe(SettingScope.User);
    expect(plan.writes.map((w) => w.key)).toEqual([
      'modelProviders',
      'model.preferences',
      'model.baseUrl',
    ]);
    loaded.setValues(plan.writes);

    const saved = readSaved();
    expect(saved.model.baseUrl).toBe(newUrl);
    expect(saved.model.preferences[oldPrefKey]).toBeUndefined();
    expect(saved.model.preferences[newPrefKey]).toEqual({
      contextWindow: 90000,
      reasoning: { enabled: true },
    });
    expect(saved.model.preferences[otherPrefKey]).toEqual({
      contextWindow: 32000,
    });
  });

  it('migrates preferences stored in another writable scope when baseUrl changes', () => {
    const oldUrl = 'https://old.example/v1';
    const newUrl = 'https://new.example/v1';
    const oldPrefKey = getModelPreferenceKey('openai', 'gpt-4o', oldUrl);
    const newPrefKey = getModelPreferenceKey('openai', 'gpt-4o', newUrl);

    // User owns the route; the workspace stores a preference for it.
    writeUser({
      modelProviders: { openai: [{ id: 'gpt-4o', baseUrl: oldUrl }] },
    });
    writeWorkspace({
      model: { preferences: { [oldPrefKey]: { contextWindow: 64000 } } },
    });

    const loaded = load();
    const key = listModelConfigurations(loaded)[0]!.key;
    const plan = planModelConfigurationPatch(loaded, key, { baseUrl: newUrl });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.writes).toContainEqual({
      scope: SettingScope.Workspace,
      key: 'model.preferences',
      value: { [newPrefKey]: { contextWindow: 64000 } },
    });
    loaded.setValues(plan.writes);

    const savedWorkspace = JSON.parse(
      fs.readFileSync(path.join(workspace, '.qwen', 'settings.json'), 'utf8'),
    );
    expect(savedWorkspace.model.preferences[oldPrefKey]).toBeUndefined();
    expect(savedWorkspace.model.preferences[newPrefKey]).toEqual({
      contextWindow: 64000,
    });
  });

  it('migrates preferences stored in the user scope when editing a workspace route', () => {
    const oldUrl = 'https://old.example/v1';
    const newUrl = 'https://new.example/v1';
    const oldPrefKey = getModelPreferenceKey('openai', 'gpt-4o', oldUrl);
    const newPrefKey = getModelPreferenceKey('openai', 'gpt-4o', newUrl);

    writeUser({
      model: { preferences: { [oldPrefKey]: { contextWindow: 32000 } } },
    });
    writeWorkspace({
      modelProviders: { openai: [{ id: 'gpt-4o', baseUrl: oldUrl }] },
    });

    const loaded = load();
    const key = listModelConfigurations(loaded)[0]!.key;
    const plan = planModelConfigurationPatch(loaded, key, { baseUrl: newUrl });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.settingScope).toBe(SettingScope.Workspace);
    expect(plan.writes).toContainEqual({
      scope: SettingScope.User,
      key: 'model.preferences',
      value: { [newPrefKey]: { contextWindow: 32000 } },
    });
    loaded.setValues(plan.writes);

    const saved = readSaved();
    expect(saved.model.preferences[oldPrefKey]).toBeUndefined();
    expect(saved.model.preferences[newPrefKey]).toEqual({
      contextWindow: 32000,
    });
  });

  it('migrates OpenAI default-endpoint preference when setting a custom baseUrl', () => {
    const defaultKey = getModelPreferenceKey(
      'openai',
      'gpt-4o',
      DEFAULT_OPENAI_BASE_URL,
    );
    const newUrl = 'https://proxy.example/v1';
    const newKey = getModelPreferenceKey('openai', 'gpt-4o', newUrl);

    writeUser({
      model: {
        preferences: {
          [defaultKey]: { contextWindow: 48000 },
        },
      },
      modelProviders: {
        openai: [{ id: 'gpt-4o' }],
      },
    });

    const loaded = load();
    const key = listModelConfigurations(loaded)[0]!.key;
    const plan = planModelConfigurationPatch(loaded, key, { baseUrl: newUrl });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    loaded.setValues(plan.writes);

    const saved = readSaved();
    expect(saved.model.preferences[defaultKey]).toBeUndefined();
    expect(saved.model.preferences[newKey]).toEqual({ contextWindow: 48000 });
  });

  it('migrates the default Anthropic endpoint preference when setting a custom baseUrl', () => {
    const defaultKey = getModelPreferenceKey(
      'anthropic',
      'claude-4',
      'https://api.anthropic.com',
    );
    const newUrl = 'https://proxy.example/v1';
    const newKey = getModelPreferenceKey('anthropic', 'claude-4', newUrl);

    writeUser({
      model: {
        preferences: {
          [defaultKey]: { contextWindow: 200000 },
        },
      },
      modelProviders: {
        anthropic: [{ id: 'claude-4' }],
      },
    });

    const loaded = load();
    const key = listModelConfigurations(loaded)[0]!.key;
    const plan = planModelConfigurationPatch(loaded, key, { baseUrl: newUrl });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    loaded.setValues(plan.writes);

    const saved = readSaved();
    expect(saved.model.preferences[defaultKey]).toBeUndefined();
    expect(saved.model.preferences[newKey]).toEqual({ contextWindow: 200000 });
  });

  it('updates model.baseUrl in every writable scope that selects the edited route', () => {
    const oldUrl = 'https://old.example/v1';
    const newUrl = 'https://new.example/v1';
    writeUser({
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'gpt-4o', baseUrl: oldUrl },
      modelProviders: { openai: [{ id: 'gpt-4o', baseUrl: oldUrl }] },
    });
    writeWorkspace({ model: { name: 'gpt-4o', baseUrl: oldUrl } });

    const loaded = load();
    const key = listModelConfigurations(loaded)[0]!.key;
    const plan = planModelConfigurationPatch(loaded, key, { baseUrl: newUrl });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.settingScope).toBe(SettingScope.User);
    expect(plan.writes.filter((w) => w.key === 'model.baseUrl')).toEqual([
      { scope: SettingScope.User, key: 'model.baseUrl', value: newUrl },
      { scope: SettingScope.Workspace, key: 'model.baseUrl', value: newUrl },
    ]);
    loaded.setValues(plan.writes);

    expect(readSaved().model.baseUrl).toBe(newUrl);
    const savedWorkspace = JSON.parse(
      fs.readFileSync(path.join(workspace, '.qwen', 'settings.json'), 'utf8'),
    );
    expect(savedWorkspace.model.baseUrl).toBe(newUrl);
    expect(savedWorkspace.model.name).toBe('gpt-4o');
  });

  it('follows a workspace that pins only the endpoint and inherits the model name', () => {
    const oldUrl = 'https://old.example/v1';
    const newUrl = 'https://new.example/v1';
    writeUser({
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'gpt-4o', baseUrl: oldUrl },
      modelProviders: { openai: [{ id: 'gpt-4o', baseUrl: oldUrl }] },
    });
    // No `model.name` here: the workspace inherits it and pins only the route.
    writeWorkspace({ model: { baseUrl: oldUrl } });

    const loaded = load();
    const key = listModelConfigurations(loaded)[0]!.key;
    const plan = planModelConfigurationPatch(loaded, key, { baseUrl: newUrl });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.writes.filter((w) => w.key === 'model.baseUrl')).toEqual([
      { scope: SettingScope.User, key: 'model.baseUrl', value: newUrl },
      { scope: SettingScope.Workspace, key: 'model.baseUrl', value: newUrl },
    ]);
    loaded.setValues(plan.writes);

    // The stale pin would otherwise win the merge and leave this workspace
    // selecting an endpoint the edited route no longer serves.
    expect(load().merged.model?.baseUrl).toBe(newUrl);
    const savedWorkspace = JSON.parse(
      fs.readFileSync(path.join(workspace, '.qwen', 'settings.json'), 'utf8'),
    );
    expect(savedWorkspace.model.baseUrl).toBe(newUrl);
    expect(savedWorkspace.model.name).toBeUndefined();
  });

  it('never writes model.baseUrl into an untrusted workspace scope', () => {
    const oldUrl = 'https://old.example/v1';
    const newUrl = 'https://new.example/v1';
    writeUser({
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'gpt-4o', baseUrl: oldUrl },
      modelProviders: { openai: [{ id: 'gpt-4o', baseUrl: oldUrl }] },
    });
    writeWorkspace({ model: { name: 'gpt-4o', baseUrl: oldUrl } });

    const loaded = loadSettings(workspace, {
      skipLoadEnvironment: true,
      workspaceTrusted: false,
    });
    const key = listModelConfigurations(loaded)[0]!.key;
    const plan = planModelConfigurationPatch(loaded, key, { baseUrl: newUrl });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.writes.filter((w) => w.key === 'model.baseUrl')).toEqual([
      { scope: SettingScope.User, key: 'model.baseUrl', value: newUrl },
    ]);
  });
});
