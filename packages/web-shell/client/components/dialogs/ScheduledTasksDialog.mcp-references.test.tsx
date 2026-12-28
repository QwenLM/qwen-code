// @vitest-environment jsdom
/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const { actions, useDaemonChannels, mockWorkspace } = vi.hoisted(() => ({
  useDaemonChannels: vi.fn(),
  mockWorkspace: { client: { id: 'runtime-a' } },
  actions: {
    listScheduledTasks: vi.fn(),
    listChannelObservedContacts: vi.fn(),
    createScheduledTask: vi.fn(),
    updateScheduledTask: vi.fn(),
    runScheduledTask: vi.fn(),
    assertScheduledTaskOwnerSelection: vi.fn().mockResolvedValue(undefined),
    deleteScheduledTask: vi.fn(),
    listAutofixPrWatches: vi.fn(),
    listSessionGroups: vi.fn(),
    createSessionGroup: vi.fn(),
    loadProviders: vi.fn(),
    loadExtensionsStatus: vi.fn(),
    loadSkillsStatus: vi.fn(),
    loadMcpStatus: vi.fn(),
  },
}));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => mockWorkspace,
  useWorkspaceActions: () => actions,
  useChannels: useDaemonChannels,
}));

const { ScheduledTasksDialog } = await import('./ScheduledTasksDialog');
const { I18nProvider } = await import('../../i18n');
const { WebShellPortalRootContext } = await import('../../portalRoot');

let container: HTMLDivElement | null = null;
let portalRoot: HTMLDivElement | null = null;
let root: Root | null = null;

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function click(el: Element | null | undefined) {
  if (!el) throw new Error('click target not found');
  act(() => {
    el.dispatchEvent(
      new MouseEvent('click', { bubbles: true, cancelable: true }),
    );
  });
}

function findButton(label: string): HTMLButtonElement | undefined {
  return Array.from(document.querySelectorAll('button')).find(
    (b) => b.textContent?.trim() === label,
  );
}

function findButtonContaining(label: string): HTMLButtonElement | undefined {
  return Array.from(document.querySelectorAll('button')).find((b) =>
    b.textContent?.includes(label),
  );
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  portalRoot?.remove();
  root = null;
  container = null;
  portalRoot = null;
  vi.clearAllMocks();
});

describe('ScheduledTasksDialog MCP references', () => {
  it('hides bundled and runtime pool diagnostic rows while keeping configured rows', async () => {
    actions.listScheduledTasks.mockResolvedValue([]);
    actions.listSessionGroups.mockReturnValue(new Promise(() => {}));
    actions.loadProviders.mockReturnValue(new Promise(() => {}));
    actions.loadExtensionsStatus.mockResolvedValue({ extensions: [] });
    actions.loadSkillsStatus.mockResolvedValue({ skills: [] });
    actions.loadMcpStatus.mockResolvedValue({
      servers: [
        {
          kind: 'mcp_server',
          name: 'docs',
          transport: 'stdio',
          disabled: false,
          mcpStatus: 'connected',
        },
        {
          kind: 'mcp_server',
          name: 'generated-ui',
          transport: 'stdio',
          disabled: false,
          mcpStatus: 'connected',
          configOrigin: 'bundled',
          entryCount: 1,
        },
        {
          kind: 'mcp_server',
          name: 'pool-only-runtime',
          transport: 'stdio',
          disabled: false,
          mcpStatus: 'connected',
          configOrigin: 'runtime',
          entryCount: 1,
        },
        {
          kind: 'mcp_server',
          name: 'runtime-configured-pooled',
          transport: 'stdio',
          disabled: false,
          mcpStatus: 'connected',
          configOrigin: 'runtime',
          entryCount: 1,
          config: { command: 'node', args: ['runtime.js'] },
          resourceCount: 1,
        },
        {
          kind: 'mcp_server',
          name: 'runtime-sdk-unpooled',
          transport: 'sdk',
          disabled: false,
          mcpStatus: 'connected',
          configOrigin: 'runtime',
          resourceCount: 1,
        },
        {
          kind: 'mcp_server',
          name: 'runtime-websocket-pooled',
          transport: 'websocket',
          disabled: false,
          mcpStatus: 'connected',
          configOrigin: 'runtime',
          entryCount: 1,
          resourceCount: 0,
        },
      ],
    });

    container = document.createElement('div');
    portalRoot = document.createElement('div');
    portalRoot.setAttribute('data-web-shell-portal-root', '');
    document.body.appendChild(container);
    document.body.appendChild(portalRoot);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <WebShellPortalRootContext.Provider value={portalRoot}>
          <I18nProvider language="en">
            <ScheduledTasksDialog
              onRunPrompt={vi.fn()}
              onCreateViaChat={vi.fn()}
              onError={vi.fn()}
            />
          </I18nProvider>
        </WebShellPortalRootContext.Provider>,
      );
    });
    await flush();

    click(findButton('New scheduled task'));
    click(findButtonContaining('MCP'));
    await flush();

    const buttons = Array.from(document.querySelectorAll('button')).map(
      (b) => b.textContent ?? '',
    );
    expect(buttons.some((text) => text.includes('docs'))).toBe(true);
    expect(
      buttons.some((text) => text.includes('runtime-configured-pooled')),
    ).toBe(true);
    expect(buttons.some((text) => text.includes('runtime-sdk-unpooled'))).toBe(
      true,
    );
    expect(
      buttons.some((text) => text.includes('runtime-websocket-pooled')),
    ).toBe(true);
    expect(buttons.some((text) => text.includes('generated-ui'))).toBe(false);
    expect(buttons.some((text) => text.includes('pool-only-runtime'))).toBe(
      false,
    );
  });
});
