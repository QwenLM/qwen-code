// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  DaemonStatusReport,
  DaemonTreeMemoryPressure,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { I18nProvider, type Language } from '../../i18n';
import { MemoryPressureCard } from './DaemonStatusOverviewSections';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const MiB = 1024 ** 2;
const GiB = 1024 ** 3;

const processMemory: DaemonStatusReport['runtime']['process'] = {
  rss: 180 * MiB,
  heapTotal: 90 * MiB,
  heapUsed: 60 * MiB,
};

function makeRuntimeMemory(
  treePressure?: DaemonTreeMemoryPressure,
): NonNullable<DaemonStatusReport['runtime']['memory']> {
  return {
    registeredWorkspaces: 3,
    activeAcpChildren: 3,
    childRssCoverage: 'active_children',
    children: {
      rssBytes: 420 * MiB,
      sampled: treePressure?.childrenSampled ?? 3,
      oldestReadingAgeMs: 1_500,
    },
    modeled: {
      recommendedShareAtRegisteredMb: 1024,
      recommendedShareAtActiveMb: 1024,
    },
    pressure: {
      mode: 'observe',
      level: 'normal',
      source: 'rss',
      ratio: 0.18,
      rssBytes: 180 * MiB,
      rssRatio: 0.18,
      availableBytes: 1 * GiB,
      heapUsedBytes: 60 * MiB,
      heapRatio: 0.06,
      heapLimitBytes: 1 * GiB,
    },
    ...(treePressure ? { treePressure } : {}),
  };
}

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function renderCard(
  runtimeMemory: NonNullable<DaemonStatusReport['runtime']['memory']>,
  language: Language = 'en',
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
      <I18nProvider language={language}>
        <MemoryPressureCard
          processMemory={processMemory}
          runtimeMemory={runtimeMemory}
        />
      </I18nProvider>,
    );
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

describe('MemoryPressureCard process tree pressure', () => {
  it('renders complete treePressure with level badge, ratio, breakdown, and cgroup denominator', () => {
    const el = renderCard(
      makeRuntimeMemory({
        level: 'hard',
        ratio: 0.685,
        source: 'rss',
        treeRssBytes: 700 * MiB,
        rootRssBytes: 180 * MiB,
        childrenRssBytes: 520 * MiB,
        treeRssRatio: 0.685,
        availableBytes: 1 * GiB,
        availableMemorySource: 'constrained',
        childrenSampled: 3,
        activeAcpChildren: 3,
        coverageComplete: true,
      }),
    );

    expect(el.textContent).toContain('Root pressure');
    expect(el.textContent).toContain('Process tree pressure');
    const treeNode = el.querySelector('[data-daemon-tree-pressure]');
    expect(treeNode).not.toBeNull();
    expect(treeNode!.textContent).toContain('Hard');
    expect(treeNode!.textContent).toContain('68.5%');
    expect(treeNode!.textContent).toContain('RSS');
    expect(treeNode!.textContent).toContain('700.0 MB (cgroup limit)');
    expect(treeNode!.textContent).toContain(
      'Root 180.0 MB + children 520.0 MB',
    );
    expect(treeNode!.querySelector('span')?.className).toContain(
      'levelWarning',
    );
    expect(el.querySelector('[data-daemon-tree-partial]')).toBeNull();
  });

  it('renders an explicit lower-bound warning when coverageComplete is false', () => {
    const el = renderCard(
      makeRuntimeMemory({
        level: 'critical',
        ratio: 0.84,
        source: 'rss',
        treeRssBytes: 600 * MiB,
        rootRssBytes: 180 * MiB,
        childrenRssBytes: 420 * MiB,
        treeRssRatio: 0.84,
        availableBytes: 714 * MiB,
        availableMemorySource: 'host',
        childrenSampled: 1,
        activeAcpChildren: 3,
        coverageComplete: false,
      }),
    );

    const treeNode = el.querySelector('[data-daemon-tree-pressure]');
    expect(treeNode).not.toBeNull();
    expect(treeNode!.querySelector('span')?.className).toContain('levelError');
    expect(treeNode!.textContent).toContain('600.0 MB (host)');

    const partialWarning = el.querySelector('[data-daemon-tree-partial]');
    expect(partialWarning).not.toBeNull();
    expect(partialWarning!.textContent).toContain(
      'Partial sample lower bound (1/3 sampled)',
    );
  });

  it('uses unavailable badge styling and omits ratio when source is unknown', () => {
    const el = renderCard(
      makeRuntimeMemory({
        level: 'normal',
        ratio: 0,
        source: 'unknown',
        treeRssBytes: 300 * MiB,
        rootRssBytes: 180 * MiB,
        childrenRssBytes: 120 * MiB,
        treeRssRatio: 0,
        availableBytes: 0,
        availableMemorySource: 'host',
        childrenSampled: 2,
        activeAcpChildren: 2,
        coverageComplete: true,
      }),
    );

    const treeNode = el.querySelector('[data-daemon-tree-pressure]');
    expect(treeNode).not.toBeNull();
    expect(treeNode!.querySelector('span')?.className).toContain(
      'levelUnavailable',
    );
    expect(treeNode!.textContent).toContain('basis unknown');
    expect(treeNode!.textContent).not.toContain('0.0%');
  });

  it('omits the process tree pressure row cleanly when absent on older daemons', () => {
    const el = renderCard(makeRuntimeMemory(undefined));
    expect(el.textContent).toContain('Root pressure');
    expect(el.textContent).not.toContain('Process tree pressure');
    expect(el.querySelector('[data-daemon-tree-pressure]')).toBeNull();
    expect(el.querySelector('[data-daemon-tree-partial]')).toBeNull();
  });

  it('renders localized root vs process tree pressure labels in zh-CN', () => {
    const el = renderCard(
      makeRuntimeMemory({
        level: 'soft',
        ratio: 0.55,
        source: 'rss',
        treeRssBytes: 550 * MiB,
        rootRssBytes: 180 * MiB,
        childrenRssBytes: 370 * MiB,
        treeRssRatio: 0.55,
        availableBytes: 1 * GiB,
        availableMemorySource: 'constrained',
        childrenSampled: 1,
        activeAcpChildren: 2,
        coverageComplete: false,
      }),
      'zh-CN',
    );

    expect(el.textContent).toContain('根进程内存压力');
    expect(el.textContent).toContain('进程树内存压力');
    expect(el.textContent).toContain('部分采样下界（已采样 1/2）');
    expect(el.textContent).toContain('根进程 180.0 MB + 子进程 370.0 MB');
  });
});
