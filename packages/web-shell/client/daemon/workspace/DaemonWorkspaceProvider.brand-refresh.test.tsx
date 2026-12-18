/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DaemonHttpError } from '@qwen-code/sdk/daemon';
import {
  BRAND_RETRY_DELAY_MS,
  DaemonWorkspaceProvider,
  useOptionalDaemonWorkspace,
  type DaemonWorkspaceContextValue,
} from './DaemonWorkspaceProvider.js';

const sdkMocks = vi.hoisted(() => {
  const brand = vi.fn();
  const capabilities = vi.fn();
  class MockDaemonClient {
    brand = vi.fn(() => brand());
    capabilities = capabilities;
    setWorkspaceSetting = vi.fn().mockResolvedValue({});
    unsetWorkspaceSetting = vi.fn().mockResolvedValue({});
    dispose = vi.fn();
  }
  return { brand, capabilities, MockDaemonClient };
});

vi.mock('@qwen-code/sdk/daemon', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@qwen-code/sdk/daemon')>();
  return {
    ...actual,
    DaemonClient: sdkMocks.MockDaemonClient,
  };
});

describe('DaemonWorkspaceProvider brand refresh failures', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    sdkMocks.brand.mockReset();
    sdkMocks.capabilities.mockReset();
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: [],
    });
  });

  afterEach(() => {
    if (root) {
      act(() => {
        root?.unmount();
      });
      root = null;
    }
    if (container) {
      container.remove();
      container = null;
    }
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  async function mount() {
    let context: DaemonWorkspaceContextValue | undefined;
    function Harness() {
      context = useOptionalDaemonWorkspace();
      return null;
    }
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <ProviderHarness>
          <Harness />
        </ProviderHarness>,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });
    if (!context) throw new Error('workspace context was not provided');
    return { getContext: () => context! };
  }

  function ProviderHarness({ children }: { children: ReactNode }) {
    return (
      <DaemonWorkspaceProvider baseUrl="http://127.0.0.1:4170">
        {children}
      </DaemonWorkspaceProvider>
    );
  }

  it('keeps a resolved brand through a retryable post-save refresh failure', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.useFakeTimers();
    try {
      sdkMocks.brand
        .mockResolvedValueOnce({ name: 'Original' })
        .mockRejectedValueOnce(
          new DaemonHttpError(503, undefined, 'runtime starting'),
        )
        .mockResolvedValueOnce({ name: 'Renamed' });
      const { getContext } = await mount();
      expect(getContext().brand).toEqual({ name: 'Original' });

      await act(async () => {
        await getContext().actions.setWorkspaceSetting(
          'user',
          'ui.brand.name',
          'Renamed',
        );
        await Promise.resolve();
      });

      expect(sdkMocks.brand).toHaveBeenCalledTimes(2);
      expect(getContext().brand).toEqual({ name: 'Original' });
      expect(getContext().brandSettled).toBe(true);

      await act(async () => {
        vi.advanceTimersByTime(BRAND_RETRY_DELAY_MS);
        await Promise.resolve();
      });

      expect(sdkMocks.brand).toHaveBeenCalledTimes(3);
      expect(getContext().brand).toEqual({ name: 'Renamed' });
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it('clears a resolved brand on a definitive 404 after a brand save', async () => {
    sdkMocks.brand
      .mockResolvedValueOnce({ name: 'Original' })
      .mockRejectedValueOnce(new DaemonHttpError(404, undefined, 'not found'));
    const { getContext } = await mount();
    expect(getContext().brand).toEqual({ name: 'Original' });

    await act(async () => {
      await getContext().actions.setWorkspaceSetting(
        'user',
        'ui.brand.name',
        'Renamed',
      );
      await Promise.resolve();
    });

    expect(sdkMocks.brand).toHaveBeenCalledTimes(2);
    expect(getContext().brand).toBeUndefined();
    expect(getContext().brandSettled).toBe(true);
  });
});
