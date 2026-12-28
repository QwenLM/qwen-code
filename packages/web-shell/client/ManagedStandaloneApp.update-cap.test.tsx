// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ManagedAgentWebShellProps } from './ManagedAgentWebShell';
import { MANAGED_LOCAL_RESTART_UNREACHABLE_CAP_MS } from './components/sidebar/UpdateControl';
import { ManagedStandaloneApp } from './ManagedStandaloneApp';

const capture = vi.hoisted(() => ({
  updateControlProps: [] as Array<Record<string, unknown>>,
  emitError: false,
}));

vi.mock('./ManagedAgentWebShell', async () => {
  const { useContext } = await import('react');
  const { ManagedLocalUpdateContext } = await import(
    './components/managed/ManagedStandaloneSidebar'
  );
  const { I18nProvider } = await import('./i18n');
  function Probe() {
    const renderLocalUpdate = useContext(ManagedLocalUpdateContext);
    return (
      <I18nProvider language="en">
        <button type="button" data-web-shell-sidebar-collapse>
          Collapse
        </button>
        {renderLocalUpdate?.({ collapsed: false })}
      </I18nProvider>
    );
  }
  return {
    ManagedAgentWebShell: (_props: ManagedAgentWebShellProps) => <Probe />,
  };
});

vi.mock('./components/sidebar/UpdateControl', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./components/sidebar/UpdateControl')>();
  const { useState } = await import('react');
  function MockUpdateControl(props: Record<string, unknown>) {
    capture.updateControlProps.push(props);
    const [collapsedToNull, setCollapsedToNull] = useState(false);
    if (!capture.emitError || collapsedToNull) return null;
    return (
      <button
        type="button"
        data-testid="mock-update-error-trigger"
        onClick={() => {
          setCollapsedToNull(true);
          (props['onError'] as (error: unknown, fallback: string) => void)(
            new Error('mocked update error'),
            'failed',
          );
        }}
      >
        Emit
      </button>
    );
  }
  return {
    ...actual,
    UpdateControl: MockUpdateControl,
  };
});

const BOOT = {
  mode: 'managed',
  managedOnly: true,
  productScope: 'local:test',
  agentId: 'qwen-code',
  enableWorkspaceBinding: true,
  modelPresets: [],
  localOpsAvailable: false,
  localUpdateAvailable: true,
};

describe('ManagedStandaloneApp update cap wiring', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    capture.updateControlProps.length = 0;
    capture.emitError = false;
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
    vi.unstubAllGlobals();
  });

  it('passes the 180s restart-unreachable cap to the standalone UpdateControl slot', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) => {
        if (input.endsWith('/managed/boot')) {
          return Response.json(BOOT);
        }
        throw new Error(`Unexpected fetch: ${input}`);
      }),
    );

    await act(async () => {
      root.render(
        <ManagedStandaloneApp daemonToken="secret">
          {() => null}
        </ManagedStandaloneApp>,
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(capture.updateControlProps).toHaveLength(1);
    expect(capture.updateControlProps[0]?.['restartUnreachableCapMs']).toBe(
      MANAGED_LOCAL_RESTART_UNREACHABLE_CAP_MS,
    );
  });

  it('moves focus to the stable sidebar collapse button when no update control is mounted', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) => {
        if (input.endsWith('/managed/boot')) {
          return Response.json(BOOT);
        }
        throw new Error(`Unexpected fetch: ${input}`);
      }),
    );
    capture.emitError = true;

    await act(async () => {
      root.render(
        <ManagedStandaloneApp daemonToken="secret">
          {() => null}
        </ManagedStandaloneApp>,
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const trigger = host.querySelector<HTMLButtonElement>(
      '[data-testid="mock-update-error-trigger"]',
    );
    expect(trigger).not.toBeNull();
    await act(async () => {
      trigger!.click();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const alert = host.querySelector('[data-managed-local-update-error]');
    expect(alert).not.toBeNull();
    expect(host.querySelector('[data-web-shell-update]')).toBeNull();

    const dismissBtn = host.querySelector<HTMLButtonElement>(
      '[data-managed-local-update-error] button',
    );
    expect(dismissBtn).not.toBeNull();
    await act(async () => {
      dismissBtn!.click();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(host.querySelector('[data-managed-local-update-error]')).toBeNull();
    expect(document.activeElement).toBe(
      host.querySelector('[data-web-shell-sidebar-collapse]'),
    );
  });
});
