/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { AcpSessionBridge } from './acp-session-bridge.js';
import { resolveDaemonMemoryBudget } from '@qwen-code/acp-bridge/daemonMemoryBudget';
import {
  buildDaemonStatusResponse,
  type BuildDaemonStatusOptions,
} from './daemon-status.js';
import {
  BASE_BRIDGE_SNAPSHOT,
  makeOptions,
} from './daemon-status.test-helpers.js';

function bridgeWith(snapshot: () => unknown): AcpSessionBridge {
  return {
    getDaemonStatusSnapshot: () => BASE_BRIDGE_SNAPSHOT,
    isChannelLive: () => true,
    getChildResourceSnapshot: snapshot,
    lastActivityAt: null,
  } as unknown as AcpSessionBridge;
}

describe('daemon status tree memory pressure', () => {
  it('is omitted when no child contributed a reading', async () => {
    const options = makeOptions();
    options.opts.daemonMemoryBudget = resolveDaemonMemoryBudget({
      availableMemoryMb: 1024,
      availableMemorySource: 'constrained',
    });
    const response = await buildDaemonStatusResponse('summary', options);
    expect(response.runtime.memory?.treePressure).toBeUndefined();
    expect(response.runtime.memory?.pressure.level).toBeDefined();
  });

  it('reports root plus sampled children against the resolved denominator', async () => {
    const bridge = bridgeWith(() => ({
      rssBytes: 900 * 1024 * 1024,
      cpuPercent: 1,
    }));
    const runtimes = [
      { workspaceId: 'w', workspaceCwd: '/work/status', bridge },
    ];
    const options = makeOptions();
    options.bridge = bridge;
    options.workspaceRegistry = {
      primary: { workspaceCwd: '/work/status', bridge },
      list: () => runtimes,
      listManaged: () => runtimes,
      listEntries: () => [{}],
    } as unknown as BuildDaemonStatusOptions['workspaceRegistry'];
    options.opts.daemonMemoryBudget = resolveDaemonMemoryBudget({
      availableMemoryMb: 1024,
      availableMemorySource: 'constrained',
    });

    const response = await buildDaemonStatusResponse('summary', options);
    const memory = response.runtime.memory!;
    expect(memory.treePressure).toMatchObject({
      rootRssBytes: memory.pressure.rssBytes,
      childrenRssBytes: 900 * 1024 * 1024,
      treeRssBytes: memory.pressure.rssBytes + 900 * 1024 * 1024,
      availableBytes: 1024 * 1024 * 1024,
      availableMemorySource: 'constrained',
      childrenSampled: 1,
      activeAcpChildren: 1,
      coverageComplete: true,
      source: 'rss',
      level: 'critical',
    });
    expect(memory.treePressure?.treeRssRatio).toBeCloseTo(
      memory.treePressure!.treeRssBytes / (1024 * 1024 * 1024),
      10,
    );
  });

  it('carries host source and incomplete coverage for partial sampling', async () => {
    const sampled = bridgeWith(() => ({
      rssBytes: 2 * 1024 * 1024 * 1024,
      cpuPercent: 1,
      children: 1,
    }));
    const unread = bridgeWith(() => undefined);
    const runtimes = [
      { workspaceId: 'a', workspaceCwd: '/work/status', bridge: sampled },
      { workspaceId: 'b', workspaceCwd: '/work/b', bridge: unread },
    ];
    const options = makeOptions();
    options.bridge = sampled;
    options.workspaceRegistry = {
      primary: { workspaceCwd: '/work/status', bridge: sampled },
      list: () => runtimes,
      listManaged: () => runtimes,
      listEntries: () => [{}, {}],
    } as unknown as BuildDaemonStatusOptions['workspaceRegistry'];
    options.opts.daemonMemoryBudget = resolveDaemonMemoryBudget({
      availableMemoryMb: 32_768,
      availableMemorySource: 'host',
    });

    const response = await buildDaemonStatusResponse('summary', options);
    expect(response.runtime.memory?.treePressure).toMatchObject({
      availableMemorySource: 'host',
      childrenSampled: 1,
      activeAcpChildren: 2,
      coverageComplete: false,
    });
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, -50 * 1024 * 1024])(
    'excludes invalid child RSS %s from coverage and treePressure',
    async (rssBytes) => {
      const bridge = bridgeWith(() => ({ rssBytes, children: 1 }));
      const runtimes = [
        { workspaceId: 'w', workspaceCwd: '/work/status', bridge },
      ];
      const options = makeOptions();
      options.bridge = bridge;
      options.workspaceRegistry = {
        primary: { workspaceCwd: '/work/status', bridge },
        list: () => runtimes,
        listManaged: () => runtimes,
        listEntries: () => [{}],
      } as unknown as BuildDaemonStatusOptions['workspaceRegistry'];
      options.opts.daemonMemoryBudget = resolveDaemonMemoryBudget({
        availableMemoryMb: 1024,
        availableMemorySource: 'constrained',
      });

      const response = await buildDaemonStatusResponse('summary', options);
      const memory = response.runtime.memory!;
      expect(memory.children).toMatchObject({ rssBytes: 0, sampled: 0 });
      expect(memory.treePressure).toBeUndefined();
      expect(memory.activeAcpChildren).toBe(1);
    },
  );

  it('keeps a valid zero child RSS reading as sampled coverage', async () => {
    const bridge = bridgeWith(() => ({ rssBytes: 0, children: 1 }));
    const runtimes = [
      { workspaceId: 'w', workspaceCwd: '/work/status', bridge },
    ];
    const options = makeOptions();
    options.bridge = bridge;
    options.workspaceRegistry = {
      primary: { workspaceCwd: '/work/status', bridge },
      list: () => runtimes,
      listManaged: () => runtimes,
      listEntries: () => [{}],
    } as unknown as BuildDaemonStatusOptions['workspaceRegistry'];
    options.opts.daemonMemoryBudget = resolveDaemonMemoryBudget({
      availableMemoryMb: 1024,
      availableMemorySource: 'host',
    });

    const response = await buildDaemonStatusResponse('summary', options);
    const memory = response.runtime.memory!;
    expect(memory.children).toMatchObject({ rssBytes: 0, sampled: 1 });
    expect(memory.treePressure).toMatchObject({
      childrenSampled: 1,
      activeAcpChildren: 1,
      childrenRssBytes: 0,
      treeRssBytes: memory.pressure.rssBytes,
      coverageComplete: true,
    });
  });
});
