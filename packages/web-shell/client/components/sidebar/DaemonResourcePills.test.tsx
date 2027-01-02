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
import pillStyles from './DaemonResourcePills.module.css';
import {
  resolveMobileMenuAlert,
  resolveSidebarResourceSummary,
  SidebarHealthStrips,
} from './SidebarHealthStrips';
import { getFastModelCopy } from './fast-model-copy';
import type { DaemonFastModelIssue } from '../../daemon/index.js';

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

    const copy = getDaemonResourceCopy('en');
    expect(el.querySelector('[role="group"]')?.getAttribute('aria-label')).toBe(
      copy.groupLabel,
    );
    expect(loadBtn.getAttribute('title')).toBe(
      copy.loadTooltip(headroom.load!),
    );
    expect(loadBtn.getAttribute('aria-label')).toBe(
      copy.loadTooltip(headroom.load!),
    );
    expect(loadBtn.getAttribute('title')).toContain(
      'Load admission: 0.60x / 2.0x · p99 10ms — open Metrics charts',
    );
    expect(memBtn.getAttribute('title')).toBe(
      copy.memoryTooltip(headroom.memory!),
    );
    expect(memBtn.getAttribute('aria-label')).toBe(
      copy.memoryTooltip(headroom.memory!),
    );
    expect(memBtn.getAttribute('title')).toContain(
      'Host memory: 50% (32G / 64G, 32G free)',
    );
    expect(diskBtn.getAttribute('title')).toBe(
      copy.diskTooltip(headroom.disk!),
    );
    expect(diskBtn.getAttribute('aria-label')).toBe(
      copy.diskTooltip(headroom.disk!),
    );
    expect(diskBtn.getAttribute('title')).toContain(
      'Lowest monitored disk headroom: 250G / 1000G (25%) · inodes 50% used',
    );

    act(() => loadBtn.click());
    act(() => memBtn.click());
    act(() => diskBtn.click());
    expect(onInspect.mock.calls).toEqual([
      ['metrics'],
      ['overview'],
      ['overview'],
    ]);
  });

  it('wires non-English localized group label and pill tooltips without echoing copy helpers', () => {
    const headroom = buildDaemonResourceHeadroom(healthySnapshots);
    const el = renderNode(
      <DaemonResourcePills
        headroom={headroom}
        language="zh-CN"
        variant="toolbar"
        onInspect={vi.fn()}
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

    expect(el.querySelector('[role="group"]')?.getAttribute('aria-label')).toBe(
      'Daemon 资源余量',
    );
    expect(loadBtn.getAttribute('title')).toBe(
      '负载准入：0.60x / 2.0x · p99 10ms — 打开指标图表',
    );
    expect(loadBtn.getAttribute('aria-label')).toBe(
      '负载准入：0.60x / 2.0x · p99 10ms — 打开指标图表',
    );
    expect(memBtn.getAttribute('title')).toBe(
      '宿主机内存：50%（32G / 64G，剩余 32G） — 打开 Daemon 状态',
    );
    expect(memBtn.getAttribute('aria-label')).toBe(
      '宿主机内存：50%（32G / 64G，剩余 32G） — 打开 Daemon 状态',
    );
    expect(diskBtn.getAttribute('title')).toBe(
      '最紧挂载点磁盘余量：250G / 1000G（剩余 25%） · inode 已用 50% — 打开 Daemon 状态',
    );
    expect(diskBtn.getAttribute('aria-label')).toBe(
      '最紧挂载点磁盘余量：250G / 1000G（剩余 25%） · inode 已用 50% — 打开 Daemon 状态',
    );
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
    const summary = resolveSidebarResourceSummary({
      overloadPaused: false,
      ...healthySnapshots,
      showResourceStrip: false,
      language: 'zh-CN',
    });
    expect(summary.hasStrips).toBe(false);
    // The P1 footer tooltip is independent of the P2 opt-in strip.
    expect(summary.summaryText).toContain('负载');
    expect(summary.summaryText).toContain('内存');
    expect(summary.summaryText).toContain('磁盘');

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

    const pinnedMemory = pinned.querySelector<HTMLButtonElement>(
      '[data-daemon-resource-pill="memory"]',
    )!;
    act(() => pinnedMemory.click());
    expect(onInspectDiskSpace).toHaveBeenCalledTimes(1);
    expect(onInspectOverload).not.toHaveBeenCalled();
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
    expect(strip.textContent).not.toContain('MEM');
    expect(strip.textContent).not.toContain('DSK');
    expect(strip.getAttribute('title')).toContain('MEM 50%');
    expect(strip.getAttribute('title')).toContain('DSK 250G');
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

    act(() => root!.unmount());
    root = null;
    container?.remove();
    container = null;

    const tightMemory = {
      ...healthySnapshots.hostMemory,
      usedBytes: Math.round(0.85 * 64 * GiB),
      availableBytes: 64 * GiB - Math.round(0.85 * 64 * GiB),
      usedRatio: 0.85,
    };
    const memoryStrip = renderNode(
      <SidebarHealthStrips
        overloadPaused={false}
        overloadLabel="System overloaded"
        onInspectOverload={onInspectOverload}
        loadAdmission={healthySnapshots.loadAdmission}
        hostMemory={tightMemory}
        diskSpace={healthySnapshots.diskSpace}
        onInspectDiskSpace={onInspectDiskSpace}
        showResourceStrip={false}
        language="en"
        showLabel={true}
        styles={{}}
      />,
    );
    const memStripOnly = memoryStrip.querySelector<HTMLButtonElement>(
      '[data-web-shell-resource-headroom-strip]',
    )!;
    expect(memStripOnly).not.toBeNull();
    expect(memStripOnly.textContent).toContain('MEM 85%');
    expect(memStripOnly.textContent).not.toContain('Load 0.6x');
    expect(memStripOnly.getAttribute('title')).toContain('Load 0.6x');
    act(() => memStripOnly.click());
    expect(onInspectDiskSpace).toHaveBeenCalledTimes(1);
    expect(onInspectOverload).toHaveBeenCalledTimes(1);
  });

  it('renders host memory critical alert strip and surfaces mobile hamburger severity', () => {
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
    expect(memStrip.getAttribute('aria-label')).toContain(
      'Memory critical (94%)',
    );
    expect(memStrip.getAttribute('aria-label')).toContain(
      'Host memory: 94% (60G / 64G, 4.0G free)',
    );
    expect(memStrip.getAttribute('title')).toContain(
      'Host memory: 94% (60G / 64G, 4.0G free)',
    );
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

  it('renders host memory warning alert strip with warning styling and mobile severity', () => {
    const onInspectDiskSpace = vi.fn();
    const warningMemory = {
      ...healthySnapshots.hostMemory,
      level: 'warning' as const,
      usedBytes: Math.round(0.85 * 64 * GiB),
      availableBytes: 64 * GiB - Math.round(0.85 * 64 * GiB),
      usedRatio: 0.85,
    };
    const el = renderNode(
      <SidebarHealthStrips
        overloadPaused={false}
        overloadLabel="System overloaded"
        onInspectOverload={vi.fn()}
        hostMemory={warningMemory}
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
    expect(memStrip.getAttribute('data-level')).toBe('warning');
    expect(memStrip.className).toContain('strip');
    expect(memStrip.className).not.toContain('critical');
    expect(memStrip.textContent).toContain('Memory high (85%)');
    act(() => memStrip.click());
    expect(onInspectDiskSpace).toHaveBeenCalledTimes(1);

    const mobile = resolveMobileMenuAlert({
      baseLabel: 'Menu',
      enabled: true,
      overloadPaused: false,
      hostMemory: warningMemory,
      language: 'en',
    });
    expect(mobile.severity).toBe('warning');
    expect(mobile.ariaLabel).toContain('Memory high (85%)');
  });

  it('sets hasRailAlert for memory alerts and elevated-only strips', () => {
    const criticalMemory = {
      ...healthySnapshots.hostMemory,
      level: 'critical' as const,
      usedBytes: 60 * GiB,
      availableBytes: 4 * GiB,
      usedRatio: 0.9375,
    };
    const memoryAlert = resolveSidebarResourceSummary({
      overloadPaused: false,
      loadAdmission: healthySnapshots.loadAdmission,
      hostMemory: criticalMemory,
      diskSpace: healthySnapshots.diskSpace,
      showResourceStrip: false,
      language: 'en',
    });
    expect(memoryAlert.hasRailAlert).toBe(true);
    expect(memoryAlert.hasStrips).toBe(true);
    expect(memoryAlert.railStripCount).toBe(1);

    const elevatedOnly = resolveSidebarResourceSummary({
      overloadPaused: false,
      loadAdmission: { ...healthySnapshots.loadAdmission, loadRatio: 1.66 },
      hostMemory: healthySnapshots.hostMemory,
      diskSpace: healthySnapshots.diskSpace,
      showResourceStrip: false,
      language: 'en',
    });
    expect(elevatedOnly.hasRailAlert).toBe(true);
    expect(elevatedOnly.hasStrips).toBe(true);
    expect(elevatedOnly.railStripCount).toBe(1);
  });

  it('applies data-daemon-resource-level and level classes to pills', () => {
    const onInspect = vi.fn();
    const tightHeadroom = buildDaemonResourceHeadroom({
      loadAdmission: { ...healthySnapshots.loadAdmission, loadRatio: 1.66 },
      hostMemory: {
        ...healthySnapshots.hostMemory,
        level: 'warning' as const,
        usedBytes: Math.round(0.85 * 64 * GiB),
        availableBytes: 64 * GiB - Math.round(0.85 * 64 * GiB),
        usedRatio: 0.85,
      },
      diskSpace: {
        ...healthySnapshots.diskSpace,
        headroom: {
          ...healthySnapshots.diskSpace.headroom,
          minFreeRatio: 0.132,
        },
      },
    });
    const el = renderNode(
      <DaemonResourcePills
        headroom={tightHeadroom}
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
    expect(loadBtn.getAttribute('data-daemon-resource-level')).toBe('elevated');
    expect(loadBtn.className).toContain(pillStyles.levelElevated);
    expect(memBtn.getAttribute('data-daemon-resource-level')).toBe('warning');
    expect(memBtn.className).toContain(pillStyles.levelWarning);
    expect(diskBtn.getAttribute('data-daemon-resource-level')).toBe('elevated');
    expect(diskBtn.className).toContain(pillStyles.levelElevated);

    act(() => root!.unmount());
    root = null;
    container?.remove();
    container = null;

    const overloadedHeadroom = buildDaemonResourceHeadroom({
      loadAdmission: {
        ...healthySnapshots.loadAdmission,
        overloaded: true,
        loadRatio: 2.5,
      },
      hostMemory: healthySnapshots.hostMemory,
      diskSpace: healthySnapshots.diskSpace,
    });
    const overloadedEl = renderNode(
      <DaemonResourcePills
        headroom={overloadedHeadroom}
        language="en"
        variant="toolbar"
        onInspect={onInspect}
      />,
    );
    const criticalLoad = overloadedEl.querySelector<HTMLButtonElement>(
      '[data-daemon-resource-pill="load"]',
    )!;
    expect(criticalLoad.getAttribute('data-daemon-resource-level')).toBe(
      'critical',
    );
    expect(criticalLoad.className).toContain(pillStyles.levelCritical);
    expect(criticalLoad.className).not.toContain(pillStyles.levelElevated);
  });

  it('renders a pill group with a subset of readings', () => {
    const headroom = buildDaemonResourceHeadroom({
      loadAdmission: healthySnapshots.loadAdmission,
      diskSpace: healthySnapshots.diskSpace,
    });
    const el = renderNode(
      <DaemonResourcePills
        headroom={headroom}
        language="en"
        variant="toolbar"
        onInspect={vi.fn()}
      />,
    );
    expect(
      el.querySelector('[data-daemon-resource-pill="load"]'),
    ).not.toBeNull();
    expect(
      el.querySelector('[data-daemon-resource-pill="disk"]'),
    ).not.toBeNull();
    expect(el.querySelector('[data-daemon-resource-pill="memory"]')).toBeNull();
  });

  it('names the container scope in the memory pill accessible name', () => {
    const headroom = buildDaemonResourceHeadroom({
      ...healthySnapshots,
      hostMemory: {
        ...healthySnapshots.hostMemory,
        scope: 'cgroup' as const,
        source: 'cgroup_v2' as const,
      },
    });
    const el = renderNode(
      <DaemonResourcePills
        headroom={headroom}
        language="en"
        variant="toolbar"
        onInspect={vi.fn()}
      />,
    );
    const memBtn = el.querySelector<HTMLButtonElement>(
      '[data-daemon-resource-pill="memory"]',
    )!;
    expect(memBtn.getAttribute('title')).toContain('Container memory: 50%');
    expect(memBtn.getAttribute('aria-label')).toBe(
      getDaemonResourceCopy('en').memoryTooltip(headroom.memory!),
    );
  });

  it('produces localized resource copy and summary lines across all 5 locales', () => {
    const headroom = buildDaemonResourceHeadroom(healthySnapshots);
    const en = getDaemonResourceCopy('en');
    const diskWithInodes = buildDaemonResourceHeadroom({
      ...healthySnapshots,
      diskSpace: {
        ...healthySnapshots.diskSpace,
        headroom: {
          ...healthySnapshots.diskSpace.headroom,
          minFreeInodeRatio: 0.05,
          minFreeInodes: 50_000,
        },
      },
    });
    const usedMarkers: Record<WebShellLanguage, string> = {
      en: 'used',
      'zh-CN': '已用',
      'zh-TW': '已用',
      ru: 'занято',
      ar: 'مستهلكة',
      ja: '使用済み',
    };
    for (const lang of [
      'en',
      'zh-CN',
      'zh-TW',
      'ru',
      'ar',
      'ja',
    ] as const satisfies readonly WebShellLanguage[]) {
      const copy = getDaemonResourceCopy(lang);
      const line = formatResourceSummaryLine(headroom, lang);
      expect(copy.groupLabel.length).toBeGreaterThan(0);
      expect(line).toContain(copy.loadShort);
      expect(line).toContain(copy.memoryShort);
      expect(line).toContain(copy.diskShort);
      const diskTip = copy.diskTooltip(diskWithInodes.disk!);
      expect(diskTip).toContain('95%');
      expect(diskTip).toContain(usedMarkers[lang]);
      if (lang !== 'en') {
        expect(copy.groupLabel).not.toBe(en.groupLabel);
        expect(copy.loadShort).not.toBe(en.loadShort);
        expect(copy.memoryShort).not.toBe(en.memoryShort);
        expect(copy.diskShort).not.toBe(en.diskShort);
        expect(copy.memoryAlertHigh(90)).not.toBe(en.memoryAlertHigh(90));
        expect(copy.memoryAlertCritical(90)).not.toBe(
          en.memoryAlertCritical(90),
        );
        expect(copy.elevatedStripLabel('x')).not.toBe(
          en.elevatedStripLabel('x'),
        );
      }
    }
  });

  it('shows a fast-model warning strip only for an invalid diagnostic and opens settings on click', () => {
    const onOpenFastModelSettings = vi.fn();
    const invalidDiagnostic = {
      state: 'invalid' as const,
      issue: 'missing_credential' as const,
      model: 'openai:fast-model',
    };
    const summary = resolveSidebarResourceSummary({
      overloadPaused: false,
      ...healthySnapshots,
      fastModelDiagnostic: invalidDiagnostic,
      showResourceStrip: false,
      language: 'zh-CN',
    });
    expect(summary.hasRailAlert).toBe(true);
    expect(summary.hasStrips).toBe(true);
    expect(summary.railStripCount).toBe(1);

    const el = renderNode(
      <SidebarHealthStrips
        overloadPaused={false}
        overloadLabel="系统过载"
        onInspectOverload={vi.fn()}
        loadAdmission={healthySnapshots.loadAdmission}
        hostMemory={healthySnapshots.hostMemory}
        diskSpace={healthySnapshots.diskSpace}
        fastModelDiagnostic={invalidDiagnostic}
        onOpenFastModelSettings={onOpenFastModelSettings}
        onInspectDiskSpace={vi.fn()}
        showResourceStrip={false}
        language="zh-CN"
        showLabel={true}
        styles={{}}
      />,
    );
    const strip = el.querySelector<HTMLButtonElement>(
      '[data-web-shell-fast-model-strip]',
    )!;
    expect(strip).not.toBeNull();
    expect(strip.dataset.issue).toBe('missing_credential');
    expect(strip.textContent).toContain('快速模型不可用');
    expect(strip.getAttribute('aria-label')).toContain('openai:fast-model');
    expect(strip.getAttribute('aria-label')).toContain('缺少 API Key');
    act(() => strip.click());
    expect(onOpenFastModelSettings).toHaveBeenCalledTimes(1);

    act(() => root!.unmount());
    root = null;
    container?.remove();
    container = null;

    const unmatched = renderNode(
      <SidebarHealthStrips
        overloadPaused={false}
        overloadLabel="系统过载"
        onInspectOverload={vi.fn()}
        loadAdmission={healthySnapshots.loadAdmission}
        hostMemory={healthySnapshots.hostMemory}
        diskSpace={healthySnapshots.diskSpace}
        fastModelDiagnostic={{ state: 'invalid', issue: 'model_not_found' }}
        onOpenFastModelSettings={onOpenFastModelSettings}
        onInspectDiskSpace={vi.fn()}
        showResourceStrip={false}
        language="zh-CN"
        showLabel={true}
        styles={{}}
      />,
    );
    const unmatchedStrip = unmatched.querySelector<HTMLButtonElement>(
      '[data-web-shell-fast-model-strip]',
    )!;
    expect(unmatchedStrip.getAttribute('aria-label')).toContain('模型未配置');
    expect(unmatchedStrip.getAttribute('aria-label')).not.toContain('(');

    act(() => root!.unmount());
    root = null;
    container?.remove();
    container = null;

    const healthy = renderNode(
      <SidebarHealthStrips
        overloadPaused={false}
        overloadLabel="系统过载"
        onInspectOverload={vi.fn()}
        loadAdmission={healthySnapshots.loadAdmission}
        hostMemory={healthySnapshots.hostMemory}
        diskSpace={healthySnapshots.diskSpace}
        fastModelDiagnostic={{ state: 'ok', model: 'openai:fast-model' }}
        onOpenFastModelSettings={onOpenFastModelSettings}
        onInspectDiskSpace={vi.fn()}
        showResourceStrip={false}
        language="zh-CN"
        showLabel={true}
        styles={{}}
      />,
    );
    expect(healthy.innerHTML).toBe('');
  });

  it('falls back to the malformed-selector reason for an unknown fast-model issue code', () => {
    const copy = getFastModelCopy('en');
    const detail = copy.issueDetail({
      state: 'invalid',
      issue: 'future_issue' as DaemonFastModelIssue,
    });
    expect(detail).toContain('invalid selector format');
    expect(detail).not.toContain('future_issue');
  });

  it('caps the expanded sidebar load bar at its threshold', () => {
    const el = renderNode(
      <DaemonResourcePills
        variant="sidebar"
        headroom={buildDaemonResourceHeadroom({
          loadAdmission: { ...healthySnapshots.loadAdmission, loadRatio: 3 },
        })}
        language="en"
        onInspect={vi.fn()}
      />,
    );
    expect(
      el.querySelector<HTMLElement>(`.${pillStyles.pillBarFill}`)?.style.width,
    ).toBe('100%');
  });

  it('shows compact resource levels and routes each rail action', () => {
    const onInspect = vi.fn();
    const el = renderNode(
      <DaemonResourcePills
        variant="rail"
        headroom={buildDaemonResourceHeadroom(healthySnapshots)}
        language="ar"
        onInspect={onInspect}
      />,
    );
    const trigger = el.querySelector<HTMLButtonElement>(
      '[data-web-shell-resource-trigger]',
    )!;
    expect(trigger.textContent).toBe('');
    expect(trigger.querySelector('[data-level]')).toBeNull();
    expect(trigger.getAttribute('aria-label')).toContain('50%');
    act(() => trigger.click());
    const pills = document.querySelectorAll<HTMLButtonElement>(
      '[role="dialog"] [data-daemon-resource-pill]',
    );
    const copy = getDaemonResourceCopy('ar');
    expect(
      Array.from(pills, (pill) => pill.firstElementChild?.textContent),
    ).toEqual([copy.loadShort, copy.memoryShort, copy.diskShort]);
    expect(
      Array.from(
        pills,
        (pill) =>
          pill.querySelector<HTMLElement>(`.${pillStyles.pillBarFill}`)?.style
            .width,
      ),
    ).toEqual(['30%', '50%', '75%']);
    for (const metric of ['load', 'memory', 'disk']) {
      if (metric !== 'load') act(() => trigger.click());
      act(() =>
        document
          .querySelector<HTMLButtonElement>(
            `[role="dialog"] [data-daemon-resource-pill="${metric}"]`,
          )!
          .click(),
      );
      expect(trigger.getAttribute('aria-expanded')).toBe('false');
    }
    expect(onInspect.mock.calls).toEqual([
      ['metrics'],
      ['overview'],
      ['overview'],
    ]);
  });

  it.each([
    [
      'elevated',
      {
        loadAdmission: {
          ...healthySnapshots.loadAdmission,
          loadRatio: 1.8,
        },
      },
    ],
    [
      'warning',
      {
        hostMemory: {
          ...healthySnapshots.hostMemory,
          level: 'warning' as const,
        },
      },
    ],
    [
      'critical',
      {
        loadAdmission: {
          ...healthySnapshots.loadAdmission,
          overloaded: true,
        },
      },
    ],
  ])(
    'shows a %s resource status dot in the collapsed trigger',
    (level, override) => {
      const headroom = buildDaemonResourceHeadroom({
        ...healthySnapshots,
        ...override,
      });
      const el = renderNode(
        <DaemonResourcePills
          variant="rail"
          headroom={headroom}
          language="en"
          onInspect={vi.fn()}
        />,
      );
      const trigger = el.querySelector('[data-web-shell-resource-trigger]')!;
      expect(trigger.querySelector(`[data-level="${level}"]`)).not.toBeNull();
      const copy = getDaemonResourceCopy('en');
      const summary = formatResourceSummaryLine(headroom, 'en')!;
      const label = trigger.getAttribute('aria-label')!;
      expect(label).toBe(
        `${copy.groupLabel}: ${copy.pressureLabel(level as 'elevated' | 'warning' | 'critical')} · ${summary}`,
      );
      expect(label).toContain(
        `Resources ${level as 'elevated' | 'warning' | 'critical'}`,
      );
    },
  );

  it('prefers an explicit rail status level and status label', () => {
    const headroom = buildDaemonResourceHeadroom(healthySnapshots);
    const summary = formatResourceSummaryLine(headroom, 'en')!;
    const el = renderNode(
      <DaemonResourcePills
        variant="rail"
        headroom={headroom}
        statusLevel="critical"
        statusLabel="System overloaded — new tasks paused"
        language="en"
        onInspect={vi.fn()}
      />,
    );
    const trigger = el.querySelector('[data-web-shell-resource-trigger]')!;
    expect(trigger.querySelector('[data-level="critical"]')).not.toBeNull();
    expect(trigger.getAttribute('aria-label')).toBe(
      `Daemon resource headroom: System overloaded — new tasks paused · ${summary}`,
    );
  });

  it('isolates Arabic summary numerals with LRI/PDI while leaving LTR locales bare', () => {
    const headroom = buildDaemonResourceHeadroom(healthySnapshots);
    const arLine = formatResourceSummaryLine(headroom, 'ar')!;
    for (const reading of [headroom.load!, headroom.memory!, headroom.disk!]) {
      expect(arLine).toContain(`\u2066${reading.displayValue}\u2069`);
    }
    const enLine = formatResourceSummaryLine(headroom, 'en')!;
    expect(enLine).not.toContain('\u2066');
    expect(enLine).not.toContain('\u2069');
  });
});
