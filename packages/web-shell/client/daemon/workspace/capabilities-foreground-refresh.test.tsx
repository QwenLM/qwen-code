// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonCapabilities } from '@qwen-code/sdk/daemon';
import {
  DaemonWorkspaceProvider,
  useOptionalDaemonWorkspace,
} from './DaemonWorkspaceProvider';
import type { DaemonWorkspaceContextValue } from './types.js';

let root: Root;
let container: HTMLDivElement;
let workspace: DaemonWorkspaceContextValue | undefined;
let visibility: DocumentVisibilityState = 'visible';

function Probe() {
  workspace = useOptionalDaemonWorkspace();
  return null;
}

function setVisibility(next: DocumentVisibilityState) {
  visibility = next;
  document.dispatchEvent(new Event('visibilitychange'));
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-16T08:00:00.000Z'));
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  workspace = undefined;
  visibility = 'visible';
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => visibility,
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
    await Promise.resolve();
  });
  container.remove();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('DaemonWorkspaceProvider foreground capabilities sync', () => {
  it('refreshes capabilities when returning from hidden after the throttle interval and picks up a new daemon version', async () => {
    let daemonVersion = '0.30.2';
    let capabilityFetches = 0;
    const fetchMock = vi.fn<typeof globalThis.fetch>(async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === '/capabilities') {
        capabilityFetches++;
        return Response.json({
          qwenCodeVersion: daemonVersion,
          features: [],
        } satisfies DaemonCapabilities);
      }
      if (path === '/brand') return Response.json({});
      return Response.json({});
    });
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => {
      root.render(
        <DaemonWorkspaceProvider baseUrl="https://daemon.example">
          <Probe />
        </DaemonWorkspaceProvider>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(capabilityFetches).toBe(1);
    expect(workspace?.capabilities?.qwenCodeVersion).toBe('0.30.2');

    // Quick hide/show within 30s does not fire a redundant request.
    daemonVersion = '0.30.3';
    await act(async () => {
      setVisibility('hidden');
      vi.advanceTimersByTime(10_000);
      setVisibility('visible');
      await Promise.resolve();
    });
    expect(capabilityFetches).toBe(1);
    expect(workspace?.capabilities?.qwenCodeVersion).toBe('0.30.2');

    // Returning after >= 30s re-syncs capabilities and surfaces the new version.
    await act(async () => {
      setVisibility('hidden');
      vi.advanceTimersByTime(30_000);
      setVisibility('visible');
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(capabilityFetches).toBe(2);
    expect(workspace?.capabilities?.qwenCodeVersion).toBe('0.30.3');
    expect(workspace?.status).toBe('connected');
  });

  it('does not flip a connected workspace into error if the passive foreground check fails', async () => {
    let capabilityFetches = 0;
    const fetchMock = vi.fn<typeof globalThis.fetch>(async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === '/capabilities') {
        capabilityFetches++;
        if (capabilityFetches === 1) {
          return Response.json({
            qwenCodeVersion: '0.30.2',
            features: [],
          } satisfies DaemonCapabilities);
        }
        return new Response('busy', { status: 500 });
      }
      if (path === '/brand') return Response.json({});
      return Response.json({});
    });
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => {
      root.render(
        <DaemonWorkspaceProvider baseUrl="https://daemon.example">
          <Probe />
        </DaemonWorkspaceProvider>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(workspace?.status).toBe('connected');

    await act(async () => {
      setVisibility('hidden');
      vi.advanceTimersByTime(35_000);
      setVisibility('visible');
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(capabilityFetches).toBe(2);
    expect(workspace?.status).toBe('connected');
    expect(workspace?.error).toBeUndefined();
    expect(workspace?.capabilities?.qwenCodeVersion).toBe('0.30.2');
  });

  it('discards a slower passive foreground sync if an explicit refreshCapabilities supersedes it', async () => {
    let resolvePassive!: (response: Response) => void;
    let capabilityFetches = 0;
    const fetchMock = vi.fn<typeof globalThis.fetch>(async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === '/capabilities') {
        capabilityFetches++;
        if (capabilityFetches === 1) {
          return Response.json({
            qwenCodeVersion: '0.30.2',
            features: [],
          } satisfies DaemonCapabilities);
        }
        if (capabilityFetches === 2) {
          return await new Promise<Response>((resolve) => {
            resolvePassive = resolve;
          });
        }
        return Response.json({
          qwenCodeVersion: '0.30.4',
          features: [],
        } satisfies DaemonCapabilities);
      }
      if (path === '/brand') return Response.json({});
      return Response.json({});
    });
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => {
      root.render(
        <DaemonWorkspaceProvider baseUrl="https://daemon.example">
          <Probe />
        </DaemonWorkspaceProvider>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    await act(async () => {
      setVisibility('hidden');
      vi.advanceTimersByTime(35_000);
      setVisibility('visible');
      await Promise.resolve();
    });
    expect(capabilityFetches).toBe(2);

    await act(async () => {
      await workspace!.refreshCapabilities!();
    });
    expect(workspace?.capabilities?.qwenCodeVersion).toBe('0.30.4');

    // Late passive response carrying an older version must not overwrite 0.30.4.
    await act(async () => {
      resolvePassive(
        Response.json({
          qwenCodeVersion: '0.30.3',
          features: [],
        } satisfies DaemonCapabilities),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(workspace?.capabilities?.qwenCodeVersion).toBe('0.30.4');
  });

  it('does not fetch on a visible-only visibilitychange without a prior hidden transition', async () => {
    let capabilityFetches = 0;
    const fetchMock = vi.fn<typeof globalThis.fetch>(async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === '/capabilities') {
        capabilityFetches++;
        return Response.json({
          qwenCodeVersion: '0.30.2',
          features: [],
        } satisfies DaemonCapabilities);
      }
      if (path === '/brand') return Response.json({});
      return Response.json({});
    });
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => {
      root.render(
        <DaemonWorkspaceProvider baseUrl="https://daemon.example">
          <Probe />
        </DaemonWorkspaceProvider>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(capabilityFetches).toBe(1);

    await act(async () => {
      vi.advanceTimersByTime(35_000);
      setVisibility('visible');
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(capabilityFetches).toBe(1);
  });

  it('skips passive foreground sync while an explicit refreshCapabilities is in flight', async () => {
    let resolveExplicit!: (response: Response) => void;
    let capabilityFetches = 0;
    const fetchMock = vi.fn<typeof globalThis.fetch>(async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === '/capabilities') {
        capabilityFetches++;
        if (capabilityFetches === 1) {
          return Response.json({
            qwenCodeVersion: '0.30.2',
            features: [],
          } satisfies DaemonCapabilities);
        }
        return await new Promise<Response>((resolve) => {
          resolveExplicit = resolve;
        });
      }
      if (path === '/brand') return Response.json({});
      return Response.json({});
    });
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => {
      root.render(
        <DaemonWorkspaceProvider baseUrl="https://daemon.example">
          <Probe />
        </DaemonWorkspaceProvider>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(capabilityFetches).toBe(1);

    let explicitPromise!: Promise<DaemonCapabilities>;
    await act(async () => {
      explicitPromise = workspace!.refreshCapabilities!();
      await Promise.resolve();
    });
    expect(capabilityFetches).toBe(2);

    await act(async () => {
      setVisibility('hidden');
      vi.advanceTimersByTime(35_000);
      setVisibility('visible');
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(capabilityFetches).toBe(2);

    await act(async () => {
      resolveExplicit(
        Response.json({
          qwenCodeVersion: '0.30.4',
          features: [],
        } satisfies DaemonCapabilities),
      );
      await explicitPromise;
    });
    expect(workspace?.capabilities?.qwenCodeVersion).toBe('0.30.4');
    expect(workspace?.status).toBe('connected');
  });
});
