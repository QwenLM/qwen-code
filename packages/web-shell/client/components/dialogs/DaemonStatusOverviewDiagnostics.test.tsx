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
import {
  AcpPreAttachSummary,
  ChannelQuarantineDetails,
  MemoryPressureCard,
  StaticConfigCollapsibleSection,
} from './DaemonStatusOverviewSections';
import {
  makeDaemonStatusReport,
  summaryReport,
} from './daemon-status-test-fixtures';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

describe('daemon status quarantine and admission diagnostics', () => {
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

  it('renders quarantined ACP channels with workspace tail, deadline, and engine details', () => {
    render(
      <ChannelQuarantineDetails
        channel={{
          live: false,
          quarantinedCount: 2,
          quarantined: [
            {
              workspaceCwd: '/srv/org/alpha-repo',
              channelId: 'ch-alpha',
              reason: 'drain_timeout',
              startedAt: '2026-07-04T08:00:00.000Z',
              drainDeadlineAt: '2026-07-04T08:10:00.000Z',
              exitUnverified: true,
              executionEngine: 'native',
            },
            {
              internal: true,
              channelId: 'ch-internal',
              reason: 'exit_unverified',
              startedAt: null,
              drainDeadlineAt: null,
              exitUnverified: false,
            },
          ],
        }}
      />,
    );
    const text = container.textContent ?? '';
    expect(text).toContain('Quarantined ACP channels');
    expect(text).toContain('2 quarantined');
    expect(text).toContain('ch-alpha');
    expect(text).toContain('alpha-repo');
    expect(text).toContain('drain_timeout');
    expect(text).toContain('Exit unverified');
    expect(text).toContain('Drain deadline');
    expect(text).toContain('2026-07-04T08:10:00.000Z');
    expect(text).toContain('Engine');
    expect(text).toContain('native');
    expect(text).toContain('ch-internal');
    expect(text).toContain('Internal runtime');
    expect(
      container.querySelector('[title="/srv/org/alpha-repo"]'),
    ).not.toBeNull();
    expect(
      container.querySelectorAll('[data-daemon-quarantine-entry]').length,
    ).toBe(2);
  });

  it('hides quarantine details when no channels are quarantined', () => {
    render(<ChannelQuarantineDetails channel={{ live: true }} />);
    expect(container.textContent ?? '').toBe('');
  });

  it('renders the ACP pre-attach buffer summary and warns on guard failures', () => {
    render(
      <AcpPreAttachSummary
        preAttach={{
          bufferedConnectionFrames: 0,
          bufferedSessionFrames: 0,
          pendingDeliveryFrames: 0,
          usedFrames: 3,
          usedBytes: 1536,
          highWaterFrames: 7,
          highWaterBytes: 2048,
          guardFailures: 2,
        }}
      />,
    );
    const text = container.textContent ?? '';
    expect(text).toContain('Pre-attach buffer (used / peak)');
    expect(text).toContain('3 / 7');
    expect(text).toContain('1.5 KB / 2.0 KB');
    expect(text).toContain('Pre-attach guard failures');
    expect(text).toContain('2');
  });

  it('hides the pre-attach summary when idle with no guard failures', () => {
    render(
      <AcpPreAttachSummary
        preAttach={{
          bufferedConnectionFrames: 0,
          bufferedSessionFrames: 0,
          pendingDeliveryFrames: 0,
          usedFrames: 0,
          usedBytes: 0,
          highWaterFrames: 0,
          highWaterBytes: 0,
          guardFailures: 0,
        }}
      />,
    );
    expect(container.textContent ?? '').toBe('');
  });

  it('shows committed ACP children in the memory card when reported', () => {
    const runtimeMemory = {
      registeredWorkspaces: 2,
      activeAcpChildren: 1,
      committedAcpChildren: 3,
    } as unknown as NonNullable<DaemonStatusReport['runtime']['memory']>;
    render(
      <MemoryPressureCard
        processMemory={summaryReport.runtime.process}
        runtimeMemory={runtimeMemory}
      />,
    );
    const text = container.textContent ?? '';
    expect(text).toContain('Committed ACP children');
    expect(text).toContain('3');
  });

  it('omits committed ACP children when null or absent', () => {
    const runtimeMemory = {
      registeredWorkspaces: 2,
      activeAcpChildren: 1,
      committedAcpChildren: null,
    } as unknown as NonNullable<DaemonStatusReport['runtime']['memory']>;
    render(
      <MemoryPressureCard
        processMemory={summaryReport.runtime.process}
        runtimeMemory={runtimeMemory}
      />,
    );
    expect(container.textContent ?? '').not.toContain('Committed ACP children');
  });

  it('shows maxSessionsPerChild in Limits when the daemon reports it', () => {
    const limits = {
      ...makeDaemonStatusReport(summaryReport).limits,
      maxSessionsPerChild: 4,
    };
    render(
      <StaticConfigCollapsibleSection
        security={summaryReport.security}
        limits={limits}
        capabilities={summaryReport.capabilities}
      />,
    );
    const toggle = container.querySelector<HTMLButtonElement>(
      '[data-daemon-config-toggle]',
    )!;
    act(() => {
      toggle.click();
    });
    const text = container.textContent ?? '';
    expect(text).toContain('Max sessions per child');
    expect(text).toContain('4');
  });

  it('omits maxSessionsPerChild when an older daemon does not report it', () => {
    const limits = { ...makeDaemonStatusReport(summaryReport).limits };
    render(
      <StaticConfigCollapsibleSection
        security={summaryReport.security}
        limits={limits}
        capabilities={summaryReport.capabilities}
      />,
    );
    const toggle = container.querySelector<HTMLButtonElement>(
      '[data-daemon-config-toggle]',
    )!;
    act(() => {
      toggle.click();
    });
    expect(container.textContent ?? '').not.toContain('Max sessions per child');
  });
});
