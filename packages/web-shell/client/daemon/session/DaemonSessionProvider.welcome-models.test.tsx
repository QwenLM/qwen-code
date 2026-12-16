/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DaemonSessionProvider,
  useDaemonConnection,
  type DaemonConnectionState,
  type DaemonSessionProviderProps,
} from './DaemonSessionProvider.js';

const sdkMocks = vi.hoisted(() => {
  const capabilities = vi.fn();
  const workspaceProviders = vi.fn();
  const scopedWorkspaceProviders = vi.fn();
  const workspaceByCwd = vi.fn();

  class MockDaemonClient {
    capabilities = capabilities;
    workspaceProviders = workspaceProviders;
    workspaceByCwd = workspaceByCwd;
  }

  return {
    capabilities,
    workspaceProviders,
    scopedWorkspaceProviders,
    workspaceByCwd,
    MockDaemonClient,
    reset() {
      capabilities.mockReset();
      capabilities.mockResolvedValue({
        workspaceCwd: '/mock-workspace',
        features: [],
      });
      workspaceProviders.mockReset();
      workspaceProviders.mockResolvedValue({
        v: 1,
        workspaceCwd: '/mock-workspace',
        initialized: true,
        providers: [],
      });
      scopedWorkspaceProviders.mockReset();
      scopedWorkspaceProviders.mockResolvedValue({
        v: 1,
        initialized: true,
        providers: [],
      });
      workspaceByCwd.mockReset();
      workspaceByCwd.mockImplementation((_workspaceCwd: string) => ({
        workspaceProviders: scopedWorkspaceProviders,
      }));
    },
  };
});

vi.mock('@qwen-code/sdk/daemon', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@qwen-code/sdk/daemon')>();
  return {
    ...actual,
    DaemonClient: sdkMocks.MockDaemonClient,
  };
});

describe('DaemonSessionProvider welcome models', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    sdkMocks.reset();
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
  });

  async function renderWithProvider(
    children: ReactNode,
    props: Partial<DaemonSessionProviderProps> = {},
  ) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root?.render(
        <DaemonSessionProvider
          baseUrl="http://127.0.0.1:4170"
          autoConnect={false}
          {...props}
        >
          {children}
        </DaemonSessionProvider>,
      );
    });
    await act(async () => {
      await flushPromises();
    });
  }

  it.each([
    { workspaceCwd: '/secondary-workspace', modelId: 'secondary-only' },
    { workspaceCwd: '/mock-workspace', modelId: 'primary-only' },
    { workspaceCwd: undefined, modelId: 'primary-only' },
  ])(
    'loads welcome models for $workspaceCwd',
    async ({ workspaceCwd, modelId }) => {
      const primaryCwd = '/mock-workspace';
      const secondaryCwd = '/secondary-workspace';
      const providers = (cwd: string, currentModelId: string) => ({
        v: 1,
        workspaceCwd: cwd,
        initialized: true,
        current: { modelId: currentModelId },
        providers: [
          {
            kind: 'model_provider',
            status: 'ok',
            authType: 'qwen-oauth',
            current: true,
            models: [
              {
                modelId: currentModelId,
                baseModelId: currentModelId,
                name: currentModelId,
                isCurrent: true,
              },
            ],
          },
        ],
      });
      sdkMocks.capabilities.mockResolvedValue({
        workspaceCwd: workspaceCwd === undefined ? undefined : primaryCwd,
        features: [],
      });
      sdkMocks.workspaceProviders.mockResolvedValue(
        providers(primaryCwd, 'primary-only'),
      );
      sdkMocks.scopedWorkspaceProviders.mockResolvedValue(
        providers(secondaryCwd, 'secondary-only'),
      );
      let connection: DaemonConnectionState | undefined;
      function Harness() {
        connection = useDaemonConnection();
        return null;
      }
      await renderWithProvider(<Harness />, {
        autoConnect: true,
        sessionId: undefined,
        workspaceCwd,
        prefetchGitBranch: false,
        prefetchSkills: false,
      });
      expect(connection?.sessionId).toBeUndefined();
      expect(connection?.workspaceCwd).toBe(workspaceCwd);
      expect(connection?.currentModel).toBe(modelId);
      expect(connection?.models?.map(({ id }) => id)).toEqual([modelId]);
      if (workspaceCwd === secondaryCwd) {
        expect(sdkMocks.workspaceByCwd).toHaveBeenCalledWith(workspaceCwd);
        expect(sdkMocks.scopedWorkspaceProviders).toHaveBeenCalledOnce();
        expect(sdkMocks.workspaceProviders).not.toHaveBeenCalled();
      } else {
        expect(sdkMocks.scopedWorkspaceProviders).not.toHaveBeenCalled();
        expect(sdkMocks.workspaceProviders).toHaveBeenCalledOnce();
      }
    },
  );

  it('ignores a welcome catalog from a superseded workspace', async () => {
    const firstCatalog = createDeferred<unknown>();
    sdkMocks.scopedWorkspaceProviders.mockReturnValueOnce(firstCatalog.promise);
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      workspaceCwd: '/first-workspace',
      prefetchGitBranch: false,
      prefetchSkills: false,
    });
    expect(sdkMocks.scopedWorkspaceProviders).toHaveBeenCalledOnce();

    await act(async () => {
      root?.render(
        <DaemonSessionProvider
          baseUrl="http://127.0.0.1:4170"
          autoConnect
          workspaceCwd="/next-workspace"
          prefetchGitBranch={false}
          prefetchSkills={false}
        >
          <Harness />
        </DaemonSessionProvider>,
      );
    });
    expect(connection?.workspaceCwd).toBe('/next-workspace');

    await act(async () => {
      firstCatalog.resolve({ v: 1, initialized: true, providers: [] });
    });
    expect(connection?.workspaceCwd).toBe('/next-workspace');
  });
});

function createDeferred<T>(): {
  promise: Promise<T>;
  resolve: (value?: T | PromiseLike<T>) => void;
} {
  let resolve!: (value?: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = (value) => res(value as T | PromiseLike<T>);
  });
  return { promise, resolve };
}

async function flushPromises(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}
