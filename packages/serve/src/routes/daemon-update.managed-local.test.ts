/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import request from 'supertest';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  onTestFinished,
} from 'vitest';
import { setServeHost } from '@qwen-code/serve/host.js';
import { bearerAuth, createMutationGate } from '../auth.js';
import { parseManagedRecoveryHandoff } from '../managed-local-recovery.js';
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
  managedUpdate?: import('../managed-local-update.js').ManagedUpdate;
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
    managedUpdate: options.managedUpdate,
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
    vi.unstubAllEnvs();
    setServeHost({ getVersion: async () => 'unknown' });
  });

  it('requires explicit consent and prepares the staged CLI runtime before restart', async () => {
    const standaloneDir = await mkdtemp(join(tmpdir(), 'managed-update-'));
    await mkdir(join(standaloneDir, 'bin'));
    await writeFile(join(standaloneDir, 'bin', 'qwen'), '', { mode: 0o700 });
    mocks.installation.mockResolvedValue({ isStandalone: true, standaloneDir });
    const prepare = vi.fn(async () => {});
    const recheck = vi.fn(async () => {});
    const rollbackAdoption = vi.fn();
    const markerPath = join(standaloneDir, '.adopted-runtime');
    const commit = vi.fn(async () => ({
      adoptionMarker: {
        path: markerPath,
        content: '/source',
        previousContent: null,
      },
      rollback: rollbackAdoption,
    }));
    onTestFinished(() => rm(standaloneDir, { recursive: true, force: true }));
    const { app, token } = makeIsolatedApp({
      managedUpdate: {
        dataDir: '/data',
        needsConsent: true,
        prepare,
        recheck,
        commit,
      },
      manualOnlyInstructions: () => ['manual'],
    });
    const auth = `Bearer ${token}`;
    const post = (body: object) =>
      request(app)
        .post('/daemon/update/prepare')
        .set('Authorization', auth)
        .send(body);
    const check = await request(app)
      .get('/daemon/update')
      .set('Authorization', auth);
    expect(check.body).toMatchObject({
      canInstall: false,
      canAdoptRuntime: true,
    });
    await post({}).expect(409);
    await post({ adoptRuntime: true, path: 'ignored' }).expect(400);
    expect(prepare).not.toHaveBeenCalled();
    expect(mocks.standalone).not.toHaveBeenCalled();
    const rollbackActivation = vi.fn();
    const activate = vi.fn(async () => 'done');
    const runtimeTarget = {
      runtimeVersion: '1.9.0',
      serverSha256: 'a'.repeat(64),
    };
    mocks.standalone.mockResolvedValueOnce({
      activate,
      cleanup: vi.fn(),
      rollbackActivation,
      recoveryStamp: 'b'.repeat(64),
      managedRuntimeTarget: runtimeTarget,
    });
    mocks.restart.mockRejectedValueOnce(new Error('launcher preflight failed'));
    const prepared = await post({ adoptRuntime: true }).expect(202);
    expect(prepared.body.canAdoptRuntime).toBeUndefined();
    expect(prepare).toHaveBeenCalledWith(runtimeTarget, { consent: true });
    expect(mocks.standalone).toHaveBeenCalledBefore(prepare);
    await request(app)
      .post('/daemon/update/restart')
      .set('Authorization', auth)
      .send({})
      .expect(202);
    await vi.waitFor(() => expect(rollbackActivation).toHaveBeenCalledOnce());
    expect(recheck).toHaveBeenCalledWith(runtimeTarget);
    expect(commit).toHaveBeenCalledWith(runtimeTarget);
    expect(recheck).toHaveBeenCalledBefore(activate);
    expect(commit).toHaveBeenCalledBefore(activate);
    expect(rollbackAdoption).toHaveBeenCalledOnce();
    const [launcher, handoff] = mocks.restart.mock.calls[0]!;
    expect(launcher).toBe(join(standaloneDir, 'bin', 'qwen'));
    expect(parseManagedRecoveryHandoff(handoff)).toEqual({
      stamp: 'b'.repeat(64),
      adoptionMarker: {
        path: markerPath,
        content: '/source',
        previousContent: null,
      },
    });
    for (const root of [
      standaloneDir,
      `${standaloneDir}.old`,
      `${standaloneDir}.failed`,
    ]) {
      const blocked = makeIsolatedApp({
        managedUpdate: {
          dataDir: join(root, 'database'),
          needsConsent: false,
          prepare,
        },
        manualOnlyInstructions: () => ['manual'],
      });
      const response = await request(blocked.app)
        .get('/daemon/update')
        .set('Authorization', auth);
      expect(response.body).toMatchObject({
        canInstall: false,
        instructions: expect.arrayContaining([
          'manual',
          expect.stringContaining('Move --managed-data-dir'),
        ]),
      });
    }
    const reverse = makeIsolatedApp({
      managedUpdate: {
        dataDir: '/data',
        explicitPath: join(standaloneDir, '..'),
        needsConsent: false,
        prepare,
      },
      manualOnlyInstructions: () => ['manual'],
    });
    const reverseResponse = await request(reverse.app)
      .get('/daemon/update')
      .set('Authorization', auth);
    expect(reverseResponse.body).toMatchObject({
      canInstall: false,
      instructions: expect.arrayContaining([
        'manual',
        expect.stringContaining('Move --managed-data-dir'),
      ]),
    });
  });

  it('runs adoption commit under the standalone activation hook', async () => {
    const standaloneDir = await mkdtemp(join(tmpdir(), 'managed-update-'));
    await mkdir(join(standaloneDir, 'bin'));
    await writeFile(join(standaloneDir, 'bin', 'qwen'), '', { mode: 0o700 });
    mocks.installation.mockResolvedValue({ isStandalone: true, standaloneDir });
    onTestFinished(() => rm(standaloneDir, { recursive: true, force: true }));
    const order: string[] = [];
    const recheck = vi.fn(async () => {
      order.push('recheck');
    });
    const commit = vi.fn(async () => {
      order.push('commit');
      return {
        adoptionMarker: {
          path: join(standaloneDir, '.adopted-runtime'),
          content: '/source',
          previousContent: null,
        },
        rollback: vi.fn(),
      };
    });
    const activate = vi.fn(
      async (
        beforeActivate?: () => Promise<{ rollback?(): void } | undefined>,
      ) => {
        order.push('activate-start');
        const adoption = await beforeActivate?.();
        order.push(adoption ? 'adoption-ready' : 'no-adoption');
        return 'done';
      },
    );
    mocks.standalone.mockResolvedValueOnce({
      activate,
      installedIdentity: { dev: 1, ino: 2, birthtimeMs: 3 },
      cleanup: vi.fn(),
      rollbackActivation: vi.fn(),
      recoveryStamp: 'e'.repeat(64),
      managedRuntimeTarget: { runtimeVersion: '1.9.0' },
    });
    mocks.restart.mockResolvedValueOnce(undefined);
    const { app, token } = makeIsolatedApp({
      managedUpdate: {
        dataDir: '/data',
        needsConsent: false,
        prepare: vi.fn(async () => {}),
        recheck,
        commit,
      },
      manualOnlyInstructions: () => ['manual'],
    });
    const auth = `Bearer ${token}`;
    await request(app)
      .get('/daemon/update')
      .set('Authorization', auth)
      .expect(200);
    await request(app)
      .post('/daemon/update/prepare')
      .set('Authorization', auth)
      .send({})
      .expect(202);
    await vi.waitFor(async () => {
      const response = await request(app)
        .get('/daemon/update')
        .set('Authorization', auth);
      expect(response.body.state).toBe('ready');
    });
    await request(app)
      .post('/daemon/update/restart')
      .set('Authorization', auth)
      .send({})
      .expect(202);
    await vi.waitFor(() => expect(mocks.restart).toHaveBeenCalledOnce());
    expect(order).toEqual([
      'activate-start',
      'recheck',
      'commit',
      'adoption-ready',
    ]);
  });

  it('rejects adoption consent after the update is already prepared', async () => {
    const standaloneDir = await mkdtemp(join(tmpdir(), 'managed-update-'));
    await mkdir(join(standaloneDir, 'bin'));
    await writeFile(join(standaloneDir, 'bin', 'qwen'), '', { mode: 0o700 });
    mocks.installation.mockResolvedValue({ isStandalone: true, standaloneDir });
    onTestFinished(() => rm(standaloneDir, { recursive: true, force: true }));
    mocks.standalone.mockResolvedValueOnce({
      activate: vi.fn(async () => 'done'),
      cleanup: vi.fn(),
      managedRuntimeTarget: { runtimeVersion: '1.9.0' },
    });
    const prepare = vi.fn(async () => {});
    const { app, token } = makeIsolatedApp({
      managedUpdate: { dataDir: '/data', needsConsent: false, prepare },
      manualOnlyInstructions: () => ['manual'],
    });
    const auth = `Bearer ${token}`;
    await request(app)
      .get('/daemon/update')
      .set('Authorization', auth)
      .expect(200);
    await request(app)
      .post('/daemon/update/prepare')
      .set('Authorization', auth)
      .send({})
      .expect(202);
    await vi.waitFor(async () => {
      const response = await request(app)
        .get('/daemon/update')
        .set('Authorization', auth);
      expect(response.body.state).toBe('ready');
    });
    const rejected = await request(app)
      .post('/daemon/update/prepare')
      .set('Authorization', auth)
      .send({ adoptRuntime: true })
      .expect(409);
    expect(rejected.body.code).toBe('update_unavailable');
  });

  it('discards a staged CLI when runtime preparation fails', async () => {
    const standaloneDir = await mkdtemp(join(tmpdir(), 'managed-update-'));
    await mkdir(join(standaloneDir, 'bin'));
    await writeFile(join(standaloneDir, 'bin', 'qwen'), '', { mode: 0o700 });
    mocks.installation.mockResolvedValue({ isStandalone: true, standaloneDir });
    onTestFinished(() => rm(standaloneDir, { recursive: true, force: true }));
    const cleanup = vi.fn();
    const activate = vi.fn();
    mocks.standalone.mockResolvedValueOnce({
      activate,
      cleanup,
      managedRuntimeTarget: { runtimeVersion: '1.9.0' },
    });
    const prepare = vi.fn(async () => {
      throw new Error('runtime download failed');
    });
    const { app, token } = makeIsolatedApp({
      managedUpdate: { dataDir: '/data', needsConsent: false, prepare },
      manualOnlyInstructions: () => ['manual'],
    });
    const auth = `Bearer ${token}`;
    await request(app)
      .get('/daemon/update')
      .set('Authorization', auth)
      .expect(200);
    await request(app)
      .post('/daemon/update/prepare')
      .set('Authorization', auth)
      .send({})
      .expect(202);
    await vi.waitFor(async () => {
      const response = await request(app)
        .get('/daemon/update')
        .set('Authorization', auth);
      expect(response.body).toMatchObject({
        state: 'error',
        message: 'runtime download failed',
      });
    });
    expect(prepare).toHaveBeenCalledWith({ runtimeVersion: '1.9.0' });
    expect(cleanup).toHaveBeenCalledOnce();
    expect(activate).not.toHaveBeenCalled();
  });

  it('rolls back a newly created adoption marker when activation fails', async () => {
    const standaloneDir = await mkdtemp(join(tmpdir(), 'managed-update-'));
    await mkdir(join(standaloneDir, 'bin'));
    await writeFile(join(standaloneDir, 'bin', 'qwen'), '', { mode: 0o700 });
    mocks.installation.mockResolvedValue({ isStandalone: true, standaloneDir });
    onTestFinished(() => rm(standaloneDir, { recursive: true, force: true }));
    const cleanup = vi.fn();
    const rollbackAdoption = vi.fn(() => {
      throw new Error('marker rollback failed');
    });
    const markerPath = join(standaloneDir, '.adopted-runtime');
    const commit = vi.fn(async () => ({
      adoptionMarker: {
        path: markerPath,
        content: '/source',
        previousContent: null,
      },
      rollback: rollbackAdoption,
    }));
    mocks.standalone.mockResolvedValueOnce({
      activate: vi.fn(async () => {
        throw new Error('activation failed');
      }),
      cleanup,
      recoveryStamp: 'c'.repeat(64),
      managedRuntimeTarget: { runtimeVersion: '1.9.0' },
    });
    const { app, token } = makeIsolatedApp({
      managedUpdate: {
        dataDir: '/data',
        needsConsent: false,
        prepare: vi.fn(async () => {}),
        recheck: vi.fn(async () => {}),
        commit,
      },
      manualOnlyInstructions: () => ['manual'],
    });
    const auth = `Bearer ${token}`;
    await request(app)
      .get('/daemon/update')
      .set('Authorization', auth)
      .expect(200);
    await request(app)
      .post('/daemon/update/prepare')
      .set('Authorization', auth)
      .send({})
      .expect(202);
    await vi.waitFor(async () => {
      const response = await request(app)
        .get('/daemon/update')
        .set('Authorization', auth);
      expect(response.body.state).toBe('ready');
    });
    await request(app)
      .post('/daemon/update/restart')
      .set('Authorization', auth)
      .send({})
      .expect(202);
    await vi.waitFor(async () => {
      const response = await request(app)
        .get('/daemon/update')
        .set('Authorization', auth);
      expect(response.body).toMatchObject({
        state: 'error',
        message: 'activation failed; marker rollback failed',
      });
    });
    expect(rollbackAdoption).toHaveBeenCalledOnce();
    expect(mocks.restart).not.toHaveBeenCalled();
  });

  it('keeps the committed adoption marker when the standalone rollback fails', async () => {
    const standaloneDir = await mkdtemp(join(tmpdir(), 'managed-update-'));
    await mkdir(join(standaloneDir, 'bin'));
    await writeFile(join(standaloneDir, 'bin', 'qwen'), '', { mode: 0o700 });
    mocks.installation.mockResolvedValue({ isStandalone: true, standaloneDir });
    onTestFinished(() => rm(standaloneDir, { recursive: true, force: true }));
    const rollbackAdoption = vi.fn();
    const commit = vi.fn(async () => ({
      adoptionMarker: {
        path: join(standaloneDir, '.adopted-runtime'),
        content: '/source',
        previousContent: null,
      },
      rollback: rollbackAdoption,
    }));
    mocks.standalone.mockResolvedValueOnce({
      activate: vi.fn(async () => 'done'),
      cleanup: vi.fn(),
      rollbackActivation: vi.fn(() => {
        throw new Error('base rollback failed');
      }),
      recoveryStamp: 'd'.repeat(64),
      managedRuntimeTarget: { runtimeVersion: '1.9.0' },
    });
    mocks.restart.mockRejectedValueOnce(new Error('restart failed'));
    const { app, token } = makeIsolatedApp({
      managedUpdate: {
        dataDir: '/data',
        needsConsent: false,
        prepare: vi.fn(async () => {}),
        recheck: vi.fn(async () => {}),
        commit,
      },
      manualOnlyInstructions: () => ['manual'],
    });
    const auth = `Bearer ${token}`;
    await request(app)
      .get('/daemon/update')
      .set('Authorization', auth)
      .expect(200);
    await request(app)
      .post('/daemon/update/prepare')
      .set('Authorization', auth)
      .send({})
      .expect(202);
    await vi.waitFor(async () => {
      const response = await request(app)
        .get('/daemon/update')
        .set('Authorization', auth);
      expect(response.body.state).toBe('ready');
    });
    await request(app)
      .post('/daemon/update/restart')
      .set('Authorization', auth)
      .send({})
      .expect(202);
    await vi.waitFor(async () => {
      const response = await request(app)
        .get('/daemon/update')
        .set('Authorization', auth);
      expect(response.body).toMatchObject({
        state: 'error',
        message: 'restart failed; base rollback failed',
      });
    });
    expect(rollbackAdoption).not.toHaveBeenCalled();
  });

  it('stages a managed npm target with runtime metadata and hands off its npm pin', async () => {
    const launcherDir = await mkdtemp(join(tmpdir(), 'managed-npm-launcher-'));
    onTestFinished(() => rm(launcherDir, { recursive: true, force: true }));
    const bootstrap = join(launcherDir, 'cli-entry.js');
    await writeFile(bootstrap, '');
    await writeFile(
      join(launcherDir, 'package.json'),
      JSON.stringify({ name: '@qwen-code/qwen-code' }),
    );
    const launcher = await realpath(bootstrap);
    const pin = JSON.stringify({
      bootstrap: launcher,
      updateRoot: join(launcherDir, 'updates'),
      version: '2.0.0',
    });
    vi.stubEnv('QWEN_CODE_CLI', bootstrap);
    vi.stubEnv(
      'QWEN_CODE_MANAGED_NPM_PIN',
      JSON.stringify({
        bootstrap: launcher,
        updateRoot: join(launcherDir, 'updates'),
        version: '1.0.0',
      }),
    );
    mocks.installation.mockResolvedValue({
      isStandalone: false,
      isGlobal: true,
      packageManager: 'npm',
    });
    const runtimeTarget = {
      runtimeVersion: '1.9.0',
      serverSha256: 'a'.repeat(64),
    };
    const activate = vi.fn(async () => {});
    const cleanup = vi.fn();
    mocks.stageNpm.mockResolvedValueOnce({
      npmPin: pin,
      managedRuntimeTarget: runtimeTarget,
      activate,
      cleanup,
    });
    mocks.restart.mockResolvedValueOnce(undefined);
    const prepare = vi.fn(async () => {});
    const recheck = vi.fn(async () => {});
    const commit = vi.fn(async () => undefined);
    const { app, token } = makeIsolatedApp({
      managedUpdate: {
        dataDir: '/data',
        needsConsent: false,
        prepare,
        recheck,
        commit,
      },
      manualOnlyInstructions: () => ['manual'],
    });
    const auth = `Bearer ${token}`;
    const check = await request(app)
      .get('/daemon/update')
      .set('Authorization', auth)
      .expect(200);
    expect(check.body).toMatchObject({ state: 'available', canInstall: true });
    expect(mocks.stageNpm).not.toHaveBeenCalled();
    await request(app)
      .post('/daemon/update/prepare')
      .set('Authorization', auth)
      .send({})
      .expect(202);
    await vi.waitFor(async () => {
      const response = await request(app)
        .get('/daemon/update')
        .set('Authorization', auth);
      expect(response.body.state).toBe('ready');
    });
    expect(mocks.stageNpm).toHaveBeenCalledExactlyOnceWith(
      '2.0.0',
      launcher,
      'installed',
    );
    expect(prepare).toHaveBeenCalledWith(runtimeTarget);
    await request(app)
      .post('/daemon/update/restart')
      .set('Authorization', auth)
      .send({})
      .expect(202);
    await vi.waitFor(() => expect(mocks.restart).toHaveBeenCalledOnce());
    expect(mocks.restart).toHaveBeenCalledExactlyOnceWith(launcher, pin);
    expect(recheck).toHaveBeenCalledWith(runtimeTarget);
    expect(commit).toHaveBeenCalledWith(runtimeTarget);
    expect(activate).toHaveBeenCalledOnce();
  });

  it('keeps the committed adoption marker when restart fails on a standalone target', async () => {
    const standaloneDir = await mkdtemp(join(tmpdir(), 'managed-update-'));
    await mkdir(join(standaloneDir, 'bin'));
    await writeFile(join(standaloneDir, 'bin', 'qwen'), '', { mode: 0o700 });
    mocks.installation.mockResolvedValue({ isStandalone: true, standaloneDir });
    onTestFinished(() => rm(standaloneDir, { recursive: true, force: true }));
    const rollbackAdoption = vi.fn();
    const commit = vi.fn(async () => ({
      adoptionMarker: {
        path: join(standaloneDir, '.adopted-runtime'),
        content: '/source',
        previousContent: null,
      },
      rollback: rollbackAdoption,
    }));
    mocks.standalone.mockResolvedValueOnce({
      activate: vi.fn(async () => 'done'),
      cleanup: vi.fn(),
      managedRuntimeTarget: { runtimeVersion: '1.9.0' },
    });
    mocks.restart.mockRejectedValueOnce(new Error('restart failed'));
    const { app, token } = makeIsolatedApp({
      managedUpdate: {
        dataDir: '/data',
        needsConsent: false,
        prepare: vi.fn(async () => {}),
        recheck: vi.fn(async () => {}),
        commit,
      },
      manualOnlyInstructions: () => ['manual'],
    });
    const auth = `Bearer ${token}`;
    await request(app)
      .get('/daemon/update')
      .set('Authorization', auth)
      .expect(200);
    await request(app)
      .post('/daemon/update/prepare')
      .set('Authorization', auth)
      .send({})
      .expect(202);
    await vi.waitFor(async () => {
      const response = await request(app)
        .get('/daemon/update')
        .set('Authorization', auth);
      expect(response.body.state).toBe('ready');
    });
    await request(app)
      .post('/daemon/update/restart')
      .set('Authorization', auth)
      .send({})
      .expect(202);
    await vi.waitFor(async () => {
      const response = await request(app)
        .get('/daemon/update')
        .set('Authorization', auth);
      expect(response.body).toMatchObject({
        state: 'error',
        message: 'restart failed',
      });
    });
    expect(rollbackAdoption).not.toHaveBeenCalled();
  });

  it('keeps managed manual instructions when auto-update cannot prepare', async () => {
    mocks.installation.mockResolvedValue({
      isStandalone: false,
      isGlobal: false,
      packageManager: 'unknown',
    });
    const { app, token } = makeIsolatedApp({
      managedUpdate: {
        dataDir: '/data',
        needsConsent: false,
        prepare: vi.fn(async () => {}),
      },
      manualOnlyInstructions: () => ['manual managed instructions'],
    });
    const response = await request(app)
      .get('/daemon/update')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    expect(response.body).toMatchObject({
      state: 'available',
      canInstall: false,
      instructions: [
        'manual managed instructions',
        'npm i -g @qwen-code/qwen-code@2.0.0',
      ],
    });
    await request(app)
      .post('/daemon/update/prepare')
      .set('Authorization', `Bearer ${token}`)
      .send({ adoptRuntime: true })
      .expect(409);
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
      instructions: [
        'Download qwen-code-managed-local v2.0.0 and restart.',
        'npm i -g @qwen-code/qwen-code@2.0.0',
      ],
    });
    expect(mocks.installation).toHaveBeenCalled();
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
