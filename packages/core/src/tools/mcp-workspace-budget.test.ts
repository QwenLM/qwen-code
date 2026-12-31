/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { McpBudgetEvent, McpBudgetMode } from './mcp-client-manager.js';
import { WorkspaceMcpBudget } from './mcp-workspace-budget.js';

/** A budget; the `onEvent` key is present only when a listener is given. */
const mk = (clientBudget: number, mode: McpBudgetMode, onEvent?: () => void) =>
  new WorkspaceMcpBudget({ clientBudget, mode, ...(onEvent && { onEvent }) });

/** One holder per server name, as if each name had a single connection. */
const holders = new Map<string, object>();
const holderOf = (name: string) => {
  if (!holders.has(name)) holders.set(name, {});
  return holders.get(name)!;
};
const hold = (budget: WorkspaceMcpBudget, name: string) =>
  budget.hold(name, holderOf(name));
const drop = (budget: WorkspaceMcpBudget, name: string) =>
  budget.drop(name, holderOf(name));
const reserve = (budget: WorkspaceMcpBudget, ...names: string[]) =>
  names.forEach((name) => hold(budget, name));

describe('WorkspaceMcpBudget', () => {
  describe('hold', () => {
    it('returns reserved on first acquire of a name', () => {
      const budget = mk(3, 'enforce');
      expect(hold(budget, 'foo')).toBe('reserved');
      expect(budget.getReservedCount()).toBe(1);
    });

    it('returns already_held on second acquire of same name', () => {
      const budget = mk(3, 'enforce');
      hold(budget, 'foo');
      expect(hold(budget, 'foo')).toBe('already_held');
      expect(budget.getReservedCount()).toBe(1);
    });

    it('returns refused under enforce mode when cap is full', () => {
      const budget = mk(2, 'enforce');
      expect(hold(budget, 'a')).toBe('reserved');
      expect(hold(budget, 'b')).toBe('reserved');
      expect(hold(budget, 'c')).toBe('refused');
      expect(budget.getReservedCount()).toBe(2);
    });

    it('still reserves under warn mode past cap (measure-only)', () => {
      const budget = mk(2, 'warn');
      reserve(budget, 'a', 'b');
      expect(hold(budget, 'c')).toBe('reserved');
      expect(budget.getReservedCount()).toBe(3);
    });

    it('off mode is a no-op (no slot tracked)', () => {
      const budget = mk(1, 'off');
      expect(hold(budget, 'a')).toBe('reserved');
      expect(budget.getReservedCount()).toBe(0);
    });
  });

  describe('drop', () => {
    it('frees the slot when its only holder drops it', () => {
      const budget = mk(2, 'enforce');
      hold(budget, 'foo');
      drop(budget, 'foo');
      expect(budget.getReservedCount()).toBe(0);
    });

    it('ignores a name or a holder that does not hold the slot', () => {
      const budget = mk(2, 'enforce');
      drop(budget, 'never-reserved');
      hold(budget, 'foo');
      budget.drop('foo', {});
      expect(budget.getReservedSlots()).toEqual(['foo']);
    });

    it('frees capacity for a fresh reservation', () => {
      const budget = mk(2, 'enforce');
      reserve(budget, 'a', 'b');
      expect(hold(budget, 'c')).toBe('refused');
      drop(budget, 'a');
      expect(hold(budget, 'c')).toBe('reserved');
    });

    it('keeps the slot until the last holder of the name drops it', () => {
      const budget = mk(1, 'enforce');
      const first = {};
      const second = {};
      expect(budget.hold('foo', first)).toBe('reserved');
      expect(budget.hold('foo', second)).toBe('already_held');
      budget.drop('foo', first);
      expect(hold(budget, 'other')).toBe('refused');
      budget.drop('foo', second);
      expect(hold(budget, 'other')).toBe('reserved');
    });

    it('does not let a refused holder free the slot later', () => {
      const budget = mk(1, 'enforce');
      hold(budget, 'a');
      const refused = {};
      expect(budget.hold('b', refused)).toBe('refused');
      budget.drop('b', refused);
      budget.drop('a', refused);
      expect(budget.getReservedSlots()).toEqual(['a']);
    });
  });

  describe('wouldExceed', () => {
    it('is true only for a new name at the cap', () => {
      const budget = mk(1, 'warn');
      expect(budget.wouldExceed('a')).toBe(false);
      hold(budget, 'a');
      expect(budget.wouldExceed('a')).toBe(false);
      expect(budget.wouldExceed('b')).toBe(true);
      expect(mk(1, 'off').wouldExceed('b')).toBe(false);
    });
  });

  describe('hysteresis warning', () => {
    it('fires once on upward 75% crossing', () => {
      const onEvent = vi.fn();
      const budget = mk(4, 'enforce', onEvent);
      reserve(budget, 'a', 'b'); // 25%, 50% — no fire
      expect(onEvent).not.toHaveBeenCalled();
      hold(budget, 'c'); // 75% — fires
      expect(onEvent).toHaveBeenCalledTimes(1);
      expect(onEvent.mock.calls[0]?.[0]).toMatchObject({
        kind: 'budget_warning',
        reservedCount: 3,
        budget: 4,
        thresholdRatio: 0.75,
      });
    });

    it('does not re-fire while above threshold', () => {
      const onEvent = vi.fn();
      // 'c' reaches 75% and fires once; 'd' at 100% does not fire.
      reserve(mk(4, 'enforce', onEvent), 'a', 'b', 'c', 'd');
      expect(onEvent).toHaveBeenCalledTimes(1);
    });

    it('re-arms only after dropping below 37.5%', () => {
      const onEvent = vi.fn();
      const budget = mk(4, 'enforce', onEvent);
      reserve(budget, 'a', 'b', 'c'); // 75% — fires
      drop(budget, 'a'); // 50% — still over 37.5%, doesn't re-arm
      drop(budget, 'b'); // 25% — drops below 37.5%, re-arms
      hold(budget, 'a'); // 50% — armed but below 75%, no fire
      hold(budget, 'b'); // 75% — fires again
      expect(onEvent).toHaveBeenCalledTimes(2);
    });

    it('off mode is a hard no-op (no events ever)', () => {
      const onEvent = vi.fn();
      reserve(mk(1, 'off', onEvent), 'a', 'b', 'c');
      expect(onEvent).not.toHaveBeenCalled();
    });
  });

  describe('refused batch coalescing', () => {
    it('coalesces per-pass refusals into one refused_batch event', () => {
      const onEvent = vi.fn();
      const budget = mk(1, 'enforce', onEvent);
      budget.beginBulkPass();
      hold(budget, 'a'); // reserved
      onEvent.mockClear(); // ignore the warning event from a's reservation
      hold(budget, 'b'); // refused
      budget.recordRefusal('b', 'stdio');
      hold(budget, 'c'); // refused
      budget.recordRefusal('c', 'sse');
      hold(budget, 'd'); // refused
      budget.recordRefusal('d', 'stdio');
      // No event yet — bulk pass open.
      expect(onEvent).not.toHaveBeenCalled();
      budget.endBulkPass();
      expect(onEvent).toHaveBeenCalledTimes(1);
      expect(onEvent.mock.calls[0]?.[0]).toMatchObject({
        kind: 'refused_batch',
        budget: 1,
        mode: 'enforce',
      });
      const batch = onEvent.mock.calls[0]?.[0] as McpBudgetEvent & {
        refusedServers: Array<{ name: string; transport: string }>;
      };
      expect(batch.refusedServers.map((r) => r.name)).toEqual(['b', 'c', 'd']);
    });

    it('exposes refused names via getRefusedServerNames', () => {
      const budget = mk(1, 'enforce');
      budget.beginBulkPass();
      hold(budget, 'a');
      budget.recordRefusal('b', 'stdio');
      budget.recordRefusal('c', 'stdio');
      budget.endBulkPass();
      expect(budget.getRefusedServerNames()).toEqual(['b', 'c']);
    });

    it('stops reporting a server as refused once it has a slot', () => {
      const budget = mk(1, 'enforce');
      hold(budget, 'a');
      expect(hold(budget, 'b')).toBe('refused');
      budget.recordRefusal('b', 'stdio');
      expect(budget.getRefusedServerNames()).toEqual(['b']);
      drop(budget, 'a');
      expect(hold(budget, 'b')).toBe('reserved');
      expect(budget.getRefusedServerNames()).toEqual([]);
    });

    it('clears refused names at start of next bulk pass', () => {
      const budget = mk(1, 'enforce');
      budget.beginBulkPass();
      hold(budget, 'a');
      budget.recordRefusal('b', 'stdio');
      budget.endBulkPass();
      expect(budget.getRefusedServerNames()).toEqual(['b']);
      budget.beginBulkPass();
      // Snapshot path between begin and end should see empty.
      expect(budget.getRefusedServerNames()).toEqual([]);
      budget.endBulkPass();
    });
  });

  describe('getters', () => {
    it('reports configured mode + budget unchanged', () => {
      const budget = mk(5, 'warn');
      expect(budget.getMode()).toBe('warn');
      expect(budget.getBudget()).toBe(5);
    });

    it('returns fresh array from getReservedSlots', () => {
      const budget = mk(3, 'enforce');
      reserve(budget, 'a', 'b');
      budget.getReservedSlots().push('mutate-me');
      expect(budget.getReservedSlots()).toEqual(['a', 'b']);
    });
  });
});
