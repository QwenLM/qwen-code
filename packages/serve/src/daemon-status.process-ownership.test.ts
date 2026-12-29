/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it } from 'vitest';
import { buildDaemonStatusResponse } from './daemon-status.js';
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
