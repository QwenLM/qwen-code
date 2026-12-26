/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DEFAULT_INBOX_AGENT_SETTINGS as defaults } from '@qwen-code/settings/config/serve-inbox-agent-schema.js';
import { createInboxAgentSettingsService } from '../inbox/agent-settings.js';
import { tagListener } from '../local-control/listener-identity.js';
import { registerInboxAgentSettingsRoutes } from './inbox-agent-settings.js';

const url = '/daemon/inbox/agent/settings';
const enabled = {
  ...defaults,
  mode: 'assist' as const,
  modelServiceId: 'm',
  executionModelServiceId: 'x',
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

function fixture(remote = false) {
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
  const server = createServer(app);
  tagListener(server, { kind: remote ? 'remote-access' : 'primary' });
  const api = remote ? request(server) : request(app);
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
    const { api, auth } = fixture();
    await api[method](url)
      .set(auth)
      .set('Origin', 'https://example.invalid')
      .expect('Cache-Control', 'no-store')
      .expect(401);
    await api[method](url).set('Authorization', 'Bearer wrong').expect(403);
    await fixture(true).api[method](url).set(auth).expect(403);
    expect(fs.existsSync(file)).toBe(false);
  },
);

it('preserves legacy JSONC and publishes only one of two competing edits', async () => {
  fs.writeFileSync(
    file,
    '{ // keep\n "serve": {"inboxAutopilot":{"enabled":true}}, }',
  );
  const { get, patch, service } = fixture();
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
  const restarted = fixture().service.current();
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

it('rejects partial replacements, extra keys, missing and unregistered models and hidden workspaces', async () => {
  const { service, patch, api, auth } = fixture();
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
  ]) {
    await patch(revision, settings).expect(400);
  }
  await patch(revision, { ...enabled, workspaceIds: ['b'] }).expect(403);
  expect(fs.existsSync(file)).toBe(false);
});

it('reloads external edits before CAS and checks visibility on every read and write', async () => {
  const { get, patch, service, scope } = fixture();
  const { revision } = service.current();
  fs.writeFileSync(file, JSON.stringify({ serve: { inboxAgent: enabled } }));
  await patch(revision, defaults).expect(409);
  expect((await get().expect(200)).body.settings).toEqual(enabled);
  scope.modelServiceIds.pop();
  const afterPop = await get().expect(200);
  expect(afterPop.body.revision).toBe(revision + 1);
  expect(afterPop.body.settings.modelServiceId).toBe('m');
  expect(afterPop.body.settings).not.toHaveProperty('executionModelServiceId');
  await patch(revision + 1, enabled).expect(400);
  scope.workspaceIds.length = 0;
  expect((await get().expect(403)).text).not.toContain('$HOME');
  await patch(revision + 1, enabled).expect(403);
  await patch(revision + 1, defaults).expect(200);
  expect(service.current().settings.mode).toBe('off');
});

it('does not activate a blocked write or overwrite malformed storage', async () => {
  const { get, patch, service } = fixture();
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
