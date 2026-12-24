// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ManagedAgentWebShellProps } from './ManagedAgentWebShell';
import { MANAGED_LOCAL_RESTART_UNREACHABLE_CAP_MS } from './components/sidebar/UpdateControl';
import { ManagedStandaloneApp } from './ManagedStandaloneApp';

const capture = vi.hoisted(() => ({
  updateControlProps: [] as Array<Record<string, unknown>>,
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
  return {
    ...actual,
    UpdateControl: (props: Record<string, unknown>) => {
      capture.updateControlProps.push(props);
      return null;
    },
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
});
