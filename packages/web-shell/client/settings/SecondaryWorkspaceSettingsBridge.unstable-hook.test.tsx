/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act, useCallback, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSettingDescriptor } from '@qwen-code/sdk/daemon';
import { SecondaryWorkspaceSettingsBridge } from './SecondaryWorkspaceSettingsBridge';
import type { SecondarySettingsSnapshot } from './model-setting-target';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const RENDER_CAP = 40;

const hoisted = vi.hoisted(() => ({
  // 'fresh-array': the hook mints a new `settings` array per render — the shape
  // useDaemonSettings had before the stable-empty fix.
  // 'fresh-status': the hook mints a new status wrapper per render around a
  // stable array — the shape a stubbed settings hook commonly has.
  mode: 'fresh-array' as 'fresh-array' | 'fresh-status',
  shared: [] as unknown[],
}));

// The bridge must stay bounded on its own, without relying on the hook handing
// it stable identities.
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useSettings: () =>
    hoisted.mode === 'fresh-array'
      ? {
          settings: [],
          status: undefined,
          loading: true,
          error: undefined,
          reload: async () => undefined,
          setValue: async () => undefined,
        }
      : {
          settings: hoisted.shared,
          status: { v: 1, settings: hoisted.shared },
          loading: false,
          error: undefined,
          reload: async () => undefined,
          setValue: async () => undefined,
        },
}));

let root: Root | undefined;
let container: HTMLDivElement | undefined;
let hostRenders = 0;
let snapshots: Array<SecondarySettingsSnapshot | undefined> = [];

// The host stores the snapshot in state, exactly as App does with
// `setSecondarySettingsSnapshot`: that write is what closes the feedback loop
// when the bridge republishes on a value whose identity changes per render.
function Host() {
  hostRenders++;
  if (hostRenders > RENDER_CAP) {
    throw new Error(
      `secondary settings render loop: ${hostRenders} host renders`,
    );
  }
  const [snapshot, setSnapshot] = useState<
    SecondarySettingsSnapshot | undefined
  >(undefined);
  const publish = useCallback((next: SecondarySettingsSnapshot | undefined) => {
    snapshots.push(next);
    setSnapshot(next);
  }, []);
  return (
    <>
      <SecondaryWorkspaceSettingsBridge
        workspaceCwd="/work/secondary"
        reloadRef={{ current: undefined }}
        onSettingsChange={publish}
        render={() => null}
      />
      <span data-testid="snapshot-cwd">{snapshot?.workspaceCwd ?? ''}</span>
    </>
  );
}

async function mount() {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<Host />);
    await Promise.resolve();
  });
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
  hostRenders = 0;
  snapshots = [];
  hoisted.mode = 'fresh-array';
  hoisted.shared = [];
});

describe('SecondaryWorkspaceSettingsBridge against per-render hook values', () => {
  it('stays bounded when the hook mints a fresh settings array per render', async () => {
    hoisted.mode = 'fresh-array';

    await mount();

    expect(hostRenders).toBeLessThanOrEqual(2);
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]).toEqual({
      workspaceCwd: '/work/secondary',
      settings: [],
    });
    expect(
      container?.querySelector('[data-testid="snapshot-cwd"]')?.textContent,
    ).toBe('/work/secondary');
  });

  it('stays bounded when the hook mints a fresh status wrapper per render', async () => {
    const descriptor = {
      key: 'fastModel',
      type: 'string',
      label: 'Fast',
      category: 'Model',
      requiresRestart: false,
      default: '',
      values: { effective: 'secondary-fast', workspace: 'secondary-fast' },
    } satisfies DaemonSettingDescriptor;
    hoisted.mode = 'fresh-status';
    hoisted.shared = [descriptor];

    await mount();

    expect(hostRenders).toBeLessThanOrEqual(2);
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]?.settings).toEqual([descriptor]);
  });
});
