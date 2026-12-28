/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { McpManagerPage } from './McpManagerPage';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const mcpMocks = vi.hoisted(() => ({
  ensureRuntime: vi.fn(),
  runtimeStatus: vi.fn(),
  reload: vi.fn(),
  loadTools: vi.fn(),
  loadResources: vi.fn(),
}));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@qwen-code/web-shell/daemon-react-sdk')
    >();
  return {
    ...actual,
    useMcp: () => ({
      status: null,
      loading: false,
      error: null,
      reload: mcpMocks.reload,
      runtimeStatus: mcpMocks.runtimeStatus,
      loadTools: mcpMocks.loadTools,
      loadResources: mcpMocks.loadResources,
      ensureRuntime: mcpMocks.ensureRuntime,
      reconnect: vi.fn(),
      authenticate: vi.fn(),
      clearAuth: vi.fn(),
      setEnabled: vi.fn(),
      approveServer: vi.fn(),
      saveServer: vi.fn(),
      removeServer: vi.fn(),
    }),
  };
});

async function flushPromises() {
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve();
  }
}

describe('McpManagerPage uninitialized tools/resources degradation', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    mcpMocks.ensureRuntime.mockReset().mockResolvedValue({
      runtimeEpoch: 'epoch-1',
    });
    mcpMocks.runtimeStatus.mockReset().mockResolvedValue({
      runtimeLive: true,
      runtimeEpoch: 'epoch-1',
      capabilities: {
        mcp: { state: 'ready', runtimeEpoch: 'epoch-1' },
      },
    });
    mcpMocks.reload.mockReset().mockResolvedValue({
      v: 1,
      workspaceCwd: '/workspace',
      initialized: true,
      discoveryState: 'completed',
      source: 'live',
      runtimeEpoch: 'epoch-1',
      servers: [
        {
          name: 'docs',
          transport: 'stdio',
          mcpStatus: 'connected',
          configOrigin: 'workspace_settings',
          toolCount: 1,
          resourceCount: 1,
          disabled: false,
        },
      ],
    });
    mcpMocks.loadTools.mockReset().mockResolvedValue({
      v: 1,
      workspaceCwd: '/workspace',
      initialized: true,
      serverName: 'docs',
      runtimeEpoch: 'epoch-1',
      tools: [
        {
          name: 'search_docs',
          description: 'Search docs',
          isValid: true,
        },
      ],
    });
    mcpMocks.loadResources.mockReset().mockResolvedValue({
      v: 1,
      workspaceCwd: '/workspace',
      initialized: false,
      serverName: 'docs',
      runtimeEpoch: 'epoch-1',
      resources: [],
      errors: [
        {
          kind: 'mcp_resources_unavailable',
          error: 'ACP method not supported',
          hint: 'ACP method not supported by this engine',
        },
      ],
    });
  });

  afterEach(() => {
    if (root) {
      act(() => root?.unmount());
      root = null;
    }
    container?.remove();
    container = null;
  });

  function mount() {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root?.render(
        <I18nProvider language="en">
          <McpManagerPage onClose={vi.fn()} workspaceCwd="/workspace" />
        </I18nProvider>,
      );
    });
  }

  it('shows a neutral unavailable notice instead of "No resources." when resource details are uninitialized', async () => {
    mount();
    await act(async () => {
      await flushPromises();
    });

    const serverButton = Array.from(
      container!.querySelectorAll<HTMLElement>('[role="button"], button'),
    ).find((el) => el.textContent?.includes('docs'));
    expect(serverButton).toBeDefined();
    await act(async () => {
      serverButton!.click();
      await flushPromises();
    });

    const resourcesTab = Array.from(
      container!.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    ).find((el) => el.textContent?.includes('Resources'));
    expect(resourcesTab).toBeDefined();
    await act(async () => {
      resourcesTab!.dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true, button: 0 }),
      );
      resourcesTab!.click();
      await flushPromises();
    });

    expect(container!.textContent).toContain(
      'ACP method not supported by this engine',
    );
    expect(container!.textContent).not.toContain('No resources.');
    expect(container!.querySelector('[data-variant="destructive"]')).toBeNull();
  });

  it('preserves previously loaded same-runtime details when a subsequent read returns initialized: false', async () => {
    mcpMocks.loadResources
      .mockResolvedValueOnce({
        v: 1,
        workspaceCwd: '/workspace',
        initialized: true,
        serverName: 'docs',
        runtimeEpoch: 'epoch-1',
        resources: [
          {
            uri: 'docs://guide',
            name: 'Guide',
            title: 'User Guide',
          },
        ],
      })
      .mockResolvedValueOnce({
        v: 1,
        workspaceCwd: '/workspace',
        initialized: false,
        serverName: 'docs',
        runtimeEpoch: 'epoch-1',
        resources: [],
        errors: [
          {
            kind: 'mcp_resources_unavailable',
            error: 'ACP method not supported',
            hint: 'ACP method not supported by this engine',
          },
        ],
      });

    mount();
    await act(async () => {
      await flushPromises();
    });

    const serverButton = Array.from(
      container!.querySelectorAll<HTMLElement>('[role="button"], button'),
    ).find((el) => el.textContent?.includes('docs'));
    await act(async () => {
      serverButton!.click();
      await flushPromises();
    });

    const resourcesTab = Array.from(
      container!.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    ).find((el) => el.textContent?.includes('Resources'));
    await act(async () => {
      resourcesTab!.dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true, button: 0 }),
      );
      resourcesTab!.click();
      await flushPromises();
    });
    expect(container!.textContent).toContain('User Guide');

    const backButton = Array.from(
      container!.querySelectorAll<HTMLButtonElement>('button'),
    ).find((el) => el.textContent?.trim() === 'MCP Servers');
    expect(backButton).toBeDefined();
    await act(async () => {
      backButton!.click();
      await flushPromises();
    });

    const serverButtonAgain = Array.from(
      container!.querySelectorAll<HTMLElement>('[role="button"], button'),
    ).find((el) => el.textContent?.includes('docs'));
    await act(async () => {
      serverButtonAgain!.click();
      await flushPromises();
    });

    const resourcesTabAgain = Array.from(
      container!.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    ).find((el) => el.textContent?.includes('Resources'));
    await act(async () => {
      resourcesTabAgain!.dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true, button: 0 }),
      );
      resourcesTabAgain!.click();
      await flushPromises();
    });

    expect(container!.textContent).toContain(
      'ACP method not supported by this engine',
    );
    expect(container!.textContent).toContain('User Guide');
    expect(container!.textContent).not.toContain('No resources.');
  });
});
