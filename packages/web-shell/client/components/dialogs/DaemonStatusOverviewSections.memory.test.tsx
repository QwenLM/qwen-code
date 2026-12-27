// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonStatusReport } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { MemoryPressureCard } from './DaemonStatusOverviewSections';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const GiB = 1024 ** 3;

const processMemory: DaemonStatusReport['runtime']['process'] = {
  rss: 100 * 1024 ** 2,
  heapTotal: 50 * 1024 ** 2,
  heapUsed: 30 * 1024 ** 2,
};

const runtimeMemory = {
  registeredWorkspaces: 1,
  activeAcpChildren: 0,
  childRssCoverage: 'active_children' as const,
  modeled: {
    recommendedShareAtRegisteredMb: null,
    recommendedShareAtActiveMb: null,
  },
} satisfies NonNullable<DaemonStatusReport['runtime']['memory']>;

const hostMemoryBase = {
  enabled: true,
  level: 'ok' as const,
  source: 'meminfo' as const,
  scope: 'host' as const,
  usedBytes: 60 * GiB,
  availableBytes: 4 * GiB,
  totalBytes: 64 * GiB,
  usedRatio: 0.9375,
  sampledAtMs: 5_000,
};

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function renderCard(
  hostMemory?: NonNullable<DaemonStatusReport['runtime']['hostMemory']>,
  runtime?: NonNullable<DaemonStatusReport['runtime']['memory']>,
): HTMLDivElement {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  container?.remove();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <I18nProvider language="en">
        <MemoryPressureCard
          processMemory={processMemory}
          runtimeMemory={runtime}
          hostMemory={hostMemory}
        />
      </I18nProvider>,
    );
  });
  return container;
}

function badgeWithText(
  el: HTMLElement,
  text: string,
): HTMLSpanElement | undefined {
  return Array.from(el.querySelectorAll<HTMLSpanElement>('span')).find(
    (span) => span.textContent === text,
  );
}

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  container?.remove();
  container = null;
});

describe('MemoryPressureCard host memory row', () => {
  it('renders a host-scope row with a level-colored badge for a host-memory-only daemon', () => {
    const el = renderCard({ ...hostMemoryBase, level: 'warning' });
    expect(el.textContent).toContain('System memory');
    expect(el.textContent).toContain('(host)');
    const warningBadge = badgeWithText(el, '94%');
    expect(warningBadge).toBeDefined();
    expect(warningBadge!.className).toContain('levelWarning');

    const criticalEl = renderCard({ ...hostMemoryBase, level: 'critical' });
    const criticalBadge = badgeWithText(criticalEl, '94%');
    expect(criticalBadge).toBeDefined();
    expect(criticalBadge!.className).toContain('levelError');
  });

  it('suppresses the percentage badge for daemon_tree scope', () => {
    const el = renderCard({
      ...hostMemoryBase,
      level: 'warning',
      source: 'daemon_tree',
      scope: 'daemon_tree',
      usedBytes: 15 * GiB,
      availableBytes: 1 * GiB,
      totalBytes: 16 * GiB,
    });
    expect(el.textContent).toContain('System memory');
    expect(el.textContent).toContain('(daemon tree)');
    expect(badgeWithText(el, '94%')).toBeUndefined();
  });

  it('hides the System memory row when host memory is disabled or not yet sampled', () => {
    const unsampled = renderCard(
      { ...hostMemoryBase, sampledAtMs: 0 },
      runtimeMemory,
    );
    expect(unsampled.textContent).not.toContain('System memory');

    const disabled = renderCard(
      { ...hostMemoryBase, enabled: false },
      runtimeMemory,
    );
    expect(disabled.textContent).not.toContain('System memory');

    const hiddenCard = renderCard({ ...hostMemoryBase, enabled: false });
    expect(hiddenCard.innerHTML).toBe('');
  });
});
