/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  getCommentJsonProperty,
  type LoadedSettings,
  type SettingsService,
} from '@qwen-code/resource';
import { stripJsonc } from './legacy-settings-migration.js';
import {
  QwenSettingsService,
  type QwenSettingsOptions,
} from './settings-preparation.js';

type Json = Record<string, unknown>;
type Scope = 'user' | 'project' | 'local';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

/** A session on real files in a temporary directory. */
function open(
  files: Partial<Record<Scope, string | Json>>,
  options: QwenSettingsOptions = {},
) {
  const root = mkdtempSync(join(tmpdir(), 'qwen-settings-writeback-'));
  roots.push(root);
  const userDir = join(root, 'home', '.qwen');
  const projectDir = join(root, 'repo');
  mkdirSync(userDir, { recursive: true });
  mkdirSync(join(projectDir, '.qwen'), { recursive: true });
  const paths: Record<Scope, string> = {
    user: join(userDir, 'settings.json'),
    project: join(projectDir, '.qwen', 'settings.json'),
    local: join(projectDir, '.qwen', 'settings.local.json'),
  };
  const write = (scope: Scope, content: string | Json) =>
    writeFileSync(
      paths[scope],
      typeof content === 'string' ? content : JSON.stringify(content, null, 2),
    );
  for (const [scope, content] of Object.entries(files)) {
    write(scope as Scope, content);
  }
  const start = () => {
    const service = new QwenSettingsService(options);
    service.configureDefaults(
      {
        schema: {},
        validation: { safeParse: (data: unknown) => ({ success: true, data }) },
      } as unknown as Parameters<SettingsService['configureDefaults']>[0],
      {
        resolveTrust: () => true,
        recomputeTrust: false,
        createFatalError: (message: string) => new Error(message),
      },
    );
    service.initialize({
      userConfigDir: userDir,
      projectConfigDirName: '.qwen',
    });
    return {
      service,
      settings: service.resolve({ projectPath: projectDir }),
    };
  };
  const text = (scope: Scope = 'user') => readFileSync(paths[scope], 'utf8');
  const disk = (scope: Scope = 'user'): Json =>
    JSON.parse(stripJsonc(text(scope)));
  return { ...start(), start, write, text, disk, paths };
}

const at = (value: unknown, path: string) =>
  getCommentJsonProperty(value as Json, path);

const inMemory = (settings: LoadedSettings, path: string, scope: Scope) =>
  at(settings.forScope(scope).settings, path);

const sha = (text: string) => createHash('sha256').update(text).digest('hex');

const URL_A = 'https://a.example/v1';
const URL_B = 'https://b.example/v1';
const SUBSCRIPTION_URL = 'https://api.qwen.ai/compatible-mode/v1';
const providers = {
  modelProviders: {
    openai: [
      { id: 'qwen-max', name: 'Qwen Max', baseUrl: URL_A, envKey: 'KEY_A' },
      { id: 'openai/gpt-4o', baseUrl: URL_A, envKey: 'KEY_A' },
      { id: 'qwen-max', baseUrl: URL_B, envKey: 'KEY_B' },
    ],
    anthropic: [{ id: 'claude', envKey: 'KEY_C' }],
  },
  security: { auth: { selectedType: 'openai' } },
};

interface Case {
  next: string;
  legacy: string;
  /** Kernel value, and what 0.28 stores for it. */
  value: unknown;
  stored: unknown;
  /** A later 0.28 edit, and what the kernel makes of it. */
  edit: unknown;
  edited: unknown;
  userOnly?: boolean;
}

const cases: Case[] = [
  {
    next: 'general.defaultPermissionMode',
    legacy: 'tools.approvalMode',
    value: 'accept_edits',
    stored: 'auto-edit',
    edit: 'yolo',
    edited: 'bypass_permissions',
    userOnly: true,
  },
  {
    next: 'allowedHttpHookUrls',
    legacy: 'security.allowedHttpHookUrls',
    value: ['https://one.example/*'],
    stored: ['https://one.example/*'],
    edit: ['https://two.example/*'],
    edited: ['https://two.example/*'],
    userOnly: true,
  },
  {
    next: 'security.crossSessionInbound',
    legacy: 'agents.crossSessionInbound',
    value: 'hold',
    stored: 'hold',
    edit: 'refuse',
    edited: 'refuse',
    userOnly: true,
  },
  {
    next: 'ui.language',
    legacy: 'general.language',
    value: 'zh-CN',
    stored: 'zh',
    edit: 'en',
    edited: 'en',
  },
  {
    next: 'language',
    legacy: 'general.outputLanguage',
    value: 'Chinese',
    stored: 'Chinese',
    edit: 'Japanese',
    edited: 'Japanese',
  },
  {
    next: 'outputStyle',
    legacy: 'general.outputStyle',
    value: 'Concise',
    stored: 'Concise',
    edit: 'Explanatory',
    edited: 'Explanatory',
  },
  {
    next: 'statusLine',
    legacy: 'ui.statusLine',
    value: { type: 'command', command: 'echo one' },
    stored: { type: 'command', command: 'echo one' },
    edit: { type: 'command', command: 'echo two', refreshInterval: 5 },
    edited: { type: 'command', command: 'echo two' },
  },
  {
    next: 'agents.overrides.Explore.modelConfig',
    legacy: 'agents.builtin.exploreModel',
    value: { model: 'anthropic/claude' },
    stored: 'anthropic:claude',
    edit: 'inherit',
    edited: { model: 'inherit' },
  },
  {
    next: 'permissions.additionalDirectories',
    legacy: 'context.includeDirectories',
    value: ['/extra/one'],
    stored: ['/extra/one'],
    edit: ['/extra/two'],
    edited: ['/extra/two'],
  },
  {
    next: 'context.loadMemoryFromIncludeDirectories',
    legacy: 'context.loadFromIncludeDirectories',
    value: true,
    stored: true,
    edit: false,
    edited: false,
  },
  {
    next: 'context.fileFiltering.respectBrandIgnore',
    legacy: 'context.fileFiltering.respectQwenIgnore',
    value: false,
    stored: false,
    edit: true,
    edited: true,
  },
];

const inScopes = cases.flatMap((entry) =>
  (['user', 'project', 'local'] as const).map((scope) => ({ ...entry, scope })),
);

describe('write-back of moved settings', () => {
  it.each(inScopes)(
    'round trips $next in the $scope file',
    ({ scope, next, legacy, value, stored, edit, edited, userOnly }) => {
      const session = open({ user: providers });
      const { settings } = session;
      // The 0.28 key does not migrate from these files, so it is not used.
      const newKeyOnly = userOnly && scope !== 'user';

      expect(settings.setValue(scope, next, value)).toBe(true);
      expect(at(session.disk(scope), legacy)).toEqual(
        newKeyOnly ? undefined : stored,
      );
      expect(at(session.disk(scope), next)).toEqual(
        newKeyOnly ? value : undefined,
      );
      expect(inMemory(settings, next, scope)).toEqual(value);
      expect(inMemory(session.start().settings, next, scope)).toEqual(value);

      if (newKeyOnly) return;
      const outside = structuredClone(session.disk(scope));
      const keys = legacy.split('.');
      const last = keys.pop()!;
      (at(outside, keys.join('.')) as Json)[last] = edit;
      session.write(scope, outside);
      settings.reload();
      expect(inMemory(settings, next, scope)).toEqual(edited);

      expect(settings.setValue(scope, next, undefined)).toBe(true);
      expect(at(session.disk(scope), legacy)).toBeUndefined();
      expect(at(session.disk(scope), next)).toBeUndefined();
      expect(inMemory(settings, next, scope)).toBeUndefined();
    },
  );

  it('keeps comments, unknown keys and the rest of the file', () => {
    const original = `{
  // before tools
  "tools": {
    "approvalMode": "plan", // the mode
    "custom": [1, 2]
  },
  "serve": { "maxSessions": 4 } // unknown to the kernel
}`;
    const session = open({ user: original });
    expect(session.text()).toBe(original);

    session.settings.setValue(
      'user',
      'general.defaultPermissionMode',
      'bypass_permissions',
    );
    expect(session.text()).toContain('// before tools');
    expect(session.text()).toContain('// the mode');
    expect(session.text()).toContain('// unknown to the kernel');
    expect(session.disk()).toEqual({
      tools: { approvalMode: 'yolo', custom: [1, 2] },
      serve: { maxSessions: 4 },
    });

    session.settings.setValue(
      'user',
      'general.defaultPermissionMode',
      undefined,
    );
    expect(session.text()).toContain('// before tools');
    expect(session.text()).toContain('// the mode');
    expect(session.disk()['tools']).toEqual({ custom: [1, 2] });
  });

  it('leaves the file alone when nothing changes', () => {
    const original = '{"tools":{"approvalMode":"yolo"},"general":{}}';
    const session = open({ user: original });
    session.settings.setValue(
      'user',
      'general.defaultPermissionMode',
      'bypass_permissions',
    );
    expect(session.text()).toBe(original);
  });

  it('keeps a value 0.28 cannot express under the new key until it can', () => {
    const session = open({ user: { tools: { approvalMode: 'yolo' } } });
    const { settings } = session;
    const path = 'general.defaultPermissionMode';

    settings.setValue('user', path, 'dont_ask');
    expect(session.disk()).toEqual({
      tools: { approvalMode: 'yolo' },
      general: { defaultPermissionMode: 'dont_ask' },
    });
    expect(inMemory(session.start().settings, path, 'user')).toBe('dont_ask');

    settings.setValue('user', path, 'auto');
    expect(at(session.disk(), 'tools.approvalMode')).toBe('auto');
    expect(at(session.disk(), path)).toBeUndefined();
  });

  it('never turns "block every hook URL" into 0.28\'s "allow every one"', () => {
    const session = open({
      user: { security: { allowedHttpHookUrls: ['https://one.example/*'] } },
    });
    session.settings.setValue('user', 'allowedHttpHookUrls', []);
    expect(session.disk()).toEqual({
      security: { allowedHttpHookUrls: ['https://one.example/*'] },
      allowedHttpHookUrls: [],
    });
    expect(inMemory(session.settings, 'allowedHttpHookUrls', 'user')).toEqual(
      [],
    );
  });

  it('changes only the command of a 0.28 status line', () => {
    const session = open({
      user: {
        ui: {
          statusLine: { type: 'command', command: 'a', refreshInterval: 3 },
        },
      },
    });
    session.settings.setValue('user', 'statusLine', {
      type: 'command',
      command: 'b',
    });
    expect(session.disk()).toEqual({
      ui: { statusLine: { type: 'command', command: 'b', refreshInterval: 3 } },
    });
  });

  it('does not delete a 0.28 value the kernel never showed', () => {
    const user = {
      general: { language: 'ja', outputLanguage: 'auto' },
      ui: { statusLine: { type: 'preset', items: ['model'] } },
    };
    const session = open({ user });
    for (const key of ['ui.language', 'language', 'statusLine']) {
      session.settings.setValue('user', key, undefined);
    }
    expect(session.disk()).toEqual(user);
  });

  it('keeps a 0.28 value it cannot show when the new key is deleted', () => {
    const ui = { statusLine: { type: 'preset', items: ['model'] } };
    const session = open({
      user: { ui, statusLine: { type: 'command', command: 'x' } },
    });
    session.settings.setValue('user', 'statusLine', undefined);
    expect(session.disk()).toEqual({ ui });
  });

  it('resets both keys even when they differ', () => {
    const session = open({
      user: {
        tools: { approvalMode: 'yolo' },
        general: { defaultPermissionMode: 'plan' },
      },
    });
    const path = 'general.defaultPermissionMode';
    session.settings.setValue('user', path, undefined);
    // Showing yolo after a reset would widen the permissions.
    expect(inMemory(session.settings, path, 'user')).toBeUndefined();
    expect(session.disk()).toEqual({ tools: {}, general: {} });
  });

  it('restores a 0.28 key that the edit of its container removed', () => {
    const session = open({ user: { general: { outputStyle: 'Concise' } } });
    session.settings.setValue('user', 'general', {
      defaultPermissionMode: 'accept_edits',
    });
    expect(session.disk()).toEqual({
      general: { outputStyle: 'Concise' },
      tools: { approvalMode: 'auto-edit' },
    });
  });

  it('turns cross-session messaging on with a policy and off its switch on reset', () => {
    const session = open({
      user: { agents: { crossSessionMessaging: false } },
    });
    const { settings } = session;
    const path = 'security.crossSessionInbound';
    expect(inMemory(settings, path, 'user')).toBe('refuse');

    settings.setValue('user', path, 'hold');
    expect(session.disk()).toEqual({
      agents: { crossSessionMessaging: true, crossSessionInbound: 'hold' },
    });

    session.write('user', { agents: { crossSessionMessaging: false } });
    settings.reload();
    settings.setValue('user', path, undefined);
    expect(session.disk()).toEqual({ agents: {} });
    expect(inMemory(settings, path, 'user')).toBeUndefined();
  });

  it('maps the Explore model only while it is the only field', () => {
    const session = open({ user: providers });
    const { settings } = session;
    const path = ['agents', 'overrides', 'Explore', 'modelConfig'];

    settings.setValue('user', [...path, 'model'], 'openai/qwen-max');
    expect(at(session.disk(), 'agents')).toEqual({
      builtin: { exploreModel: 'openai:qwen-max' },
    });

    settings.setValue('user', [...path, 'model'], undefined);
    expect(at(session.disk(), 'agents')).toEqual({ builtin: {} });

    settings.setValue('user', [...path, 'model'], 'openai/qwen-max');
    settings.setValue('user', [...path, 'temperature'], 1);
    expect(at(session.disk(), 'agents')).toEqual({
      builtin: { exploreModel: 'openai:qwen-max' },
      overrides: {
        Explore: { modelConfig: { model: 'openai/qwen-max', temperature: 1 } },
      },
    });

    settings.setValue('user', path.slice(0, 3), undefined);
    expect(at(session.disk(), path.join('.'))).toBeUndefined();
    expect(at(session.disk(), 'agents.builtin.exploreModel')).toBeUndefined();
  });

  it('reads an empty new key as unset and keeps the 0.28 value', () => {
    const session = open({
      user: {
        agents: {
          builtin: { exploreModel: 'inherit' },
          overrides: { Explore: { modelConfig: {} } },
        },
      },
    });
    expect(
      inMemory(
        session.settings,
        'agents.overrides.Explore.modelConfig',
        'user',
      ),
    ).toEqual({ model: 'inherit' });
    session.settings.setValue('user', 'serve.maxSessions', 2);
    expect(at(session.disk(), 'agents.builtin.exploreModel')).toBe('inherit');
  });

  it('deletes an entry named like an Object.prototype member', () => {
    const session = open({
      user: { mcpServers: { constructor: { command: 'a' } } },
    });
    expect(
      session.settings.setValue(
        'user',
        ['mcpServers', 'constructor'],
        undefined,
      ),
    ).toBe(true);
    expect(session.disk()).toEqual({ mcpServers: {} });
  });

  it('keeps an Explore model 0.28 cannot name under the new key', () => {
    const session = open({
      user: {
        providers: { mine: { baseUrl: 'https://m.example', model: 'm' } },
      },
    });
    const path = 'agents.overrides.Explore.modelConfig';
    session.settings.setValue('user', path, { model: 'mine/m' });
    expect(at(session.disk(), 'agents')).toEqual({
      overrides: { Explore: { modelConfig: { model: 'mine/m' } } },
    });
  });

  describe('files that have both keys', () => {
    const both = (mode: string) => ({
      tools: { approvalMode: 'yolo' },
      general: { defaultPermissionMode: mode, outputStyle: 'Concise' },
    });
    const path = 'general.defaultPermissionMode';

    it('drops a repeated new key at startup', () => {
      const session = open({ user: both('bypass_permissions') });
      expect(at(session.disk(), path)).toBeUndefined();

      session.write('user', { tools: { approvalMode: 'plan' } });
      session.settings.reload();
      expect(inMemory(session.settings, path, 'user')).toBe('plan');
    });

    it('drops a repeated new key at the next write', () => {
      const session = open({ user: {} });
      session.write('user', both('bypass_permissions'));
      session.settings.setValue('user', 'serve.maxSessions', 2);
      expect(at(session.disk(), path)).toBeUndefined();
      expect(at(session.disk(), 'tools.approvalMode')).toBe('yolo');
    });

    it('keeps a different new key until it is written', () => {
      const session = open({ user: both('plan') });
      session.settings.setValue('user', 'serve.maxSessions', 2);
      expect(session.disk()).toEqual({
        ...both('plan'),
        serve: { maxSessions: 2 },
      });

      session.settings.setValue('user', path, 'plan');
      expect(at(session.disk(), 'tools.approvalMode')).toBe('plan');
      expect(at(session.disk(), path)).toBeUndefined();
    });
  });

  it('moves a lone new key to the 0.28 key at the next write', () => {
    const session = open({ project: { outputStyle: 'Concise' } });
    session.settings.setValue('project', 'serve.maxSessions', 2);
    expect(session.disk('project')).toEqual({
      general: { outputStyle: 'Concise' },
      serve: { maxSessions: 2 },
    });
  });

  it('changes only the values in memory without a file to write', () => {
    const session = open({ user: { tools: { approvalMode: 'yolo' } } });
    const { settings } = session;
    Object.assign(settings.user, { readOnly: true });
    const before = session.text();
    settings.setValue('user', 'general.defaultPermissionMode', 'plan');
    expect(session.text()).toBe(before);
    expect(inMemory(settings, 'general.defaultPermissionMode', 'user')).toBe(
      'plan',
    );
  });
});

describe('write-back of model.name', () => {
  // As mainModelAnchor persists a choice.
  const select = (service: QwenSettingsService, name: string) =>
    service.peekUserSettingsSource()!.mutate((latest) => {
      const block = (latest['model'] ??= {}) as Json;
      if (block['name'] === name) return false;
      block['name'] = name;
      return true;
    });
  const selected = (service: QwenSettingsService) =>
    at(JSON.parse(service.peekUserSettingsSource()!.read()!), 'model.name');

  it.each([
    ['openai/qwen-max', { name: 'qwen-max', baseUrl: URL_A }, 'openai'],
    ['openai-2/qwen-max', { name: 'qwen-max', baseUrl: URL_B }, 'openai'],
    [
      'openai/openai/gpt-4o',
      { name: 'openai/gpt-4o', baseUrl: URL_A },
      'openai',
    ],
    ['anthropic/claude', { name: 'claude', baseUrl: '' }, 'anthropic'],
  ])('stores %s as 0.28 does and restores it', (key, model, authType) => {
    const session = open({ user: providers });
    select(session.service, key);
    expect(session.disk()['model']).toEqual(model);
    expect(at(session.disk(), 'security.auth.selectedType')).toBe(authType);
    expect(selected(session.service)).toBe(key);
    expect(selected(session.start().service)).toBe(key);

    const viaScope = open({ user: providers });
    viaScope.settings.setValue('user', 'model.name', key);
    expect(viaScope.disk()['model']).toEqual(model);
    expect(inMemory(viaScope.settings, 'model.name', 'user')).toBe(key);
  });

  it('follows a 0.28 choice, including a bare id with a display name', () => {
    const session = open({
      user: { ...providers, model: { name: 'qwen-max', baseUrl: URL_B } },
    });
    expect(selected(session.service)).toBe('openai-2/qwen-max');
    session.write('user', { ...session.disk(), model: { name: 'qwen-max' } });
    session.service.invalidateAll();
    expect(selected(session.service)).toBe('openai/qwen-max');
  });

  it('gives an id without an endpoint to the entry without one', () => {
    const session = open({
      user: {
        modelProviders: {
          openai: [
            { id: 'm', baseUrl: URL_A, envKey: 'KEY_A' },
            { id: 'm', envKey: 'KEY_B' },
          ],
        },
        security: { auth: { selectedType: 'openai' } },
        model: { name: 'm', baseUrl: '' },
      },
    });
    expect(selected(session.service)).toBe('openai-2/m');
    select(session.service, 'openai/m');
    expect(session.disk()['model']).toEqual({ name: 'm', baseUrl: URL_A });
    select(session.service, 'openai-2/m');
    expect(session.disk()['model']).toEqual({ name: 'm', baseUrl: '' });
  });

  it('selects the Qwen account again with one of its models', () => {
    const name = 'qwen-subscription/qwen3.8-max';
    const session = open({
      user: {
        ...providers,
        providers: {
          openai: { baseUrl: URL_A, model: 'qwen-max' },
          'qwen-subscription': {
            baseUrl: 'https://account.example',
            models: [{ model: 'qwen3.8-max' }],
          },
        },
        security: { auth: { selectedType: 'qwen-subscription' } },
        model: { name },
      },
    });
    const authType = () => at(session.disk(), 'security.auth.selectedType');
    select(session.service, 'openai/qwen-max');
    expect(authType()).toBe('openai');
    select(session.service, name);
    expect(authType()).toBe('qwen-subscription');
    // As 0.28 stores it.
    expect(session.disk()['model']).toEqual({
      name: 'qwen3.8-max',
      baseUrl: SUBSCRIPTION_URL,
    });
    expect(selected(session.service)).toBe(name);
  });

  it('keeps the current model when an account signs in', () => {
    const session = open({
      user: { ...providers, model: { name: 'qwen-max', baseUrl: URL_A } },
    });
    const type = 'security.auth.selectedType';
    session.settings.setValue('user', type, 'qoder-oauth');
    expect(selected(session.service)).toBe('openai/qwen-max');

    session.settings.setValue('user', 'serve.maxSessions', 1);
    expect(at(session.disk(), type)).toBe('qoder-oauth');
    expect(selected(session.start().service)).toBe('openai/qwen-max');
  });

  it('keeps the account type when another setting is written', () => {
    const user = {
      ...providers,
      security: { auth: { selectedType: 'qoder-oauth' } },
      model: { name: 'openai/qwen-max' },
    };
    const session = open({ user });
    session.settings.setValue('user', 'serve.maxSessions', 1);
    expect(at(session.disk(), 'security')).toEqual(user.security);
    expect(session.disk()['model']).toEqual(user.model);
  });

  it('keeps the kernel name of a model 0.28 has no entry for', () => {
    const user = {
      ...providers,
      providers: { mine: { baseUrl: 'https://m.example', model: 'm' } },
      model: { name: 'qwen-max', baseUrl: URL_A },
    };
    const session = open({ user });
    select(session.service, 'mine/m');
    expect(session.disk()['model']).toEqual({ name: 'mine/m' });
    expect(at(session.disk(), 'security.auth.selectedType')).toBe('openai');
    expect(selected(session.service)).toBe('mine/m');
  });

  it('names an account model of 0.28 and leaves the file alone', () => {
    const user = {
      ...providers,
      security: { auth: { selectedType: 'qwen-subscription' } },
      model: { name: 'qwen-max', baseUrl: '' },
    };
    const session = open({ user });
    expect(selected(session.service)).toBe('qwen-subscription/qwen-max');
    session.settings.setValue('user', 'serve.maxSessions', 1);
    expect(session.disk()['model']).toEqual(user.model);
  });

  it.each(['project', 'local'] as const)(
    'keeps the providers of a %s file as they are',
    (scope) => {
      const own = {
        mine: {
          baseUrl: URL_A,
          apiKey: 'sk-project',
          displayName: 'Mine',
          unknown: [1],
          models: [{ model: 'm' }],
        },
      };
      const session = open({
        [scope]: { ...providers, fastModel: 'claude', providers: own },
      });
      session.settings.setValue(scope, 'outputStyle', 'Concise');
      const disk = session.disk(scope);
      expect(JSON.stringify(disk['providers'])).toBe(JSON.stringify(own));
      expect(disk['modelProviders']).toEqual(providers.modelProviders);
      expect(disk).not.toHaveProperty('env');
    },
  );

  it('keeps a Qoder sign-in whichever model is chosen', () => {
    const security = { auth: { selectedType: 'qoder-oauth' } };
    const session = open({
      user: { ...providers, security, model: { name: 'auto' } },
    });
    for (const name of ['openai/qwen-max', 'qwen-max']) {
      select(session.service, name);
      expect(session.disk()['model']).toEqual({ name });
      expect(session.disk()['security']).toEqual(security);
      // `qwen-max` is the account's own, not the one of `openai`.
      expect(selected(session.start().service)).toBe(name);
    }
  });

  it('prefers the selected type among providers of one endpoint', () => {
    const entry = [{ id: 'x', baseUrl: URL_A, envKey: 'KEY_A' }];
    const session = open({
      user: {
        modelProviders: { anthropic: entry, openai: entry },
        security: { auth: { selectedType: 'openai' } },
        model: { name: 'x', baseUrl: URL_A },
      },
    });
    expect(selected(session.service)).toBe('openai/x');
    select(session.service, 'anthropic/x');
    expect(at(session.disk(), 'security.auth.selectedType')).toBe('anthropic');
    expect(selected(session.service)).toBe('anthropic/x');
  });

  it('keeps a kernel name that is also an id of another provider', () => {
    const session = open({
      user: {
        providers: {
          other: { baseUrl: URL_B, model: 'openai/gpt-4o' },
          openai: { baseUrl: URL_A, model: 'gpt-4o' },
        },
        model: { name: 'openai/gpt-4o' },
      },
    });
    expect(selected(session.service)).toBe('openai/gpt-4o');
  });

  it('moves a kernel name to the 0.28 form at the next write', () => {
    const session = open({
      user: { ...providers, model: { name: 'openai/qwen-max' } },
    });
    session.settings.setValue('user', 'serve.maxSessions', 1);
    expect(session.disk()['model']).toEqual({
      name: 'qwen-max',
      baseUrl: URL_A,
    });
    expect(selected(session.service)).toBe('openai/qwen-max');
  });

  it('finds user models from a project file with its own providers', () => {
    const session = open({
      user: {
        modelProviders: {
          openai: [
            { id: 'm', baseUrl: URL_A, envKey: 'KEY_A' },
            { id: 'm', envKey: 'KEY_B' },
          ],
        },
      },
      project: {
        modelProviders: {
          anthropic: [{ id: 'x', baseUrl: URL_A, envKey: 'KEY_C' }],
        },
        model: { name: 'm', baseUrl: '' },
      },
    });
    expect(inMemory(session.settings, 'model.name', 'project')).toBe(
      'openai-2/m',
    );
  });

  it('uses the user providers for a project file', () => {
    const session = open({
      user: providers,
      project: { model: { name: 'qwen-max', baseUrl: URL_B } },
    });
    const { settings } = session;
    expect(inMemory(settings, 'model.name', 'project')).toBe(
      'openai-2/qwen-max',
    );
    settings.setValue('project', 'model.name', 'openai/qwen-max');
    expect(session.disk('project')).toEqual({
      model: { name: 'qwen-max', baseUrl: URL_A },
    });
  });

  it('deletes the paired endpoint with the name', () => {
    const session = open({
      user: { ...providers, model: { name: 'qwen-max', baseUrl: URL_A } },
    });
    session.settings.setValue('user', 'model.name', undefined);
    expect(session.disk()['model']).toEqual({});
  });

  it('writes nothing for a choice that is already stored', () => {
    const session = open({
      user: { ...providers, model: { name: 'qwen-max', baseUrl: URL_A } },
    });
    const before = session.text();
    select(session.service, 'openai/qwen-max');
    expect(session.text()).toBe(before);
  });
});

describe('write-back of model.preferences', () => {
  const legacyKey = `openai/qwen-max#${sha(URL_A)}`;
  const save = (service: QwenSettingsService, key: string, entry: Json) =>
    service.peekUserSettingsSource()!.mutate((latest) => {
      const model = (latest['model'] ??= {}) as Json;
      const preferences = (model['preferences'] ??= {}) as Json;
      preferences[key] = entry;
      return true;
    });
  const loaded = (service: QwenSettingsService) =>
    at(
      JSON.parse(service.peekUserSettingsSource()!.read()!),
      'model.preferences',
    );
  const withPreferences = (preferences: Json) => ({
    ...providers,
    model: { preferences },
  });

  it('converts keys and reasoning both ways', () => {
    const session = open({ user: providers });
    const thinking = { type: 'adaptive' };
    save(session.service, 'openai/qwen-max', {
      reasoning: { effort: 'high', thinking },
      contextWindow: 1000,
      maxTokens: 50,
    });
    expect(at(session.disk(), 'model.preferences')).toEqual({
      [legacyKey]: {
        reasoning: { effort: 'high', enabled: true, thinking },
        contextWindow: 1000,
        maxTokens: 50,
      },
    });
    expect(loaded(session.service)).toMatchObject({
      'openai/qwen-max': { reasoning: { effort: 'high', thinking } },
    });

    save(session.service, 'openai/qwen-max', {
      reasoning: { thinking: { type: 'disabled' } },
    });
    // 0.28 keeps the effort it would use once reasoning is on again.
    expect(at(session.disk(), 'model.preferences')).toEqual({
      [legacyKey]: { reasoning: { enabled: false, effort: 'high' } },
    });
    expect(loaded(session.service)).toEqual({
      'openai/qwen-max': { reasoning: { enabled: false } },
    });
  });

  it('lets a later 0.28 switch win over a stale thinking mode', () => {
    const session = open({
      user: withPreferences({
        [legacyKey]: {
          reasoning: { enabled: false, thinking: { type: 'adaptive' } },
        },
      }),
    });
    expect(loaded(session.service)).toEqual({
      'openai/qwen-max': { reasoning: { enabled: false } },
    });
  });

  it('lets a 0.28 switch turn stale disabled thinking back on', () => {
    const session = open({
      user: withPreferences({
        [legacyKey]: {
          reasoning: { enabled: true, thinking: { type: 'disabled' } },
        },
      }),
    });
    expect(loaded(session.service)).toEqual({
      'openai/qwen-max': { reasoning: { enabled: true } },
    });
  });

  it('keeps entries it cannot match and fields it does not know', () => {
    const session = open({
      user: withPreferences({
        [`openai/gone#${sha(URL_A)}`]: { contextWindow: 5 },
        [legacyKey]: { contextWindow: 5, future: true },
      }),
    });
    save(session.service, 'mine/m', { contextWindow: 6 });
    expect(at(session.disk(), 'model.preferences')).toEqual({
      [`openai/gone#${sha(URL_A)}`]: { contextWindow: 5 },
      [legacyKey]: { contextWindow: 5, future: true },
      'mine/m': { contextWindow: 6 },
    });
  });

  it('merges a kernel entry into the 0.28 one when it is written', () => {
    const session = open({
      user: withPreferences({
        [legacyKey]: { contextWindow: 5 },
        'openai/qwen-max': { contextWindow: 7 },
      }),
    });
    expect(loaded(session.service)).toEqual({
      'openai/qwen-max': { contextWindow: 7 },
    });
    save(session.service, 'openai/qwen-max', { contextWindow: 8 });
    expect(at(session.disk(), 'model.preferences')).toEqual({
      [legacyKey]: { contextWindow: 8 },
    });
  });

  it('converts those of the Qwen subscription', () => {
    const key = `qwen-subscription/qwen3.8-max#${sha(SUBSCRIPTION_URL)}`;
    const session = open({
      user: {
        security: { auth: { selectedType: 'qwen-subscription' } },
        model: { preferences: { [key]: { contextWindow: 5 } } },
      },
    });
    expect(loaded(session.service)).toEqual({
      'qwen-subscription/qwen3.8-max': { contextWindow: 5 },
    });
    save(session.service, 'qwen-subscription/qwen3.8-max', {
      contextWindow: 6,
    });
    expect(at(session.disk(), 'model.preferences')).toEqual({
      [key]: { contextWindow: 6 },
    });
  });

  it.each([
    ['', 'openai/m'],
    [URL_A, `openai/m#${sha(URL_A)}`],
  ])('uses the key of a file with only security.auth (%j)', (baseUrl, key) => {
    const session = open({
      user: {
        security: { auth: { selectedType: 'openai', apiKey: 'k', baseUrl } },
        model: { name: 'm', preferences: { [key]: { contextWindow: 5 } } },
      },
    });
    expect(loaded(session.service)).toEqual({
      'openai/m': { contextWindow: 5 },
    });
    save(session.service, 'openai/m', { contextWindow: 6 });
    expect(at(session.disk(), 'model.preferences')).toEqual({
      [key]: { contextWindow: 6 },
    });
  });

  it('drops a repeated kernel entry at startup', () => {
    const session = open({
      user: withPreferences({
        [legacyKey]: { contextWindow: 5 },
        'openai/qwen-max': { contextWindow: 5 },
      }),
    });
    expect(at(session.disk(), 'model.preferences')).toEqual({
      [legacyKey]: { contextWindow: 5 },
    });
  });

  it('leaves a differing pair alone when another entry is written', () => {
    const pair = {
      [legacyKey]: { contextWindow: 5 },
      'openai/qwen-max': { contextWindow: 7 },
    };
    const session = open({ user: withPreferences(pair) });
    save(session.service, 'mine/m', { contextWindow: 6 });
    expect(at(session.disk(), 'model.preferences')).toEqual({
      ...pair,
      'mine/m': { contextWindow: 6 },
    });
  });

  it.each(['project', 'local'] as const)(
    'uses the user providers for the %s file',
    (scope) => {
      const session = open({ user: providers });
      session.service
        .getProjectSettingsSources(session.paths.project, session.paths.local)
        [scope].mutate((latest) => {
          latest['model'] = {
            preferences: { 'openai/qwen-max': { contextWindow: 6 } },
          };
          return true;
        });
      expect(at(session.disk(scope), 'model.preferences')).toEqual({
        [legacyKey]: { contextWindow: 6 },
      });
    },
  );

  it('keeps providers apart that differ only in their credentials', () => {
    const entry = { id: 'qwen-max', baseUrl: URL_A };
    const session = open({
      user: {
        modelProviders: {
          openai: [
            { ...entry, envKey: 'KEY_A' },
            { ...entry, envKey: 'KEY_B' },
          ],
        },
      },
    });
    save(session.service, 'openai/qwen-max', { contextWindow: 1 });
    save(session.service, 'openai-2/qwen-max', { contextWindow: 2 });
    // 0.28 has one key for both, which goes to the first.
    expect(at(session.disk(), 'model.preferences')).toEqual({
      [legacyKey]: { contextWindow: 1 },
      'openai-2/qwen-max': { contextWindow: 2 },
    });
    expect(loaded(session.service)).toEqual({
      'openai/qwen-max': { contextWindow: 1 },
      'openai-2/qwen-max': { contextWindow: 2 },
    });

    session.settings.setValue('user', 'model.name', 'openai-2/qwen-max');
    expect(at(session.disk(), 'model.name')).toBe('openai-2/qwen-max');
    session.settings.setValue(
      'user',
      ['model', 'preferences', 'openai-2/qwen-max'],
      undefined,
    );
    expect(at(session.disk(), 'model.preferences')).toEqual({
      [legacyKey]: { contextWindow: 1 },
    });
  });

  it('deletes the 0.28 entry with the kernel one', () => {
    const session = open({
      user: withPreferences({ [legacyKey]: { contextWindow: 5 } }),
    });
    session.settings.setValue(
      'user',
      ['model', 'preferences', 'openai/qwen-max'],
      undefined,
    );
    expect(at(session.disk(), 'model.preferences')).toEqual({});
  });
});

describe('values that exist only in memory', () => {
  it('never reach the disk', () => {
    const session = open(
      {
        user: {
          ...providers,
          general: { outputStyle: '${STYLE}' },
          model: { name: 'qwen-max', baseUrl: URL_A },
        },
      },
      { cliModel: 'undeclared', envAuth: true, env: { KEY_A: 'sk-secret' } },
    );
    // The kernel does see them.
    const read = session.service.peekUserSettingsSource()!.read();
    expect(read).toContain('undeclared');
    session.service.peekUserSettingsSource()!.mutate((latest) => {
      (latest as Json)['model'] = { name: 'openai/openai/gpt-4o' };
      return true;
    });
    session.settings.setValue('user', 'ui.language', 'en');
    expect(session.text()).not.toMatch(/sk-|undeclared/);
    expect(at(session.disk(), 'modelProviders')).toEqual(
      providers.modelProviders,
    );
    expect(session.disk()).not.toHaveProperty('providers');
    expect(at(session.disk(), 'general.outputStyle')).toBe('${STYLE}');
  });

  it('keep a first-format usage statistics opt-out across writes', () => {
    const session = open({ user: { usageStatisticsEnabled: false } });
    const { settings } = session;
    const path = 'privacy.usageStatisticsEnabled';
    expect(inMemory(settings, path, 'user')).toBe(false);

    settings.setValue('user', 'ui.language', 'en');
    settings.setValue('user', 'privacy.other', 1);
    settings.setValue('user', path, undefined);
    expect(session.disk()).toEqual({
      usageStatisticsEnabled: false,
      general: { language: 'en' },
      privacy: { other: 1 },
    });
    expect(inMemory(settings, path, 'user')).toBe(false);
    expect(inMemory(session.start().settings, path, 'user')).toBe(false);

    settings.setValue('user', path, true);
    expect(inMemory(session.start().settings, path, 'user')).toBe(true);
  });

  it('do not create a settings file for environment auth', () => {
    const session = open(
      {},
      {
        envAuth: true,
        env: {
          OPENAI_API_KEY: 'sk-env',
          OPENAI_BASE_URL: URL_A,
          OPENAI_MODEL: 'env-model',
        },
      },
    );
    expect(existsSync(session.paths.user)).toBe(false);
    session.settings.setValue('user', 'ui.language', 'en');
    expect(session.disk()).toEqual({ general: { language: 'en' } });
  });

  it('concatenates context.includeDirectories across user and project layers in order', () => {
    const session = open({
      user: { context: { includeDirectories: ['/u'] } },
      project: { context: { includeDirectories: ['/w'] } },
    });
    expect(
      at(session.settings.merged, 'permissions.additionalDirectories'),
    ).toEqual(['/u', '/w']);
    session.settings.setValue('project', 'permissions.additionalDirectories', [
      '/w2',
    ]);
    expect(
      at(session.settings.merged, 'permissions.additionalDirectories'),
    ).toEqual(['/u', '/w2']);
    expect(at(session.disk('user'), 'context.includeDirectories')).toEqual([
      '/u',
    ]);
    expect(at(session.disk('project'), 'context.includeDirectories')).toEqual([
      '/w2',
    ]);
  });
});
