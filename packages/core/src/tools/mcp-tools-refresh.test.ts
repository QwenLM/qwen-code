/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { DiscoveredMCPTool } from './mcp-tool.js';
import { McpToolsRefresh } from './mcp-tools-refresh.js';

function tools(...names: string[]): DiscoveredMCPTool[] {
  return names.map((name) => ({ name })) as unknown as DiscoveredMCPTool[];
}

/** Lets every queued promise callback run. */
function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function setup() {
  const listings: Array<{
    resolve: (tools: DiscoveredMCPTool[]) => void;
    reject: (error: unknown) => void;
  }> = [];
  const listTools = vi.fn(
    () =>
      new Promise<DiscoveredMCPTool[]>((resolve, reject) => {
        listings.push({ resolve, reject });
      }),
  );
  const onError = vi.fn();
  const applied: string[][] = [];
  const apply = vi.fn((list: DiscoveredMCPTool[]) => {
    applied.push(list.map((tool) => tool.name));
  });
  const refresh = new McpToolsRefresh(listTools, onError);
  return { refresh, listTools, listings, onError, apply, applied };
}

describe('McpToolsRefresh', () => {
  it('waits for the owner to apply the initial discovery', async () => {
    const { refresh, listTools, listings, apply, applied } = setup();
    refresh.listingStarted();
    refresh.notify();
    await flush();
    expect(listTools).not.toHaveBeenCalled();

    refresh.install(apply);
    expect(listTools).toHaveBeenCalledTimes(1);
    listings[0].resolve(tools('a', 'b'));
    await flush();
    expect(applied).toEqual([['a', 'b']]);
  });

  it('does not list at install when nothing changed', () => {
    const { refresh, listTools, apply } = setup();
    refresh.listingStarted();
    refresh.install(apply);
    expect(listTools).not.toHaveBeenCalled();
  });

  it('drops a change made before the initial listing started', () => {
    const { refresh, listTools, apply } = setup();
    refresh.notify();
    refresh.listingStarted();
    refresh.install(apply);
    expect(listTools).not.toHaveBeenCalled();
  });

  it('folds a burst of notifications into one more listing', async () => {
    const { refresh, listTools, listings, apply, applied } = setup();
    refresh.install(apply);
    refresh.notify();
    for (let i = 0; i < 10; i++) refresh.notify();
    expect(listTools).toHaveBeenCalledTimes(1);

    listings[0].resolve(tools('a'));
    await flush();
    expect(listTools).toHaveBeenCalledTimes(2);
    listings[1].resolve(tools('a', 'b'));
    await flush();
    expect(listTools).toHaveBeenCalledTimes(2);
    expect(applied).toEqual([['a'], ['a', 'b']]);
  });

  it('applies the listing that started after the last notification last', async () => {
    const { refresh, listings, apply, applied } = setup();
    refresh.install(apply);
    refresh.notify();
    refresh.notify();
    // The first listing answers late, with the list from before the change.
    listings[0].resolve(tools('old'));
    await flush();
    listings[1].resolve(tools('new'));
    await flush();
    expect(applied).toEqual([['old'], ['new']]);
  });

  it('reports a failed listing and lists again on the next change', async () => {
    const { refresh, listTools, listings, onError, apply, applied } = setup();
    refresh.install(apply);
    refresh.notify();
    const error = new Error('tools/list failed');
    listings[0].reject(error);
    await flush();
    expect(onError).toHaveBeenCalledWith(error);
    expect(applied).toEqual([]);

    refresh.notify();
    expect(listTools).toHaveBeenCalledTimes(2);
    listings[1].resolve(tools('a'));
    await flush();
    expect(applied).toEqual([['a']]);
  });

  it('lists again after a failure when a change is pending', async () => {
    const { refresh, listTools, listings, apply, applied } = setup();
    refresh.install(apply);
    refresh.notify();
    refresh.notify();
    listings[0].reject(new Error('tools/list failed'));
    await flush();
    expect(listTools).toHaveBeenCalledTimes(2);
    listings[1].resolve(tools('a'));
    await flush();
    expect(applied).toEqual([['a']]);
  });

  it('reports an apply that throws and keeps refreshing', async () => {
    const { refresh, listTools, listings, onError } = setup();
    const error = new Error('apply failed');
    refresh.install(() => {
      throw error;
    });
    refresh.notify();
    listings[0].resolve(tools('a'));
    await flush();
    expect(onError).toHaveBeenCalledWith(error);

    refresh.notify();
    expect(listTools).toHaveBeenCalledTimes(2);
  });

  it('drops a listing that ends after close, and ignores later changes', async () => {
    const { refresh, listTools, listings, onError, apply } = setup();
    refresh.install(apply);
    refresh.notify();
    refresh.notify();
    refresh.close();
    listings[0].resolve(tools('a'));
    await flush();
    expect(apply).not.toHaveBeenCalled();
    expect(listTools).toHaveBeenCalledTimes(1);

    refresh.notify();
    expect(listTools).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
  });
});
