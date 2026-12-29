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
import { readSettingsSnapshot } from '@qwen-code/settings/config/settings.js';
import { diagnoseFastModelSetting } from './fast-model-diagnostic.js';
import { findLiveRealtimeRoute } from './live/provider-credentials.js';
import { modelEntries } from './model-configuration.js';
import {
  planModelConfigurationPatch,
  type ModelConfigurationPatch,
} from './model-configuration-edit.js';
import { resolveCliGenerationConfig } from './support/utils/modelConfigUtils.js';

const a = 'https://a.example/v1';
const b = 'https://b.example/v1';
const placeholder = '${GATEWAY}';
const old = { id: 'old', baseUrl: b, envKey: 'OPENAI_API_KEY' };
const sibling = { id: 'new', baseUrl: a };

describe('model configuration edits after a settings reload', () => {
  let home: string;
  let workspace: string;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-edit-'));
    workspace = path.join(home, 'workspace');
    fs.mkdirSync(path.join(workspace, '.qwen'), { recursive: true });
  });
  afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

  function load() {
    return readSettingsSnapshot(workspace, {
      environment: { HOME: home, QWEN_HOME: home, GATEWAY: b },
      workspaceTrusted: true,
    });
  }

  function plan(
    user: object,
    local: object = {},
    patch: ModelConfigurationPatch = { modelId: 'new' },
  ) {
    fs.writeFileSync(
      path.join(home, 'settings.json'),
      JSON.stringify({ $version: 4, ...user }),
    );
    fs.writeFileSync(
      path.join(workspace, '.qwen/settings.json'),
      JSON.stringify({ $version: 4, ...local }),
    );
    const loaded = load();
    const entry = modelEntries(loaded).find(
      ({ model }) => model.id === 'old' && model.baseUrl !== a,
    )!;
    const result = planModelConfigurationPatch(loaded, entry.key, patch);
    if (result.ok) loaded.setValues(result.writes);
    return result;
  }

  function selected() {
    return resolveCliGenerationConfig({
      argv: {},
      settings: load().merged,
      selectedAuthType: AuthType.USE_OPENAI,
      env: {},
    });
  }

  it('retains the workspace endpoint when the other route supplies its inherited name', () => {
    expect(
      plan(
        {
          model: { name: 'old', baseUrl: b },
          modelProviders: { openai: [old, { ...old, baseUrl: a }] },
        },
        { model: { baseUrl: a } },
      ).ok,
    ).toBe(true);
    expect(load().user.settings.model?.name).toBe('new');
    expect(load().workspace.settings.model).toMatchObject({
      name: 'old',
      baseUrl: a,
    });
    expect(selected()).toMatchObject({ model: 'old', registryBaseUrl: a });
  });

  it('refuses a collision that the startup resolver cannot pin to an implicit URL', () => {
    expect(
      plan({
        model: { name: 'old' },
        modelProviders: { openai: [sibling, { id: 'old' }] },
      }),
    ).toMatchObject({ ok: false, status: 409, code: 'ambiguous_model_route' });
    expect(selected()).toMatchObject({ model: 'old', registryBaseUrl: null });
  });

  it('keeps an inherited User URL out of workspace settings when renaming into a duplicate ID', () => {
    expect(
      plan(
        {
          model: { name: 'old', baseUrl: placeholder },
          modelProviders: {
            openai: [sibling, { ...old, baseUrl: placeholder }],
          },
        },
        { model: { name: 'old' } },
      ).ok,
    ).toBe(true);
    expect(load().user.originalSettings.model?.baseUrl).toBe(placeholder);
    expect(load().workspace.originalSettings.model).toEqual({ name: 'new' });
    expect(selected()).toMatchObject({ model: 'new', registryBaseUrl: b });
  });

  it.each([
    { fastModel: 'openai:old' },
    { modelFallbacks: 'openai:old' },
    { batch: { model: 'old' } },
  ])(
    'refuses a new shared pin for a private User endpoint in %o',
    (reference) => {
      expect(
        plan(
          {
            model: { name: 'old', baseUrl: placeholder },
            modelProviders: {
              openai: [sibling, { ...old, baseUrl: placeholder }],
            },
          },
          { model: { name: 'old' }, ...reference },
        ),
      ).toMatchObject({
        ok: false,
        status: 409,
        code: 'workspace_endpoint_required',
      });
      expect(load().user.settings.model?.name).toBe('old');
      expect(JSON.stringify(load().workspace.originalSettings)).not.toContain(
        b,
      );
    },
  );

  it('retains a User preference served by a shadowed provider with a URL placeholder', () => {
    const key = getModelPreferenceKey('openai', 'old', b);
    const preferences = { [key]: { contextWindow: 64000 } };
    expect(
      plan(
        {
          model: { preferences },
          modelProviders: { openai: [{ ...old, baseUrl: placeholder }] },
        },
        { modelProviders: { openai: [old] } },
      ).ok,
    ).toBe(true);
    const saved = load();
    expect(saved.user.settings.model?.preferences).toEqual(preferences);
    expect(
      saved.user.originalSettings.modelProviders?.['openai']?.[0]?.baseUrl,
    ).toBe(placeholder);
    expect(saved.workspace.settings.modelProviders?.['openai']?.[0]?.id).toBe(
      'new',
    );
  });

  it('pins the User selection against siblings hidden by workspace provider overrides', () => {
    expect(
      plan(
        {
          providerProtocol: { alternate: 'openai' },
          modelProviders: { alternate: [sibling], openai: [old] },
          model: { name: 'old' },
        },
        { modelProviders: { alternate: [] } },
      ).ok,
    ).toBe(true);
    expect(load().user.settings.model).toMatchObject({
      name: 'new',
      baseUrl: b,
    });
  });

  it('pins inherited User references when only the workspace contains a destination sibling', () => {
    expect(
      plan(
        {
          providerProtocol: { alternate: 'openai' },
          modelProviders: {
            alternate: [{ id: 'unrelated', baseUrl: a }],
            openai: [old],
          },
          model: { name: 'old' },
          fastModel: 'openai:old',
          batch: { model: 'old' },
        },
        { modelProviders: { alternate: [sibling] } },
      ).ok,
    ).toBe(true);
    const saved = load();
    expect(saved.user.settings).toMatchObject({
      model: { name: 'new', baseUrl: b },
      fastModel: `openai:new\0${b}`,
      batch: { model: 'new', baseUrl: b },
    });
    expect(saved.workspace.originalSettings).not.toHaveProperty('model');
    expect(selected()).toMatchObject({ model: 'new', registryBaseUrl: b });
  });

  it('does not let a preferred protocol capture an active route with the same ID and URL', () => {
    expect(
      plan(
        {
          security: { auth: { selectedType: 'openai' } },
          modelProviders: { openai: [old, { ...sibling, baseUrl: b }] },
          model: { name: 'old', baseUrl: b },
        },
        {},
        { modelId: 'new', wireApi: 'responses' },
      ),
    ).toMatchObject({ ok: false, status: 409, code: 'ambiguous_model_route' });
  });

  it('qualifies bare references if the new ID also exists under another protocol', () => {
    expect(
      plan(
        {
          modelProviders: { openai: [sibling, old] },
          fastModel: 'old',
          modelFallbacks: 'old',
        },
        {},
        { modelId: 'new', wireApi: 'responses' },
      ).ok,
    ).toBe(true);
    expect(load().merged).toMatchObject({
      fastModel: 'openai-responses:new',
      modelFallbacks: 'openai-responses:new',
    });
  });

  it('keeps daemon and Advisor empty endpoint pins resolvable', () => {
    expect(
      plan({
        modelProviders: { openai: [{ id: 'old' }] },
        fastModel: 'openai:old\0',
        compactionModel: 'openai:old\0',
        advisorModel: 'openai:old\0',
      }).ok,
    ).toBe(true);
    const settings = load().merged;
    expect(settings).toMatchObject({
      fastModel: 'openai:new\0',
      compactionModel: 'openai:new\0',
      advisorModel: 'openai:new\0',
    });
    expect(
      diagnoseFastModelSetting({
        fastModel: settings.fastModel,
        settings,
        environment: {},
      })?.state,
    ).toBe('ok');
  });

  it('rewrites the fallback protocol and only the matching endpoint when a sibling retains the old ID', () => {
    expect(
      plan(
        {
          modelProviders: { openai: [old, { ...old, baseUrl: a }] },
          modelFallbacks: `openai:old\0${a}, openai:old\0${b}, openai:old, anthropic:old`,
        },
        {},
        { modelId: 'new', wireApi: 'responses' },
      ).ok,
    ).toBe(true);
    expect(load().merged.modelFallbacks).toBe(
      `openai:old\0${a}, openai-responses:new\0${b}, openai:old, anthropic:old`,
    );
  });

  it('updates qualified fallbacks on a wire change and deduplicates them', () => {
    expect(
      plan(
        {
          modelProviders: { openai: [old] },
          modelFallbacks: 'openai:old, openai-responses:new, anthropic:old',
        },
        {},
        { modelId: 'new', wireApi: 'responses' },
      ).ok,
    ).toBe(true);
    expect(load().merged.modelFallbacks).toBe(
      'openai-responses:new, anthropic:old',
    );
  });

  it('moves a pinned Batch endpoint even if another provider keeps the old ID', () => {
    const baseUrl = 'https://new.example/v1';
    expect(
      plan(
        {
          modelProviders: { openai: [old, { ...old, baseUrl: a }] },
          batch: { model: 'old', baseUrl: b },
        },
        {},
        { modelId: 'new', baseUrl },
      ).ok,
    ).toBe(true);
    expect(load().merged.batch).toMatchObject({ model: 'new', baseUrl });
  });

  it('pins Batch and fallback destinations without expanding placeholders', () => {
    expect(
      plan({
        modelProviders: { openai: [sibling, { ...old, baseUrl: placeholder }] },
        batch: { model: 'old' },
        modelFallbacks: 'old',
      }).ok,
    ).toBe(true);
    const saved = load();
    expect(saved.user.originalSettings.batch?.baseUrl).toBe(placeholder);
    expect(saved.user.originalSettings.modelFallbacks).toBe(
      `openai:new\0${placeholder}`,
    );
    expect(saved.merged.batch).toMatchObject({ model: 'new', baseUrl: b });
    expect(saved.merged.modelFallbacks).toBe(`openai:new\0${b}`);
  });

  it('rejects removing the protocol required by Batch', () => {
    expect(
      plan(
        {
          modelProviders: { openai: [old] },
          batch: { model: 'old' },
        },
        {},
        { modelId: 'new', wireApi: 'responses' },
      ),
    ).toMatchObject({ ok: false, code: 'batch_route_required' });
  });

  it('resolves a renamed Live Voice selector using its custom provider key', () => {
    expect(
      plan({
        modelProviders: { myvoice: [{ ...old, realtimeOnly: true }] },
        providerProtocol: { myvoice: 'openai' },
        experimental: { liveVoice: { model: 'myvoice:old' } },
      }).ok,
    ).toBe(true);
    const settings = load().user.settings;
    const selector = settings.experimental?.liveVoice?.model;
    expect(selector).toBe('myvoice:new');
    expect(findLiveRealtimeRoute(settings, selector!)).toMatchObject({
      provider: 'myvoice',
      id: 'new',
    });
  });

  it('keeps the active selection on the renamed route under an ambient auth baseUrl override', () => {
    const gw = 'https://gw.example/v1';
    const fast = `openai:old\0${DEFAULT_OPENAI_BASE_URL}`;
    expect(
      plan(
        {
          security: { auth: { selectedType: 'openai', baseUrl: gw } },
          model: { name: 'old', baseUrl: gw },
          fastModel: fast,
          modelProviders: {
            openai: [{ id: 'old', envKey: 'OPENAI_API_KEY' }],
          },
        },
        {},
        { modelId: 'new' },
      ).ok,
    ).toBe(true);
    const saved = load();
    expect(saved.user.settings).toMatchObject({
      model: { name: 'new', baseUrl: gw },
      fastModel: `openai:new\0${DEFAULT_OPENAI_BASE_URL}`,
    });
    expect(selected()).toMatchObject({ model: 'new' });
  });

  it('refuses updating an existing workspace pin to a new User endpoint', () => {
    expect(
      plan(
        {
          model: { name: 'old', baseUrl: placeholder },
          modelProviders: {
            openai: [sibling, { id: 'old', envKey: 'OPENAI_API_KEY' }],
          },
        },
        {
          fastModel: `openai:old\0${DEFAULT_OPENAI_BASE_URL}`,
        },
        { modelId: 'new', baseUrl: 'https://user-gw.example/v1' },
      ),
    ).toMatchObject({
      ok: false,
      status: 409,
      code: 'workspace_endpoint_required',
    });
    expect(JSON.stringify(load().workspace.originalSettings)).not.toContain(
      'user-gw.example',
    );
  });

  it('keeps an empty workspace endpoint suffix when adding a baseUrl', () => {
    expect(
      plan(
        {
          model: { name: 'old' },
          modelProviders: { openai: [{ id: 'old', envKey: 'OPENAI_API_KEY' }] },
        },
        { fastModel: 'openai:old\0' },
        { baseUrl: 'https://new.example/v1' },
      ).ok,
    ).toBe(true);
    const saved = load();
    expect(saved.user.settings.modelProviders?.['openai']?.[0]?.baseUrl).toBe(
      'https://new.example/v1',
    );
    expect(saved.workspace.originalSettings.fastModel).toBe('openai:old\0');
  });

  it('refuses rewriting an existing workspace batch baseUrl pin to a new User endpoint', () => {
    expect(
      plan(
        {
          modelProviders: { openai: [old] },
          batch: { model: 'old' },
        },
        { batch: { model: 'old', baseUrl: b } },
        { modelId: 'new', baseUrl: 'https://user-gw.example/v1' },
      ),
    ).toMatchObject({
      ok: false,
      status: 409,
      code: 'workspace_endpoint_required',
    });
    expect(JSON.stringify(load().workspace.originalSettings)).not.toContain(
      'user-gw.example',
    );
  });
});
