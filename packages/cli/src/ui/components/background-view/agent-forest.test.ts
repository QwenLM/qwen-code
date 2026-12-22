/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  type AgentForestNode,
  computeAgentTreeInfo,
  computeUserBlockingIds,
  reorderChildrenUnderParents,
  registeredSubtreeUsage,
  treeRowPrefix,
} from './agent-forest.js';

interface TestNode extends AgentForestNode {
  kind: string;
  agentId?: string;
  label?: string;
}

function agent(agentId: string, overrides: Partial<TestNode> = {}): TestNode {
  return { kind: 'agent', agentId, ...overrides };
}

function idsOf(entries: readonly TestNode[]): Array<string | undefined> {
  return entries.map((e) => (e.kind === 'agent' ? e.agentId : e.kind));
}

describe('reorderChildrenUnderParents', () => {
  it('keeps a flat roster unchanged', () => {
    const entries = [agent('a'), agent('b'), agent('c')];
    expect(idsOf(reorderChildrenUnderParents(entries))).toEqual([
      'a',
      'b',
      'c',
    ]);
  });

  it('pulls a child from behind an interleaving sibling up under its parent', () => {
    // Registration order: P, Q, P-child — the panel bug this feature fixes.
    const entries = [
      agent('p'),
      agent('q'),
      agent('p-child', { parentAgentId: 'p' }),
    ];
    expect(idsOf(reorderChildrenUnderParents(entries))).toEqual([
      'p',
      'p-child',
      'q',
    ]);
  });

  it('orders a multi-level tree depth-first with siblings in input order', () => {
    const entries = [
      agent('root'),
      agent('child-1', { parentAgentId: 'root' }),
      agent('other-root'),
      agent('grandchild', { parentAgentId: 'child-1' }),
      agent('child-2', { parentAgentId: 'root' }),
    ];
    expect(idsOf(reorderChildrenUnderParents(entries))).toEqual([
      'root',
      'child-1',
      'grandchild',
      'child-2',
      'other-root',
    ]);
  });

  it('keeps non-agent entries at their exact positions', () => {
    const shell: TestNode = { kind: 'shell' };
    const dream: TestNode = { kind: 'dream' };
    const entries = [
      agent('p'),
      shell,
      agent('q'),
      agent('p-child', { parentAgentId: 'p' }),
      dream,
    ];
    const result = reorderChildrenUnderParents(entries);
    expect(idsOf(result)).toEqual(['p', 'shell', 'p-child', 'q', 'dream']);
  });

  it('treats an agent with an evicted parent as a root in input order', () => {
    const entries = [
      agent('a'),
      agent('orphan', { parentAgentId: 'gone' }),
      agent('b'),
    ];
    expect(idsOf(reorderChildrenUnderParents(entries))).toEqual([
      'a',
      'orphan',
      'b',
    ]);
  });

  it('does not drop members of a parent cycle', () => {
    const entries = [
      agent('x', { parentAgentId: 'y' }),
      agent('y', { parentAgentId: 'x' }),
      agent('z'),
    ];
    const result = reorderChildrenUnderParents(entries);
    expect(result).toHaveLength(3);
    expect(new Set(idsOf(result))).toEqual(new Set(['x', 'y', 'z']));
  });

  it('ignores a self-parent reference', () => {
    const entries = [agent('a', { parentAgentId: 'a' }), agent('b')];
    expect(idsOf(reorderChildrenUnderParents(entries))).toEqual(['a', 'b']);
  });
});

describe('computeAgentTreeInfo', () => {
  it('computes visible depth along the present parent chain', () => {
    const entries = [
      agent('root'),
      agent('child', { parentAgentId: 'root' }),
      agent('grandchild', { parentAgentId: 'child' }),
    ];
    const info = computeAgentTreeInfo(entries);
    expect(info.get('root')).toEqual({ visibleDepth: 0, orphaned: false });
    expect(info.get('child')).toEqual({ visibleDepth: 1, orphaned: false });
    expect(info.get('grandchild')).toEqual({
      visibleDepth: 2,
      orphaned: false,
    });
  });

  it('promotes an agent with an evicted parent to visible root and flags it', () => {
    const entries = [agent('orphan', { parentAgentId: 'gone' })];
    expect(computeAgentTreeInfo(entries).get('orphan')).toEqual({
      visibleDepth: 0,
      orphaned: true,
    });
  });

  it('counts depth up to the nearest missing ancestor only', () => {
    // grandparent evicted: parent is an orphaned root, child sits at depth 1.
    const entries = [
      agent('parent', { parentAgentId: 'gone' }),
      agent('child', { parentAgentId: 'parent' }),
    ];
    const info = computeAgentTreeInfo(entries);
    expect(info.get('parent')).toEqual({ visibleDepth: 0, orphaned: true });
    expect(info.get('child')).toEqual({ visibleDepth: 1, orphaned: false });
  });

  it('terminates on parent cycles', () => {
    // reorderChildrenUnderParents appends cycle members flat, so their
    // depth must be 0 — otherwise they'd indent under no rendered parent.
    const entries = [
      agent('x', { parentAgentId: 'y' }),
      agent('y', { parentAgentId: 'x' }),
    ];
    const info = computeAgentTreeInfo(entries);
    expect(info.get('x')).toEqual({ visibleDepth: 0, orphaned: false });
    expect(info.get('y')).toEqual({ visibleDepth: 0, orphaned: false });
  });
});

describe('computeUserBlockingIds', () => {
  it('tags a top-level foreground agent', () => {
    const entries = [
      agent('fg', { isBackgrounded: false, parentAgentId: null }),
    ];
    expect(computeUserBlockingIds(entries)).toEqual(new Set(['fg']));
  });

  it('never tags background agents', () => {
    const entries = [
      agent('bg', { isBackgrounded: true, parentAgentId: null }),
    ];
    expect(computeUserBlockingIds(entries).size).toBe(0);
  });

  it('does not tag a foreground child awaited by a background parent', () => {
    const entries = [
      agent('bg-parent', { isBackgrounded: true, parentAgentId: null }),
      agent('fg-child', { isBackgrounded: false, parentAgentId: 'bg-parent' }),
    ];
    expect(computeUserBlockingIds(entries).size).toBe(0);
  });

  it('tags a fully-foreground chain down from the top-level session', () => {
    const entries = [
      agent('fg-parent', { isBackgrounded: false, parentAgentId: null }),
      agent('fg-child', { isBackgrounded: false, parentAgentId: 'fg-parent' }),
    ];
    expect(computeUserBlockingIds(entries)).toEqual(
      new Set(['fg-parent', 'fg-child']),
    );
  });

  it('does not tag when an ancestor is missing from the visible set', () => {
    const entries = [
      agent('fg-child', { isBackgrounded: false, parentAgentId: 'gone' }),
    ];
    expect(computeUserBlockingIds(entries).size).toBe(0);
  });

  it('does not tag members of a parent cycle', () => {
    const entries = [
      agent('x', { isBackgrounded: false, parentAgentId: 'y' }),
      agent('y', { isBackgrounded: false, parentAgentId: 'x' }),
    ];
    expect(computeUserBlockingIds(entries).size).toBe(0);
  });

  it('treats a legacy entry without parentAgentId as top-level', () => {
    const entries = [agent('legacy', { isBackgrounded: false })];
    expect(computeUserBlockingIds(entries)).toEqual(new Set(['legacy']));
  });
});

describe('treeRowPrefix', () => {
  it('indents by visible depth with a marker on spawned rows', () => {
    expect(
      treeRowPrefix(agent('root'), { visibleDepth: 0, orphaned: false }),
    ).toBe('');
    expect(
      treeRowPrefix(agent('child', { parentAgentId: 'root' }), {
        visibleDepth: 1,
        orphaned: false,
      }),
    ).toBe('    ↳ ');
  });

  it('clamps the indent at TREE_INDENT_MAX_LEVELS for deep trees', () => {
    // Maintainer mutation-testing on #6191 found removing the clamp
    // survived the suite. A depth-4 row must indent 3 levels (12 spaces),
    // not 4 (16) — the detail view's level badge carries the exact depth.
    expect(
      treeRowPrefix(agent('deep', { parentAgentId: 'p3' }), {
        visibleDepth: 4,
        orphaned: false,
      }),
    ).toBe('            ↳ ');
  });
});

describe('registeredSubtreeUsage', () => {
  const root = {
    kind: 'agent',
    agentId: 'a',
    stats: { outputTokens: 0, toolUses: 0 },
  };

  it('includes every connected child once, even beyond the five-row cap', () => {
    const children = Array.from({ length: 6 }, (_, i) => ({
      kind: 'agent',
      agentId: String(i),
      parentAgentId: 'a',
      isBackgrounded: i % 2 === 0,
      stats: { outputTokens: 10, toolUses: 1 },
    }));
    const snapshot = [
      ...children,
      root,
      children[0],
      { ...children[0], agentId: 'sibling', parentAgentId: null },
      { ...children[0], agentId: 'orphan', parentAgentId: 'evicted' },
    ];
    expect(registeredSubtreeUsage('a', snapshot)).toEqual({
      size: 7,
      reporting: 7,
      outputTokens: 60,
      toolUses: 6,
    });
  });

  it('bounds cycles and distinguishes unknown counters from zeros', () => {
    expect(
      registeredSubtreeUsage('a', [
        { ...root, parentAgentId: 'b' },
        { kind: 'agent', agentId: 'b', parentAgentId: 'a' },
      ]),
    ).toEqual({ size: 2, reporting: 1, outputTokens: 0, toolUses: 0 });
  });
});
