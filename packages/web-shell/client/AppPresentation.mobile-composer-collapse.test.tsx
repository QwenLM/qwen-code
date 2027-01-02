// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  clickSubmit,
  editorFocus,
  editorInsertText,
  flush,
  mockConnection,
  mockSessionActions,
  renderApp,
  testState,
} from './test/app-fixture';
import { act } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { TOUCH_COMPOSER_QUERY } from './hooks/useIsTouchComposer';

describe('App defaultMobileComposerCollapsed', () => {
  function enableTouchComposer() {
    const matchMedia = window.matchMedia;
    vi.spyOn(window, 'matchMedia').mockImplementation((query) => ({
      ...matchMedia(query),
      matches: query === TOUCH_COMPOSER_QUERY || matchMedia(query).matches,
    }));
  }

  const seedMessage = {
    role: 'user' as const,
    content: 'seeded message',
  };

  function seedPopulatedMessages() {
    testState.messages = [seedMessage];
  }

  function composerWrapper(container: HTMLElement): HTMLElement {
    const composer = container.querySelector('[data-web-shell-composer]');
    expect(composer).not.toBeNull();
    return composer!.parentElement!;
  }

  function observeFirstPaintCollapse() {
    let sawExpandedToCollapsed = false;
    const inspect = (records: MutationRecord[]) => {
      for (const record of records) {
        if (
          record.type === 'attributes' &&
          record.target instanceof HTMLElement &&
          record.target.querySelector('[data-web-shell-composer]') !== null
        ) {
          const prev = record.oldValue ?? '';
          const next = record.target.className;
          if (
            !prev.includes('composerHidden') &&
            next.includes('composerHidden')
          ) {
            sawExpandedToCollapsed = true;
          }
        }
      }
    };
    const observer = new MutationObserver(inspect);
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class'],
      attributeOldValue: true,
    });
    return {
      sawFlicker() {
        inspect(observer.takeRecords());
        return sawExpandedToCollapsed;
      },
      expectStillCollapsedWithoutFlicker(container: HTMLElement) {
        inspect(observer.takeRecords());
        expect(sawExpandedToCollapsed).toBe(false);
        expect(composerWrapper(container).className).toContain(
          'composerHidden',
        );
      },
      expectCollapsedOnFirstCommit(container: HTMLElement) {
        inspect(observer.takeRecords());
        observer.disconnect();
        expect(sawExpandedToCollapsed).toBe(false);
        expect(composerWrapper(container).className).toContain(
          'composerHidden',
        );
      },
      disconnect() {
        observer.disconnect();
      },
    };
  }

  it('supports defaultMobileComposerCollapsed on populated touch sessions (including async replay) while keeping empty, desktop, and simple views expanded with zero typing rerenders', async () => {
    // Positive control for observeFirstPaintCollapse: verify the observer
    // actually catches an expanded -> collapsed class transition on a wrapper.
    const controlObserver = observeFirstPaintCollapse();
    const probeWrapper = document.createElement('div');
    probeWrapper.className = 'composerWrap';
    const probeComposer = document.createElement('div');
    probeComposer.setAttribute('data-web-shell-composer', '');
    probeWrapper.appendChild(probeComposer);
    document.body.appendChild(probeWrapper);
    probeWrapper.className = 'composerWrap composerHidden';
    expect(controlObserver.sawFlicker()).toBe(true);
    controlObserver.disconnect();
    probeWrapper.remove();

    enableTouchComposer();
    seedPopulatedMessages();
    const firstPaint = observeFirstPaintCollapse();
    const first = renderApp({ defaultMobileComposerCollapsed: true });
    // Collapsed on first paint without requiring a post-mount toggle.
    firstPaint.expectCollapsedOnFirstCommit(first.container);
    const expandButton = first.container.querySelector<HTMLButtonElement>(
      '[data-web-shell-collapsed-composer-expand]',
    );
    expect(expandButton).not.toBeNull();
    const footer = expandButton!.closest('div[style]') as HTMLElement | null;
    expect(
      footer!.style.getPropertyValue('--web-shell-collapsed-composer-inset'),
    ).toBe('56px');
    expect(
      footer!.style.getPropertyValue('--web-shell-bottom-panel-inset'),
    ).toBe('56px');
    await flush();

    // Tapping Expand restores the composer without focusing the textarea.
    editorFocus.mockClear();
    act(() => {
      expandButton!.click();
    });
    expect(composerWrapper(first.container).className).not.toContain(
      'composerHidden',
    );
    expect(
      first.container.querySelector('[data-web-shell-collapsed-composer-fab]'),
    ).toBeNull();
    expect(editorFocus).not.toHaveBeenCalled();
    first.unmount();

    // Async transcript replay: opening an existing sessionId whose transcript
    // is still loading must render collapsed from first paint (no expand->collapse
    // flicker) and stay continuously collapsed through catchingUp until populated.
    mockConnection.sessionId = 'session-async-replay';
    mockConnection.status = 'connecting';
    mockConnection.loadingTranscript = true;
    testState.messages = [];
    const asyncFirstPaint = observeFirstPaintCollapse();
    const asyncView = renderApp({ defaultMobileComposerCollapsed: true });
    asyncFirstPaint.expectStillCollapsedWithoutFlicker(asyncView.container);
    expect(
      asyncView.container.querySelector(
        '[data-web-shell-collapsed-composer-expand]',
      ),
    ).not.toBeNull();
    // Stay collapsed through SSE catchingUp before replay_complete arrives.
    mockConnection.status = 'connected';
    mockConnection.loadingTranscript = false;
    mockConnection.catchingUp = true;
    asyncView.rerender();
    asyncFirstPaint.expectStillCollapsedWithoutFlicker(asyncView.container);
    seedPopulatedMessages();
    mockConnection.catchingUp = false;
    asyncView.rerender();
    await flush();
    asyncFirstPaint.expectCollapsedOnFirstCommit(asyncView.container);
    expect(
      asyncView.container.querySelector(
        '[data-web-shell-collapsed-composer-expand]',
      ),
    ).not.toBeNull();
    asyncView.unmount();

    // Tapping Expand while an existing session's transcript is still loading
    // expands immediately, keeps Hide input available to re-collapse during load,
    // and stays expanded once replay finishes if left expanded.
    mockConnection.sessionId = 'session-async-expand-during-load';
    mockConnection.status = 'connecting';
    mockConnection.loadingTranscript = true;
    testState.messages = [];
    const expandDuringLoad = renderApp({
      defaultMobileComposerCollapsed: true,
    });
    expect(composerWrapper(expandDuringLoad.container).className).toContain(
      'composerHidden',
    );
    act(() => {
      expandDuringLoad.container
        .querySelector<HTMLButtonElement>(
          '[data-web-shell-collapsed-composer-expand]',
        )!
        .click();
    });
    expect(composerWrapper(expandDuringLoad.container).className).not.toContain(
      'composerHidden',
    );
    // R4-2: re-collapsing while still loading must remain possible.
    expect(testState.latestChatEditorProps?.onCollapseComposer).toBeDefined();
    act(() => {
      testState.latestChatEditorProps?.onCollapseComposer?.();
    });
    expect(composerWrapper(expandDuringLoad.container).className).toContain(
      'composerHidden',
    );
    act(() => {
      expandDuringLoad.container
        .querySelector<HTMLButtonElement>(
          '[data-web-shell-collapsed-composer-expand]',
        )!
        .click();
    });
    expect(composerWrapper(expandDuringLoad.container).className).not.toContain(
      'composerHidden',
    );
    seedPopulatedMessages();
    mockConnection.status = 'connected';
    mockConnection.loadingTranscript = false;
    expandDuringLoad.rerender();
    await flush();
    expect(composerWrapper(expandDuringLoad.container).className).not.toContain(
      'composerHidden',
    );
    expandDuringLoad.unmount();

    // Existing session that finishes loading with zero messages settles into
    // the expanded state and stays expanded when first content arrives from
    // any path (e.g. /plan or another client).
    mockConnection.sessionId = 'session-async-empty';
    mockConnection.status = 'connecting';
    mockConnection.loadingTranscript = true;
    testState.messages = [];
    const asyncEmptyView = renderApp({ defaultMobileComposerCollapsed: true });
    expect(composerWrapper(asyncEmptyView.container).className).toContain(
      'composerHidden',
    );
    mockConnection.status = 'connected';
    mockConnection.loadingTranscript = false;
    asyncEmptyView.rerender();
    await flush();
    expect(composerWrapper(asyncEmptyView.container).className).not.toContain(
      'composerHidden',
    );
    seedPopulatedMessages();
    asyncEmptyView.rerender();
    await flush();
    expect(composerWrapper(asyncEmptyView.container).className).not.toContain(
      'composerHidden',
    );
    asyncEmptyView.unmount();

    // Empty chat (no sessionId) starts expanded even when defaultMobileComposerCollapsed is true.
    mockConnection.sessionId = undefined;
    testState.messages = [];
    const emptyFooter = vi.fn(() => <div data-testid="empty-footer" />);
    const emptyView = renderApp({
      defaultMobileComposerCollapsed: true,
      renderFooter: emptyFooter,
    });
    await flush();
    expect(composerWrapper(emptyView.container).className).not.toContain(
      'composerHidden',
    );
    expect(
      emptyView.container.querySelector(
        '[data-web-shell-collapsed-composer-fab]',
      ),
    ).toBeNull();
    expect(testState.latestChatEditorProps?.onCollapseComposer).toBeUndefined();
    const emptyRendersBeforeTyping = emptyFooter.mock.calls.length;
    expect(testState.latestChatEditorProps?.onInputTextChange).toBeTypeOf(
      'function',
    );
    act(() => {
      testState.latestChatEditorProps!.onInputTextChange!('first prompt');
    });
    await flush();
    expect(emptyFooter).toHaveBeenCalledTimes(emptyRendersBeforeTyping);
    emptyView.unmount();

    // simple variant stays expanded with zero typing rerenders.
    mockConnection.sessionId = 'session-simple';
    seedPopulatedMessages();
    const simpleFooter = vi.fn(() => <div data-testid="simple-footer" />);
    const simpleView = renderApp({
      composerVariant: 'simple',
      defaultMobileComposerCollapsed: true,
      renderFooter: simpleFooter,
    });
    await flush();
    expect(composerWrapper(simpleView.container).className).not.toContain(
      'composerHidden',
    );
    expect(
      simpleView.container.querySelector(
        '[data-web-shell-collapsed-composer-fab]',
      ),
    ).toBeNull();
    const simpleRendersBeforeTyping = simpleFooter.mock.calls.length;
    expect(testState.latestChatEditorProps?.onInputTextChange).toBeTypeOf(
      'function',
    );
    act(() => {
      testState.latestChatEditorProps!.onInputTextChange!('simple typing');
    });
    await flush();
    expect(simpleFooter).toHaveBeenCalledTimes(simpleRendersBeforeTyping);
    simpleView.unmount();

    // Desktop (fine pointer) stays expanded with zero typing rerenders.
    vi.mocked(window.matchMedia).mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
    const desktopFooter = vi.fn(() => <div data-testid="desktop-footer" />);
    const desktopView = renderApp({
      defaultMobileComposerCollapsed: true,
      renderFooter: desktopFooter,
    });
    await flush();
    expect(composerWrapper(desktopView.container).className).not.toContain(
      'composerHidden',
    );
    expect(
      desktopView.container.querySelector(
        '[data-web-shell-collapsed-composer-fab]',
      ),
    ).toBeNull();
    const desktopRendersBeforeTyping = desktopFooter.mock.calls.length;
    expect(testState.latestChatEditorProps?.onInputTextChange).toBeTypeOf(
      'function',
    );
    act(() => {
      testState.latestChatEditorProps!.onInputTextChange!('desktop typing');
    });
    await flush();
    expect(desktopFooter).toHaveBeenCalledTimes(desktopRendersBeforeTyping);
    desktopView.unmount();
  });

  it('reapplies defaultMobileComposerCollapsed on session switch, expands on empty or /clear, and preserves initial blocking alerts and approvals', async () => {
    enableTouchComposer();
    mockConnection.sessionId = 'session-1';
    seedPopulatedMessages();
    const { container, rerender, unmount } = renderApp({
      defaultMobileComposerCollapsed: true,
    });
    await flush();
    expect(composerWrapper(container).className).toContain('composerHidden');

    // Expand manually on session-1, then navigate to another populated session -> collapses again.
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-web-shell-collapsed-composer-expand]',
        )!
        .click();
    });
    expect(composerWrapper(container).className).not.toContain(
      'composerHidden',
    );

    mockConnection.sessionId = 'session-2';
    rerender();
    await flush();
    expect(composerWrapper(container).className).toContain('composerHidden');
    expect(
      container.querySelector('[data-web-shell-collapsed-composer-expand]'),
    ).not.toBeNull();

    // Navigating to a brand-new empty chat expands the composer.
    mockConnection.sessionId = undefined;
    testState.messages = [];
    rerender();
    await flush();
    expect(composerWrapper(container).className).not.toContain(
      'composerHidden',
    );
    expect(
      container.querySelector('[data-web-shell-collapsed-composer-fab]'),
    ).toBeNull();

    // Navigating back to a populated session collapses; same-session /clear
    // (falling edge) expands and stays expanded if new messages arrive.
    mockConnection.sessionId = 'session-3';
    seedPopulatedMessages();
    rerender();
    await flush();
    expect(composerWrapper(container).className).toContain('composerHidden');

    testState.messages = [];
    rerender();
    await flush();
    expect(composerWrapper(container).className).not.toContain(
      'composerHidden',
    );
    seedPopulatedMessages();
    rerender();
    await flush();
    expect(composerWrapper(container).className).not.toContain(
      'composerHidden',
    );
    unmount();

    // Initial blocking alert (runtimeStopped=true on mount) must expand so the
    // alert is immediately visible, while still letting the user re-collapse.
    mockConnection.sessionId = 'session-stopped';
    mockConnection.runtimeStopped = true;
    seedPopulatedMessages();
    const stoppedView = renderApp({ defaultMobileComposerCollapsed: true });
    await flush();
    expect(composerWrapper(stoppedView.container).className).not.toContain(
      'composerHidden',
    );
    expect(
      stoppedView.container.querySelector(
        '[data-web-shell-collapsed-composer-fab]',
      ),
    ).toBeNull();
    act(() => {
      testState.latestChatEditorProps?.onCollapseComposer?.();
    });
    expect(composerWrapper(stoppedView.container).className).toContain(
      'composerHidden',
    );
    // Manually collapsing on a stopped session and then switching to another
    // stopped session must still expand so the blocking alert is visible on
    // entry (guards the session-switch !composerBlockingAlertActive check even
    // when the alert flag itself did not have a rising edge).
    mockConnection.sessionId = 'session-stopped-2';
    stoppedView.rerender();
    await flush();
    expect(composerWrapper(stoppedView.container).className).not.toContain(
      'composerHidden',
    );
    stoppedView.unmount();

    // Pending approval on mount suspends collapsed UI and resumes collapsed
    // once the approval clears.
    mockConnection.runtimeStopped = false;
    mockConnection.sessionId = 'session-approval';
    seedPopulatedMessages();
    testState.blocks = [
      {
        id: 'perm-default-collapsed',
        kind: 'permission',
        requestId: 'req-default-collapsed',
        status: 'pending',
        title: 'Run shell command',
        toolName: 'run_shell_command',
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
      },
    ];
    const approvalView = renderApp({ defaultMobileComposerCollapsed: true });
    await flush();
    expect(
      approvalView.container.querySelector(
        '[data-web-shell-collapsed-composer-fab]',
      ),
    ).toBeNull();
    testState.blocks = [];
    approvalView.rerender();
    await flush();
    expect(composerWrapper(approvalView.container).className).toContain(
      'composerHidden',
    );
    expect(
      approvalView.container.querySelector(
        '[data-web-shell-collapsed-composer-expand]',
      ),
    ).not.toBeNull();
    approvalView.unmount();

    // Submitting a first message (or /plan) from a visibly expanded empty
    // session that already carries a sessionId keeps the composer expanded
    // instead of snapping shut when the first message renders.
    mockConnection.sessionId = 'session-empty-submit';
    testState.messages = [];
    const emptySubmitView = renderApp({ defaultMobileComposerCollapsed: true });
    await flush();
    expect(composerWrapper(emptySubmitView.container).className).not.toContain(
      'composerHidden',
    );
    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('/plan hello from empty');
      await Promise.resolve();
    });
    seedPopulatedMessages();
    emptySubmitView.rerender();
    await flush();
    expect(composerWrapper(emptySubmitView.container).className).not.toContain(
      'composerHidden',
    );
    emptySubmitView.unmount();

    // Runtime prop updates work symmetrically in both enable and disable
    // directions on populated sessions.
    mockConnection.sessionId = 'session-runtime-prop';
    seedPopulatedMessages();
    const runtimePropView = renderApp({
      defaultMobileComposerCollapsed: true,
    });
    await flush();
    expect(composerWrapper(runtimePropView.container).className).toContain(
      'composerHidden',
    );
    runtimePropView.rerender({ defaultMobileComposerCollapsed: false });
    await flush();
    expect(composerWrapper(runtimePropView.container).className).not.toContain(
      'composerHidden',
    );
    runtimePropView.rerender({ defaultMobileComposerCollapsed: true });
    await flush();
    expect(composerWrapper(runtimePropView.container).className).toContain(
      'composerHidden',
    );
    runtimePropView.unmount();
  });

  it('supports defaultMobileComposerCollapsed="always" on empty/welcome touch views, anchors collapsed empty footer, auto-expands on explicit composer writes such as Use skill, preserves /clear collapse, and supports runtime prop switches', async () => {
    enableTouchComposer();
    mockConnection.sessionId = undefined;
    testState.messages = [];
    const customFooter = () => <div data-testid="always-custom-footer" />;
    const welcomeFirstPaint = observeFirstPaintCollapse();
    const welcomeView = renderApp({
      defaultMobileComposerCollapsed: 'always',
      mobileWelcomeFooterMiddle: true,
      renderWelcomeFooter: () => <div data-testid="always-welcome-footer" />,
      renderFooter: customFooter,
    });
    // Empty welcome view starts collapsed on first paint.
    welcomeFirstPaint.expectCollapsedOnFirstCommit(welcomeView.container);
    const expandButton = welcomeView.container.querySelector<HTMLButtonElement>(
      '[data-web-shell-collapsed-composer-expand]',
    );
    expect(expandButton).not.toBeNull();
    const footerEl = expandButton!.closest('div[style]') as HTMLElement | null;
    expect(footerEl).not.toBeNull();
    expect(footerEl!.className).toContain('footerCollapsedEmpty');
    const chatViewWrapEl = welcomeView.container.querySelector<HTMLElement>(
      '[class*="chatViewWrap"]',
    );
    expect(chatViewWrapEl?.className).toContain('chatViewCollapsedEmpty');
    expect(
      welcomeView.container.querySelector(
        '[data-testid="always-welcome-footer"]',
      ),
    ).not.toBeNull();
    const welcomeGroupEl = welcomeView.container.querySelector<HTMLElement>(
      '[class*="mobileWelcomeGroup"]',
    );
    expect(welcomeGroupEl?.className).toContain('mobileWelcomeGroupCollapsed');
    expect(
      welcomeGroupEl?.style.getPropertyValue('--web-shell-bottom-panel-inset'),
    ).toBe('56px');
    const welcomeInnerContentEl = welcomeGroupEl?.firstElementChild as
      | HTMLElement
      | null
      | undefined;
    expect(
      welcomeInnerContentEl?.style.getPropertyValue(
        '--web-shell-bottom-panel-inset',
      ),
    ).toBe('56px');
    expect(testState.latestChatEditorProps?.onCollapseComposer).toBeDefined();
    await flush();

    // Tapping Expand restores the composer without focusing; tapping Hide input
    // re-collapses on the welcome view.
    editorFocus.mockClear();
    act(() => {
      expandButton!.click();
    });
    expect(composerWrapper(welcomeView.container).className).not.toContain(
      'composerHidden',
    );
    expect(editorFocus).not.toHaveBeenCalled();
    act(() => {
      testState.latestChatEditorProps?.onCollapseComposer?.();
    });
    expect(composerWrapper(welcomeView.container).className).toContain(
      'composerHidden',
    );

    // Explicit composer write (e.g. Use skill from welcome) auto-expands.
    act(() => {
      testState.latestChatEditorProps?.onSubmit('/skills');
    });
    await flush();
    const useSkillButton =
      welcomeView.container.querySelector<HTMLButtonElement>(
        '[data-testid="mock-use-skill"]',
      );
    expect(useSkillButton).not.toBeNull();
    editorInsertText.mockClear();
    testState.prompt = 'unsent draft';
    act(() => {
      useSkillButton!.click();
    });
    await flush();
    expect(editorInsertText).toHaveBeenCalledExactlyOnceWith('/my-skill ', {
      position: 'start',
      suppressSessionSuggestion: true,
    });
    expect(testState.prompt).toBe('unsent draft');
    testState.prompt = '';
    expect(composerWrapper(welcomeView.container).className).not.toContain(
      'composerHidden',
    );

    // Navigating from a populated expanded session back to an empty welcome
    // session re-applies the 'always' collapsed default.
    mockConnection.sessionId = 'session-populated-always';
    seedPopulatedMessages();
    welcomeView.rerender();
    await flush();
    expect(composerWrapper(welcomeView.container).className).toContain(
      'composerHidden',
    );
    // Same-session /clear under 'always' keeps the composer collapsed (unlike
    // `true`, which expands when collapsible content is cleared).
    testState.messages = [];
    welcomeView.rerender();
    await flush();
    expect(composerWrapper(welcomeView.container).className).toContain(
      'composerHidden',
    );
    seedPopulatedMessages();
    welcomeView.rerender();
    await flush();
    expect(composerWrapper(welcomeView.container).className).toContain(
      'composerHidden',
    );
    act(() => {
      welcomeView.container
        .querySelector<HTMLButtonElement>(
          '[data-web-shell-collapsed-composer-expand]',
        )!
        .click();
    });
    expect(composerWrapper(welcomeView.container).className).not.toContain(
      'composerHidden',
    );
    mockConnection.sessionId = undefined;
    testState.messages = [];
    welcomeView.rerender();
    await flush();
    expect(composerWrapper(welcomeView.container).className).toContain(
      'composerHidden',
    );

    // Switching defaultMobileComposerCollapsed at runtime from 'always' to
    // true or false on an empty welcome view expands symmetrically, and
    // switching back to 'always' re-collapses.
    welcomeView.rerender({
      defaultMobileComposerCollapsed: true,
      mobileWelcomeFooterMiddle: true,
      renderWelcomeFooter: () => <div data-testid="always-welcome-footer" />,
      renderFooter: customFooter,
    });
    await flush();
    expect(composerWrapper(welcomeView.container).className).not.toContain(
      'composerHidden',
    );
    welcomeView.rerender({
      defaultMobileComposerCollapsed: 'always',
      mobileWelcomeFooterMiddle: true,
      renderWelcomeFooter: () => <div data-testid="always-welcome-footer" />,
      renderFooter: customFooter,
    });
    await flush();
    expect(composerWrapper(welcomeView.container).className).toContain(
      'composerHidden',
    );
    welcomeView.rerender({
      defaultMobileComposerCollapsed: false,
      mobileWelcomeFooterMiddle: true,
      renderWelcomeFooter: () => <div data-testid="always-welcome-footer" />,
      renderFooter: customFooter,
    });
    await flush();
    expect(composerWrapper(welcomeView.container).className).not.toContain(
      'composerHidden',
    );
    welcomeView.unmount();

    // Initial blocking alert (runtimeStopped=true) on empty welcome still expands.
    mockConnection.sessionId = undefined;
    mockConnection.runtimeStopped = true;
    testState.messages = [];
    const stoppedEmpty = renderApp({
      defaultMobileComposerCollapsed: 'always',
    });
    await flush();
    expect(composerWrapper(stoppedEmpty.container).className).not.toContain(
      'composerHidden',
    );
    stoppedEmpty.unmount();
    mockConnection.runtimeStopped = false;

    // R4-6 & R5-8: 56px top clearance class is only added when the floating
    // compact sidebar toggle is actually rendered (absent when
    // emptyStateChatHeader hosts the toggle in the header bar or
    // showCompactToggle is false), and compact shells move the 56px bottom
    // inset onto .mobileWelcomeGroup while zeroing the inner content div.
    mockConnection.sessionId = undefined;
    testState.messages = [];
    const compactClientWidthSpy = vi
      .spyOn(HTMLElement.prototype, 'clientWidth', 'get')
      .mockReturnValue(390);
    try {
      const welcomeWithFloatingToggle = renderApp({
        defaultMobileComposerCollapsed: 'always',
        mobileWelcomeFooterMiddle: true,
        renderWelcomeFooter: () => (
          <div data-testid="floating-welcome-footer" />
        ),
        sidebar: { enabled: true },
        header: undefined,
      });
      await flush();
      expect(
        welcomeWithFloatingToggle.container
          .querySelector('[data-web-shell-root]')
          ?.hasAttribute('data-compact-sidebar'),
      ).toBe(true);
      expect(
        welcomeWithFloatingToggle.container.querySelector(
          'button[class*="hamburgerButtonFloating"]',
        ),
      ).not.toBeNull();
      const floatingGroup =
        welcomeWithFloatingToggle.container.querySelector<HTMLElement>(
          '[class*="mobileWelcomeGroup"]',
        );
      expect(floatingGroup?.className).toContain(
        'mobileWelcomeGroupCollapsedWithFloatingToggle',
      );
      expect(
        floatingGroup?.style.getPropertyValue('--web-shell-bottom-panel-inset'),
      ).toBe('56px');
      const floatingInnerContent = floatingGroup?.firstElementChild as
        | HTMLElement
        | null
        | undefined;
      expect(
        floatingInnerContent?.style.getPropertyValue(
          '--web-shell-bottom-panel-inset',
        ),
      ).toBe('0px');
      welcomeWithFloatingToggle.unmount();
    } finally {
      compactClientWidthSpy.mockRestore();
    }

    const welcomeWithHeaderToggle = renderApp({
      defaultMobileComposerCollapsed: 'always',
      mobileWelcomeFooterMiddle: true,
      renderWelcomeFooter: () => <div data-testid="header-welcome-footer" />,
      sidebar: { enabled: true },
      header: { showMobileAccess: true },
    });
    await flush();
    expect(
      welcomeWithHeaderToggle.container.querySelector(
        'button[class*="hamburgerButtonFloating"]',
      ),
    ).toBeNull();
    const headerGroup = welcomeWithHeaderToggle.container.querySelector(
      '[class*="mobileWelcomeGroup"]',
    );
    expect(headerGroup?.className).toContain('mobileWelcomeGroupCollapsed');
    expect(headerGroup?.className).not.toContain(
      'mobileWelcomeGroupCollapsedWithFloatingToggle',
    );
    welcomeWithHeaderToggle.unmount();

    const welcomeWithoutCompactToggle = renderApp({
      defaultMobileComposerCollapsed: 'always',
      mobileWelcomeFooterMiddle: true,
      renderWelcomeFooter: () => <div data-testid="no-toggle-welcome-footer" />,
      sidebar: { enabled: true, showCompactToggle: false },
      header: undefined,
    });
    await flush();
    expect(
      welcomeWithoutCompactToggle.container.querySelector(
        'button[class*="hamburgerButtonFloating"]',
      ),
    ).toBeNull();
    const noToggleGroup = welcomeWithoutCompactToggle.container.querySelector(
      '[class*="mobileWelcomeGroup"]',
    );
    expect(noToggleGroup?.className).toContain('mobileWelcomeGroupCollapsed');
    expect(noToggleGroup?.className).not.toContain(
      'mobileWelcomeGroupCollapsedWithFloatingToggle',
    );
    welcomeWithoutCompactToggle.unmount();

    // simple variant ignores defaultMobileComposerCollapsed="always".
    const simpleEmpty = renderApp({
      composerVariant: 'simple',
      defaultMobileComposerCollapsed: 'always',
    });
    await flush();
    expect(composerWrapper(simpleEmpty.container).className).not.toContain(
      'composerHidden',
    );
    expect(
      simpleEmpty.container.querySelector(
        '[data-web-shell-collapsed-composer-fab]',
      ),
    ).toBeNull();
    simpleEmpty.unmount();

    // Desktop (fine pointer) ignores defaultMobileComposerCollapsed="always"
    // with zero typing rerenders.
    vi.mocked(window.matchMedia).mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
    const desktopFooter = vi.fn(() => (
      <div data-testid="desktop-always-footer" />
    ));
    const desktopEmpty = renderApp({
      defaultMobileComposerCollapsed: 'always',
      renderFooter: desktopFooter,
    });
    await flush();
    expect(composerWrapper(desktopEmpty.container).className).not.toContain(
      'composerHidden',
    );
    expect(
      desktopEmpty.container.querySelector(
        '[data-web-shell-collapsed-composer-fab]',
      ),
    ).toBeNull();
    const rendersBeforeTyping = desktopFooter.mock.calls.length;
    expect(testState.latestChatEditorProps?.onInputTextChange).toBeTypeOf(
      'function',
    );
    act(() => {
      testState.latestChatEditorProps!.onInputTextChange!(
        'desktop welcome typing',
      );
    });
    await flush();
    expect(desktopFooter).toHaveBeenCalledTimes(rendersBeforeTyping);
    desktopEmpty.unmount();
  });

  it('expands the collapsed empty composer when onCreateViaChat primes Scheduled Tasks or Workflow Runs under "always"', async () => {
    enableTouchComposer();
    mockConnection.status = 'connected';
    mockConnection.supportedCommands = { workflowsEnabled: true };

    const exerciseCreateViaChat = async (
      slashCommand: '/schedule' | '/workflows',
      getHandler: () => (() => void) | undefined,
      sessionId: string,
    ) => {
      mockConnection.sessionId = sessionId;
      seedPopulatedMessages();
      const view = renderApp({
        defaultMobileComposerCollapsed: 'always',
      });
      await flush();
      expect(composerWrapper(view.container).className).toContain(
        'composerHidden',
      );

      testState.prompt = slashCommand;
      await clickSubmit(view.container);
      await flush();

      const onCreateViaChat = getHandler();
      expect(onCreateViaChat).toBeTypeOf('function');
      editorInsertText.mockClear();
      editorFocus.mockClear();
      let resolveClear!: () => void;
      mockSessionActions.clearSession.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveClear = resolve;
          }),
      );
      let composerHiddenAtInsert: boolean | undefined;
      let composerHiddenAtFocus: boolean | undefined;
      editorInsertText.mockImplementationOnce(() => {
        composerHiddenAtInsert = composerWrapper(
          view.container,
        ).className.includes('composerHidden');
      });
      editorFocus.mockImplementationOnce(() => {
        composerHiddenAtFocus = composerWrapper(
          view.container,
        ).className.includes('composerHidden');
      });

      await act(async () => {
        onCreateViaChat!();
      });
      // Commit the cleared empty session before clearSession resolves, matching
      // DaemonSessionProvider clearing connection state before settling.
      mockConnection.sessionId = undefined;
      testState.messages = [];
      view.rerender({ defaultMobileComposerCollapsed: 'always' });
      await flush();
      expect(composerWrapper(view.container).className).toContain(
        'composerHidden',
      );

      await act(async () => {
        resolveClear();
        await Promise.resolve();
      });
      await flush();

      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      await flush();

      expect(editorInsertText).toHaveBeenCalledWith(expect.any(String), {
        mode: 'replace',
      });
      expect(editorFocus).toHaveBeenCalled();
      expect(composerHiddenAtInsert).toBe(false);
      expect(composerHiddenAtFocus).toBe(false);
      expect(composerWrapper(view.container).className).not.toContain(
        'composerHidden',
      );
      expect(
        view.container.querySelector('[data-web-shell-collapsed-composer-fab]'),
      ).toBeNull();
      view.unmount();
    };

    await exerciseCreateViaChat(
      '/schedule',
      () => testState.latestScheduledTasksProps?.onCreateViaChat,
      'session-schedule-origin',
    );
    await exerciseCreateViaChat(
      '/workflows',
      () => testState.latestWorkflowRunsProps?.onCreateViaChat,
      'session-workflow-origin',
    );
  });

  it('keeps a draft session expanded when the first prompt materializes across intervening session-less renders, then collapses on later re-entry', async () => {
    enableTouchComposer();
    mockConnection.status = 'connected';

    const exerciseDraftMaterialization = async (
      mode: true | 'always',
      sessionId: string,
    ) => {
      mockConnection.sessionId = undefined;
      testState.messages = [];
      const view = renderApp({ defaultMobileComposerCollapsed: mode });
      await flush();

      if (mode === 'always') {
        expect(composerWrapper(view.container).className).toContain(
          'composerHidden',
        );
        act(() => {
          view.container
            .querySelector<HTMLButtonElement>(
              '[data-web-shell-collapsed-composer-expand]',
            )!
            .click();
        });
      }
      expect(composerWrapper(view.container).className).not.toContain(
        'composerHidden',
      );

      let resolveAttach!: () => void;
      mockSessionActions.createSession.mockResolvedValueOnce({ sessionId });
      mockSessionActions.attachSession.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveAttach = resolve;
          }),
      );

      expect(testState.latestChatEditorProps?.onSubmit).toBeTypeOf('function');
      let submitPromise!: Promise<unknown> | void;
      await act(async () => {
        submitPromise =
          testState.latestChatEditorProps!.onSubmit('hello from draft');
        await Promise.resolve();
      });
      // Let createSession -> onSessionAllocated -> setPendingWelcomePrompt flush
      // at least one render while connection.sessionId is still undefined.
      await flush();
      expect(mockSessionActions.attachSession).toHaveBeenCalledTimes(1);
      expect(composerWrapper(view.container).className).not.toContain(
        'composerHidden',
      );

      await act(async () => {
        resolveAttach();
        await Promise.resolve();
      });
      mockConnection.sessionId = sessionId;
      seedPopulatedMessages();
      view.rerender({ defaultMobileComposerCollapsed: mode });
      await act(async () => {
        await submitPromise;
      });
      await flush();

      expect(composerWrapper(view.container).className).not.toContain(
        'composerHidden',
      );
      expect(
        view.container.querySelector('[data-web-shell-collapsed-composer-fab]'),
      ).toBeNull();

      // Navigating away, expanding, and switching back to the same session must
      // collapse it as an existing session (materialization signal is one-shot).
      mockConnection.sessionId = `${sessionId}-other`;
      view.rerender({ defaultMobileComposerCollapsed: mode });
      await flush();
      expect(composerWrapper(view.container).className).toContain(
        'composerHidden',
      );
      act(() => {
        view.container
          .querySelector<HTMLButtonElement>(
            '[data-web-shell-collapsed-composer-expand]',
          )!
          .click();
      });
      expect(composerWrapper(view.container).className).not.toContain(
        'composerHidden',
      );

      mockConnection.sessionId = sessionId;
      view.rerender({ defaultMobileComposerCollapsed: mode });
      await flush();
      expect(composerWrapper(view.container).className).toContain(
        'composerHidden',
      );

      mockSessionActions.attachSession.mockClear();
      view.unmount();
    };

    await exerciseDraftMaterialization('always', 'session-draft-always');
    await exerciseDraftMaterialization(true, 'session-draft-true');

    // A failed attach after allocation must clear the one-shot materialization
    // signal so a later sidebar navigation into that populated session still
    // applies the collapsed default.
    mockConnection.sessionId = undefined;
    testState.messages = [];
    const failedAttachView = renderApp({
      defaultMobileComposerCollapsed: true,
    });
    await flush();
    expect(composerWrapper(failedAttachView.container).className).not.toContain(
      'composerHidden',
    );
    mockSessionActions.createSession.mockResolvedValueOnce({
      sessionId: 'session-failed-attach',
    });
    mockSessionActions.attachSession.mockRejectedValueOnce(
      new Error('attach failed'),
    );
    expect(testState.latestChatEditorProps?.onSubmit).toBeTypeOf('function');
    await act(async () => {
      await Promise.resolve(
        testState.latestChatEditorProps!.onSubmit('hello failed attach'),
      ).catch(() => undefined);
    });
    await flush();
    expect(mockSessionActions.attachSession).toHaveBeenCalledTimes(1);

    mockConnection.sessionId = 'session-failed-attach';
    seedPopulatedMessages();
    failedAttachView.rerender({ defaultMobileComposerCollapsed: true });
    await flush();
    expect(composerWrapper(failedAttachView.container).className).toContain(
      'composerHidden',
    );
    mockSessionActions.attachSession.mockClear();
    failedAttachView.unmount();
  });
});
