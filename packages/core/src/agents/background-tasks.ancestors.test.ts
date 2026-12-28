/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it } from 'vitest';
import { BackgroundTaskRegistry } from './background-tasks.js';

it('keeps launch ancestry across gaps without introducing cycles', () => {
  const registry = new BackgroundTaskRegistry();
  function register(agentId: string, parentAgentId?: string, depth = 0) {
    registry.register({
      agentId,
      parentAgentId,
      depth,
      description: agentId,
      status: 'running',
      startTime: Date.now(),
      abortController: new AbortController(),
      outputFile: `/tmp/${agentId}.jsonl`,
      isBackgrounded: depth === 0,
    });
  }
  register('root');
  register('mid', 'root', 1);
  register('leaf', 'mid', 2);
  register('orphan', 'gone', 1);
  register('cycle-a', 'cycle-b', 1);
  register('cycle-b', 'cycle-a', 2);
  register('self', 'self', 1);

  expect(registry.getAncestorAgentIds('leaf')).toEqual(['mid', 'root']);
  expect(registry.getAncestorAgentIds('root')).toEqual([]);
  expect(registry.getAncestorAgentIds('orphan')).toEqual(['gone']);
  registry.unregisterForeground('mid');
  expect(registry.getAncestorAgentIds('leaf')).toEqual(['mid', 'root']);
  expect(registry.getAncestorAgentIds('unknown')).toEqual([]);
  expect(registry.getAncestorAgentIds('cycle-a')).toEqual(['cycle-b']);
  expect(registry.getAncestorAgentIds('self')).toEqual([]);
});
