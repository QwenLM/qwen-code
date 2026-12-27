/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act, type ComponentProps, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import {
  DaemonStatusWorkspaceDiagnosticsSwitch,
  resolveDiagnosticsWorkspaceId,
} from './DaemonStatusAcpDiagnostics';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const workspaces = [
  {
    id: 'ws-main',
    cwd: '/srv/projects/primary-repo',
    displayName: 'primary-repo',
    primary: true,
    trusted: true,
  },
  {
    id: 'ws-sec',
    cwd: '/srv/projects/secondary-repo',
    displayName: 'secondary-repo',
    primary: false,
    trusted: true,
  },
  {
    id: 'ws-untrusted',
    cwd: '/srv/projects/untrusted-sandbox',
    primary: false,
    trusted: false,
  },
];

describe('DaemonStatusWorkspaceDiagnosticsSwitch', () => {
  let container: HTMLDivElement;
  let root: Root;

  function render(node: ReactNode) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root.render(<I18nProvider language="en">{node}</I18nProvider>);
    });
  }

  function mount(
    props: Partial<
      ComponentProps<typeof DaemonStatusWorkspaceDiagnosticsSwitch>
    > = {},
  ) {
    const onSelectWorkspace = vi.fn();
    render(
      <DaemonStatusWorkspaceDiagnosticsSwitch
        workspaces={workspaces}
        selectedWorkspaceId={undefined}
        onSelectWorkspace={onSelectWorkspace}
        loading={false}
        error={undefined}
        workspaceTarget={undefined}
        fullLoaded
        {...props}
      />,
    );
    return { onSelectWorkspace };
  }

  afterEach(() => {
    act(() => root?.unmount());
    container?.remove();
  });

  it('defaults to the primary workspace without a selector value and disables untrusted workspaces', () => {
    const { onSelectWorkspace } = mount();
    const select = container.querySelector<HTMLSelectElement>(
      '[data-daemon-workspace-diagnostics-select]',
    );
    expect(select).not.toBeNull();
    expect(select!.value).toBe('');
    const options = Array.from(select!.options);
    expect(options.map((option) => option.value)).toEqual([
      '',
      'ws-sec',
      'ws-untrusted',
    ]);
    expect(options[0]!.textContent).toContain('primary-repo');
    expect(options[0]!.textContent).toContain('Primary');
    expect(options[2]!.disabled).toBe(true);
    expect(options[2]!.textContent).toContain('Untrusted');

    act(() => {
      select!.value = 'ws-sec';
      select!.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(onSelectWorkspace).toHaveBeenCalledWith('ws-sec');

    act(() => {
      select!.value = '';
      select!.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(onSelectWorkspace).toHaveBeenLastCalledWith(undefined);
  });

  it('shows the selected target workspace path and loading state while switching', () => {
    mount({
      selectedWorkspaceId: 'ws-sec',
      loading: true,
      workspaceTarget: {
        id: 'ws-sec',
        cwd: '/srv/projects/secondary-repo',
        displayName: 'secondary-repo',
        primary: false,
      },
    });
    const text = container.textContent ?? '';
    expect(text).toContain('Target workspace');
    expect(text).toContain('secondary-repo');
    expect(text).toContain('/srv/projects/secondary-repo');
    expect(text).toContain('Loading workspace diagnostics…');
    expect(
      container.querySelector('[data-daemon-workspace-loading]'),
    ).not.toBeNull();
  });

  it('ignores a retained workspace target that belongs to a different selection', () => {
    mount({
      selectedWorkspaceId: undefined,
      loading: true,
      workspaceTarget: {
        id: 'ws-sec',
        cwd: '/srv/projects/secondary-repo',
        displayName: 'secondary-repo',
        primary: false,
      },
    });
    let text = container.textContent ?? '';
    expect(text).toContain('/srv/projects/primary-repo');
    expect(text).not.toContain('/srv/projects/secondary-repo');
    act(() => root!.unmount());
    container.remove();

    mount({
      selectedWorkspaceId: 'ws-sec',
      loading: true,
      workspaceTarget: {
        id: 'ws-untrusted',
        cwd: '/srv/projects/untrusted-sandbox',
        displayName: 'untrusted-sandbox',
        primary: false,
      },
    });
    text = container.textContent ?? '';
    expect(text).toContain('/srv/projects/secondary-repo');
    expect(text).not.toContain('/srv/projects/untrusted-sandbox');
  });

  it('does not show the unsupported notice when a matching workspace target is present', () => {
    mount({
      selectedWorkspaceId: 'ws-sec',
      fullLoaded: true,
      workspaceTarget: {
        id: 'ws-sec',
        cwd: '/srv/projects/secondary-repo',
        displayName: 'secondary-repo',
        primary: false,
      },
    });
    const text = container.textContent ?? '';
    expect(text).toContain('/srv/projects/secondary-repo');
    expect(text).not.toContain('does not support per-workspace diagnostics');
  });

  it('explains when an older daemon rejects or ignores the workspace parameter', () => {
    const error = Object.assign(new Error('invalid query'), { status: 400 });
    mount({ selectedWorkspaceId: 'ws-sec', error });
    expect(container.textContent ?? '').toContain(
      'does not support per-workspace diagnostics',
    );
    act(() => root!.unmount());
    container.remove();

    mount({
      selectedWorkspaceId: 'ws-sec',
      fullLoaded: true,
      workspaceTarget: undefined,
    });
    expect(container.textContent ?? '').toContain(
      'does not support per-workspace diagnostics',
    );
  });

  it('surfaces a primary-selection load failure instead of an unsupported notice', () => {
    const error = Object.assign(new Error('bad request'), { status: 400 });
    mount({ selectedWorkspaceId: undefined, error });
    const text = container.textContent ?? '';
    expect(text).toContain('Failed to load workspace diagnostics');
    expect(text).not.toContain('does not support per-workspace diagnostics');
  });

  it('surfaces a load failure with the daemon message', () => {
    mount({
      selectedWorkspaceId: 'ws-sec',
      error: Object.assign(new Error('workspace gone'), { status: 404 }),
    });
    const text = container.textContent ?? '';
    expect(text).toContain('Failed to load workspace diagnostics');
    expect(text).toContain('workspace gone');
    expect(
      container.querySelector('[data-daemon-workspace-error]'),
    ).not.toBeNull();
  });

  it('renders nothing for a single-workspace daemon', () => {
    mount({ workspaces: [workspaces[0]!] });
    expect(container.textContent ?? '').toBe('');
  });
});

describe('resolveDiagnosticsWorkspaceId', () => {
  it('keeps an explicit trusted selection even before a workspace list arrives', () => {
    expect(resolveDiagnosticsWorkspaceId('ws-sec', undefined)).toBe('ws-sec');
    expect(resolveDiagnosticsWorkspaceId('ws-sec', workspaces)).toBe('ws-sec');
    expect(
      resolveDiagnosticsWorkspaceId(undefined, workspaces),
    ).toBeUndefined();
  });

  it('clears selections that are untrusted or gone once the list is known', () => {
    expect(
      resolveDiagnosticsWorkspaceId('ws-untrusted', workspaces),
    ).toBeUndefined();
    expect(
      resolveDiagnosticsWorkspaceId('ws-gone', workspaces),
    ).toBeUndefined();
  });
});
