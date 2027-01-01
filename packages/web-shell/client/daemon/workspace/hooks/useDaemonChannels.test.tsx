/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { actions, client, context, qualifiedWorkspace } = vi.hoisted(() => {
  const qualifiedWorkspace = {
    workspaceChannelTypes: vi.fn(),
    workspaceChannels: vi.fn(),
    upsertWorkspaceChannel: vi.fn(),
    deleteWorkspaceChannel: vi.fn(),
    setWorkspaceChannelStartup: vi.fn(),
    startWorkspaceChannel: vi.fn(),
    stopWorkspaceChannel: vi.fn(),
    restartWorkspaceChannel: vi.fn(),
    workspaceChannelPairingRequests: vi.fn(),
    approveWorkspaceChannelPairing: vi.fn(),
    workspaceChannelPairingApprovals: vi.fn(),
    revokeWorkspaceChannelPairingApproval: vi.fn(),
    startWorkspaceChannelQrLogin: vi.fn(),
    workspaceChannelQrLogin: vi.fn(),
    cancelWorkspaceChannelQrLogin: vi.fn(),
  };
  const client = {
    workspaceByCwd: vi.fn(() => qualifiedWorkspace),
  };
  return {
    actions: {
      loadChannels: vi.fn(),
      upsertChannel: vi.fn(),
      removeChannel: vi.fn(),
      setChannelStartup: vi.fn(),
      startChannel: vi.fn(),
      stopChannel: vi.fn(),
      restartChannel: vi.fn(),
      channelPairing: {
        list: vi.fn(),
        approve: vi.fn(),
        approvals: vi.fn(),
        revoke: vi.fn(),
      },
      channelQrLogin: {
        start: vi.fn(),
        state: vi.fn(),
        cancel: vi.fn(),
        release: vi.fn(),
      },
    },
    context: {
      current: {
        workspaceCwd: '/workspace-a' as string | undefined,
        client,
      },
    },
    client,
    qualifiedWorkspace,
  };
});

vi.mock('../DaemonWorkspaceProvider.js', () => ({
  useDaemonWorkspace: () => ({
    ...context.current,
    actions,
  }),
}));

const { useDaemonChannels } = await import('./useDaemonChannels.js');

function channelData(name: string) {
  return {
    catalog: [
      {
        type: 'dingtalk',
        displayName: 'DingTalk',
        manageable: true,
        fields: [],
      },
    ],
    snapshot: {
      revision: '1',
      instances: {
        [name]: {
          name,
          config: { type: 'dingtalk' },
          secrets: {},
          startsWithServe: false,
          runtime: { state: 'stopped' as const },
        },
      },
    },
  };
}

describe('useDaemonChannels', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    context.current = { workspaceCwd: '/workspace-a', client };
    client.workspaceByCwd.mockClear();
    for (const action of [
      actions.loadChannels,
      actions.upsertChannel,
      actions.removeChannel,
      actions.setChannelStartup,
      actions.startChannel,
      actions.stopChannel,
      actions.restartChannel,
      actions.channelPairing.list,
      actions.channelPairing.approve,
      actions.channelPairing.approvals,
      actions.channelPairing.revoke,
      qualifiedWorkspace.workspaceChannelTypes,
      qualifiedWorkspace.workspaceChannels,
      qualifiedWorkspace.upsertWorkspaceChannel,
      qualifiedWorkspace.deleteWorkspaceChannel,
      qualifiedWorkspace.setWorkspaceChannelStartup,
      qualifiedWorkspace.startWorkspaceChannel,
      qualifiedWorkspace.stopWorkspaceChannel,
      qualifiedWorkspace.restartWorkspaceChannel,
      qualifiedWorkspace.workspaceChannelPairingRequests,
      qualifiedWorkspace.approveWorkspaceChannelPairing,
      qualifiedWorkspace.workspaceChannelPairingApprovals,
      qualifiedWorkspace.revokeWorkspaceChannelPairingApproval,
      qualifiedWorkspace.startWorkspaceChannelQrLogin,
      qualifiedWorkspace.workspaceChannelQrLogin,
      qualifiedWorkspace.cancelWorkspaceChannelQrLogin,
      actions.channelQrLogin.start,
      actions.channelQrLogin.state,
      actions.channelQrLogin.cancel,
      actions.channelQrLogin.release,
    ]) {
      action.mockReset();
    }
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('auto-loads the selected workspace and exposes normalized data', async () => {
    actions.loadChannels.mockResolvedValue(channelData('bot-a'));
    let result: ReturnType<typeof useDaemonChannels> | undefined;

    function TestComponent() {
      result = useDaemonChannels({ autoLoad: true });
      return null;
    }

    await act(async () => root.render((<TestComponent />) as ReactNode));

    expect(actions.loadChannels).toHaveBeenCalledOnce();
    expect(result?.catalog.map((item) => item.type)).toEqual(['dingtalk']);
    expect(Object.keys(result?.channels ?? {})).toEqual(['bot-a']);
    expect(result?.snapshot?.revision).toBe('1');
  });

  it('loads and mutates an explicitly selected registered workspace', async () => {
    const data = channelData('bot-b');
    qualifiedWorkspace.workspaceChannelTypes.mockResolvedValue(data.catalog);
    qualifiedWorkspace.workspaceChannels.mockResolvedValue(data.snapshot);
    qualifiedWorkspace.upsertWorkspaceChannel.mockResolvedValue({
      snapshot: data.snapshot,
      instance: data.snapshot.instances['bot-b'],
    });
    let result: ReturnType<typeof useDaemonChannels> | undefined;

    function TestComponent() {
      result = useDaemonChannels({
        autoLoad: true,
        workspaceCwd: '/workspace-b',
      });
      return null;
    }

    await act(async () => root.render((<TestComponent />) as ReactNode));
    await act(async () => {
      await result?.createOrUpdate('bot-b', {
        expectedRevision: '1',
        config: { type: 'dingtalk' },
      });
    });

    expect(client.workspaceByCwd).toHaveBeenCalledWith('/workspace-b');
    expect(actions.loadChannels).not.toHaveBeenCalled();
    expect(qualifiedWorkspace.upsertWorkspaceChannel).toHaveBeenCalledWith(
      'bot-b',
      {
        expectedRevision: '1',
        config: { type: 'dingtalk' },
      },
    );
    expect(qualifiedWorkspace.workspaceChannels).toHaveBeenCalledTimes(2);
    expect(Object.keys(result?.channels ?? {})).toEqual(['bot-b']);
  });

  it('reports errors when loading Channel data fails', async () => {
    actions.loadChannels.mockRejectedValue(new Error('network down'));
    let result: ReturnType<typeof useDaemonChannels> | undefined;

    function TestComponent() {
      result = useDaemonChannels({ autoLoad: true });
      return null;
    }

    await act(async () => root.render((<TestComponent />) as ReactNode));

    expect(result?.error?.message).toBe('network down');
    expect(result?.loading).toBe(false);
  });

  it('discards a previous scope error while a new scope is pending', async () => {
    actions.loadChannels
      .mockRejectedValueOnce(new Error('revoked-scope failure'))
      .mockReturnValueOnce(
        new Promise<ReturnType<typeof channelData>>(() => {}),
      );
    let scope = { trusted: true };
    let result: ReturnType<typeof useDaemonChannels> | undefined;

    function TestComponent() {
      result = useDaemonChannels({ autoLoad: true, catalogScope: scope });
      return null;
    }

    await act(async () => root.render((<TestComponent />) as ReactNode));
    expect(result?.error?.message).toBe('revoked-scope failure');
    expect(result?.data).toBeUndefined();

    scope = { trusted: true };
    await act(async () => root.render((<TestComponent />) as ReactNode));
    expect(actions.loadChannels).toHaveBeenCalledTimes(2);
    expect(result?.error).toBeUndefined();
    expect(result?.data).toBeUndefined();
  });

  it('stays idle with safe defaults until explicitly loaded', async () => {
    let result: ReturnType<typeof useDaemonChannels> | undefined;

    function TestComponent() {
      result = useDaemonChannels();
      return null;
    }

    await act(async () => root.render((<TestComponent />) as ReactNode));

    expect(actions.loadChannels).not.toHaveBeenCalled();
    expect(result?.catalog).toEqual([]);
    expect(result?.channels).toEqual({});
    expect(result?.snapshot).toBeUndefined();
  });

  it('reloads after configuration and lifecycle mutations', async () => {
    const data = channelData('bot');
    actions.loadChannels.mockResolvedValue(data);
    actions.upsertChannel.mockResolvedValue({
      snapshot: data.snapshot,
      instance: data.snapshot.instances.bot,
    });
    actions.setChannelStartup.mockResolvedValue({
      snapshot: data.snapshot,
      instance: data.snapshot.instances.bot,
    });
    actions.restartChannel.mockResolvedValue({
      snapshot: data.snapshot,
      instance: data.snapshot.instances.bot,
    });
    let result: ReturnType<typeof useDaemonChannels> | undefined;

    function TestComponent() {
      result = useDaemonChannels({ autoLoad: true });
      return null;
    }

    await act(async () => root.render((<TestComponent />) as ReactNode));
    await act(async () => {
      await result?.createOrUpdate('bot', {
        expectedRevision: '1',
        config: { type: 'dingtalk' },
      });
      await result?.setStartup('bot', {
        expectedRevision: '1',
        enabled: true,
      });
      await result?.remove('bot', { expectedRevision: '1' });
      await result?.start('bot');
      await result?.stop('bot');
      await result?.restart('bot');
    });

    expect(actions.upsertChannel).toHaveBeenCalledOnce();
    expect(actions.setChannelStartup).toHaveBeenCalledOnce();
    expect(actions.removeChannel).toHaveBeenCalledOnce();
    expect(actions.startChannel).toHaveBeenCalledOnce();
    expect(actions.stopChannel).toHaveBeenCalledOnce();
    expect(actions.restartChannel).toHaveBeenCalledOnce();
    expect(actions.loadChannels).toHaveBeenCalledTimes(7);
  });

  it('propagates mutation errors without reloading', async () => {
    actions.loadChannels.mockResolvedValue(channelData('bot'));
    actions.upsertChannel.mockRejectedValue(new Error('conflict'));
    let result: ReturnType<typeof useDaemonChannels> | undefined;

    function TestComponent() {
      result = useDaemonChannels({ autoLoad: true });
      return null;
    }

    await act(async () => root.render((<TestComponent />) as ReactNode));

    await expect(
      result?.createOrUpdate('bot', {
        expectedRevision: '1',
        config: { type: 'dingtalk' },
      }),
    ).rejects.toThrow('conflict');
    expect(actions.loadChannels).toHaveBeenCalledOnce();
  });

  it('does not expose stale Channel data while the workspace changes', async () => {
    let resolveWorkspaceB!: (value: ReturnType<typeof channelData>) => void;
    actions.loadChannels
      .mockResolvedValueOnce(channelData('bot-a'))
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveWorkspaceB = resolve;
          }),
      );
    let result: ReturnType<typeof useDaemonChannels> | undefined;

    function TestComponent() {
      result = useDaemonChannels({ autoLoad: true });
      return null;
    }

    await act(async () => root.render((<TestComponent />) as ReactNode));
    expect(Object.keys(result?.channels ?? {})).toEqual(['bot-a']);

    context.current = { workspaceCwd: '/workspace-b', client };
    await act(async () => root.render((<TestComponent />) as ReactNode));
    expect(result?.channels).toEqual({});

    await act(async () => {
      resolveWorkspaceB(channelData('bot-b'));
    });
    expect(Object.keys(result?.channels ?? {})).toEqual(['bot-b']);
  });

  it('hides an error raised by another workspace while cached data stays current', async () => {
    let resolveA!: (value: ReturnType<typeof channelData>) => void;
    actions.loadChannels
      .mockResolvedValueOnce(channelData('bot-a'))
      .mockRejectedValueOnce(new Error('workspace-b unavailable'))
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveA = resolve;
          }),
      );
    let result: ReturnType<typeof useDaemonChannels> | undefined;

    function TestComponent() {
      result = useDaemonChannels({ autoLoad: true });
      return null;
    }

    await act(async () => root.render((<TestComponent />) as ReactNode));
    expect(Object.keys(result?.channels ?? {})).toEqual(['bot-a']);

    context.current = { workspaceCwd: '/workspace-b', client };
    await act(async () => root.render((<TestComponent />) as ReactNode));
    expect(result?.channels).toEqual({});
    expect(result?.error?.message).toBe('workspace-b unavailable');

    context.current = { workspaceCwd: '/workspace-a', client };
    await act(async () => root.render((<TestComponent />) as ReactNode));
    expect(Object.keys(result?.channels ?? {})).toEqual(['bot-a']);
    expect(result?.error).toBeUndefined();

    await act(async () => {
      resolveA(channelData('bot-a2'));
    });
    expect(Object.keys(result?.channels ?? {})).toEqual(['bot-a2']);
  });

  it('does not let a superseded request failure relabel another workspace error', async () => {
    let rejectOldA!: (reason: unknown) => void;
    let resolveNewA!: (value: ReturnType<typeof channelData>) => void;
    let resolveB!: (value: ReturnType<typeof channelData>) => void;
    const sharedError = new Error('workspace-b unavailable');
    actions.loadChannels
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectOldA = reject;
          }),
      )
      .mockRejectedValueOnce(sharedError)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveNewA = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveB = resolve;
          }),
      );
    let result: ReturnType<typeof useDaemonChannels> | undefined;

    function TestComponent() {
      result = useDaemonChannels({ autoLoad: true });
      return null;
    }

    await act(async () => root.render((<TestComponent />) as ReactNode));

    context.current = { workspaceCwd: '/workspace-b', client };
    await act(async () => root.render((<TestComponent />) as ReactNode));
    expect(result?.error?.message).toBe('workspace-b unavailable');

    context.current = { workspaceCwd: '/workspace-a', client };
    await act(async () => root.render((<TestComponent />) as ReactNode));
    expect(result?.error).toBeUndefined();

    await act(async () => {
      rejectOldA(sharedError);
      await Promise.resolve();
    });
    expect(result?.error).toBeUndefined();

    context.current = { workspaceCwd: '/workspace-b', client };
    await act(async () => root.render((<TestComponent />) as ReactNode));
    expect(result?.error?.message).toBe('workspace-b unavailable');

    await act(async () => {
      resolveB(channelData('bot-b'));
    });
    expect(Object.keys(result?.channels ?? {})).toEqual(['bot-b']);
    expect(result?.error).toBeUndefined();
    await act(async () => {
      resolveNewA(channelData('bot-a'));
    });
  });

  it('reloads a new workspace after a manual load', async () => {
    actions.loadChannels
      .mockResolvedValueOnce(channelData('bot-a'))
      .mockResolvedValueOnce(channelData('bot-b'));
    let result: ReturnType<typeof useDaemonChannels> | undefined;

    function TestComponent() {
      result = useDaemonChannels();
      return null;
    }

    await act(async () => root.render((<TestComponent />) as ReactNode));
    await act(async () => {
      await result?.reload();
    });

    context.current = { workspaceCwd: '/workspace-b', client };
    await act(async () => root.render((<TestComponent />) as ReactNode));

    expect(actions.loadChannels).toHaveBeenCalledTimes(2);
    expect(Object.keys(result?.channels ?? {})).toEqual(['bot-b']);
  });

  it('reloads a workspace changed while the hook was disabled', async () => {
    actions.loadChannels
      .mockResolvedValueOnce(channelData('bot-a'))
      .mockResolvedValueOnce(channelData('bot-b'));
    let enabled = true;
    let result: ReturnType<typeof useDaemonChannels> | undefined;

    function TestComponent() {
      result = useDaemonChannels({ enabled });
      return null;
    }

    await act(async () => root.render((<TestComponent />) as ReactNode));
    await act(async () => {
      await result?.reload();
    });

    enabled = false;
    context.current = { workspaceCwd: '/workspace-b', client };
    await act(async () => root.render((<TestComponent />) as ReactNode));
    enabled = true;
    await act(async () => root.render((<TestComponent />) as ReactNode));

    expect(actions.loadChannels).toHaveBeenCalledTimes(2);
    expect(Object.keys(result?.channels ?? {})).toEqual(['bot-b']);
  });

  it('exposes pairing operations without reloading Channel settings', async () => {
    const pairing = { requests: [] };
    const approval = {
      ...pairing,
      approved: {
        senderId: 'sender-1',
        senderName: 'Alice',
        code: 'ABCDEFGH',
        createdAt: 1,
      },
    };
    actions.channelPairing.list.mockResolvedValue(pairing);
    actions.channelPairing.approve.mockResolvedValue(approval);
    let result: ReturnType<typeof useDaemonChannels> | undefined;

    function TestComponent() {
      result = useDaemonChannels();
      return null;
    }

    await act(async () => root.render((<TestComponent />) as ReactNode));

    await expect(result?.pairing.list('bot')).resolves.toBe(pairing);
    await expect(result?.pairing.approve('bot', 'ABCDEFGH')).resolves.toBe(
      approval,
    );
    expect(actions.loadChannels).not.toHaveBeenCalled();
  });

  it('attributes QR-login calls to this tab on the workspace client', async () => {
    // Without the client id the daemon treats every tab as one client, so a
    // peer tab reattaches this login and may cancel it.
    let result: ReturnType<typeof useDaemonChannels> | undefined;

    function TestComponent() {
      result = useDaemonChannels({
        workspaceCwd: '/workspace-b',
        clientId: 'tab-a',
      });
      return null;
    }

    await act(async () => root.render((<TestComponent />) as ReactNode));

    await act(async () => {
      await result?.qrLogin.start('bot');
      await result?.qrLogin.state('login-1');
      await result?.qrLogin.cancel('login-1');
    });

    expect(
      qualifiedWorkspace.startWorkspaceChannelQrLogin,
    ).toHaveBeenCalledWith('bot', { clientId: 'tab-a' });
    expect(qualifiedWorkspace.workspaceChannelQrLogin).toHaveBeenCalledWith(
      'login-1',
      { clientId: 'tab-a' },
    );
    expect(
      qualifiedWorkspace.cancelWorkspaceChannelQrLogin,
    ).toHaveBeenCalledWith('login-1', { clientId: 'tab-a' });
  });

  it('attributes QR-login calls on the provider-workspace fallback', async () => {
    let result: ReturnType<typeof useDaemonChannels> | undefined;

    function TestComponent() {
      result = useDaemonChannels({ clientId: 'tab-a' });
      return null;
    }

    await act(async () => root.render((<TestComponent />) as ReactNode));

    await act(async () => {
      await result?.qrLogin.start('bot');
      await result?.qrLogin.state('login-1');
      await result?.qrLogin.cancel('login-1');
    });

    expect(actions.channelQrLogin.start).toHaveBeenCalledWith('bot', 'tab-a');
    expect(actions.channelQrLogin.state).toHaveBeenCalledWith(
      'login-1',
      'tab-a',
    );
    expect(actions.channelQrLogin.cancel).toHaveBeenCalledWith(
      'login-1',
      'tab-a',
    );
  });

  it('sends no client id when none is attached', async () => {
    // An invented id would be rejected by the daemon's known-client gate, so
    // the absence of one must stay an absence rather than become a guess.
    let result: ReturnType<typeof useDaemonChannels> | undefined;

    function TestComponent() {
      result = useDaemonChannels({ workspaceCwd: '/workspace-b' });
      return null;
    }

    await act(async () => root.render((<TestComponent />) as ReactNode));

    await act(async () => {
      await result?.qrLogin.start('bot');
    });

    expect(
      qualifiedWorkspace.startWorkspaceChannelQrLogin,
    ).toHaveBeenCalledWith('bot', { clientId: undefined });
  });

  it('routes the pagehide release at the selected workspace with the tab id', async () => {
    // The release goes through the keepalive REST path, not the SDK method, so
    // it must be pointed at the workspace this hook is scoped to.
    let result: ReturnType<typeof useDaemonChannels> | undefined;

    function TestComponent() {
      result = useDaemonChannels({
        workspaceCwd: '/workspace-b',
        clientId: 'tab-a',
      });
      return null;
    }

    await act(async () => root.render((<TestComponent />) as ReactNode));

    await act(async () => {
      await result?.qrLogin.release('login-1');
    });

    expect(actions.channelQrLogin.release).toHaveBeenCalledWith(
      'login-1',
      'tab-a',
      '/workspace-b',
    );
  });
});
