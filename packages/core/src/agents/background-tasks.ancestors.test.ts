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
  register('early', 'late', 2);
  register('late', 'root', 1);
  expect(registry.getAncestorAgentIds('early')).toEqual(['late', 'root']);
  registry.unregisterForeground('late');
  expect(registry.getAncestorAgentIds('early')).toEqual(['late', 'root']);
  register('self', 'self', 1);

  expect(registry.getAncestorAgentIds('leaf')).toEqual(['mid', 'root']);
  expect(registry.getAncestorAgentIds('root')).toEqual([]);
  expect(registry.getAncestorAgentIds('orphan')).toEqual(['gone']);
  registry.unregisterForeground('mid');
  expect(registry.getAncestorAgentIds('leaf')).toEqual(['mid', 'root']);
  expect(registry.getAncestorAgentIds('unknown')).toEqual([]);
  expect(registry.getAncestorAgentIds('cycle-a')).toEqual(['cycle-b']);
  expect(registry.getAncestorAgentIds('cycle-b')).toEqual(['cycle-a']);
  expect(registry.getAncestorAgentIds('self')).toEqual([]);
});

it.each(['restart', 'resume'])(
  'preserves the chain past a removed parent on %s',
  (mode) => {
    const registry = new BackgroundTaskRegistry();
    function add(agentId: string, parentAgentId?: string) {
      return registry.register({
        agentId,
        description: agentId,
        parentAgentId,
        isBackgrounded: agentId !== 'mid',
        status: 'running',
        startTime: 1,
        abortController: new AbortController(),
        outputFile: `/tmp/${agentId}.jsonl`,
      });
    }
    add('root');
    add('mid', 'root');
    const leaf = add('leaf', 'mid');
    registry.complete('leaf', 'done');
    registry.unregisterForeground('mid');
    if (mode === 'restart')
      expect(
        registry.restartCompletedAgent('leaf', new AbortController()),
      ).toBeDefined();
    else
      registry.register({
        ...leaf,
        status: 'running',
        abortController: new AbortController(),
      });
    expect(registry.getAncestorAgentIds('leaf')).toEqual(['mid', 'root']);
    for (const parent of [undefined, leaf.agentId]) {
      const moved = registry.register({ ...leaf, parentAgentId: 'other' });
      expect(registry.getAncestorAgentIds('leaf')).toEqual(['other']);
      // Reuse the exact object carrying the cached chain.
      moved.parentAgentId = parent;
      registry.register(moved);
      expect(registry.getAncestorAgentIds('leaf')).toEqual([]);
    }
  },
);
