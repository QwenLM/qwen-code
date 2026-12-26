// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider, type WebShellLanguage } from '../i18n';
import { ChatEditor } from './ChatEditor';
import { ToolbarDropdownRow } from './ToolbarDropdownRow';
import { useModelHealthPickerState } from './ModelHealthBadge';
import type { WebShellModelRouteHealth } from './model-health';
import { WebShellPortalRootContext } from '../portalRoot';
import { ModelChannelsEnabledContext } from '../ModelChannelsEnabledContext';

vi.mock('../hooks/useComposerCore', async (importOriginal) => {
  const React = await import('react');
  const actual =
    await importOriginal<typeof import('../hooks/useComposerCore')>();
  return {
    ...actual,
    useComposerCore: () => ({
      containerRef: React.createRef<HTMLDivElement>(),
      viewRef: { current: null },
      workspaceActionsRef: { current: undefined },
      mobileComposer: false,
      focus: vi.fn(),
      submitText: vi.fn(),
      clearText: vi.fn(),
      getText: () => '',
      hasInput: () => false,
      hasAttachments: false,
      hasContent: false,
      canSubmit: false,
      submitBlocked: false,
      submitPreparing: false,
      pendingImageBatchCount: 0,
      imageDragActive: false,
      clearImageDragState: vi.fn(),
      ingestFiles: vi.fn(),
      imageTransferHandlers: { onDropCapture: vi.fn() },
      handle: {
        focus: vi.fn(),
        insertText: vi.fn(),
        setText: vi.fn(),
        clear: vi.fn(),
        retryLast: vi.fn(),
        addTags: vi.fn(),
        removeInlineTags: vi.fn(),
        submit: vi.fn(),
        hasAttachments: () => false,
      },
      pastedImages: [],
      removeImage: vi.fn(),
      pastedFiles: [],
      removeFile: vi.fn(),
      expandPastedText: vi.fn(),
      composerTags: [],
      removeTopTag: vi.fn(),
      addTags: vi.fn(),
      removeInlineTags: vi.fn(),
      insertText: vi.fn(),
      pressEditingKey: vi.fn(),
      setComposing: vi.fn(),
      resetVerticalColumn: vi.fn(),
      setText: vi.fn(),
      submit: vi.fn(),
      clear: vi.fn(),
      retryLast: vi.fn(),
      replaceEditorText: vi.fn(),
      shellMode: false,
      setShellMode: vi.fn(),
      toggleShellMode: vi.fn(),
      currentMode: 'default',
      sessionName: undefined,
      searchState: {
        searchMode: false,
        searchQuery: '',
        searchMatches: [],
        searchActiveIndex: 0,
        searchInputRef: React.createRef<HTMLInputElement>(),
        searchUiRef: React.createRef<HTMLDivElement>(),
        openHistorySearch: vi.fn(),
        closeSearch: vi.fn(),
        submitSearchMatch: vi.fn(),
        handleSearchKeyDown: vi.fn(),
        handleSearchInput: vi.fn(),
        handleSearchCompositionEnd: vi.fn(),
      },
      showShortcutHints: false,
      followupState: null,
      disabled: false,
      onAcceptFollowup: vi.fn(),
      onDismissFollowup: vi.fn(),
      slashMenu: null,
      openSlashMenu: vi.fn(),
      closeSlashMenu: vi.fn(),
      selectSlashCompletion: vi.fn(),
      acceptSlashCompletion: vi.fn(),
      atMenu: null,
      closeAtMenu: vi.fn(),
      selectAtCompletion: vi.fn(),
      acceptAtCompletion: vi.fn(),
      enterAtCategory: vi.fn(),
      backAtCategories: vi.fn(),
      updateAtSearch: vi.fn(),
      selectAtTab: vi.fn(),
    }),
  };
});

vi.mock('../hooks/useAtMentionSources', () => ({
  useAtMentionSources: () => ({
    loadFiles: vi.fn(async () => []),
    loadAgents: vi.fn(async () => []),
    loadSkills: vi.fn(async () => []),
  }),
}));

vi.mock('../hooks/useIsTouchComposer', () => ({
  MODEL_SHEET_QUERY: '(max-width: 768px)',
  TOUCH_COMPOSER_QUERY: '(pointer: coarse)',
  useIsLargeScreen: () => false,
  isCoarsePointerDevice: () => false,
}));

describe('ChatEditor model route health UI', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  afterEach(() => {
    if (root) {
      act(() => {
        root?.unmount();
      });
      root = null;
    }
    container?.remove();
    container = null;
  });

  function renderEditor(options: {
    language?: WebShellLanguage;
    currentModel: string;
    modelHealthById?: ReadonlyMap<string, WebShellModelRouteHealth>;
    modelPolicyHint?: string;
    onRefreshModelHealth?: () => void;
    modelRefresh?: Parameters<typeof ChatEditor>[0]['modelRefresh'];
    modelScope?: Parameters<typeof ChatEditor>[0]['modelScope'];
    onSelectModel?: Parameters<typeof ChatEditor>[0]['onSelectModel'];
  }) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const availableModels = [
      { id: 'ds-slow-403', label: '[IdeaLab] deepseek-v4.1-flash' },
      { id: 'ds-degraded', label: '[DASHSCOP] deepseek-v4.1-flash-1214' },
      { id: 'ds-provider-fast', label: '[PAI] DeepSeek-V4.1-Flash-1214' },
    ];

    act(() => {
      root!.render(
        <I18nProvider language={options.language ?? 'zh-CN'}>
          <WebShellPortalRootContext.Provider value={container}>
            <ChatEditor
              onSubmit={vi.fn()}
              currentModel={options.currentModel}
              availableModels={availableModels}
              onSelectModel={options.onSelectModel ?? vi.fn()}
              modelHealthById={options.modelHealthById}
              modelPolicyHint={options.modelPolicyHint}
              onRefreshModelHealth={options.onRefreshModelHealth}
              modelRefresh={options.modelRefresh}
              modelScope={options.modelScope}
            />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });
    return container;
  }

  it('shows a subtle trigger status dot only when current model is degraded/unhealthy, refreshes on open, renders provider/local badges, and toggles health sorting', () => {
    const now = Date.now();
    const healthById = new Map<string, WebShellModelRouteHealth>([
      [
        'ds-slow-403',
        {
          routeKey: 'anthropic/DeepSeek%2Fdeepseek-v4.1-flash#idealab',
          authType: 'anthropic',
          modelId: 'DeepSeek/deepseek-v4.1-flash',
          source: 'local',
          status: 'unhealthy',
          errors: 3,
          requests: 3,
          consecutiveErrors: 3,
          activeSessions: 1,
          lastError: {
            at: now - 60_000,
            statusCode: 403,
            failureReason: 'permission_denied',
          },
          updatedAt: now - 60_000,
        },
      ],
      [
        'ds-degraded',
        {
          routeKey: 'openai/deepseek-v4.1-flash-1214#dashscope',
          authType: 'openai',
          modelId: 'deepseek-v4.1-flash-1214',
          source: 'local',
          status: 'degraded',
          outputTokensPerSec: 22,
          ttftP50Ms: 2800,
          errors: 1,
          requests: 5,
          activeSessions: 2,
          lastError: {
            at: now - 90_000,
            statusCode: 429,
            failureReason: 'rate_limited',
          },
          updatedAt: now - 30_000,
        },
      ],
      [
        'ds-provider-fast',
        {
          routeKey: 'openai/DeepSeek-V4.1-Flash-1214#pai',
          authType: 'openai',
          modelId: 'DeepSeek-V4.1-Flash-1214',
          source: 'provider',
          status: 'healthy',
          outputTokensPerSec: 96,
          ttftP50Ms: 380,
          activeSessions: 4,
          note: 'Provider live telemetry',
          updatedAt: now - 5_000,
        },
      ],
    ]);
    const onRefreshModelHealth = vi.fn();

    const host = renderEditor({
      language: 'zh-CN',
      currentModel: 'ds-slow-403',
      modelHealthById: healthById,
      onRefreshModelHealth,
    });

    // Unhealthy active model shows subtle trigger dot.
    const triggerDot = host.querySelector(
      '[data-web-shell-model-trigger-health="unhealthy"]',
    );
    expect(triggerDot).not.toBeNull();

    // Open the model popover -> triggers onRefreshModelHealth.
    const modelBtn = host.querySelector<HTMLButtonElement>(
      '[data-web-shell-model-button]',
    );
    expect(modelBtn).not.toBeNull();
    act(() => {
      modelBtn!.click();
    });
    expect(onRefreshModelHealth).toHaveBeenCalledTimes(1);

    // Check inline health summaries and source badge in default order.
    const metas = Array.from(
      host.querySelectorAll<HTMLElement>('[data-web-shell-model-health-meta]'),
    );
    expect(metas).toHaveLength(3);
    expect(metas[0]?.textContent).toContain('403×3');
    expect(metas[1]?.textContent).toBe('22 tok/s');
    expect(metas[1]?.closest('button')?.title).toContain('429');
    expect(metas[2]?.textContent).toBe('96 tok/s');
    expect(metas[2]?.closest('button')?.title).toContain('Model Provider');
    expect(metas[2]?.getAttribute('data-web-shell-model-health-source')).toBe(
      'provider',
    );

    // The accessible name must stay the plain model label even when the health
    // subline is rendered, so role-based pickers and smoke tests keep matching.
    const slowRow = host.querySelector<HTMLButtonElement>(
      'button[data-model-id="ds-slow-403"]',
    );
    expect(slowRow).not.toBeNull();
    expect(slowRow?.getAttribute('aria-label')).toBe(
      '[IdeaLab] deepseek-v4.1-flash',
    );
    expect(slowRow?.textContent).toContain('403×3');

    // Toggle sort to Health & speed -> healthy provider-fast moves to top, unhealthy 403 moves to bottom.
    const sortBtn = host.querySelector<HTMLButtonElement>(
      '[data-web-shell-model-health-sort]',
    );
    expect(sortBtn).not.toBeNull();
    expect(sortBtn?.getAttribute('data-web-shell-model-health-sort')).toBe(
      'default',
    );
    act(() => {
      sortBtn!.click();
    });
    expect(sortBtn?.getAttribute('data-web-shell-model-health-sort')).toBe(
      'health',
    );

    const sortedMetas = Array.from(
      host.querySelectorAll<HTMLElement>('[data-web-shell-model-health-meta]'),
    );
    expect(
      sortedMetas.map((el) =>
        el.getAttribute('data-web-shell-model-health-status'),
      ),
    ).toEqual(['healthy', 'degraded', 'unhealthy']);
  });

  it('opens and closes mobile details without changing the model', () => {
    const host = document.createElement('div');
    container = host;
    root = createRoot(host);
    const onSelect = vi.fn();
    act(() =>
      root?.render(
        <ToolbarDropdownRow
          mobileSheet
          item={{ id: 'm', label: 'Model' }}
          activeId="other"
          hasRichItems={false}
          hasCheckItems
          onSelect={onSelect}
          overlayRoot={null}
          health={{
            routeKey: 'openai/m',
            modelId: 'm',
            authType: 'openai',
            source: 'provider',
            status: 'healthy',
            outputTokensPerSec: 7.5,
            ttftP50Ms: 300,
            activeSessions: 2,
            updatedAt: Date.now(),
          }}
          language="en"
        />,
      ),
    );
    const metric = host.querySelector<HTMLButtonElement>(
      'button[aria-expanded]',
    )!;
    expect(metric.textContent).toBe('7.5 tok/s');
    expect(metric.getAttribute('aria-label')).toMatch(/^7\.5 tok\/s — Model/);
    act(() => metric.click());
    expect(host.textContent).toContain('Source: Model Provider');
    expect(host.textContent).toContain('TTFT');
    act(() => metric.click());
    expect(host.textContent).not.toContain('TTFT');
    expect(onSelect).not.toHaveBeenCalled();
    act(() =>
      host.querySelector<HTMLButtonElement>('[data-model-id]')!.click(),
    );
    expect(onSelect).toHaveBeenCalledWith('m');
  });

  it('flattens sectioned items into health-sorted rows', () => {
    const items = [
      { id: 'fav', label: 'Fav', section: 'model.favorites' as const },
      { id: 'plain', label: 'Plain', section: 'model.section' as const },
    ];
    const healthById = new Map<string, WebShellModelRouteHealth>([
      [
        'fav',
        {
          routeKey: 'openai/fav',
          modelId: 'fav',
          authType: 'openai',
          source: 'local',
          status: 'healthy',
          outputTokensPerSec: 10,
          activeSessions: 0,
          updatedAt: 0,
        },
      ],
    ]);
    let state!: ReturnType<
      typeof useModelHealthPickerState<(typeof items)[number]>
    >;
    function Probe() {
      state = useModelHealthPickerState(items, items, healthById, 'en', false);
      return null;
    }
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => root!.render(<Probe />));
    act(() => state.toggleSortMode());
    expect(state.sortMode).toBe('health');
    expect(state.visibleItems[0]?.id).toBe('fav');
    expect(state.visibleItems.every((item) => item.flat)).toBe(true);
  });

  it('omits mobile detail control when health has no usable metric', () => {
    const host = document.createElement('div');
    container = host;
    root = createRoot(host);
    act(() =>
      root?.render(
        <ToolbarDropdownRow
          mobileSheet
          item={{ id: 'm', label: 'Model' }}
          activeId="other"
          hasRichItems={false}
          hasCheckItems
          onSelect={vi.fn()}
          overlayRoot={null}
          health={{
            routeKey: 'openai/m',
            modelId: 'm',
            authType: 'openai',
            source: 'local',
            status: 'unknown',
            activeSessions: 0,
            updatedAt: Date.now(),
          }}
          language="en"
        />,
      ),
    );
    expect(host.querySelector('button[aria-expanded]')).toBeNull();
    expect(host.querySelector('[data-web-shell-model-health-meta]')).toBeNull();
  });

  it('omits trigger status dot when current model is healthy', () => {
    const healthById = new Map<string, WebShellModelRouteHealth>([
      [
        'ds-provider-fast',
        {
          routeKey: 'openai/DeepSeek-V4.1-Flash-1214#pai',
          authType: 'openai',
          modelId: 'DeepSeek-V4.1-Flash-1214',
          source: 'provider',
          status: 'healthy',
          outputTokensPerSec: 96,
          activeSessions: 0,
          updatedAt: Date.now(),
        },
      ],
    ]);

    const host = renderEditor({
      language: 'en',
      currentModel: 'ds-provider-fast',
      modelHealthById: healthById,
    });
    expect(
      host.querySelector('[data-web-shell-model-trigger-health]'),
    ).toBeNull();
  });

  it('suppresses model refresh and its error while busy', () => {
    const refresh = vi.fn().mockResolvedValue(undefined);
    const host = renderEditor({
      currentModel: 'ds-slow-403',
      modelRefresh: {
        refresh,
        refreshing: false,
        error: 'boom',
      } as unknown as Parameters<typeof ChatEditor>[0]['modelRefresh'],
      modelScope: { busy: true },
    });
    const modelBtn = host.querySelector<HTMLButtonElement>(
      '[data-web-shell-model-button]',
    )!;
    act(() => {
      modelBtn.click();
    });
    expect(
      host.querySelector('[data-web-shell-toolbar-popover]'),
    ).not.toBeNull();
    expect(refresh).not.toHaveBeenCalled();
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it('skips the hover-preview pin refresh while busy and refreshes when idle', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(hover: hover) and (pointer: fine)',
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    try {
      const refresh = vi.fn().mockResolvedValue(undefined);
      const modelRefresh = {
        refresh,
        refreshing: false,
      } as unknown as Parameters<typeof ChatEditor>[0]['modelRefresh'];
      const openPreviewAndPin = async (busy: boolean) => {
        const host = renderEditor({
          language: 'en',
          currentModel: 'ds-provider-fast',
          modelRefresh,
          modelScope: { busy },
        });
        const modelBtn = host.querySelector<HTMLButtonElement>(
          '[data-web-shell-model-button]',
        )!;
        vi.spyOn(modelBtn, 'getClientRects').mockReturnValue([
          new DOMRect(),
        ] as unknown as DOMRectList);
        act(() => {
          const over = new MouseEvent('pointerover', { bubbles: true });
          Object.defineProperty(over, 'pointerType', { value: 'mouse' });
          Object.defineProperty(over, 'buttons', { value: 0 });
          modelBtn.dispatchEvent(over);
        });
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 220));
        });
        expect(
          host.querySelector('[data-web-shell-toolbar-popover]'),
        ).not.toBeNull();
        act(() => {
          modelBtn.click();
        });
        return host;
      };

      const busyHost = await openPreviewAndPin(true);
      expect(refresh).not.toHaveBeenCalled();
      act(() => {
        root?.unmount();
        root = null;
      });
      busyHost.remove();

      const idleHost = await openPreviewAndPin(false);
      expect(refresh).toHaveBeenCalledTimes(1);
      idleHost.remove();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps non-active model rows selectable while busy with a pending intent', () => {
    const onSelectModel = vi.fn();
    const host = renderEditor({
      language: 'en',
      currentModel: 'ds-slow-403',
      modelScope: {
        busy: true,
        pending: {
          sessionId: 's1',
          revision: 2,
          id: 'pending-1',
          modelId: 'ds-degraded',
        },
      },
      onSelectModel,
    });
    act(() => {
      host
        .querySelector<HTMLButtonElement>('[data-web-shell-model-button]')
        ?.click();
    });
    // Clicking the already-active row closes the picker without queuing a
    // self-switch that would replace the pending target.
    const activeRow = document.querySelector<HTMLButtonElement>(
      '[data-model-id="ds-slow-403"]',
    )!;
    act(() => activeRow.click());
    expect(onSelectModel).not.toHaveBeenCalled();
    expect(document.querySelector('[data-model-id="ds-degraded"]')).toBeNull();

    act(() => {
      host
        .querySelector<HTMLButtonElement>('[data-web-shell-model-button]')
        ?.click();
    });
    const row = document.querySelector<HTMLButtonElement>(
      '[data-model-id="ds-degraded"]',
    )!;
    expect(row.getAttribute('aria-disabled')).toBeNull();
    act(() => row.click());
    expect(onSelectModel).toHaveBeenCalledWith('ds-degraded');
  });

  it('dismisses the picker when the active row is clicked while rows are blocked', () => {
    const onSelectModel = vi.fn();
    const host = renderEditor({
      language: 'en',
      currentModel: 'ds-slow-403',
      modelScope: { busy: true },
      onSelectModel,
    });
    act(() => {
      host
        .querySelector<HTMLButtonElement>('[data-web-shell-model-button]')
        ?.click();
    });
    const activeRow = document.querySelector<HTMLButtonElement>(
      '[data-model-id="ds-slow-403"]',
    )!;
    expect(activeRow.getAttribute('aria-disabled')).toBeNull();
    act(() => activeRow.click());
    expect(onSelectModel).not.toHaveBeenCalled();
    expect(document.querySelector('[data-model-id="ds-slow-403"]')).toBeNull();
  });

  it('renders the pending switch row inside the picker and cancels via the session callback', async () => {
    const onSelectModel = vi.fn();
    const host = renderEditor({
      language: 'en',
      currentModel: 'ds-slow-403',
      modelScope: {
        busy: true,
        pending: {
          sessionId: 's1',
          revision: 3,
          id: 'pending-1',
          modelId: 'ds-degraded',
        },
      },
      onSelectModel,
    });
    act(() => {
      host
        .querySelector<HTMLButtonElement>('[data-web-shell-model-button]')
        ?.click();
    });
    expect(
      host.querySelector('[data-web-shell-model-pending]')?.textContent,
    ).toContain('Next turn:');
    expect(
      host.querySelector('[data-web-shell-model-pending-trigger]'),
    ).not.toBeNull();
    expect(
      Array.from(host.querySelectorAll('[role="status"]')).some((status) =>
        status.textContent?.includes('Model switch queued for the next turn:'),
      ),
    ).toBe(true);
    await act(async () => {
      host
        .querySelector<HTMLButtonElement>(
          '[data-web-shell-model-pending] button',
        )
        ?.click();
      await Promise.resolve();
    });
    expect(onSelectModel).toHaveBeenCalledWith('ds-degraded', {
      cancelPending: 'pending-1',
    });
  });

  it('appends modelPolicyHint to the model trigger tooltip without changing aria-label', () => {
    const host = renderEditor({
      language: 'en',
      currentModel: 'ds-provider-fast',
      modelPolicyHint: 'Workspace default · Effort: Lowest',
    });
    const trigger = host.querySelector(
      'button[aria-label^="Select Model:"]',
    ) as HTMLButtonElement | null;
    expect(trigger).not.toBeNull();
    expect(trigger?.getAttribute('aria-label')).toBe(
      'Select Model: [PAI] DeepSeek-V4.1-Flash-1214',
    );
    expect(trigger?.getAttribute('title')).toContain(
      'Workspace default · Effort: Lowest',
    );
  });
  it('keeps route-health meta and alias editing on channel rows across desktop and mobile', () => {
    const health: WebShellModelRouteHealth = {
      routeKey: 'openai/m',
      modelId: 'm',
      authType: 'openai',
      source: 'provider',
      status: 'healthy',
      outputTokensPerSec: 7.5,
      ttftP50Ms: 300,
      activeSessions: 1,
      updatedAt: Date.now(),
    };
    const item = { id: 'm', label: 'Model', channelKey: 'a'.repeat(64) };
    const rowProps = {
      activeId: 'other',
      hasRichItems: false,
      hasCheckItems: true,
      onSelect: vi.fn(),
      overlayRoot: null,
      health,
      language: 'en' as const,
    };
    for (const mobileSheet of [false, true]) {
      const host = document.createElement('div');
      container = host;
      root = createRoot(host);
      act(() =>
        root?.render(
          <I18nProvider language="en">
            <ModelChannelsEnabledContext.Provider value={true}>
              <ToolbarDropdownRow
                mobileSheet={mobileSheet}
                item={item}
                {...rowProps}
              />
            </ModelChannelsEnabledContext.Provider>
          </I18nProvider>,
        ),
      );
      expect(
        host.querySelectorAll('[data-web-shell-model-health-meta]'),
      ).toHaveLength(1);
      expect(host.querySelector('[data-channel-alias]')).not.toBeNull();
      act(() => root?.unmount());
      container.remove();
      root = null;
    }
  });

  it('hides channel alias metadata but keeps route health without the channels setting', () => {
    const host = document.createElement('div');
    container = host;
    root = createRoot(host);
    act(() =>
      root?.render(
        <I18nProvider language="en">
          <ToolbarDropdownRow
            item={{ id: 'm', label: 'Model', channelKey: 'a'.repeat(64) }}
            activeId="other"
            hasRichItems={false}
            hasCheckItems
            onSelect={vi.fn()}
            overlayRoot={null}
            language="en"
            health={{
              routeKey: 'openai/m',
              authType: 'openai',
              modelId: 'm',
              source: 'provider',
              status: 'healthy',
              outputTokensPerSec: 7.5,
              activeSessions: 0,
              updatedAt: Date.now(),
            }}
          />
        </I18nProvider>,
      ),
    );
    expect(host.querySelector('[data-model-channel-key]')).toBeNull();
    expect(host.querySelector('[data-channel-alias]')).toBeNull();
    expect(
      host.querySelectorAll('[data-web-shell-model-health-meta]'),
    ).toHaveLength(1);
    expect(host.textContent).toContain('tok/s');
  });
  it('renders single-line baseline-only reference without live healthy green status and shows 24h detail on mobile', () => {
    const host = document.createElement('div');
    container = host;
    root = createRoot(host);
    act(() =>
      root?.render(
        <ToolbarDropdownRow
          mobileSheet
          item={{ id: 'm-base', label: 'Baseline Model' }}
          activeId="other"
          hasRichItems={false}
          hasCheckItems
          onSelect={vi.fn()}
          overlayRoot={null}
          health={{
            routeKey: 'openai/m-base',
            modelId: 'm-base',
            authType: 'openai',
            source: 'local',
            status: 'unknown',
            activeSessions: 0,
            updatedAt: Date.now() - 1_800_000,
            baseline: {
              windowMs: 86_400_000,
              updatedAt: Date.now() - 1_800_000,
              outputTokensPerSec: 45,
              ttftP50Ms: 420,
              ttftP95Ms: 1200,
              cacheReadRate: 0.8,
              requests: 12,
              sampleCount: 12,
            },
          }}
          language="zh-CN"
        />,
      ),
    );

    const meta = host.querySelector<HTMLElement>(
      '[data-web-shell-model-health-meta]',
    );
    expect(meta).not.toBeNull();
    expect(meta?.getAttribute('data-web-shell-model-health-status')).toBe(
      'unknown',
    );
    expect(meta?.getAttribute('data-web-shell-model-health-baseline')).toBe(
      'true',
    );
    expect(meta?.textContent).toBe('~45 tok/s');

    const expandBtn = host.querySelector<HTMLButtonElement>(
      'button[aria-expanded]',
    )!;
    act(() => expandBtn.click());
    expect(host.textContent).toContain(
      '历史基线 (24h)，暂无近 15 分钟实时流量',
    );
    expect(host.textContent).toContain('缓存命中率：80%');
  });
});
