// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ACPToolCall } from '../adapters/types';
import { BrandProvider } from '../brandContext';
import { ToolGroup } from '../components/messages/ToolGroup';
import { RightPanelShell } from '../components/right-panel/RightPanelShell';
import { WebShellTranscript } from '../components/WebShellTranscript';
import { WebShellCustomizationProvider } from '../customization';
import { I18nProvider } from '../i18n';
import {
  ComposerToolbarEndSlot,
  ComposerToolbarRightSlot,
  ComposerToolbarStartSlot,
  useComposerToolbarSlots,
} from './ComposerSlots';
import { useRightPanelEmptyActionSlots } from './RightPanelSlots';
import {
  createWebShellSlotRegistry,
  type WebShellPlugin,
} from './slot-registry';
import { WebShellSlotProvider } from './WebShellSlotProvider';
import {
  useWelcomeSlots,
  WelcomeFooterSlot,
  WelcomeHeaderSlot,
} from './WelcomeSlots';

describe('Web Shell plugin slots integration', () => {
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

  it('wires tool.view, tool.header.extra, and tool.annotation into ToolGroup with fallback safety', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const tools: ACPToolCall[] = [
      {
        callId: 't1',
        toolName: 'mcp__analytics__chart',
        status: 'completed',
        title: 'Run chart',
      },
      {
        callId: 't2',
        toolName: 'mcp__audit__check',
        status: 'completed',
        title: 'Run audit',
      },
      {
        callId: 't3',
        toolName: 'broken_custom_tool',
        status: 'completed',
        title: 'Fallback row',
      },
    ];

    const plugin: WebShellPlugin = {
      id: 'tool-enhancements',
      setup(api) {
        api.registerKeyed('tool.view', {
          key: 'mcp__analytics__chart',
          render: ({ tool, renderDefault }) => (
            <div data-testid="custom-chart-view">
              Chart for {tool.callId}
              <div data-testid="wrapped-default">{renderDefault()}</div>
            </div>
          ),
        });
        api.registerKeyed('tool.view', {
          key: 'broken_custom_tool',
          render: () => {
            throw new Error('custom view failed');
          },
        });
        api.registerChain('tool.header.extra', {
          id: 'audit-header',
          priority: 10,
          match: (info) => info.tool.toolName === 'mcp__audit__check',
          render: () => (
            <span data-testid="chain-header-extra">audited-extra</span>
          ),
        });
        api.registerList('tool.annotation', {
          id: 'first-note',
          order: 1,
          render: ({ tool }) => (
            <span data-testid={`ann-1-${tool.callId}`}>[ok]</span>
          ),
        });
        api.registerList('tool.annotation', {
          id: 'second-note',
          order: 2,
          render: ({ tool }) => (
            <span data-testid={`ann-2-${tool.callId}`}>[verified]</span>
          ),
        });
      },
    };

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <WebShellSlotProvider plugins={[plugin]}>
            <WebShellCustomizationProvider value={{}}>
              <ToolGroup tools={tools} />
            </WebShellCustomizationProvider>
          </WebShellSlotProvider>
        </I18nProvider>,
      );
    });

    // Click the collapsed multi-tool group summary to expand its rows.
    const summaryButton = container.querySelector<HTMLButtonElement>('button');
    if (summaryButton) {
      await act(async () => {
        summaryButton.click();
      });
    }

    expect(
      container.querySelector('[data-testid="custom-chart-view"]')?.textContent,
    ).toContain('Chart for t1');
    expect(
      container.querySelector('[data-testid="chain-header-extra"]')
        ?.textContent,
    ).toBe('audited-extra');
    expect(
      container.querySelector('[data-testid="ann-1-t2"]')?.textContent,
    ).toBe('[ok]');
    expect(
      container.querySelector('[data-testid="ann-2-t2"]')?.textContent,
    ).toBe('[verified]');
    // Throwing `tool.view` for t3 must degrade cleanly to the default row.
    expect(
      container.querySelector('[data-transcript-tool-call-id="t3"]'),
    ).not.toBeNull();
    // Unmatched tool t3 must keep its default header rather than inheriting the audit chain entry.
    expect(
      container.querySelector('[data-transcript-tool-call-id="t3"]')
        ?.textContent,
    ).not.toContain('audited-extra');

    errorSpy.mockRestore();
  });

  it('composes multiple assistant.turn.footer plugins alongside legacy renderAssistantTurnFooter in WebShellTranscript', async () => {
    const blocks = [
      {
        id: 'u1',
        kind: 'user' as const,
        text: 'Summarize the build',
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
        clientReceivedAt: 1_700_000_000_000,
      },
      {
        id: 'a1',
        kind: 'assistant' as const,
        text: 'Build passed.',
        createdAt: 1_700_000_001_000,
        updatedAt: 1_700_000_001_000,
        clientReceivedAt: 1_700_000_001_000,
      },
    ];
    const pluginA: WebShellPlugin = {
      id: 'footer-a',
      setup(api) {
        api.registerList('assistant.turn.footer', {
          id: 'a',
          order: 1,
          render: ({ turnId }) => (
            <span data-testid="slot-footer-a">A:{turnId}</span>
          ),
        });
      },
    };
    const pluginB: WebShellPlugin = {
      id: 'footer-b',
      setup(api) {
        api.registerList('assistant.turn.footer', {
          id: 'b',
          order: 2,
          render: ({ turnId }) => (
            <span data-testid="slot-footer-b">B:{turnId}</span>
          ),
        });
      },
    };

    await act(async () => {
      root.render(
        <WebShellTranscript
          blocks={blocks}
          language="en"
          plugins={[pluginA, pluginB]}
          renderAssistantTurnFooter={({ turnId }) => (
            <span data-testid="legacy-footer">L:{turnId}</span>
          )}
        />,
      );
    });

    expect(
      container.querySelector('[data-testid="legacy-footer"]')?.textContent,
    ).toBe('L:u1');
    expect(
      container.querySelector('[data-testid="slot-footer-a"]')?.textContent,
    ).toBe('A:u1');
    expect(
      container.querySelector('[data-testid="slot-footer-b"]')?.textContent,
    ).toBe('B:u1');
  });

  it('composes composer.toolbar.start/end/right slots with legacy renderers and tracks layout signature', async () => {
    const registry = createWebShellSlotRegistry();
    const info = {
      disabled: false,
      isRunning: false,
      currentMode: 'default',
      currentModel: 'qwen',
      sessionName: 'demo',
    };
    const LegacyStart = () => <button type="button">legacy-start</button>;

    function ToolbarHost() {
      const presence = useComposerToolbarSlots();
      return (
        <div
          data-testid="toolbar"
          data-has-start={String(presence.hasStart)}
          data-has-end={String(presence.hasEnd)}
          data-has-right={String(presence.hasRight)}
          data-sig={presence.layoutSignature}
        >
          <ComposerToolbarStartSlot legacy={LegacyStart} info={info} />
          <ComposerToolbarEndSlot info={info} />
          <ComposerToolbarRightSlot info={info} />
        </div>
      );
    }

    await act(async () => {
      root.render(
        <WebShellSlotProvider registry={registry}>
          <ToolbarHost />
        </WebShellSlotProvider>,
      );
    });

    const el = container.querySelector('[data-testid="toolbar"]')!;
    expect(el.getAttribute('data-has-start')).toBe('false');
    expect(el.textContent).toBe('legacy-start');

    await act(async () => {
      registry.registerList('composer.toolbar.start', {
        id: 's1',
        render: () => <button type="button">plugin-start</button>,
      });
      registry.registerList('composer.toolbar.end', {
        id: 'e1',
        render: () => <button type="button">plugin-end</button>,
      });
      registry.registerList('composer.toolbar.right', {
        id: 'r1',
        render: () => <button type="button">plugin-right</button>,
      });
    });

    expect(el.getAttribute('data-has-start')).toBe('true');
    expect(el.getAttribute('data-has-end')).toBe('true');
    expect(el.getAttribute('data-has-right')).toBe('true');
    expect(el.getAttribute('data-sig')).toBe('s1|e1|r1');
    expect(el.textContent).toBe(
      'legacy-startplugin-startplugin-endplugin-right',
    );
  });

  it('supports welcome.header / welcome.footer single slots and preserves undefined welcomeFooter when empty', async () => {
    const registry = createWebShellSlotRegistry();
    const welcomeProps = {
      version: '0.36.0',
      cwd: '/workspace',
      currentModel: 'qwen',
      currentMode: 'default',
    };

    function WelcomeHost() {
      const result = useWelcomeSlots(registry, welcomeProps);
      return (
        <div
          data-testid="welcome-host"
          data-has-footer={String(result.welcomeFooter !== undefined)}
          data-custom-header={String(result.hasCustomWelcomeHeader)}
        >
          <WelcomeHeaderSlot props={welcomeProps} />
          <WelcomeFooterSlot props={welcomeProps} />
        </div>
      );
    }

    await act(async () => {
      root.render(
        <BrandProvider value={{ name: 'Qwen' }}>
          <I18nProvider language="en">
            <WebShellSlotProvider registry={registry}>
              <WelcomeHost />
            </WebShellSlotProvider>
          </I18nProvider>
        </BrandProvider>,
      );
    });

    const host = container.querySelector('[data-testid="welcome-host"]')!;
    expect(host.getAttribute('data-has-footer')).toBe('false');
    expect(host.getAttribute('data-custom-header')).toBe('false');
    expect(container.querySelector('[data-welcome-header]')).not.toBeNull();

    await act(async () => {
      registry.registerSingle('welcome.header', {
        id: 'custom-h',
        render: ({ cwd }) => <h1 data-testid="plugin-welcome-h">Hi {cwd}</h1>,
      });
      registry.registerSingle('welcome.footer', {
        id: 'custom-f',
        render: () => <div data-testid="plugin-welcome-f">Footer note</div>,
      });
    });

    expect(host.getAttribute('data-has-footer')).toBe('true');
    expect(host.getAttribute('data-custom-header')).toBe('true');
    expect(
      container.querySelector('[data-testid="plugin-welcome-h"]')?.textContent,
    ).toBe('Hi /workspace');
    expect(
      container.querySelector('[data-testid="plugin-welcome-f"]')?.textContent,
    ).toBe('Footer note');
  });

  it('appends isolated right-panel.empty.action slots into RightPanelShell', async () => {
    const onClose = vi.fn();
    const plugin: WebShellPlugin = {
      id: 'right-panel-plugin',
      setup(api) {
        api.registerList('right-panel.empty.action', {
          id: 'open-metrics',
          render: ({ workspaceCwd, close }) => (
            <button
              type="button"
              data-testid="plugin-empty-action"
              onClick={close}
            >
              Metrics for {workspaceCwd}
            </button>
          ),
        });
      },
    };

    function PanelHost() {
      const slotActions = useRightPanelEmptyActionSlots({
        workspaceCwd: '/repo',
        currentSessionId: 's1',
        close: onClose,
      });
      return (
        <RightPanelShell
          tabs={[]}
          activeTabId={null}
          onSelectTab={() => {}}
          onCloseTab={() => {}}
          onClose={onClose}
          emptyActions={[
            {
              key: 'builtin',
              icon: <span />,
              title: 'Files',
              hint: 'Browse files',
              onSelect: () => {},
            },
            ...slotActions,
          ]}
        />
      );
    }

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <WebShellSlotProvider plugins={[plugin]}>
            <PanelHost />
          </WebShellSlotProvider>
        </I18nProvider>,
      );
    });

    const btn = container.querySelector<HTMLButtonElement>(
      '[data-testid="plugin-empty-action"]',
    );
    expect(btn?.textContent).toBe('Metrics for /repo');
    await act(async () => {
      btn?.click();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
