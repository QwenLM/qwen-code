// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createWebShellSlotRegistry,
  type WebShellPlugin,
} from './slot-registry';
import {
  SlotEntryBoundary,
  useListSlotEntries,
  useSingleSlotEntry,
  WebShellSlotProvider,
} from './WebShellSlotProvider';

describe('WebShellSlotProvider', () => {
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

  function ListProbe() {
    const entries = useListSlotEntries('tool.annotation');
    return (
      <div data-testid="probe">
        {entries.map((entry) => (
          <SlotEntryBoundary
            key={entry.id}
            slotName="tool.annotation"
            entryId={entry.id}
            render={entry.render}
            slotProps={{
              tool: { callId: 'c1', toolName: 'demo', status: 'completed' },
              kind: 'other',
            }}
          />
        ))}
      </div>
    );
  }

  function SingleProbe() {
    const entry = useSingleSlotEntry('welcome.header');
    if (!entry) return <div data-testid="single">default</div>;
    return (
      <div data-testid="single">
        <SlotEntryBoundary
          slotName="welcome.header"
          entryId={entry.id}
          render={entry.render}
          slotProps={{
            version: '1.0',
            cwd: '/repo',
            currentModel: 'qwen',
            currentMode: 'default',
          }}
          fallback={<span data-testid="fallback">fallback-header</span>}
        />
      </div>
    );
  }

  it('survives React StrictMode mount/cleanup/remount and cleans up on real unmount', async () => {
    const setupSpy = vi.fn();
    const cleanupSpy = vi.fn();
    const plugin: WebShellPlugin = {
      id: 'strict-plugin',
      setup(api) {
        setupSpy();
        api.registerList('tool.annotation', {
          id: 'badge',
          render: () => <span data-testid="strict-badge">strict-ok</span>,
        });
        return cleanupSpy;
      },
    };

    await act(async () => {
      root.render(
        <StrictMode>
          <WebShellSlotProvider plugins={[plugin]}>
            <ListProbe />
          </WebShellSlotProvider>
        </StrictMode>,
      );
    });

    expect(
      container.querySelector('[data-testid="strict-badge"]')?.textContent,
    ).toBe('strict-ok');

    await act(async () => {
      root.unmount();
    });
    // Recreate root for afterEach cleanup.
    root = createRoot(container);
    expect(cleanupSpy.mock.calls.length).toBeGreaterThanOrEqual(1);
    expect(setupSpy.mock.calls.length).toBe(cleanupSpy.mock.calls.length);
  });

  it('does not re-run plugin setup when parent re-renders with a fresh inline plugins array containing identical items', async () => {
    const setupSpy = vi.fn();
    const cleanupSpy = vi.fn();
    const stablePlugin: WebShellPlugin = {
      id: 'inline-array-plugin',
      setup(api) {
        setupSpy();
        api.registerList('tool.annotation', {
          id: 'stable',
          render: () => <span data-testid="stable-badge">v1</span>,
        });
        return cleanupSpy;
      },
    };

    await act(async () => {
      root.render(
        <WebShellSlotProvider plugins={[stablePlugin]}>
          <ListProbe />
        </WebShellSlotProvider>,
      );
    });
    expect(setupSpy).toHaveBeenCalledTimes(1);
    expect(cleanupSpy).toHaveBeenCalledTimes(0);

    await act(async () => {
      root.render(
        <WebShellSlotProvider plugins={[stablePlugin]}>
          <ListProbe />
        </WebShellSlotProvider>,
      );
    });
    expect(setupSpy).toHaveBeenCalledTimes(1);
    expect(cleanupSpy).toHaveBeenCalledTimes(0);
    expect(
      container.querySelector('[data-testid="stable-badge"]')?.textContent,
    ).toBe('v1');
  });

  it('reacts to live imperative registry mutations and passes through ancestor registries', async () => {
    const registry = createWebShellSlotRegistry();

    await act(async () => {
      root.render(
        <WebShellSlotProvider registry={registry}>
          <WebShellSlotProvider>
            <ListProbe />
          </WebShellSlotProvider>
        </WebShellSlotProvider>,
      );
    });

    expect(container.querySelector('[data-testid="probe"]')?.textContent).toBe(
      '',
    );

    let dispose: (() => void) | undefined;
    await act(async () => {
      dispose = registry.registerList('tool.annotation', {
        id: 'live',
        render: () => <span>live-entry</span>,
      });
    });

    expect(container.querySelector('[data-testid="probe"]')?.textContent).toBe(
      'live-entry',
    );

    await act(async () => {
      dispose?.();
    });

    expect(container.querySelector('[data-testid="probe"]')?.textContent).toBe(
      '',
    );
  });

  it('mounts declarative plugins onto an external registry and disposes only provider-owned plugins', async () => {
    const registry = createWebShellSlotRegistry();
    registry.registerList('tool.annotation', {
      id: 'host-owned',
      order: 1,
      render: () => <span>[host]</span>,
    });
    const extraPlugin: WebShellPlugin = {
      id: 'extra',
      setup(api) {
        api.registerList('tool.annotation', {
          id: 'plugin-owned',
          order: 2,
          render: () => <span>[plugin]</span>,
        });
      },
    };

    await act(async () => {
      root.render(
        <WebShellSlotProvider registry={registry} plugins={[extraPlugin]}>
          <ListProbe />
        </WebShellSlotProvider>,
      );
    });

    expect(container.querySelector('[data-testid="probe"]')?.textContent).toBe(
      '[host][plugin]',
    );

    await act(async () => {
      root.render(
        <WebShellSlotProvider registry={registry}>
          <ListProbe />
        </WebShellSlotProvider>,
      );
    });

    expect(container.querySelector('[data-testid="probe"]')?.textContent).toBe(
      '[host]',
    );
    expect(registry.hasPlugin('extra')).toBe(false);
  });

  it('isolates faulty plugin setup and render errors behind ErrorBoundary without breaking siblings', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const brokenSetupPlugin: WebShellPlugin = {
      id: 'broken-setup',
      setup() {
        throw new Error('setup crash');
      },
    };
    const throwingRenderPlugin: WebShellPlugin = {
      id: 'throwing-render',
      setup(api) {
        api.registerList('tool.annotation', {
          id: 'bad-badge',
          order: 1,
          render: () => {
            throw new Error('sync render boom');
          },
        });
        api.registerSingle('welcome.header', {
          id: 'bad-welcome',
          render: () => {
            throw new Error('welcome boom');
          },
        });
      },
    };
    const healthyPlugin: WebShellPlugin = {
      id: 'healthy',
      setup(api) {
        api.registerList('tool.annotation', {
          id: 'good-badge',
          order: 2,
          render: () => <span data-testid="good-badge">healthy-ok</span>,
        });
      },
    };

    await act(async () => {
      root.render(
        <WebShellSlotProvider
          plugins={[brokenSetupPlugin, throwingRenderPlugin, healthyPlugin]}
        >
          <ListProbe />
          <SingleProbe />
        </WebShellSlotProvider>,
      );
    });

    expect(
      container.querySelector('[data-testid="good-badge"]')?.textContent,
    ).toBe('healthy-ok');
    expect(
      container.querySelector('[data-testid="fallback"]')?.textContent,
    ).toBe('fallback-header');

    errorSpy.mockRestore();
  });
});
