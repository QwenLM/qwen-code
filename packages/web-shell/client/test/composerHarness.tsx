/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { vi } from 'vitest';
import { I18nProvider } from '../i18n';
import { WebShellPortalRootContext } from '../portalRoot';
import type { WebShellComposerInput } from '../customization';
import type { CommandInfo } from '../adapters/types';
import type { SkillInfo } from '../completions/slashCompletion';
import {
  useComposerCore,
  type UseComposerCoreOptions,
  type UseComposerCoreReturn,
} from '../hooks/useComposerCore';
import { TOUCH_COMPOSER_QUERY } from '../hooks/useIsTouchComposer';
import { ArrowKeyHistoryContext } from '../WebShellContexts';

const originalMatchMedia = window.matchMedia;
const originalMaxTouchPoints = Object.getOwnPropertyDescriptor(
  Navigator.prototype,
  'maxTouchPoints',
);

/** Selects the composer backend: coarse renders the textarea, fine CodeMirror. */
export function mockComposerPointerDevice(coarse: boolean): void {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: coarse && query === TOUCH_COMPOSER_QUERY,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => true,
  })) as unknown as typeof window.matchMedia;
  Object.defineProperty(navigator, 'maxTouchPoints', {
    value: coarse ? 5 : 0,
    configurable: true,
  });
}

export function restoreComposerPointerDevice(): void {
  window.matchMedia = originalMatchMedia;
  if (originalMaxTouchPoints) {
    Object.defineProperty(
      Navigator.prototype,
      'maxTouchPoints',
      originalMaxTouchPoints,
    );
  } else {
    delete (navigator as unknown as Record<string, unknown>)['maxTouchPoints'];
  }
}

export type ComposerHarnessProps = {
  onSubmit: UseComposerCoreOptions['onSubmit'];
  composerInput?: WebShellComposerInput;
  composerInputVersion?: number;
  prepareSubmit?: UseComposerCoreOptions['prepareSubmit'];
  onInputTextChange?: (text: string) => void;
  commands?: CommandInfo[];
  reservedSlashCommandNames?: readonly string[];
  resolveSlashCommand?: (input: string) => boolean;
  skills?: SkillInfo[];
  allowEmptySlashMenu?: boolean;
  disabled?: boolean;
  dialogOpen?: boolean;
  sessionId?: string;
  atWorkspaceCwd?: string;
  expanded?: boolean;
  shellModeEnabled?: boolean;
  oneShotShellMode?: boolean;
  fileReferenceActions?: UseComposerCoreOptions['fileReferenceActions'];
  persistFileReferences?: boolean;
  attachmentsEnabled?: boolean;
  onImageIngestionNotice?: UseComposerCoreOptions['onImageIngestionNotice'];
  followupState?: UseComposerCoreOptions['followupState'];
  onAcceptFollowup?: UseComposerCoreOptions['onAcceptFollowup'];
  onDismissFollowup?: UseComposerCoreOptions['onDismissFollowup'];
  hasFollowupGroup?: UseComposerCoreOptions['hasFollowupGroup'];
  /** Reports the value of the composer textarea on every blur. */
  onBlurObserved?: (valueAtBlur: string) => void;
  /** Receives the hook result of every render. */
  onComposer?: (composer: UseComposerCoreReturn) => void;
};

/**
 * Mirrors the ChatEditor render seam: the mobile backend renders a plain
 * controlled textarea at the single mount point, desktop keeps the
 * CodeMirror container div.
 */
export function ComposerHarness({
  onComposer,
  onBlurObserved,
  onSubmit,
  prepareSubmit,
  onInputTextChange,
  commands = [],
  reservedSlashCommandNames,
  resolveSlashCommand,
  skills = [],
  allowEmptySlashMenu,
  disabled,
  dialogOpen,
  composerInput,
  composerInputVersion,
  sessionId,
  atWorkspaceCwd,
  expanded = false,
  shellModeEnabled,
  oneShotShellMode,
  fileReferenceActions,
  persistFileReferences,
  attachmentsEnabled,
  onImageIngestionNotice,
  followupState,
  onAcceptFollowup,
  onDismissFollowup,
  hasFollowupGroup,
}: ComposerHarnessProps) {
  const composer = useComposerCore({
    onSubmit,
    prepareSubmit,
    onInputTextChange,
    commands,
    reservedSlashCommandNames,
    resolveSlashCommand,
    skills,
    allowEmptySlashMenu,
    disabled,
    dialogOpen,
    editorTheme: {},
    composerInput,
    composerInputVersion,
    sessionId,
    atWorkspaceCwd,
    shellModeEnabled,
    oneShotShellMode,
    fileReferenceActions,
    persistFileReferences,
    attachmentsEnabled,
    onImageIngestionNotice,
    followupState,
    onAcceptFollowup,
    onDismissFollowup,
    hasFollowupGroup,
  });
  onComposer?.(composer);

  return (
    <div {...composer.imageTransferHandlers} data-web-shell-composer-surface>
      {composer.mobileComposer ? (
        <textarea
          ref={composer.mobileComposer.textareaRef}
          value={composer.mobileComposer.value}
          onChange={composer.mobileComposer.onChange}
          onCompositionStart={() => composer.setComposing(true)}
          onCompositionEnd={() => composer.setComposing(false)}
          onFocus={() => composer.mobileComposer?.onFocus?.()}
          onBlur={(event) => {
            onBlurObserved?.(event.currentTarget.value);
            // ChatEditor keeps the slash menu when focus moves into its panel.
            const nextTarget = event.relatedTarget;
            const keepSlashMenu =
              nextTarget instanceof Element &&
              nextTarget.closest('[data-slash-panel]') !== null;
            composer.mobileComposer?.onBlur(event, { keepSlashMenu });
          }}
          onSelect={(event) => {
            composer.resetVerticalColumn();
            composer.mobileComposer?.onSelect?.(event);
          }}
          onKeyDown={composer.mobileComposer.onKeyDown}
          placeholder={composer.mobileComposer.placeholder}
          readOnly={composer.disabled}
          aria-disabled={composer.disabled || undefined}
          data-web-shell-composer-editor
        />
      ) : (
        <div ref={composer.containerRef} data-web-shell-composer-editor />
      )}
      {expanded && composer.mobileComposer && (
        <textarea
          ref={composer.mobileComposer.expandedTextareaRef}
          value={composer.mobileComposer.value}
          onChange={composer.mobileComposer.onChange}
          onCompositionStart={() => composer.setComposing(true)}
          onCompositionEnd={() => composer.setComposing(false)}
          onFocus={() => composer.mobileComposer?.onFocus?.()}
          onBlur={(event) => {
            onBlurObserved?.(event.currentTarget.value);
            composer.mobileComposer?.onBlur();
          }}
          onSelect={() => composer.resetVerticalColumn()}
          onPasteCapture={composer.imageTransferHandlers.onPasteCapture}
          onKeyDown={composer.mobileComposer.onKeyDown}
          readOnly={composer.disabled}
          aria-disabled={composer.disabled || undefined}
          data-expanded
        />
      )}
      {composer.slashMenu && (
        <div data-slash-panel>
          <button type="button" data-slash-panel-item />
        </div>
      )}
      {composer.searchState.searchMode && (
        <input ref={composer.searchState.searchInputRef} data-history-search />
      )}
    </div>
  );
}

export type ComposerMount = {
  /** Only present for a ShadowRoot mount; a light DOM mount goes to `body`. */
  host: HTMLDivElement | null;
  container: HTMLDivElement;
  shadow: ShadowRoot | null;
  root: Root;
};

let activeMount: ComposerMount | null = null;

/** Mounts a React root for a composer; callers render into `root` themselves. */
export function createComposerMount(shadowRoot = false): ComposerMount {
  const host = shadowRoot ? document.createElement('div') : null;
  if (host) document.body.append(host);
  const shadow = host?.attachShadow({ mode: 'open' }) ?? null;
  const container = document.createElement('div');
  (shadow ?? document.body).append(container);
  const root = createRoot(container);
  activeMount = { host, container, shadow, root };
  return { host, container, shadow, root };
}

/** Unmounts the most recent composer mount and removes its DOM. */
export function unmountComposerMount(): void {
  const mount = activeMount;
  activeMount = null;
  if (!mount) return;
  act(() => {
    mount.root.unmount();
  });
  mount.container.remove();
  mount.host?.remove();
}

type Wrap = (children: React.ReactNode) => React.ReactNode;

export type ComposerHarnessMount = ComposerMount & {
  /**
   * Synchronous render; a test that drives it directly wraps it in `act`.
   * `wrap` replaces the provider wrapper (`null` drops an earlier one).
   */
  render: (next?: Partial<ComposerHarnessProps>, wrap?: Wrap | null) => void;
  rerender: (next?: Partial<ComposerHarnessProps>) => Promise<void>;
  getTextarea: () => HTMLTextAreaElement;
  getExpandedTextarea: () => HTMLTextAreaElement;
  getCodeMirrorContent: () => HTMLElement;
};

export async function mountComposerHarness(
  options: ComposerHarnessProps & {
    /** Mocks the pointer media; omitted leaves the pointer to the caller. */
    coarse?: boolean;
    shadowRoot?: boolean;
    /** Wraps the harness providers, e.g. with a context the suite needs. */
    wrap?: Wrap;
  } = {},
): Promise<ComposerHarnessMount> {
  const {
    coarse,
    shadowRoot = false,
    wrap: initialWrap,
    ...initialProps
  } = options;
  if (coarse !== undefined) mockComposerPointerDevice(coarse);
  const mount = createComposerMount(shadowRoot);
  let currentProps: ComposerHarnessProps = initialProps;
  let currentWrap: Wrap | undefined = initialWrap;
  const render = (
    next: Partial<ComposerHarnessProps> = {},
    wrap?: Wrap | null,
  ) => {
    currentProps = { ...currentProps, ...next };
    if (wrap !== undefined) currentWrap = wrap ?? undefined;
    const content = (
      <WebShellPortalRootContext.Provider value={null}>
        <I18nProvider language="en">
          <ComposerHarness {...currentProps} />
        </I18nProvider>
      </WebShellPortalRootContext.Provider>
    );
    mount.root.render(currentWrap ? currentWrap(content) : content);
  };
  await act(async () => {
    render();
  });
  const query = (selector: string) =>
    mount.container.querySelector<HTMLElement>(selector)!;
  return {
    ...mount,
    render,
    rerender: async (next) => {
      await act(async () => {
        render(next);
      });
    },
    getTextarea: () =>
      query('textarea[data-web-shell-composer-editor]') as HTMLTextAreaElement,
    getExpandedTextarea: () =>
      query('textarea[data-expanded]') as HTMLTextAreaElement,
    getCodeMirrorContent: () => query('.cm-content'),
  };
}

export async function mountReplyQuoteHarness(
  options: {
    touch?: boolean;
    sessionId?: string;
    disabled?: boolean;
    composerInputText?: string;
    composerInput?: WebShellComposerInput;
    composerInputVersion?: number;
    arrowKeyHistoryEnabled?: boolean;
    commands?: CommandInfo[];
    reservedSlashCommandNames?: readonly string[];
    resolveSlashCommand?: (input: string) => boolean;
    onSubmit?: UseComposerCoreOptions['onSubmit'];
    onNotice?: UseComposerCoreOptions['onImageIngestionNotice'];
  } = {},
) {
  const onSubmit = options.onSubmit ?? vi.fn(() => true);
  const onNotice = options.onNotice ?? vi.fn();
  let latest!: UseComposerCoreReturn;
  let inputVersion = options.composerInputVersion ?? 1;
  let arrowEnabled = options.arrowKeyHistoryEnabled ?? true;
  const wrap =
    options.arrowKeyHistoryEnabled === undefined
      ? undefined
      : (children: React.ReactNode) => (
          <ArrowKeyHistoryContext.Provider value={{ enabled: arrowEnabled }}>
            {children}
          </ArrowKeyHistoryContext.Provider>
        );
  const mount = await mountComposerHarness({
    coarse: Boolean(options.touch),
    sessionId: options.sessionId,
    disabled: options.disabled,
    commands: options.commands,
    reservedSlashCommandNames: options.reservedSlashCommandNames,
    resolveSlashCommand: options.resolveSlashCommand,
    onSubmit,
    onImageIngestionNotice: onNotice,
    composerInput:
      options.composerInput ??
      (options.composerInputText !== undefined
        ? { text: options.composerInputText }
        : undefined),
    composerInputVersion: inputVersion,
    onComposer: (composer) => {
      latest = composer;
    },
    wrap,
  });
  return {
    ...mount,
    getLatest: () => latest,
    onSubmit,
    onNotice,
    render: (sessionId?: string) => {
      mount.render(sessionId === undefined ? {} : { sessionId });
    },
    setComposerInput: (input: WebShellComposerInput | undefined) => {
      inputVersion += 1;
      mount.render({
        composerInput: input,
        composerInputVersion: inputVersion,
      });
    },
    setArrowKeyHistoryEnabled: (enabled: boolean) => {
      arrowEnabled = enabled;
      mount.render({});
    },
  };
}
