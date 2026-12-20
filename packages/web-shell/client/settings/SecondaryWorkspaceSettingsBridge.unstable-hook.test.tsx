/**
 * @license
 * Copyright 2026 Qwen Team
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
  // 'fresh-status': a new status wrapper per render around a stable array.
  // 'fresh-status-array': a new status wrapper AND a new `status.settings`
  // array per render — the shape that reopened the loop when the bridge keyed
  // on array identity.
  // 'per-cwd': resolves each cwd's own payload, so a prop change can be observed
  // while the new workspace's load is still pending.
  mode: 'fresh-array' as
    | 'fresh-array'
    | 'fresh-status'
    | 'fresh-status-array'
    | 'per-cwd',
  shared: [] as unknown[],
  pending: new Set<string>(),
  byCwd: new Map<string, unknown[]>(),
}));

// The bridge must stay bounded on its own, without relying on the hook handing
// it stable identities. The 'per-cwd' mode mirrors useDaemonResource: the
// settled payload is per-mount state that persists while the next load is
// pending, which is what lets a prop change leak the old workspace's settings.
vi.mock('@qwen-code/web-shell/daemon-react-sdk', async () => {
  const React = await import('react');
  return {
    useSettings: ({ workspaceCwd }: { workspaceCwd: string }) => {
      const [settled, setSettled] = React.useState<
        { v: number; settings: unknown[] } | undefined
      >(undefined);
      React.useEffect(() => {
        if (hoisted.pending.has(workspaceCwd)) return;
        setSettled({
          v: 1,
          settings: hoisted.byCwd.get(workspaceCwd) ?? [],
        });
      }, [workspaceCwd]);
      const base = {
        loading: false,
        error: undefined,
        reload: async () => undefined,
        setValue: async () => undefined,
      };
      if (hoisted.mode === 'fresh-array') {
        return { ...base, settings: [], status: undefined, loading: true };
      }
      if (hoisted.mode === 'fresh-status-array') {
        const fresh = [...hoisted.shared];
        return { ...base, settings: fresh, status: { v: 1, settings: fresh } };
      }
      if (hoisted.mode === 'per-cwd') {
        return {
          ...base,
          settings: settled?.settings ?? [],
          status: settled,
          loading: settled === undefined,
        };
      }
      return {
        ...base,
        settings: hoisted.shared,
        status: { v: 1, settings: hoisted.shared },
      };
    },
  };
});

let root: Root | undefined;
let container: HTMLDivElement | undefined;
let hostRenders = 0;
let snapshots: Array<SecondarySettingsSnapshot | undefined> = [];

// The host stores the snapshot in state, exactly as App does with
// `setSecondarySettingsSnapshot`: that write is what closes the feedback loop
// when the bridge republishes on a value whose identity changes per render.
function Host({ cwd }: { cwd: string }) {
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
        workspaceCwd={cwd}
        reloadRef={{ current: undefined }}
        onSettingsChange={publish}
        render={() => null}
      />
      <span data-testid="snapshot-cwd">{snapshot?.workspaceCwd ?? ''}</span>
    </>
  );
}

async function mount(cwd = '/work/secondary') {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<Host cwd={cwd} />);
    await Promise.resolve();
  });
}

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

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
  hostRenders = 0;
  snapshots = [];
  hoisted.mode = 'fresh-array';
  hoisted.shared = [];
  hoisted.pending.clear();
  hoisted.byCwd.clear();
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
    const own = descriptor('fastModel', 'secondary-fast');
    hoisted.mode = 'fresh-status';
    hoisted.shared = [own];

    await mount();

    expect(hostRenders).toBeLessThanOrEqual(2);
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]?.settings).toEqual([own]);
  });

  it('stays bounded when the hook mints a fresh status.settings array per render', async () => {
    const own = descriptor('fastModel', 'secondary-fast');
    hoisted.mode = 'fresh-status-array';
    hoisted.shared = [own];

    await mount();

    expect(hostRenders).toBeLessThanOrEqual(2);
    expect(snapshots.length).toBeLessThanOrEqual(2);
    expect(snapshots[0]?.settings).toEqual([own]);
  });
});

describe('SecondaryWorkspaceSettingsBridge workspace retargeting', () => {
  it('never publishes the previous workspace settings under the new cwd', async () => {
    hoisted.mode = 'per-cwd';
    hoisted.byCwd.set('/a', [descriptor('fastModel', 'a-only')]);
    hoisted.pending.add('/b');

    await mount('/a');
    expect(snapshots.at(-1)?.settings).toEqual([
      descriptor('fastModel', 'a-only'),
    ]);

    await act(async () => {
      root?.render(<Host cwd="/b" />);
      await Promise.resolve();
    });

    // Every snapshot labelled /b must carry /b's own (still empty) settings,
    // never /a's payload.
    const bSnapshots = snapshots.filter((s) => s?.workspaceCwd === '/b');
    expect(bSnapshots.length).toBeGreaterThan(0);
    for (const s of bSnapshots) {
      expect(s?.settings).toEqual([]);
    }
  });
});
