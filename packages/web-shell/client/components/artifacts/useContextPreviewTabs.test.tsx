// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSessionActions } from '@qwen-code/web-shell/daemon-react-sdk';
import type { ArtifactPanelTab } from './ArtifactPanel';
import {
  bindSecondaryContextUsageActions,
  useContextPreviewTabs,
} from './useContextPreviewTabs';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let latestTabs: ArtifactPanelTab[] = [];
let latestApi: ReturnType<typeof useContextPreviewTabs> | undefined;

function Harness({ sessionId }: { sessionId?: string | null }) {
  const [tabs, setTabs] = useState<ArtifactPanelTab[]>([]);
  const tabsRef = useRef<ArtifactPanelTab[]>([]);
  tabsRef.current = tabs;
  latestTabs = tabs;
  const [, setActive] = useState('');
  const [, setOpen] = useState(false);
  latestApi = useContextPreviewTabs({
    sessionId: sessionId ?? 's-1',
    sessionActions: {
      getContextUsageItem: vi.fn(),
      getContextUsageMessages: vi.fn(),
    } as unknown as DaemonSessionActions,
    artifactPanelTabsRef: tabsRef,
    setArtifactPanelTabs: setTabs,
    setActiveArtifactPanelTabId: setActive,
    setArtifactPanelOpen: setOpen,
    closeArtifactPanelTabs: (ids) => {
      setTabs((current) => current.filter((tab) => !ids.has(tab.id)));
    },
    t: (key: string) => `t(${key})`,
  });
  return null;
}

const request = {
  category: 'systemPrompt',
  itemKey: 'base',
  label: 'System prompt',
} as const;

const itemResponse = {
  v: 1 as const,
  sessionId: 'sess-1',
  workspaceCwd: '/ws',
  item: {
    category: 'systemPrompt' as const,
    itemKey: 'base',
    title: 'System prompt',
    format: 'markdown' as const,
    content: 'system prompt body',
    estimatedTokens: 3,
    byteLength: 18,
    totalBytes: 18,
    truncated: false,
  },
};

afterEach(() => {
  latestApi = undefined;
  latestTabs = [];
  document.body.innerHTML = '';
});

describe('useContextPreviewTabs', () => {
  it('closes context-item preview tabs by session and pane ownership', () => {
    const root = createRoot(
      document.body.appendChild(document.createElement('div')),
    );
    act(() => root.render(<Harness />));
    const read = vi.fn();

    act(() => {
      latestApi!.openContextPreview(request, 'sess-1', read, true);
      latestApi!.openContextPreview(
        { category: 'systemPrompt', itemKey: 'base', label: 'Second' },
        'sess-2',
        read,
        false,
      );
    });
    expect(latestTabs.map((tab) => tab.id)).toEqual([
      'context-item:sess-1:systemPrompt:base:all',
      'context-item:sess-2:systemPrompt:base:all',
    ]);

    act(() => latestApi!.closeUsageTabs(undefined, true));
    expect(latestTabs.map((tab) => tab.id)).toEqual([
      'context-item:sess-2:systemPrompt:base:all',
    ]);

    act(() => {
      latestApi!.openContextPreview(request, 'sess-1', read, false);
    });
    act(() => latestApi!.closeUsageTabs(['sess-1']));
    expect(latestTabs.map((tab) => tab.id)).toEqual([
      'context-item:sess-2:systemPrompt:base:all',
    ]);
    act(() => latestApi!.closeUsageTabs(['sess-2']));
    expect(latestTabs).toHaveLength(0);
    act(() => root.unmount());
  });

  it('opens the messages inspector tab with the translated title', () => {
    const root = createRoot(
      document.body.appendChild(document.createElement('div')),
    );
    act(() => root.render(<Harness />));
    const readMessages = vi.fn() as unknown as NonNullable<
      DaemonSessionActions['getContextUsageMessages']
    >;
    const readItem = vi.fn() as unknown as NonNullable<
      DaemonSessionActions['getContextUsageItem']
    >;
    act(() =>
      latestApi!.openContextMessages!('sess-1', readMessages, readItem),
    );
    expect(
      latestTabs.find((tab) => tab.kind === 'context_messages'),
    ).toMatchObject({
      id: 'context-messages:sess-1',
      title: 't(contextUsage.messages)',
      sessionId: 'sess-1',
    });
    act(() => root.unmount());
  });

  it('keeps secondary context-usage item reads gated by the live session capability', async () => {
    const client = {
      sessionContextUsage: vi.fn().mockResolvedValue({ sessionId: 'pane' }),
      sessionContextUsageItem: vi.fn().mockResolvedValue(itemResponse),
      sessionContextUsageMessages: vi.fn(),
    };
    const withoutCapability = {
      getContextUsage: vi.fn(),
    } as unknown as DaemonSessionActions;
    const boundWithout = bindSecondaryContextUsageActions(
      withoutCapability,
      'pane',
      client,
    );
    expect(boundWithout.getContextUsageItem).toBeUndefined();
    expect(client.sessionContextUsageItem).not.toHaveBeenCalled();

    const liveRead = vi.fn();
    const withCapability = {
      ...withoutCapability,
      getContextUsageItem: liveRead,
    } as unknown as DaemonSessionActions;
    const boundWith = bindSecondaryContextUsageActions(
      withCapability,
      'pane',
      client,
    );
    Object.assign(withoutCapability, { getContextUsageItem: liveRead });
    expect(boundWithout.getContextUsageItem).toBeDefined();
    Object.assign(withoutCapability, { getContextUsageItem: undefined });
    expect(boundWithout.getContextUsageItem).toBeUndefined();
    await boundWith.getContextUsageItem!({
      category: 'systemPrompt',
      itemKey: 'base',
    });
    expect(client.sessionContextUsageItem).toHaveBeenCalledWith('pane', {
      category: 'systemPrompt',
      itemKey: 'base',
    });
    await boundWith.getContextUsage!({ detail: true });
    expect(client.sessionContextUsage).toHaveBeenCalledWith('pane', {
      detail: true,
    });
  });

  it('replaces a failed preview tab so Inspect retries in place', async () => {
    const root = createRoot(
      document.body.appendChild(document.createElement('div')),
    );
    act(() => root.render(<Harness />));
    const read = vi
      .fn()
      .mockRejectedValueOnce(new Error('failed'))
      .mockResolvedValueOnce(itemResponse) as unknown as NonNullable<
      DaemonSessionActions['getContextUsageItem']
    >;

    act(() => latestApi!.openContextPreview(request, 'sess-1', read, true));
    const first = latestTabs[0];
    expect(first?.kind).toBe('file');
    if (first?.kind !== 'file') throw new Error('expected file tab');
    await act(async () => {
      expect(await first.contextPreview!.read()).toBeNull();
    });
    expect(first.contextPreview!.failed).toBe(true);

    act(() => latestApi!.openContextPreview(request, 'sess-1', read, true));
    const second = latestTabs[0];
    expect(second).not.toBe(first);
    if (second?.kind !== 'file') throw new Error('expected file tab');
    expect(second.contextPreview!.failed).toBe(false);
    await act(async () => {
      expect(await second.contextPreview!.read()).toEqual(itemResponse.item);
    });
    expect(read).toHaveBeenCalledTimes(2);
    act(() => root.unmount());
  });
});
