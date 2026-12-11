/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Stable actions object (the real provider memoizes it) so the resource's
// `load`/`reload` identities stay put across renders — a fresh object each
// render would loop the auto-load effect. `signals` is a mutable holder so a
// test can advance `settingsVersion` between renders to drive the reload.
const { loadProviders, actions, signals, workspaceLoads, client } = vi.hoisted(
  () => {
    const fn = vi.fn();
    const loads = new Map<string, () => Promise<unknown>>();
    return {
      loadProviders: fn,
      actions: { loadProviders: fn },
      signals: {
        current: { settingsVersion: 1 } as { settingsVersion: number },
      },
      workspaceLoads: loads,
      client: {
        workspaceByCwd: (cwd: string) => ({
          workspaceProviders: () => loads.get(cwd)!(),
        }),
      },
    };
  },
);
vi.mock('../DaemonWorkspaceProvider.js', () => ({
  useDaemonWorkspaceActions: () => actions,
  useDaemonWorkspace: () => ({ client, actions }),
}));
vi.mock('../../session/DaemonSessionProvider.js', () => ({
  useDaemonWorkspaceEventSignals: () => signals.current,
}));

const { useDaemonProviders } = await import('./useDaemonProviders.js');

describe('useDaemonProviders', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    loadProviders.mockReset();
    signals.current = { settingsVersion: 1 };
    workspaceLoads.clear();
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('auto-loads and normalizes the provider/current output', async () => {
    // `current` is a DaemonWorkspaceProviderCurrent object, not a bare id.
    const status = {
      providers: [{ authType: 'openai', models: [{ modelId: 'gpt-4o' }] }],
      current: { authType: 'openai', modelId: 'gpt-4o' },
    };
    loadProviders.mockResolvedValue(status);
    let result: ReturnType<typeof useDaemonProviders> | undefined;

    function TestComponent() {
      result = useDaemonProviders({ autoLoad: true });
      return null;
    }

    await act(async () => {
      root.render((<TestComponent />) as ReactNode);
    });

    expect(loadProviders).toHaveBeenCalledTimes(1);
    expect(result?.status).toEqual(status);
    expect(result?.providers).toEqual(status.providers);
    expect(result?.current).toEqual({ authType: 'openai', modelId: 'gpt-4o' });
  });

  it('defaults providers to an empty array before data arrives', async () => {
    loadProviders.mockResolvedValue({ providers: [], current: undefined });
    let result: ReturnType<typeof useDaemonProviders> | undefined;

    function TestComponent() {
      result = useDaemonProviders();
      return null;
    }

    await act(async () => {
      root.render((<TestComponent />) as ReactNode);
    });

    // No autoLoad → no request, and the normalized accessors stay safe.
    expect(loadProviders).not.toHaveBeenCalled();
    expect(result?.providers).toEqual([]);
    expect(result?.current).toBeUndefined();
  });

  it('reloads exactly once when settingsVersion advances', async () => {
    loadProviders.mockResolvedValue({
      providers: [{ authType: 'openai', models: [] }],
      current: undefined,
    });

    function TestComponent() {
      useDaemonProviders({ autoLoad: true });
      return null;
    }

    await act(async () => {
      root.render((<TestComponent />) as ReactNode);
    });
    // Auto-load only; the first settings-version observation must not reload.
    expect(loadProviders).toHaveBeenCalledTimes(1);

    signals.current = { settingsVersion: 2 };
    await act(async () => {
      root.render((<TestComponent />) as ReactNode);
    });

    // The advance triggers a single reload — not zero, not one-per-render.
    expect(loadProviders).toHaveBeenCalledTimes(2);
  });

  it('loads once per opening, ignores hidden events, and refreshes visible data', async () => {
    loadProviders.mockResolvedValue({ providers: [], current: undefined });
    let result: ReturnType<typeof useDaemonProviders> | undefined;
    function TestComponent({ open }: { open: boolean }) {
      result = useDaemonProviders({ autoLoad: open, enabled: open });
      return null;
    }
    const render = async (open: boolean) => {
      await act(async () => root.render(<TestComponent open={open} />));
    };

    await render(false);
    expect(loadProviders).not.toHaveBeenCalled();
    await render(true);
    expect(loadProviders).toHaveBeenCalledTimes(1);

    await render(false);
    signals.current.settingsVersion += 1;
    await render(false);
    await act(async () => {
      await result?.reload();
    });
    expect(loadProviders).toHaveBeenCalledTimes(1);

    signals.current.settingsVersion += 1;
    await render(true);
    expect(loadProviders).toHaveBeenCalledTimes(2);

    const status = {
      providers: [{ authType: 'openai', models: [{ modelId: 'new-model' }] }],
      current: undefined,
    };
    loadProviders.mockResolvedValue(status);
    signals.current.settingsVersion += 1;
    await render(true);
    expect(loadProviders).toHaveBeenCalledTimes(3);
    expect(result?.providers).toEqual(status.providers);

    loadProviders.mockResolvedValue({ providers: [], current: undefined });
    await act(async () => {
      await result?.reload();
    });
    expect(loadProviders).toHaveBeenCalledTimes(4);
    expect(result?.providers).toEqual([]);
  });

  it('preserves manual loading and catches up once when reenabled', async () => {
    loadProviders.mockResolvedValue({ providers: [], current: undefined });
    let result: ReturnType<typeof useDaemonProviders> | undefined;
    function TestComponent({ enabled }: { enabled: boolean }) {
      result = useDaemonProviders({ autoLoad: false, enabled });
      return null;
    }
    const render = async (enabled: boolean) => {
      await act(async () => root.render(<TestComponent enabled={enabled} />));
    };

    await render(true);
    expect(loadProviders).not.toHaveBeenCalled();
    await act(async () => {
      await result?.reload();
    });
    expect(loadProviders).toHaveBeenCalledTimes(1);
    await render(false);
    signals.current.settingsVersion += 1;
    await render(false);
    expect(loadProviders).toHaveBeenCalledTimes(1);
    await render(true);
    expect(loadProviders).toHaveBeenCalledTimes(2);
  });

  it('reads the requested workspace catalog instead of the session one', async () => {
    workspaceLoads.set('/work/secondary', async () => ({
      v: 1,
      workspaceCwd: '/work/secondary',
      initialized: true,
      providers: [
        { authType: 'openai', models: [{ modelId: 'secondary-only' }] },
      ],
      current: undefined,
    }));
    let result: ReturnType<typeof useDaemonProviders> | undefined;
    function TestComponent() {
      result = useDaemonProviders({
        workspaceCwd: '/work/secondary',
        autoLoad: true,
        enabled: true,
      });
      return null;
    }

    await act(async () => {
      root.render(<TestComponent />);
    });

    expect(loadProviders).not.toHaveBeenCalled();
    expect(
      result?.providers.flatMap((p) => p.models.map((m) => m.modelId)),
    ).toEqual(['secondary-only']);
  });

  it('does not list the previous workspace catalog while the new one loads', async () => {
    workspaceLoads.set('/a', async () => ({
      v: 1,
      workspaceCwd: '/a',
      initialized: true,
      providers: [{ authType: 'openai', models: [{ modelId: 'a-only' }] }],
      current: undefined,
    }));
    let resolveB: (value: unknown) => void = () => undefined;
    workspaceLoads.set(
      '/b',
      () =>
        new Promise((resolve) => {
          resolveB = resolve;
        }),
    );

    const observed: Array<{ cwd: string; ids: string[] }> = [];
    function TestComponent({ cwd }: { cwd: string }) {
      const state = useDaemonProviders({
        workspaceCwd: cwd,
        autoLoad: true,
        enabled: true,
      });
      observed.push({
        cwd,
        ids: state.providers.flatMap((p) => p.models.map((m) => m.modelId)),
      });
      return null;
    }

    await act(async () => {
      root.render(<TestComponent cwd="/a" />);
    });
    expect(observed.at(-1)).toEqual({ cwd: '/a', ids: ['a-only'] });

    await act(async () => {
      root.render(<TestComponent cwd="/b" />);
    });

    // The resource still holds /a's payload until /b resolves; none of the /b
    // observations may list it.
    const bObservations = observed.filter((o) => o.cwd === '/b');
    expect(bObservations.length).toBeGreaterThan(0);
    for (const o of bObservations) {
      expect(o.ids).not.toContain('a-only');
    }

    await act(async () => {
      resolveB({
        v: 1,
        workspaceCwd: '/b',
        initialized: true,
        providers: [{ authType: 'openai', models: [{ modelId: 'b-only' }] }],
        current: undefined,
      });
      await Promise.resolve();
    });
    expect(observed.at(-1)).toEqual({ cwd: '/b', ids: ['b-only'] });
  });
});
