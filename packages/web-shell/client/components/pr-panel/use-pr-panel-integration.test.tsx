// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';

afterEach(cleanup);
import { WORKSPACE_GITHUB_PR_DECISION_CAPABILITY } from '@qwen-code/sdk/daemon';
import { openPrPanel } from './pr-link';
import type { PrPanelTabData } from './pr-tab-persistence';
import {
  canRestorePrPanelTab,
  restorePrPanelTab,
  usePrPanelIntegration,
} from './use-pr-panel-integration';

const mockCapabilitiesRef = {
  current: {
    features: [WORKSPACE_GITHUB_PR_DECISION_CAPABILITY],
    workspaces: [{ id: 'ws-1', cwd: '/repo/main' }],
  } as
    | {
        features?: string[];
        workspaces?: Array<{ id: string; cwd: string }>;
      }
    | undefined,
};

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({
    capabilities: mockCapabilitiesRef.current,
  }),
}));

type TestTab = PrPanelTabData | { id: string; kind: 'files'; title: string };

describe('usePrPanelIntegration', () => {
  beforeEach(() => {
    mockCapabilitiesRef.current = {
      features: [WORKSPACE_GITHUB_PR_DECISION_CAPABILITY],
      workspaces: [{ id: 'ws-1', cwd: '/repo/main' }],
    };
  });

  it('opens and deduplicates PR tabs, syncs metadata, and listens to OPEN_PR_PANEL_EVENT', () => {
    let tabs: TestTab[] = [{ id: 'files', kind: 'files', title: 'Files' }];
    const setArtifactPanelTabs = vi.fn(
      (updater: TestTab[] | ((prev: TestTab[]) => TestTab[])) => {
        tabs = typeof updater === 'function' ? updater(tabs) : updater;
      },
    );
    const setActiveArtifactPanelTabId = vi.fn();
    const setArtifactPanelWidth = vi.fn();
    const setArtifactPanelOpen = vi.fn();
    const setArtifactPanelFullscreen = vi.fn();
    const closeArtifactPanel = vi.fn();
    const onReturnToEditor = vi.fn();

    const { result } = renderHook(() =>
      usePrPanelIntegration<TestTab>({
        managedMode: false,
        activeWorkspaceCwd: '/repo/main',
        activeSessionId: 'sess-1',
        artifactPanelOpenRef: { current: false },
        useFloatingArtifactPanel: false,
        getDefaultPanelWidth: () => 560,
        setArtifactPanelTabs,
        setActiveArtifactPanelTabId,
        setArtifactPanelWidth,
        setArtifactPanelOpen,
        setArtifactPanelFullscreen,
        closeArtifactPanel,
        onReturnToEditor,
      }),
    );

    expect(result.current.openPrLink).not.toBeNull();

    let handled = false;
    act(() => {
      handled =
        result.current.openPrLink?.({
          prNumber: 21419,
          prUrl: 'https://github.com/QwenLM/qwen-code/pull/21419',
          repo: 'QwenLM/qwen-code',
          section: 'summary',
        }) ?? false;
    });

    expect(handled).toBe(true);
    expect(setArtifactPanelOpen).toHaveBeenCalledWith(true);
    expect(setActiveArtifactPanelTabId).toHaveBeenCalledWith(
      'pr:qwenlm/qwen-code#21419',
    );
    const openedTab = tabs.find(
      (item): item is PrPanelTabData => item.kind === 'pr',
    );
    expect(openedTab).toMatchObject({
      id: 'pr:qwenlm/qwen-code#21419',
      title: '#21419',
      workspaceCwd: '/repo/main',
      workspaceId: 'ws-1',
      gitSessionId: 'sess-1',
    });

    act(() => {
      result.current.updateTabMeta('pr:qwenlm/qwen-code#21419', {
        title: 'test(core): tolerate fallback binary',
        state: 'open',
        isDraft: true,
        checks: 'passing',
      });
    });

    const updatedTab = tabs.find(
      (item): item is PrPanelTabData => item.kind === 'pr',
    );
    expect(updatedTab?.title).toBe(
      '#21419 test(core): tolerate fallback binary',
    );
    expect(updatedTab?.prState).toBe('draft');

    act(() => {
      openPrPanel({
        prNumber: 21419,
        prUrl: 'https://github.com/QwenLM/qwen-code/pull/21419',
        repo: 'QwenLM/qwen-code',
        section: 'changes',
        fragment: 'issuecomment-9',
      });
    });

    const prTabs = tabs.filter((item) => item.kind === 'pr');
    expect(prTabs).toHaveLength(1);
    expect(prTabs[0]).toMatchObject({
      title: '#21419 test(core): tolerate fallback binary',
      prState: 'draft',
      initialSection: 'changes',
      initialFragment: 'issuecomment-9',
      navigationSeq: 2,
    });
  });

  it('opens with explicit request.workspaceCwd even when activeWorkspaceCwd is absent, and fails closed if both are missing', () => {
    let tabs: TestTab[] = [];
    const setArtifactPanelTabs = vi.fn(
      (updater: TestTab[] | ((prev: TestTab[]) => TestTab[])) => {
        tabs = typeof updater === 'function' ? updater(tabs) : updater;
      },
    );
    const { result } = renderHook(() =>
      usePrPanelIntegration<TestTab>({
        managedMode: false,
        activeWorkspaceCwd: undefined,
        activeSessionId: undefined,
        artifactPanelOpenRef: { current: false },
        useFloatingArtifactPanel: false,
        getDefaultPanelWidth: () => 560,
        setArtifactPanelTabs,
        setActiveArtifactPanelTabId: vi.fn(),
        setArtifactPanelWidth: vi.fn(),
        setArtifactPanelOpen: vi.fn(),
        setArtifactPanelFullscreen: vi.fn(),
        closeArtifactPanel: vi.fn(),
        onReturnToEditor: vi.fn(),
      }),
    );

    expect(
      result.current.openPrLink?.({
        prNumber: 77,
        prUrl: 'https://github.com/org/repo/pull/77',
      }),
    ).toBe(false);
    expect(tabs).toHaveLength(0);

    let opened = false;
    act(() => {
      opened =
        result.current.openPrLink?.({
          prNumber: 77,
          prUrl: 'https://github.com/org/repo/pull/77',
          workspaceCwd: '/repo/main',
        }) ?? false;
    });
    expect(opened).toBe(true);
    expect(tabs).toHaveLength(1);
  });

  it('disables PR panel opener in managed mode or when decision capability is missing', () => {
    const shared = {
      activeWorkspaceCwd: '/repo/main',
      activeSessionId: 'sess-1',
      artifactPanelOpenRef: { current: false },
      useFloatingArtifactPanel: false,
      getDefaultPanelWidth: () => 560,
      setArtifactPanelTabs: vi.fn(),
      setActiveArtifactPanelTabId: vi.fn(),
      setArtifactPanelWidth: vi.fn(),
      setArtifactPanelOpen: vi.fn(),
      setArtifactPanelFullscreen: vi.fn(),
      closeArtifactPanel: vi.fn(),
      onReturnToEditor: vi.fn(),
    };

    const { result: managed } = renderHook(() =>
      usePrPanelIntegration<TestTab>({ ...shared, managedMode: true }),
    );
    expect(managed.current.openPrLink).toBeNull();
    expect(managed.current.insertChatText).toBeNull();

    mockCapabilitiesRef.current = { features: [] };
    const { result: legacy } = renderHook(() =>
      usePrPanelIntegration<TestTab>({ ...shared, managedMode: false }),
    );
    expect(legacy.current.openPrLink).toBeNull();
    expect(legacy.current.insertChatText).toBeNull();
  });

  it('closes floating drawer on mobile insert and exits fullscreen on docked insert', () => {
    const rafSpy = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation((cb) => {
        cb(0);
        return 1;
      });
    try {
      const closeArtifactPanel = vi.fn();
      const setArtifactPanelFullscreen = vi.fn();
      const onReturnToEditor = vi.fn();
      const baseOpts = {
        managedMode: false,
        activeWorkspaceCwd: '/repo/main',
        activeSessionId: 'sess-1',
        artifactPanelOpenRef: { current: true },
        getDefaultPanelWidth: () => 560,
        setArtifactPanelTabs: vi.fn(),
        setActiveArtifactPanelTabId: vi.fn(),
        setArtifactPanelWidth: vi.fn(),
        setArtifactPanelOpen: vi.fn(),
        setArtifactPanelFullscreen,
        closeArtifactPanel,
        onReturnToEditor,
      };

      const { result: docked } = renderHook(() =>
        usePrPanelIntegration<TestTab>({
          ...baseOpts,
          useFloatingArtifactPanel: false,
        }),
      );
      act(() => {
        docked.current.insertChatText?.('PR #42 quote\n\n');
      });
      expect(closeArtifactPanel).not.toHaveBeenCalled();
      expect(setArtifactPanelFullscreen).toHaveBeenCalledWith(false);
      expect(onReturnToEditor).toHaveBeenNthCalledWith(1, 'PR #42 quote\n\n');
      expect(onReturnToEditor).toHaveBeenNthCalledWith(2);

      closeArtifactPanel.mockClear();
      setArtifactPanelFullscreen.mockClear();
      onReturnToEditor.mockClear();

      const { result: floating } = renderHook(() =>
        usePrPanelIntegration<TestTab>({
          ...baseOpts,
          useFloatingArtifactPanel: true,
        }),
      );
      act(() => {
        floating.current.insertChatText?.('PR #42 mobile\n\n');
      });
      expect(closeArtifactPanel).toHaveBeenCalledTimes(1);
      expect(setArtifactPanelFullscreen).not.toHaveBeenCalled();
      expect(onReturnToEditor).toHaveBeenNthCalledWith(1, 'PR #42 mobile\n\n');
      expect(onReturnToEditor).toHaveBeenNthCalledWith(2);
    } finally {
      rafSpy.mockRestore();
    }
  });

  it('guards persisted PR tab restoration by managed mode and daemon capability', () => {
    const tab: PrPanelTabData = {
      id: 'pr:#42',
      kind: 'pr',
      title: '#42',
      workspaceCwd: '/repo/main',
      prNumber: 42,
      prUrl: 'https://github.com/org/repo/pull/42',
    };
    expect(canRestorePrPanelTab(undefined, false)).toBe(true);
    expect(
      canRestorePrPanelTab([WORKSPACE_GITHUB_PR_DECISION_CAPABILITY], false),
    ).toBe(true);
    expect(canRestorePrPanelTab([], false)).toBe(false);
    expect(
      canRestorePrPanelTab([WORKSPACE_GITHUB_PR_DECISION_CAPABILITY], true),
    ).toBe(false);
    expect(
      restorePrPanelTab(tab, [WORKSPACE_GITHUB_PR_DECISION_CAPABILITY], false),
    ).toEqual(tab);
    expect(restorePrPanelTab(tab, [], false)).toBeUndefined();
  });
});
