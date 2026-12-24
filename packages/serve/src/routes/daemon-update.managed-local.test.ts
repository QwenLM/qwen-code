/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setServeHost } from '@qwen-code/serve/host.js';
import { bearerAuth, createMutationGate } from '../auth.js';
import { registerDaemonUpdateRoutes } from './daemon-update.js';

const mocks = vi.hoisted(() => ({
  check: vi.fn(),
  installation: vi.fn(),
  settings: vi.fn(),
  standalone: vi.fn(),
  stageNpm: vi.fn(),
  restart: vi.fn(),
}));

vi.mock('@qwen-code/settings/config/settings.js', () => ({
  loadSettings: mocks.settings,
}));

const UPDATE_AVAILABLE = {
  status: 'update',
  info: {
    message: 'Update available',
    update: {
      current: '1.0.0',
      latest: '2.0.0',
      name: '@qwen-code/qwen-code',
      type: 'major',
    },
  },
};

function installSelfUpdateHost() {
  setServeHost({
    getVersion: async () => '1.0.0',
    selfUpdate: {
      checkForUpdatesDetailed: mocks.check,
      describeUpdateCheckFailure: () => 'registry unreachable',
      getInstallationInfo: (...args) => mocks.installation(...args),
      formatUpdateInstructions: () => ['npm i -g @qwen-code/qwen-code@2.0.0'],
      prepareStandaloneUpdate: mocks.standalone,
      stageManagedNpmUpdate: mocks.stageNpm,
      ensureManagedNpmVersionLease: async () => null,
      pruneManagedNpmVersions: async () => ({
        removed: 0,
        orphanedStagingRemoved: 0,
        reclaimedBytes: 0,
        errors: 0,
      }),
    },
  });
}

function makeIsolatedApp(options: {
  token?: string;
  restart?: boolean;
  manualOnlyInstructions?: (latestVersion: string) => readonly string[];
}) {
  const app = express();
  const token = options.token ?? 'primary-secret';
  app.use(bearerAuth(token));
  app.use(express.json());
  registerDaemonUpdateRoutes(app, {
    currentVersion: '1.0.0',
    runtimeToken: token,
    restartForUpdate: options.restart === false ? undefined : mocks.restart,
    manualOnlyInstructions: options.manualOnlyInstructions,
    isolated: true,
    mutate: createMutationGate({ tokenConfigured: true, requireAuth: true }),
  });
  return { app, token };
}

describe('daemon-update managed-local extensions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.settings.mockReturnValue({ merged: { general: {} } });
    mocks.check.mockResolvedValue(UPDATE_AVAILABLE);
    mocks.installation.mockResolvedValue({
      isStandalone: true,
      standaloneDir: '/opt/qwen-standalone',
      isGlobal: false,
      packageManager: 'unknown',
    });
    installSelfUpdateHost();
  });

  afterEach(() => {
    setServeHost({ getVersion: async () => 'unknown' });
  });

  it('returns manualOnlyInstructions without staging standalone or npm overwrites', async () => {
    const { app, token } = makeIsolatedApp({
      manualOnlyInstructions: (latest) => [
        `Download qwen-code-managed-local v${latest} and restart.`,
      ],
    });

    const res = await request(app)
      .get('/daemon/update')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);

    expect(res.body).toEqual({
      state: 'available',
      currentVersion: '1.0.0',
      latestVersion: '2.0.0',
      canInstall: false,
      instructions: ['Download qwen-code-managed-local v2.0.0 and restart.'],
    });
    expect(mocks.installation).not.toHaveBeenCalled();
    expect(mocks.standalone).not.toHaveBeenCalled();
    expect(mocks.stageNpm).not.toHaveBeenCalled();

    const prep = await request(app)
      .post('/daemon/update/prepare')
      .set('Authorization', `Bearer ${token}`)
      .send({})
      .expect(409);
    expect(prep.body.error).toBeTruthy();
    expect(mocks.standalone).not.toHaveBeenCalled();
  });

  it('isolates gateway-scoped controllers so closing one does not poison the next', async () => {
    const first = makeIsolatedApp({ restart: true });
    const firstRes = await request(first.app)
      .get('/daemon/update')
      .set('Authorization', `Bearer ${first.token}`)
      .expect(200);
    expect(firstRes.body.state).toBe('available');

    const cleanup = first.app.locals[
      'cleanupDaemonUpdate'
    ] as () => Promise<void>;
    await cleanup();

    const closedRes = await request(first.app)
      .get('/daemon/update')
      .set('Authorization', `Bearer ${first.token}`)
      .expect(200);
    expect(closedRes.body.state).toBe('unavailable');

    const second = makeIsolatedApp({ restart: true });
    const secondRes = await request(second.app)
      .get('/daemon/update')
      .set('Authorization', `Bearer ${second.token}`)
      .expect(200);
    expect(secondRes.body.state).toBe('available');
    expect(secondRes.body.latestVersion).toBe('2.0.0');
  });
});
