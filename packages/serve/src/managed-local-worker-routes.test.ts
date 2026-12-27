/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createPrimaryRuntimeCredentialGate } from './auth.js';
import {
  isBlockedPairingRoot,
  mountManagedLocalWorkerRoutes,
} from './managed-local-worker-routes.js';

const app = express();
const base = '/managed/local/worker';
const auth = 'Bearer local-test';
const state = { paired: false, running: false, enabled: false };
const controller = {
  status: vi.fn(async () => state),
  pair: vi.fn(async () => ({ ...state, paired: true })),
  start: vi.fn(async () => ({ paired: true, running: true, enabled: true })),
  stop: vi.fn(async () => ({ ...state, paired: true })),
  disconnect: vi.fn(async () => state),
};
let root: string;
let data: string;
let project: string;
beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'local-worker-routes-'));
  data = path.join(root, 'state');
  project = path.join(root, 'project');
  await mkdir(data);
  await mkdir(project);
  mountManagedLocalWorkerRoutes(app, data, {
    controller,
    authorized: createPrimaryRuntimeCredentialGate('local-test'),
  });
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

it('requires local host and primary bearer for reads and writes', async () => {
  await request(app).get(base).expect(403);
  await request(app)
    .post(`${base}/start`)
    .set('Authorization', 'Bearer wrong')
    .expect(403);
  await request(app)
    .get(base)
    .set('Authorization', auth)
    .set('Host', 'remote.example')
    .expect(404);
  expect(controller.start).not.toHaveBeenCalled();
  await request(app)
    .get(base)
    .set('Authorization', auth)
    .expect('Cache-Control', 'no-store')
    .expect(200, state);
});

it('requires explicit safe directories and defaults to files only', async () => {
  const pair = (allowedRoots: string[]) =>
    request(app).post(`${base}/pair`).set('Authorization', auth).send({
      serverUrl: 'https://gateway.example',
      token: 'one-time',
      allowedRoots,
    });
  for (const roots of [[], ['.'], [data], [root], [project, data]]) {
    await pair(roots).expect(400, { error: 'invalid_worker_pairing' });
  }
  expect(controller.pair).not.toHaveBeenCalled();
  await pair([project]).expect(200, { ...state, paired: true });
  expect(controller.pair).toHaveBeenCalledWith({
    serverUrl: 'https://gateway.example',
    token: 'one-time',
    allowedRoots: [await realpath(project)],
    allowShell: false,
  });
});

it('checks canonical private directories and requires boolean shell consent', async () => {
  const home = path.join(root, 'home');
  const privateDir = path.join(root, 'private', 'settings');
  const alias = path.join(root, 'alias');
  const file = path.join(project, 'file');
  await mkdir(home);
  await mkdir(path.join(privateDir, 'nested'), { recursive: true });
  await symlink(privateDir, path.join(home, '.qwen'), 'junction');
  await symlink(data, alias, 'junction');
  await writeFile(file, '');
  const pair = (allowedRoots: string[], allowShell: unknown) =>
    request(app).post(`${base}/pair`).set('Authorization', auth).send({
      serverUrl: 'https://gateway.example',
      token: 'one-time',
      allowedRoots,
      allowShell,
    });
  vi.stubEnv(process.platform === 'win32' ? 'USERPROFILE' : 'HOME', home);
  try {
    controller.pair.mockClear();
    const deniedRoots = [
      home,
      alias,
      privateDir,
      path.dirname(privateDir),
      path.join(home, '.qwen', 'nested'),
      file,
    ];
    if (process.platform !== 'win32') {
      const spaced = `${data} `;
      await mkdir(spaced);
      deniedRoots.push(spaced);
    }
    for (const denied of deniedRoots) {
      await pair([project, denied], false).expect(400, {
        error: 'invalid_worker_pairing',
      });
    }
    await pair([project], 'true').expect(400, {
      error: 'invalid_worker_pairing',
    });
    expect(controller.pair).not.toHaveBeenCalled();
    await pair([project], true).expect(200);
    expect(controller.pair).toHaveBeenCalledWith(
      expect.objectContaining({
        allowShell: true,
        allowedRoots: [await realpath(project)],
      }),
    );
  } finally {
    vi.unstubAllEnvs();
  }
});

it('accepts the same IPv4 loopback range as the Worker CLI and rejects remote HTTP', async () => {
  controller.pair.mockClear();
  const pair = (serverUrl: string) =>
    request(app)
      .post(`${base}/pair`)
      .set('Authorization', auth)
      .send({ serverUrl, token: 'one-time', allowedRoots: [project] });
  for (const serverUrl of ['http://192.168.1.2', 'http://127.0.0.2.example']) {
    await pair(serverUrl).expect(400, { error: 'invalid_worker_pairing' });
  }
  expect(controller.pair).not.toHaveBeenCalled();
  for (const serverUrl of [
    'http://127.0.0.1:8780',
    'http://127.0.0.2:8780',
    'https://gw.example',
  ]) {
    await pair(serverUrl).expect(200);
  }
  expect(controller.pair).toHaveBeenCalledTimes(3);
});

it('blocks private Qwen directories from every runtime and account home', () => {
  const homes = ['/tmp/alt', '/root'];
  const privateDirs = ['/tmp/alt/.qwen', '/root/.qwen'];
  expect(isBlockedPairingRoot('/root/.qwen', homes, privateDirs, '/data')).toBe(
    true,
  );
  expect(
    isBlockedPairingRoot(
      '/root/.qwen/credentials',
      homes,
      privateDirs,
      '/data',
    ),
  ).toBe(true);
  expect(
    isBlockedPairingRoot('/work/project', homes, privateDirs, '/data'),
  ).toBe(false);
});

it('dispatches lifecycle operations without returning raw errors', async () => {
  for (const action of ['start', 'stop', 'disconnect'] as const) {
    await request(app)
      .post(`${base}/${action}`)
      .set('Authorization', auth)
      .send({})
      .expect(200);
    expect(controller[action]).toHaveBeenCalledTimes(1);
  }
  controller.start.mockRejectedValueOnce(new Error('private'));
  await request(app)
    .post(`${base}/start`)
    .set('Authorization', auth)
    .expect(400, { error: 'worker_operation_failed' });
  await request(app)
    .post(`${base}/pair`)
    .set('Authorization', auth)
    .type('json')
    .send('{"token":"private"')
    .expect(400, { error: 'worker_operation_failed' });
});
