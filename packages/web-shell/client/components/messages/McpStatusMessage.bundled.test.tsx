/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonWorkspaceMcpServerStatus } from '@qwen-code/web-shell/daemon-react-sdk';

const mockMcp = vi.hoisted(() => ({
  reload: vi.fn(),
  runtimeStatus: vi.fn(),
  ensureRuntime: vi.fn(),
  loadTools: vi.fn(),
  loadResources: vi.fn(),
  loadConfig: vi.fn(),
  saveServer: vi.fn(),
  removeServer: vi.fn(),
  manageServer: vi.fn(),
  restartServer: vi.fn(),
  approveServer: vi.fn(),
  startAuth: vi.fn(),
  cancelAuth: vi.fn(),
  clearAuth: vi.fn(),
}));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useMcp: () => mockMcp,
}));

import { I18nProvider } from '../../i18n';
import { McpManagerPage } from '../mcp/McpManagerPage';
import { McpStatusMessage } from './McpStatusMessage';

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

afterEach(async () => {
  while (mounted.length > 0) {
    const entry = mounted.pop()!;
    await act(async () => {
      entry.root.unmount();
    });
    entry.container.remove();
  }
  vi.clearAllMocks();
});

function mount(element: React.ReactElement): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mounted.push({ root, container });
  act(() => {
    root.render(element);
  });
  return container;
}

const bundledStandbyServer: DaemonWorkspaceMcpServerStatus = {
  kind: 'mcp_server',
  status: 'ok',
  name: 'generated-ui',
  mcpStatus: 'connected',
  transportState: 'standby',
  transport: 'stdio',
  disabled: false,
  configOrigin: 'bundled',
  removable: false,
  resourceCount: 1,
  promptCount: 0,
};

const bundledLiveServer: DaemonWorkspaceMcpServerStatus = {
  ...bundledStandbyServer,
  transportState: 'live',
};

function findServerRow(container: HTMLElement, name: string): HTMLElement {
  const spans = Array.from(container.querySelectorAll('span'));
  const nameSpan = spans.find((span) => span.textContent === name);
  if (!nameSpan?.parentElement) {
    throw new Error(`Server row not found for ${name}`);
  }
  return nameSpan.parentElement;
}

it('offers Clear Authentication for a project login saved with a URL template', async () => {
  const container = mount(
    <I18nProvider language="en">
      <McpStatusMessage
        message={{
          status: {
            v: 1,
            initialized: true,
            discoveryState: 'completed',
            workspaceCwd: '/workspace',
            servers: [
              {
                kind: 'mcp_server',
                status: 'error',
                name: 'project-mcp',
                mcpStatus: 'disconnected',
                transport: 'http',
                disabled: false,
                configOrigin: 'project_mcp_json',
                hasOAuthTokens: false,
                hasLegacyOAuthTokens: true,
                requiresAuth: true,
              },
            ],
          },
          toolsByServer: {},
          showDescriptions: false,
          showSchema: false,
          showTips: false,
        }}
      />
    </I18nProvider>,
  );

  await act(async () => {
    findServerRow(container, 'project-mcp').click();
  });

  expect(container.textContent).toContain('Clear Authentication');
  expect(container.textContent).not.toContain('Re-authenticate');
});

describe('McpStatusMessage bundled generated-ui rendering', () => {
  it('shows standby state, Built-in origin, hides OAuth actions, and keeps disable', async () => {
    const container = mount(
      <I18nProvider language="en">
        <McpStatusMessage
          message={{
            status: {
              v: 1,
              initialized: true,
              discoveryState: 'completed',
              workspaceCwd: '/workspace',
              servers: [bundledStandbyServer],
            },
            toolsByServer: {},
            showDescriptions: false,
            showSchema: false,
            showTips: false,
          }}
        />
      </I18nProvider>,
    );

    expect(container.textContent).toContain('Built-in');
    expect(container.textContent).not.toContain('User MCPs');
    expect(container.textContent).toContain('generated-ui');
    expect(container.textContent).toContain('standby');

    const row = findServerRow(container, 'generated-ui');
    await act(async () => {
      row.click();
    });

    expect(container.textContent).toContain('Built-in');
    expect(container.textContent).toContain('Disable');
    expect(container.textContent).not.toContain('Authenticate');
    expect(container.textContent).not.toContain('Clear authentication');
  });

  it('shows connected when transportState is live and localizes bundled/standby in zh-CN', async () => {
    const container = mount(
      <I18nProvider language="zh-CN">
        <McpStatusMessage
          message={{
            status: {
              v: 1,
              initialized: true,
              discoveryState: 'completed',
              workspaceCwd: '/workspace',
              servers: [
                bundledStandbyServer,
                { ...bundledLiveServer, name: 'generated-ui-live' },
              ],
            },
            toolsByServer: {},
            showDescriptions: false,
            showSchema: false,
            showTips: false,
          }}
        />
      </I18nProvider>,
    );

    expect(container.textContent).toContain('内置');
    expect(container.textContent).not.toContain('用户 MCP');
    expect(container.textContent).toContain('待命');
    expect(container.textContent).toContain('已连接');

    const row = findServerRow(container, 'generated-ui');
    await act(async () => {
      row.click();
    });
    expect(container.textContent).toContain('内置');
  });

  it('excludes configOrigin=bundled servers from McpManagerPage', async () => {
    const userServer: DaemonWorkspaceMcpServerStatus = {
      kind: 'mcp_server',
      status: 'ok',
      name: 'user-mcp',
      mcpStatus: 'connected',
      transportState: 'live',
      transport: 'stdio',
      disabled: false,
      source: 'user',
      configOrigin: 'user_settings',
      removable: true,
    };
    const status = {
      v: 1 as const,
      initialized: true,
      discoveryState: 'completed' as const,
      workspaceCwd: '/workspace',
      servers: [bundledLiveServer, userServer],
    };
    mockMcp.reload.mockResolvedValue(status);
    const container = mount(
      <I18nProvider language="en">
        <McpManagerPage
          onClose={() => {}}
          message={{
            status,
            toolsByServer: {},
            showDescriptions: false,
            showSchema: false,
            showTips: false,
          }}
        />
      </I18nProvider>,
    );
    await act(async () => {
      await Promise.resolve();
    });

    expect(container.textContent).toContain('user-mcp');
    expect(container.textContent).not.toContain('generated-ui');
  });
});
