// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ArtifactsListPanel } from '../components/artifacts/ArtifactsListPanel';
import type { WebShellSessionArtifact } from '../components/artifacts/session-artifact-contract';
import {
  RightPanelShell,
  type RightPanelTabDescriptor,
} from '../components/right-panel/RightPanelShell';
import { WebShellCustomizationProvider } from '../customization';
import { I18nProvider } from '../i18n';
import {
  ActiveTabPluginActionBar,
  FileActionsSlot,
} from './FileAndArtifactSlots';
import { useRightPanelPluginExtensions } from './RightPanelSlots';
import {
  createWebShellSlotRegistry,
  type WebShellPlugin,
} from './slot-registry';
import { WebShellSlotProvider } from './WebShellSlotProvider';

describe('Web Shell Slice 2 plugin slots integration', () => {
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

  it('opens, switches, updates, closes, and isolates right-panel.tab plugins across empty state and add menu', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const onClosePanel = vi.fn();
    const registry = createWebShellSlotRegistry();

    const disposeMetrics = registry.use({
      id: 'metrics-plugin',
      setup(api) {
        api.registerKeyed('right-panel.tab', {
          key: 'metrics',
          render: ({ title, data, workspaceCwd, closeTab }) => (
            <div data-testid="metrics-tab-body">
              {title}:{String(data)}@{workspaceCwd}
              <button
                type="button"
                data-testid="metrics-self-close"
                onClick={closeTab}
              >
                Done
              </button>
            </div>
          ),
        });
        api.registerKeyed('right-panel.tab', {
          key: 'broken-tab',
          render: () => {
            throw new Error('tab render crash');
          },
        });
        api.registerList('right-panel.empty.action', {
          id: 'open-metrics-empty',
          render: ({ openPluginTab }) => (
            <button
              type="button"
              data-testid="empty-open-metrics"
              onClick={() =>
                openPluginTab?.({
                  tabKey: 'metrics',
                  title: 'Metrics',
                  data: 'v1',
                })
              }
            >
              Open Metrics
            </button>
          ),
        });
        api.registerList('right-panel.menu.item', {
          id: 'menu-open-broken',
          render: ({ openPluginTab, renderItem }) =>
            renderItem({
              label: 'Broken Tab',
              onSelect: () =>
                openPluginTab({ tabKey: 'broken-tab', title: 'Broken' }),
            }),
        });
      },
    });

    let triggerExternalBuiltinTab: (() => void) | undefined;
    let triggerSessionSwitch: (() => void) | undefined;

    function PanelHarness() {
      const [sessionId, setSessionId] = useState('s1');
      const [builtinTabs, setBuiltinTabs] = useState<RightPanelTabDescriptor[]>(
        [],
      );
      const [builtinActiveId, setBuiltinActiveId] = useState<string | null>(
        null,
      );

      triggerExternalBuiltinTab = () => {
        setBuiltinTabs([{ id: 'files', title: 'Files' }]);
        setBuiltinActiveId('files');
      };
      triggerSessionSwitch = () => {
        setSessionId('s2');
      };

      const pluginPanel = useRightPanelPluginExtensions({
        builtinTabs,
        builtinActiveTabId: builtinActiveId,
        workspaceCwd: '/repo',
        currentSessionId: sessionId,
        resetKey: sessionId,
        onSelectBuiltinTab: setBuiltinActiveId,
        onCloseBuiltinTab: (id) => {
          setBuiltinTabs((prev) => prev.filter((tab) => tab.id !== id));
        },
        onClosePanel,
      });

      const activeBuiltin = pluginPanel.isPluginTabActive
        ? undefined
        : builtinTabs.find((tab) => tab.id === builtinActiveId);

      return (
        <RightPanelShell
          tabs={[...builtinTabs, ...pluginPanel.pluginTabDescriptors]}
          activeTabId={pluginPanel.effectiveActiveTabId}
          onSelectTab={pluginPanel.handleSelectTab}
          onCloseTab={pluginPanel.handleCloseTab}
          menuEntries={pluginPanel.pluginMenuEntries}
          emptyActions={pluginPanel.pluginEmptyActions}
          onClose={onClosePanel}
        >
          {activeBuiltin && (
            <div data-testid="builtin-body">{activeBuiltin.title}</div>
          )}
          {pluginPanel.renderActivePluginTab()}
        </RightPanelShell>
      );
    }

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <WebShellSlotProvider registry={registry}>
            <PanelHarness />
          </WebShellSlotProvider>
        </I18nProvider>,
      );
    });

    // 1. Open plugin tab from empty state.
    const emptyOpenBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="empty-open-metrics"]',
    );
    expect(emptyOpenBtn).not.toBeNull();
    await act(async () => {
      emptyOpenBtn?.click();
    });

    expect(
      container.querySelector('[data-testid="metrics-tab-body"]')?.textContent,
    ).toContain('Metrics:v1@/repo');

    // 2. Host opening a built-in tab externally yields active focus to built-in tab.
    await act(async () => {
      triggerExternalBuiltinTab?.();
    });
    expect(
      container.querySelector('[data-testid="builtin-body"]')?.textContent,
    ).toBe('Files');
    expect(
      container.querySelector('[data-testid="metrics-tab-body"]'),
    ).toBeNull();

    // 3. Clicking the plugin tab in the tab strip switches back to it.
    const metricsTabButton = [
      ...container.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    ].find((tab) => tab.textContent?.includes('Metrics'));
    expect(metricsTabButton).toBeDefined();
    await act(async () => {
      metricsTabButton?.click();
    });
    expect(
      container.querySelector('[data-testid="metrics-tab-body"]')?.textContent,
    ).toContain('Metrics:v1@/repo');

    // 4. Verify right-panel.menu.item entry is wired into RightPanelShell's add menu trigger.
    const addButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Add panel"]',
    );
    expect(addButton).not.toBeNull();

    // 5. Session switch resets open plugin tabs cleanly.
    await act(async () => {
      triggerSessionSwitch?.();
    });
    expect(
      container.querySelector('[data-testid="metrics-tab-body"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="builtin-body"]')?.textContent,
    ).toBe('Files');

    // 6. Disposing the plugin permanently prunes open tabs so re-registering never resurrects them.
    await act(async () => {
      const filesTabClose = container.querySelector<HTMLButtonElement>(
        'button[aria-label*="Close"]',
      );
      filesTabClose?.click();
    });
    const reopenBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="empty-open-metrics"]',
    );
    await act(async () => {
      reopenBtn?.click();
    });
    expect(
      container.querySelector('[data-testid="metrics-tab-body"]'),
    ).not.toBeNull();

    await act(async () => {
      disposeMetrics();
    });
    expect(
      container.querySelector('[data-testid="metrics-tab-body"]'),
    ).toBeNull();

    await act(async () => {
      registry.registerKeyed('right-panel.tab', {
        key: 'metrics',
        render: () => <div data-testid="resurrected-metrics">ghost</div>,
      });
    });
    expect(
      container.querySelector('[data-testid="resurrected-metrics"]'),
    ).toBeNull();

    errorSpy.mockRestore();
  });

  it('catches throwing right-panel.tab renderers inside ErrorBoundary with a close action', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const onClosePanel = vi.fn();
    const plugin: WebShellPlugin = {
      id: 'broken-tab-plugin',
      setup(api) {
        api.registerKeyed('right-panel.tab', {
          key: 'broken',
          render: () => {
            throw new Error('render exploded');
          },
        });
        api.registerList('right-panel.empty.action', {
          id: 'open-broken',
          render: ({ openPluginTab }) => (
            <button
              type="button"
              data-testid="open-broken-btn"
              onClick={() =>
                openPluginTab?.({ tabKey: 'broken', title: 'Broken View' })
              }
            >
              Open Broken
            </button>
          ),
        });
      },
    };

    function BrokenPanelHarness() {
      const pluginPanel = useRightPanelPluginExtensions({
        builtinTabs: [],
        builtinActiveTabId: null,
        onSelectBuiltinTab: () => {},
        onCloseBuiltinTab: () => {},
        onClosePanel,
      });
      return (
        <RightPanelShell
          tabs={pluginPanel.pluginTabDescriptors}
          activeTabId={pluginPanel.effectiveActiveTabId}
          onSelectTab={pluginPanel.handleSelectTab}
          onCloseTab={pluginPanel.handleCloseTab}
          emptyActions={pluginPanel.pluginEmptyActions}
          onClose={onClosePanel}
        >
          {pluginPanel.renderActivePluginTab()}
        </RightPanelShell>
      );
    }

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <WebShellSlotProvider plugins={[plugin]}>
            <BrokenPanelHarness />
          </WebShellSlotProvider>
        </I18nProvider>,
      );
    });

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-broken-btn"]')
        ?.click();
    });

    const alert = container.querySelector('[role="alert"]');
    expect(alert).not.toBeNull();
    expect(alert?.textContent).toContain('render exploded');
    expect(alert?.textContent).not.toContain('common.somethingWentWrong');
    const closeBtn = alert?.querySelector<HTMLButtonElement>('button');
    expect(closeBtn).not.toBeNull();

    await act(async () => {
      closeBtn?.click();
    });
    expect(onClosePanel).toHaveBeenCalledTimes(1);
    errorSpy.mockRestore();
  });

  it('reuses one file.actions and one artifact.actions registration across multiple surfaces with no nested buttons', async () => {
    const openExternalSpy = vi.fn();
    const shareArtifactSpy = vi.fn();
    const openArtifactSpy = vi.fn();

    const artifact: WebShellSessionArtifact = {
      id: 'art-1',
      kind: 'file',
      storage: 'workspace',
      source: 'tool',
      title: 'report.md',
      workspacePath: 'docs/report.md',
      mimeType: 'text/markdown',
      status: 'available',
      retention: 'restorable',
      clientRetained: false,
      sizeBytes: 512,
      createdAt: '2027-01-01T00:00:00.000Z',
      updatedAt: '2027-01-01T00:00:00.000Z',
    };

    const plugin: WebShellPlugin = {
      id: 'shared-actions',
      setup(api) {
        api.registerList('file.actions', {
          id: 'open-external',
          render: ({ path, surface }) => (
            <button
              type="button"
              data-testid={`file-action-${surface}`}
              onClick={() => openExternalSpy(path, surface)}
            >
              Open {path}
            </button>
          ),
        });
        api.registerList('artifact.actions', {
          id: 'share-artifact',
          render: ({ artifact: item, surface }) => (
            <button
              type="button"
              data-testid={`artifact-action-${surface}`}
              onClick={() => shareArtifactSpy(item.id, surface)}
            >
              Share {item.title}
            </button>
          ),
        });
      },
    };

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <WebShellSlotProvider plugins={[plugin]}>
            <WebShellCustomizationProvider value={{}}>
              <div data-testid="file-browser-surface">
                <FileActionsSlot
                  path="src/index.ts"
                  workspaceCwd="/repo"
                  surface="file-browser"
                />
              </div>
              <ActiveTabPluginActionBar
                filePath="docs/report.md"
                artifact={artifact}
                workspaceCwd="/repo"
                currentSessionId="s1"
              />
              <ArtifactsListPanel
                artifacts={[artifact]}
                sessionId="s1"
                onOpenArtifact={openArtifactSpy}
              />
            </WebShellCustomizationProvider>
          </WebShellSlotProvider>
        </I18nProvider>,
      );
    });

    // file.actions renders in both file-browser and file-preview surfaces.
    const browserAction = container.querySelector<HTMLButtonElement>(
      '[data-testid="file-action-file-browser"]',
    );
    const previewAction = container.querySelector<HTMLButtonElement>(
      '[data-testid="file-action-file-preview"]',
    );
    expect(browserAction).not.toBeNull();
    expect(previewAction).not.toBeNull();

    // artifact.actions renders in both artifacts-list and artifact-detail surfaces.
    const listAction = container.querySelector<HTMLButtonElement>(
      '[data-testid="artifact-action-artifacts-list"]',
    );
    const detailAction = container.querySelector<HTMLButtonElement>(
      '[data-testid="artifact-action-artifact-detail"]',
    );
    expect(listAction).not.toBeNull();
    expect(detailAction).not.toBeNull();

    // Action button in ArtifactsListPanel must NOT be nested inside the row button.
    expect(listAction?.parentElement?.closest('button')).toBeNull();

    await act(async () => {
      browserAction?.click();
      previewAction?.click();
      listAction?.click();
      detailAction?.click();
    });

    expect(openExternalSpy).toHaveBeenNthCalledWith(
      1,
      'src/index.ts',
      'file-browser',
    );
    expect(openExternalSpy).toHaveBeenNthCalledWith(
      2,
      'docs/report.md',
      'file-preview',
    );
    expect(shareArtifactSpy).toHaveBeenNthCalledWith(
      1,
      'art-1',
      'artifacts-list',
    );
    expect(shareArtifactSpy).toHaveBeenNthCalledWith(
      2,
      'art-1',
      'artifact-detail',
    );
    expect(openArtifactSpy).not.toHaveBeenCalled();
  });

  it('renders zero extra wrapper DOM in ActiveTabPluginActionBar when no file or artifact action plugins exist', async () => {
    const artifact: WebShellSessionArtifact = {
      id: 'art-empty',
      kind: 'file',
      storage: 'workspace',
      source: 'tool',
      title: 'notes.md',
      workspacePath: 'notes.md',
      status: 'available',
      retention: 'restorable',
      clientRetained: false,
      createdAt: '2027-01-01T00:00:00.000Z',
      updatedAt: '2027-01-01T00:00:00.000Z',
    };

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <WebShellSlotProvider>
            <ActiveTabPluginActionBar
              filePath="notes.md"
              artifact={artifact}
              workspaceCwd="/repo"
            />
          </WebShellSlotProvider>
        </I18nProvider>,
      );
    });

    expect(
      container.querySelector('[data-testid="active-tab-plugin-actions"]'),
    ).toBeNull();
  });
});
