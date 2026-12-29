/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it } from 'vitest';
import {
  buildDaemonStatusResponse,
  type BuildDaemonStatusOptions,
} from './daemon-status.js';
import {
  BASE_WORKSPACE,
  BASE_BRIDGE_SNAPSHOT,
  makeOptions,
} from './daemon-status.test-helpers.js';

it('excludes conflicting roots from full and keeps process details out of summary and health', async () => {
  const root = { sessionId: 'one', agentId: null, pid: 12345 };
  const worker = {
    pid: 12346,
    sessionIds: ['one'],
    sampledAt: Date.now(),
    shellRoots: [root, root, { ...root, pid: process.pid }],
  };
  const options = makeOptions({
    bridgeSnapshot: { ...BASE_BRIDGE_SNAPSHOT, legacyWorkers: [worker] },
  });
  expect(
    (await buildDaemonStatusResponse('full', options)).full?.processOwnership,
  ).toEqual([{ ...worker, workspaceCwd: BASE_WORKSPACE, shellRoots: [] }]);
  for (const detail of ['summary', 'health'] as const)
    expect(
      JSON.stringify(await buildDaemonStatusResponse(detail, options)),
    ).not.toContain('processOwnership');
});

it('omits a worker PID that conflicts across workspace snapshots', async () => {
  const worker = {
    pid: 12346,
    sessionIds: ['one'],
    sampledAt: Date.now(),
    shellRoots: [],
  };
  const options = makeOptions({
    bridgeSnapshot: { ...BASE_BRIDGE_SNAPSHOT, legacyWorkers: [worker] },
  });
  const secondaryBridge = {
    getDaemonStatusSnapshot: () => ({
      ...BASE_BRIDGE_SNAPSHOT,
      legacyWorkers: [{ ...worker, sessionIds: ['two'] }],
    }),
    lastActivityAt: null,
  };
  const primaryRuntime = {
    workspaceId: 'one',
    workspaceCwd: '/work/one',
    primary: true,
    trusted: true,
    bridge: options.bridge,
  };
  const secondaryRuntime = {
    workspaceId: 'two',
    workspaceCwd: '/work/two',
    primary: false,
    trusted: true,
    bridge: secondaryBridge,
  };
  options.workspaceRegistry = {
    list: () => [primaryRuntime, secondaryRuntime],
    listAll: () => [primaryRuntime, secondaryRuntime],
    listManaged: () => [primaryRuntime, secondaryRuntime],
    listEntries: () => [],
    listAllEntries: () => [],
  } as unknown as BuildDaemonStatusOptions['workspaceRegistry'];
  expect(
    (await buildDaemonStatusResponse('full', options)).full?.processOwnership,
  ).toEqual([]);
});
