/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ChatCompletionsTransport,
  CustomProviderManager,
  ModelTransportManager,
  Storage,
} from '@qwen-code/core';
import type { SettingsService } from '@qwen-code/resource';
import { withEnvOpenAIProviders } from './framework-factory.js';
import { customEnvKey } from './legacy-providers-writeback.js';
import { stripJsonc } from './legacy-settings-migration.js';
import {
  QwenSettingsService,
  type QwenSettingsOptions,
} from './settings-preparation.js';

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const roots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function open(content: string | Json, options: QwenSettingsOptions = {}) {
  const root = mkdtempSync(join(tmpdir(), 'qwen-providers-'));
  roots.push(root);
  const userDir = join(root, 'home', '.qwen');
  const projectDir = join(root, 'repo');
  mkdirSync(userDir, { recursive: true });
  mkdirSync(projectDir);
  const path = join(userDir, 'settings.json');
  vi.spyOn(Storage, 'getGlobalSettingsPath').mockReturnValue(path);
  const write = (value: string | Json) =>
    writeFileSync(
      path,
      typeof value === 'string' ? value : JSON.stringify(value, null, 2),
    );
  write(content);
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
    const settings = service.resolve({ projectPath: projectDir });
    return {
      service,
      settings,
      manager: new CustomProviderManager(service),
      providers: () => settings.merged.providers as Json,
      set: (id: string, value: unknown) =>
        expect(settings.setValue('user', ['providers', id], value)).toBe(true),
    };
  };
  const text = () => readFileSync(path, 'utf8');
  const disk = (): Json => JSON.parse(stripJsonc(text()));
  return { ...start(), start, write, text, disk, path };
}

const URL_A = 'https://a.example/v1';
const URL_B = 'https://b.example/v1';

describe('write-back of providers', () => {
  it('signs in under a bucket of its own, with the key in env', () => {
    const session = open({});
    const provider = {
      protocol: 'openai',
      baseUrl: URL_A,
      apiKey: 'sk-new',
      displayName: 'DeepSeek',
      models: [
        {
          model: 'chat',
          displayName: 'Chat',
          contextWindow: 1000,
          capabilities: { vision: true, thinking: { modes: ['enabled'] } },
        },
        { model: 'plain', maxOutputTokens: 9 },
      ],
    };
    session.set('deepseek', provider);
    session.settings.setValue('user', 'security.auth.selectedType', 'openai');
    session.settings.setValue('user', 'model.name', 'deepseek/chat');

    const envKey = customEnvKey('openai', URL_A);
    expect(session.disk()).toEqual({
      modelProviders: {
        deepseek: [
          {
            id: 'chat',
            name: 'Chat',
            baseUrl: URL_A,
            envKey,
            generationConfig: { contextWindowSize: 1000 },
            capabilities: { vision: true },
          },
          { id: 'plain', baseUrl: URL_A, envKey },
        ],
      },
      providerProtocol: { deepseek: 'openai' },
      env: { [envKey]: 'sk-new' },
      // What 0.28 has no place for, without the key.
      providers: {
        deepseek: {
          protocol: 'openai',
          baseUrl: URL_A,
          displayName: 'DeepSeek',
          models: [
            {
              model: 'chat',
              capabilities: { thinking: { modes: ['enabled'] } },
            },
            { model: 'plain', maxOutputTokens: 9 },
          ],
        },
      },
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'chat', baseUrl: URL_A },
    });
    for (const { providers, settings } of [session, session.start()]) {
      expect(providers()).toEqual({
        deepseek: { ...provider, model: 'chat' },
      });
      expect(settings.merged.model?.name).toBe('deepseek/chat');
    }
  });

  it.each([
    [
      'responses',
      { protocol: 'openai-responses' },
      'openai',
      { wireApi: 'responses' },
    ],
    [
      'anthropic',
      { protocol: 'anthropic', authType: 'api-key' },
      'anthropic',
      {},
    ],
    [
      'gemini',
      { protocol: 'gemini', authType: 'google-api-key' },
      'gemini',
      {},
    ],
  ])('round-trips a %s provider', (_name, fields, protocol, entry) => {
    const session = open({});
    const provider = {
      ...fields,
      baseUrl: URL_A,
      apiKey: 'sk-new',
      models: [{ model: 'm' }],
    };
    session.set('mine', provider);
    const envKey = customEnvKey(protocol as 'openai', URL_A);
    expect(session.disk()).toEqual({
      modelProviders: { mine: [{ id: 'm', baseUrl: URL_A, envKey, ...entry }] },
      providerProtocol: { mine: protocol },
      env: { [envKey]: 'sk-new' },
    });
    expect(session.start().providers()).toEqual({
      mine: { ...provider, model: 'm' },
    });
  });

  it('keeps every other entry, comment and unknown field', () => {
    const session = open(`{
  // mine
  "modelProviders": {
    "openai": [
      // first
      {
        "id": "a", // the id
        "baseUrl": "${URL_A}", "envKey": "KEY_A", "description": "old",
        "generationConfig": { "timeout": 5 /* slow */, "contextWindowSize": 1 }
      },
      // speech
      { "id": "voice", "baseUrl": "${URL_A}", "envKey": "KEY_A", "voiceOnly": true },
      { "id": "video", "baseUrl": "${URL_A}", "envKey": "KEY_A", "videoOnly": true },
      // second
      { "id": "b", /* the other */ "baseUrl": "${URL_B}", "envKey": "KEY_B" }
    ]
  }
}`);
    const first = session.providers()['openai'];
    expect(first.models).toEqual([{ model: 'a', contextWindow: 1 }]);
    session.set('openai', {
      ...first,
      models: [{ model: 'a', contextWindow: 2 }, { model: 'new' }],
    });
    const [a, , , b, added] = session.disk()['modelProviders'].openai;
    expect(a).toEqual({
      id: 'a',
      baseUrl: URL_A,
      envKey: 'KEY_A',
      description: 'old',
      generationConfig: { timeout: 5, contextWindowSize: 2 },
    });
    expect(b.id).toBe('b');
    expect(added).toEqual({ id: 'new', baseUrl: URL_A, envKey: 'KEY_A' });
    for (const comment of [
      '// mine',
      '// first',
      '// the id',
      '/* slow */',
      '// speech',
      '// second',
      '/* the other */',
    ]) {
      expect(session.text()).toContain(comment);
    }

    // The other provider keeps its id for this session.
    session.set('openai', undefined);
    expect(session.disk()['modelProviders'].openai).toMatchObject([
      { id: 'voice' },
      { id: 'video' },
      { id: 'b' },
    ]);
    expect(session.text()).toContain('/* the other */');
    expect(Object.keys(session.providers())).toEqual(['openai-2']);
    session.set('openai-2', {
      ...session.providers()['openai-2'],
      baseUrl: URL_A,
    });
    expect(Object.keys(session.providers())).toEqual(['openai-2']);
    expect(session.disk()['modelProviders'].openai[2].baseUrl).toBe(URL_A);
  });

  it('removes a bucket, its protocol and its own key with the last model', () => {
    const provider = {
      protocol: 'openai',
      baseUrl: URL_A,
      apiKey: 'sk-new',
      models: [{ model: 'm' }],
    };
    const session = open({ env: { OTHER: '1' } });
    session.set('mine', provider);
    session.set('mine', undefined);
    expect(session.disk()).toEqual({ env: { OTHER: '1' } });
    expect(session.providers()).toBeUndefined();

    // Another user of the variable keeps it.
    session.set('mine', provider);
    const envKey = customEnvKey('openai', URL_A);
    session.settings.setValue('user', 'mcpServers', {
      s: { command: 'x', env: { K: `\${${envKey}}` } },
    });
    session.set('mine', undefined);
    expect(session.disk()['env']).toEqual({ OTHER: '1', [envKey]: 'sk-new' });
  });

  it('never writes a key that was only resolved in memory', () => {
    vi.stubEnv('QWEN_TEST_KEY', 'sk-shell');
    const session = open({
      modelProviders: {
        openai: [{ id: 'm', baseUrl: URL_A, envKey: 'QWEN_TEST_KEY' }],
      },
    });
    const provider = session.providers()['openai'];
    expect(provider.apiKey).toBe('sk-shell');
    session.set('openai', { ...provider, displayName: 'Mine' });
    // Not expressible at all, so the provider stays whole.
    session.set('openai-x', {
      ...provider,
      apiKey: '${QWEN_TEST_KEY}',
      models: [],
      model: undefined,
      type: 'alibaba',
    });
    expect(session.text()).not.toContain('sk-shell');
    expect(session.disk()['modelProviders'].openai[0].envKey).toBe(
      'QWEN_TEST_KEY',
    );
    expect(session.disk()['providers']['openai-x'].apiKey).toBe(
      '${QWEN_TEST_KEY}',
    );

    // A new key must not lose to the exported one.
    session.set('openai', { ...provider, apiKey: 'sk-typed' });
    const { envKey } = session.disk()['modelProviders'].openai[0];
    expect(session.disk()['env']).toEqual({ [envKey]: 'sk-typed' });
    expect(envKey).toMatch(/^QWEN_CUSTOM_API_KEY_/);
    expect(session.providers()['openai'].apiKey).toBe('sk-typed');
  });

  it('replaces a key in place unless something else uses it', () => {
    const entry = { id: 'm', baseUrl: URL_A, envKey: 'KEY_A' };
    const session = open({
      env: { KEY_A: 'sk-old' },
      modelProviders: { openai: [entry] },
    });
    const change = (apiKey: string) =>
      session.set('openai', { ...session.providers()['openai'], apiKey });
    change('sk-second');
    expect(session.disk()['env']).toEqual({ KEY_A: 'sk-second' });
    expect(session.providers()['openai'].apiKey).toBe('sk-second');

    session.write({
      env: { KEY_A: 'sk-second' },
      modelProviders: {
        openai: [entry, { ...entry, id: 'voice', voiceOnly: true }],
      },
    });
    session.settings.reload();
    change('sk-third');
    const envKey = customEnvKey('openai', URL_A);
    expect(session.disk()['env']).toEqual({
      KEY_A: 'sk-second',
      [envKey]: 'sk-third',
    });
  });

  it('does not replace a default key that another entry falls back to', () => {
    vi.stubEnv('OPENAI_API_KEY', 'sk-old');
    const session = open({
      env: { OPENAI_API_KEY: 'sk-old' },
      modelProviders: {
        openai: [
          { id: 'a', baseUrl: URL_A },
          { id: 'b', baseUrl: URL_B },
        ],
      },
    });
    session.set('openai', {
      ...session.providers()['openai'],
      apiKey: 'sk-new',
    });
    expect(session.disk()['env']['OPENAI_API_KEY']).toBe('sk-old');
    expect(session.providers()).toMatchObject({
      openai: { apiKey: 'sk-new' },
      'openai-2': { apiKey: 'sk-old' },
    });
  });

  it('keeps extra fields with their key when a restart renumbers', () => {
    const session = open({
      modelProviders: {
        openai: ['1', '2', '3'].map((n) => ({
          id: `m${n}`,
          baseUrl: URL_A,
          envKey: `K${n}`,
        })),
      },
    });
    for (const id of ['openai', 'openai-2', 'openai-3']) {
      const provider = session.providers()[id];
      session.set(id, { ...provider, displayName: `Has ${provider.model}` });
    }
    session.set('openai', undefined);
    const restarted = session.start();
    expect(restarted.providers()).toMatchObject({
      openai: { model: 'm2', displayName: 'Has m2' },
      'openai-2': { model: 'm3', displayName: 'Has m3' },
    });
    expect(restarted.providers()['openai']).not.toHaveProperty('envKey');
    restarted.set('openai-2', {
      ...restarted.providers()['openai-2'],
      displayName: 'New',
    });
    expect(session.start().providers()).toMatchObject({
      openai: { displayName: 'Has m2' },
      'openai-2': { displayName: 'New' },
    });
  });

  it('shows the auth type that a model choice sets as providers move', () => {
    const session = open({
      security: { auth: { selectedType: 'openai' } },
      providers: {
        lone: {
          protocol: 'anthropic',
          baseUrl: URL_A,
          apiKey: 'sk-1',
          models: [{ model: 'm' }],
        },
      },
    });
    session.settings.setValue('user', 'model.name', 'lone/m');
    expect(session.disk()['security'].auth.selectedType).toBe('anthropic');
    expect(session.settings.merged.security?.auth?.selectedType).toBe(
      'anthropic',
    );
  });

  it.each([
    ['the shell, same value', 'sk-old', {}],
    ['the shell, another value', 'sk-shell', {}],
    ['the environment at startup', undefined, { KEY_A: 'sk-old' }],
  ])('uses a new variable when %s sets the old one', (_name, shell, env) => {
    if (shell) vi.stubEnv('KEY_A', shell);
    const session = open(
      {
        env: { KEY_A: 'sk-old' },
        modelProviders: {
          openai: [{ id: 'm', baseUrl: URL_A, envKey: 'KEY_A' }],
        },
      },
      shell ? {} : { envAuth: true, env },
    );
    const change = (apiKey: string) => {
      session.set('openai', { ...session.providers()['openai'], apiKey });
      for (const { providers } of [session, session.start()]) {
        expect(providers()['openai'].apiKey).toBe(apiKey);
      }
    };
    change('sk-new');
    const envKey = customEnvKey('openai', URL_A);
    expect(session.disk()['env']).toEqual({
      KEY_A: 'sk-old',
      [envKey]: 'sk-new',
    });
    change('sk-newer');
    expect(session.disk()['env'][envKey]).toBe('sk-newer');
  });

  it('keeps a variable that a padded envKey uses', () => {
    const envKey = customEnvKey('openai', URL_A);
    const session = open({
      env: { [envKey]: 'sk-shared' },
      modelProviders: {
        one: [{ id: 'm', baseUrl: URL_A, envKey }],
        two: [{ id: 'n', baseUrl: URL_A, envKey: ` ${envKey} ` }],
      },
      providerProtocol: { one: 'openai', two: 'openai' },
    });
    session.set('one', undefined);
    expect(session.providers()['two'].apiKey).toBe('sk-shared');
    session.set('two', { ...session.providers()['two'], apiKey: '' });
    expect(session.disk()).not.toHaveProperty(['env', envKey]);
  });

  it('removes a cleared key but not the 0.28 entry', () => {
    const entry = { id: 'm', baseUrl: URL_A, envKey: 'KEY_A' };
    const seed = (extra: Json = {}) =>
      open({
        env: { KEY_A: 'sk-old', OTHER: '1' },
        modelProviders: { openai: [entry] },
        ...extra,
      });
    const clear = (session: ReturnType<typeof open>) =>
      session.set('openai', { ...session.providers()['openai'], apiKey: '' });
    const session = seed();
    clear(session);
    expect(session.text()).not.toContain('sk-old');
    expect(session.disk()).toMatchObject({
      env: { OTHER: '1' },
      modelProviders: { openai: [entry] },
    });
    expect(session.start().providers()).toMatchObject({
      openai: { apiKey: '' },
    });

    const shared = seed({ mcpServers: { s: { env: { K: '$KEY_A' } } } });
    clear(shared);
    expect(shared.disk()['env'].KEY_A).toBe('sk-old');
  });

  it('stores an endpoint without the spaces around it', () => {
    const session = open({});
    session.set('mine', {
      baseUrl: ` ${URL_A} `,
      apiKey: 'sk-new',
      displayName: 'Mine',
      models: [{ model: 'm' }],
    });
    expect(session.disk()['modelProviders'].mine[0].baseUrl).toBe(URL_A);
    expect(session.disk()['providers'].mine).not.toHaveProperty('apiKey');
    expect(session.start().providers()['mine'].displayName).toBe('Mine');
  });

  it('does not let a deleted provider take its id back', () => {
    const entry = (id: string) => ({
      id,
      baseUrl: `https://${id}.example/v1`,
      envKey: 'K',
    });
    const session = open({
      modelProviders: { openai: [entry('a'), entry('b')] },
    });
    const reload = (...ids: string[]) => {
      session.write({ modelProviders: { openai: ids.map(entry) } });
      session.settings.reload();
      return Object.fromEntries(
        Object.entries(session.providers()).map(([id, p]) => [p.model, id]),
      );
    };
    session.set('openai', undefined);
    expect(reload('b', 'c')).toEqual({ b: 'openai-2', c: 'openai' });
    expect(reload('a', 'b', 'c')).toEqual({
      a: 'openai-3',
      b: 'openai-2',
      c: 'openai',
    });
  });

  it('shows the provider of security.auth once no chat model is declared', () => {
    const session = open({
      security: { auth: { apiKey: 'sk-auth', baseUrl: URL_A } },
      model: { name: 'm' },
      modelProviders: { mine: [{ id: 'x', baseUrl: URL_B, envKey: 'K' }] },
      providerProtocol: { mine: 'openai' },
    });
    expect(Object.keys(session.providers())).toEqual(['mine']);
    session.set('mine', undefined);
    expect(session.disk()).not.toHaveProperty('modelProviders');
    for (const { providers } of [session, session.start()]) {
      expect(providers()).toMatchObject({ openai: { apiKey: 'sk-auth' } });
    }
    // 0.28 leaves the bucket behind.
    session.write({ ...session.disk(), modelProviders: { mine: [] } });
    expect(session.start().providers()).toHaveProperty('openai');
  });

  it('refreshes every setting it stored', () => {
    const session = open({
      modelProviders: {
        openai: [
          { id: 'm', baseUrl: URL_A, envKey: 'K' },
          { id: 'fast', baseUrl: URL_A, envKey: 'K' },
        ],
      },
      fastModel: 'fast',
    });
    session.set('mine', {
      baseUrl: URL_B,
      apiKey: 'sk-new',
      models: [{ model: 'fast' }],
    });
    const memory = session.settings.user.settings as Json;
    for (const key of [
      'env',
      'fastModel',
      'modelProviders',
      'providerProtocol',
    ]) {
      expect(memory[key]).toEqual(session.disk()[key]);
    }
  });

  it('gives a second key for the same endpoint its own variable', () => {
    const provider = { baseUrl: URL_A, models: [{ model: 'm' }] };
    const session = open({});
    session.set('one', { ...provider, apiKey: 'sk-1' });
    session.set('two', { ...provider, apiKey: 'sk-2' });
    const envKey = customEnvKey('openai', URL_A);
    expect(session.disk()['env']).toEqual({
      [envKey]: 'sk-1',
      [`${envKey}_2`]: 'sk-2',
    });
    expect(session.start().providers()).toMatchObject({
      one: { apiKey: 'sk-1' },
      two: { apiKey: 'sk-2' },
    });
  });

  it('does not take a name the user .env sets to another key', () => {
    const name = customEnvKey('openai', URL_A);
    const session = open({}, { envAuth: true, env: {} });
    writeFileSync(join(dirname(session.path), '.env'), `${name}=sk-dotenv\n`);
    session.set('mine', {
      baseUrl: URL_A,
      apiKey: 'sk-new',
      models: [{ model: 'm' }],
    });
    expect(session.disk()['env']).toEqual({ [`${name}_2`]: 'sk-new' });
    expect(session.start().providers()['mine'].apiKey).toBe('sk-new');
  });

  it('keeps an outside edit made between its two steps', () => {
    const session = open({});
    const { host } = session.settings as unknown as {
      host: { merge: (...args: unknown[]) => unknown };
    };
    const merge = host.merge;
    // The kernel merges once the first step is over.
    host.merge = (...args) => {
      host.merge = merge;
      session.write({
        modelProviders: {
          openai: [{ id: 'theirs', baseUrl: URL_B, envKey: 'K' }],
        },
      });
      return merge(...args);
    };
    session.set('mine', {
      baseUrl: URL_A,
      apiKey: 'sk-new',
      models: [{ model: 'm' }],
    });
    expect(Object.keys(session.disk()['modelProviders'])).toEqual([
      'openai',
      'mine',
    ]);
    expect(Object.keys(session.providers()).sort()).toEqual(['mine', 'openai']);
  });

  it('does not take its own save for an outside edit', async () => {
    const session = open({});
    const accept = vi.fn(async () => true);
    const stop = await session.settings.watchChanges({
      acceptChange: accept,
      onChange: () => {},
    });
    try {
      session.set('mine', {
        baseUrl: URL_A,
        apiKey: 'sk-new',
        models: [{ model: 'm' }],
      });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(accept).not.toHaveBeenCalled();
      session.write({ ...session.disk(), language: 'Japanese' });
      await vi.waitFor(() => expect(accept).toHaveBeenCalledTimes(1), 5000);
    } finally {
      stop();
    }
  });

  it('reloads when it saved providers but could not read them back', async () => {
    const session = open({});
    const { host } = session.settings as unknown as {
      host: { onPersisted?: () => void; onWriteError?: () => void };
    };
    host.onWriteError = () => {};
    let saved = '';
    host.onPersisted = () => {
      saved = session.text();
      session.write('{');
    };
    const stop = await session.settings.watchChanges({
      acceptChange: async () => true,
      onChange: () => {},
    });
    try {
      // The save itself is done, so it must not count as failed.
      session.set('mine', {
        baseUrl: URL_A,
        apiKey: 'sk-new',
        models: [{ model: 'm' }],
      });
      expect(session.providers()?.['mine']).toBeUndefined();
      session.write(saved);
      session.service.peekUserSettingsSource()!.invalidate();
      await vi.waitFor(() =>
        expect(session.providers()?.['mine']?.apiKey).toBe('sk-new'),
      );
    } finally {
      stop();
    }
  });

  it('keeps what 0.28 cannot express, for the model it belongs to', () => {
    const session = open({
      modelProviders: {
        anthropic: [
          { id: 'c', baseUrl: URL_A, envKey: 'KEY_A' },
          { id: 'd', baseUrl: URL_A, envKey: 'KEY_A' },
        ],
      },
    });
    const anthropic = { betas: ['b-1'] };
    session.set('anthropic', {
      ...session.providers()['anthropic'],
      anthropic,
      firstPayloadTimeoutMs: 5,
      model: 'd',
      authType: 'bearer',
    });
    expect(session.disk()['providers']).toEqual({
      anthropic: {
        protocol: 'anthropic',
        baseUrl: URL_A,
        authType: 'bearer',
        anthropic,
        firstPayloadTimeoutMs: 5,
        model: 'd',
      },
    });

    // 0.28 deletes a model and changes the other one.
    const file = session.disk();
    file['modelProviders'].anthropic = [
      { id: 'c', name: 'C', baseUrl: URL_A, envKey: 'KEY_A' },
    ];
    session.write(file);
    session.settings.reload();
    expect(session.providers()['anthropic']).toEqual({
      protocol: 'anthropic',
      baseUrl: URL_A,
      apiKey: '${KEY_A}',
      authType: 'bearer',
      anthropic,
      firstPayloadTimeoutMs: 5,
      model: 'c',
      models: [{ model: 'c', displayName: 'C' }],
    });
  });

  it('keeps a provider whole when 0.28 cannot have it', () => {
    const session = open({});
    const account = {
      protocol: 'openai',
      baseUrl: URL_A,
      apiKey: 'placeholder',
      models: [{ model: 'q' }],
    };
    session.set('qwen-subscription', account);
    expect(session.disk()).toEqual({
      providers: { 'qwen-subscription': account },
    });
    const open2 = { baseUrl: URL_B, apiKey: '', models: [{ model: 'local' }] };
    session.set('local', open2);
    session.set('ali', { baseUrl: URL_A, apiKey: 'sk-ali', type: 'alibaba' });
    const envKey = customEnvKey('openai', URL_A);
    expect(session.disk()).toEqual({
      env: { [envKey]: 'sk-ali' },
      providers: {
        'qwen-subscription': account,
        local: open2,
        ali: { baseUrl: URL_A, apiKey: `\${${envKey}}`, type: 'alibaba' },
      },
    });
    expect(session.providers()['ali'].apiKey).toBe('sk-ali');
  });

  it('changes the protocol of a bucket only while it is alone in it', () => {
    const session = open({
      modelProviders: {
        mine: [{ id: 'm', baseUrl: URL_A, envKey: 'K' }],
        openai: [
          { id: 'm', baseUrl: URL_A, envKey: 'K' },
          { id: 'n', baseUrl: URL_B, envKey: 'K' },
        ],
      },
      providerProtocol: { mine: 'openai' },
    });
    const { mine, openai } = session.providers();
    session.set('mine', { ...mine, protocol: 'anthropic' });
    expect(session.disk()['providerProtocol']).toEqual({ mine: 'anthropic' });
    session.set('openai', { ...openai, protocol: 'anthropic' });
    expect(session.disk()['modelProviders'].openai).toHaveLength(2);
    expect(session.disk()['providers'].openai.protocol).toBe('anthropic');
    expect(session.start().providers()).toMatchObject({
      mine: { protocol: 'anthropic' },
      openai: { protocol: 'anthropic' },
      'openai-2': { protocol: 'openai' },
    });
  });

  it('keeps the wireApi of an entry whose bucket has the other default', () => {
    const entry = (id: string, wireApi?: string) => ({
      id,
      baseUrl: URL_A,
      envKey: 'K',
      ...(wireApi ? { wireApi } : {}),
    });
    const session = open({
      modelProviders: { gw: [entry('chat', 'chat-completions'), entry('r')] },
      providerProtocol: { gw: 'openai-responses' },
    });
    expect(session.providers()).toMatchObject({
      'gw-openai': { protocol: 'openai' },
      gw: { protocol: 'openai-responses' },
    });
    for (const id of ['gw-openai', 'gw']) {
      const provider = session.providers()[id];
      session.set(id, {
        ...provider,
        models: [...provider.models, { model: `${id}-new` }],
      });
    }
    expect(session.disk()).toEqual({
      modelProviders: {
        gw: [
          entry('chat', 'chat-completions'),
          entry('r'),
          entry('gw-openai-new', 'chat-completions'),
          entry('gw-new'),
        ],
      },
      providerProtocol: { gw: 'openai-responses' },
    });
  });

  it('edits a provider that security.auth fills in', () => {
    const file = {
      modelProviders: { gw: [{ id: 'm' }] },
      providerProtocol: { gw: 'openai' },
      security: {
        auth: { selectedType: 'openai', baseUrl: URL_A, apiKey: 'sk-auth' },
      },
    };
    const session = open(file);
    const { gw } = session.providers();
    expect(gw).toMatchObject({ baseUrl: URL_A, apiKey: 'sk-auth' });
    session.set('gw', { ...gw, models: [...gw.models, { model: 'n' }] });
    expect(session.disk()).toEqual({
      ...file,
      modelProviders: { gw: [{ id: 'm' }, { id: 'n', baseUrl: URL_A }] },
    });
    expect(session.start().providers()['gw'].models).toHaveLength(2);
    // Another key must not replace the one that other entries may share.
    session.set('gw', { ...session.providers()['gw'], apiKey: 'sk-new' });
    expect(session.disk()['security']).toEqual(file.security);
    expect(session.start().providers()['gw'].apiKey).toBe('sk-new');
  });

  it.each([
    ['qoder-oauth', 'auto', 'auto'],
    ['qwen-subscription', 'q', 'qwen-subscription/q'],
  ])('leaves a %s sign-in alone', (selectedType, name, kernelName) => {
    const session = open({
      modelProviders: { openai: [{ id: 'm', baseUrl: URL_A, envKey: 'K' }] },
      security: { auth: { selectedType } },
      model: { name },
    });
    const { openai } = session.providers();
    session.set('openai', { ...openai, baseUrl: URL_B });
    session.set('mine', {
      baseUrl: URL_A,
      apiKey: 'sk-new',
      models: [{ model: 'n' }],
    });
    expect(session.disk()).toMatchObject({
      security: { auth: { selectedType } },
      model: { name },
    });
    for (const { settings } of [session, session.start()]) {
      expect(settings.merged.model?.name).toBe(kernelName);
    }
  });

  it('omits env-only openai provider from provider management while providing it to model resolution', async () => {
    const env = {
      OPENAI_API_KEY: 'sk-env',
      OPENAI_BASE_URL: URL_B,
      OPENAI_MODEL: 'env-model',
    };
    const session = open(
      { general: { language: 'en' } },
      { envAuth: true, env },
    );
    expect(await session.manager.list()).toEqual([]);
    expect(session.manager.getModelEdit('openai/env-model')).toBeUndefined();
    expect(session.settings.user.settings.providers).toBeUndefined();
    expect(session.settings.merged.model?.name).toBe('openai/env-model');

    const providers = withEnvOpenAIProviders(
      [],
      session.service,
      new ModelTransportManager([new ChatCompletionsTransport()]),
    );
    expect(providers.map((provider) => provider.providerId)).toEqual([
      'openai',
    ]);
    const models = await providers[0]!.listModels();
    expect(models.map((model) => model.key)).toEqual(['openai/env-model']);
  });

  it('does not store the provider of the environment', () => {
    const env = {
      OPENAI_API_KEY: 'sk-env',
      OPENAI_BASE_URL: URL_B,
      OPENAI_MODEL: 'env-model',
    };
    const session = open(
      { model: { name: 'env-model' } },
      { envAuth: true, env },
    );
    expect(session.settings.merged.model?.name).toBe('openai/env-model');
    session.set('mine', {
      baseUrl: URL_A,
      apiKey: 'sk-new',
      models: [{ model: 'n' }],
    });
    expect(session.disk()['model']).toEqual({ name: 'env-model' });
    expect(Object.keys(session.disk()['modelProviders'])).toEqual(['mine']);
    expect(session.text()).not.toContain('sk-env');
  });

  it('keeps the provider of security.auth when another one is added', () => {
    const session = open({
      security: {
        auth: { selectedType: 'openai', apiKey: 'sk-auth', baseUrl: URL_A },
      },
      model: { name: 'm' },
    });
    session.set('mine', {
      baseUrl: URL_B,
      apiKey: 'sk-new',
      models: [{ model: 'n' }],
    });
    session.settings.setValue('user', 'model.name', 'mine/n');
    expect(session.start().providers()).toMatchObject({
      openai: { baseUrl: URL_A, apiKey: 'sk-auth', model: 'm' },
      mine: { baseUrl: URL_B, apiKey: 'sk-new', model: 'n' },
    });
  });

  it.each(['openai', 'anthropic'])(
    'keeps the %s provider of security.auth when an account signs in',
    (selectedType) => {
      const session = open({
        security: { auth: { selectedType, apiKey: 'sk-auth', baseUrl: URL_A } },
        model: { name: 'm' },
      });
      const provider = session.providers()[selectedType];
      session.settings.setValue(
        'user',
        'security.auth.selectedType',
        'qoder-oauth',
      );
      const signedIn = session.start();
      expect(signedIn.providers()).toEqual({ [selectedType]: provider });
      expect(signedIn.settings.merged.model?.name).toBe(`${selectedType}/m`);
      expect(session.settings.merged.security?.auth?.selectedType).toBe(
        'qoder-oauth',
      );
    },
  );

  it('keeps the provider of security.auth when an account model is chosen', () => {
    const session = open({
      security: {
        auth: { selectedType: 'openai', apiKey: 'sk-auth', baseUrl: URL_A },
      },
      model: { name: 'm' },
    });
    const provider = session.providers()['openai'];
    session.set('qwen-subscription', {
      baseUrl: URL_B,
      apiKey: 'placeholder',
      models: [{ model: 'q' }],
    });
    session.settings.setValue('user', 'model.name', 'qwen-subscription/q');
    const restarted = session.start();
    expect(restarted.providers()['openai']).toEqual(provider);
    expect(restarted.settings.merged.model?.name).toBe('qwen-subscription/q');
    restarted.settings.setValue('user', 'model.name', 'openai/m');
    expect(session.disk()['model']).toEqual({ name: 'm', baseUrl: URL_A });
  });

  it('moves the model selection and preferences to a new endpoint', () => {
    const session = open({
      modelProviders: { openai: [{ id: 'm', baseUrl: URL_A, envKey: 'K' }] },
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'm', baseUrl: URL_A },
    });
    session.settings.setValue('user', ['model', 'preferences', 'openai/m'], {
      contextWindow: 7,
    });
    session.set('openai', { ...session.providers()['openai'], baseUrl: URL_B });
    expect(session.disk()['model']).toMatchObject({
      name: 'm',
      baseUrl: URL_B,
    });
    expect(session.start().settings.merged.model).toMatchObject({
      name: 'openai/m',
      preferences: { 'openai/m': { contextWindow: 7 } },
    });
  });

  it('shows an edit 0.28 made after a reload', () => {
    const session = open({
      modelProviders: { openai: [{ id: 'm', baseUrl: URL_A, envKey: 'K' }] },
    });
    const file = session.disk();
    file['modelProviders'].openai.push({
      id: 'n',
      baseUrl: URL_A,
      envKey: 'K',
    });
    file['modelProviders'].other = [{ id: 'o', baseUrl: URL_B, envKey: 'O' }];
    file['providerProtocol'] = { other: 'anthropic' };
    file['env'] = { O: 'sk-o' };
    session.write(file);
    session.settings.reload();
    expect(session.providers()).toMatchObject({
      openai: { models: [{ model: 'm' }, { model: 'n' }] },
      other: { protocol: 'anthropic', apiKey: 'sk-o' },
    });
  });

  it('moves a lone whole provider at the next write, but keeps a different one', () => {
    const lone = { baseUrl: URL_A, apiKey: 'sk-1', models: [{ model: 'm' }] };
    const different = { ...lone, baseUrl: URL_B };
    const session = open({
      modelProviders: { openai: [{ id: 'x', baseUrl: URL_A, envKey: 'K' }] },
      providers: { lone, openai: different },
    });
    expect(session.disk()['providers']).toEqual({ lone, openai: different });
    session.settings.setValue('user', 'ui.language', 'en');
    expect(session.disk()['providers']).toEqual({ openai: different });
    const envKey = customEnvKey('openai', URL_A);
    expect(session.disk()['modelProviders'].lone).toMatchObject([{ envKey }]);
    expect(session.disk()['env']).toEqual({ [envKey]: 'sk-1' });
    expect(session.start().providers()['lone'].apiKey).toBe('sk-1');
    // Written, the different one goes to the 0.28 keys too.
    session.set('openai', { ...session.providers()['openai'], apiKey: 'sk-2' });
    expect(session.disk()).not.toHaveProperty('providers');
    expect(session.disk()['modelProviders'].openai).toMatchObject([
      { id: 'm', baseUrl: URL_B },
    ]);
  });
});

describe('write-back of routing', () => {
  const file = {
    modelProviders: {
      openai: [
        { id: 'm', baseUrl: URL_A, envKey: 'K' },
        { id: 'fast', baseUrl: URL_A, envKey: 'K' },
      ],
    },
  };
  const all = (model: string) => ({
    utility: model,
    session_title: model,
    summary: model,
  });

  it('uses fastModel and compactionModel when one model serves each', () => {
    const session = open(file);
    const provider = session.providers()['openai'];
    const routing = { ...all('fast'), compact: 'm', subagent: 'm' };
    session.set('openai', { ...provider, routing });
    expect(session.disk()).toEqual({
      ...file,
      fastModel: `openai:fast\0${URL_A}`,
      compactionModel: `openai:m\0${URL_A}`,
      providers: {
        openai: {
          protocol: 'openai',
          baseUrl: URL_A,
          routing: { subagent: 'm' },
        },
      },
    });
    expect(session.providers()['openai'].routing).toEqual(routing);

    const mixed = { ...all('fast'), summary: 'm' };
    session.set('openai', { ...provider, routing: mixed });
    expect(session.disk()).not.toHaveProperty('fastModel');
    expect(session.disk()).not.toHaveProperty('compactionModel');
    expect(session.disk()['providers'].openai.routing).toEqual(mixed);
  });

  it('keeps fastModel through a new sign-in and drops it with its model', () => {
    const session = open({ ...file, fastModel: 'fast' });
    const { routing, ...provider } = session.providers()['openai'];
    expect(routing).toEqual(all('fast'));
    session.set('openai', { ...provider, displayName: 'Again' });
    expect(session.disk()['fastModel']).toBe('fast');
    expect(session.providers()['openai'].routing).toEqual(all('fast'));
    session.set('openai', { ...provider, models: [{ model: 'm' }] });
    expect(session.disk()).not.toHaveProperty('fastModel');
  });

  it('pins fastModel when another provider gets the same model', () => {
    const session = open({ ...file, fastModel: 'fast' });
    session.set('mine', {
      baseUrl: URL_B,
      apiKey: 'sk',
      models: [{ model: 'fast' }],
    });
    expect(session.disk()['fastModel']).toBe(`openai:fast\0${URL_A}`);
    expect(session.start().providers()['openai'].routing).toEqual(all('fast'));
  });

  it('drops the selectors of a deleted provider and rewrites its own', () => {
    const selectors = {
      fastModel: `openai:m\0${URL_A}`,
      compactionModel: 'openai:m',
    };
    const session = open({ ...file, ...selectors });
    const provider = session.providers()['openai'];
    session.set('openai', { ...provider, routing: all('fast') });
    expect(session.disk()['fastModel']).toBe(`openai:fast\0${URL_A}`);
    expect(session.disk()).not.toHaveProperty('compactionModel');
    session.write({ ...file, ...selectors });
    session.settings.reload();
    session.set('openai', undefined);
    expect(session.disk()).toEqual({});
  });

  it('gives no provider the requests of an endpoint that is gone', () => {
    const fastModel = `openai:fast\0https://gone.example/v1`;
    const session = open({ ...file, fastModel });
    const provider = session.providers()['openai'];
    expect(provider).not.toHaveProperty('routing');
    session.set('openai', { ...provider, displayName: 'Mine' });
    expect(session.disk()['fastModel']).toBe(fastModel);
  });

  it('leaves a fastModel alone that names no provider here', () => {
    const fastModel = 'qwen-subscription:qwen3-flash';
    const session = open({ ...file, fastModel });
    const provider = session.providers()['openai'];
    session.set('openai', { ...provider, routing: all('fast') });
    expect(session.disk()['fastModel']).toBe(fastModel);
    expect(session.providers()['openai'].routing).toEqual(all('fast'));
  });
});

describe('CustomProviderManager', () => {
  it('edits, creates and deletes with a key from the env block', async () => {
    const session = open(`{
  "env": { "QWEN_TEST_FILE_KEY": "sk-file" },
  "modelProviders": {
    "openai": [
      { "id": "m", /* kept */ "baseUrl": "${URL_A}", "envKey": "QWEN_TEST_FILE_KEY" }
    ]
  }
}`);
    // Its revision must match the one of the provider inside the transaction.
    const edit = session.manager.getModelEdit('openai/m')!;
    await session.manager.updateModel(edit, {
      baseUrl: URL_A,
      model: { ...edit.model, contextWindow: 5000 },
    });
    expect(session.disk()['modelProviders'].openai).toEqual([
      {
        id: 'm',
        baseUrl: URL_A,
        envKey: 'QWEN_TEST_FILE_KEY',
        generationConfig: { contextWindowSize: 5000 },
        capabilities: { tools: true, vision: false },
      },
    ]);
    expect(session.text()).toContain('/* kept */');
    expect(session.text().match(/sk-file/g)).toHaveLength(1);

    await expect(
      session.manager.updateModel(edit, { baseUrl: URL_A, model: edit.model }),
    ).rejects.toThrow(/changed/);

    await session.manager.create({
      providerId: 'mine',
      baseUrl: URL_B,
      apiKey: 'sk-new',
      models: [{ model: 'n' }],
    });
    const envKey = customEnvKey('openai', URL_B);
    expect(session.disk()['modelProviders'].mine).toEqual([
      { id: 'n', baseUrl: URL_B, envKey },
    ]);
    expect(session.disk()['env'][envKey]).toBe('sk-new');
    expect(session.disk()).not.toHaveProperty('providers.mine');
    expect((await session.manager.list()).map((p) => p.providerId)).toEqual([
      'openai',
      'mine',
    ]);
    await session.manager.delete({ providerId: 'mine' });
    await session.manager.deleteModel('openai/m');
    expect(session.disk()).toEqual({
      env: { QWEN_TEST_FILE_KEY: 'sk-file' },
    });
  });
});

it('names variables like 0.28', () => {
  // generateCustomEnvKey('openai', 'https://api.example.com/v1/')
  expect(customEnvKey('openai', 'https://api.example.com/v1/')).toBe(
    'QWEN_CUSTOM_API_KEY_OPENAI_HTTPS_API_EXAMPLE_COM_V1_1B0B29200D0E',
  );
});
