// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { ReasoningSelection } from '@qwen-code/sdk/daemon';
import type { DaemonReasoningControls } from '@qwen-code/web-shell/daemon-react-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  WebShellCustomizationProvider,
  type WebShellCustomization,
} from '../customization';
import { I18nProvider, type WebShellLanguage } from '../i18n';
import {
  MODEL_SHEET_QUERY,
  TOUCH_COMPOSER_QUERY,
} from '../hooks/useIsTouchComposer';
import type {
  WebShellModelPickerContext,
  WebShellModelPickerItemContext,
  WebShellModelPickerItemDetailsContext,
  WebShellModelPickerMount,
} from '../model-picker';
import { WebShellPortalRootContext } from '../portalRoot';
import { ModelChannelsEnabledContext } from '../ModelChannelsEnabledContext';
import { ChatEditor } from './ChatEditor';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

Element.prototype.scrollIntoView = vi.fn();

Object.defineProperty(window, 'matchMedia', {
  writable: true,
  value: vi.fn().mockImplementation(() => ({
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  })),
});

vi.mock('@qwen-code/web-shell/daemon-react-sdk', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@qwen-code/web-shell/daemon-react-sdk')
    >();
  return {
    ...actual,
    useWorkspace: () => ({
      client: {},
      capabilities: { features: [] },
    }),
    useOptionalWorkspace: () => {
      throw new Error('composer must not read the daemon workspace hook');
    },
  };
});

vi.mock('../hooks/useComposerWorkspace.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../hooks/useComposerWorkspace.js')>();
  return {
    ...actual,
    useOptionalComposerWorkspace: () => undefined,
  };
});

vi.mock('../hooks/useComposerCore', async (importOriginal) => {
  const React = await import('react');
  const actual =
    await importOriginal<typeof import('../hooks/useComposerCore')>();
  return {
    ...actual,
    useComposerCore: (options?: Record<string, unknown>) => ({
      containerRef: React.createRef<HTMLDivElement>(),
      viewRef: { current: null },
      workspaceActionsRef: { current: undefined },
      mobileComposer: null,
      focus: vi.fn(),
      submitText: vi.fn(),
      clearText: vi.fn(),
      getText: vi.fn(() => ''),
      hasInput: vi.fn(() => false),
      hasAttachments: false,
      hasContent: false,
      canSubmit: false,
      submitBlocked: Boolean(options?.disabled),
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
      followupState: { isVisible: false, suggestion: '' },
      disabled: Boolean(options?.disabled),
      onAcceptFollowup: vi.fn(),
      onDismissFollowup: vi.fn(),
      slashMenu: null,
      openSlashMenu: vi.fn(() => false),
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

interface RenderProps
  extends Pick<
    ComponentProps<typeof ChatEditor>,
    | 'visibleToolbarActions'
    | 'currentModel'
    | 'availableModels'
    | 'modelPickerScope'
    | 'onSelectModel'
    | 'reasoning'
    | 'onSelectReasoningEffort'
  > {
  customization?: WebShellCustomization;
  language?: WebShellLanguage;
}

const mounted: Array<{
  root: Root;
  container: HTMLDivElement;
  portalRoot: HTMLDivElement;
}> = [];

afterEach(() => {
  for (const { root, container, portalRoot } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
    portalRoot.remove();
  }
});

function renderInto(
  root: Root,
  portalRoot: HTMLDivElement,
  props: RenderProps,
  showModelChannels = true,
) {
  const { customization, language = 'en', ...editorProps } = props;
  act(() => {
    root.render(
      <WebShellPortalRootContext.Provider value={portalRoot}>
        <WebShellCustomizationProvider value={customization ?? {}}>
          <I18nProvider language={language}>
            <ModelChannelsEnabledContext.Provider value={showModelChannels}>
              <ChatEditor
                onSubmit={() => undefined}
                commands={[]}
                showChatWidthToggle={false}
                currentMode="default"
                currentModel="qwen"
                {...editorProps}
              />
            </ModelChannelsEnabledContext.Provider>
          </I18nProvider>
        </WebShellCustomizationProvider>
      </WebShellPortalRootContext.Provider>,
    );
  });
}

function renderChatEditor(props: RenderProps, showModelChannels = true) {
  const container = document.createElement('div');
  container.dataset.webShellRoot = '';
  const portalRoot = document.createElement('div');
  portalRoot.dataset.webShellPortalRoot = '';
  document.body.append(container, portalRoot);
  const root = createRoot(container);
  mounted.push({ root, container, portalRoot });
  renderInto(root, portalRoot, props, showModelChannels);
  return container;
}

function rerenderChatEditor(container: HTMLDivElement, props: RenderProps) {
  const entry = mounted.find((item) => item.container === container);
  if (!entry) throw new Error('container is not mounted');
  renderInto(entry.root, entry.portalRoot, props);
}

function mockCoarsePointerMedia() {
  const media = vi.mocked(window.matchMedia).mockImplementation(
    (query: string) =>
      ({
        matches: query === MODEL_SHEET_QUERY || query === TOUCH_COMPOSER_QUERY,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }) as unknown as MediaQueryList,
  );
  return () =>
    media.mockImplementation(
      () =>
        ({
          matches: false,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        }) as unknown as MediaQueryList,
    );
}

describe('ChatEditor model hover card and mobile slider', () => {
  const scope = {
    sessionId: 'session-1',
    workspaceId: 'workspace-1',
    workspaceCwd: '/repo',
    daemonBaseUrl: 'http://127.0.0.1:4170',
  };
  const modelA = { id: 'shared-model(openai)', label: 'Shared Model' };
  const modelB = { id: 'shared-model(anthropic)', label: 'Shared Model' };
  const open = (container: HTMLElement) =>
    act(() =>
      container
        .querySelector<HTMLButtonElement>('[data-web-shell-model-button]')!
        .click(),
    );
  const row = (id: string) =>
    document.querySelector<HTMLButtonElement>(`[data-model-id="${id}"]`)!;

  it.each(['picker', 'sheet'])('manages models from the %s', async (kind) => {
    const restore = kind === 'sheet' ? mockCoarsePointerMedia() : undefined;
    try {
      const extraModels = Array.from({ length: 7 }, (_, index) => ({
        id: `extra-${index}`,
      }));
      const onManageModels = vi.fn();
      const onSelectModel = vi.fn();
      const container = renderChatEditor({
        visibleToolbarActions: ['model'],
        currentModel: modelA.id,
        availableModels: [modelA, modelB, ...extraModels],
        modelPickerScope: scope,
        onSelectModel,
        customization: { modelPicker: { onManageModels } },
      });
      open(container);
      const menu = document.querySelector(`[data-web-shell-model-${kind}]`)!;
      if (kind === 'picker') {
        const search = menu.querySelector<HTMLInputElement>(
          'input[type="search"]',
        )!;
        act(() => {
          Object.getOwnPropertyDescriptor(
            HTMLInputElement.prototype,
            'value',
          )!.set!.call(search, 'no matching model');
          search.dispatchEvent(new Event('input', { bubbles: true }));
        });
        expect(menu.querySelector('[data-model-id]')).toBeNull();
      }
      const trigger = container.querySelector<HTMLButtonElement>(
        '[data-web-shell-model-button]',
      )!;
      const restoreTriggerFocus = vi.spyOn(trigger, 'focus');
      const manage = [...menu.querySelectorAll('button')].find(
        (button) => button.textContent === 'Manage models',
      );
      act(() => manage!.click());
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(onManageModels).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ ...scope, currentModelId: modelA.id }),
      );
      expect(onSelectModel).not.toHaveBeenCalled();
      expect(menu.isConnected).toBe(false);
      expect(restoreTriggerFocus).not.toHaveBeenCalled();
    } finally {
      restore?.();
    }
  });

  it('cancels alias editing with Escape without closing the model popover', () => {
    const channelKey = 'a'.repeat(64);
    localStorage.clear();
    const container = renderChatEditor({
      visibleToolbarActions: ['model'],
      currentModel: 'shared-model(openai)',
      availableModels: [
        {
          id: 'shared-model(openai)',
          label: 'Shared Model',
          channelKey,
        },
      ],
    });
    open(container);
    act(() =>
      document
        .querySelector<HTMLButtonElement>('[data-channel-alias]')!
        .click(),
    );
    const input = document.querySelector<HTMLInputElement>(
      '[data-channel-input]',
    )!;
    expect(input).toBeTruthy();
    act(() => {
      input.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(document.querySelector('[data-channel-input]')).toBeNull();
    expect(document.activeElement).toBe(
      document.querySelector('[data-channel-alias]'),
    );
    expect(
      document.querySelector('[data-web-shell-toolbar-popover]'),
    ).not.toBeNull();
    expect(localStorage.getItem(`qwen.modelAlias.v1.${channelKey}`)).toBeNull();
  });
  it('preserves a composition Escape without closing the model popover', () => {
    const channelKey = 'a'.repeat(64);
    localStorage.clear();
    const container = renderChatEditor({
      visibleToolbarActions: ['model'],
      currentModel: 'shared-model(openai)',
      availableModels: [
        {
          id: 'shared-model(openai)',
          label: 'Shared Model',
          channelKey,
        },
      ],
    });
    open(container);
    act(() =>
      document
        .querySelector<HTMLButtonElement>('[data-channel-alias]')!
        .click(),
    );
    const input = document.querySelector<HTMLInputElement>(
      '[data-channel-input]',
    )!;
    const event = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(event, 'keyCode', { value: 229 });
    act(() => {
      input.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(false);
    expect(document.querySelector('[data-channel-input]')).toBe(input);
    expect(
      document.querySelector('[data-web-shell-toolbar-popover]'),
    ).not.toBeNull();
  });
  it('keeps channel identity and alias editing when a custom mount falls back', () => {
    localStorage.clear();
    const container = renderChatEditor({
      visibleToolbarActions: ['model'],
      currentModel: 'model-a',
      availableModels: [
        {
          id: 'model-a',
          label: 'Studio',
          channelKey: 'a'.repeat(64),
        },
        {
          id: 'model-b',
          label: 'Studio',
          channelKey: 'b'.repeat(64),
        },
      ],
      modelPickerScope: scope,
      customization: {
        modelPicker: {
          displayContentByModelId: { 'model-a': () => null },
        },
      },
    });
    open(container);
    const first = row('model-a');
    const second = row('model-b');
    expect(first.getAttribute('aria-label')).toBeNull();
    expect(second.getAttribute('aria-label')).toBeNull();
    expect(first.textContent).toContain('#aaaaaaaa');
    expect(second.textContent).toContain('#bbbbbbbb');
    expect(document.querySelectorAll('[data-channel-alias]')).toHaveLength(2);
  });
  it('mounts a channel custom row once and keeps channel details in its name', () => {
    localStorage.clear();
    const channelKey = 'a'.repeat(64);
    localStorage.setItem(`qwen.modelAlias.v1.${channelKey}`, 'Blue');
    const dispose = vi.fn();
    const mountRow = vi.fn((target: HTMLElement) => {
      const node = document.createElement('span');
      node.textContent = 'Custom';
      target.append(node);
      return {
        update: vi.fn(),
        dispose: () => {
          node.remove();
          dispose();
        },
      };
    });
    const props: RenderProps = {
      visibleToolbarActions: ['model'],
      currentModel: 'model-a',
      availableModels: [{ id: 'model-a', label: 'Studio', channelKey }],
      modelPickerScope: scope,
      customization: {
        modelPicker: {
          displayContentByModelId: { 'model-a': mountRow },
        },
      },
    };
    const container = renderChatEditor(props);
    open(container);
    expect(mountRow).toHaveBeenCalledTimes(1);
    expect(dispose).not.toHaveBeenCalled();
    expect(row('model-a').getAttribute('aria-label')).toContain(
      'Studio Blue #aaaaaaaa',
    );
    rerenderChatEditor(container, props);
    expect(mountRow).toHaveBeenCalledTimes(1);
    expect(dispose).not.toHaveBeenCalled();
  });
  it('falls back cleanly when a channel custom row update throws', () => {
    localStorage.clear();
    const dispose = vi.fn();
    const mountRow = vi.fn(() => ({
      update: () => {
        throw new Error('update failed');
      },
      dispose,
    }));
    const props: RenderProps = {
      visibleToolbarActions: ['model'],
      currentModel: 'model-a',
      availableModels: [
        { id: 'model-a', label: 'Studio', channelKey: 'b'.repeat(64) },
        { id: 'model-b', label: 'Studio', channelKey: 'c'.repeat(64) },
      ],
      modelPickerScope: scope,
      customization: {
        modelPicker: {
          displayContentByModelId: { 'model-a': mountRow },
        },
      },
    };
    const container = renderChatEditor(props);
    open(container);
    expect(() =>
      rerenderChatEditor(container, { ...props, currentModel: 'model-b' }),
    ).not.toThrow();
    expect(dispose).toHaveBeenCalled();
    expect(row('model-a').getAttribute('aria-label')).toBeNull();
    expect(row('model-a').textContent).toContain('#bbbbbbbb');
  });

  it('uses a single clean model trigger button without splitting effort into a second button', () => {
    const container = renderChatEditor({
      visibleToolbarActions: ['model'],
      currentModel: 'reasoning-model',
      availableModels: [{ id: 'reasoning-model', label: 'Reasoning Model' }],
      reasoning: { enabled: true, effort: 'high', efforts: ['low', 'high'] },
      onSelectReasoningEffort: vi.fn(),
    });
    const modelButton = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-model-button]',
    )!;
    expect(modelButton.textContent).toBe('Reasoning Model · High');
    expect(
      container.querySelector('[data-web-shell-effort-button]'),
    ).toBeNull();
    act(() => modelButton.click());
    expect(
      document.querySelectorAll('[data-web-shell-toolbar-popover]'),
    ).toHaveLength(1);
    expect(
      document.querySelector(
        '[data-web-shell-toolbar-popover] [data-web-shell-model-reasoning]',
      ),
    ).toBeNull();
  });

  it('ignores a second effort change while the first is pending in the hover card', async () => {
    const write = Promise.withResolvers<void>();
    const onSelectReasoningEffort = vi.fn(() => write.promise);
    const container = renderChatEditor({
      visibleToolbarActions: ['model'],
      currentModel: 'reasoning-model',
      availableModels: [{ id: 'reasoning-model' }],
      reasoning: { enabled: false, effort: 'none', efforts: ['low', 'high'] },
      onSelectReasoningEffort,
    });
    open(container);
    act(() => row('reasoning-model').focus());
    const low = document.querySelector<HTMLButtonElement>(
      '[data-web-shell-model-hover-card] [data-web-shell-effort="low"]',
    )!;
    const high = document.querySelector<HTMLButtonElement>(
      '[data-web-shell-model-hover-card] [data-web-shell-effort="high"]',
    )!;
    act(() => low.click());
    expect(high.isConnected).toBe(true);
    expect(high.getAttribute('aria-disabled')).toBe('true');
    act(() => high.click());
    expect(onSelectReasoningEffort.mock.calls).toEqual([['low']]);
    await act(async () => write.resolve());
    expect(
      document.querySelector('[data-web-shell-model-reasoning]'),
    ).toBeNull();
  });

  it('localizes every fixed effort tier in the hover card after a runtime language change', () => {
    const props: RenderProps = {
      visibleToolbarActions: ['model'],
      currentModel: 'reasoning-model',
      availableModels: [{ id: 'reasoning-model', label: 'Reasoning Model' }],
      reasoning: {
        enabled: true,
        effort: 'max',
        efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      } satisfies DaemonReasoningControls,
    };
    const container = renderChatEditor(props);
    open(container);
    act(() => row('reasoning-model').focus());
    const controls = document.querySelector(
      '[data-web-shell-model-hover-card] [data-web-shell-model-reasoning]',
    );
    expect(controls?.textContent).toContain('Off');
    expect(controls?.textContent).toContain('High');
    expect(controls?.textContent).toContain('Max');
    expect(controls?.textContent).not.toContain('reasoning.effort.');

    rerenderChatEditor(container, { ...props, language: 'zh-CN' });
    expect(controls?.textContent).toContain('关闭');
    expect(controls?.textContent).toContain('高');
    expect(controls?.textContent).toContain('最高');
    expect(controls?.textContent).not.toContain('High');
    expect(controls?.textContent).not.toContain('reasoning.effort.');
  });

  it('switches to a hovered other model and applies its effort in one click', async () => {
    let resolveModel!: (ok: boolean) => void;
    const onSelectModel = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveModel = resolve;
        }),
    );
    const onSelectReasoningEffort = vi.fn(() => true);
    const props: RenderProps = {
      visibleToolbarActions: ['model'],
      currentModel: 'model-a',
      availableModels: [
        {
          id: 'model-a',
          label: 'Model A',
          reasoningPreview: {
            enabled: true,
            effort: 'low',
            efforts: ['low', 'high'],
          },
        },
        {
          id: 'model-b',
          label: 'Model B',
          description: 'Flagship engineering model',
          reasoningPreview: {
            enabled: true,
            effort: 'high',
            efforts: ['low', 'high', 'max'],
            canDisable: false,
          },
        },
      ],
      reasoning: { enabled: true, effort: 'low', efforts: ['low', 'high'] },
      onSelectModel,
      onSelectReasoningEffort,
    };
    const container = renderChatEditor(props);
    open(container);
    act(() => row('model-b').focus());
    expect(row('model-b').textContent).not.toContain(
      'Flagship engineering model',
    );
    const card = document.querySelector('[data-web-shell-model-hover-card]')!;
    expect(card.textContent).toContain('Flagship engineering model');
    expect(
      Array.from(card.querySelectorAll('[data-web-shell-effort]')).map((b) =>
        b.getAttribute('data-web-shell-effort'),
      ),
    ).toEqual(['low', 'high', 'max']);
    act(() => {
      card
        .querySelector<HTMLButtonElement>('[data-web-shell-effort="max"]')
        ?.click();
    });
    expect(onSelectModel).toHaveBeenCalledWith('model-b');
    rerenderChatEditor(container, {
      ...props,
      currentModel: 'model-b',
      reasoning: {
        enabled: true,
        effort: 'high',
        efforts: ['low', 'high', 'max'],
        canDisable: false,
      },
    });
    await act(async () => {
      resolveModel(true);
      await Promise.resolve();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(onSelectReasoningEffort).toHaveBeenCalledWith('max');
    expect(
      document.querySelector('[data-web-shell-toolbar-popover]'),
    ).toBeNull();
  });

  it('mounts host details into the desktop hover card, sets hoverCardManaged only on desktop, and falls back cleanly', () => {
    const mountRow = vi.fn<
      WebShellModelPickerMount<WebShellModelPickerItemContext>
    >((target, ctx) => {
      target.textContent = ctx.model.label;
      return { update() {}, dispose() {} };
    });
    const mountItemDetails = vi.fn<
      WebShellModelPickerMount<WebShellModelPickerItemDetailsContext>
    >((target, ctx) => {
      if (ctx.model.id === modelB.id) return null;
      const box = document.createElement('div');
      box.dataset.testid = 'host-item-details';
      box.textContent = `${ctx.model.label} · 0.8× · hasReasoning=${ctx.hasReasoningControls}`;
      target.append(box);
      return {
        update(next) {
          box.textContent = `${next.model.label} · 0.8× · hasReasoning=${next.hasReasoningControls}`;
        },
        dispose() {
          box.remove();
        },
      };
    });

    const props: RenderProps = {
      visibleToolbarActions: ['model'],
      currentModel: modelA.id,
      availableModels: [
        modelA,
        { ...modelB, description: 'Native fallback description' },
      ],
      modelPickerScope: scope,
      reasoning: { enabled: true, effort: 'high', efforts: ['low', 'high'] },
      customization: {
        modelPicker: {
          displayContentByModelId: { [modelA.id]: mountRow },
          mountItemDetails,
        },
      },
    };
    const container = renderChatEditor(props);
    open(container);
    expect(mountRow.mock.calls[0]?.[1].hoverCardManaged).toBe(true);

    act(() => row(modelA.id).focus());
    const card = document.querySelector('[data-web-shell-model-hover-card]')!;
    expect(card).not.toBeNull();
    expect(
      card.querySelector('[data-testid="host-item-details"]')?.textContent,
    ).toBe('Shared Model · 0.8× · hasReasoning=true');
    expect(
      card.querySelector('[data-web-shell-model-reasoning]'),
    ).not.toBeNull();

    // Returning null falls back to native description cleanly.
    act(() => row(modelB.id).focus());
    expect(card.textContent).toContain('Native fallback description');
    expect(card.querySelector('[data-testid="host-item-details"]')).toBeNull();

    // On mobile bottom sheet, hoverCardManaged is omitted so touch long-press stays active.
    const restoreMedia = mockCoarsePointerMedia();
    try {
      const mobileContainer = renderChatEditor(props);
      open(mobileContainer);
      expect(mountRow.mock.lastCall?.[1].hoverCardManaged).toBeUndefined();
    } finally {
      restoreMedia();
    }
  });

  it('keeps re-syncing hover card placement across a resize when reasoning prop identity changes', () => {
    const originalInnerWidth = window.innerWidth;
    const originalInnerHeight = window.innerHeight;
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      writable: true,
      value: 1024,
    });
    Object.defineProperty(window, 'innerHeight', {
      configurable: true,
      writable: true,
      value: 768,
    });
    let pickerLeft = 452;
    const makeRect = (
      left: number,
      top: number,
      width: number,
      height: number,
    ) =>
      ({
        left,
        top,
        width,
        height,
        right: left + width,
        bottom: top + height,
        x: left,
        y: top,
        toJSON() {
          return this;
        },
      }) as DOMRect;
    const originalRect = HTMLElement.prototype.getBoundingClientRect;
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        if (this.hasAttribute('data-web-shell-model-picker')) {
          return makeRect(pickerLeft, 335, 280, 78);
        }
        if (this.hasAttribute('data-web-shell-root')) {
          return makeRect(0, 0, 1024, 768);
        }
        if (this.matches('[data-model-id="reasoning-model"]')) {
          return makeRect(504, 371, 232, 34);
        }
        return originalRect.call(this);
      });
    const originalRaf = window.requestAnimationFrame;
    const originalCancelRaf = window.cancelAnimationFrame;
    const frames = new Map<number, FrameRequestCallback>();
    let nextFrameId = 1;
    window.requestAnimationFrame = ((callback: FrameRequestCallback) => {
      const id = nextFrameId++;
      frames.set(id, callback);
      return id;
    }) as typeof window.requestAnimationFrame;
    window.cancelAnimationFrame = ((id: number) => {
      frames.delete(id);
    }) as typeof window.cancelAnimationFrame;

    try {
      const reasoning: DaemonReasoningControls = {
        enabled: true,
        effort: 'medium',
        efforts: ['low', 'medium', 'high'],
      };
      const props: RenderProps = {
        visibleToolbarActions: ['model'],
        currentModel: 'reasoning-model',
        availableModels: [{ id: 'reasoning-model', label: 'Reasoning Model' }],
        modelPickerScope: scope,
        reasoning,
      };
      const container = renderChatEditor(props);
      open(container);
      act(() => row('reasoning-model').focus());
      const card = document.querySelector<HTMLElement>(
        '[data-web-shell-model-hover-card]',
      )!;
      expect(card.style.left).toBe('144px');

      act(() => {
        window.dispatchEvent(new Event('resize'));
      });
      expect(card.style.left).toBe('144px');
      expect(frames.size).toBeGreaterThan(0);

      // A parent re-render may hand down a fresh equivalent reasoning object
      // while the picker is still transitioning after the resize.
      act(() => {
        rerenderChatEditor(container, {
          ...props,
          reasoning: { ...reasoning },
        });
      });
      expect(frames.size).toBeGreaterThan(0);

      pickerLeft = 496;
      act(() => {
        for (const [id, callback] of [...frames]) {
          frames.delete(id);
          callback(0);
        }
      });
      expect(card.style.left).toBe('188px');
    } finally {
      rectSpy.mockRestore();
      window.requestAnimationFrame = originalRaf;
      window.cancelAnimationFrame = originalCancelRaf;
      Object.defineProperty(window, 'innerWidth', {
        configurable: true,
        writable: true,
        value: originalInnerWidth,
      });
      Object.defineProperty(window, 'innerHeight', {
        configurable: true,
        writable: true,
        value: originalInnerHeight,
      });
    }
  });

  it('keeps the mobile sheet open when changing the discrete slider and closes on Done', async () => {
    const restoreMedia = mockCoarsePointerMedia();
    try {
      const onSelectReasoningEffort = vi.fn(() => true);
      const container = renderChatEditor({
        visibleToolbarActions: ['model'],
        currentModel: modelA.id,
        availableModels: [modelA, modelB],
        reasoning: { enabled: true, effort: 'high', efforts: ['low', 'high'] },
        onSelectReasoningEffort,
      });
      open(container);
      const sheet = document.querySelector('[data-web-shell-model-sheet]')!;
      const slider = sheet.querySelector<HTMLInputElement>(
        '[data-web-shell-effort-range]',
      )!;
      expect(slider.min).toBe('0');
      expect(slider.max).toBe('2');
      expect(slider.value).toBe('2');

      await act(async () => {
        sheet
          .querySelector<HTMLButtonElement>('[data-web-shell-effort="none"]')!
          .click();
      });
      expect(onSelectReasoningEffort).toHaveBeenCalledWith(
        'none' satisfies ReasoningSelection,
      );
      expect(
        document.querySelector('[data-web-shell-model-sheet]'),
      ).not.toBeNull();

      await act(async () => {
        sheet
          .querySelector<HTMLButtonElement>(
            '[data-web-shell-model-sheet-done]',
          )!
          .click();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(document.querySelector('[data-web-shell-model-sheet]')).toBeNull();
    } finally {
      restoreMedia();
    }
  });

  it('shows inline at-rest effort labels on native rows and passes reasoningLabel to host rows', () => {
    let lastUpdatedContext: WebShellModelPickerItemContext | undefined;
    const mountRow = vi.fn<
      WebShellModelPickerMount<WebShellModelPickerItemContext>
    >((cell, initial) => {
      const span = document.createElement('span');
      const sync = (ctx: WebShellModelPickerItemContext) => {
        lastUpdatedContext = ctx;
        span.textContent = ctx.reasoningLabel
          ? `${ctx.model.label}:${ctx.reasoningLabel}`
          : ctx.model.label;
      };
      sync(initial);
      cell.append(span);
      return {
        update: sync,
        dispose: () => span.remove(),
      };
    });

    const props: RenderProps = {
      visibleToolbarActions: ['model'],
      currentModel: modelA.id,
      availableModels: [
        modelA,
        {
          id: 'non-active-effort',
          label: 'Other Effort',
          reasoningPreview: {
            enabled: true,
            effort: 'medium',
            efforts: ['low', 'medium', 'high'],
          },
        },
        {
          id: 'toggle-only-model',
          label: 'Toggle Only',
          reasoningPreview: {
            enabled: true,
            effort: 'default',
            efforts: [],
          },
        },
        {
          id: 'off-effort',
          label: 'Off Effort',
          reasoningPreview: {
            enabled: false,
            effort: 'medium',
            efforts: ['low', 'medium', 'high'],
          },
        },
        {
          id: 'off-toggle',
          label: 'Off Toggle',
          reasoningPreview: {
            enabled: false,
            effort: 'default',
            efforts: [],
          },
        },
        { id: 'plain-model', label: 'Plain Model' },
      ],
      modelPickerScope: scope,
      reasoning: { enabled: true, effort: 'high', efforts: ['low', 'high'] },
      customization: {
        modelPicker: {
          displayContentByModelId: {
            [modelA.id]: mountRow,
          },
        },
      },
    };

    const container = renderChatEditor(props);
    open(container);

    // Host row receives reasoningLabel at rest without hovering.
    expect(mountRow.mock.calls[0]?.[1].reasoningLabel).toBe('High');
    expect(row(modelA.id).textContent).toContain('Shared Model:High');

    // Native rows render inline effort at rest and omit for non-reasoning models.
    expect(
      row('non-active-effort').querySelector(
        '[data-web-shell-model-row-effort]',
      )?.textContent,
    ).toBe('Medium');
    expect(
      row('toggle-only-model').querySelector(
        '[data-web-shell-model-row-effort]',
      )?.textContent,
    ).toBe('Thinking');
    expect(
      row('plain-model').querySelector('[data-web-shell-model-row-effort]'),
    ).toBeNull();
    expect(
      row('off-effort').querySelector('[data-web-shell-model-row-effort]'),
    ).toBeNull();
    expect(
      row('off-toggle').querySelector('[data-web-shell-model-row-effort]'),
    ).toBeNull();

    // Updates live when effort changes to disabled and when language changes.
    rerenderChatEditor(container, {
      ...props,
      language: 'zh-CN',
      reasoning: { enabled: false, effort: 'none', efforts: ['low', 'high'] },
    });
    expect(lastUpdatedContext?.reasoningLabel).toBeUndefined();
    expect(row(modelA.id).textContent).toContain('Shared Model');
    expect(row(modelA.id).textContent).not.toContain('关闭');
    expect(
      row('non-active-effort').querySelector(
        '[data-web-shell-model-row-effort]',
      )?.textContent,
    ).toBe('中');
    expect(
      row('toggle-only-model').querySelector(
        '[data-web-shell-model-row-effort]',
      )?.textContent,
    ).toBe('深度思考');

    rerenderChatEditor(container, {
      ...props,
      language: 'zh-CN',
      reasoning: { enabled: false, effort: 'none', efforts: ['low', 'high'] },
      customization: {},
    });
    expect(
      row(modelA.id).querySelector('[data-web-shell-model-row-effort]'),
    ).toBeNull();
  });
  it('keeps channel details and thinking-off text in recent row accessible names', () => {
    localStorage.clear();
    const channelKey = 'a'.repeat(64);
    const effortKey = `qwen:composer-effort:${JSON.stringify([scope.daemonBaseUrl, scope.workspaceId, scope.workspaceCwd])}`;
    localStorage.setItem(
      effortKey,
      JSON.stringify([{ id: 'shared-model(openai)', effort: 'none' }]),
    );
    const container = renderChatEditor({
      visibleToolbarActions: ['model'],
      currentModel: 'current-model',
      availableModels: [
        { id: 'current-model', label: 'Current' },
        { id: 'shared-model(openai)', label: 'Shared', channelKey },
      ],
      modelPickerScope: scope,
    });
    open(container);
    const recent = document.querySelector<HTMLButtonElement>(
      '[data-web-shell-recent-model="shared-model(openai)"]',
    );
    expect(recent?.getAttribute('aria-label')).toBeNull();
    expect(recent?.textContent).toContain('Shared');
    expect(recent?.textContent).toContain('#aaaaaaaa');
    expect(recent?.textContent).toContain('Thinking Off');
    localStorage.clear();
  });
  it('hides channel details by default when the setting is off', () => {
    localStorage.clear();
    const channelKey = 'a'.repeat(64);
    localStorage.setItem(`qwen.modelAlias.v1.${channelKey}`, 'Blue');
    const effortKey = `qwen:composer-effort:${JSON.stringify([scope.daemonBaseUrl, scope.workspaceId, scope.workspaceCwd])}`;
    localStorage.setItem(
      effortKey,
      JSON.stringify([{ id: 'model-b', effort: 'none' }]),
    );
    const container = renderChatEditor(
      {
        visibleToolbarActions: ['model'],
        currentModel: 'model-a',
        availableModels: [
          { id: 'model-a', label: 'Studio', channelKey },
          { id: 'model-b', label: 'Peer', channelKey },
          ...Array.from({ length: 8 }, (_, i) => ({
            id: `m${i}`,
            label: `M${i}`,
          })),
        ],
        modelPickerScope: scope,
      },
      false,
    );
    open(container);
    const target = row('model-a');
    expect(target.textContent).toBe('Studio');
    const recent = document.querySelector<HTMLElement>(
      '[data-web-shell-recent-model="model-b"]',
    );
    expect(recent?.textContent).toBe('Peer');
    expect(recent?.textContent).not.toContain('#aaaaaaaa');
    expect(recent?.textContent).not.toContain('Blue');
    expect(recent?.textContent).not.toContain('samples');
    expect(document.querySelector('[data-channel-alias]')).toBeNull();
    expect(document.querySelector('[data-model-channel-key]')).toBeNull();
    expect(target.textContent).not.toContain('#aaaaaaaa');
    expect(target.textContent).not.toContain('samples');
    const search = document.querySelector<HTMLInputElement>(
      'input[type="search"]',
    )!;
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(search, 'Blue');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(document.querySelector('[data-model-id="model-a"]')).toBeNull();
    localStorage.clear();
  });

  function searchModels(value: string) {
    const search = document.querySelector<HTMLInputElement>(
      'input[type="search"]',
    )!;
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(search, value);
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }
  it('filters models by saved channel aliases and reacts to alias storage updates', () => {
    localStorage.clear();
    const channelKey = 'c'.repeat(64);
    const aliasKey = `qwen.modelAlias.v1.${channelKey}`;
    const container = renderChatEditor({
      visibleToolbarActions: ['model'],
      currentModel: 'model-1',
      availableModels: [
        { id: 'channel-model', label: 'Studio', channelKey },
        ...Array.from({ length: 8 }, (_, i) => ({
          id: `m${i}`,
          label: `M${i}`,
        })),
      ],
      modelPickerScope: scope,
    });
    open(container);
    searchModels('Blue');
    expect(
      document.querySelector('[data-model-id="channel-model"]'),
    ).toBeNull();
    localStorage.setItem(aliasKey, 'Blue');
    act(() =>
      window.dispatchEvent(
        new StorageEvent('storage', { key: aliasKey, newValue: 'Blue' }),
      ),
    );
    expect(
      document.querySelector('[data-model-id="channel-model"]'),
    ).not.toBeNull();
    expect(document.querySelectorAll('[data-model-id]')).toHaveLength(1);
    localStorage.clear();
  });
  it('searches raw model ids without matching the shared agent key', () => {
    const raw = 'org/qwen:1';
    const availableModels = Array.from({ length: 9 }, (_, i) => {
      const hostModelId = i === 0 ? raw : `other-${i}`;
      return {
        id: `model:qwen-code:${encodeURIComponent(hostModelId)}`,
        hostModelId,
        label: `Option ${i}`,
      };
    });
    open(
      renderChatEditor({
        visibleToolbarActions: ['model'],
        currentModel: availableModels[1]!.id,
        availableModels,
        modelPickerScope: scope,
      }),
    );
    expect(row(raw).querySelector('[data-model-vendor="qwen"]')).not.toBeNull();
    for (const query of [raw, 'qwen']) {
      searchModels(query);
      expect(document.querySelectorAll('[data-model-id]')).toHaveLength(1);
      expect(row(raw)).not.toBeNull();
    }
  });
  it('keeps internal selection keys while exposing raw model ids to host picker content and callbacks', () => {
    const internalKey = 'model:qwen-code:model-x';
    const rawMount = vi.fn<
      WebShellModelPickerMount<WebShellModelPickerItemContext>
    >((target, context) => {
      target.textContent = `Raw ${context.model.id}`;
      return { update: vi.fn(), dispose: vi.fn() };
    });
    const internalMount = vi.fn(() => null);
    const mountHeader = vi.fn<
      WebShellModelPickerMount<WebShellModelPickerContext>
    >(() => null);
    const mountDetails = vi.fn<
      WebShellModelPickerMount<WebShellModelPickerItemDetailsContext>
    >((target, context) => {
      target.textContent = `Details ${context.model.id}`;
      return { update: vi.fn(), dispose: vi.fn() };
    });
    const toolbarModels: string[] = [];
    const onSelectModel = vi.fn();
    const container = renderChatEditor({
      visibleToolbarActions: ['model'],
      currentModel: internalKey,
      availableModels: [
        {
          id: 'agent:qwen-code',
          hostModelId: 'qwen-code',
          label: 'Server default',
        },
        { id: internalKey, hostModelId: 'model-x', label: 'Model X' },
      ],
      modelPickerScope: scope,
      onSelectModel,
      customization: {
        modelPicker: {
          mountHeader,
          mountItemDetails: mountDetails,
          displayContentByModelId: {
            'model-x': rawMount,
            [internalKey]: internalMount,
          },
        },
        renderComposerToolbarStart: ({ currentModel }) => {
          toolbarModels.push(currentModel);
          return null;
        },
      },
    });
    open(container);
    const rawRow = row('model-x');
    expect(rawRow.textContent).toContain('Raw model-x');
    expect(
      document.querySelector(`[data-model-id="${internalKey}"]`),
    ).toBeNull();
    expect(rawMount).toHaveBeenCalledTimes(1);
    expect(internalMount).not.toHaveBeenCalled();
    expect(rawMount.mock.calls[0]![1]).toMatchObject({
      ...scope,
      currentModelId: 'model-x',
      model: { id: 'model-x', label: 'Model X' },
      isSelected: true,
    });
    expect(mountHeader.mock.calls[0]![1]).toMatchObject({
      currentModelId: 'model-x',
    });
    expect(toolbarModels.at(-1)).toBe('model-x');
    act(() => rawRow.focus());
    const card = document.querySelector('[data-web-shell-model-hover-card]')!;
    expect(card.textContent).toContain('Details model-x');
    expect(mountDetails.mock.calls[0]![1]).toMatchObject({
      currentModelId: 'model-x',
      model: { id: 'model-x', label: 'Model X' },
    });
    act(() => rawRow.click());
    expect(onSelectModel).toHaveBeenCalledWith(internalKey);
  });
  it('uses the raw id for host content on same-named options while selecting distinct internal keys', () => {
    const fallbackKey = 'agent:qwen-code';
    const collisionKey = 'model:qwen-code:qwen-code';
    const onSelectModel = vi.fn();
    const mount = vi.fn<
      WebShellModelPickerMount<WebShellModelPickerItemContext>
    >((target, context) => {
      target.textContent = `Host ${context.model.id}`;
      return { update: vi.fn(), dispose: vi.fn() };
    });
    const container = renderChatEditor({
      visibleToolbarActions: ['model'],
      currentModel: collisionKey,
      availableModels: [
        {
          id: fallbackKey,
          hostModelId: 'qwen-code',
          label: 'Server default',
        },
        { id: collisionKey, hostModelId: 'qwen-code', label: 'Collision' },
      ],
      modelPickerScope: scope,
      onSelectModel,
      customization: {
        modelPicker: { displayContentByModelId: { 'qwen-code': mount } },
      },
    });
    open(container);
    const rows = Array.from(
      document.querySelectorAll<HTMLButtonElement>(
        '[data-model-id="qwen-code"]',
      ),
    );
    expect(rows).toHaveLength(2);
    expect(
      rows.every((item) => item.textContent?.includes('Host qwen-code')),
    ).toBe(true);
    expect(mount).toHaveBeenCalledTimes(2);
    expect(mount.mock.calls.map(([, context]) => context.isSelected)).toEqual([
      false,
      true,
    ]);
    expect(mount.mock.calls.map(([, context]) => context.model.id)).toEqual([
      'qwen-code',
      'qwen-code',
    ]);
    act(() => rows[0]!.click());
    open(container);
    const reopenedRows = Array.from(
      document.querySelectorAll<HTMLButtonElement>(
        '[data-model-id="qwen-code"]',
      ),
    );
    act(() => reopenedRows[1]!.click());
    expect(onSelectModel.mock.calls).toEqual([[fallbackKey], [collisionKey]]);
  });
});

describe('ChatEditor model effort measurement', () => {
  it.each([
    { toolbarWidth: 220, text: 'Reasoning Model · High' },
    { toolbarWidth: 140, text: 'Reasoning Model' },
  ])(
    'drops only the effort suffix when the toolbar budget is $toolbarWidth',
    ({ toolbarWidth, text }) => {
      const bounds = vi
        .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
        .mockImplementation(function () {
          const widths: Record<string, number> = {
            'model:expanded': 180,
            'model:collapsed': 28,
            'model:effort': 60,
          };
          const width =
            widths[this.dataset.toolbarMeasure ?? ''] ??
            (this.querySelector(':scope > [data-web-shell-toolbar-leading]')
              ? toolbarWidth
              : 0);
          return { width } as DOMRect;
        });
      try {
        const container = renderChatEditor({
          visibleToolbarActions: ['model'],
          currentModel: 'gpt-5',
          availableModels: [{ id: 'gpt-5', label: 'Reasoning Model' }],
          reasoning: {
            enabled: true,
            effort: 'high',
            efforts: ['low', 'high'],
          },
        });
        const button = container.querySelector('[data-web-shell-model-button]');
        expect(button?.textContent).toBe(text);
        expect(button?.getAttribute('aria-label')).toContain(
          'Reasoning Model · High',
        );
      } finally {
        bounds.mockRestore();
      }
    },
  );
});
