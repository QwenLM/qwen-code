// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  DaemonExtensionDetails,
  DaemonExtensionSummary,
  DaemonExtensionWebUiPanelSummary,
} from '@qwen-code/sdk/daemon';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RightPanelShell } from '../components/right-panel/RightPanelShell';
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '../components/ui/tabs';
import { WebShellCustomizationProvider } from '../customization';
import { I18nProvider } from '../i18n';
import { McpAppHostContext } from '../mcpAppHostContext';
import {
  createExtensionWebUiPlugin,
  ExtensionDetailWebUiSection,
} from './ExtensionWebUiSandbox';
import {
  ExtensionDetailSectionsSlot,
  PluginManagerCustomTabPanel,
  PluginManagerTabTriggersSlot,
} from './PluginManagerSlots';
import { useRightPanelPluginExtensions } from './RightPanelSlots';
import {
  createWebShellSlotRegistry,
  type WebShellPlugin,
} from './slot-registry';
import { WebShellSlotProvider } from './WebShellSlotProvider';

describe('Web Shell Slice 4 plugin slots and sandboxed extension Web UI', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it('wires plugins.tab.trigger, plugins.tab.panel, and plugins.extension.detail.section', async () => {
    const plugin: WebShellPlugin = {
      id: 'discover-marketplace',
      setup(api) {
        api.registerList('plugins.tab.trigger', {
          id: 'discover-trigger',
          render: ({ renderTrigger }) =>
            renderTrigger({ id: 'discover', label: 'Discover' }),
        });
        api.registerKeyed('plugins.tab.panel', {
          key: 'discover',
          render: ({ selectedWorkspaceCwd }) => (
            <div data-testid="discover-panel">
              Marketplace for {selectedWorkspaceCwd}
            </div>
          ),
        });
        api.registerList('plugins.extension.detail.section', {
          id: 'compliance-badge',
          render: ({ extension }) => (
            <div data-testid="ext-detail-plugin-card">
              Verified {extension.name}@{extension.version}
            </div>
          ),
        });
      },
    };

    const summary: DaemonExtensionSummary = {
      kind: 'extension',
      id: 'acme',
      name: 'acme',
      version: '1.2.0',
      isActive: true,
      path: '/ext/acme',
    };

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <WebShellSlotProvider plugins={[plugin]}>
            <Tabs value="discover" onValueChange={() => {}}>
              <TabsList>
                <TabsTrigger value="extensions">Extensions</TabsTrigger>
                <PluginManagerTabTriggersSlot
                  activeTab="discover"
                  selectedWorkspaceCwd="/repo"
                  setActiveTab={() => {}}
                />
              </TabsList>
              <TabsContent value="discover">
                <PluginManagerCustomTabPanel
                  tabId="discover"
                  selectedWorkspaceCwd="/repo"
                  setActiveTab={() => {}}
                  close={() => {}}
                  embedded={{ onRoot: () => {}, onDetailChange: () => {} }}
                />
              </TabsContent>
            </Tabs>
            <ExtensionDetailSectionsSlot
              extension={summary}
              workspaceCwd="/repo"
            />
          </WebShellSlotProvider>
        </I18nProvider>,
      );
    });

    expect(container.textContent).toContain('Discover');
    expect(
      container.querySelector('[data-testid="discover-panel"]')?.textContent,
    ).toBe('Marketplace for /repo');
    expect(
      container.querySelector('[data-testid="ext-detail-plugin-card"]')
        ?.textContent,
    ).toBe('Verified acme@1.2.0');
  });

  it('renders declarative webUi Markdown and sandboxed extension-detail panel strictly inside McpAppFrame', async () => {
    const loadPanelHtml = vi.fn(async (panelId: string) => ({
      extensionName: 'acme',
      panel: {
        id: panelId,
        title: 'Status Widget',
        surface: 'extension-detail' as const,
      },
      html: '<!doctype html><html><body><h1>Sandboxed</h1></body></html>',
    }));

    const details: DaemonExtensionDetails = {
      mcpServers: [],
      commands: [],
      skills: [],
      agents: [],
      contextFiles: [],
      settings: [],
      webUiDetailMarkdown: '## Extension Docs\nSandboxed panel ready.',
      webUiPanels: [
        {
          id: 'status',
          title: 'Status Widget',
          description: 'Isolated preview',
          surface: 'extension-detail',
        },
      ],
    };

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <McpAppHostContext.Provider value="http://127.0.0.1:4170">
            <WebShellCustomizationProvider value={{}}>
              <ExtensionDetailWebUiSection
                extensionName="acme"
                details={details}
                workspaceCwd="/repo"
                loadPanelHtml={loadPanelHtml}
              />
            </WebShellCustomizationProvider>
          </McpAppHostContext.Provider>
        </I18nProvider>,
      );
    });

    expect(container.textContent).toContain('Extension Docs');
    const previewBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="extension-webui-panel-status"] button',
    );
    expect(previewBtn).not.toBeNull();
    await act(async () => {
      previewBtn?.click();
      await Promise.resolve();
    });

    expect(loadPanelHtml).toHaveBeenCalledWith('status');
    expect(loadPanelHtml).toHaveBeenCalledTimes(1);
    const sandboxHost = container.querySelector(
      '[data-extension-webui-sandbox="acme:status"]',
    );
    expect(sandboxHost).not.toBeNull();
    const iframe = sandboxHost?.querySelector('iframe');
    expect(iframe).not.toBeNull();
    expect(iframe?.getAttribute('src')).toContain('/mcp-app-sandbox');
    expect(iframe?.getAttribute('src')).toContain('connectDomains');

    // Re-rendering with a fresh inline loader closure must not re-fetch HTML.
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <McpAppHostContext.Provider value="http://127.0.0.1:4170">
            <WebShellCustomizationProvider value={{}}>
              <ExtensionDetailWebUiSection
                extensionName="acme"
                details={details}
                workspaceCwd="/repo"
                loadPanelHtml={(id) => loadPanelHtml(id)}
              />
            </WebShellCustomizationProvider>
          </McpAppHostContext.Provider>
        </I18nProvider>,
      );
      await Promise.resolve();
    });
    expect(loadPanelHtml).toHaveBeenCalledTimes(1);
  });

  it('bridges extension right-panel webUi panels onto right-panel.tab and right-panel.menu.item', async () => {
    const loadPanelHtml = vi.fn(
      async (extensionName: string, panelId: string) => ({
        extensionName,
        panel: {
          id: panelId,
          title: 'Metrics',
          surface: 'right-panel' as const,
        },
        html: '<html><body>Metrics</body></html>',
      }),
    );

    const panels: DaemonExtensionWebUiPanelSummary[] = [
      {
        id: 'metrics',
        title: 'Metrics',
        surface: 'right-panel',
      },
      {
        id: 'detail-only',
        title: 'Detail Only',
        surface: 'extension-detail',
      },
    ];

    const bridgePlugin = createExtensionWebUiPlugin({
      extensions: [{ extensionName: 'telemetry', panels }],
      loadPanelHtml,
    });
    const registry = createWebShellSlotRegistry();
    registry.use(bridgePlugin);

    // Only `right-panel` surface panels register as right-panel tabs.
    expect(
      registry.getKeyed('right-panel.tab', 'ext:telemetry:metrics'),
    ).toBeDefined();
    expect(
      registry.getKeyed('right-panel.tab', 'ext:telemetry:detail-only'),
    ).toBeUndefined();
    expect(registry.getList('right-panel.menu.item')).toHaveLength(1);

    let openTab: (() => void) | undefined;
    function BridgeHost() {
      const panel = useRightPanelPluginExtensions({
        builtinTabs: [],
        builtinActiveTabId: null,
        workspaceCwd: '/repo',
        currentSessionId: 's1',
        onSelectBuiltinTab: () => {},
        onCloseBuiltinTab: () => {},
        onClosePanel: () => {},
      });
      openTab = () =>
        panel.openPluginTab({
          tabKey: 'ext:telemetry:metrics',
          title: 'Metrics',
        });
      return (
        <RightPanelShell
          tabs={panel.pluginTabDescriptors}
          activeTabId={panel.effectiveActiveTabId}
          onSelectTab={panel.handleSelectTab}
          onCloseTab={panel.handleCloseTab}
          menuEntries={panel.pluginMenuEntries}
          onClose={() => {}}
        >
          {panel.renderActivePluginTab()}
        </RightPanelShell>
      );
    }

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <McpAppHostContext.Provider value="http://127.0.0.1:4170">
            <WebShellSlotProvider registry={registry}>
              <BridgeHost />
            </WebShellSlotProvider>
          </McpAppHostContext.Provider>
        </I18nProvider>,
      );
    });

    await act(async () => {
      openTab?.();
      await Promise.resolve();
    });

    expect(loadPanelHtml).toHaveBeenCalledWith('telemetry', 'metrics');
    expect(
      container.querySelector(
        '[data-extension-webui-sandbox="telemetry:metrics"]',
      ),
    ).not.toBeNull();
  });
});
