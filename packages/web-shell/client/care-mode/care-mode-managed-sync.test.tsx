// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ManagedAgentProvider } from '../components/managed/managed-agent-provider.js';
import {
  CARE_MODE_ATTRIBUTE,
  CARE_MODE_STORAGE_KEY,
  writeCareMode,
} from './care-mode.js';

vi.mock('../components/managed/ManagedSessionsPage', () => ({
  ManagedSessionsPage: ({
    renderNavigation,
  }: {
    renderNavigation?: (navigation: ReactNode) => ReactNode;
  }) => (
    <div>
      managed-page
      {renderNavigation ? renderNavigation(<nav>host nav</nav>) : null}
    </div>
  ),
}));

import { ManagedAgentWebShell } from '../ManagedAgentWebShell.js';

describe('ManagedAgentWebShell Care Mode root and portal synchronization', () => {
  let host: HTMLDivElement;
  let navigationTarget: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    window.localStorage.removeItem(CARE_MODE_STORAGE_KEY);
    host = document.createElement('div');
    navigationTarget = document.createElement('div');
    document.body.append(host, navigationTarget);
  });

  afterEach(() => {
    act(() => {
      root?.unmount();
    });
    root = null;
    host.remove();
    navigationTarget.remove();
    window.localStorage.removeItem(CARE_MODE_STORAGE_KEY);
  });

  it('syncs data-web-shell-care-mode across root and host navigation portal-root on storage toggle and cleanup', () => {
    const provider = {
      storageKey: 'care-mode-managed',
    } as ManagedAgentProvider;
    root = createRoot(host);
    act(() => {
      root!.render(
        <ManagedAgentWebShell
          managedAgentProvider={provider}
          navigationTarget={navigationTarget}
          language="zh-CN"
        />,
      );
    });

    const shellRoot = host.querySelector('[data-web-shell-root]');
    const slot = navigationTarget.querySelector('[data-web-shell-portal-root]');
    expect(shellRoot?.hasAttribute(CARE_MODE_ATTRIBUTE)).toBe(false);
    expect(slot?.hasAttribute(CARE_MODE_ATTRIBUTE)).toBe(false);

    act(() => {
      writeCareMode(true);
    });
    expect(shellRoot?.getAttribute(CARE_MODE_ATTRIBUTE)).toBe('true');
    expect(slot?.getAttribute(CARE_MODE_ATTRIBUTE)).toBe('true');

    act(() => {
      writeCareMode(false);
    });
    expect(shellRoot?.hasAttribute(CARE_MODE_ATTRIBUTE)).toBe(false);
    expect(slot?.hasAttribute(CARE_MODE_ATTRIBUTE)).toBe(false);
  });

  it('honors explicit careMode prop override on ManagedAgentWebShell', () => {
    const provider = {
      storageKey: 'care-mode-override',
    } as ManagedAgentProvider;
    root = createRoot(host);
    act(() => {
      root!.render(
        <ManagedAgentWebShell
          managedAgentProvider={provider}
          navigationTarget={navigationTarget}
          careMode={true}
        />,
      );
    });

    const shellRoot = host.querySelector('[data-web-shell-root]');
    const slot = navigationTarget.querySelector('[data-web-shell-portal-root]');
    expect(shellRoot?.getAttribute(CARE_MODE_ATTRIBUTE)).toBe('true');
    expect(slot?.getAttribute(CARE_MODE_ATTRIBUTE)).toBe('true');
  });
});
