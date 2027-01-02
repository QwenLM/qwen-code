/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DaemonSessionProvider,
  useDaemonActions,
  useDaemonConnection,
  type DaemonConnectionState,
  type DaemonSessionActions,
  type DaemonSessionProviderProps,
} from './DaemonSessionProvider.js';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const sdkMocks = vi.hoisted(() => {
  const capabilities = vi.fn();
  const getStandaloneSessionOptions = vi.fn();

  class MockDaemonClient {
    capabilities = capabilities;
    getStandaloneSessionOptions = getStandaloneSessionOptions;
    dispose = vi.fn();
  }

  class MockDaemonSessionClient {}

  return {
    capabilities,
    getStandaloneSessionOptions,
    MockDaemonClient,
    MockDaemonSessionClient,
    reset() {
      capabilities.mockReset();
      capabilities.mockResolvedValue({
        workspaceCwd: '/primary',
        features: ['standalone_sessions_v1', 'standalone_session_options_v1'],
      });
      getStandaloneSessionOptions.mockReset();
    },
  };
});

vi.mock('@qwen-code/sdk/daemon', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@qwen-code/sdk/daemon')>();
  return {
    ...actual,
    DaemonClient: sdkMocks.MockDaemonClient,
    DaemonSessionClient: sdkMocks.MockDaemonSessionClient,
  };
});

describe('DaemonSessionProvider standalone options error recovery', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    sdkMocks.reset();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root?.unmount();
    });
    container?.remove();
    container = null;
    root = null;
  });

  async function renderWithProvider(
    children: ReactNode,
    props: Partial<DaemonSessionProviderProps> = {},
  ) {
    await act(async () => {
      root?.render(
        <DaemonSessionProvider baseUrl="http://127.0.0.1:4170" {...props}>
          {children}
        </DaemonSessionProvider>,
      );
    });
  }

  it('records standalone options errors returned in a degraded response and clears them on retry', async () => {
    sdkMocks.getStandaloneSessionOptions
      .mockResolvedValueOnce({
        v: 1,
        initialized: true,
        approvalMode: 'auto-edit',
        current: { modelId: 'default-model' },
        errors: [
          {
            kind: 'model_provider',
            status: 'error',
            error: 'catalog request timed out',
          },
        ],
        providers: [
          {
            kind: 'model_provider',
            status: 'error',
            error: 'catalog request timed out',
            authType: 'openai',
            current: true,
            models: [
              {
                modelId: 'default-model',
                name: 'Default model',
                baseModelId: 'default-model',
                isCurrent: true,
              },
            ],
          },
        ],
      })
      .mockResolvedValueOnce({
        v: 1,
        initialized: true,
        approvalMode: 'auto-edit',
        current: { modelId: 'qwen3-max' },
        providers: [
          {
            kind: 'model_provider',
            status: 'ok',
            authType: 'openai',
            current: true,
            models: [
              {
                modelId: 'default-model',
                name: 'Default model',
                baseModelId: 'default-model',
                isCurrent: false,
              },
              {
                modelId: 'qwen3-max',
                name: 'Qwen 3 Max',
                baseModelId: 'qwen3-max',
                isCurrent: true,
                contextLimit: 131_072,
              },
            ],
          },
        ],
      });
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
      sessionContext: { kind: 'standalone' },
    });
    await act(async () => {
      await vi.waitFor(() => expect(connection?.status).toBe('connected'));
    });

    expect(connection?.standaloneSession).toEqual({
      optionsError: 'catalog request timed out',
    });
    expect(connection?.currentMode).toBe('auto-edit');
    expect(connection?.currentModel).toBe('default-model');
    expect(connection?.models).toHaveLength(1);

    await act(async () => {
      await actions?.refreshModels();
    });

    expect(connection?.standaloneSession).toBeUndefined();
    expect(connection?.models?.map((model) => model.id)).toEqual([
      'default-model',
      'qwen3-max',
    ]);
    expect(connection?.currentModel).toBe('default-model');
    expect(connection?.currentMode).toBe('auto-edit');
    expect(sdkMocks.getStandaloneSessionOptions).toHaveBeenCalledTimes(2);
  });

  it('keeps the loaded catalog when clearing to a new draft fails to refetch', async () => {
    sdkMocks.getStandaloneSessionOptions
      .mockResolvedValueOnce({
        v: 1,
        initialized: true,
        approvalMode: 'auto-edit',
        current: { modelId: 'qwen3-max' },
        providers: [
          {
            kind: 'model_provider',
            status: 'ok',
            authType: 'openai',
            current: true,
            models: [
              {
                modelId: 'default-model',
                name: 'Default model',
                baseModelId: 'default-model',
                isCurrent: false,
              },
              {
                modelId: 'qwen3-max',
                name: 'Qwen 3 Max',
                baseModelId: 'qwen3-max',
                isCurrent: true,
                contextLimit: 131_072,
              },
            ],
          },
        ],
      })
      .mockRejectedValueOnce(new Error('refetch timed out'));
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
      sessionContext: { kind: 'standalone' },
    });
    await act(async () => {
      await vi.waitFor(() => expect(connection?.status).toBe('connected'));
    });
    expect(connection?.models?.map((model) => model.id)).toEqual([
      'default-model',
      'qwen3-max',
    ]);
    expect(connection?.contextWindow).toBe(131_072);

    await act(async () => {
      await actions?.clearSession();
    });
    await act(async () => {
      await vi.waitFor(() =>
        expect(connection?.standaloneSession?.optionsError).toBe(
          'refetch timed out',
        ),
      );
    });

    expect(sdkMocks.getStandaloneSessionOptions).toHaveBeenCalledTimes(2);
    expect(connection?.models?.map((model) => model.id)).toEqual([
      'default-model',
      'qwen3-max',
    ]);
    expect(connection?.currentModel).toBe('qwen3-max');
    expect(connection?.currentMode).toBe('auto-edit');
    expect(connection?.contextWindow).toBe(131_072);
  });
});
