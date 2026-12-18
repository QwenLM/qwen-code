/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import type { DaemonStatusReport } from '@qwen-code/web-shell/daemon-react-sdk';
import { I18nProvider } from '../../i18n';
import { DaemonStatusAcpDiagnosticsCard } from './DaemonStatusAcpDiagnostics';
import {
  makeDaemonStatusReport,
  summaryReport,
} from './daemon-status-test-fixtures';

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
];

function makeFullReport(
  full: NonNullable<DaemonStatusReport['full']>,
): DaemonStatusReport {
  return {
    ...makeDaemonStatusReport(summaryReport),
    detail: 'full',
    workspaces,
    full: {
      sessions: [],
      acpConnections: [],
      workspace: {},
      auth: { supportedDeviceFlowProviders: [], pendingDeviceFlowCount: 0 },
      ...full,
    },
  };
}

describe('DaemonStatusAcpDiagnosticsCard', () => {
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

  afterEach(() => {
    act(() => root?.unmount());
    container?.remove();
  });

  it('renders per-workspace ACP mounts, shard children, and guard failure highlights', () => {
    const report = makeFullReport({
      acpMounts: [
        {
          workspaceId: null,
          primary: true,
          activeAcpChildren: 2,
          connectionCount: 3,
          wsStreams: 1,
          preAttachGuardFailures: 0,
        },
        {
          workspaceId: 'ws-sec',
          primary: false,
          activeAcpChildren: 1,
          connectionCount: 2,
          wsStreams: 0,
          preAttachGuardFailures: 4,
        },
      ],
      acpConnections: [
        { connectionId: 'conn-clean' },
        {
          connectionIdPrefix: 'conn-7',
          workspaceCwd: '/srv/projects/secondary-repo',
          bufferedConnectionFrames: 4,
          bufferedSessionFrames: 2,
          pendingDeliveryFrames: 1,
        },
      ],
    });
    render(<DaemonStatusAcpDiagnosticsCard report={report} />);
    const text = container.textContent ?? '';
    expect(text).toContain('ACP mounts & sharding');
    expect(text).toContain('ACP connections');
    expect(text).toContain('primary-repo');
    expect(text).toContain('Primary');
    expect(text).toContain('Active ACP children: 2');
    expect(text).toContain('Connections: 3');
    expect(text).toContain('WS streams: 1');
    expect(text).toContain('secondary-repo');
    expect(text).toContain('Pre-attach guard failures: 4');
    expect(text).toContain('Buffered backlog connections');
    expect(text).toContain('conn-7');
    expect(text).toContain('Connection frames buffered: 4');
    expect(text).toContain('Session frames buffered: 2');
    expect(text).toContain('Frames pending delivery: 1');
    expect(container.querySelectorAll('[data-daemon-acp-mount]').length).toBe(
      2,
    );
    expect(
      container.querySelectorAll('[data-daemon-acp-backlog-connection]').length,
    ).toBe(1);
  });

  it('degrades gracefully when an older daemon omits acpMounts', () => {
    const report = makeFullReport({
      acpConnections: [
        {
          connectionIdPrefix: 'conn-9',
          bufferedConnectionFrames: 1,
        },
        {
          connectionIdPrefix: 'conn-session-only',
          bufferedSessionFrames: 3,
        },
        {
          connectionIdPrefix: 'conn-pending-only',
          pendingDeliveryFrames: 2,
        },
      ],
    });
    render(<DaemonStatusAcpDiagnosticsCard report={report} />);
    const text = container.textContent ?? '';
    expect(text).toContain('ACP mounts & sharding');
    expect(text).toContain('ACP connections');
    expect(text).not.toContain('Active ACP children');
    expect(text).not.toContain('No ACP mounts reported');
    expect(container.querySelector('[data-daemon-acp-mounts]')).toBeNull();
    expect(text).toContain('conn-9');
    expect(text).toContain('conn-session-only');
    expect(text).toContain('conn-pending-only');
    expect(
      container.querySelectorAll('[data-daemon-acp-backlog-connection]').length,
    ).toBe(3);
  });

  it('renders nothing without a full report section', () => {
    const report = makeDaemonStatusReport(summaryReport);
    render(<DaemonStatusAcpDiagnosticsCard report={report} />);
    expect(container.textContent ?? '').toBe('');
  });
});
