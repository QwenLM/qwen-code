/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonSettingDescriptor,
  DaemonWorkspaceSettingsStatus,
} from '@qwen-code/sdk/daemon';
import { SecondaryWorkspaceSettingsBridge } from './SecondaryWorkspaceSettingsBridge';
import type { SecondarySettingsSnapshot } from './model-setting-target';
import { useDaemonSettings } from '../daemon/workspace/hooks/useDaemonSettings';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const RENDER_CAP = 40;

const hoisted = vi.hoisted(() => {
  const workspaceSettings = vi.fn();
  const setWorkspaceSetting = vi.fn();
  const loadSettingsStatus = vi.fn();
  const client = {
    workspaceByCwd: () => ({ workspaceSettings, setWorkspaceSetting }),
  };
  const actions = { loadSettingsStatus, setWorkspaceSetting };
  return {
    workspaceSettings,
    setWorkspaceSetting,
    loadSettingsStatus,
    client,
    actions,
  };
});

// Only the provider contexts are stubbed: the bridge, useDaemonSettings and
// useDaemonResource all run for real, so a per-render array identity in the
// hook chain reproduces the loop exactly as it does in the app.
vi.mock('../daemon/workspace/DaemonWorkspaceProvider.js', () => ({
  useDaemonWorkspace: () => ({
    client: hoisted.client,
    actions: hoisted.actions,
  }),
}));
vi.mock('../daemon/session/DaemonSessionProvider.js', () => ({
  useDaemonWorkspaceEventSignals: () => undefined,
}));
vi.mock('../daemon/availability-context.js', () => ({
  useDaemonAvailability: () => 'available',
  useDaemonAvailabilityController: () => undefined,
}));
vi.mock('@qwen-code/web-shell/daemon-react-sdk', async () => {
  const { useDaemonSettings: real } = await import(
    '../daemon/workspace/hooks/useDaemonSettings'
  );
  return { useSettings: real };
});

function descriptor(key: string, value: string): DaemonSettingDescriptor {
  return {
    key,
    type: 'string',
    label: key,
    category: 'Model',
    requiresRestart: false,
    default: '',
    values: { effective: value, workspace: value },
  };
}

function status(
  settings: DaemonSettingDescriptor[],
): DaemonWorkspaceSettingsStatus {
  return { v: 1, settings } as DaemonWorkspaceSettingsStatus;
}

let root: Root | undefined;
let container: HTMLDivElement | undefined;
let hostRenders = 0;
let bridgeRenders = 0;
let snapshots: Array<SecondarySettingsSnapshot | undefined> = [];
let bumpHost: (() => void) | undefined;
let hookSettingsIdentities: unknown[] = [];
const sharedReloadRef: { current: (() => Promise<unknown>) | undefined } = {
  current: undefined,
};

const publish = (snapshot: SecondarySettingsSnapshot | undefined) => {
  snapshots.push(snapshot);
};

function Host({
  workspaceCwd,
  stableCallback = false,
}: {
  workspaceCwd: string;
  stableCallback?: boolean;
}) {
  hostRenders++;
  if (hostRenders > RENDER_CAP) {
    throw new Error(
      `secondary settings render loop: ${hostRenders} host renders`,
    );
  }
  const [, setTick] = useState(0);
  bumpHost = () => setTick((tick) => tick + 1);
  return (
    <SecondaryWorkspaceSettingsBridge
      workspaceCwd={workspaceCwd}
      reloadRef={sharedReloadRef}
      onSettingsChange={
        stableCallback ? publish : (snapshot) => publish(snapshot)
      }
      render={() => {
        bridgeRenders++;
        return null;
      }}
    />
  );
}

function SettingsIdentityProbe() {
  const state = useDaemonSettings({
    workspaceCwd: '/work/secondary',
    autoLoad: true,
    enabled: true,
  });
  hookSettingsIdentities.push(state.settings);
  const [, setTick] = useState(0);
  bumpHost = () => setTick((tick) => tick + 1);
  return null;
}

async function mount(node: React.ReactElement) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(node);
    await Promise.resolve();
  });
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
  hostRenders = 0;
  bridgeRenders = 0;
  snapshots = [];
  bumpHost = undefined;
  hookSettingsIdentities = [];
  sharedReloadRef.current = undefined;
  hoisted.workspaceSettings.mockReset();
  hoisted.setWorkspaceSetting.mockReset();
  hoisted.loadSettingsStatus.mockReset();
});

describe('SecondaryWorkspaceSettingsBridge snapshot publication', () => {
  it('publishes once and stays bounded while the secondary load never resolves', async () => {
    hoisted.workspaceSettings.mockReturnValue(new Promise(() => {}));

    await mount(<Host workspaceCwd="/work/secondary" />);

    expect(hostRenders).toBeLessThanOrEqual(3);
    expect(bridgeRenders).toBeLessThanOrEqual(3);
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]).toEqual({
      workspaceCwd: '/work/secondary',
      settings: [],
    });
  });

  it('stays bounded when the secondary load fails', async () => {
    hoisted.workspaceSettings.mockRejectedValue(new Error('secondary down'));

    await mount(<Host workspaceCwd="/work/secondary" />);

    expect(hostRenders).toBeLessThanOrEqual(4);
    expect(snapshots.length).toBeLessThanOrEqual(2);
    expect(snapshots.at(-1)).toEqual({
      workspaceCwd: '/work/secondary',
      settings: [],
    });
  });

  it('publishes the loaded snapshot for the selected workspace', async () => {
    let resolveLoad: (value: DaemonWorkspaceSettingsStatus) => void = () =>
      undefined;
    hoisted.workspaceSettings.mockReturnValue(
      new Promise((resolve) => {
        resolveLoad = resolve;
      }),
    );

    await mount(<Host workspaceCwd="/work/secondary" />);
    expect(snapshots.at(-1)?.settings).toEqual([]);

    const loaded = [descriptor('fastModel', 'secondary-fast')];
    await act(async () => {
      resolveLoad(status(loaded));
      await Promise.resolve();
    });

    expect(snapshots.at(-1)).toEqual({
      workspaceCwd: '/work/secondary',
      settings: loaded,
    });
    expect(hostRenders).toBeLessThanOrEqual(5);
  });

  it('stays bounded when the host re-renders with an inline callback', async () => {
    hoisted.workspaceSettings.mockReturnValue(new Promise(() => {}));
    await mount(<Host workspaceCwd="/work/secondary" />);

    await act(async () => {
      bumpHost?.();
      await Promise.resolve();
    });
    await act(async () => {
      bumpHost?.();
      await Promise.resolve();
    });

    expect(hostRenders).toBeLessThanOrEqual(RENDER_CAP);
    expect(snapshots.length).toBeLessThanOrEqual(6);
  });

  it('publishes once while loading when the host passes a stable callback', async () => {
    hoisted.workspaceSettings.mockReturnValue(new Promise(() => {}));
    await mount(<Host workspaceCwd="/work/secondary" stableCallback />);

    await act(async () => {
      bumpHost?.();
      await Promise.resolve();
    });

    expect(snapshots).toHaveLength(1);
    expect(hostRenders).toBeLessThanOrEqual(3);
  });

  it('clears the snapshot on unmount', async () => {
    hoisted.workspaceSettings.mockResolvedValue(
      status([descriptor('fastModel', 'secondary-fast')]),
    );
    await mount(<Host workspaceCwd="/work/secondary" />);

    await act(async () => {
      root?.unmount();
      await Promise.resolve();
    });
    root = undefined;

    expect(snapshots.at(-1)).toBeUndefined();
  });

  it('publishes reloadRef on mount, invokes secondary reload, and clears reloadRef on unmount', async () => {
    hoisted.workspaceSettings.mockResolvedValue(
      status([descriptor('fastModel', 'secondary-fast')]),
    );
    expect(sharedReloadRef.current).toBeUndefined();

    await mount(<Host workspaceCwd="/work/secondary" />);
    expect(typeof sharedReloadRef.current).toBe('function');

    hoisted.workspaceSettings.mockClear();
    await act(async () => {
      await sharedReloadRef.current?.();
    });
    expect(hoisted.workspaceSettings).toHaveBeenCalledTimes(1);

    await act(async () => {
      root?.unmount();
      await Promise.resolve();
    });
    root = undefined;

    expect(sharedReloadRef.current).toBeUndefined();
  });
});

describe('useDaemonSettings empty-settings identity', () => {
  it('keeps one empty array identity across renders while loading', async () => {
    hoisted.workspaceSettings.mockReturnValue(new Promise(() => {}));

    await mount(<SettingsIdentityProbe />);
    await act(async () => {
      bumpHost?.();
      await Promise.resolve();
    });

    expect(hookSettingsIdentities.length).toBeGreaterThanOrEqual(2);
    expect(hookSettingsIdentities[0]).toEqual([]);
    for (const identity of hookSettingsIdentities) {
      expect(identity).toBe(hookSettingsIdentities[0]);
    }
  });
});
