/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { findDaemonAvailability } from '../availability.js';
import {
  DaemonWorkspaceProvider,
  useOptionalDaemonWorkspace,
  type DaemonWorkspaceContextValue,
} from './DaemonWorkspaceProvider.js';

const sdkMocks = vi.hoisted(() => {
  const instances: MockDaemonClient[] = [];

  class MockDaemonClient {
    readonly baseUrl: string | undefined;
    readonly fetch: typeof globalThis.fetch | undefined;

    constructor(opts: unknown) {
      const parsed = opts as {
        baseUrl?: string;
        fetch?: typeof globalThis.fetch;
      };
      this.baseUrl = parsed.baseUrl;
      this.fetch = parsed.fetch;
      instances.push(this);
    }

    capabilities = vi.fn().mockResolvedValue({
      v: 1,
      mode: 'native',
      workspaceCwd: '/mock-workspace',
      features: [],
      modelServices: [],
    });
    brand = vi.fn().mockResolvedValue({});
    cancelSubscriptionLogin = vi.fn().mockResolvedValue(undefined);
    dispose = vi.fn();
  }

  return { MockDaemonClient, instances };
});

vi.mock('@qwen-code/sdk/daemon', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@qwen-code/sdk/daemon')>();
  return {
    ...actual,
    DaemonClient: sdkMocks.MockDaemonClient,
  };
});

describe('DaemonWorkspaceProvider custom fetch forwarding', () => {
  beforeEach(() => {
    sdkMocks.instances.length = 0;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('forwards custom fetch to DaemonClient, restFetch context, and subscription actions', async () => {
    const customFetch = vi.fn<typeof globalThis.fetch>(
      async () => new Response('{}', { status: 200 }),
    );
    let context: DaemonWorkspaceContextValue | undefined;

    function Harness() {
      context = useOptionalDaemonWorkspace();
      return null;
    }

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <DaemonWorkspaceProvider
            baseUrl="http://qwen-daemon.invalid"
            fetch={customFetch}
          >
            <Harness />
          </DaemonWorkspaceProvider>,
        );
      });

      expect(context?.restFetch).toBe(customFetch);
      await sdkMocks.instances[0]?.fetch?.('http://qwen-daemon.invalid/health');
      expect(customFetch).toHaveBeenCalledWith(
        'http://qwen-daemon.invalid/health',
        undefined,
      );

      await context?.actions.cancelSubscriptionLogin('req-1');
      const subscriptionClient = sdkMocks.instances.at(-1);
      expect(subscriptionClient?.fetch).toBe(customFetch);
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });

  it('probes daemon health through the custom fetch, not the browser fetch', async () => {
    const nativeFetch = vi.fn<typeof globalThis.fetch>();
    vi.stubGlobal('fetch', nativeFetch);
    const customFetch = vi.fn<typeof globalThis.fetch>(
      async () => new Response('{}', { status: 200 }),
    );
    const baseUrl = 'http://qwen-daemon.invalid';

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    let registered: ReturnType<typeof findDaemonAvailability>;
    try {
      await act(async () => {
        root.render(
          <DaemonWorkspaceProvider baseUrl={baseUrl} fetch={customFetch}>
            {null}
          </DaemonWorkspaceProvider>,
        );
      });

      registered = findDaemonAvailability(baseUrl);
      expect(registered).toBeDefined();
      await act(async () => {
        await registered?.check(true);
      });

      expect(customFetch).toHaveBeenCalledWith(
        `${baseUrl}/health`,
        expect.anything(),
      );
      expect(nativeFetch).not.toHaveBeenCalledWith(
        `${baseUrl}/health`,
        expect.anything(),
      );
    } finally {
      act(() => root.unmount());
      container.remove();
      // The failed probe arms a 5s retry timer; drop it with the test.
      registered?.dispose();
      vi.unstubAllGlobals();
    }
  });
});
