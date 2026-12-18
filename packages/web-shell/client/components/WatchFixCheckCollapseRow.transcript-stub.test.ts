import { describe, expect, it } from 'vitest';
import * as stub from './WatchFixCheckCollapseRow.transcript-stub';

describe('WatchFixCheckCollapseRow transcript stub', () => {
  it('keeps the hook contract used by MessageList in static exports', () => {
    const hook = stub.useWatchFixCheckCollapse();
    expect(typeof hook.reset).toBe('function');
    expect(typeof hook.apply).toBe('function');
    expect(typeof hook.expandForAnchor).toBe('function');
    expect(typeof hook.expandContainer).toBe('function');
    expect(typeof hook.renderRow).toBe('function');
    expect(hook.expandForAnchor()).toBe(false);
    expect(hook.expandContainer()).toBe(false);
    expect(hook.renderRow()).toBeNull();
  });

  it('keeps status classification and non-matching fallback without collapsing checks', () => {
    expect(stub.isStatusCollapseType('turn_collapse')).toBe(true);
    expect(stub.isStatusCollapseType('background_round_collapse')).toBe(true);
    expect(stub.isStatusCollapseType('watch_fix_check_collapse')).toBe(true);
    expect(stub.isStatusCollapseType('watch_fix_round')).toBe(true);
    expect(stub.isStatusCollapseType('message')).toBe(false);
    expect(stub.isWatchFixDisplayItem({ type: 'watch_fix_round' })).toBe(false);
    expect(stub.hasWatchFixTrigger()).toBe(false);
    const items = [{ type: 'message' }];
    expect(stub.preserveTurnCollapseMarkers(items)).toBe(items);
    expect(stub.getWatchFixTurnId()).toBe('');
    expect(stub.activeWatchFixExecutionKey()).toBeNull();
    expect(stub.matchesCollapsedWatchFixMessage()).toBe(false);
  });
});
