/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { readSettingsSnapshot } from '@qwen-code/settings/config/settings.js';
import { expect, it, onTestFinished } from 'vitest';
import { reply, startFakeModel } from './helpers/fake-model.js';
import { newSandbox, runQwen } from './helpers/run-qwen.js';

it('0.28 reads what the new CLI saves', async () => {
  const baseUrl = 'http://127.0.0.1:1/v1';
  // New keys and a kernel model name, as earlier versions of this CLI left
  // them. Any save moves them to the 0.28 form.
  const r = await runQwen({
    args: ['mcp', 'add', '--scope', 'user', 'demo', 'echo', 'hi'],
    auth: 'none',
    settings: {
      general: { defaultPermissionMode: 'accept_edits' },
      ui: { language: 'zh-CN' },
      language: 'Japanese',
      outputStyle: 'Concise',
      statusLine: { type: 'command', command: 'echo ok' },
      security: {
        crossSessionInbound: 'hold',
        auth: { selectedType: 'openai' },
      },
      agents: {
        crossSessionMessaging: true,
        overrides: { Explore: { modelConfig: { model: 'anthropic/claude' } } },
      },
      context: { fileFiltering: { respectBrandIgnore: false } },
      modelProviders: {
        openai: [{ id: 'vendor/first', baseUrl, envKey: 'E2E_KEY' }],
        anthropic: [{ id: 'claude', baseUrl, envKey: 'E2E_KEY' }],
      },
      model: { name: 'anthropic/claude' },
    },
  });
  expect(r.exitCode, r.stderr).toBe(0);

  const configDir = path.join(r.sandbox.home, '.qwen');
  const { merged } = readSettingsSnapshot(r.sandbox.project, {
    // Without QWEN_HOME this reader would open the developer's own settings.
    environment: { ...r.sandbox.env, QWEN_HOME: configDir },
    workspaceTrusted: true,
  });
  expect(merged).toMatchObject({
    tools: { approvalMode: 'auto-edit' },
    general: {
      language: 'zh',
      outputLanguage: 'Japanese',
      outputStyle: 'Concise',
    },
    ui: { statusLine: { type: 'command', command: 'echo ok' } },
    agents: {
      crossSessionInbound: 'hold',
      builtin: { exploreModel: 'anthropic:claude' },
    },
    context: { fileFiltering: { respectQwenIgnore: false } },
    model: { name: 'claude', baseUrl },
    security: { auth: { selectedType: 'anthropic' } },
    mcpServers: { demo: { command: 'echo' } },
  });

  const disk = JSON.parse(
    await fs.readFile(path.join(configDir, 'settings.json'), 'utf8'),
  );
  expect(disk).not.toHaveProperty('outputStyle');
  expect(disk).not.toHaveProperty('statusLine');
  expect(disk.general).not.toHaveProperty('defaultPermissionMode');
});

it('starts with a bare 0.28 model id that has a display name', async () => {
  const fake = await startFakeModel([reply('hi')]);
  onTestFinished(() => fake.close());
  const entry = { baseUrl: fake.baseUrl, envKey: 'E2E_KEY' };
  const r = await runQwen({
    args: ['-p', 'say hi'],
    auth: 'none',
    settings: {
      env: { E2E_KEY: 'sk-e2e' },
      modelProviders: {
        openai: [
          { id: 'dup', name: 'Other', ...entry, baseUrl: 'http://127.0.0.1:1' },
          { id: 'dup', name: 'Mine', ...entry },
        ],
      },
      model: { name: 'dup', baseUrl: fake.baseUrl },
    },
  });
  expect(r.exitCode, r.stderr).toBe(0);
  expect(r.stdout).toBe('hi\n');
  expect(fake.requests[0]?.model).toBe('dup');
});

it('0.28 resolves a provider and key the new CLI saved', async () => {
  const fake = await startFakeModel([reply('hi')]);
  onTestFinished(() => fake.close());
  const sandbox = await newSandbox();
  // A sign-in of an earlier version: the whole provider, with a plain key.
  const saved = await runQwen({
    args: ['mcp', 'add', '--scope', 'user', 'demo', 'echo', 'hi'],
    auth: 'none',
    sandbox,
    settings: {
      providers: {
        mine: {
          protocol: 'openai',
          baseUrl: fake.baseUrl,
          apiKey: 'sk-e2e',
          displayName: 'Mine',
          models: [{ model: 'vendor/chat', contextWindow: 5000 }],
        },
      },
      model: { name: 'mine/vendor/chat' },
    },
  });
  expect(saved.exitCode, saved.stderr).toBe(0);

  const configDir = path.join(sandbox.home, '.qwen');
  const file = path.join(configDir, 'settings.json');
  const { merged } = readSettingsSnapshot(sandbox.project, {
    environment: { ...sandbox.env, QWEN_HOME: configDir },
    workspaceTrusted: true,
  });
  const { envKey, ...entry } = merged.modelProviders!['mine']![0]!;
  expect(entry).toEqual({
    id: 'vendor/chat',
    baseUrl: fake.baseUrl,
    generationConfig: { contextWindowSize: 5000 },
  });
  expect(merged).toMatchObject({
    providerProtocol: { mine: 'openai' },
    env: { [envKey!]: 'sk-e2e' },
    model: { name: 'vendor/chat', baseUrl: fake.baseUrl },
    security: { auth: { selectedType: 'openai' } },
  });
  const text = await fs.readFile(file, 'utf8');
  expect(text.match(/sk-e2e/g)).toHaveLength(1);
  expect(JSON.parse(text).providers).toEqual({
    mine: { protocol: 'openai', baseUrl: fake.baseUrl, displayName: 'Mine' },
  });

  // The new CLI still signs in with it, and starting writes nothing.
  const commented = `// mine\n${text}`;
  await fs.writeFile(file, commented);
  const run = await runQwen({
    args: ['-p', 'say hi'],
    auth: 'none',
    sandbox,
    keepSettings: true,
  });
  expect(run.stdout, run.stderr).toBe('hi\n');
  expect(fake.requests[0]?.model).toBe('vendor/chat');
  expect(await fs.readFile(file, 'utf8')).toBe(commented);
});

it('forwards legacy generationConfig.samplingParams and extra_body to Chat Completions endpoints (#23243)', async () => {
  const fake = await startFakeModel([reply('hi')]);
  onTestFinished(() => fake.close());
  const r = await runQwen({
    args: ['-p', 'say hi'],
    auth: 'none',
    settings: {
      env: { E2E_KEY: 'sk-e2e' },
      modelProviders: {
        openai: [
          {
            id: 'tuned-model',
            baseUrl: fake.baseUrl,
            envKey: 'E2E_KEY',
            generationConfig: {
              samplingParams: {
                temperature: 0.25,
                top_p: 0.85,
                max_tokens: 2048,
              },
              extra_body: {
                enable_thinking: false,
                custom_flag: 'v1',
                temperature: 0.4,
              },
            },
          },
        ],
      },
      model: { name: 'tuned-model', baseUrl: fake.baseUrl },
    },
  });
  expect(r.exitCode, r.stderr).toBe(0);
  expect(r.stdout).toBe('hi\n');
  expect(fake.requests[0]).toMatchObject({
    model: 'tuned-model',
    temperature: 0.4,
    top_p: 0.85,
    max_tokens: 2048,
    enable_thinking: false,
    custom_flag: 'v1',
  });
});
