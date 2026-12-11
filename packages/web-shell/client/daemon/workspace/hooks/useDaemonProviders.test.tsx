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
// The hook delegates to `actions.loadProviders(workspaceCwd)`, so this mock
// dispatches on that argument the way the real action does; that delegation is
// what keeps the action's timeout wrapper on the scoped read too.
const { loadProviders, actions, signals, workspaceLoads, session } = vi.hoisted(
  () => {
    const loads = new Map<string, () => Promise<unknown>>();
    const session = {
      status: undefined as unknown,
      error: undefined as Error | undefined,
    };
    const fn = vi.fn(async (cwd?: string) => {
      if (cwd) return loads.get(cwd)!();
      if (session.error) throw session.error;
      return session.status;
    });
    return {
      loadProviders: fn,
      actions: { loadProviders: fn },
      signals: {
        current: { settingsVersion: 1 } as { settingsVersion: number },
      },
      workspaceLoads: loads,
      session,
    };
  },
);
vi.mock('../DaemonWorkspaceProvider.js', () => ({
  useDaemonWorkspaceActions: () => actions,
}));
vi.mock('../../session/DaemonSessionProvider.js', () => ({
  useDaemonWorkspaceEventSignals: () => signals.current,
}));

const { useDaemonProviders } = await import('./useDaemonProviders.js');

function status(
  workspaceCwd: string | undefined,
  modelId: string,
): Record<string, unknown> {
  return {
    v: 1,
    ...(workspaceCwd === undefined ? {} : { workspaceCwd }),
    initialized: true,
    providers: [{ authType: 'openai', models: [{ modelId }] }],
    current: undefined,
  };
}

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
    loadProviders.mockClear();
    signals.current = { settingsVersion: 1 };
    workspaceLoads.clear();
    session.status = undefined;
    session.error = undefined;
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('auto-loads and normalizes the provider/current output', async () => {
    const current = { authType: 'openai', modelId: 'gpt-4o' };
    session.status = {
      providers: [{ authType: 'openai', models: [{ modelId: 'gpt-4o' }] }],
      current,
    };
    let result: ReturnType<typeof useDaemonProviders> | undefined;

    function TestComponent() {
      result = useDaemonProviders({ autoLoad: true });
      return null;
    }

    await act(async () => {
      root.render((<TestComponent />) as ReactNode);
    });

    expect(loadProviders).toHaveBeenCalledTimes(1);
    expect(result?.status).toEqual(session.status);
    expect(result?.providers).toEqual(
      (session.status as { providers: unknown[] }).providers,
    );
    expect(result?.current).toEqual(current);
  });

  it('defaults providers to an empty array before data arrives', async () => {
    session.status = { providers: [], current: undefined };
    let result: ReturnType<typeof useDaemonProviders> | undefined;

    function TestComponent() {
      result = useDaemonProviders();
      return null;
    }

    await act(async () => {
      root.render((<TestComponent />) as ReactNode);
    });

    expect(loadProviders).not.toHaveBeenCalled();
    expect(result?.providers).toEqual([]);
    expect(result?.current).toBeUndefined();
  });

  it('reloads exactly once when settingsVersion advances', async () => {
    session.status = status(undefined, 'gpt-4o');

    function TestComponent() {
      useDaemonProviders({ autoLoad: true });
      return null;
    }

    await act(async () => {
      root.render((<TestComponent />) as ReactNode);
    });
    expect(loadProviders).toHaveBeenCalledTimes(1);

    signals.current = { settingsVersion: 2 };
    await act(async () => {
      root.render((<TestComponent />) as ReactNode);
    });

    expect(loadProviders).toHaveBeenCalledTimes(2);
  });

  it('loads once per opening, ignores hidden events, and refreshes visible data', async () => {
    session.status = { providers: [], current: undefined };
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

    session.status = status(undefined, 'new-model');
    signals.current.settingsVersion += 1;
    await render(true);
    expect(loadProviders).toHaveBeenCalledTimes(3);
    expect(result?.providers).toEqual(
      (session.status as { providers: unknown[] }).providers,
    );

    session.status = { providers: [], current: undefined };
    await act(async () => {
      await result?.reload();
    });
    expect(loadProviders).toHaveBeenCalledTimes(4);
    expect(result?.providers).toEqual([]);
  });

  it('preserves manual loading and catches up once when reenabled', async () => {
    session.status = { providers: [], current: undefined };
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

  it('delegates the scoped read to the action so its timeout wrapper applies', async () => {
    workspaceLoads.set('/work/secondary', async () =>
      status('/work/secondary', 'secondary-only'),
    );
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

    expect(loadProviders).toHaveBeenCalledWith('/work/secondary');
    expect(
      result?.providers.flatMap((p) => p.models.map((m) => m.modelId)),
    ).toEqual(['secondary-only']);
  });

  it('does not list the previous workspace catalog while the new one loads', async () => {
    workspaceLoads.set('/a', async () => status('/a', 'a-only'));
    let resolveB: (value: unknown) => void = () => undefined;
    workspaceLoads.set(
      '/b',
      () =>
        new Promise((resolve) => {
          resolveB = resolve;
        }),
    );

    const observed: Array<{
      cwd: string;
      ids: string[];
      data: unknown;
      error: unknown;
    }> = [];
    function TestComponent({ cwd }: { cwd: string }) {
      const state = useDaemonProviders({
        workspaceCwd: cwd,
        autoLoad: true,
        enabled: true,
      });
      observed.push({
        cwd,
        ids: state.providers.flatMap((p) => p.models.map((m) => m.modelId)),
        data: state.data,
        error: state.error,
      });
      return null;
    }

    await act(async () => {
      root.render(<TestComponent cwd="/a" />);
    });
    expect(observed.at(-1)?.ids).toEqual(['a-only']);

    await act(async () => {
      root.render(<TestComponent cwd="/b" />);
    });

    const bObservations = observed.filter((o) => o.cwd === '/b');
    expect(bObservations.length).toBeGreaterThan(0);
    for (const o of bObservations) {
      expect(o.ids).not.toContain('a-only');
      // The raw `data` must not leak the previous workspace either.
      expect(o.data).toBeUndefined();
    }

    await act(async () => {
      resolveB(status('/b', 'b-only'));
      await Promise.resolve();
    });
    expect(observed.at(-1)?.ids).toEqual(['b-only']);
  });

  it('blanks the scoped payload when the option is dropped back to the session', async () => {
    workspaceLoads.set('/a', async () => status('/a', 'a-only'));
    session.status = status(undefined, 'session-only');

    const observed: Array<{ cwd: string | undefined; ids: string[] }> = [];
    function TestComponent({ cwd }: { cwd: string | undefined }) {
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
    expect(observed.at(-1)?.ids).toEqual(['a-only']);

    await act(async () => {
      root.render(<TestComponent cwd={undefined} />);
    });

    // Dropping the option must not keep exposing /a's catalog as the session's.
    for (const o of observed.filter((x) => x.cwd === undefined)) {
      expect(o.ids).not.toContain('a-only');
    }
    expect(observed.at(-1)?.ids).toEqual(['session-only']);
  });

  it('does not surface the previous workspace failure against the new one', async () => {
    workspaceLoads.set('/a', async () => {
      throw new Error('a failed');
    });
    let resolveB: (value: unknown) => void = () => undefined;
    workspaceLoads.set(
      '/b',
      () =>
        new Promise((resolve) => {
          resolveB = resolve;
        }),
    );

    const observed: Array<{ cwd: string; error: unknown }> = [];
    function TestComponent({ cwd }: { cwd: string }) {
      const state = useDaemonProviders({
        workspaceCwd: cwd,
        autoLoad: true,
        enabled: true,
      });
      observed.push({ cwd, error: state.error });
      return null;
    }

    await act(async () => {
      root.render(<TestComponent cwd="/a" />);
    });
    expect(String(observed.at(-1)?.error)).toContain('a failed');

    await act(async () => {
      root.render(<TestComponent cwd="/b" />);
    });

    for (const o of observed.filter((x) => x.cwd === '/b')) {
      expect(o.error).toBeUndefined();
    }

    await act(async () => {
      resolveB(status('/b', 'b-only'));
      await Promise.resolve();
    });
    expect(observed.at(-1)?.error).toBeUndefined();
  });
});
