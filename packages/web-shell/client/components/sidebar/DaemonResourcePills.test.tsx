// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { WebShellLanguage } from '../../i18n';
import {
  formatResourceSummaryLine,
  getDaemonResourceCopy,
} from '../dialogs/daemon-resource-copy';
import { buildDaemonResourceHeadroom } from './daemon-resource-headroom';
import { DaemonResourcePills } from './DaemonResourcePills';
import {
  resolveMobileMenuAlert,
  resolveSidebarResourceSummary,
  SidebarHealthStrips,
} from './SidebarHealthStrips';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const GiB = 1024 ** 3;

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function renderNode(node: React.ReactNode): HTMLDivElement {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(node);
  });
  return container;
}

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  container?.remove();
  container = null;
});

describe('DaemonResourcePills & SidebarHealthStrips resource headroom', () => {
  const healthySnapshots = {
    loadAdmission: {
      enabled: true,
      overloaded: false,
      reason: null,
      loadRatio: 0.6,
      eventLoopLagP99Ms: 10,
      sampledAtMs: 5_000,
    },
    hostMemory: {
      enabled: true,
      level: 'ok' as const,
      source: 'meminfo' as const,
      scope: 'host' as const,
      usedBytes: 32 * GiB,
      availableBytes: 32 * GiB,
      totalBytes: 64 * GiB,
      usedRatio: 0.5,
      sampledAtMs: 5_000,
    },
    diskSpace: {
      enabled: true,
      level: 'ok' as const,
      sampledAtMs: 5_000,
      mounts: [],
      headroom: {
        minFreeBytes: 250 * GiB,
        minFreeTotalBytes: 1000 * GiB,
        minFreeRatio: 0.25,
        minFreeInodeRatio: 0.5,
        minFreeInodes: 30_000_000,
      },
    },
  };

  it('renders toolbar pills and routes load clicks to metrics and memory/disk clicks to overview', () => {
    const onInspect = vi.fn();
    const headroom = buildDaemonResourceHeadroom(healthySnapshots);
    const el = renderNode(
      <DaemonResourcePills
        headroom={headroom}
        language="en"
        variant="toolbar"
        onInspect={onInspect}
      />,
    );

    const loadBtn = el.querySelector<HTMLButtonElement>(
      '[data-daemon-resource-pill="load"]',
    )!;
    const memBtn = el.querySelector<HTMLButtonElement>(
      '[data-daemon-resource-pill="memory"]',
    )!;
    const diskBtn = el.querySelector<HTMLButtonElement>(
      '[data-daemon-resource-pill="disk"]',
    )!;
    expect(loadBtn.textContent).toContain('Load');
    expect(loadBtn.textContent).toContain('0.6x');
    expect(memBtn.textContent).toContain('MEM');
    expect(memBtn.textContent).toContain('50%');
    expect(diskBtn.textContent).toContain('DSK');
    expect(diskBtn.textContent).toContain('250G');

    act(() => loadBtn.click());
    act(() => memBtn.click());
    act(() => diskBtn.click());
    expect(onInspect.mock.calls).toEqual([
      ['metrics'],
      ['overview'],
      ['overview'],
    ]);
  });

  it('keeps SidebarHealthStrips empty when healthy and showResourceStrip is off, and pins pills when on', () => {
    const onInspectOverload = vi.fn();
    const onInspectDiskSpace = vi.fn();
    const el = renderNode(
      <SidebarHealthStrips
        overloadPaused={false}
        overloadLabel="System overloaded"
        onInspectOverload={onInspectOverload}
        loadAdmission={healthySnapshots.loadAdmission}
        hostMemory={healthySnapshots.hostMemory}
        diskSpace={healthySnapshots.diskSpace}
        onInspectDiskSpace={onInspectDiskSpace}
        showResourceStrip={false}
        language="zh-CN"
        showLabel={true}
        styles={{}}
      />,
    );
    expect(el.innerHTML).toBe('');
    expect(
      resolveSidebarResourceSummary({
        overloadPaused: false,
        ...healthySnapshots,
        showResourceStrip: false,
        language: 'zh-CN',
      }).hasStrips,
    ).toBe(false);

    act(() => root!.unmount());
    root = null;
    container?.remove();
    container = null;

    const pinned = renderNode(
      <SidebarHealthStrips
        overloadPaused={false}
        overloadLabel="系统过载"
        onInspectOverload={onInspectOverload}
        loadAdmission={healthySnapshots.loadAdmission}
        hostMemory={healthySnapshots.hostMemory}
        diskSpace={healthySnapshots.diskSpace}
        onInspectDiskSpace={onInspectDiskSpace}
        showResourceStrip={true}
        language="zh-CN"
        showLabel={true}
        styles={{}}
      />,
    );
    expect(
      pinned.querySelector('[data-daemon-resource-pills="sidebar"]'),
    ).not.toBeNull();
    expect(pinned.textContent).toContain('负载');
    expect(pinned.textContent).toContain('内存');
    expect(pinned.textContent).toContain('磁盘');
  });

  it('shows pre-threshold elevated strip when resources tighten without hard alert, and avoids duplicate when pinned', () => {
    const onInspectOverload = vi.fn();
    const onInspectDiskSpace = vi.fn();
    const tightLoad = {
      ...healthySnapshots.loadAdmission,
      loadRatio: 1.66,
    };
    const el = renderNode(
      <SidebarHealthStrips
        overloadPaused={false}
        overloadLabel="System overloaded"
        onInspectOverload={onInspectOverload}
        loadAdmission={tightLoad}
        hostMemory={healthySnapshots.hostMemory}
        diskSpace={healthySnapshots.diskSpace}
        onInspectDiskSpace={onInspectDiskSpace}
        showResourceStrip={false}
        language="en"
        showLabel={true}
        styles={{}}
      />,
    );
    const strip = el.querySelector<HTMLButtonElement>(
      '[data-web-shell-resource-headroom-strip]',
    )!;
    expect(strip).not.toBeNull();
    expect(strip.textContent).toContain('Resources tight');
    expect(strip.textContent).toContain('Load 1.7x');
    act(() => strip.click());
    expect(onInspectOverload).toHaveBeenCalledTimes(1);

    act(() => root!.unmount());
    root = null;
    container?.remove();
    container = null;

    // When P2 pinned strip is enabled, it already highlights the tight pill, so no duplicate elevated strip renders.
    const pinnedTight = renderNode(
      <SidebarHealthStrips
        overloadPaused={false}
        overloadLabel="System overloaded"
        onInspectOverload={onInspectOverload}
        loadAdmission={tightLoad}
        hostMemory={healthySnapshots.hostMemory}
        diskSpace={healthySnapshots.diskSpace}
        onInspectDiskSpace={onInspectDiskSpace}
        showResourceStrip={true}
        language="en"
        showLabel={true}
        styles={{}}
      />,
    );
    expect(
      pinnedTight.querySelector('[data-daemon-resource-pills="sidebar"]'),
    ).not.toBeNull();
    expect(
      pinnedTight.querySelector('[data-web-shell-resource-headroom-strip]'),
    ).toBeNull();
  });

  it('renders host memory warning/critical alert strip and surfaces mobile hamburger severity', () => {
    const onInspectDiskSpace = vi.fn();
    const criticalMemory = {
      ...healthySnapshots.hostMemory,
      level: 'critical' as const,
      usedBytes: 60 * GiB,
      availableBytes: 4 * GiB,
      usedRatio: 0.9375,
    };
    const el = renderNode(
      <SidebarHealthStrips
        overloadPaused={false}
        overloadLabel="System overloaded"
        onInspectOverload={vi.fn()}
        hostMemory={criticalMemory}
        onInspectDiskSpace={onInspectDiskSpace}
        language="en"
        showLabel={true}
        styles={{
          overloadStrip: 'strip',
          diskStripCritical: 'critical',
        }}
      />,
    );
    const memStrip = el.querySelector<HTMLButtonElement>(
      '[data-web-shell-host-memory-strip]',
    )!;
    expect(memStrip).not.toBeNull();
    expect(memStrip.getAttribute('data-level')).toBe('critical');
    expect(memStrip.className).toContain('critical');
    expect(memStrip.textContent).toContain('Memory critical (94%)');
    act(() => memStrip.click());
    expect(onInspectDiskSpace).toHaveBeenCalledTimes(1);

    const mobile = resolveMobileMenuAlert({
      baseLabel: 'Menu',
      enabled: true,
      overloadPaused: false,
      hostMemory: criticalMemory,
      language: 'en',
    });
    expect(mobile.severity).toBe('error');
    expect(mobile.ariaLabel).toContain('Memory critical (94%)');

    const combinedMobile = resolveMobileMenuAlert({
      baseLabel: 'Menu',
      enabled: true,
      overloadPaused: true,
      hostMemory: criticalMemory,
      language: 'en',
    });
    expect(combinedMobile.severity).toBe('error');
    expect(combinedMobile.ariaLabel).toContain('Memory critical (94%)');

    // Pure overloadPause alone must NOT also claim the extra rail alert slot.
    const overloadOnly = resolveSidebarResourceSummary({
      overloadPaused: true,
      loadAdmission: {
        ...healthySnapshots.loadAdmission,
        overloaded: true,
        loadRatio: 2.5,
      },
      hostMemory: healthySnapshots.hostMemory,
      diskSpace: healthySnapshots.diskSpace,
      showResourceStrip: false,
      language: 'en',
    });
    expect(overloadOnly.hasStrips).toBe(true);
    expect(overloadOnly.hasRailAlert).toBe(false);
  });

  it('produces localized resource copy and summary lines across all 5 locales', () => {
    const headroom = buildDaemonResourceHeadroom(healthySnapshots);
    for (const lang of [
      'en',
      'zh-CN',
      'zh-TW',
      'ru',
      'ar',
    ] as const satisfies readonly WebShellLanguage[]) {
      const copy = getDaemonResourceCopy(lang);
      const line = formatResourceSummaryLine(headroom, lang);
      expect(copy.groupLabel.length).toBeGreaterThan(0);
      expect(line).toContain(copy.loadShort);
      expect(line).toContain(copy.memoryShort);
      expect(line).toContain(copy.diskShort);
    }
  });
});
