/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DEFAULT_INBOX_AGENT_SETTINGS as defaults } from '@qwen-code/settings/config/serve-inbox-agent-schema.js';
import { createInboxAgentSettingsService } from '../inbox/agent-settings.js';
import { listenForInboxTest } from '../inbox/inbox-fixtures.test-helper.js';
import { tagListener } from '../local-control/listener-identity.js';
import { registerInboxAgentSettingsRoutes } from './inbox-agent-settings.js';

const url = '/daemon/inbox/agent/settings';
const modelPools = [
  {
    id: 'flash',
    name: 'Flash maintenance',
    purpose: 'pr-review',
    costTier: 'flash' as const,
    members: [
      {
        modelServiceId: 'm',
        reasoningEffort: 'medium' as const,
        enabled: true,
      },
      { modelServiceId: 'x', enabled: true },
    ],
  },
];
const enabled = {
  ...defaults,
  mode: 'assist' as const,
  modelServiceId: 'm',
  executionModelServiceId: 'x',
  modelPools,
  workspaceIds: ['a'],
  instructions: '$HOME',
};
let home: string;
let file: string;
beforeEach(() => {
  home = fs.mkdtempSync(join(tmpdir(), 'inbox-settings-'));
  file = join(home, 'settings.json');
  vi.stubEnv('QWEN_HOME', home);
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

async function fixture(remote = false) {
  const scope = { workspaceIds: ['a'], modelServiceIds: ['m', 'x'] };
  const service = createInboxAgentSettingsService(() => scope);
  const app = express();
  app.use(express.json());
  registerInboxAgentSettingsRoutes(app, {
    runtimeToken: 'test',
    service,
    strictGate(req, res, next) {
      if (req.header('Origin')) res.sendStatus(401);
      else next();
    },
  });
  const server = await listenForInboxTest(app);
  tagListener(server, { kind: remote ? 'remote-access' : 'primary' });
  const api = request(server);
  const auth = { Authorization: 'Bearer test' };
  return {
    scope,
    service,
    api,
    auth,
    get: () => api.get(url).set(auth).expect('Cache-Control', 'no-store'),
    patch: (revision: number, settings: object) =>
      api
        .patch(url)
        .set(auth)
        .send({ revision, settings })
        .expect('Cache-Control', 'no-store'),
  };
}

it('serves a boot snapshot synchronously and reloads settings afterwards', async () => {
  fs.writeFileSync(file, JSON.stringify({ serve: { inboxAgent: enabled } }), {
    mode: 0o600,
  });
  const service = createInboxAgentSettingsService(
    () => ({ workspaceIds: ['a'], modelServiceIds: ['m', 'x'] }),
    { ...enabled, instructions: 'boot' },
  );
  expect(service.current().settings.instructions).toBe('boot');
  await Promise.resolve();
  expect(service.current().settings.instructions).toBe('$HOME');
});

it.each(['get', 'patch'] as const)(
  'gates %s before storage access',
  async (method) => {
    const { api, auth } = await fixture();
    await api[method](url)
      .set(auth)
      .set('Origin', 'https://example.invalid')
      .expect('Cache-Control', 'no-store')
      .expect(401);
    await api[method](url).set('Authorization', 'Bearer wrong').expect(403);
    await (await fixture(true)).api[method](url).set(auth).expect(403);
    expect(fs.existsSync(file)).toBe(false);
  },
);

it('preserves legacy JSONC and publishes only one of two competing edits', async () => {
  fs.writeFileSync(
    file,
    '{ // keep\n "serve": {"inboxAutopilot":{"enabled":true}}, }',
  );
  const { get, patch, service } = await fixture();
  const { revision } = service.current();
  expect((await get().expect(200)).body).toEqual({
    revision,
    settings: defaults,
    workspaceIds: ['a'],
    modelServiceIds: ['m', 'x'],
  });
  const responses = await Promise.all([
    patch(revision, enabled),
    patch(revision, enabled),
  ]);
  expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
  expect(service.current()).toMatchObject({
    revision: revision + 1,
    settings: enabled,
  });
  const restarted = (await fixture()).service.current();
  expect(restarted.settings).toEqual(enabled);
  expect(restarted.revision).not.toBe(revision + 1);
  await patch(revision + 1, defaults).expect(200);
  expect(service.current().settings).toEqual(defaults);
  const content = fs.readFileSync(file, 'utf8');
  expect(content).toContain('// keep');
  expect(content).toMatch(/"inboxAutopilot":\s*\{\s*"enabled":\s*true/);
  expect(content).not.toContain('ModelServiceId');
  if (process.platform !== 'win32')
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
});

it('preserves pair order, keeps stale pool members readable for repair, and rejects unauthorized writes', async () => {
  const { service, patch, get, scope } = await fixture();
  scope.modelServiceIds.push('pool-only', 'm');
  const { revision } = service.current();
  const settings = {
    ...enabled,
    modelPools: [
      {
        ...modelPools[0],
        members: [
          { modelServiceId: 'm', reasoningEffort: 'max', enabled: true },
          { modelServiceId: 'pool-only', enabled: false },
          { modelServiceId: 'm', reasoningEffort: 'low', enabled: true },
        ],
      },
    ],
  };
  const saved = (await patch(revision, settings).expect(200)).body;
  expect(saved.settings).toEqual(settings);
  expect(saved.modelServiceIds).toEqual(['m', 'x', 'pool-only']);
  expect((await get().expect(200)).body).toEqual(saved);
  const before = fs.readFileSync(file, 'utf8');
  for (const alias of ['Pool-only', 'pool-only ']) {
    scope.modelServiceIds = ['m', 'x', alias];
    const read = (await get().expect(200)).body;
    expect(read.settings).toEqual(settings);
    expect(read.modelServiceIds).toEqual(['m', 'x', alias]);
    await patch(read.revision, {
      ...settings,
      instructions: 'changed',
    }).expect(400);
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
  }
});

it('rejects partial replacements, extra keys, missing and unregistered models and hidden workspaces', async () => {
  const { service, patch, api, auth } = await fixture();
  const { revision } = service.current();
  await api
    .patch(url)
    .set(auth)
    .send({ revision, settings: enabled, extra: 1 })
    .expect(400);
  for (const settings of [
    { mode: 'off' },
    { ...defaults, mode: 'observe' },
    { ...enabled, modelServiceId: 'bad' },
    { ...enabled, executionModelServiceId: 'bad' },
    {
      ...enabled,
      modelPools: [
        {
          ...modelPools[0],
          members: [{ modelServiceId: 'bad', enabled: true }],
        },
      ],
    },
    {
      ...enabled,
      modelPools: [
        {
          ...modelPools[0],
          members: [{ modelServiceId: 'inbox-http:demo', enabled: true }],
        },
      ],
    },
  ]) {
    await patch(revision, settings).expect(400);
  }
  await patch(revision, { ...enabled, workspaceIds: ['b'] }).expect(403);
  expect(fs.existsSync(file)).toBe(false);
});

it('falls back to off when the authorized decision model is revoked', async () => {
  const { patch, get, scope, service } = await fixture();
  const { revision } = service.current();
  const saved = (await patch(revision, enabled).expect(200)).body;
  expect(saved.settings.modelServiceId).toBe('m');
  scope.modelServiceIds = ['x'];
  const read = (await get().expect(200)).body;
  expect(read.settings.mode).toBe('off');
  expect(read.settings).not.toHaveProperty('modelServiceId');
  expect(read.settings.executionModelServiceId).toBe('x');
  expect(read.unavailableModels).toEqual({
    mode: 'assist',
    modelServiceId: 'm',
  });
  const paused = (
    await patch(read.revision, {
      ...read.settings,
      ...read.unavailableModels,
      mode: 'off',
    }).expect(200)
  ).body;
  expect(paused.settings.mode).toBe('off');
  expect(paused.settings.modelPools).toEqual(enabled.modelPools);
  expect(paused.settings).not.toHaveProperty('modelServiceId');
  expect(paused.unavailableModels).toEqual({
    mode: 'off',
    modelServiceId: 'm',
  });
  await patch(paused.revision, enabled).expect(400);
  scope.modelServiceIds.push('m');
  expect((await get().expect(200)).body.settings).toEqual({
    ...enabled,
    mode: 'off',
  });
});

it('reloads external edits before CAS and checks visibility on every read and write', async () => {
  const { get, patch, service, scope } = await fixture();
  const { revision } = service.current();
  fs.writeFileSync(file, JSON.stringify({ serve: { inboxAgent: enabled } }));
  await patch(revision, defaults).expect(409);
  expect((await get().expect(200)).body.settings).toEqual(enabled);
  scope.modelServiceIds.pop();
  const afterPop = await get().expect(200);
  expect(afterPop.body.revision).toBe(revision + 1);
  expect(afterPop.body.settings.modelServiceId).toBe('m');
  expect(afterPop.body.settings).not.toHaveProperty('executionModelServiceId');
  expect(afterPop.body.settings.mode).toBe('off');
  await patch(revision + 1, enabled).expect(400);
  scope.workspaceIds.length = 0;
  expect((await get().expect(403)).text).not.toContain('$HOME');
  await patch(revision + 1, enabled).expect(403);
  await patch(revision + 1, defaults).expect(200);
  expect(service.current().settings.mode).toBe('off');
});

it('does not activate a blocked write or overwrite malformed storage', async () => {
  const { get, patch, service } = await fixture();
  const before = service.current();
  fs.mkdirSync(`${file}.lock`);
  await patch(before.revision, enabled).expect(503);
  expect(service.current()).toEqual(before);
  fs.rmdirSync(`${file}.lock`);
  fs.writeFileSync(file, '{ /* private');
  expect((await get().expect(503)).text).not.toContain('private');
  await patch(before.revision, enabled).expect(503);
  expect(fs.readFileSync(file, 'utf8')).toBe('{ /* private');
});
