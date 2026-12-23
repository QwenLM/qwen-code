/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PairingStore } from '@qwen-code/channel-base';
import type { CreatePairingRequestResult } from '@qwen-code/channel-base';
import { describe, expect, it, vi } from 'vitest';
import {
  loadSettings,
  resetHomeEnvBootstrapForTesting,
} from '@qwen-code/settings/config/settings.js';
import type { ChannelSettingsSnapshot } from './channel-settings-store.js';
import { WorkspaceChannelSettingsStore } from './channel-settings-store.js';
import {
  createChannelManagementService,
  type ChannelManagementWorkerManager,
} from './channel-management-service.js';
import {
  createChannelRestoreFailures,
  type ChannelRestoreFailures,
} from './channel-restore-failures.js';

// The home-directory scope-collapse test redirects the settings loader's home
// directory; every other consumer keeps the real one.
const mockHome = vi.hoisted(() => ({ dir: '' }));
vi.mock('node:os', async (importOriginal) => {
  const actualOs = await importOriginal<typeof import('node:os')>();
  // Mock both the named and the default export: consumers that do
  // `import os from 'node:os'` would otherwise resolve the real home
  // directory while the test believes it was redirected.
  const homedir = () => mockHome.dir || actualOs.homedir();
  return {
    ...actualOs,
    homedir,
    default: { ...actualOs, homedir },
  };
});

const WORKSPACE = '/ws/primary';

function settingsSnapshot(
  overrides: Partial<ChannelSettingsSnapshot> = {},
): ChannelSettingsSnapshot {
  return {
    revision: 'rev-1',
    channels: {
      bot: {
        type: 'dingtalk',
        clientId: 'client-id',
        clientSecret: '$BOT_SECRET',
        senderPolicy: 'open',
      },
    },
    startupNames: [],
    ...overrides,
  };
}

function setup(options: {
  snapshot?: ChannelSettingsSnapshot;
  committedNames?: string[];
  workspaceCwd?: string;
  restoreFailures?: ChannelRestoreFailures;
  mergedChannels?: Record<string, unknown>;
}) {
  let persisted = options.snapshot ?? settingsSnapshot();
  const store = {
    snapshot: vi.fn(() => persisted),
    upsert: vi.fn(async (name, request) => {
      const previous = persisted.channels[name] ?? {};
      const clientSecret =
        request.secrets?.clientSecret?.operation === 'clear'
          ? undefined
          : previous['clientSecret'];
      persisted = settingsSnapshot({
        revision: 'rev-2',
        channels: {
          ...persisted.channels,
          [name]: {
            ...request.config,
            ...(clientSecret === undefined ? {} : { clientSecret }),
          },
        },
        startupNames: persisted.startupNames,
      });
      return persisted;
    }),
    remove: vi.fn(async (name) => {
      const channels = { ...persisted.channels };
      delete channels[name];
      persisted = settingsSnapshot({
        revision: 'rev-2',
        channels,
        startupNames: persisted.startupNames.filter((item) => item !== name),
      });
      return persisted;
    }),
    setStartupNames: vi.fn(async (startupNames) => {
      persisted = settingsSnapshot({
        revision: 'rev-2',
        channels: persisted.channels,
        startupNames: [...startupNames],
      });
      return persisted;
    }),
  };
  let names = options.committedNames ?? [];
  const manager: ChannelManagementWorkerManager & {
    reload: ReturnType<typeof vi.fn>;
    reloadWorkspace: ReturnType<typeof vi.fn>;
    setChannelEnabled: ReturnType<typeof vi.fn>;
  } = {
    committedChannelNames: vi.fn(() => [...names]),
    state: vi.fn(() => ({
      enabled: names.length > 0,
      selection:
        names.length > 0 ? { mode: 'names' as const, names: [...names] } : null,
      transition: 'idle' as const,
      workers:
        names.length > 0
          ? [
              {
                enabled: true,
                state: 'running' as const,
                channels: [...names],
                requestedChannels: [...names],
                adapters: names.map((name) => ({
                  name,
                  state: 'connected' as const,
                })),
                workspaceId: 'primary',
                workspaceCwd: options.workspaceCwd ?? WORKSPACE,
                primary: true,
              },
            ]
          : [],
    })),
    setChannelEnabled: vi.fn(async ({ name }, enabled) => {
      names = enabled
        ? names.includes(name)
          ? names
          : [...names, name]
        : names.filter((item) => item !== name);
    }),
    reload: vi.fn(async () => ({
      enabled: true,
      state: 'running' as const,
      channels: [...names],
    })),
    reloadWorkspace: vi.fn(async () => ({
      enabled: true,
      state: 'running' as const,
      channels: [...names],
    })),
  };
  // The merged system + user + workspace view the worker resolves; by
  // default it mirrors what this scope persisted.
  const loadChannelsConfig = vi.fn(() => ({
    ...(options.mergedChannels ?? persisted.channels),
  }));
  const service = createChannelManagementService({
    workspaceCwd: WORKSPACE,
    store,
    manager,
    loadChannelsConfig,
    ...(options.restoreFailures
      ? { restoreFailures: options.restoreFailures }
      : {}),
  });
  return {
    service,
    store,
    manager,
    loadChannelsConfig,
    persisted: () => persisted,
  };
}

function codeOf(result: CreatePairingRequestResult): string {
  if ('code' in result) return result.code;
  throw new Error(
    `expected a pairing code, got rejection "${result.rejected}"`,
  );
}

describe('createChannelManagementService', () => {
  it('lists sanitized config, secret presence, startup selection, and runtime', async () => {
    const { service } = setup({ committedNames: ['bot'] });

    const result = await service.list();

    expect(result.instances['bot']).toEqual({
      name: 'bot',
      config: {
        type: 'dingtalk',
        clientId: 'client-id',
        senderPolicy: 'open',
      },
      secrets: {
        clientSecret: { present: true, source: 'environment' },
      },
      startsWithServe: false,
      runtime: { state: 'connected' },
    });
  });

  it('projects the all startup sentinel onto configured instances', async () => {
    const { service } = setup({
      snapshot: settingsSnapshot({ startupNames: [' all '] }),
    });

    const result = await service.list();

    expect(result.instances['bot']?.startsWithServe).toBe(true);
  });

  it('does not expose config fields from an unmanaged channel type', async () => {
    const { service } = setup({
      snapshot: settingsSnapshot({
        channels: {
          legacy: {
            type: 'telegram',
            token: '$LEGACY_TOKEN',
            senderPolicy: 'open',
          },
        },
      }),
    });

    const result = await service.list();

    expect(result.instances['legacy']).toMatchObject({
      config: { type: 'telegram' },
      secrets: {},
    });
    expect(JSON.stringify(result.instances['legacy'])).not.toContain(
      'LEGACY_TOKEN',
    );
  });

  it('redacts credentials from adapter runtime errors', async () => {
    const { service, manager } = setup({ committedNames: ['bot'] });
    const state = manager.state();
    vi.mocked(manager.state).mockReturnValue({
      ...state,
      workers: state.workers.map((worker) => ({
        ...worker,
        adapters: [
          {
            name: 'bot',
            state: 'error' as const,
            error: 'connect failed clientSecret=top-secret',
          },
        ],
      })),
    });

    const result = await service.list();

    expect(result.instances['bot']?.runtime).toEqual({
      state: 'error',
      lastError: 'connect failed clientSecret=<redacted>',
    });
  });

  it('keeps a failed replacement config and reports the instance as error', async () => {
    const { service, store, manager, persisted } = setup({
      committedNames: ['other', 'bot'],
    });
    manager.reloadWorkspace.mockRejectedValueOnce(
      new Error('invalid token clientSecret=start-secret'),
    );

    const result = await service.upsert('bot', {
      expectedRevision: 'rev-1',
      config: {
        type: 'dingtalk',
        clientId: 'client-id',
        senderPolicy: 'pairing',
      },
      secrets: { clientSecret: { operation: 'clear' } },
    });

    expect(store.upsert).toHaveBeenCalledBefore(manager.reloadWorkspace);
    expect(persisted().channels['bot']).not.toHaveProperty('clientSecret');
    expect(manager.setChannelEnabled).toHaveBeenCalledWith(
      { name: 'bot', workspaceCwd: WORKSPACE },
      false,
    );
    expect(result.instance.runtime).toEqual({
      state: 'error',
      lastError: 'invalid token clientSecret=<redacted>',
    });
    expect(manager.reload).not.toHaveBeenCalled();
    expect(manager.reloadWorkspace).toHaveBeenCalledWith(WORKSPACE, 'bot');
  });

  it('rejects a config whose effective cwd escapes the selected workspace', async () => {
    const { service, store, manager } = setup({ committedNames: [] });

    await expect(
      service.upsert('bot', {
        expectedRevision: 'rev-1',
        config: {
          type: 'dingtalk',
          cwd: '../secondary',
        },
      }),
    ).rejects.toMatchObject({ code: 'channel_workspace_mismatch' });

    expect(store.upsert).not.toHaveBeenCalled();
    expect(manager.setChannelEnabled).not.toHaveBeenCalled();
  });

  it('rejects an upsert that omits cwd on a stored cross-workspace config', async () => {
    const { service, store, manager } = setup({
      snapshot: settingsSnapshot({
        channels: {
          bot: {
            type: 'dingtalk',
            cwd: '../secondary',
            senderPolicy: 'pairing',
          },
        },
      }),
    });

    await expect(
      service.upsert('bot', {
        expectedRevision: 'rev-1',
        config: { type: 'dingtalk', senderPolicy: 'open' },
      }),
    ).rejects.toMatchObject({ code: 'channel_workspace_mismatch' });

    expect(store.upsert).not.toHaveBeenCalled();
    expect(manager.setChannelEnabled).not.toHaveBeenCalled();
    expect(manager.reloadWorkspace).not.toHaveBeenCalled();
  });

  it('fails closed for lifecycle and pairing on a legacy cross-workspace config', async () => {
    const { service, store, manager } = setup({
      committedNames: ['bot'],
      snapshot: settingsSnapshot({
        channels: {
          bot: {
            type: 'dingtalk',
            cwd: '../secondary',
            senderPolicy: 'pairing',
          },
        },
      }),
    });

    await expect(service.start('bot')).rejects.toMatchObject({
      code: 'channel_workspace_mismatch',
    });
    await expect(service.stop('bot')).rejects.toMatchObject({
      code: 'channel_workspace_mismatch',
    });
    await expect(
      service.setStartup('bot', {
        expectedRevision: 'rev-1',
        enabled: true,
      }),
    ).rejects.toMatchObject({ code: 'channel_workspace_mismatch' });
    await expect(service.restart('bot')).rejects.toMatchObject({
      code: 'channel_workspace_mismatch',
    });
    await expect(
      service.remove('bot', { expectedRevision: 'rev-1' }),
    ).rejects.toMatchObject({ code: 'channel_workspace_mismatch' });
    await expect(service.pairingRequests('bot')).rejects.toMatchObject({
      code: 'channel_workspace_mismatch',
    });
    await expect(service.pairingApprovals('bot')).rejects.toMatchObject({
      code: 'channel_workspace_mismatch',
    });
    await expect(
      service.revokePairingApproval('bot', {
        type: 'user',
        id: 'sender-1',
      }),
    ).rejects.toMatchObject({
      code: 'channel_workspace_mismatch',
    });

    expect(store.setStartupNames).not.toHaveBeenCalled();
    expect(store.remove).not.toHaveBeenCalled();
    expect(manager.setChannelEnabled).not.toHaveBeenCalled();
    expect(manager.reloadWorkspace).not.toHaveBeenCalled();
  });

  it('manages pairing requests and approvals in the selected workspace scope', async () => {
    const previousQwenHome = process.env['QWEN_HOME'];
    const qwenHome = await fs.mkdtemp(
      path.join(os.tmpdir(), 'channel-management-pairing-'),
    );
    process.env['QWEN_HOME'] = qwenHome;
    try {
      const { service } = setup({
        snapshot: settingsSnapshot({
          channels: {
            bot: {
              type: 'dingtalk',
              senderPolicy: 'pairing',
            },
          },
        }),
      });
      const pairing = new PairingStore('bot', WORKSPACE);
      const created = pairing.createRequest('sender-1', 'Alice');
      expect(created).toEqual({ code: expect.any(String) });
      const code = codeOf(created);

      await expect(service.pairingRequests('bot')).resolves.toEqual({
        requests: [
          expect.objectContaining({
            senderId: 'sender-1',
            senderName: 'Alice',
            code,
          }),
        ],
      });
      await expect(service.approvePairing('bot', code)).resolves.toEqual({
        approved: expect.objectContaining({ senderId: 'sender-1', code }),
        requests: [],
      });
      expect(pairing.isApproved('sender-1')).toBe(true);
      await expect(service.pairingApprovals('bot')).resolves.toEqual({
        senderIds: ['sender-1'],
        groupIds: [],
      });
      await expect(
        service.revokePairingApproval('bot', {
          type: 'user',
          id: 'sender-1',
        }),
      ).resolves.toEqual({
        revoked: 'sender-1',
        senderIds: [],
        groupIds: [],
      });
      expect(pairing.isApproved('sender-1')).toBe(false);
      await expect(
        service.revokePairingApproval('bot', {
          type: 'user',
          id: 'sender-1',
        }),
      ).rejects.toMatchObject({
        code: 'channel_pairing_approval_not_found',
      });
    } finally {
      if (previousQwenHome === undefined) delete process.env['QWEN_HOME'];
      else process.env['QWEN_HOME'] = previousQwenHome;
      await fs.rm(qwenHome, { recursive: true, force: true });
    }
  });

  it('manages group pairing when groupPolicy uses pairing mode', async () => {
    const previousQwenHome = process.env['QWEN_HOME'];
    const qwenHome = await fs.mkdtemp(
      path.join(os.tmpdir(), 'channel-management-group-pairing-'),
    );
    process.env['QWEN_HOME'] = qwenHome;
    try {
      const { service } = setup({
        snapshot: settingsSnapshot({
          channels: {
            bot: {
              type: 'dingtalk',
              senderPolicy: 'open',
              groupPolicy: 'pairing',
            },
          },
        }),
      });
      const pairing = new PairingStore('bot', WORKSPACE);
      const code = codeOf(
        pairing.createGroupRequest(
          'group-1',
          'Release Team',
          'sender-1',
          'Alice',
        ),
      );
      const secondCode = codeOf(
        pairing.createGroupRequest(
          'group-2',
          'Platform Team',
          'sender-2',
          'Bob',
        ),
      );

      await expect(service.pairingRequests('bot')).resolves.toEqual({
        requests: [
          expect.objectContaining({
            senderId: 'sender-1',
            subject: {
              type: 'group',
              id: 'group-1',
              name: 'Release Team',
            },
          }),
          expect.objectContaining({
            senderId: 'sender-2',
            subject: {
              type: 'group',
              id: 'group-2',
              name: 'Platform Team',
            },
          }),
        ],
      });
      await expect(service.approvePairing('bot', code)).resolves.toEqual({
        approved: expect.objectContaining({
          subject: { type: 'group', id: 'group-1', name: 'Release Team' },
        }),
        requests: [
          expect.objectContaining({
            subject: { type: 'group', id: 'group-2', name: 'Platform Team' },
          }),
        ],
      });
      await service.approvePairing('bot', secondCode);
      await expect(service.pairingApprovals('bot')).resolves.toEqual({
        senderIds: [],
        groupIds: ['group-1', 'group-2'],
      });
      await expect(
        service.revokePairingApproval('bot', {
          type: 'group',
          id: 'group-1',
        }),
      ).resolves.toEqual({
        revoked: 'group-1',
        senderIds: [],
        groupIds: ['group-2'],
      });
      await expect(
        service.revokePairingApproval('bot', {
          type: 'group',
          id: 'group-1',
        }),
      ).rejects.toMatchObject({
        code: 'channel_pairing_approval_not_found',
      });
    } finally {
      if (previousQwenHome === undefined) delete process.env['QWEN_HOME'];
      else process.env['QWEN_HOME'] = previousQwenHome;
      await fs.rm(qwenHome, { recursive: true, force: true });
    }
  });

  it('retains the reload diagnostic when stopping the failed replacement also fails', async () => {
    const { service, manager } = setup({ committedNames: ['bot'] });
    manager.reloadWorkspace.mockRejectedValueOnce(
      new Error('invalid token clientSecret=start-secret'),
    );
    manager.setChannelEnabled.mockRejectedValueOnce(
      new Error('stop failed clientSecret=stop-secret'),
    );

    const result = await service.upsert('bot', {
      expectedRevision: 'rev-1',
      config: {
        type: 'dingtalk',
        clientId: 'client-id',
        senderPolicy: 'pairing',
      },
    });

    expect(result.instance.runtime).toEqual({
      state: 'error',
      lastError: 'invalid token clientSecret=<redacted>',
    });
    expect(manager.setChannelEnabled).toHaveBeenCalledWith(
      { name: 'bot', workspaceCwd: WORKSPACE },
      false,
    );
  });

  it('clears a stale runtime diagnostic after a successful replacement', async () => {
    const { service, manager } = setup({ committedNames: ['bot'] });
    manager.reloadWorkspace.mockRejectedValueOnce(new Error('stale failure'));

    await expect(service.restart('bot')).rejects.toThrow('stale failure');
    expect((await service.list()).instances['bot']?.runtime).toEqual({
      state: 'error',
      lastError: 'stale failure',
    });

    const result = await service.upsert('bot', {
      expectedRevision: 'rev-1',
      config: {
        type: 'dingtalk',
        clientId: 'client-id',
        senderPolicy: 'pairing',
      },
    });

    expect(result.instance.runtime).toEqual({ state: 'connected' });
  });

  it('lists a channel that failed to restore as an error, not stopped', async () => {
    const restoreFailures = createChannelRestoreFailures();
    restoreFailures.record([
      {
        workspaceCwd: WORKSPACE,
        channel: 'bot',
        message: 'gateway did not answer',
      },
      // Another workspace's same-name channel is not this one.
      {
        workspaceCwd: '/ws/other',
        channel: 'bot',
        message: 'unrelated',
      },
    ]);
    const { service } = setup({ restoreFailures });

    expect((await service.list()).instances['bot']?.runtime).toEqual({
      state: 'error',
      lastError: 'gateway did not answer',
    });
  });

  it('reports a committed channel from its worker, not a restore failure', async () => {
    const restoreFailures = createChannelRestoreFailures();
    restoreFailures.record([
      {
        workspaceCwd: WORKSPACE,
        channel: 'bot',
        message: 'stale',
      },
    ]);
    const { service } = setup({ committedNames: ['bot'], restoreFailures });

    expect((await service.list()).instances['bot']?.runtime).toEqual({
      state: 'connected',
    });
  });

  it.each([
    {
      operation: 'start',
      act: (service: ReturnType<typeof setup>['service']) =>
        service.start('bot'),
    },
    {
      operation: 'stop',
      act: (service: ReturnType<typeof setup>['service']) =>
        service.stop('bot'),
    },
    {
      operation: 'upsert',
      act: (service: ReturnType<typeof setup>['service']) =>
        service.upsert('bot', {
          expectedRevision: 'rev-1',
          config: { type: 'dingtalk', clientId: 'client-id' },
        }),
    },
    {
      operation: 'remove',
      act: (service: ReturnType<typeof setup>['service']) =>
        service.remove('bot', { expectedRevision: 'rev-1' }),
    },
  ])(
    'forgets a restore failure once an operator uses $operation',
    async ({ act }) => {
      const restoreFailures = createChannelRestoreFailures();
      restoreFailures.record([
        {
          workspaceCwd: WORKSPACE,
          channel: 'bot',
          message: 'x',
        },
      ]);
      const { service } = setup({ restoreFailures });

      await act(service);

      expect(restoreFailures.get(WORKSPACE, 'bot')).toBeUndefined();
    },
  );

  it('keeps a restore failure when only the startup flag changes', async () => {
    const restoreFailures = createChannelRestoreFailures();
    restoreFailures.record([
      { workspaceCwd: WORKSPACE, channel: 'bot', message: 'x' },
    ]);
    const { service } = setup({ restoreFailures });

    await service.setStartup('bot', {
      expectedRevision: 'rev-1',
      enabled: false,
    });

    expect(restoreFailures.get(WORKSPACE, 'bot')).toMatchObject({
      message: 'x',
    });
  });

  it('does not delete config when worker stop is unconfirmed', async () => {
    const { service, store, manager, persisted } = setup({
      committedNames: ['bot'],
    });
    vi.mocked(manager.setChannelEnabled).mockRejectedValueOnce(
      Object.assign(new Error('stop unconfirmed'), {
        code: 'channel_worker_stop_failed',
      }),
    );

    await expect(
      service.remove('bot', { expectedRevision: 'rev-1' }),
    ).rejects.toMatchObject({ code: 'channel_worker_stop_failed' });

    expect(store.remove).not.toHaveBeenCalled();
    expect(persisted().channels['bot']).toBeDefined();
  });

  it('rejects stale removal before changing runtime state', async () => {
    const { service, store, manager } = setup({ committedNames: ['bot'] });

    await expect(
      service.remove('bot', { expectedRevision: 'stale' }),
    ).rejects.toMatchObject({ code: 'channel_settings_conflict' });

    expect(store.remove).not.toHaveBeenCalled();
    expect(manager.setChannelEnabled).not.toHaveBeenCalled();
  });

  it('converges an explicitly deleted owned worker after its config disappears', async () => {
    const { service, store, manager } = setup({
      snapshot: settingsSnapshot({ channels: {}, startupNames: ['old-bot'] }),
      committedNames: ['old-bot'],
    });
    expect((await service.list()).instances).toEqual({});
    expect(manager.setChannelEnabled).not.toHaveBeenCalled();
    expect(store.remove).not.toHaveBeenCalled();
    expect(store.snapshot().startupNames).toEqual(['old-bot']);
    expect(manager.state().workers).toHaveLength(1);

    await expect(
      service.remove('old-bot', { expectedRevision: 'rev-1' }),
    ).resolves.toMatchObject({ snapshot: { instances: {} } });

    expect(manager.setChannelEnabled).toHaveBeenCalledWith(
      { name: 'old-bot', workspaceCwd: WORKSPACE },
      false,
    );
    expect(manager.state().workers).toEqual([]);
    expect(manager.state().selection).toBeNull();
    expect(store.remove).toHaveBeenCalledOnce();
  });

  it('converges an owned worker selected by the all sentinel after its config disappears', async () => {
    // `serve.channels: ["all"]` never names the channel literally, so a gate
    // on the scope's literal startup entries cannot see this config loss.
    const { service, store, manager, loadChannelsConfig, persisted } = setup({
      snapshot: settingsSnapshot({ channels: {}, startupNames: ['all'] }),
      committedNames: ['bot'],
    });

    await expect(
      service.remove('bot', { expectedRevision: 'rev-1' }),
    ).resolves.toMatchObject({ snapshot: { instances: {} } });

    expect(loadChannelsConfig).toHaveBeenCalledWith(WORKSPACE);
    expect(manager.setChannelEnabled).toHaveBeenCalledWith(
      { name: 'bot', workspaceCwd: WORKSPACE },
      false,
    );
    expect(manager.state().workers).toEqual([]);
    expect(store.remove).toHaveBeenCalledOnce();
    // The sentinel refers to the remaining configured channels, so it stays.
    expect(persisted().startupNames).toEqual(['all']);
  });

  it('converges an owned worker whose selection was never persisted after its config disappears', async () => {
    // An API- or flag-started channel has no startup entry in any scope.
    const { service, store, manager } = setup({
      snapshot: settingsSnapshot({ channels: {}, startupNames: [] }),
      committedNames: ['bot'],
    });

    await expect(
      service.remove('bot', { expectedRevision: 'rev-1' }),
    ).resolves.toMatchObject({ snapshot: { instances: {} } });

    expect(manager.setChannelEnabled).toHaveBeenCalledWith(
      { name: 'bot', workspaceCwd: WORKSPACE },
      false,
    );
    expect(manager.state().workers).toEqual([]);
    expect(store.remove).toHaveBeenCalledOnce();
  });

  it('converges a stale startup selection when the runtime is silent', async () => {
    // The primary config-loss shape: config gone, daemon restarted, nothing
    // committed and no worker — the delete just cleans the persisted entry.
    const { service, store, manager, persisted } = setup({
      snapshot: settingsSnapshot({ channels: {}, startupNames: ['bot'] }),
      committedNames: [],
    });

    await expect(
      service.remove('bot', { expectedRevision: 'rev-1' }),
    ).resolves.toMatchObject({ snapshot: { instances: {} } });

    expect(manager.setChannelEnabled).not.toHaveBeenCalled();
    expect(store.remove).toHaveBeenCalledOnce();
    expect(persisted().startupNames).toEqual([]);
  });

  it('rejects a false-success deletion while an uncommitted worker is visible', async () => {
    // During an in-flight start or selection replacement a channel can have a
    // visible worker with no committed selection yet; the delete must not
    // report success while that worker keeps running.
    const { service, store, manager } = setup({
      snapshot: settingsSnapshot({ channels: {}, startupNames: [] }),
      committedNames: [],
    });
    const state = manager.state();
    vi.mocked(manager.state).mockReturnValue({
      ...state,
      workers: [
        {
          enabled: true,
          state: 'running' as const,
          channels: ['bot'],
          requestedChannels: ['bot'],
          adapters: [{ name: 'bot', state: 'connected' as const }],
          workspaceId: 'primary',
          workspaceCwd: WORKSPACE,
          primary: true,
        },
      ],
    });

    await expect(
      service.remove('bot', { expectedRevision: 'rev-1' }),
    ).rejects.toMatchObject({
      code: 'channel_runtime_owner_mismatch',
      message: expect.stringContaining(
        'A worker exists but the channel is not committed.',
      ),
    });
    expect(manager.setChannelEnabled).not.toHaveBeenCalled();
    expect(manager.reload).not.toHaveBeenCalled();
    expect(manager.reloadWorkspace).not.toHaveBeenCalled();
    expect(store.remove).not.toHaveBeenCalled();
  });

  it('rejects stale missing-config deletion before stopping its worker', async () => {
    const { service, store, manager } = setup({
      snapshot: settingsSnapshot({ channels: {} }),
      committedNames: ['bot'],
    });

    await expect(
      service.remove('bot', { expectedRevision: 'stale' }),
    ).rejects.toMatchObject({ code: 'channel_settings_conflict' });
    expect(manager.setChannelEnabled).not.toHaveBeenCalled();
    expect(store.remove).not.toHaveBeenCalled();
  });

  it('rejects deletion when the merged view still contains a channel this scope never persisted', async () => {
    // The worker resolves the merged system + user + workspace view, so a
    // channel configured only at user scope runs in this workspace while the
    // resolved scope snapshot shows neither its config nor a startup entry.
    const { service, store, manager } = setup({
      snapshot: settingsSnapshot({ channels: {}, startupNames: [] }),
      committedNames: ['proj'],
      mergedChannels: { proj: { type: 'dingtalk' } },
    });

    await expect(
      service.remove('proj', { expectedRevision: 'rev-1' }),
    ).rejects.toMatchObject({
      code: 'channel_instance_not_found',
      message: expect.stringContaining('another scope'),
    });
    expect(manager.setChannelEnabled).not.toHaveBeenCalled();
    expect(store.remove).not.toHaveBeenCalled();
    expect(manager.committedChannelNames()).toEqual(['proj']);
    expect(manager.state().workers).toHaveLength(1);
  });

  it('rejects with the foreign-owner mismatch when another workspace owns the only runtime trace and nothing is persisted here', async () => {
    // The channel's config lives in another workspace's settings file, so the
    // merged view here no longer contains it; convergence is attempted but
    // the foreign worker blocks it.
    const { service, store, manager } = setup({
      snapshot: settingsSnapshot({ channels: {}, startupNames: [] }),
      committedNames: ['bot'],
    });
    const state = manager.state();
    const worker = state.workers[0]!;
    vi.mocked(manager.state).mockReturnValue({
      ...state,
      workers: [{ ...worker, workspaceCwd: '/ws/other' }],
    });

    await expect(
      service.remove('bot', { expectedRevision: 'rev-1' }),
    ).rejects.toMatchObject({
      code: 'channel_runtime_owner_mismatch',
      message: expect.stringContaining(
        'The only worker belongs to another workspace.',
      ),
    });
    expect(manager.setChannelEnabled).not.toHaveBeenCalled();
    expect(store.remove).not.toHaveBeenCalled();
  });

  it('propagates missing-config worker stop failure without persisting deletion', async () => {
    const { service, store, manager } = setup({
      snapshot: settingsSnapshot({ channels: {}, startupNames: ['bot'] }),
      committedNames: ['bot'],
    });
    manager.setChannelEnabled.mockRejectedValueOnce(
      Object.assign(new Error('stop unconfirmed'), {
        code: 'channel_worker_stop_failed',
      }),
    );

    await expect(
      service.remove('bot', { expectedRevision: 'rev-1' }),
    ).rejects.toMatchObject({ code: 'channel_worker_stop_failed' });
    expect(store.remove).not.toHaveBeenCalled();
    expect(manager.committedChannelNames()).toEqual(['bot']);
  });

  it.each([
    ['foreign', 'The only worker belongs to another workspace.'],
    ['ambiguous', '2 workers claim this channel.'],
    ['unknown', 'Committed selection has no observed worker.'],
    ['uncommitted', 'A worker exists but the channel is not committed.'],
  ])(
    'rejects missing-config deletion with %s runtime ownership',
    async (ownership, reason) => {
      const { service, store, manager } = setup({
        snapshot: settingsSnapshot({ channels: {}, startupNames: ['bot'] }),
        committedNames: ['bot'],
      });
      const state = manager.state();
      const worker = state.workers[0]!;
      vi.mocked(manager.state).mockReturnValue({
        ...state,
        workers:
          ownership === 'unknown'
            ? []
            : ownership === 'ambiguous'
              ? [worker, { ...worker, workspaceCwd: '/ws/other' }]
              : [
                  {
                    ...worker,
                    workspaceCwd:
                      ownership === 'foreign' ? '/ws/other' : WORKSPACE,
                  },
                ],
      });
      if (ownership === 'uncommitted') {
        vi.mocked(manager.committedChannelNames).mockReturnValue([]);
      }

      await expect(
        service.remove('bot', { expectedRevision: 'rev-1' }),
      ).rejects.toMatchObject({
        code: 'channel_runtime_owner_mismatch',
        message: expect.stringContaining(reason),
      });
      expect(manager.setChannelEnabled).not.toHaveBeenCalled();
      expect(store.remove).not.toHaveBeenCalled();
    },
  );

  it('makes repeated missing-config deletion idempotent and clears stale startup names', async () => {
    const { service, manager, persisted } = setup({
      snapshot: settingsSnapshot({ channels: {}, startupNames: ['bot'] }),
      committedNames: ['bot'],
    });
    const first = await service.remove('bot', { expectedRevision: 'rev-1' });
    const second = await service.remove('bot', {
      expectedRevision: first.snapshot.revision,
    });

    expect(second.snapshot.instances).toEqual({});
    expect(second.instance.runtime.state).toBe('stopped');
    expect(persisted().startupNames).toEqual([]);
    expect(manager.setChannelEnabled).toHaveBeenCalledTimes(1);
    expect(manager.state().workers).toEqual([]);
  });

  it('rejects a missing-config deletion while the worker runtime is mid-transition', async () => {
    // A mid-transition manager reports the candidate selection as no workers
    // and nothing committed, which reads as the silent shape; the delete must
    // wait for the manager to settle rather than report a false convergence.
    const { service, store, manager } = setup({
      snapshot: settingsSnapshot({ channels: {}, startupNames: ['bot'] }),
      committedNames: [],
    });
    const state = manager.state();
    vi.mocked(manager.state).mockReturnValue({
      ...state,
      transition: 'starting',
      workers: [],
    });

    await expect(
      service.remove('bot', { expectedRevision: 'rev-1' }),
    ).rejects.toMatchObject({
      code: 'channel_service_conflict',
      message: expect.stringContaining('mid-transition'),
    });
    expect(manager.setChannelEnabled).not.toHaveBeenCalled();
    expect(store.remove).not.toHaveBeenCalled();
  });

  it('rejects a configured deletion while the worker runtime is mid-transition', async () => {
    // The first-start window publishes nothing committed, so the configured
    // branch would otherwise delete the configuration while a worker for it
    // is coming up — the same manager state the missing-config branch
    // already rejects.
    const { service, store, manager } = setup({ committedNames: [] });
    const state = manager.state();
    vi.mocked(manager.state).mockReturnValue({
      ...state,
      transition: 'starting',
      pendingSelection: { mode: 'names', names: ['bot'] },
      workers: [
        {
          enabled: true,
          state: 'starting' as const,
          channels: ['bot'],
          requestedChannels: ['bot'],
          adapters: [{ name: 'bot', state: 'starting' as const }],
          workspaceId: 'primary',
          workspaceCwd: WORKSPACE,
          primary: true,
        },
      ],
    });

    await expect(
      service.remove('bot', { expectedRevision: 'rev-1' }),
    ).rejects.toMatchObject({
      code: 'channel_service_conflict',
      message: expect.stringContaining('mid-transition'),
    });
    expect(manager.setChannelEnabled).not.toHaveBeenCalled();
    expect(store.remove).not.toHaveBeenCalled();
  });

  it('queues a configured deletion behind an unrelated transition instead of rejecting it', async () => {
    // `transition` is one value for the whole daemon: another workspace
    // starting its channel must not turn this workspace's ordinary delete of
    // a channel it runs into a 409. The stop queues behind that transition,
    // and the configuration is removed only once the stop has settled.
    const { service, store, manager } = setup({ committedNames: ['bot'] });
    const state = manager.state();
    vi.mocked(manager.state).mockReturnValue({
      ...state,
      transition: 'reconciling',
      pendingSelection: { mode: 'names', names: ['bot', 'other'] },
    });
    let settleStop!: () => void;
    vi.mocked(manager.setChannelEnabled).mockReturnValueOnce(
      new Promise<void>((resolve) => {
        settleStop = resolve;
      }),
    );

    const removal = service.remove('bot', { expectedRevision: 'rev-1' });
    await vi.waitFor(() =>
      expect(manager.setChannelEnabled).toHaveBeenCalledWith(
        { name: 'bot', workspaceCwd: WORKSPACE },
        false,
      ),
    );
    expect(store.remove).not.toHaveBeenCalled();
    settleStop();
    await removal;
    expect(store.remove).toHaveBeenCalledTimes(1);
  });

  it('deletes a configured channel the in-flight transition leaves out without waiting', async () => {
    const { service, store, manager } = setup({ committedNames: [] });
    const state = manager.state();
    vi.mocked(manager.state).mockReturnValue({
      ...state,
      transition: 'reconciling',
      pendingSelection: { mode: 'names', names: ['other'] },
    });

    await service.remove('bot', { expectedRevision: 'rev-1' });

    expect(manager.setChannelEnabled).not.toHaveBeenCalled();
    expect(store.remove).toHaveBeenCalledTimes(1);
  });

  it('rejects a configured deletion of a name another workspace runs while a transition lists it', async () => {
    // Selection names are not workspace-qualified, and a worker the
    // transition is still starting is not visible yet, so a name another
    // workspace runs cannot be told apart from one moving to this workspace.
    const { service, store, manager } = setup({
      committedNames: ['bot'],
      workspaceCwd: '/tmp/other-workspace',
    });
    const state = manager.state();
    vi.mocked(manager.state).mockReturnValue({
      ...state,
      transition: 'reconciling',
      pendingSelection: { mode: 'names', names: ['bot', 'other'] },
    });

    await expect(
      service.remove('bot', { expectedRevision: 'rev-1' }),
    ).rejects.toMatchObject({ code: 'channel_service_conflict' });
    expect(store.remove).not.toHaveBeenCalled();
  });

  it('rejects a configured deletion while an all-channels selection is starting', async () => {
    const { service, store, manager } = setup({ committedNames: [] });
    const state = manager.state();
    vi.mocked(manager.state).mockReturnValue({
      ...state,
      transition: 'starting',
      pendingSelection: { mode: 'all' },
    });

    await expect(
      service.remove('bot', { expectedRevision: 'rev-1' }),
    ).rejects.toMatchObject({ code: 'channel_service_conflict' });
    expect(store.remove).not.toHaveBeenCalled();
  });

  it('stops and deletes a configured channel while the manager is stopping everything', async () => {
    // A stopping transition starts nothing, so it has no candidate
    // selection; the stop queues behind it.
    const { service, store, manager } = setup({ committedNames: ['bot'] });
    const state = manager.state();
    vi.mocked(manager.state).mockReturnValue({
      ...state,
      transition: 'stopping',
    });

    await service.remove('bot', { expectedRevision: 'rev-1' });

    expect(manager.setChannelEnabled).toHaveBeenCalledWith(
      { name: 'bot', workspaceCwd: WORKSPACE },
      false,
    );
    expect(store.remove).toHaveBeenCalledTimes(1);
  });

  it('rejects a missing-config deletion when the configuration reappears during the worker stop', async () => {
    // The revision token covers only this scope's files, so a configuration
    // written back to another scope while the worker stop is in flight must
    // fail closed instead of converging.
    const { service, store, manager, loadChannelsConfig } = setup({
      snapshot: settingsSnapshot({ channels: {}, startupNames: ['bot'] }),
      committedNames: ['bot'],
    });
    loadChannelsConfig
      .mockReturnValueOnce({})
      .mockReturnValue({ bot: { type: 'telegram' } });

    await expect(
      service.remove('bot', { expectedRevision: 'rev-1' }),
    ).rejects.toMatchObject({ code: 'channel_settings_conflict' });
    expect(manager.setChannelEnabled).toHaveBeenCalledWith(
      { name: 'bot', workspaceCwd: WORKSPACE },
      false,
    );
    expect(store.remove).not.toHaveBeenCalled();
  });

  it('converges a stale startup selection when the merged view holds only a filtered entry', async () => {
    // A legacy scalar entry is visible in the raw merged map but in no read
    // view: it runs nothing, so the delete clears the stale startup
    // selection instead of blaming another scope.
    const { service, store, manager, persisted } = setup({
      snapshot: settingsSnapshot({ channels: {}, startupNames: ['legacy'] }),
      committedNames: [],
      mergedChannels: { legacy: 'telegram' },
    });

    await expect(
      service.remove('legacy', { expectedRevision: 'rev-1' }),
    ).resolves.toMatchObject({ snapshot: { instances: {} } });
    expect(manager.setChannelEnabled).not.toHaveBeenCalled();
    expect(store.remove).toHaveBeenCalledOnce();
    expect(persisted().startupNames).toEqual([]);
  });

  it('deletes a user-scope channel when the workspace is the home directory', async () => {
    // A home-directory workspace resolves its channel settings scope to the
    // shared user file, so a user-scope channel is configured there and an
    // explicit delete removes it: the missing-config gate must not fire.
    const home = await fs.mkdtemp(
      path.join(os.tmpdir(), 'channel-management-home-'),
    );
    await fs.mkdir(path.join(home, '.qwen'), { recursive: true });
    const userSettingsPath = path.join(home, '.qwen', 'settings.json');
    await fs.writeFile(
      userSettingsPath,
      JSON.stringify({
        $version: 4,
        channels: { 'team-bot': { type: 'telegram', token: '$T' } },
        serve: { channels: ['team-bot'] },
      }),
    );
    const savedQwenHome = process.env['QWEN_HOME'];
    delete process.env['QWEN_HOME'];
    mockHome.dir = home;
    resetHomeEnvBootstrapForTesting();
    try {
      expect(os.homedir()).toBe(home);
      // Pin the branch under test: the loader has to attribute the shared
      // settings file to the user scope, or this test silently exercises the
      // workspace-scope branch instead.
      expect(
        loadSettings(home, { skipLoadEnvironment: true })
          .workspaceSettingsActive,
      ).toBe(false);
      const store = new WorkspaceChannelSettingsStore(home);
      const manager: ChannelManagementWorkerManager = {
        committedChannelNames: () => [],
        state: () => ({
          enabled: false,
          selection: null,
          transition: 'idle',
          workers: [],
        }),
        setChannelEnabled: vi.fn(async () => undefined),
        reloadWorkspace: vi.fn(async () => {
          throw new Error('not used');
        }),
      };
      const loadChannelsConfig = vi.fn(() => ({
        'team-bot': { type: 'telegram', token: '$T' },
      }));
      const service = createChannelManagementService({
        workspaceCwd: home,
        store,
        manager,
        loadChannelsConfig,
      });

      const result = await service.remove('team-bot', {
        expectedRevision: store.snapshot().revision,
      });

      expect(result.snapshot.instances).toEqual({});
      // The configured path never consults the merged view.
      expect(loadChannelsConfig).not.toHaveBeenCalled();
      expect(
        JSON.parse(await fs.readFile(userSettingsPath, 'utf8')),
      ).toMatchObject({ channels: {}, serve: { channels: [] } });
    } finally {
      mockHome.dir = '';
      if (savedQwenHome === undefined) delete process.env['QWEN_HOME'];
      else process.env['QWEN_HOME'] = savedQwenHome;
      resetHomeEnvBootstrapForTesting();
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('delegates starts and stops to the manager atomic mutation lane', async () => {
    const { service, store, manager } = setup({
      committedNames: ['first', 'second'],
      snapshot: settingsSnapshot({
        channels: {
          first: { type: 'dingtalk' },
          second: { type: 'dingtalk' },
          bot: { type: 'dingtalk' },
        },
      }),
    });

    await service.start('bot');
    expect(manager.setChannelEnabled).toHaveBeenNthCalledWith(
      1,
      { name: 'bot', workspaceCwd: WORKSPACE },
      true,
    );

    await service.stop('second');
    expect(manager.setChannelEnabled).toHaveBeenNthCalledWith(
      2,
      { name: 'second', workspaceCwd: WORKSPACE },
      false,
    );
    expect(store.upsert).not.toHaveBeenCalled();
    expect(store.remove).not.toHaveBeenCalled();
  });

  it('updates persisted startup selection without mutating runtime state', async () => {
    const { service, store, manager } = setup({ committedNames: ['bot'] });

    const result = await service.setStartup('bot', {
      expectedRevision: 'rev-1',
      enabled: true,
    });

    expect(store.setStartupNames).toHaveBeenCalledWith(['bot'], {
      expectedRevision: 'rev-1',
    });
    expect(result.instance.startsWithServe).toBe(true);
    expect(result.instance.runtime.state).toBe('connected');
    expect(manager.setChannelEnabled).not.toHaveBeenCalled();
    expect(manager.reloadWorkspace).not.toHaveBeenCalled();
  });

  it('expands all to the other instances when disabling one startup', async () => {
    const { service, store } = setup({
      snapshot: settingsSnapshot({
        channels: {
          first: { type: 'dingtalk' },
          bot: { type: 'dingtalk' },
          last: { type: 'dingtalk' },
        },
        startupNames: [' all '],
      }),
    });

    const result = await service.setStartup('bot', {
      expectedRevision: 'rev-1',
      enabled: false,
    });

    expect(store.setStartupNames).toHaveBeenCalledWith(['first', 'last'], {
      expectedRevision: 'rev-1',
    });
    expect(result.instance.startsWithServe).toBe(false);
    expect(result.snapshot.instances['first']?.startsWithServe).toBe(true);
    expect(result.snapshot.instances['last']?.startsWithServe).toBe(true);
  });

  it.each(['all', ' all ', '\tall\n'])(
    'rejects reserved channel name %j before lifecycle mutation',
    async (name) => {
      const { service, store, manager } = setup({ committedNames: [] });

      await expect(
        service.remove(name, { expectedRevision: 'rev-1' }),
      ).rejects.toMatchObject({
        code: 'invalid_channel_instance_name',
      });
      await expect(service.start(name)).rejects.toMatchObject({
        code: 'invalid_channel_instance_name',
      });
      await expect(
        service.setStartup(name, {
          expectedRevision: 'rev-1',
          enabled: true,
        }),
      ).rejects.toMatchObject({ code: 'invalid_channel_instance_name' });

      expect(store.remove).not.toHaveBeenCalled();
      expect(store.setStartupNames).not.toHaveBeenCalled();
      expect(manager.committedChannelNames).not.toHaveBeenCalled();
      expect(manager.setChannelEnabled).not.toHaveBeenCalled();
    },
  );

  it.each(['constructor', 'toString', '__proto__'])(
    'rejects inherited instance name %s before start or stop reaches the manager',
    async (name) => {
      const { service, manager } = setup({ committedNames: [] });

      await expect(service.start(name)).rejects.toMatchObject({
        code: 'channel_instance_not_found',
      });
      await expect(service.stop(name)).rejects.toMatchObject({
        code: 'channel_instance_not_found',
      });

      expect(manager.committedChannelNames).not.toHaveBeenCalled();
      expect(manager.setChannelEnabled).not.toHaveBeenCalled();
    },
  );

  it('rejects restart of a channel not running in this workspace', async () => {
    const { service, manager } = setup({
      committedNames: ['bot'],
      workspaceCwd: '/ws/secondary',
    });

    await expect(service.restart('bot')).rejects.toMatchObject({
      code: 'channel_worker_not_enabled',
    });
    expect(manager.reloadWorkspace).not.toHaveBeenCalled();
  });

  it('retries a channel whose restore failed by starting it', async () => {
    const restoreFailures = createChannelRestoreFailures();
    restoreFailures.record([
      {
        workspaceCwd: WORKSPACE,
        channel: 'bot',
        message: 'gateway did not answer',
      },
    ]);
    const { service, manager } = setup({ committedNames: [], restoreFailures });

    const result = await service.restart('bot');

    // Nothing is running to restart; the listed error is what retry acts on.
    expect(manager.reloadWorkspace).not.toHaveBeenCalled();
    expect(manager.setChannelEnabled).toHaveBeenCalledWith(
      { name: 'bot', workspaceCwd: WORKSPACE },
      true,
    );
    expect(result.instance.runtime).toEqual({ state: 'connected' });
    expect(restoreFailures.get(WORKSPACE, 'bot')).toBeUndefined();
  });

  it('keeps the restore failure when retrying it fails to start', async () => {
    const restoreFailures = createChannelRestoreFailures();
    restoreFailures.record([
      {
        workspaceCwd: WORKSPACE,
        channel: 'bot',
        message: 'gateway did not answer',
      },
    ]);
    const { service, manager } = setup({ committedNames: [], restoreFailures });
    manager.setChannelEnabled.mockRejectedValueOnce(new Error('still down'));

    await expect(service.restart('bot')).rejects.toThrow('still down');

    expect((await service.list()).instances['bot']?.runtime).toEqual({
      state: 'error',
      lastError: 'gateway did not answer',
    });
  });

  it('retries a replacement that was rolled back by starting it', async () => {
    const { service, manager } = setup({ committedNames: ['bot'] });
    manager.reloadWorkspace.mockRejectedValueOnce(new Error('bad config'));
    const failed = await service.upsert('bot', {
      expectedRevision: 'rev-1',
      config: { type: 'dingtalk', clientId: 'client-id' },
    });
    // The failed reload stopped the channel and kept its error.
    expect(failed.instance.runtime).toEqual({
      state: 'error',
      lastError: 'bad config',
    });
    manager.setChannelEnabled.mockClear();

    const result = await service.restart('bot');

    expect(manager.setChannelEnabled).toHaveBeenCalledWith(
      { name: 'bot', workspaceCwd: WORKSPACE },
      true,
    );
    expect(result.instance.runtime).toEqual({ state: 'connected' });
  });

  it('rejects restart of a configured channel that is not enabled', async () => {
    const { service, manager } = setup({ committedNames: [] });

    await expect(service.restart('bot')).rejects.toMatchObject({
      code: 'channel_worker_not_enabled',
    });
    expect(manager.reloadWorkspace).not.toHaveBeenCalled();
  });

  it('rejects an inactive cross-workspace start before lifecycle mutation', async () => {
    const { service, manager } = setup({ committedNames: [] });
    vi.mocked(manager.setChannelEnabled).mockRejectedValueOnce(
      Object.assign(new Error('owner mismatch'), {
        code: 'channel_runtime_owner_mismatch',
      }),
    );

    await expect(service.start('bot')).rejects.toMatchObject({
      code: 'channel_runtime_owner_mismatch',
    });

    expect(manager.setChannelEnabled).toHaveBeenCalledWith(
      { name: 'bot', workspaceCwd: WORKSPACE },
      true,
    );
    expect(manager.reload).not.toHaveBeenCalled();
    expect(manager.reloadWorkspace).not.toHaveBeenCalled();
  });

  it('serializes lifecycle mutations for one workspace service', async () => {
    const { service, manager } = setup({ committedNames: ['bot'] });
    let finishReload!: () => void;
    manager.reloadWorkspace.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishReload = () =>
            resolve({
              enabled: true,
              state: 'running' as const,
              channels: ['bot'],
            });
        }),
    );

    const restarting = service.restart('bot');
    await vi.waitFor(() => {
      expect(manager.reloadWorkspace).toHaveBeenCalledOnce();
    });
    const stopping = service.stop('bot');

    expect(manager.setChannelEnabled).not.toHaveBeenCalled();
    finishReload();
    await restarting;
    await stopping;
    expect(manager.setChannelEnabled).toHaveBeenCalledWith(
      { name: 'bot', workspaceCwd: WORKSPACE },
      false,
    );
  });

  it('scopes committed names so same-name channels across workspaces do not collide', async () => {
    const { service, store, manager } = setup({ committedNames: ['bot'] });
    vi.mocked(manager.state).mockReturnValue({
      enabled: true,
      selection: { mode: 'names' as const, names: ['bot'] },
      transition: 'idle' as const,
      workers: [
        {
          enabled: true,
          state: 'running' as const,
          channels: ['bot'],
          requestedChannels: ['bot'],
          adapters: [{ name: 'bot', state: 'connected' as const }],
          workspaceId: 'other',
          workspaceCwd: '/ws/other',
          primary: false,
        },
      ],
    });

    const result = await service.list();
    expect(result.instances['bot']?.runtime).toEqual({ state: 'stopped' });

    const upserted = await service.upsert('bot', {
      expectedRevision: 'rev-1',
      config: { type: 'dingtalk', clientId: 'new-id' },
    });
    expect(upserted.instance.config).toMatchObject({ clientId: 'new-id' });
    expect(manager.reloadWorkspace).not.toHaveBeenCalled();
    expect(store.upsert).toHaveBeenCalledOnce();
  });

  it('allows mutations when two same-name workers run in different workspaces', async () => {
    const { service, store, manager } = setup({ committedNames: ['bot'] });
    const twoWorkers = {
      enabled: true,
      selection: { mode: 'names' as const, names: ['bot'] },
      transition: 'idle' as const,
      workers: [
        {
          enabled: true,
          state: 'running' as const,
          channels: ['bot'],
          requestedChannels: ['bot'],
          adapters: [{ name: 'bot', state: 'connected' as const }],
          workspaceId: 'primary',
          workspaceCwd: WORKSPACE,
          primary: true,
        },
        {
          enabled: true,
          state: 'running' as const,
          channels: ['bot'],
          requestedChannels: ['bot'],
          adapters: [{ name: 'bot', state: 'connected' as const }],
          workspaceId: 'other',
          workspaceCwd: '/ws/other',
          primary: false,
        },
      ],
    };
    vi.mocked(manager.state).mockReturnValue(twoWorkers);

    const upserted = await service.upsert('bot', {
      expectedRevision: 'rev-1',
      config: { type: 'dingtalk', clientId: 'updated' },
    });
    expect(upserted.instance.config).toMatchObject({ clientId: 'updated' });
    expect(manager.reloadWorkspace).toHaveBeenCalledWith(WORKSPACE, 'bot');

    vi.mocked(manager.state).mockReturnValue(twoWorkers);
    const restarted = await service.restart('bot');
    expect(restarted.instance.runtime).toEqual({ state: 'connected' });

    vi.mocked(manager.state).mockReturnValue(twoWorkers);
    const removed = await service.remove('bot', {
      expectedRevision: 'rev-2',
    });
    expect(removed.snapshot.instances['bot']).toBeUndefined();
    expect(store.remove).toHaveBeenCalledOnce();
  });

  it('rejects mutations when two same-name workers run in the same workspace', async () => {
    const { service, manager } = setup({ committedNames: ['bot'] });
    const twoWorkers = {
      enabled: true,
      selection: { mode: 'names' as const, names: ['bot'] },
      transition: 'idle' as const,
      workers: [
        {
          enabled: true,
          state: 'running' as const,
          channels: ['bot'],
          requestedChannels: ['bot'],
          adapters: [{ name: 'bot', state: 'connected' as const }],
          workspaceId: 'primary',
          workspaceCwd: WORKSPACE,
          primary: true,
        },
        {
          enabled: true,
          state: 'running' as const,
          channels: ['bot'],
          requestedChannels: ['bot'],
          adapters: [{ name: 'bot', state: 'connected' as const }],
          workspaceId: 'primary-dup',
          workspaceCwd: WORKSPACE,
          primary: false,
        },
      ],
    };
    vi.mocked(manager.state).mockReturnValue(twoWorkers);

    await expect(
      service.upsert('bot', {
        expectedRevision: 'rev-1',
        config: { type: 'dingtalk', clientId: 'updated' },
      }),
    ).rejects.toMatchObject({ code: 'channel_runtime_owner_mismatch' });

    vi.mocked(manager.state).mockReturnValue(twoWorkers);
    await expect(service.restart('bot')).rejects.toMatchObject({
      code: 'channel_runtime_owner_mismatch',
    });

    vi.mocked(manager.state).mockReturnValue(twoWorkers);
    await expect(
      service.remove('bot', { expectedRevision: 'rev-1' }),
    ).rejects.toMatchObject({ code: 'channel_runtime_owner_mismatch' });

    expect(manager.reloadWorkspace).not.toHaveBeenCalled();
    expect(manager.setChannelEnabled).not.toHaveBeenCalled();
  });

  it('rejects start, stop and restart for a nonexistent channel', async () => {
    const { service, manager } = setup({ committedNames: [] });

    await expect(service.restart('nonexistent')).rejects.toMatchObject({
      code: 'channel_instance_not_found',
    });
    await expect(service.start('nonexistent')).rejects.toMatchObject({
      code: 'channel_instance_not_found',
    });
    await expect(service.stop('nonexistent')).rejects.toMatchObject({
      code: 'channel_instance_not_found',
    });
    expect(manager.setChannelEnabled).not.toHaveBeenCalled();
  });

  it('rejects setStartup for a nonexistent channel', async () => {
    const { service } = setup({ committedNames: [] });

    await expect(
      service.setStartup('nonexistent', {
        expectedRevision: 'rev-1',
        enabled: true,
      }),
    ).rejects.toMatchObject({ code: 'channel_instance_not_found' });
  });

  it('rejects approval of an unknown pairing code', async () => {
    const previousQwenHome = process.env['QWEN_HOME'];
    const qwenHome = await fs.mkdtemp(
      path.join(os.tmpdir(), 'channel-management-pairing-'),
    );
    process.env['QWEN_HOME'] = qwenHome;
    try {
      const { service } = setup({
        snapshot: settingsSnapshot({
          channels: {
            bot: {
              type: 'dingtalk',
              privatePolicy: 'pairing',
              senderPolicy: 'open',
              dmPolicy: 'disabled',
            },
          },
        }),
      });

      await expect(
        service.approvePairing('bot', 'ZZZZZZZZ'),
      ).rejects.toMatchObject({ code: 'channel_pairing_request_not_found' });
    } finally {
      if (previousQwenHome === undefined) delete process.env['QWEN_HOME'];
      else process.env['QWEN_HOME'] = previousQwenHome;
      await fs.rm(qwenHome, { recursive: true, force: true });
    }
  });

  it('rejects pairing operations on a channel without pairing mode', async () => {
    for (const config of [
      { type: 'dingtalk', privatePolicy: 'open', senderPolicy: 'pairing' },
      { type: 'dingtalk', privatePolicy: 'disabled', senderPolicy: 'pairing' },
      { type: 'dingtalk', dmPolicy: 'disabled', senderPolicy: 'pairing' },
      { type: 'dingtalk', senderPolicy: 'open' },
      { type: 'dingtalk', senderPolicy: 'open', groupPolicy: 'allowlist' },
      { type: 'dingtalk', senderPolicy: 'open', groupPolicy: 'disabled' },
    ]) {
      const { service } = setup({
        snapshot: settingsSnapshot({
          channels: {
            bot: config,
          },
        }),
      });

      await expect(service.pairingRequests('bot')).rejects.toMatchObject({
        code: 'channel_pairing_not_enabled',
      });
      await expect(
        service.approvePairing('bot', 'ABCDEFGH'),
      ).rejects.toMatchObject({ code: 'channel_pairing_not_enabled' });
      await expect(service.pairingApprovals('bot')).rejects.toMatchObject({
        code: 'channel_pairing_not_enabled',
      });
      await expect(
        service.revokePairingApproval('bot', {
          type: 'user',
          id: 'sender-1',
        }),
      ).rejects.toMatchObject({ code: 'channel_pairing_not_enabled' });
    }
  });
});
