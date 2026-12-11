// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import {
  act,
  forwardRef,
  useEffect,
  useImperativeHandle,
  type ComponentProps,
} from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  DaemonWorkspaceGitStatus,
  ReasoningSelection,
} from '@qwen-code/sdk/daemon';
import type { DaemonReasoningControls } from '@qwen-code/web-shell/daemon-react-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  WebShellCustomizationProvider,
  type ComposerTagClickHandler,
  type ComposerTagRenderer,
  type WebShellComposerTag,
  type WebShellCustomization,
} from '../customization';
import { I18nProvider, type WebShellLanguage } from '../i18n';
import type { SlashMenuState } from '../hooks/useComposerCore';
import type { AtMentionWorkspaceActions } from '../hooks/useAtMentionSources';
import {
  MODEL_SHEET_QUERY,
  TOUCH_COMPOSER_QUERY,
} from '../hooks/useIsTouchComposer';
import { ChatEditor, type ComposerToolbarAction } from './ChatEditor';
import type { ComposerIntegrations } from './composer/composer-integrations';
import type { LiveVoiceButtonHandle } from '../live/LiveVoiceButton';
import type { VoiceButtonHandle } from '../voice/VoiceButton';
import type {
  WebShellUnavailableModel,
  WebShellUnavailableModelTooltipMount,
} from '../unavailableModels';
import { WebShellPortalRootContext } from '../portalRoot';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

Element.prototype.scrollIntoView = vi.fn();

const mockComposerCoreState = vi.hoisted(() => ({
  composerTags: [] as WebShellComposerTag[],
  pastedImages: [] as Array<{ data: string; media_type: string }>,
  pastedFiles: [] as Array<{
    name: string;
    media_type: string;
    text: string;
    size?: number;
  }>,
  removeTopTag: vi.fn(),
}));

// Mock useWorkspace for workspace-aware composer helpers without a real provider.
vi.mock('@qwen-code/web-shell/daemon-react-sdk', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@qwen-code/web-shell/daemon-react-sdk')
    >();
  return {
    ...actual,
    useWorkspace: () => ({
      client: {
        workspaceGitBranches: vi.fn().mockResolvedValue({
          v: 1,
          local: [],
          remote: [],
          tags: [],
          recent: [],
          head: 'main',
          detached: false,
        }),
        workspaceGitCheckout: vi.fn().mockResolvedValue(undefined),
        workspaceGitCreateBranch: vi.fn().mockResolvedValue(undefined),
        workspaceGitPush: vi
          .fn()
          .mockResolvedValue({ success: true, output: '' }),
        workspaceGitPull: vi
          .fn()
          .mockResolvedValue({ success: true, output: '' }),
        workspaceByCwd: () => ({
          workspaceGit: vi.fn().mockResolvedValue({
            v: 2,
            branch: 'main',
            detached: false,
            staged: 0,
            unstaged: 0,
            untracked: 0,
            conflicted: 0,
            hasUpstream: false,
            ahead: 0,
            behind: 0,
            stashCount: 0,
            operation: null,
            computedAt: 0,
          }),
          workspaceGitBranches: vi.fn().mockResolvedValue({
            v: 1,
            local: [],
            remote: [],
            tags: [],
            recent: [],
            head: 'main',
            detached: false,
          }),
          workspaceGitCheckout: vi.fn().mockResolvedValue(undefined),
          workspaceGitCreateBranch: vi.fn().mockResolvedValue(undefined),
          workspaceGitPush: vi
            .fn()
            .mockResolvedValue({ success: true, output: '' }),
          workspaceGitPull: vi
            .fn()
            .mockResolvedValue({ success: true, output: '' }),
          listWorkspaceSessions: vi.fn().mockResolvedValue([]),
        }),
      },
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
    useOptionalComposerWorkspace: () => uploadWorkspaceState.current,
  };
});

const composerCoreState = vi.hoisted(() => ({
  viewRef: { current: null } as { current: unknown },
  workspaceActionsRef: { current: undefined } as {
    current: AtMentionWorkspaceActions | undefined;
  },
  getText: vi.fn(() => ''),
  setText: vi.fn(),
  insertText: vi.fn(),
  pressEditingKey: vi.fn(),
  setComposing: vi.fn(),
  resetVerticalColumn: vi.fn(),
  expandPastedText: vi.fn(),
  slashMenu: null as SlashMenuState | null,
  focus: vi.fn(),
  closeSlashMenu: vi.fn(),
  acceptSlashCompletion: vi.fn(),
  mobileComposer: null as unknown,
  followupState: { isVisible: false, suggestion: '' } as {
    isVisible: boolean;
    suggestion: string;
  },
  onAcceptFollowup: vi.fn(),
  onDismissFollowup: vi.fn(),
  searchMode: false,
  openHistorySearch: vi.fn(),
  closeSearch: vi.fn(),
  closeAtMenu: vi.fn(),
  imageDropCapture: vi.fn(),
  ingestFiles: vi.fn(),
  clearImageDragState: vi.fn(),
  addTags: vi.fn(),
  imageDragActive: false,
  hasContent: false,
  pendingImageBatchCount: 0,
  shellMode: false,
  setShellMode: vi.fn(),
  toggleShellMode: vi.fn(),
  submitText: vi.fn(),
  submitPreparing: false,
  submitBlocked: false,
  onFileUploadRequest: undefined as
    | ((targetDir: string, restoreQuery?: () => void) => void)
    | undefined,
  workspaceUploadBusy: false,
}));

// Controllable `useOptionalComposerWorkspace()` value for file-upload gating
// tests, supplied through the neutral hook mock above. The daemon-barrel
// `useOptionalWorkspace` entry throws, so re-coupling the composer to the
// daemon hook reddens this suite instead of passing silently.
// Defaults to undefined (upload disabled) so existing tests are unaffected.
const uploadWorkspaceState = vi.hoisted(() => ({
  current: undefined as
    | {
        client: {
          uploadWorkspaceFile: ReturnType<typeof vi.fn>;
          workspaceByCwd?: (cwd: string) => {
            uploadWorkspaceFile: ReturnType<typeof vi.fn>;
          };
        };
        capabilities: {
          features: string[];
          limits?: { maxWorkspaceFileUploadBytes: number };
          workspaces?: Array<{
            cwd: string;
            primary: boolean;
            trusted: boolean;
          }>;
        };
      }
    | undefined,
}));

const voiceButtonState = vi.hoisted(() => ({
  onActiveChange: undefined as ((active: boolean) => void) | undefined,
  onAvailableChange: undefined as ((available: boolean) => void) | undefined,
  onInsert: undefined as
    | ((text: string, options?: { focus?: boolean }) => void)
    | undefined,
  onSend: undefined as (() => void) | undefined,
  onSendTranscript: undefined as ((text: string) => void) | undefined,
  sessionKey: undefined as string | undefined,
  portalContainer: undefined as HTMLElement | null | undefined,
  portalVariant: undefined as 'collapsed' | undefined,
  flush: vi.fn(async () => ''),
}));

Object.defineProperty(window, 'matchMedia', {
  writable: true,
  value: vi.fn().mockImplementation(() => ({
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  })),
});

const latestComposerCoreOptions = vi.hoisted(() => ({
  current: null as Record<string, unknown> | null,
}));

vi.mock('../hooks/useComposerCore', async (importOriginal) => {
  const React = await import('react');
  const actual =
    await importOriginal<typeof import('../hooks/useComposerCore')>();
  return {
    ...actual,
    useComposerCore: (
      options?: Record<string, unknown> & {
        onFileUploadRequest?: (
          targetDir: string,
          restoreQuery?: () => void,
        ) => void;
        workspaceUploadBusy?: boolean;
      },
    ) => {
      latestComposerCoreOptions.current = options ?? null;
      composerCoreState.onFileUploadRequest = options?.onFileUploadRequest;
      composerCoreState.workspaceUploadBusy =
        options?.workspaceUploadBusy ?? false;
      return {
        containerRef: React.createRef<HTMLDivElement>(),
        viewRef: composerCoreState.viewRef,
        workspaceActionsRef: composerCoreState.workspaceActionsRef,
        mobileComposer: composerCoreState.mobileComposer,
        focus: composerCoreState.focus,
        submitText: composerCoreState.submitText,
        clearText: vi.fn(),
        getText: composerCoreState.getText,
        hasInput: vi.fn(() => false),
        hasAttachments:
          mockComposerCoreState.pastedImages.length > 0 ||
          mockComposerCoreState.pastedFiles.length > 0 ||
          mockComposerCoreState.composerTags.length > 0,
        hasContent: composerCoreState.hasContent,
        canSubmit:
          !composerCoreState.submitBlocked &&
          !options?.disabled &&
          !options?.workspaceUploadBusy &&
          composerCoreState.hasContent,
        submitBlocked:
          composerCoreState.submitBlocked ||
          Boolean(options?.disabled) ||
          Boolean(options?.workspaceUploadBusy),
        submitPreparing: composerCoreState.submitPreparing,
        pendingImageBatchCount: composerCoreState.pendingImageBatchCount,
        imageDragActive: composerCoreState.imageDragActive,
        clearImageDragState: composerCoreState.clearImageDragState,
        ingestFiles: composerCoreState.ingestFiles,
        imageTransferHandlers: {
          onDropCapture: composerCoreState.imageDropCapture,
        },
        handle: {
          focus: vi.fn(),
          insertText: vi.fn(),
          setText: vi.fn(),
          clear: vi.fn(),
          retryLast: vi.fn(),
          addTags: vi.fn(),
          removeInlineTags: vi.fn(),
          submit: vi.fn(),
          hasAttachments: () =>
            mockComposerCoreState.pastedImages.length > 0 ||
            mockComposerCoreState.pastedFiles.length > 0 ||
            mockComposerCoreState.composerTags.length > 0,
        },
        pastedImages: mockComposerCoreState.pastedImages,
        removeImage: vi.fn(),
        pastedFiles: mockComposerCoreState.pastedFiles,
        removeFile: vi.fn(),
        expandPastedText: composerCoreState.expandPastedText,
        composerTags: mockComposerCoreState.composerTags,
        removeTopTag: mockComposerCoreState.removeTopTag,
        addTags: composerCoreState.addTags,
        removeInlineTags: vi.fn(),
        insertText: composerCoreState.insertText,
        pressEditingKey: composerCoreState.pressEditingKey,
        setComposing: composerCoreState.setComposing,
        resetVerticalColumn: composerCoreState.resetVerticalColumn,
        setText: composerCoreState.setText,
        submit: vi.fn(),
        clear: vi.fn(),
        retryLast: vi.fn(),
        replaceEditorText: vi.fn(),
        shellMode: composerCoreState.shellMode,
        setShellMode: composerCoreState.setShellMode,
        toggleShellMode: composerCoreState.toggleShellMode,
        currentMode: 'default',
        sessionName: undefined,
        searchState: {
          searchMode: composerCoreState.searchMode,
          searchQuery: '',
          searchMatches: [],
          searchActiveIndex: 0,
          searchInputRef: React.createRef<HTMLInputElement>(),
          searchUiRef: React.createRef<HTMLDivElement>(),
          openHistorySearch: composerCoreState.openHistorySearch,
          closeSearch: composerCoreState.closeSearch,
          submitSearchMatch: vi.fn(),
          handleSearchKeyDown: vi.fn(),
          handleSearchInput: vi.fn(),
          handleSearchCompositionEnd: vi.fn(),
        },
        showShortcutHints: false,
        followupState: composerCoreState.followupState,
        disabled: Boolean(options?.disabled),
        onAcceptFollowup: composerCoreState.onAcceptFollowup,
        onDismissFollowup: composerCoreState.onDismissFollowup,
        slashMenu: composerCoreState.slashMenu,
        closeSlashMenu: composerCoreState.closeSlashMenu,
        selectSlashCompletion: vi.fn(),
        acceptSlashCompletion: composerCoreState.acceptSlashCompletion,
        atMenu: null,
        closeAtMenu: composerCoreState.closeAtMenu,
        selectAtCompletion: vi.fn(),
        acceptAtCompletion: vi.fn(),
        enterAtCategory: vi.fn(),
        backAtCategories: vi.fn(),
        updateAtSearch: vi.fn(),
        selectAtTab: vi.fn(),
      };
    },
  };
});

const liveVoiceState = {
  supported: false,
  active: false,
  portalVariant: undefined as 'sidebar' | 'collapsed' | undefined,
  prepareOpenFromGesture: vi.fn(),
};

const TestBranchPickerPopover: NonNullable<
  ComposerIntegrations['BranchPickerPopover']
> = ({ children, status }) => (
  <div
    data-testid="branch-picker"
    data-status-operation={status?.operation ?? undefined}
    data-status-unstaged={status?.unstaged ?? undefined}
  >
    {children}
  </div>
);

const TestVoiceButton = forwardRef<
  VoiceButtonHandle,
  ComponentProps<NonNullable<ComposerIntegrations['VoiceButton']>>
>(function TestVoiceButton(
  {
    onActiveChange,
    onAvailableChange,
    onInsert,
    onSend,
    onSendTranscript,
    sessionKey,
    portalContainer,
    portalVariant,
  },
  ref,
) {
  voiceButtonState.onActiveChange = onActiveChange;
  voiceButtonState.onAvailableChange = onAvailableChange;
  voiceButtonState.onInsert = onInsert;
  voiceButtonState.onSend = onSend;
  voiceButtonState.onSendTranscript = onSendTranscript;
  voiceButtonState.sessionKey = sessionKey;
  voiceButtonState.portalContainer = portalContainer;
  voiceButtonState.portalVariant = portalVariant;
  useImperativeHandle(ref, () => ({ flush: voiceButtonState.flush }), []);
  return <span data-testid="voice-button" />;
});

const TestLiveVoiceButton = forwardRef<
  LiveVoiceButtonHandle,
  ComponentProps<NonNullable<ComposerIntegrations['LiveVoiceButton']>>
>(function TestLiveVoiceButton(
  { open, onSupportedChange, onActiveChange, portalVariant },
  ref,
) {
  const supported = liveVoiceState.supported;
  const active = liveVoiceState.active;
  liveVoiceState.portalVariant = portalVariant;
  useImperativeHandle(
    ref,
    () => ({ prepareOpenFromGesture: liveVoiceState.prepareOpenFromGesture }),
    [],
  );
  useEffect(() => {
    onSupportedChange?.(supported);
  }, [onSupportedChange, supported]);
  useEffect(() => {
    onActiveChange?.(supported && active);
  }, [onActiveChange, active, supported]);
  return <span data-testid="live-voice-button" data-open={open} />;
});

const TEST_COMPOSER_INTEGRATIONS: ComposerIntegrations = {
  BranchPickerPopover: TestBranchPickerPopover,
  VoiceButton: TestVoiceButton,
  LiveVoiceButton: TestLiveVoiceButton,
};

const mounted: Array<{
  root: Root;
  container: HTMLDivElement;
  portalRoot: HTMLDivElement;
}> = [];

afterEach(() => {
  composerCoreState.slashMenu = null;
  composerCoreState.viewRef.current = null;
  composerCoreState.getText.mockReset().mockReturnValue('');
  composerCoreState.setText.mockReset();
  composerCoreState.insertText.mockReset();
  composerCoreState.pressEditingKey.mockReset();
  composerCoreState.setComposing.mockReset();
  composerCoreState.resetVerticalColumn.mockReset();
  composerCoreState.expandPastedText.mockReset();
  composerCoreState.focus.mockReset();
  composerCoreState.closeSlashMenu.mockReset();
  composerCoreState.acceptSlashCompletion.mockReset();
  composerCoreState.mobileComposer = null;
  composerCoreState.followupState = { isVisible: false, suggestion: '' };
  composerCoreState.onAcceptFollowup.mockReset();
  composerCoreState.onDismissFollowup.mockReset();
  composerCoreState.searchMode = false;
  composerCoreState.openHistorySearch.mockReset();
  composerCoreState.closeSearch.mockReset();
  composerCoreState.closeAtMenu.mockReset();
  composerCoreState.imageDropCapture.mockReset();
  composerCoreState.ingestFiles.mockReset();
  composerCoreState.clearImageDragState.mockReset();
  composerCoreState.addTags.mockReset();
  composerCoreState.setShellMode.mockReset();
  composerCoreState.toggleShellMode.mockReset();
  composerCoreState.submitText.mockReset();
  composerCoreState.submitPreparing = false;
  composerCoreState.submitBlocked = false;
  composerCoreState.shellMode = false;
  composerCoreState.hasContent = false;
  composerCoreState.pendingImageBatchCount = 0;
  composerCoreState.workspaceActionsRef.current = undefined;
  composerCoreState.imageDragActive = false;
  composerCoreState.onFileUploadRequest = undefined;
  voiceButtonState.onActiveChange = undefined;
  voiceButtonState.onAvailableChange = undefined;
  voiceButtonState.onInsert = undefined;
  voiceButtonState.onSend = undefined;
  voiceButtonState.onSendTranscript = undefined;
  voiceButtonState.sessionKey = undefined;
  voiceButtonState.portalContainer = undefined;
  voiceButtonState.portalVariant = undefined;
  voiceButtonState.flush.mockReset().mockResolvedValue('');
  liveVoiceState.supported = false;
  liveVoiceState.active = false;
  liveVoiceState.portalVariant = undefined;
  liveVoiceState.prepareOpenFromGesture.mockReset();
  for (const { root, container, portalRoot } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
    portalRoot.remove();
  }
  mockComposerCoreState.composerTags = [];
  mockComposerCoreState.pastedImages = [];
  mockComposerCoreState.pastedFiles = [];
  mockComposerCoreState.removeTopTag.mockReset();
  latestComposerCoreOptions.current = null;
});

interface ChatEditorRenderProps
  extends Pick<
    ComponentProps<typeof ChatEditor>,
    | 'btwEnabled'
    | 'isPreparing'
    | 'contextChipPlacement'
    | 'mobileControlsRow'
    | 'gitContextControl'
    | 'standaloneTargetSupported'
    | 'onSelectStandaloneTarget'
    | 'workspaceSelectionDisabled'
    | 'workspaces'
    | 'onSelectWorkspace'
    | 'selectedWorkspaceCwd'
    | 'gitModeIntent'
    | 'onGitModeIntentChange'
    | 'contextUsageAlwaysVisible'
    | 'contextUsageControls'
    | 'onOpenContextUsage'
    | 'workflowMode'
    | 'workflowModeStatus'
    | 'workflowModePending'
    | 'onWorkflowModeChange'
    | 'modelPickerScope'
    | 'onCollapseComposer'
  > {
  composerTags?: WebShellComposerTag[];
  pastedImages?: Array<{ data: string; media_type: string }>;
  pastedFiles?: Array<{
    name: string;
    media_type: string;
    text?: string;
    size?: number;
  }>;
  gitBranch?: string;
  gitStatus?: DaemonWorkspaceGitStatus;
  workspaceName?: string;
  workspaceTitle?: string;
  visibleToolbarActions?: readonly ComposerToolbarAction[];
  renderComposerTagTooltip?: ComposerTagRenderer;
  onComposerTagClick?: ComposerTagClickHandler;
  currentMode?: string;
  availableModes?: ComponentProps<typeof ChatEditor>['availableModes'];
  planMode?: boolean;
  modeControlsDisabled?: boolean;
  planControlsDisabled?: boolean;
  onTogglePlan?: () => void;
  isRunning?: boolean;
  onSubmit?: ComponentProps<typeof ChatEditor>['onSubmit'];
  onCancel?: () => void;
  currentModel?: string;
  modelControlsDisabled?: boolean;
  modelRefresh?: ComponentProps<typeof ChatEditor>['modelRefresh'];
  availableModels?: Array<{ id: string; label?: string }>;
  unavailableModels?: readonly WebShellUnavailableModel[];
  mountUnavailableModelTooltip?: WebShellUnavailableModelTooltipMount;
  sessionWorkflowEnabled?: boolean;
  onSelectMode?: (mode: string) => void;
  onSelectModel?: (model: string) => void;
  onAttachmentsChange?: (hasAttachments: boolean) => void;
  onImagePreview?: (src: string, alt?: string) => void;
  onAttachmentPreview?: (file: {
    name: string;
    text?: string;
    workspacePath?: string;
  }) => void;
  tokenCount?: number;
  contextWindow?: number;
  contextUsageKnown?: boolean;
  onShowContextUsage?: () => void;
  contextUsageAlwaysVisible?: boolean;
  commands?: ComponentProps<typeof ChatEditor>['commands'];
  disabled?: boolean;
  atWorkspaceCwd?: string;
  composerScopeKey?: string;
  workspaceFeaturesEnabled?: boolean;
  fileUploadTarget?: ComponentProps<typeof ChatEditor>['fileUploadTarget'];
  attachmentsEnabled?: boolean;
  sessionId?: string;
  customization?: WebShellCustomization;
  language?: WebShellLanguage;
  builtinAtProviders?: WebShellCustomization['builtinAtProviders'];
  atProviders?: WebShellCustomization['atProviders'];
  skills?: ComponentProps<typeof ChatEditor>['skills'];
  onSkillsOpenChange?: (open: boolean) => void;
  skillsLoading?: boolean;
  skillsLoadError?: boolean;
  skillsLoaded?: boolean;
  reasoning?: DaemonReasoningControls;
  onSelectReasoningEffort?: (value: ReasoningSelection) => Promise<void> | void;
  composerIntegrations?: ComposerIntegrations;
}

function renderChatEditorInto(
  root: Root,
  portalRoot: HTMLDivElement,
  props: ChatEditorRenderProps,
) {
  const {
    composerTags,
    pastedImages,
    pastedFiles,
    customization,
    language = 'en',
    renderComposerTagTooltip,
    onComposerTagClick,
    ...chatEditorProps
  } = props;
  const resolvedIntegrations =
    'composerIntegrations' in props
      ? props.composerIntegrations
      : TEST_COMPOSER_INTEGRATIONS;
  if (composerTags) {
    mockComposerCoreState.composerTags = composerTags;
  }
  if (pastedImages) {
    mockComposerCoreState.pastedImages = pastedImages;
  }
  if (pastedFiles) {
    mockComposerCoreState.pastedFiles = pastedFiles;
  }

  act(() => {
    root.render(
      <WebShellPortalRootContext.Provider value={portalRoot}>
        <WebShellCustomizationProvider
          value={{
            ...customization,
            renderComposerTagTooltip,
            onComposerTagClick,
          }}
        >
          <I18nProvider language={language}>
            <ChatEditor
              onSubmit={() => undefined}
              commands={[]}
              showChatWidthToggle={false}
              currentMode="default"
              currentModel="qwen"
              {...chatEditorProps}
              composerIntegrations={resolvedIntegrations}
            />
          </I18nProvider>
        </WebShellCustomizationProvider>
      </WebShellPortalRootContext.Provider>,
    );
  });
}

function renderChatEditor(props: ChatEditorRenderProps) {
  const container = document.createElement('div');
  container.dataset.webShellRoot = '';
  const portalRoot = document.createElement('div');
  portalRoot.dataset.webShellPortalRoot = '';
  document.body.appendChild(container);
  document.body.appendChild(portalRoot);
  const root = createRoot(container);
  mounted.push({ root, container, portalRoot });
  renderChatEditorInto(root, portalRoot, props);

  return container;
}

// Re-render an already-mounted editor with new props (e.g. to switch the
// upload target while a picker session is conceptually open).
function rerenderChatEditor(
  container: HTMLDivElement,
  props: ChatEditorRenderProps,
) {
  const entry = mounted.find((m) => m.container === container);
  if (!entry) throw new Error('container is not mounted by renderChatEditor');
  renderChatEditorInto(entry.root, entry.portalRoot, props);
}

function mockCoarsePointerMedia({ coarse = true } = {}) {
  const media = vi.mocked(window.matchMedia).mockImplementation(
    (query: string) =>
      ({
        matches:
          query === MODEL_SHEET_QUERY ||
          (coarse && query === TOUCH_COMPOSER_QUERY),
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

describe('ChatEditor mobile sheet and context placement', () => {
  it('hands off focus from an open mode bottom sheet when mode controls become disabled', () => {
    const restoreMedia = mockCoarsePointerMedia();
    try {
      const baseProps = {
        visibleToolbarActions: ['approvalMode', 'model'] as const,
        currentMode: 'default',
        availableModes: ['default', 'auto-edit'],
        currentModel: 'qwen3.5-plus',
        availableModels: [{ id: 'qwen3.5-plus', label: 'qwen3.5-plus' }],
      };
      const container = renderChatEditor({ ...baseProps });
      act(() =>
        container
          .querySelector<HTMLButtonElement>('[data-web-shell-mode-button]')!
          .click(),
      );
      const sheetOption = document.querySelector<HTMLButtonElement>(
        '[data-web-shell-mode-sheet] button',
      )!;
      expect(sheetOption).not.toBeNull();
      act(() => sheetOption.focus());
      expect(document.activeElement).toBe(sheetOption);

      rerenderChatEditor(container, {
        ...baseProps,
        modeControlsDisabled: true,
      });
      expect(document.querySelector('[data-web-shell-mode-sheet]')).toBeNull();
      expect(document.activeElement).toBe(
        container.querySelector('[data-web-shell-model-button]'),
      );
    } finally {
      restoreMedia();
    }
  });

  it('guards touch mousedown on the BranchPickerPopover trigger button without blocking mouse clicks', () => {
    const FakeBranchPicker = ({ children }: { children: React.ReactNode }) => (
      <>{children}</>
    );
    const container = renderChatEditor({
      visibleToolbarActions: ['gitBranch'],
      gitBranch: 'main',
      composerIntegrations: {
        BranchPickerPopover: FakeBranchPicker as unknown as NonNullable<
          Parameters<typeof renderChatEditor>[0]
        >['composerIntegrations'] extends { BranchPickerPopover?: infer T }
          ? T
          : never,
      },
    });
    const branchBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label*="main"]',
    )!;
    expect(branchBtn).not.toBeNull();

    act(() => {
      branchBtn.dispatchEvent(new Event('touchstart', { bubbles: true }));
    });
    const touchMouseDown = new MouseEvent('mousedown', {
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      branchBtn.dispatchEvent(touchMouseDown);
    });
    expect(touchMouseDown.defaultPrevented).toBe(true);

    const mousePointerDown = new MouseEvent('pointerdown', { bubbles: true });
    Object.defineProperty(mousePointerDown, 'pointerType', { value: 'mouse' });
    act(() => {
      branchBtn.dispatchEvent(mousePointerDown);
    });
    const mouseDown = new MouseEvent('mousedown', {
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      branchBtn.dispatchEvent(mouseDown);
    });
    expect(mouseDown.defaultPrevented).toBe(false);
  });

  it('renders the below context row on the mobile composer (external control)', () => {
    const restoreMedia = mockCoarsePointerMedia();
    try {
      // Positive control for the external case below: without the mobile
      // composer neither placement can render a row, so both assertions
      // there would hold for the wrong reason.
      const container = renderChatEditor({
        contextChipPlacement: 'below',
        workspaces: [
          {
            id: 'primary',
            cwd: '/repo/a',
            label: 'repo-a',
            primary: true,
            trusted: true,
          },
          {
            id: 'secondary',
            cwd: '/repo/b',
            label: 'repo-b',
            primary: false,
            trusted: true,
          },
        ],
        onSelectWorkspace: vi.fn(),
        gitBranch: 'main',
        gitModeIntent: { mode: 'current' },
        onGitModeIntentChange: vi.fn(),
        visibleToolbarActions: ['workspace', 'gitBranch'],
      });
      expect(
        container.querySelector('[data-web-shell-composer-context-row]'),
      ).not.toBeNull();
    } finally {
      restoreMedia();
    }
  });

  it('keeps the workspace and git chips out of the toolbar when contextChipPlacement is external', () => {
    const restoreMedia = mockCoarsePointerMedia();
    try {
      const container = renderChatEditor({
        contextChipPlacement: 'external',
        workspaces: [
          {
            id: 'primary',
            cwd: '/repo/a',
            label: 'repo-a',
            primary: true,
            trusted: true,
          },
          {
            id: 'secondary',
            cwd: '/repo/b',
            label: 'repo-b',
            primary: false,
            trusted: true,
          },
        ],
        onSelectWorkspace: vi.fn(),
        gitBranch: 'main',
        gitModeIntent: { mode: 'current' },
        onGitModeIntentChange: vi.fn(),
        visibleToolbarActions: ['workspace', 'gitBranch'],
      });
      // No context-row assertion here: contextRowVisible already requires
      // placement === 'below', so it would hold whatever the external clauses
      // do. The two chip assertions are the ones the new clauses control.
      expect(
        container.querySelector('button[aria-label="Workspace"]'),
      ).toBeNull();
      expect(
        container.querySelector('[data-testid="git-mode-chip"]'),
      ).toBeNull();
    } finally {
      restoreMedia();
    }
  });
});
