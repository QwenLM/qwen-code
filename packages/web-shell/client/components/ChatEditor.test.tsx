// @vitest-environment jsdom

import {
  act,
  createRef,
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
import type {
  MobileComposerBackend,
  SlashMenuState,
} from '../hooks/useComposerCore';
import type { AtMentionWorkspaceActions } from '../hooks/useAtMentionSources';
import {
  MODEL_SHEET_QUERY,
  TOUCH_COMPOSER_QUERY,
} from '../hooks/useIsTouchComposer';
import {
  ChatEditor,
  COMPOSER_CLICK_WINDOW_MS,
  type ComposerToolbarAction,
} from './ChatEditor';
import type { ComposerIntegrations } from './composer/composer-integrations';
import styles from './ChatEditor.module.css';
import type { LiveVoiceButtonHandle } from '../live/LiveVoiceButton';
import type { VoiceButtonHandle } from '../voice/VoiceButton';
import type {
  WebShellUnavailableModel,
  WebShellUnavailableModelTooltipMount,
} from '../unavailableModels';
import { WebShellPortalRootContext } from '../portalRoot';
import { PASTE_TITLE_MAX_CHARS } from '../utils/largePaste';
import type { ComposerModelHint } from '../utils/composerModels';
import type {
  WebShellModelPickerContext,
  WebShellModelPickerItemContext,
  WebShellModelPickerMount,
} from '../model-picker';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const extraModels = Array.from({ length: 7 }, (_, index) => ({
  id: `extra-${index}`,
}));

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
  useImperativeHandle(
    ref,
    () => ({
      flush: voiceButtonState.flush,
      startHold: () => undefined,
    }),
    [],
  );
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
  availableModels?: ComposerModelHint[];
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

function touchComposer() {
  composerCoreState.mobileComposer = {
    textareaRef: createRef<HTMLTextAreaElement>(),
    expandedTextareaRef: createRef<HTMLTextAreaElement>(),
    value: '',
    onChange: vi.fn(),
    onBlur: vi.fn(),
    placeholder: 'Ask anything',
  } satisfies MobileComposerBackend;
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

/**
 * Model a key press on a button the way jsdom does not: Enter clicks on
 * keydown and Space on keyup, provided the keydown default was allowed.
 */
function pressButtonKey(
  target: HTMLElement,
  event: KeyboardEventInit & { key: string },
  extra: KeyboardEventInit = {},
) {
  const down = new KeyboardEvent('keydown', {
    ...event,
    bubbles: true,
    cancelable: true,
    ...extra,
  });
  act(() => {
    target.dispatchEvent(down);
    if (event.key === ' ') {
      target.dispatchEvent(
        new KeyboardEvent('keyup', { ...event, bubbles: true }),
      );
    }
    if (!down.defaultPrevented) target.click();
  });
  return down;
}

describe('ChatEditor composer glow', () => {
  it('defaults to off and responds to keystrokes only when explicitly enabled', () => {
    const contentDOM = document.createElement('div');
    composerCoreState.viewRef.current = { contentDOM };
    const container = renderChatEditor({});
    const surface = container.querySelector<HTMLElement>(
      '[data-web-shell-composer-surface]',
    )!;

    expect(surface.querySelector(`.${styles.dacAura}`)).toBeNull();
    expect(surface.querySelector(`.${styles.dacHalo}`)).toBeNull();
    contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }));
    expect(surface.hasAttribute('data-dac-typing')).toBe(false);

    rerenderChatEditor(container, {
      customization: { composerGlowEnabled: true },
    });

    expect(surface.querySelector(`.${styles.dacAura}`)).not.toBeNull();
    expect(surface.querySelector(`.${styles.dacHalo}`)).not.toBeNull();
    contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key: 'b' }));
    expect(surface.hasAttribute('data-dac-typing')).toBe(true);
    expect(surface.style.getPropertyValue('--dac-glow-pulse')).toBe('1.0000');

    rerenderChatEditor(container, {
      customization: { composerGlowEnabled: false },
    });

    expect(surface.querySelector(`.${styles.dacAura}`)).toBeNull();
    expect(surface.querySelector(`.${styles.dacHalo}`)).toBeNull();
    expect(surface.style.getPropertyValue('--dac-glow-pulse')).toBe('0.0000');
    contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key: 'c' }));
    expect(surface.hasAttribute('data-dac-typing')).toBe(false);
    expect(surface.style.getPropertyValue('--dac-glow-pulse')).toBe('0.0000');

    rerenderChatEditor(container, {
      customization: { composerGlowEnabled: true },
    });
    expect(surface.querySelector(`.${styles.dacAura}`)).not.toBeNull();
    expect(surface.querySelector(`.${styles.dacHalo}`)).not.toBeNull();
    contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key: 'd' }));
    expect(surface.hasAttribute('data-dac-typing')).toBe(true);
    expect(surface.style.getPropertyValue('--dac-glow-pulse')).toBe('1.0000');
  });
});

describe('ChatEditor simple composer', () => {
  const simple = { composerVariant: 'simple' } as const;

  async function openSimpleMenu(container: HTMLDivElement) {
    const portalRoot = mounted.find(
      (entry) => entry.container === container,
    )!.portalRoot;
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="composer-add-menu-trigger"]',
        )!
        .dispatchEvent(
          new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
        );
    });
    return portalRoot;
  }

  it('provides the add entry in simple mode without changing the default', () => {
    const defaults = renderChatEditor({});
    const explicitDefault = renderChatEditor({
      customization: { composerVariant: 'default' },
    });
    const compact = renderChatEditor({
      customization: simple,
      visibleToolbarActions: ['voice'],
    });

    for (const container of [defaults, explicitDefault]) {
      expect(
        container.querySelector('[data-web-shell-composer-variant="simple"]'),
      ).toBeNull();
      expect(
        container.querySelector('[data-testid="composer-add-menu-trigger"]'),
      ).toBeNull();
    }
    expect(
      compact.querySelector('[data-web-shell-composer-variant="simple"]'),
    ).not.toBeNull();
    expect(
      compact.querySelector('[data-testid="composer-add-menu-trigger"]'),
    ).not.toBeNull();
    expect(
      compact.querySelector('[data-web-shell-composer-editor]'),
    ).not.toBeNull();
  });

  it('requests editor focus after expanding and collapsing the mobile composer', () => {
    touchComposer();
    const container = renderChatEditor({ customization: simple });
    const composer = container.querySelector('[data-web-shell-composer]')!;
    expect(composer.getAttribute('data-web-shell-composer-variant')).toBe(
      'simple',
    );

    for (const [action, variant] of [
      ['expand', 'default'],
      ['collapse', 'simple'],
    ]) {
      const toggle = composer.querySelector<HTMLButtonElement>(
        `[data-web-shell-composer-${action}]`,
      )!;
      composerCoreState.focus.mockClear();
      act(() => toggle.click());
      expect(composer.getAttribute('data-web-shell-composer-variant')).toBe(
        variant,
      );
      expect(
        composerCoreState.focus,
        `focus after ${action}`,
      ).toHaveBeenCalled();
    }
  });

  it('preserves the editor mount when switching between variants', () => {
    const container = renderChatEditor({});
    const editor = container.querySelector('[data-web-shell-composer-editor]');
    expect(editor).not.toBeNull();

    rerenderChatEditor(container, { customization: simple });
    expect(container.querySelector('[data-web-shell-composer-editor]')).toBe(
      editor,
    );

    rerenderChatEditor(container, {
      customization: { composerVariant: 'default' },
    });
    expect(container.querySelector('[data-web-shell-composer-editor]')).toBe(
      editor,
    );
  });

  it('keeps the editor and controls mounted throughout simple voice capture', () => {
    const container = renderChatEditor({
      customization: simple,
      visibleToolbarActions: ['voice'],
    });
    const composer = container.querySelector('[data-web-shell-composer]')!;
    const editor = composer.querySelector('[data-web-shell-composer-editor]');
    const add = composer.querySelector(
      '[data-testid="composer-add-menu-trigger"]',
    );
    const submit = composer.querySelector('[data-web-shell-composer-submit]');
    expect(editor).not.toBeNull();
    expect(add).not.toBeNull();
    expect(submit).not.toBeNull();

    act(() => voiceButtonState.onActiveChange?.(true));
    expect(composer.hasAttribute('data-web-shell-simple-voice-active')).toBe(
      true,
    );
    expect(composer.querySelector('[data-web-shell-composer-editor]')).toBe(
      editor,
    );
    expect(
      composer.querySelector('[data-testid="composer-add-menu-trigger"]'),
    ).toBe(add);
    expect(composer.querySelector('[data-web-shell-composer-submit]')).toBe(
      submit,
    );

    act(() => voiceButtonState.onActiveChange?.(false));
    expect(composer.hasAttribute('data-web-shell-simple-voice-active')).toBe(
      false,
    );
    expect(composer.querySelector('[data-web-shell-composer-editor]')).toBe(
      editor,
    );
    expect(
      composer.querySelector('[data-testid="composer-add-menu-trigger"]'),
    ).toBe(add);
    expect(composer.querySelector('[data-web-shell-composer-submit]')).toBe(
      submit,
    );
  });

  it.each(['session', 'images'] as const)(
    'keeps the idle microphone hidden while preparing %s without hiding active capture',
    (source) => {
      composerCoreState.hasContent = false;
      composerCoreState.pendingImageBatchCount = source === 'images' ? 1 : 0;
      const props = {
        customization: simple,
        visibleToolbarActions: ['voice'] as const,
        isPreparing: source === 'session',
      };
      const container = renderChatEditor(props);
      const voice = container.querySelector<HTMLElement>(
        '[data-web-shell-simple-voice]',
      )!;
      expect(voice.hidden).toBe(true);
      expect(
        container.querySelector('[data-web-shell-simple-idle]'),
      ).toBeNull();
      const submit = container.querySelector<HTMLButtonElement>(
        '[data-web-shell-composer-submit]',
      )!;
      expect(submit.disabled).toBe(true);
      expect(submit.getAttribute('aria-label')).toBe('Loading...');

      act(() => voiceButtonState.onActiveChange?.(true));
      expect(voice.hidden).toBe(false);
      act(() => voiceButtonState.onActiveChange?.(false));
      expect(voice.hidden).toBe(true);

      composerCoreState.pendingImageBatchCount = 0;
      rerenderChatEditor(container, { ...props, isPreparing: false });
      expect(voice.hidden).toBe(false);
      expect(
        container.querySelector('[data-web-shell-simple-idle]'),
      ).not.toBeNull();
    },
  );

  it('keeps advanced and host controls out of the simple composer and menu', async () => {
    const props: ChatEditorRenderProps = {
      customization: {
        ...simple,
        renderComposerToolbarStart: () => <button>Host start action</button>,
        renderComposerToolbarEnd: () => <button>Host end action</button>,
        renderComposerToolbarRight: () => <button>Host right action</button>,
      },
      visibleToolbarActions: ['approvalMode', 'model', 'contextUsage'],
      availableModels: [{ id: 'qwen', label: 'Qwen' }],
      contextUsageAlwaysVisible: true,
      onShowContextUsage: vi.fn(),
    };
    const container = renderChatEditor(props);

    expect(container.querySelector('[data-web-shell-mode-button]')).toBeNull();
    expect(container.querySelector('[data-web-shell-model-button]')).toBeNull();
    expect(
      container.querySelector('[data-web-shell-context-usage]'),
    ).toBeNull();
    expect(container.textContent).not.toContain('Host start action');
    expect(container.textContent).not.toContain('Host end action');
    expect(container.textContent).not.toContain('Host right action');

    const menu = await openSimpleMenu(container);
    expect(menu.querySelector('[data-web-shell-mode-button]')).toBeNull();
    expect(menu.querySelector('[data-web-shell-model-button]')).toBeNull();

    rerenderChatEditor(container, {
      ...props,
      customization: { ...props.customization, composerVariant: 'default' },
    });
    expect(
      container.querySelector('[data-web-shell-mode-button]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-web-shell-model-button]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-web-shell-context-usage]'),
    ).not.toBeNull();
    expect(container.textContent).toContain('Host start action');
    expect(container.textContent).toContain('Host end action');
    expect(container.textContent).toContain('Host right action');
  });

  it('exposes the context ring in simple mode only at high watermark or while compressing', () => {
    const base: ChatEditorRenderProps = {
      customization: simple,
      visibleToolbarActions: ['contextUsage'],
      tokenCount: 79_000,
      contextWindow: 100_000,
      contextUsageKnown: true,
      onShowContextUsage: vi.fn(),
    };
    const container = renderChatEditor(base);
    const ring = () =>
      container.querySelector('[data-web-shell-context-usage]');
    expect(ring()).toBeNull();
    rerenderChatEditor(container, { ...base, tokenCount: 84_200 });
    expect(ring()?.getAttribute('aria-label')).toBe('84.2% context used');
    const compress = vi.fn().mockResolvedValue(undefined);
    rerenderChatEditor(container, {
      ...base,
      tokenCount: 0,
      contextWindow: 0,
      contextUsageKnown: false,
      contextUsageControls: { canCompress: false, compressing: true, compress },
    });
    expect(ring()?.getAttribute('data-compressing')).toBe('true');
  });

  it('keeps excluded optional actions out of the simple input and menu', async () => {
    const container = renderChatEditor({
      customization: simple,
      visibleToolbarActions: [],
      availableModels: [{ id: 'qwen' }],
    });
    const menu = await openSimpleMenu(container);
    for (const root of [container, menu]) {
      expect(root.querySelector('[data-web-shell-mode-button]')).toBeNull();
      expect(root.querySelector('[data-web-shell-model-button]')).toBeNull();
      expect(root.querySelector('[data-testid="voice-button"]')).toBeNull();
    }
  });

  it('preserves send, disabled, and running cancellation behavior', () => {
    vi.useFakeTimers();
    try {
      composerCoreState.hasContent = true;
      const onCancel = vi.fn();
      const props = { customization: simple, onCancel };
      const container = renderChatEditor(props);
      const submit = () =>
        container.querySelector<HTMLButtonElement>(
          '[data-web-shell-composer-submit]',
        )!;
      expect(submit().disabled).toBe(false);
      act(() => submit().click());
      expect(composerCoreState.submitText).toHaveBeenCalledOnce();

      rerenderChatEditor(container, { ...props, disabled: true });
      expect(submit().disabled).toBe(true);
      expect(
        container.querySelector<HTMLButtonElement>(
          '[data-testid="composer-add-menu-trigger"]',
        )!.disabled,
      ).toBe(true);

      composerCoreState.hasContent = false;
      rerenderChatEditor(container, { ...props, isRunning: true });
      expect(submit().disabled).toBe(false);
      // Past the duplicate-activation window that followed the send click.
      vi.advanceTimersByTime(COMPOSER_CLICK_WINDOW_MS);
      act(() => submit().click());
      expect(onCancel).toHaveBeenCalledOnce();
      expect(composerCoreState.submitText).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('immediately retries a refused send with the draft retained', () => {
    vi.useFakeTimers();
    try {
      composerCoreState.hasContent = true;
      const onSubmit = vi.fn().mockReturnValue(false);
      const onCancel = vi.fn();
      composerCoreState.submitText.mockImplementation(() => {
        const submit = latestComposerCoreOptions.current
          ?.onSubmit as ComponentProps<typeof ChatEditor>['onSubmit'];
        return submit('Keep this prompt for retry');
      });
      const container = renderChatEditor({
        customization: simple,
        onSubmit,
        onCancel,
      });
      const submit = container.querySelector<HTMLButtonElement>(
        '[data-web-shell-composer-submit]',
      )!;
      act(() => submit.click());
      expect(composerCoreState.submitText).toHaveBeenCalledOnce();
      expect(composerCoreState.hasContent).toBe(true);
      expect(submit.disabled).toBe(false);
      act(() => submit.click());
      expect(composerCoreState.submitText).toHaveBeenCalledTimes(2);
      expect(onSubmit).toHaveBeenCalledTimes(2);
      expect(onSubmit).toHaveBeenLastCalledWith('Keep this prompt for retry');
      expect(onCancel).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { key: 'Enter', shiftKey: false, stops: true, label: 'Enter' },
    { key: 'Enter', shiftKey: true, stops: false, label: 'Shift+Enter' },
    { key: 'Enter', altKey: true, stops: false, label: 'Alt+Enter' },
    { key: 'Enter', ctrlKey: true, stops: false, label: 'Ctrl+Enter' },
    { key: 'Enter', metaKey: true, stops: false, label: 'Cmd+Enter' },
    { key: ' ', shiftKey: false, stops: true, label: 'Space' },
    { key: ' ', shiftKey: true, stops: true, label: 'Shift+Space' },
  ])(
    'after submitting a held $label never stops and a fresh $label stops=$stops',
    ({
      key,
      shiftKey = false,
      altKey = false,
      ctrlKey = false,
      metaKey = false,
      stops,
    }) => {
      vi.useFakeTimers();
      try {
        composerCoreState.hasContent = true;
        const onCancel = vi.fn();
        const props = { customization: simple, onCancel };
        const container = renderChatEditor(props);
        const submit = container.querySelector<HTMLButtonElement>(
          '[data-web-shell-composer-submit]',
        )!;
        const modifiers = { key, shiftKey, altKey, ctrlKey, metaKey };
        pressButtonKey(submit, modifiers);
        expect(composerCoreState.submitText).toHaveBeenCalledOnce();

        composerCoreState.hasContent = false;
        rerenderChatEditor(container, { ...props, isRunning: true });
        const stop = container.querySelector<HTMLButtonElement>(
          '[data-web-shell-composer-submit]',
        )!;
        // The same element is reused across the two roles.
        expect(stop).toBe(submit);
        const held = pressButtonKey(stop, modifiers, { repeat: true });
        expect(held.defaultPrevented).toBe(true);
        expect(onCancel).not.toHaveBeenCalled();

        // A press after the duplicate-activation window is a deliberate stop.
        vi.advanceTimersByTime(COMPOSER_CLICK_WINDOW_MS);
        const fresh = pressButtonKey(stop, modifiers);
        expect(fresh.defaultPrevented).toBe(!stops);
        expect(onCancel).toHaveBeenCalledTimes(stops ? 1 : 0);
        expect(composerCoreState.submitText).toHaveBeenCalledOnce();

        composerCoreState.hasContent = true;
        rerenderChatEditor(container, props);
        expect(
          container.querySelector('[data-web-shell-composer-submit]'),
        ).toBe(submit);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each([
    { key: 'Enter', shiftKey: false, stops: true, label: 'Enter' },
    { key: 'Enter', shiftKey: true, stops: false, label: 'Shift+Enter' },
    { key: 'Enter', altKey: true, stops: false, label: 'Alt+Enter' },
    { key: 'Enter', ctrlKey: true, stops: false, label: 'Ctrl+Enter' },
    { key: 'Enter', metaKey: true, stops: false, label: 'Cmd+Enter' },
    { key: ' ', shiftKey: false, stops: true, label: 'Space' },
    { key: ' ', shiftKey: true, stops: true, label: 'Shift+Space' },
  ])(
    'on the separate stop button a held $label never stops and a fresh $label stops=$stops',
    ({
      key,
      shiftKey = false,
      altKey = false,
      ctrlKey = false,
      metaKey = false,
      stops,
    }) => {
      composerCoreState.hasContent = true;
      const onCancel = vi.fn();
      const container = renderChatEditor({
        customization: simple,
        isRunning: true,
        onCancel,
      });
      const stop = container.querySelector<HTMLButtonElement>(
        '[data-web-shell-composer-stop]',
      )!;
      const modifiers = { key, shiftKey, altKey, ctrlKey, metaKey };
      const held = pressButtonKey(stop, modifiers, { repeat: true });
      expect(held.defaultPrevented).toBe(true);
      expect(onCancel).not.toHaveBeenCalled();

      const fresh = pressButtonKey(stop, modifiers);
      expect(fresh.defaultPrevented).toBe(!stops);
      expect(onCancel).toHaveBeenCalledTimes(stops ? 1 : 0);
      expect(composerCoreState.submitText).not.toHaveBeenCalled();
    },
  );

  it('does not cancel a submitted prompt on the second click of a double-click', () => {
    vi.useFakeTimers();
    try {
      composerCoreState.hasContent = true;
      const onCancel = vi.fn();
      const props = { customization: simple, onCancel };
      const container = renderChatEditor(props);
      const submit = () =>
        container.querySelector<HTMLButtonElement>(
          '[data-web-shell-composer-submit]',
        )!;
      act(() => {
        submit().dispatchEvent(
          new MouseEvent('click', { bubbles: true, detail: 1 }),
        );
      });
      composerCoreState.hasContent = false;
      rerenderChatEditor(container, { ...props, isRunning: true });
      act(() => {
        submit().dispatchEvent(
          new MouseEvent('click', { bubbles: true, detail: 2 }),
        );
      });
      expect(composerCoreState.submitText).toHaveBeenCalledOnce();
      expect(onCancel).not.toHaveBeenCalled();

      // A later click stops even while the browser still counts it as part of
      // the same multi-click sequence.
      vi.advanceTimersByTime(COMPOSER_CLICK_WINDOW_MS);
      act(() => {
        submit().dispatchEvent(
          new MouseEvent('click', { bubbles: true, detail: 3 }),
        );
      });
      expect(onCancel).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('allows separate Stop in a new turn without advancing time', () => {
    vi.useFakeTimers();
    try {
      composerCoreState.hasContent = true;
      const onSubmit = vi.fn().mockReturnValue(true);
      const onCancel = vi.fn();
      const props = { customization: simple, onSubmit, onCancel };
      const container = renderChatEditor({ ...props, isRunning: true });
      const stop = () =>
        container.querySelector<HTMLButtonElement>(
          '[data-web-shell-composer-stop]',
        )!;
      act(() => stop().click());
      expect(onCancel).toHaveBeenCalledOnce();
      rerenderChatEditor(container, props);
      const submit = latestComposerCoreOptions.current
        ?.onSubmit as ComponentProps<typeof ChatEditor>['onSubmit'];
      act(() => {
        expect(submit('Next turn')).toBe(true);
      });
      expect(onSubmit).toHaveBeenCalledWith('Next turn');
      rerenderChatEditor(container, { ...props, isRunning: true });
      act(() => stop().click());
      expect(onCancel).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels once for a double-click on the separate stop button', () => {
    vi.useFakeTimers();
    try {
      composerCoreState.hasContent = true;
      const onCancel = vi.fn();
      const container = renderChatEditor({
        customization: simple,
        isRunning: true,
        onCancel,
      });
      const stop = () =>
        container.querySelector<HTMLButtonElement>(
          '[data-web-shell-composer-stop]',
        )!;
      act(() => {
        stop().dispatchEvent(
          new MouseEvent('click', { bubbles: true, detail: 1 }),
        );
      });
      act(() => {
        stop().dispatchEvent(
          new MouseEvent('click', { bubbles: true, detail: 2 }),
        );
      });
      expect(onCancel).toHaveBeenCalledOnce();

      vi.advanceTimersByTime(COMPOSER_CLICK_WINDOW_MS);
      act(() => {
        stop().dispatchEvent(
          new MouseEvent('click', { bubbles: true, detail: 3 }),
        );
      });
      expect(onCancel).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('ingests session attachments from the simple add menu', async () => {
    const container = renderChatEditor({
      customization: simple,
      workspaceFeaturesEnabled: false,
      attachmentsEnabled: true,
    });
    const menu = await openSimpleMenu(container);
    await act(async () => {
      menu
        .querySelector<HTMLElement>('[data-testid="composer-add-menu-file"]')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }));
    });
    const file = new File(['simple attachment'], 'note.txt', {
      type: 'text/plain',
    });
    const input =
      container.querySelector<HTMLInputElement>('input[type=file]')!;
    Object.defineProperty(input, 'files', {
      value: [file],
      configurable: true,
    });
    await act(async () => {
      menu
        .querySelector<HTMLElement>(
          '[data-testid="composer-add-menu-file-attach"]',
        )!
        .dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(composerCoreState.ingestFiles).toHaveBeenCalledWith([file]);
  });
});

describe('ChatEditor voice toolbar integration', () => {
  it('keeps dictation and Live together when the host toolbar allows voice', () => {
    const defaults = renderChatEditor({});
    const voiceOnly = renderChatEditor({ visibleToolbarActions: ['voice'] });
    const hidden = renderChatEditor({ visibleToolbarActions: [] });

    for (const container of [defaults, voiceOnly]) {
      expect(
        container.querySelector('[data-testid="voice-button"]'),
      ).not.toBeNull();
      expect(
        container.querySelector('[data-testid="live-voice-button"]'),
      ).not.toBeNull();
    }
    expect(hidden.querySelector('[data-testid="voice-button"]')).toBeNull();
    expect(
      hidden.querySelector('[data-testid="live-voice-button"]'),
    ).toBeNull();
  });

  it('finalizes active dictation into the composer before a submit proceeds', async () => {
    composerCoreState.hasContent = true;
    voiceButtonState.flush.mockResolvedValue('  dictated tail  ');
    renderChatEditor({ visibleToolbarActions: ['voice'] });
    act(() => voiceButtonState.onActiveChange?.(true));

    const prepareSubmit = latestComposerCoreOptions.current?.prepareSubmit as
      | (() => Promise<void>)
      | undefined;
    expect(prepareSubmit).toBeTypeOf('function');
    await act(async () => {
      await prepareSubmit!();
    });
    expect(voiceButtonState.flush).toHaveBeenCalledOnce();
    expect(composerCoreState.insertText).toHaveBeenCalledWith('dictated tail ');
    expect(composerCoreState.focus).toHaveBeenCalled();
  });

  it('does not insert anything when the finalized dictation is empty', async () => {
    composerCoreState.hasContent = true;
    voiceButtonState.flush.mockResolvedValue('   ');
    renderChatEditor({ visibleToolbarActions: ['voice'] });
    act(() => voiceButtonState.onActiveChange?.(true));

    const prepareSubmit = latestComposerCoreOptions.current?.prepareSubmit as
      | (() => Promise<void>)
      | undefined;
    expect(prepareSubmit).toBeTypeOf('function');
    await act(async () => {
      await prepareSubmit!();
    });
    expect(voiceButtonState.flush).toHaveBeenCalledOnce();
    expect(composerCoreState.insertText).not.toHaveBeenCalled();
  });

  it('shows the send button as preparing while a submit finalizes dictation', () => {
    composerCoreState.hasContent = true;
    composerCoreState.submitPreparing = true;
    const container = renderChatEditor({ visibleToolbarActions: ['voice'] });
    const submit = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-composer-submit]',
    )!;
    expect(submit.disabled).toBe(true);
    expect(submit.getAttribute('aria-label')).toBe('Loading...');
    act(() => submit.click());
    expect(composerCoreState.submitText).not.toHaveBeenCalled();
  });

  it('keeps the running-agent stop button usable while a submit finalizes dictation', () => {
    composerCoreState.hasContent = true;
    composerCoreState.submitPreparing = true;
    const onCancel = vi.fn();
    const container = renderChatEditor({
      customization: { composerVariant: 'simple' },
      visibleToolbarActions: ['voice'],
      isRunning: true,
      onCancel,
    });
    const stop = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-composer-stop]',
    )!;
    expect(stop.disabled).toBe(false);
    act(() => stop.click());
    expect(onCancel).toHaveBeenCalledOnce();
    const submit = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-composer-submit]',
    )!;
    expect(submit.disabled).toBe(true);
  });

  it('keeps the desktop stop affordance usable while a submit finalizes dictation', () => {
    // Empty draft during a run: the submit button doubles as the Stop control.
    composerCoreState.hasContent = false;
    composerCoreState.submitPreparing = true;
    const onCancel = vi.fn();
    const container = renderChatEditor({
      visibleToolbarActions: ['voice'],
      isRunning: true,
      onCancel,
    });
    const submit = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-composer-submit]',
    )!;
    expect(submit.disabled).toBe(false);
    expect(submit.getAttribute('aria-label')).toBe('esc to cancel');
    act(() => submit.click());
    expect(onCancel).toHaveBeenCalledOnce();
    expect(composerCoreState.submitText).not.toHaveBeenCalled();
  });

  it('enables Send for an active dictation even with an empty draft', () => {
    composerCoreState.hasContent = false;
    const container = renderChatEditor({ visibleToolbarActions: ['voice'] });
    const submit = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-composer-submit]',
    )!;
    expect(submit.disabled).toBe(true);

    act(() => voiceButtonState.onActiveChange?.(true));
    expect(submit.disabled).toBe(false);
    act(() => submit.click());
    expect(composerCoreState.submitText).toHaveBeenCalledOnce();

    act(() => voiceButtonState.onActiveChange?.(false));
    expect(submit.disabled).toBe(true);
  });

  it('installs the submit finalizer only while a capture is active', () => {
    renderChatEditor({ visibleToolbarActions: ['voice'] });
    expect(latestComposerCoreOptions.current?.prepareSubmit).toBeUndefined();

    act(() => voiceButtonState.onActiveChange?.(true));
    expect(latestComposerCoreOptions.current?.prepareSubmit).toBeTypeOf(
      'function',
    );

    act(() => voiceButtonState.onActiveChange?.(false));
    expect(latestComposerCoreOptions.current?.prepareSubmit).toBeUndefined();
  });

  it('sends the dictation instead of cancelling when a capture is active during a run', () => {
    // Touch layouts have no Enter-to-submit: with an active dictation the
    // button must send (queue) it, not take the Stop role.
    composerCoreState.hasContent = false;
    const onCancel = vi.fn();
    const container = renderChatEditor({
      visibleToolbarActions: ['voice'],
      isRunning: true,
      onCancel,
    });
    act(() => voiceButtonState.onActiveChange?.(true));
    const submit = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-composer-submit]',
    )!;
    expect(submit.disabled).toBe(false);
    expect(submit.getAttribute('aria-label')).toBe('Send message');
    act(() => submit.click());
    expect(composerCoreState.submitText).toHaveBeenCalledOnce();
    expect(onCancel).not.toHaveBeenCalled();
  });

  it('keeps Send disabled while submit guards block even with an active capture', () => {
    composerCoreState.hasContent = false;
    composerCoreState.submitBlocked = true;
    const container = renderChatEditor({ visibleToolbarActions: ['voice'] });
    act(() => voiceButtonState.onActiveChange?.(true));
    const submit = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-composer-submit]',
    )!;
    expect(submit.disabled).toBe(true);
  });

  it('keeps a stop control reachable during dictation on an empty draft', () => {
    composerCoreState.hasContent = false;
    composerCoreState.submitPreparing = true;
    const onCancel = vi.fn();
    const container = renderChatEditor({
      customization: { composerVariant: 'simple' },
      visibleToolbarActions: ['voice'],
      isRunning: true,
      onCancel,
    });
    act(() => voiceButtonState.onActiveChange?.(true));
    const stop = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-composer-stop]',
    );
    expect(stop).not.toBeNull();
    expect(stop!.disabled).toBe(false);
    act(() => stop!.click());
    expect(onCancel).toHaveBeenCalledOnce();
  });

  it('inserts the finalized transcript directly in the simple variant', async () => {
    voiceButtonState.flush.mockResolvedValue('simple tail');
    // Record whether the finalizer was still installed when the insertion
    // happened: direct insertion runs while voiceActive is true; the
    // deferred review path only inserts after the voiceActive=false render
    // uninstalls it — too late for the submit in the same continuation.
    let prepareSubmitAtInsert: unknown;
    composerCoreState.insertText.mockImplementation(() => {
      prepareSubmitAtInsert = latestComposerCoreOptions.current?.prepareSubmit;
    });
    renderChatEditor({
      customization: { composerVariant: 'simple' },
      visibleToolbarActions: ['voice'],
    });
    act(() => voiceButtonState.onActiveChange?.(true));

    const prepareSubmit = latestComposerCoreOptions.current?.prepareSubmit as
      | (() => Promise<void>)
      | undefined;
    expect(prepareSubmit).toBeTypeOf('function');
    await act(async () => {
      await prepareSubmit!();
    });
    expect(composerCoreState.insertText).toHaveBeenCalledWith('simple tail ');
    expect(prepareSubmitAtInsert).toBeTypeOf('function');
  });
});

describe('ChatEditor add menu (+)', () => {
  const trigger = (container: HTMLElement) =>
    container.querySelector<HTMLButtonElement>(
      '[data-testid="composer-add-menu-trigger"]',
    );

  it('renders at the front of the toolbar when addMenu is opted in', () => {
    const container = renderChatEditor({
      visibleToolbarActions: ['addMenu', 'approvalMode', 'voice'],
    });
    const button = trigger(container);
    expect(button).not.toBeNull();
    const leading = container.querySelector(
      '[data-web-shell-toolbar-leading]',
    )!;
    expect(leading.contains(button)).toBe(true);
    const modeButton = container.querySelector('[data-web-shell-mode-button]')!;
    expect(
      button!.compareDocumentPosition(modeButton) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it('does not render when addMenu is not in the toolbar list', () => {
    const container = renderChatEditor({
      visibleToolbarActions: ['approvalMode', 'voice'],
    });
    expect(trigger(container)).toBeNull();
  });

  it('yields the add entry to the host when the host owns it', () => {
    const container = renderChatEditor({
      customization: { hostOwnsAddMenu: true },
      visibleToolbarActions: ['addMenu', 'approvalMode'],
    });
    expect(trigger(container)).toBeNull();
  });

  it('yields the touch commands-only entry to the host too', () => {
    touchComposer();
    const container = renderChatEditor({
      customization: {
        hostOwnsAddMenu: true,
        renderComposerToolbarStart: () => <button>Host add action</button>,
      },
      visibleToolbarActions: ['commands'],
    });
    expect(trigger(container)).toBeNull();
    expect(container.textContent).toContain('Host add action');
  });

  it('keeps the touch commands-only entry when the host does not own it', () => {
    touchComposer();
    const container = renderChatEditor({
      visibleToolbarActions: ['commands'],
    });
    expect(trigger(container)).not.toBeNull();
  });

  it('keeps session attachments available without workspace actions', async () => {
    const container = renderChatEditor({
      visibleToolbarActions: ['addMenu'],
      workspaceFeaturesEnabled: false,
      attachmentsEnabled: true,
    });
    const portalRoot = await openAddSubmenu(
      container,
      'composer-add-menu-file',
    );

    expect(
      portalRoot.querySelector('[data-testid="composer-add-menu-file-attach"]'),
    ).not.toBeNull();
    expect(
      portalRoot.querySelector(
        '[data-testid="composer-add-menu-file-upload"]:not([data-disabled])',
      ),
    ).toBeNull();
  });

  it('stays off by default when the host passes no toolbar list', () => {
    const container = renderChatEditor({});
    expect(trigger(container)).toBeNull();
  });

  it('keeps the skills submenu open when the draft materializes its session', async () => {
    const props = {
      visibleToolbarActions: ['addMenu' as const],
      addMenuScopeKey: 'draft-scope',
      skills: [{ name: 'session-skill', description: 'Session skill' }],
      onSkillsOpenChange: vi.fn(),
    };
    const container = renderChatEditor({
      ...props,
      sessionId: undefined,
      atWorkspaceCwd: undefined,
    });
    const portalRoot = await openAddSubmenu(
      container,
      'composer-add-menu-skills',
    );
    const item = () =>
      portalRoot.querySelector('[data-testid="composer-add-menu-skills-item"]');
    expect(item()).not.toBeNull();

    rerenderChatEditor(container, {
      ...props,
      sessionId: 'session-1',
      atWorkspaceCwd: '/work/b',
    });
    expect(item()).not.toBeNull();

    rerenderChatEditor(container, {
      ...props,
      addMenuScopeKey: 'session-1',
      sessionId: 'session-1',
      atWorkspaceCwd: '/work/b',
    });
    expect(item()).toBeNull();
  });

  it('discards a pending file picker when the composer owner changes', async () => {
    const container = renderChatEditor({
      visibleToolbarActions: ['addMenu'],
      sessionId: 'session-a',
    });
    const portalRoot = await openAddSubmenu(
      container,
      'composer-add-menu-file',
    );
    await act(async () => {
      portalRoot
        .querySelector<HTMLElement>(
          '[data-testid="composer-add-menu-file-attach"]',
        )!
        .dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }));
    });
    const staleInput = container.querySelector<HTMLInputElement>(
      'input[type="file"]:not([data-web-shell-upload-input])',
    )!;

    rerenderChatEditor(container, {
      visibleToolbarActions: ['addMenu'],
      sessionId: 'session-b',
    });
    expect(staleInput.isConnected).toBe(false);

    Object.defineProperty(staleInput, 'files', {
      value: [new File(['hello'], 'note.txt', { type: 'text/plain' })],
      configurable: true,
    });
    await act(async () => {
      staleInput.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(composerCoreState.ingestFiles).not.toHaveBeenCalled();
  });

  it('discards a pending file picker when file ingestion is disabled', async () => {
    const container = renderChatEditor({
      visibleToolbarActions: ['addMenu'],
      customization: { fileUploadEnabled: true },
    });
    const portalRoot = await openAddSubmenu(
      container,
      'composer-add-menu-file',
    );
    await act(async () => {
      portalRoot
        .querySelector<HTMLElement>(
          '[data-testid="composer-add-menu-file-attach"]',
        )!
        .dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }));
    });
    const staleInput = container.querySelector<HTMLInputElement>(
      'input[type="file"]:not([data-web-shell-upload-input])',
    )!;

    composerCoreState.focus.mockClear();
    rerenderChatEditor(container, {
      visibleToolbarActions: ['addMenu'],
      customization: { fileUploadEnabled: false },
    });
    expect(staleInput.isConnected).toBe(false);
    expect(composerCoreState.focus).toHaveBeenCalled();

    Object.defineProperty(staleInput, 'files', {
      value: [new File(['hello'], 'note.txt', { type: 'text/plain' })],
      configurable: true,
    });
    await act(async () => {
      staleInput.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(composerCoreState.ingestFiles).not.toHaveBeenCalled();
  });

  it('closes an open add menu when the composer becomes disabled', async () => {
    const container = renderChatEditor({
      visibleToolbarActions: ['addMenu'],
    });
    await openAddSubmenu(container, 'composer-add-menu-file');

    rerenderChatEditor(container, {
      visibleToolbarActions: ['addMenu'],
      disabled: true,
    });

    const portalRoot = mounted.find(
      (entry) => entry.container === container,
    )!.portalRoot;
    expect(
      portalRoot.querySelector('[data-testid="composer-add-menu-file"]'),
    ).toBeNull();
  });

  it('closes an open add menu when a workspace capability disappears', async () => {
    composerCoreState.workspaceActionsRef.current = {
      loadExtensionsStatus: vi.fn().mockResolvedValue({
        extensions: [
          {
            name: 'reviewer',
            description: 'Reviews code',
            isActive: true,
          },
        ],
      }),
    };
    const container = renderChatEditor({
      visibleToolbarActions: ['addMenu'],
    });
    const portalRoot = await openAddSubmenu(
      container,
      'composer-add-menu-extensions',
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(
      portalRoot.querySelector(
        '[data-testid="composer-add-menu-extensions-item"]',
      ),
    ).not.toBeNull();

    composerCoreState.workspaceActionsRef.current = undefined;
    composerCoreState.focus.mockClear();
    rerenderChatEditor(container, { visibleToolbarActions: ['addMenu'] });

    expect(
      portalRoot.querySelector(
        '[data-testid="composer-add-menu-extensions-item"]',
      ),
    ).toBeNull();
    expect(composerCoreState.focus).toHaveBeenCalled();
  });

  async function openAddSubmenu(container: HTMLDivElement, testId: string) {
    const portalRoot = mounted.find(
      (entry) => entry.container === container,
    )!.portalRoot;
    await act(async () => {
      trigger(container)!.dispatchEvent(
        new MouseEvent(
          composerCoreState.mobileComposer ? 'click' : 'pointerdown',
          { bubbles: true, button: 0 },
        ),
      );
    });
    await act(async () => {
      portalRoot
        .querySelector<HTMLElement>(`[data-testid="${testId}"]`)!
        .dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }));
    });
    return portalRoot;
  }

  it('routes add-menu attachments through the composer file lane', async () => {
    const container = renderChatEditor({ visibleToolbarActions: ['addMenu'] });
    const portalRoot = await openAddSubmenu(
      container,
      'composer-add-menu-file',
    );
    await act(async () => {
      portalRoot
        .querySelector<HTMLElement>(
          '[data-testid="composer-add-menu-file-attach"]',
        )!
        .dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }));
    });
    const file = new File(['hello'], 'note.txt', { type: 'text/plain' });
    const input =
      container.querySelector<HTMLInputElement>('input[type=file]')!;
    Object.defineProperty(input, 'files', {
      value: [file],
      configurable: true,
    });
    await act(async () => {
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });

    expect(composerCoreState.ingestFiles).toHaveBeenCalledWith([file]);
    expect(composerCoreState.focus).toHaveBeenCalled();
  });

  it('refocuses the composer when the add-menu file picker is canceled', async () => {
    const container = renderChatEditor({ visibleToolbarActions: ['addMenu'] });
    const portalRoot = await openAddSubmenu(
      container,
      'composer-add-menu-file',
    );
    await act(async () => {
      portalRoot
        .querySelector<HTMLElement>(
          '[data-testid="composer-add-menu-file-attach"]',
        )!
        .dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }));
    });
    const input =
      container.querySelector<HTMLInputElement>('input[type=file]')!;
    composerCoreState.focus.mockClear();
    await act(async () => {
      input.dispatchEvent(new Event('cancel'));
    });

    expect(composerCoreState.ingestFiles).not.toHaveBeenCalled();
    expect(composerCoreState.focus).toHaveBeenCalled();
  });

  it('routes add-menu references through the inline tag lane', async () => {
    let docLength = 0;
    const dispatch = vi.fn();
    composerCoreState.viewRef.current = {
      state: {
        doc: {
          get length() {
            return docLength;
          },
        },
      },
      dispatch,
    };
    composerCoreState.addTags.mockImplementation(() => {
      docLength = 14;
    });
    composerCoreState.workspaceActionsRef.current = {
      globWorkspace: vi.fn().mockResolvedValue({ matches: ['src/index.ts'] }),
    };
    const container = renderChatEditor({ visibleToolbarActions: ['addMenu'] });
    const portalRoot = await openAddSubmenu(
      container,
      'composer-add-menu-reference-file',
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    await act(async () => {
      portalRoot
        .querySelector<HTMLElement>(
          '[data-testid="composer-add-menu-reference-file-item"]',
        )!
        .dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }));
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    expect(composerCoreState.addTags).toHaveBeenCalledWith(
      [expect.objectContaining({ kind: 'file', serialized: '@src/index.ts' })],
      { placement: 'inline', position: 'end' },
    );
    expect(dispatch).toHaveBeenCalledWith({
      selection: { anchor: 14 },
      scrollIntoView: true,
    });
    expect(composerCoreState.focus).toHaveBeenCalled();
  });

  async function selectReviewSkill(container: HTMLDivElement) {
    const portalRoot = await openAddSubmenu(
      container,
      'composer-add-menu-skills',
    );
    const skill = portalRoot.querySelector<HTMLElement>(
      '[data-testid="composer-add-menu-skills-item"]',
    )!;
    await act(async () => {
      skill.dispatchEvent(
        new MouseEvent('click', { bubbles: true, button: 0 }),
      );
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
  }

  it('prepends a skill without replacing the desktop draft', async () => {
    const dispatch = vi.fn();
    const focus = vi.fn();
    composerCoreState.viewRef.current = {
      state: { doc: { toString: () => 'existing draft' } },
      dispatch,
      focus,
    };
    const container = renderChatEditor({
      visibleToolbarActions: ['addMenu'],
      skills: [{ name: 'review', description: '' }],
    });

    await selectReviewSkill(container);

    expect(dispatch).toHaveBeenCalledWith({
      changes: { from: 0, to: 0, insert: '/review ' },
      selection: { anchor: 8 },
      scrollIntoView: true,
    });
    expect(focus).toHaveBeenCalled();
  });

  it('refocuses the desktop editor when the skill is already prepended', async () => {
    const dispatch = vi.fn();
    const focus = vi.fn();
    composerCoreState.viewRef.current = {
      state: { doc: { toString: () => '/review existing draft' } },
      dispatch,
      focus,
    };
    const container = renderChatEditor({
      visibleToolbarActions: ['addMenu'],
      skills: [{ name: 'review', description: '' }],
    });

    await selectReviewSkill(container);

    expect(dispatch).not.toHaveBeenCalled();
    expect(composerCoreState.focus).toHaveBeenCalled();
  });

  it('prepends a skill through the textarea backend on touch', async () => {
    composerCoreState.mobileComposer = {
      textareaRef: createRef<HTMLTextAreaElement>(),
      expandedTextareaRef: createRef<HTMLTextAreaElement>(),
      value: 'existing draft',
      onChange: vi.fn(),
      onBlur: vi.fn(),
      placeholder: 'Ask anything',
    } satisfies MobileComposerBackend;
    composerCoreState.getText.mockReturnValue('existing draft');
    const container = renderChatEditor({
      visibleToolbarActions: ['addMenu'],
      skills: [{ name: 'review', description: '' }],
    });

    await selectReviewSkill(container);

    expect(composerCoreState.insertText).toHaveBeenCalledWith('/review ');
    expect(composerCoreState.setText).not.toHaveBeenCalled();
    expect(
      container.querySelector<HTMLTextAreaElement>('textarea')!.selectionStart,
    ).toBe(0);
  });
});

describe('ChatEditor context usage ring', () => {
  const ring = (container: HTMLElement) =>
    container.querySelector<HTMLButtonElement>(
      '[data-web-shell-context-usage]',
    );

  it('shows observed zero and enables a read-only popup without inventing action handlers', async () => {
    const container = renderChatEditor({
      tokenCount: 0,
      contextWindow: 1000,
      contextUsageKnown: true,
      visibleToolbarActions: ['contextUsage'],
    });
    expect(ring(container)!.disabled).toBe(false);
    expect(ring(container)!.textContent).toBe('0.0%');
    await act(async () => ring(container)!.click());
    const card = document.querySelector('[data-web-shell-context-popover]')!;
    expect(card.querySelector('dl')?.textContent).toContain('0 tokens');
    expect(card.querySelectorAll('button')).toHaveLength(0);
    await act(async () => ring(container)!.click());
    expect(
      document.querySelector('[data-web-shell-context-popover]'),
    ).toBeNull();
  });

  it('opens a read-only popover for inferred usage without host callbacks', async () => {
    const container = renderChatEditor({
      tokenCount: 100,
      contextWindow: 1000,
    });
    expect(ring(container)!.disabled).toBe(false);
    await act(async () => ring(container)!.click());
    const card = document.querySelector('[data-web-shell-context-popover]')!;
    expect(card).not.toBeNull();
    expect(card.querySelector('dl')?.textContent).toContain('100 tokens');
  });

  it('keeps explicit unknown separate from Local inferred counts and preserves the Local details action', async () => {
    const openDetails = vi.fn();
    const container = renderChatEditor({
      tokenCount: 123,
      contextWindow: 1000,
      contextUsageKnown: false,
      contextUsageAlwaysVisible: true,
      onOpenContextUsage: openDetails,
    });
    expect(ring(container)!.textContent).toBe('');
    await act(async () => ring(container)!.click());
    const card = document.querySelector('[data-web-shell-context-popover]')!;
    expect(card).not.toBeNull();
    expect(openDetails).not.toHaveBeenCalled();
    const detailsButton = Array.from(card.querySelectorAll('button')).find(
      (button) => button.textContent === 'View details',
    )!;
    await act(async () => detailsButton.click());
    expect(openDetails).toHaveBeenCalledOnce();
    expect(
      document.querySelector('[data-web-shell-context-popover]'),
    ).toBeNull();
    rerenderChatEditor(container, {
      tokenCount: 123,
      contextWindow: 1000,
      onOpenContextUsage: openDetails,
    });
    expect(ring(container)!.textContent).toBe('12.3%');
  });

  it('renders in toolbarRight before the voice actions', () => {
    const container = renderChatEditor({
      tokenCount: 34_298,
      contextWindow: 100_000,
      onShowContextUsage: vi.fn(),
    });

    const button = ring(container)!;
    expect(button).not.toBeNull();
    expect(button.getAttribute('aria-label')).toBe('34.3% context used');
    expect(button.textContent).toBe('34.3%');
    expect(
      button.querySelector('[data-level]')?.getAttribute('data-level'),
    ).toBe('normal');
    const liveVoice = container.querySelector(
      '[data-testid="live-voice-button"]',
    )!;
    // The ring sits immediately left of the voice cluster.
    expect(
      button.compareDocumentPosition(liveVoice) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it('is controlled by the contextUsage toolbar action', () => {
    const shown = renderChatEditor({
      tokenCount: 100,
      contextWindow: 1000,
      visibleToolbarActions: ['contextUsage'],
    });
    const hidden = renderChatEditor({
      tokenCount: 100,
      contextWindow: 1000,
      visibleToolbarActions: ['voice'],
    });

    expect(ring(shown)).not.toBeNull();
    expect(ring(hidden)).toBeNull();
  });

  it('stays hidden while usage or the context window is unknown', () => {
    const noUsage = renderChatEditor({ tokenCount: 0, contextWindow: 1000 });
    const noWindow = renderChatEditor({ tokenCount: 100, contextWindow: 0 });

    expect(ring(noUsage)).toBeNull();
    expect(ring(noWindow)).toBeNull();
  });

  it('discards a pending hover when the owning session changes', async () => {
    vi.useFakeTimers();
    try {
      const props = {
        sessionId: 'session-a',
        tokenCount: 100,
        contextWindow: 1000,
        onShowContextUsage: vi.fn(),
      };
      const container = renderChatEditor(props);
      act(() =>
        ring(container)!.dispatchEvent(
          new MouseEvent('pointermove', { bubbles: true }),
        ),
      );
      rerenderChatEditor(container, { ...props, sessionId: 'session-b' });
      expect(ring(container)).not.toBeNull();
      await act(async () => vi.advanceTimersByTimeAsync(350));
      expect(
        document.querySelector('[data-web-shell-context-popover]'),
      ).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps live hover actions available for an always-visible ring with unknown counts', async () => {
    const compress = vi.fn().mockResolvedValue(undefined);
    const onOpenContextUsage = vi.fn();
    const onShowContextUsage = vi.fn();
    const getContextUsage = vi.fn();
    const container = renderChatEditor({
      contextUsageAlwaysVisible: true,
      onOpenContextUsage,
      onShowContextUsage,
      contextUsageControls: {
        sessionId: 'session-1',
        captureOwner: () => ({ isCurrent: () => true }),
        canCompress: true,
        compressing: false,
        compress,
        getContextUsage,
      },
    });
    await act(async () => ring(container)!.focus());
    const card = document.querySelector('[data-web-shell-context-popover]')!;
    expect(card.querySelector('dl')).toBeNull();
    expect(ring(container)!.hasAttribute('aria-describedby')).toBe(false);
    expect(container.querySelector('[id$="-description"]')).toBeNull();
    const buttons = Array.from(card.querySelectorAll('button'));
    const compression = buttons.find(
      (button) => button.textContent === 'Compress context',
    )!;
    expect(compression.disabled).toBe(false);
    await act(async () => compression.click());
    expect(compress).toHaveBeenCalledOnce();
    await act(async () =>
      buttons.find((button) => button.textContent === 'View details')!.click(),
    );
    expect(onOpenContextUsage).toHaveBeenCalledOnce();
    expect(onShowContextUsage).not.toHaveBeenCalled();
    expect(getContextUsage).not.toHaveBeenCalled();
  });

  it('opens the popover on a ring click and reaches the details panel from its button', async () => {
    const onOpenContextUsage = vi.fn();
    const onShowContextUsage = vi.fn();
    const container = renderChatEditor({
      tokenCount: 100,
      contextWindow: 1000,
      onOpenContextUsage,
      onShowContextUsage,
    });

    await act(async () => ring(container)!.click());
    const card = document.querySelector('[data-web-shell-context-popover]')!;
    expect(card).not.toBeNull();
    expect(onOpenContextUsage).not.toHaveBeenCalled();
    expect(onShowContextUsage).not.toHaveBeenCalled();
    const detailsButton = Array.from(card.querySelectorAll('button')).find(
      (button) => button.textContent === 'View details',
    )!;
    await act(async () => detailsButton.click());
    expect(onOpenContextUsage).toHaveBeenCalledTimes(1);
    expect(onShowContextUsage).not.toHaveBeenCalled();
  });

  it('falls back to a transcript snapshot button when the host has no details panel', async () => {
    const onShowContextUsage = vi.fn();
    const container = renderChatEditor({
      tokenCount: 100,
      contextWindow: 1000,
      onShowContextUsage,
    });

    await act(async () => ring(container)!.click());
    const card = document.querySelector('[data-web-shell-context-popover]')!;
    expect(card).not.toBeNull();
    expect(onShowContextUsage).not.toHaveBeenCalled();
    const snapshotButton = Array.from(card.querySelectorAll('button')).find(
      (button) => button.textContent === 'View snapshot',
    )!;
    await act(async () => snapshotButton.click());
    expect(onShowContextUsage).toHaveBeenCalledTimes(1);
    expect(
      document.querySelector('[data-web-shell-context-popover]'),
    ).toBeNull();
  });

  it('drops the conversation snapshot button when the host has a details panel', async () => {
    const container = renderChatEditor({
      tokenCount: 100,
      contextWindow: 1000,
      onOpenContextUsage: vi.fn(),
      onShowContextUsage: vi.fn(),
    });

    await act(async () => {
      ring(container)!.focus();
    });

    const tooltip = document.querySelector('[data-web-shell-context-popover]')!;
    expect(tooltip.textContent).toContain('Context Usage');
    expect(tooltip.textContent).not.toContain(
      'Click to view the breakdown in the conversation.',
    );
    expect(tooltip.textContent).not.toContain('View snapshot');
    expect(tooltip.textContent).toContain('View details');
  });

  it('shows the used/total detail in the hover card on focus', async () => {
    const container = renderChatEditor({
      tokenCount: 53_600,
      contextWindow: 1_000_000,
      onShowContextUsage: vi.fn(),
    });

    await act(async () => {
      ring(container)!.focus();
    });

    const tooltip = document.querySelector('[data-web-shell-context-popover]')!;
    expect(tooltip.textContent).toContain('Context Usage');
    expect(tooltip.textContent).toContain('5.4%');
    const used = (53_600).toLocaleString();
    const total = (1_000_000).toLocaleString();
    const remaining = (946_400).toLocaleString();
    expect(tooltip.textContent).toContain(`${used} tokens`);
    expect(tooltip.textContent).toContain(`${total} tokens`);
    expect(tooltip.textContent).toContain(`Remaining${remaining} tokens`);
    expect(tooltip.textContent).toContain('View snapshot');
    expect(
      tooltip.querySelector<HTMLElement>('[data-level]')?.style.width,
    ).toBe('5.36%');
    expect(
      document
        .getElementById(ring(container)!.getAttribute('aria-controls')!)
        ?.getAttribute('aria-label'),
    ).toBe('Context Usage');
    expect(
      document.getElementById(
        ring(container)!.getAttribute('aria-describedby')!,
      )?.textContent,
    ).toBe(`${used} of ${total} tokens used`);
  });

  it('shows zero remaining capacity when usage exceeds the context window', async () => {
    const container = renderChatEditor({
      tokenCount: 120_000,
      contextWindow: 100_000,
      onShowContextUsage: vi.fn(),
    });
    await act(async () => {
      ring(container)!.focus();
    });
    expect(
      document.querySelector('[data-web-shell-context-popover]')?.textContent,
    ).toContain('Remaining0 tokens');
  });

  it.each([
    [60, 'normal'],
    [61, 'warning'],
    [80, 'warning'],
    [81, 'error'],
  ] as const)(
    'uses %s percent severity in the visible label and focused tooltip',
    async (tokenCount, level) => {
      const container = renderChatEditor({
        tokenCount,
        contextWindow: 100,
        onShowContextUsage: vi.fn(),
      });
      await act(async () => {
        ring(container)!.focus();
      });
      expect(
        ring(container)!
          .querySelector('[data-level]')
          ?.getAttribute('data-level'),
      ).toBe(level);
      expect(
        document
          .querySelector('[data-web-shell-context-popover] [data-level]')
          ?.getAttribute('data-level'),
      ).toBe(level);
    },
  );

  it('escalates the arc color at the /context panel thresholds', () => {
    const arcClass = (container: HTMLElement) =>
      ring(container)!.querySelectorAll('circle')[1].getAttribute('class') ??
      '';

    const warn = renderChatEditor({ tokenCount: 61, contextWindow: 100 });
    const error = renderChatEditor({ tokenCount: 81, contextWindow: 100 });
    const normal = renderChatEditor({ tokenCount: 60, contextWindow: 100 });
    // Both thresholds are strict: exactly 80% is still warning, matching the
    // /context panel.
    const atError = renderChatEditor({ tokenCount: 80, contextWindow: 100 });

    expect(arcClass(warn)).toContain('contextRingValueWarning');
    expect(arcClass(error)).toContain('contextRingValueError');
    expect(arcClass(normal)).not.toContain('Warning');
    expect(arcClass(normal)).not.toContain('Error');
    expect(arcClass(atError)).toContain('contextRingValueWarning');
    expect(arcClass(atError)).not.toContain('contextRingValueError');
  });

  it('caps the arc at 100% while the label keeps the real overflow', () => {
    const container = renderChatEditor({
      tokenCount: 150,
      contextWindow: 100,
    });

    const button = ring(container)!;
    expect(button.getAttribute('aria-label')).toBe('150.0% context used');
    expect(button.textContent).toBe('150.0%');
    expect(
      button.querySelector('[data-level]')?.getAttribute('data-level'),
    ).toBe('error');
    const arc = button.querySelectorAll('circle')[1];
    expect(arc.getAttribute('stroke-dashoffset')).toBe('0');
  });
});

describe('ChatEditor attachment reporting', () => {
  it('renders attachments with a file icon, title, and type', () => {
    const container = renderChatEditor({
      pastedFiles: [
        {
          name: 'report.html',
          media_type: 'text/html',
        },
      ],
    });
    const attachments = container.querySelector(
      '[data-web-shell-composer-attachments]',
    );
    expect(
      attachments?.querySelector('[data-file-type-icon="html"]'),
    ).not.toBeNull();
    expect(
      attachments?.querySelector('[title="report.html"]')?.textContent,
    ).toBe('report.html');
    expect(attachments?.querySelector('[title="HTML"]')?.textContent).toBe(
      'HTML',
    );
    expect(
      attachments?.querySelector('button[aria-label="Remove report.html"]'),
    ).not.toBeNull();
  });

  it('shows a folded paste with its size and expands it on request', () => {
    const text = `${'line\n'.repeat(199)}line`;
    const onAttachmentPreview = vi.fn();
    const container = renderChatEditor({
      pastedFiles: [
        {
          name: 'pasted-text.txt',
          media_type: 'text/plain',
          text,
          size: 1000,
        },
      ],
      onAttachmentPreview,
    });
    const attachments = container.querySelector(
      '[data-web-shell-composer-attachments]',
    );
    expect(attachments?.textContent).toContain('1000 B');
    expect(attachments?.textContent).not.toContain('lines');

    // The action leads the second line and the size follows it.
    const meta = container.querySelector<HTMLElement>(
      '[class*="fileChipMeta"]',
    );
    expect(meta?.firstElementChild?.className).toContain('fileChipExpand');
    expect(meta?.lastElementChild?.textContent).toBe('1000 B');

    const buttons = Array.from(attachments?.querySelectorAll('button') ?? []);
    expect(buttons).toHaveLength(3);
    act(() => {
      buttons
        .find((button) => button.className.includes('fileChipTitle'))!
        .click();
    });
    expect(onAttachmentPreview).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'pasted-text.txt', text }),
    );

    const expand = buttons.find((button) =>
      button.textContent?.includes('Show inline'),
    )!;
    expect(expand).toBeDefined();
    act(() => {
      expand.click();
    });
    expect(composerCoreState.expandPastedText).toHaveBeenCalledWith(0);
  });

  it('titles a folded paste with its first line instead of the file name', () => {
    const container = renderChatEditor({
      pastedFiles: [
        {
          name: 'pasted-text.txt',
          media_type: 'text/plain',
          text: 'ERROR connection refused\nstack line\n'.repeat(100),
          size: 4000,
        },
      ],
    });
    const attachments = container.querySelector(
      '[data-web-shell-composer-attachments]',
    );
    const title = container.querySelector<HTMLElement>(
      '[class*="fileChipTitle"]',
    );
    expect(title?.textContent?.replace(/…$/, '')).toBe(
      'ERROR connection refused stack line'.slice(0, PASTE_TITLE_MAX_CHARS),
    );
    expect(title?.getAttribute('title')).toBe(title?.textContent);
    expect(attachments?.textContent).not.toContain('pasted-text.txt');
  });

  it('fills the title past a one-word first line', () => {
    const container = renderChatEditor({
      pastedFiles: [
        {
          name: 'pasted-text.txt',
          media_type: 'text/plain',
          text: 'import\n  { spawn }\n  from child_process;\n'.repeat(50),
          size: 2000,
        },
      ],
    });
    const title =
      container.querySelector<HTMLElement>('[class*="fileChipTitle"]')
        ?.textContent ?? '';
    // The one-word first line is not the whole title: it runs into the next.
    expect(title).toContain('import {');
    expect(title.length).toBeLessThanOrEqual(PASTE_TITLE_MAX_CHARS + 1);
  });

  it('clips the title to a single line of bounded length', () => {
    const firstLine = `head ${'x'.repeat(200)}`;
    const container = renderChatEditor({
      pastedFiles: [
        {
          name: 'pasted-text.txt',
          media_type: 'text/plain',
          text: `${firstLine}\n${'tail\n'.repeat(200)}`,
          size: 4000,
        },
      ],
    });
    const title = container.querySelector<HTMLElement>(
      '[class*="fileChipTitle"]',
    );
    expect(title?.textContent?.endsWith('…')).toBe(true);
    expect(title?.textContent).not.toContain('tail');
    expect(title?.textContent?.length ?? 0).toBeLessThanOrEqual(
      PASTE_TITLE_MAX_CHARS + 1,
    );
  });

  it('falls back to the file name when there is no content to show', () => {
    const container = renderChatEditor({
      pastedFiles: [
        {
          name: 'pasted-text.txt',
          media_type: 'text/plain',
          text: '\n\n   \n'.repeat(100),
          size: 1200,
        },
      ],
    });
    const attachments = container.querySelector(
      '[data-web-shell-composer-attachments]',
    );
    expect(attachments?.textContent).toContain('pasted-text.txt');
  });

  it('leaves a pasted file without inline text without an expand action', () => {
    const container = renderChatEditor({
      pastedFiles: [
        {
          name: 'photo.png',
          media_type: 'image/png',
          size: 2048,
        },
      ],
    });
    const attachments = container.querySelector(
      '[data-web-shell-composer-attachments]',
    );
    expect(attachments?.textContent).not.toContain('Show inline');
    expect(attachments?.textContent).not.toContain('lines');
  });

  it('shows only the size, with no line count', () => {
    const container = renderChatEditor({
      pastedFiles: [
        {
          name: 'pasted-text.txt',
          media_type: 'text/plain',
          text: 'x'.repeat(8000),
          size: 8000,
        },
      ],
    });
    const attachments = container.querySelector(
      '[data-web-shell-composer-attachments]',
    );
    expect(attachments?.textContent).toContain('7.8 KB');
    expect(attachments?.textContent).not.toContain('lines');
  });

  it('omits the size for a text card that carries none', () => {
    const container = renderChatEditor({
      pastedFiles: [
        {
          name: 'pasted-text.txt',
          media_type: 'text/plain',
          text: '中文'.repeat(100),
        },
      ],
    });
    const meta = container.querySelector<HTMLElement>(
      '[class*="fileChipMeta"]',
    );
    expect(meta?.textContent).not.toContain(' B');
    // The action survives on its own when there is no size to show.
    expect(meta?.lastElementChild?.textContent).toBe('Show inline');
  });

  it('expands the card whose action was clicked', () => {
    const container = renderChatEditor({
      pastedFiles: [
        {
          name: 'pasted-text.txt',
          media_type: 'text/plain',
          text: 'first\n'.repeat(200),
        },
        {
          name: 'pasted-text (1).txt',
          media_type: 'text/plain',
          text: 'second\n'.repeat(200),
        },
      ],
    });
    const expandButtons = Array.from(
      container.querySelectorAll('button'),
    ).filter((button) => button.textContent?.includes('Show inline'));
    expect(expandButtons).toHaveLength(2);

    act(() => {
      expandButtons[1]!.click();
    });

    expect(composerCoreState.expandPastedText).toHaveBeenCalledWith(1);
  });

  it('reports whether the composer has tags or pasted images', () => {
    const onEmptyAttachmentsChange = vi.fn();
    renderChatEditor({
      onAttachmentsChange: onEmptyAttachmentsChange,
    });
    expect(onEmptyAttachmentsChange).toHaveBeenLastCalledWith(false);

    const onTaggedAttachmentsChange = vi.fn();
    renderChatEditor({
      composerTags: [
        {
          id: 'file:reference',
          kind: 'file',
          value: 'reference',
        },
      ],
      onAttachmentsChange: onTaggedAttachmentsChange,
    });
    expect(onTaggedAttachmentsChange).toHaveBeenLastCalledWith(true);

    const onImageAttachmentsChange = vi.fn();
    renderChatEditor({
      pastedImages: [{ data: 'abc', media_type: 'image/png' }],
      onAttachmentsChange: onImageAttachmentsChange,
    });
    expect(onImageAttachmentsChange).toHaveBeenLastCalledWith(true);

    const disabled = renderChatEditor({
      disabled: true,
      pastedImages: [{ data: 'abc', media_type: 'image/png' }],
    });
    expect(disabled.querySelector('img')?.nextElementSibling).toHaveProperty(
      'disabled',
      true,
    );
  });

  it('opens the image preview when a pasted image is clicked', () => {
    const onImagePreview = vi.fn();
    const container = renderChatEditor({
      pastedImages: [{ data: 'abc', media_type: 'image/png' }],
      onImagePreview,
    });
    const img = container.querySelector('img');
    expect(img).not.toBeNull();
    const imageStrip = container.querySelector(
      '[data-web-shell-composer-images]',
    );
    const editor = container.querySelector('[data-web-shell-composer-editor]');
    const content = container.querySelector(
      '[data-web-shell-composer-content]',
    );
    expect(imageStrip?.parentElement).toBe(content);
    expect(editor?.closest('[data-web-shell-composer-content]')).toBe(content);
    act(() => img!.click());
    expect(onImagePreview).toHaveBeenCalledWith('data:image/png;base64,abc');
  });

  it('opens the preview when a chip without inline text is clicked', () => {
    const onAttachmentPreview = vi.fn();
    const container = renderChatEditor({
      pastedFiles: [
        {
          name: 'notes.txt',
          media_type: 'text/plain',
          size: 16,
        },
      ],
      onAttachmentPreview,
    });

    act(() => {
      (
        container.querySelector(
          'button[class*="fileChipPreview"]',
        ) as HTMLElement
      ).click();
    });

    expect(onAttachmentPreview).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'notes.txt',
      }),
    );
    expect(container.textContent).not.toContain('16 B');
    expect(
      container
        .querySelector('[class*="fileChip"]')
        ?.querySelectorAll('button'),
    ).toHaveLength(2);
  });

  it('labels the image remove button in Chinese', () => {
    const container = renderChatEditor({
      language: 'zh-CN',
      pastedImages: [{ data: 'abc', media_type: 'image/png' }],
    });
    const img = container.querySelector('img');
    expect(img).not.toBeNull();
    const remove = img!.nextElementSibling as HTMLButtonElement;
    expect(remove.getAttribute('aria-label')).toBe('移除图片');
  });

  it('labels the file chip remove button in Chinese', () => {
    const container = renderChatEditor({
      language: 'zh-CN',
      pastedFiles: [{ name: 'notes.txt', media_type: 'text/plain', size: 16 }],
    });
    const remove = container.querySelector<HTMLButtonElement>(
      'button[class*="fileChipRemove"]',
    );
    expect(remove?.getAttribute('aria-label')).toBe('移除 notes.txt');
  });
});

describe('ChatEditor composer tag icons', () => {
  it('renders built-in icons for top composer tags', () => {
    const kinds = ['extension', 'file', 'mcp', 'skill'] as const;
    const container = renderChatEditor({
      visibleToolbarActions: [],
      composerTags: kinds.map((kind) => ({
        id: `${kind}:reference`,
        kind,
        value: kind,
      })),
    });

    expect(
      container.querySelectorAll('[style*="--composer-tag-icon-url"]'),
    ).toHaveLength(kinds.length - 1);
    expect(
      container.querySelector('[data-file-type-icon="file"]'),
    ).not.toBeNull();
  });

  it('rejects unsafe custom icon URLs for top composer tags', () => {
    const container = renderChatEditor({
      visibleToolbarActions: [],
      composerTags: [
        {
          id: 'custom:reference',
          value: 'reference',
          icon: 'javascript:alert(1)',
        },
      ],
    });

    expect(container.innerHTML).not.toContain('javascript:alert');
    expect(
      container.querySelector('[style*="--composer-tag-icon-url"]'),
    ).toBeNull();
  });
});

describe('ChatEditor git branch toolbar integration', () => {
  it('shows the git branch indicator when the branch action is visible', () => {
    const container = renderChatEditor({
      gitBranch: 'feature/web-shell',
      visibleToolbarActions: ['gitBranch'],
    });

    expect(
      container.querySelector(
        '[aria-label="Current Git branch: feature/web-shell"]',
      ),
    ).not.toBeNull();
  });

  it('hands the workspace git status to the branch picker for its action hints', () => {
    const container = renderChatEditor({
      gitBranch: 'feature/web-shell',
      gitStatus: {
        v: 2,
        workspaceCwd: '/repo',
        branch: 'feature/web-shell',
        operation: 'rebase',
        unstaged: 4,
        computedAt: 1,
      },
      visibleToolbarActions: ['gitBranch'],
    });

    const picker = container.querySelector('[data-testid="branch-picker"]');
    expect(picker?.getAttribute('data-status-operation')).toBe('rebase');
    expect(picker?.getAttribute('data-status-unstaged')).toBe('4');
  });

  it('hides the git branch indicator without a branch or visible action', () => {
    expect(
      renderChatEditor({
        visibleToolbarActions: ['gitBranch'],
      }).querySelector('[aria-label^="Current Git branch:"]'),
    ).toBeNull();
    expect(
      renderChatEditor({
        gitBranch: 'main',
        visibleToolbarActions: [],
      }).querySelector('[aria-label^="Current Git branch:"]'),
    ).toBeNull();
  });
});

describe('ChatEditor workspace toolbar integration', () => {
  it('controls the workspace selector with the workspace action', () => {
    const props = {
      workspaces: [
        {
          id: 'primary',
          cwd: '/work/main',
          label: 'main',
          primary: true,
          trusted: true,
        },
        {
          id: 'api',
          cwd: '/work/api',
          label: 'api',
          primary: false,
          trusted: true,
        },
      ],
      onSelectWorkspace: vi.fn(),
    };

    expect(
      renderChatEditor({
        ...props,
        visibleToolbarActions: ['workspace'],
      }).querySelector('button[aria-label="Workspace"]'),
    ).not.toBeNull();
    expect(
      renderChatEditor({
        ...props,
        visibleToolbarActions: [],
      }).querySelector('button[aria-label="Workspace"]'),
    ).toBeNull();
  });

  it('keeps legacy history fallback for Live but isolates standalone drafts', () => {
    renderChatEditor({
      composerScopeKey: 'live',
      workspaceFeaturesEnabled: false,
    });
    expect(
      latestComposerCoreOptions.current?.disableLegacyHistoryFallback,
    ).toBe(false);

    renderChatEditor({
      composerScopeKey: 'standalone',
      workspaceFeaturesEnabled: false,
    });
    expect(
      latestComposerCoreOptions.current?.disableLegacyHistoryFallback,
    ).toBe(true);
    renderChatEditor({
      composerScopeKey: 'managed:tenant:actor:session',
      workspaceFeaturesEnabled: false,
      disableLegacyHistoryFallback: true,
      shellModeEnabled: false,
    });
    expect(
      latestComposerCoreOptions.current?.disableLegacyHistoryFallback,
    ).toBe(true);
    expect(latestComposerCoreOptions.current?.shellModeEnabled).toBe(false);
  });

  it('shows the workspace indicator when the workspace action is visible', () => {
    const container = renderChatEditor({
      workspaceName: 'api',
      workspaceTitle: '/work/api',
      visibleToolbarActions: ['workspace'],
    });
    const chip = container.querySelector('[aria-label="Workspace: api"]');
    expect(chip).not.toBeNull();
    // The full cwd is surfaced via the hover tooltip (mirroring the git branch
    // chip), not a native `title` attribute.
    expect(chip?.getAttribute('data-web-shell-workspace-title')).toBe(
      '/work/api',
    );
    expect(chip?.getAttribute('title')).toBeNull();
    expect(
      container.querySelector('[data-web-shell-workspace]'),
    ).not.toBeNull();
  });

  it('retains the native Workspace selector for a sole explicit Managed choice', () => {
    const container = renderChatEditor({
      workspaces: [
        { id: 'ws-a', cwd: 'ws-a', label: 'A', primary: false, trusted: true },
      ],
      onSelectWorkspace: vi.fn(),
      workspaceSelectorAlwaysVisible: true,
      contextChipPlacement: 'below',
      visibleToolbarActions: ['workspace'],
    });
    expect(
      container.querySelector(
        '[data-web-shell-composer-context-row] button[aria-label="Workspace"]',
      ),
    ).not.toBeNull();
  });

  it('falls back to the workspace name for the tooltip when no title is given', () => {
    const container = renderChatEditor({
      workspaceName: 'api',
      visibleToolbarActions: ['workspace'],
    });
    // No `workspaceTitle` → the chip's tooltip uses the name itself.
    expect(
      container
        .querySelector('[data-web-shell-workspace]')
        ?.getAttribute('data-web-shell-workspace-title'),
    ).toBe('api');
  });

  it('hides the workspace indicator without a name or visible action', () => {
    expect(
      renderChatEditor({
        visibleToolbarActions: ['workspace'],
      }).querySelector('[aria-label^="Workspace:"]'),
    ).toBeNull();
    expect(
      renderChatEditor({
        workspaceName: 'api',
        visibleToolbarActions: [],
      }).querySelector('[aria-label^="Workspace:"]'),
    ).toBeNull();
  });

  it('renders the workspace chip before the git branch chip', () => {
    const container = renderChatEditor({
      gitBranch: 'main',
      workspaceName: 'api',
      workspaceTitle: '/work/api',
      visibleToolbarActions: ['workspace', 'gitBranch'],
    });
    const ws = container.querySelector('[data-web-shell-workspace]');
    const git = container.querySelector('[data-web-shell-git-branch]');
    expect(ws).not.toBeNull();
    expect(git).not.toBeNull();
    // The workspace chip must precede the git-branch chip in document order.
    expect(
      ws!.compareDocumentPosition(git!) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });
});

describe('ChatEditor context chip placement', () => {
  const workspaceProps = {
    workspaces: [
      {
        id: 'primary',
        cwd: '/work/main',
        label: 'main',
        primary: true,
        trusted: true,
      },
      {
        id: 'api',
        cwd: '/work/api',
        label: 'api',
        primary: false,
        trusted: true,
      },
    ],
    onSelectWorkspace: vi.fn(),
  };
  const bothChips = {
    ...workspaceProps,
    gitBranch: 'main',
    visibleToolbarActions: ['workspace', 'gitBranch'] as const,
  };

  it('keeps both chips in the toolbar by default', () => {
    const container = renderChatEditor(bothChips);

    expect(
      container.querySelector('[data-web-shell-composer-context-row]'),
    ).toBeNull();
    expect(
      container.querySelector('button[aria-label="Workspace"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[aria-label="Current Git branch: main"]'),
    ).not.toBeNull();
  });

  it('moves both chips into the row under the composer', () => {
    const container = renderChatEditor({
      ...bothChips,
      contextChipPlacement: 'below',
    });
    const row = container.querySelector(
      '[data-web-shell-composer-context-row]',
    );

    expect(row).not.toBeNull();
    const surface = container.querySelector(
      '[data-web-shell-composer-surface]',
    )!;
    expect(surface.contains(row)).toBe(false);
    expect(row!.querySelector('button[aria-label="Workspace"]')).not.toBeNull();
    expect(
      row!.querySelector('[aria-label="Current Git branch: main"]'),
    ).not.toBeNull();
    // Neither chip stays behind in the toolbar.
    const toolbar = container.querySelector('[data-web-shell-toolbar-leading]');
    expect(toolbar!.querySelector('button[aria-label="Workspace"]')).toBeNull();
    expect(
      toolbar!.querySelector('[aria-label^="Current Git branch:"]'),
    ).toBeNull();
  });

  it('places a service-owned Git control beside the workspace without a Local Git picker', () => {
    const container = renderChatEditor({
      ...workspaceProps,
      contextChipPlacement: 'below',
      gitContextControl: <button type="button">Managed worktree</button>,
    });
    const row = container.querySelector(
      '[data-web-shell-composer-context-row]',
    )!;
    expect(row.querySelector('button[aria-label="Workspace"]')).not.toBeNull();
    expect(row.textContent).toContain('Managed worktree');
    expect(
      container
        .querySelector('[data-web-shell-composer-surface]')!
        .contains(row),
    ).toBe(false);
    expect(
      [...container.querySelectorAll('button')].filter(
        (button) => button.textContent === 'Managed worktree',
      ),
    ).toHaveLength(1);
    expect(container.querySelector('[data-testid="branch-picker"]')).toBeNull();
  });

  it('leaves the workspace to the header and keeps git in the toolbar', () => {
    const container = renderChatEditor({
      ...bothChips,
      contextChipPlacement: 'header',
    });

    expect(
      container.querySelector('[data-web-shell-composer-context-row]'),
    ).toBeNull();
    expect(
      container.querySelector('button[aria-label="Workspace"]'),
    ).toBeNull();
    expect(
      container.querySelector('[aria-label="Current Git branch: main"]'),
    ).not.toBeNull();
  });

  it('renders the row for git alone when only the git action is visible', () => {
    const container = renderChatEditor({
      gitBranch: 'main',
      visibleToolbarActions: ['gitBranch'],
      contextChipPlacement: 'below',
    });
    const row = container.querySelector(
      '[data-web-shell-composer-context-row]',
    );

    expect(
      row?.querySelector('[aria-label="Current Git branch: main"]'),
    ).not.toBeNull();
    expect(row?.querySelector('button[aria-label="Workspace"]')).toBeNull();
  });

  it('does not keep an empty row for standalone support without a callback', () => {
    const props = {
      ...workspaceProps,
      workspaces: workspaceProps.workspaces.slice(0, 1),
      standaloneTargetSupported: true,
      visibleToolbarActions: ['workspace', 'gitBranch'] as const,
      contextChipPlacement: 'below' as const,
    };
    const container = renderChatEditor(props);
    expect(
      container.querySelector('[data-web-shell-composer-context-row]'),
    ).toBeNull();

    rerenderChatEditor(container, {
      ...props,
      onSelectStandaloneTarget: vi.fn(),
    });
    expect(
      container.querySelector('button[aria-label="Workspace"]'),
    ).not.toBeNull();

    rerenderChatEditor(container, props);
    expect(
      container.querySelector('[data-web-shell-composer-context-row]'),
    ).toBeNull();
  });

  it('follows controlled visibility without changing the workspace selection', () => {
    const onSelectWorkspace = vi.fn();
    const props = {
      ...bothChips,
      onSelectWorkspace,
      selectedWorkspaceCwd: '/work/api',
      workspaceSelectionDisabled: true,
      contextChipPlacement: 'below' as const,
    };
    const container = renderChatEditor(props);
    const workspace = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Workspace"]',
    );
    expect(workspace?.textContent).toContain('api');
    expect(workspace?.disabled).toBe(true);

    for (const visibleToolbarActions of [
      ['workspace'],
      ['gitBranch'],
      [],
    ] as const) {
      rerenderChatEditor(container, { ...props, visibleToolbarActions });
      const row = container.querySelector(
        '[data-web-shell-composer-context-row]',
      );
      expect(Boolean(row)).toBe(visibleToolbarActions.length > 0);
      expect(
        Boolean(row?.querySelector('button[aria-label="Workspace"]')),
      ).toBe(visibleToolbarActions.some((action) => action === 'workspace'));
      expect(Boolean(row?.querySelector('[data-web-shell-git-branch]'))).toBe(
        visibleToolbarActions.some((action) => action === 'gitBranch'),
      );
    }
    expect(onSelectWorkspace).not.toHaveBeenCalled();
  });

  it('omits the row when neither chip is available', () => {
    const container = renderChatEditor({
      ...workspaceProps,
      visibleToolbarActions: [],
      contextChipPlacement: 'below',
    });

    expect(
      container.querySelector('[data-web-shell-composer-context-row]'),
    ).toBeNull();
  });
});

describe('ChatEditor file tag preview', () => {
  it('opens an inserted file tag in the attachment preview', () => {
    const onAttachmentPreview = vi.fn();
    const onComposerTagClick = vi.fn();
    renderChatEditor({ onAttachmentPreview, onComposerTagClick });
    const onFileTagClick = latestComposerCoreOptions.current?.[
      'onFileTagClick'
    ] as ((info: { tag: WebShellComposerTag }) => void) | undefined;
    const info = {
      tag: {
        id: 'file:docs/notes.md',
        kind: 'file',
        value: 'docs/notes.md',
        serialized: '@docs/notes.md',
      } satisfies WebShellComposerTag,
    };

    act(() => onFileTagClick?.(info));

    expect(onAttachmentPreview).toHaveBeenCalledWith({
      name: 'notes.md',
      workspacePath: 'docs/notes.md',
    });
    expect(onComposerTagClick).toHaveBeenCalledWith(info);
  });

  it('does not preview an inserted directory tag', () => {
    const onAttachmentPreview = vi.fn();
    renderChatEditor({ onAttachmentPreview });
    const onFileTagClick = latestComposerCoreOptions.current?.[
      'onFileTagClick'
    ] as ((info: { tag: WebShellComposerTag }) => void) | undefined;

    act(() =>
      onFileTagClick?.({
        tag: {
          id: 'file:@docs/',
          kind: 'file',
          value: 'docs',
          metadata: { fileKind: 'directory' },
          serialized: '@docs/',
        },
      }),
    );

    expect(onAttachmentPreview).not.toHaveBeenCalled();
  });
});

describe('ChatEditor top composer tag tooltip', () => {
  it('activates the plain tag from click and keyboard with the outer tag rect', () => {
    mockComposerCoreState.composerTags = [
      { id: 'orders', label: 'Table', value: 'orders', removable: false },
    ];
    const onComposerTagClick = vi.fn();
    const container = renderChatEditor({
      onComposerTagClick,
      visibleToolbarActions: [],
    });
    const tag = container.querySelector<HTMLElement>(
      '[data-web-shell-composer-tag]',
    )!;
    const trigger = tag.querySelector<HTMLElement>(
      '[data-web-shell-composer-tag-trigger]',
    )!;
    const outerRect = { width: 200 } as DOMRect;
    const innerRect = { width: 120 } as DOMRect;
    tag.getBoundingClientRect = vi.fn(() => outerRect);
    trigger.getBoundingClientRect = vi.fn(() => innerRect);

    act(() => {
      trigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      trigger.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
      trigger.dispatchEvent(
        new KeyboardEvent('keydown', { key: ' ', bubbles: true }),
      );
    });

    expect(onComposerTagClick).toHaveBeenCalledTimes(3);
    for (const [info] of onComposerTagClick.mock.calls) {
      expect(info).toMatchObject({
        tag: mockComposerCoreState.composerTags[0],
        placement: 'composer',
        readonly: false,
        anchorRect: outerRect,
      });
    }
    expect(container.querySelector('[role="tooltip"]')).toBeNull();
  });

  it('removes a tag without activating it', () => {
    mockComposerCoreState.composerTags = [
      { id: 'orders', label: 'Table', value: 'orders' },
    ];
    const onComposerTagClick = vi.fn();
    const container = renderChatEditor({
      onComposerTagClick,
      visibleToolbarActions: [],
    });
    const remove = container.querySelector<HTMLButtonElement>(
      '[aria-label="Remove orders"]',
    )!;

    act(() => {
      remove.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      remove.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true }),
      );
      remove.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }),
      );
    });

    expect(mockComposerCoreState.removeTopTag).toHaveBeenCalledTimes(3);
    expect(mockComposerCoreState.removeTopTag).toHaveBeenCalledWith('orders');
    expect(onComposerTagClick).not.toHaveBeenCalled();
  });

  it('falls back to a plain tag when custom tooltip rendering throws', () => {
    mockComposerCoreState.composerTags = [
      { id: 'orders', label: 'Table', value: 'orders' },
    ];
    const error = new Error('bad composer tooltip');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const container = renderChatEditor({
      renderComposerTagTooltip: () => {
        throw error;
      },
      visibleToolbarActions: [],
    });

    expect(container.textContent).toContain('Table');
    expect(container.textContent).toContain('orders');
    expect(container.querySelector('[role="tooltip"]')).toBeNull();
    expect(warn).toHaveBeenCalledWith(
      '[WebShell] composer tag tooltip render failed',
      error,
    );
    warn.mockRestore();
  });

  it('opens custom content from a top tag in the configured portal root', () => {
    mockComposerCoreState.composerTags = [
      { id: 'orders', label: 'Table', value: 'orders' },
    ];
    const container = renderChatEditor({
      renderComposerTagTooltip: () => 'Table details',
      visibleToolbarActions: [],
    });
    const portalRoot = document.body.querySelector<HTMLElement>(
      '[data-web-shell-portal-root]',
    );
    const tag = container.querySelector<HTMLElement>(
      '[data-web-shell-composer-tag]',
    );
    const trigger = tag?.querySelector<HTMLElement>(
      '[data-web-shell-composer-tag-trigger]',
    );
    const removeButton = tag?.querySelector<HTMLButtonElement>('button');

    expect(trigger).not.toBeNull();
    expect(trigger?.getAttribute('role')).toBeNull();
    expect(trigger?.tabIndex).toBe(0);
    expect(removeButton).not.toBeNull();
    expect(trigger?.contains(removeButton ?? null)).toBe(false);
    act(() => trigger?.focus());

    const content = portalRoot?.querySelector<HTMLElement>(
      '[data-web-shell-composer-tag-tooltip]',
    );
    const accessibleTooltip =
      portalRoot?.querySelector<HTMLElement>('[role="tooltip"]');
    expect(content).not.toBeNull();
    expect(content?.textContent).toContain('Table details');
    expect(container.contains(content ?? null)).toBe(false);
    expect(portalRoot?.contains(content ?? null)).toBe(true);
    expect(accessibleTooltip).not.toBeNull();
    expect(trigger?.getAttribute('aria-describedby')).toBe(
      accessibleTooltip?.id,
    );
    expect(tag?.hasAttribute('aria-describedby')).toBe(false);
  });
});

describe('ChatEditor BTW in the add menu', () => {
  async function openBtw(props: ChatEditorRenderProps = {}) {
    const container = renderChatEditor({
      visibleToolbarActions: ['addMenu'],
      btwEnabled: true,
      ...props,
    });
    const portalRoot = mounted.find(
      (entry) => entry.container === container,
    )!.portalRoot;
    await act(async () => {
      container
        .querySelector('[data-testid="composer-add-menu-trigger"]')!
        .dispatchEvent(
          new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
        );
    });
    expect(portalRoot.querySelector('[role="menu"]')).not.toBeNull();
    return portalRoot.querySelector<HTMLElement>(
      '[data-testid="composer-add-menu-btw"]',
    );
  }

  it.each(['', 'Explain this decision'])(
    'prepares a side question from %j without sending',
    async (draft) => {
      composerCoreState.getText.mockReturnValue(draft);
      const item = await openBtw({ isRunning: true });
      expect(item?.textContent).toContain('Ask a side question');
      expect(item?.textContent).toContain('/btw');
      await act(async () => item!.click());
      await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
      expect(composerCoreState.setText).toHaveBeenCalledWith(`/btw ${draft}`);
      expect(composerCoreState.focus).toHaveBeenCalled();
      expect(composerCoreState.submitText).not.toHaveBeenCalled();
    },
  );

  it.each(['/btw', '/btw already asked'])(
    'keeps the existing prefix in %j',
    async (draft) => {
      composerCoreState.getText.mockReturnValue(draft);
      const item = await openBtw();
      await act(async () => item!.click());
      await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
      expect(composerCoreState.setText).not.toHaveBeenCalled();
      expect(composerCoreState.focus).toHaveBeenCalled();
    },
  );

  it('normalizes an existing uppercase command for the local BTW router', async () => {
    composerCoreState.getText.mockReturnValue('  /BTW\nquestion');
    const item = await openBtw();
    await act(async () => item!.click());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(composerCoreState.setText).toHaveBeenCalledWith('/btw\nquestion');
    expect(composerCoreState.focus).toHaveBeenCalled();
  });

  it.each([
    { pastedImages: [{ data: 'image', media_type: 'image/png' }] },
    {
      pastedFiles: [
        { name: 'note.txt', media_type: 'text/plain', text: 'note' },
      ],
    },
    {
      composerTags: [
        { id: 'file', type: 'file', label: 'note.txt', value: 'note.txt' },
      ],
    },
  ] satisfies ChatEditorRenderProps[])(
    'explains why attachments cannot become a side question: %j',
    async (props) => {
      const item = await openBtw(props);
      expect(item?.hasAttribute('data-disabled')).toBe(true);
      expect(item?.textContent).toContain('Remove attachments first');
      await act(async () => item!.click());
      expect(composerCoreState.setText).not.toHaveBeenCalled();
    },
  );

  it('blocks pending image ingestion', async () => {
    composerCoreState.pendingImageBatchCount = 1;
    const item = await openBtw();
    expect(item?.hasAttribute('data-disabled')).toBe(true);
  });

  it('blocks preparation', async () => {
    const item = await openBtw({ isPreparing: true });
    expect(item?.hasAttribute('data-disabled')).toBe(true);
  });

  it('requires the main chat to enable the entry', async () => {
    expect(await openBtw({ btwEnabled: false })).toBeNull();
  });

  it('hides the entry in shell mode', async () => {
    composerCoreState.shellMode = true;
    expect(await openBtw()).toBeNull();
  });
});

describe('ChatEditor Plan in the add menu', () => {
  const actions = ['addMenu', 'approvalMode', 'plan', 'model'] as const;
  const planButton = (container: HTMLElement) =>
    container.querySelector<HTMLButtonElement>('[data-web-shell-plan-button]');

  async function openPlanMenuItem(container: HTMLDivElement) {
    const portalRoot = mounted.find(
      (entry) => entry.container === container,
    )!.portalRoot;
    await act(async () => {
      container
        .querySelector('[data-testid="composer-add-menu-trigger"]')!
        .dispatchEvent(
          new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
        );
    });
    // A missing entry only means something once the menu is known to be open.
    const menu = portalRoot.querySelector('[role="menu"]');
    expect(menu).not.toBeNull();
    const entry = portalRoot.querySelector<HTMLElement>(
      '[data-testid="composer-add-menu-plan"]',
    );
    if (entry) {
      const rows = menu!.querySelectorAll('[role^="menuitem"]');
      expect(rows[rows.length - 1]).toBe(entry);
    }
    return entry;
  }

  it('keeps Plan off the toolbar until it is on and enables it from the menu', async () => {
    const onTogglePlan = vi.fn();
    const container = renderChatEditor({
      visibleToolbarActions: actions,
      onTogglePlan,
    });
    expect(planButton(container)).toBeNull();
    expect(container.querySelector('[data-web-shell-plan-control]')).toBeNull();
    expect(
      container.querySelector('[data-toolbar-measure^="plan:"]'),
    ).toBeNull();

    const item = (await openPlanMenuItem(container))!;
    expect(item.getAttribute('role')).toBe('menuitemcheckbox');
    expect(item.getAttribute('aria-checked')).toBe('false');
    expect(item.textContent).toBe('Plan modePlan first, run after you approve');
    await act(async () => {
      item.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }));
      // The menu runs the choice once it has closed.
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(onTogglePlan).toHaveBeenCalledOnce();
    expect(composerCoreState.focus).toHaveBeenCalledOnce();
  });

  it('reports an enabled Plan as a dismissible chip after the permission control', async () => {
    const onTogglePlan = vi.fn();
    const props = {
      visibleToolbarActions: actions,
      planMode: true,
      currentMode: 'yolo',
      isRunning: true,
      onTogglePlan,
    };
    const container = renderChatEditor(props);
    const chip = planButton(container)!;
    expect(
      container.querySelectorAll('[data-web-shell-plan-button]'),
    ).toHaveLength(1);
    expect(chip.hasAttribute('data-web-shell-plan-chip')).toBe(true);
    // The close mark is what makes the chip dismissible. It sits inside the
    // icon slot, which it takes over on hover, rather than trailing the label
    // where revealing it would widen the chip.
    const iconSlot = chip.querySelector('[class*="planChipIcon"]')!;
    const closeMarks = chip.querySelectorAll('[class*="planChipClose"]');
    expect(closeMarks).toHaveLength(1);
    // The stylesheet reaches both through a child combinator: the Plan icon
    // first, then the mark stacked over it.
    expect(Array.from(iconSlot.children)).toEqual([
      iconSlot.querySelector('[style*="mode-icon-url"]'),
      closeMarks[0],
    ]);
    expect(closeMarks[0]!.getAttribute('aria-hidden')).toBe('true');
    expect(closeMarks[0]!.querySelector('svg')).not.toBeNull();
    // The slot the mark fills is the fixed icon box, which is why revealing
    // it cannot change the width of the chip; and the forced-colours repaint
    // is written for the icon being a span.
    expect(iconSlot.className).toContain('toolBtnModeIcon');
    expect(iconSlot.firstElementChild?.tagName).toBe('SPAN');
    // Hosts that select the Plan control by this hook still find it.
    expect(chip.hasAttribute('data-web-shell-plan-control')).toBe(true);
    expect(chip.getAttribute('aria-pressed')).toBe('true');
    expect(chip.getAttribute('aria-label')).toBe('Plan');
    expect(
      document.getElementById(chip.getAttribute('aria-describedby')!)
        ?.textContent,
    ).toBe(
      'Planning; execute with Full Access after approval. Click to exit planning.',
    );
    const controls = Array.from(
      container.querySelectorAll('[data-web-shell-toolbar-leading] button'),
    );
    expect(controls.indexOf(chip)).toBe(
      controls.indexOf(
        container.querySelector('[data-web-shell-mode-button]')!,
      ) + 1,
    );
    expect(
      (await openPlanMenuItem(container))!.getAttribute('aria-checked'),
    ).toBe('true');

    // Propagation is what closes a menu the chip was clicked on top of.
    act(() =>
      container
        .querySelector<HTMLButtonElement>('[data-web-shell-mode-button]')!
        .click(),
    );
    expect(
      document.querySelector('[data-web-shell-toolbar-popover]'),
    ).not.toBeNull();
    composerCoreState.focus.mockClear();
    act(() => chip.click());
    expect(
      document.querySelector('[data-web-shell-toolbar-popover]'),
    ).toBeNull();
    expect(onTogglePlan).toHaveBeenCalledOnce();
    // The chip's own handoff, and the composer surface the click reaches. The
    // permission button above stops propagation, so it added none.
    expect(composerCoreState.focus).toHaveBeenCalledTimes(2);
    // Controlled: the chip stays until the host reports Plan off.
    expect(planButton(container)).not.toBeNull();
    rerenderChatEditor(container, { ...props, planMode: false });
    expect(planButton(container)).toBeNull();
  });

  it('stays operable with the input disabled and hands focus past it when Plan ends', () => {
    const onTogglePlan = vi.fn();
    const container = renderChatEditor({
      visibleToolbarActions: actions,
      disabled: true,
      planMode: true,
      onTogglePlan,
    });
    expect(
      container.querySelector<HTMLButtonElement>(
        '[data-testid="composer-add-menu-trigger"]',
      )!.disabled,
    ).toBe(true);
    // With the input disabled the click cannot move focus into it, so the
    // chip still holds focus when Plan turns off and takes it down with it
    // unless it is handed on.
    const props = {
      visibleToolbarActions: actions,
      disabled: true,
      onTogglePlan,
    };
    act(() => planButton(container)!.focus());
    act(() => planButton(container)!.click());
    expect(onTogglePlan).toHaveBeenCalledOnce();
    // Both hosts go busy inside that click and stay so until the mode has
    // changed, and the chip keeps focus throughout.
    rerenderChatEditor(container, {
      ...props,
      planMode: true,
      modeControlsDisabled: true,
    });
    expect(document.activeElement).toBe(planButton(container));
    // The mode event can land before the request settles, so the permission
    // control may still be disabled when the chip goes; the model control
    // beside it never is.
    rerenderChatEditor(container, {
      ...props,
      planMode: false,
      modeControlsDisabled: true,
    });
    expect(planButton(container)).toBeNull();
    expect(document.activeElement).toBe(
      container.querySelector('[data-web-shell-model-button]'),
    );
  });

  it('prefers the permission control beside the chip once it is enabled again', () => {
    const props = {
      visibleToolbarActions: actions,
      disabled: true,
      onTogglePlan: vi.fn(),
    };
    const container = renderChatEditor({ ...props, planMode: true });
    act(() => planButton(container)!.focus());
    rerenderChatEditor(container, { ...props, planMode: false });
    expect(document.activeElement).toBe(
      container.querySelector('[data-web-shell-mode-button]'),
    );
  });

  it('hands focus nowhere when the host shows no control beside the chip', () => {
    // The chip renders only where the host lists the add menu, so the
    // narrowest host without a handoff target still keeps it.
    const props = {
      visibleToolbarActions: ['addMenu', 'plan'] as const,
      disabled: true,
      onTogglePlan: vi.fn(),
    };
    const container = renderChatEditor({ ...props, planMode: true });
    act(() => planButton(container)!.focus());
    composerCoreState.focus.mockClear();
    rerenderChatEditor(container, { ...props, planMode: false });
    expect(planButton(container)).toBeNull();
    expect(document.activeElement).toBe(document.body);
    expect(composerCoreState.focus).not.toHaveBeenCalled();
  });

  it('hands focus nowhere while the only control beside the chip is disabled', () => {
    // The permission control stays disabled for as long as the reported mode
    // change is in flight, which can outlast the chip.
    const props = {
      visibleToolbarActions: ['addMenu', 'approvalMode', 'plan'] as const,
      disabled: true,
      modeControlsDisabled: true,
      onTogglePlan: vi.fn(),
    };
    const container = renderChatEditor({ ...props, planMode: true });
    act(() => planButton(container)!.focus());
    composerCoreState.focus.mockClear();
    rerenderChatEditor(container, { ...props, planMode: false });
    expect(planButton(container)).toBeNull();
    expect(document.activeElement).toBe(document.body);
    expect(composerCoreState.focus).not.toHaveBeenCalled();
  });

  it('leaves focus where the user has since put it', () => {
    const props = { visibleToolbarActions: actions, onTogglePlan: vi.fn() };
    const container = renderChatEditor({ ...props, planMode: true });
    const elsewhere = document.createElement('input');
    container.appendChild(elsewhere);
    act(() => planButton(container)!.focus());
    // A blur React never hears of, which it listens for as `focusout` on the
    // root: the flag goes stale while the focus does not.
    planButton(container)!.addEventListener('focusout', (event) =>
      event.stopPropagation(),
    );
    act(() => elsewhere.focus());
    composerCoreState.focus.mockClear();
    rerenderChatEditor(container, { ...props, planMode: false });
    expect(composerCoreState.focus).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(elsewhere);
  });

  it('hands focus on once, not again when the input is later disabled', () => {
    const props = { visibleToolbarActions: actions, onTogglePlan: vi.fn() };
    const container = renderChatEditor({ ...props, planMode: true });
    act(() => planButton(container)!.focus());
    composerCoreState.focus.mockClear();
    rerenderChatEditor(container, { ...props, planMode: false });
    expect(composerCoreState.focus).toHaveBeenCalledOnce();
    // The input going disabled re-runs the handoff's effect; a flag left set
    // would send focus to the permission control out of nowhere.
    rerenderChatEditor(container, {
      ...props,
      planMode: false,
      disabled: true,
    });
    expect(composerCoreState.focus).toHaveBeenCalledOnce();
    expect(document.activeElement).not.toBe(
      container.querySelector('[data-web-shell-mode-button]'),
    );
  });

  it('does not spend the had-focus flag while the chip is still mounted', () => {
    const props = { visibleToolbarActions: actions, onTogglePlan: vi.fn() };
    const container = renderChatEditor({ ...props, planMode: true });
    act(() => planButton(container)!.focus());
    composerCoreState.focus.mockClear();
    // `disabled` is the one dep of the handoff effect that can flip while
    // Plan is still on — an approval overlay arriving, say — and re-running
    // the effect must not spend the flag on a chip that has not unmounted.
    rerenderChatEditor(container, {
      ...props,
      planMode: true,
      disabled: true,
    });
    expect(document.activeElement).toBe(planButton(container));
    expect(composerCoreState.focus).not.toHaveBeenCalled();
    rerenderChatEditor(container, {
      ...props,
      planMode: false,
      disabled: true,
    });
    expect(document.activeElement).toBe(
      container.querySelector('[data-web-shell-mode-button]'),
    );
  });

  it('does not raise the keyboard by handing focus on where the pointer is coarse', () => {
    const props = { visibleToolbarActions: actions, onTogglePlan: vi.fn() };
    const container = renderChatEditor({ ...props, planMode: true });
    act(() => planButton(container)!.focus());
    composerCoreState.focus.mockClear();
    const media = vi.mocked(window.matchMedia).mockImplementation(
      (query: string) =>
        ({
          matches: query === '(hover: none) and (pointer: coarse)',
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        }) as unknown as MediaQueryList,
    );
    try {
      rerenderChatEditor(container, { ...props, planMode: false });
      expect(composerCoreState.focus).not.toHaveBeenCalled();
      // A button raises no keyboard, so the handoff still happens there.
      expect(document.activeElement).toBe(
        container.querySelector('[data-web-shell-mode-button]'),
      );
    } finally {
      media.mockImplementation(
        () =>
          ({
            matches: false,
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
          }) as unknown as MediaQueryList,
      );
    }
  });

  it('hands focus to the input when Plan ends under a focused chip with no click', () => {
    // The host reports the mode; Plan can end without the chip being used.
    const props = { visibleToolbarActions: actions, onTogglePlan: vi.fn() };
    const container = renderChatEditor({ ...props, planMode: true });
    act(() => planButton(container)!.focus());
    composerCoreState.focus.mockClear();
    rerenderChatEditor(container, { ...props, planMode: false });
    expect(planButton(container)).toBeNull();
    expect(composerCoreState.focus).toHaveBeenCalledOnce();
  });

  it('leaves focus alone when Plan ends while the chip does not hold it', () => {
    const props = { visibleToolbarActions: actions, onTogglePlan: vi.fn() };
    const container = renderChatEditor({ ...props, planMode: true });
    act(() => planButton(container)!.focus());
    act(() => planButton(container)!.blur());
    composerCoreState.focus.mockClear();
    rerenderChatEditor(container, { ...props, planMode: false });
    expect(composerCoreState.focus).not.toHaveBeenCalled();
  });

  it('makes the menu entry and the chip inert during a plan handoff', async () => {
    const onTogglePlan = vi.fn();
    const props = {
      visibleToolbarActions: actions,
      planMode: true,
      modeControlsDisabled: true,
      onTogglePlan,
    };
    const container = renderChatEditor(props);
    const chip = planButton(container)!;
    // Inert rather than natively disabled: both hosts go busy inside the
    // chip's own click, and a focused button that becomes `disabled` loses
    // focus to the body there and then.
    expect(chip.getAttribute('aria-disabled')).toBe('true');
    expect(chip.disabled).toBe(false);
    act(() => chip.click());
    const item = (await openPlanMenuItem(container))!;
    expect(item.hasAttribute('data-disabled')).toBe(true);
    // The add menu never disables a row without saying why.
    expect(item.textContent).toContain('Switching mode');
    await act(async () => {
      item.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }));
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(onTogglePlan).not.toHaveBeenCalled();

    rerenderChatEditor(container, { ...props, modeControlsDisabled: false });
    expect(chip.hasAttribute('aria-disabled')).toBe(false);
    act(() => chip.click());
    expect(onTogglePlan).toHaveBeenCalledOnce();
  });

  it.each([
    { width: 0, label: '' },
    { width: 300, label: 'Plan' },
  ])(
    'fits the chip label to available toolbar width $width',
    ({ width, label }) => {
      const bounds = vi
        .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
        .mockImplementation(function () {
          if (this.matches('[data-toolbar-measure="plan:expanded"]'))
            return { width: 72 } as DOMRect;
          if (this.matches('[data-toolbar-measure="plan:collapsed"]'))
            return { width: 44 } as DOMRect;
          if (this.querySelector(':scope > [data-web-shell-toolbar-leading]'))
            return { width } as DOMRect;
          return { width: 0 } as DOMRect;
        });
      try {
        const container = renderChatEditor({
          visibleToolbarActions: actions,
          planMode: true,
          onTogglePlan: vi.fn(),
        });
        expect(planButton(container)!.textContent).toBe(label);
        // Where nothing can hover, the close mark replaces the icon only on a
        // chip that still names itself.
        expect(planButton(container)!.hasAttribute('data-labelled')).toBe(
          label !== '',
        );
        // The budget is only right if the replicas stand in for the real chip,
        // and the mark, being stacked over the icon, takes no room in either.
        expect(
          container.querySelector(
            '[data-toolbar-measure^="plan:"] [class*="planChipClose"]',
          ),
        ).toBeNull();
        expect(
          container.querySelector('[data-toolbar-measure="plan:collapsed"]')
            ?.textContent,
        ).toBe('');
        expect(
          container.querySelector('[data-toolbar-measure="plan:expanded"]')
            ?.textContent,
        ).toBe('Plan');
      } finally {
        bounds.mockRestore();
      }
    },
  );

  it('measures the chip when Plan turns on after mount', () => {
    const bounds = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function () {
        if (this.matches('[data-toolbar-measure="plan:expanded"]'))
          return { width: 72 } as DOMRect;
        if (this.matches('[data-toolbar-measure="plan:collapsed"]'))
          return { width: 44 } as DOMRect;
        if (this.querySelector(':scope > [data-web-shell-toolbar-leading]'))
          return { width: 300 } as DOMRect;
        return { width: 0 } as DOMRect;
      });
    try {
      const props = { visibleToolbarActions: actions, onTogglePlan: vi.fn() };
      const container = renderChatEditor(props);
      expect(planButton(container)).toBeNull();
      rerenderChatEditor(container, { ...props, planMode: true });
      expect(planButton(container)!.textContent).toBe('Plan');
    } finally {
      bounds.mockRestore();
    }
  });

  it.each([
    { visibleToolbarActions: ['addMenu'] as const, onTogglePlan: vi.fn() },
    { visibleToolbarActions: ['addMenu', 'plan'] as const },
  ])(
    'requires both the plan action and a toggle handler: %j',
    async (props) => {
      const container = renderChatEditor({ ...props, planMode: true });
      expect(planButton(container)).toBeNull();
      expect(await openPlanMenuItem(container)).toBeNull();
    },
  );
});

// A host that lists `plan` without `addMenu` has no menu to hold the entry.
describe('ChatEditor Plan toolbar switch fallback', () => {
  it('associates the Plan switch with its changing accessible description', () => {
    const props = {
      visibleToolbarActions: ['plan'] as const,
      onTogglePlan: vi.fn(),
    };
    const container = renderChatEditor(props);
    for (const state of [
      {
        planMode: false,
        currentMode: 'yolo',
        description: 'Plan before executing',
      },
      {
        planMode: true,
        currentMode: 'yolo',
        description:
          'Planning; execute with Full Access after approval. Click to exit planning.',
      },
      {
        planMode: true,
        currentMode: 'auto-edit',
        description:
          'Planning; execute with Auto Edit after approval. Click to exit planning.',
      },
      {
        planMode: false,
        currentMode: 'auto-edit',
        description: 'Plan before executing',
      },
    ]) {
      rerenderChatEditor(container, { ...props, ...state });
      const button = container.querySelector<HTMLButtonElement>(
        '[data-web-shell-plan-button]',
      )!;
      act(() => button.focus());
      expect(button.getAttribute('aria-label')).toBe('Plan');
      const descriptionIds = button.getAttribute('aria-describedby');
      expect(descriptionIds).toBeTruthy();
      const description = descriptionIds!
        .split(/\s+/)
        .map((id) => document.getElementById(id)?.textContent ?? '')
        .join(' ');
      expect(description).toBe(state.description);
    }
  });

  it('closes an open permission dropdown when mode controls become disabled', () => {
    const props = {
      visibleToolbarActions: ['approvalMode', 'plan'] as const,
      onSelectMode: vi.fn(),
      onTogglePlan: vi.fn(),
    };
    const container = renderChatEditor(props);
    act(() =>
      container
        .querySelector<HTMLButtonElement>('[data-web-shell-mode-button]')
        ?.click(),
    );
    expect(
      document.querySelector('[data-web-shell-toolbar-popover]'),
    ).not.toBeNull();
    rerenderChatEditor(container, { ...props, modeControlsDisabled: true });
    expect(
      document.querySelector('[data-web-shell-toolbar-popover]'),
    ).toBeNull();
  });

  it('disables a pinned model and closes an existing model menu without changing Local defaults', () => {
    const select = vi.fn();
    const props = {
      visibleToolbarActions: ['model'] as const,
      currentModel: 'pinned-model',
      availableModels: [{ id: 'pinned-model' }, { id: 'other-model' }],
      onSelectModel: select,
    };
    const container = renderChatEditor(props);
    const trigger = () =>
      container.querySelector<HTMLButtonElement>(
        '[data-web-shell-model-button]',
      )!;
    expect(trigger().disabled).toBe(false);
    act(() => trigger().click());
    expect(
      document.querySelector('[data-web-shell-toolbar-popover]'),
    ).not.toBeNull();
    rerenderChatEditor(container, { ...props, modelControlsDisabled: true });
    expect(trigger().disabled).toBe(true);
    expect(
      document.querySelector('[data-web-shell-toolbar-popover]'),
    ).toBeNull();
    act(() => trigger().click());
    expect(select).not.toHaveBeenCalled();
    rerenderChatEditor(container, props);
    act(() => trigger().click());
    const option = [
      ...document.querySelectorAll<HTMLButtonElement>(
        '[data-web-shell-toolbar-popover] button',
      ),
    ].find((button) => button.textContent?.includes('other-model'))!;
    act(() => option.click());
    expect(select).toHaveBeenCalledWith('other-model');
  });

  it('filters policies for a host while retaining all Local policies when omitted', () => {
    const onSelectMode = vi.fn();
    const props = {
      visibleToolbarActions: ['approvalMode'] as const,
      currentMode: 'default',
      onSelectMode,
    };
    const container = renderChatEditor({
      ...props,
      availableModes: ['default', 'auto-edit'],
    });
    act(() =>
      container
        .querySelector<HTMLButtonElement>('[data-web-shell-mode-button]')!
        .click(),
    );
    const choices = () => [
      ...document.querySelectorAll<HTMLElement>(
        '[data-web-shell-toolbar-popover] button',
      ),
    ];
    expect(choices().map((item) => item.textContent)).toHaveLength(2);
    expect(
      document.querySelector('[data-web-shell-toolbar-popover]')?.textContent,
    ).not.toContain('Classifier');
    expect(
      document.querySelector('[data-web-shell-toolbar-popover]')?.textContent,
    ).not.toContain('Full Access');
    const edit = choices().find((item) =>
      item.textContent?.includes('Auto Edit'),
    )!;
    act(() => edit.click());
    expect(onSelectMode).toHaveBeenCalledWith('auto-edit');
    rerenderChatEditor(container, props);
    act(() =>
      container
        .querySelector<HTMLButtonElement>('[data-web-shell-mode-button]')!
        .click(),
    );
    expect(choices()).toHaveLength(4);
  });

  it('omits Plan from permissions and retains every execution policy', () => {
    const onSelectMode = vi.fn();
    const container = renderChatEditor({
      visibleToolbarActions: ['approvalMode', 'plan'],
      planMode: true,
      currentMode: 'yolo',
      onTogglePlan: vi.fn(),
      onSelectMode,
    });
    act(() =>
      container
        .querySelector<HTMLButtonElement>('[data-web-shell-mode-button]')
        ?.click(),
    );
    expect(
      document.querySelector('[data-web-shell-mode-popover]'),
    ).not.toBeNull();
    const buttons = Array.from(
      document.querySelectorAll<HTMLButtonElement>(
        '[data-web-shell-toolbar-popover] button',
      ),
    );
    const fullAccess = buttons.find((button) =>
      button.textContent?.includes('(yolo)'),
    );
    expect(fullAccess?.className).toContain('dropdownItemDanger');
    const labels = buttons.map((button) => button.textContent ?? '');
    expect(labels.some((label) => label.includes('(plan)'))).toBe(false);
    for (const mode of ['default', 'auto-edit', 'auto', 'yolo']) {
      expect(labels.some((label) => label.includes(`(${mode})`))).toBe(true);
    }
    act(() =>
      buttons
        .find((button) => button.textContent?.includes('(auto-edit)'))
        ?.click(),
    );
    expect(onSelectMode).toHaveBeenCalledWith('auto-edit');
    expect(
      container
        .querySelector('[data-web-shell-plan-button]')
        ?.getAttribute('aria-checked'),
    ).toBe('true');
  });

  it('marks the selected Full Access trigger as dangerous', () => {
    const container = renderChatEditor({
      visibleToolbarActions: ['approvalMode'],
      currentMode: 'yolo',
    });
    expect(
      container.querySelector<HTMLButtonElement>('[data-web-shell-mode-button]')
        ?.className,
    ).toContain('modeToolBtnDanger');

    rerenderChatEditor(container, {
      visibleToolbarActions: ['approvalMode'],
      currentMode: 'default',
    });
    expect(
      container.querySelector<HTMLButtonElement>('[data-web-shell-mode-button]')
        ?.className,
    ).not.toContain('modeToolBtnDanger');
  });

  it('renders only the supplied mode choices and retains the actual current mode', () => {
    const container = renderChatEditor({
      visibleToolbarActions: ['approvalMode'],
      currentMode: 'yolo',
      availableModes: ['auto', 'plan', 'default', 'unsupported', 'auto'],
    });
    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-mode-button]',
    )!;
    expect(trigger.textContent).toBe('');
    expect(trigger.getAttribute('aria-description')).toBe('Full Access');
    expect(trigger.querySelector('[class*="toolBtnArrow"]')).toBeNull();
    act(() => trigger.click());
    const labels = Array.from(
      document.querySelectorAll('[data-web-shell-toolbar-popover] button'),
    ).map((button) => button.textContent);
    expect(labels).toHaveLength(2);
    expect(labels[0]).toContain('(default)');
    expect(labels[1]).toContain('(auto)');
  });

  it('disables the mode picker for an empty list', () => {
    const container = renderChatEditor({
      visibleToolbarActions: ['approvalMode'],
      availableModes: [],
    });
    expect(
      container.querySelector<HTMLButtonElement>('[data-web-shell-mode-button]')
        ?.disabled,
    ).toBe(true);
  });

  it('closes an open mode dropdown when the list becomes empty', () => {
    const props = {
      visibleToolbarActions: ['approvalMode'] as const,
      availableModes: ['default', 'auto'],
    };
    const container = renderChatEditor(props);
    const modeButton = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-mode-button]',
    )!;
    act(() => modeButton.click());
    expect(
      document.querySelector('[data-web-shell-toolbar-popover]'),
    ).not.toBeNull();
    // The list emptying while the trigger holds focus must hand focus to the
    // composer; a disabled button cannot keep it and the body must not get it.
    act(() => modeButton.focus());
    // A real browser blurs a focused button to the body the moment it becomes
    // disabled; jsdom never does, so emulate the loss explicitly. The handoff
    // must still find the composer.
    act(() => modeButton.blur());
    composerCoreState.focus.mockClear();
    rerenderChatEditor(container, { ...props, availableModes: [] });
    expect(
      document.querySelector('[data-web-shell-toolbar-popover]'),
    ).toBeNull();
    expect(
      container.querySelector<HTMLButtonElement>('[data-web-shell-mode-button]')
        ?.disabled,
    ).toBe(true);
    expect(composerCoreState.focus).toHaveBeenCalled();
  });

  it('leaves focus alone when the list is empty from the start', () => {
    renderChatEditor({
      visibleToolbarActions: ['approvalMode'],
      availableModes: [],
    });
    expect(composerCoreState.focus).not.toHaveBeenCalled();
  });

  it('hands focus to the composer when a narrowing list unmounts the focused row', () => {
    const props = {
      visibleToolbarActions: ['approvalMode'] as const,
      availableModes: ['default', 'auto', 'yolo'],
    };
    const container = renderChatEditor(props);
    act(() =>
      container
        .querySelector<HTMLButtonElement>('[data-web-shell-mode-button]')!
        .click(),
    );
    const rows = () =>
      document.querySelectorAll<HTMLElement>(
        '[data-web-shell-mode-popover] button[title]',
      );
    expect(rows()).toHaveLength(3);
    act(() => rows()[2]!.focus());
    composerCoreState.focus.mockClear();
    rerenderChatEditor(container, {
      ...props,
      availableModes: ['default', 'auto'],
    });
    // The picker stays open with the surviving rows; focus cannot stay on the
    // removed row, so it is handed on rather than dropped to the body.
    expect(rows()).toHaveLength(2);
    expect(composerCoreState.focus).toHaveBeenCalled();
  });

  it('leaves the composer unfocused when the mode list widens with no row lost', () => {
    const props = {
      visibleToolbarActions: ['approvalMode'] as const,
      availableModes: ['default'],
    };
    const container = renderChatEditor(props);
    const modeButton = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-mode-button]',
    )!;
    act(() => modeButton.focus());
    // A blur that lands nowhere (reading transcript text, say) keeps the
    // ownership record; a widening loses no row and must not steal focus
    // back to the composer.
    act(() => modeButton.blur());
    composerCoreState.focus.mockClear();
    rerenderChatEditor(container, {
      ...props,
      availableModes: ['default', 'auto'],
    });
    expect(composerCoreState.focus).not.toHaveBeenCalled();
  });

  it('hands focus to the composer when the list empties after a narrowing kept the focused row', () => {
    const props = {
      visibleToolbarActions: ['approvalMode'] as const,
      availableModes: ['default', 'auto', 'yolo'],
    };
    const container = renderChatEditor(props);
    act(() =>
      container
        .querySelector<HTMLButtonElement>('[data-web-shell-mode-button]')!
        .click(),
    );
    const rows = () =>
      document.querySelectorAll<HTMLElement>(
        '[data-web-shell-mode-popover] button[title]',
      );
    expect(rows()).toHaveLength(3);
    act(() => rows()[0]!.focus());
    composerCoreState.focus.mockClear();
    // The narrowing keeps the focused row: focus stays put, and the
    // ownership record must survive for the handoff a later emptying owes.
    rerenderChatEditor(container, {
      ...props,
      availableModes: ['default', 'auto'],
    });
    expect(rows()).toHaveLength(2);
    expect(document.activeElement).toBe(rows()[0]);
    expect(composerCoreState.focus).not.toHaveBeenCalled();
    // A real browser drops an unmounted row's focus to the body; emulate the
    // loss explicitly, as jsdom never fires that blur.
    act(() => rows()[0]!.blur());
    rerenderChatEditor(container, { ...props, availableModes: [] });
    expect(composerCoreState.focus).toHaveBeenCalled();
  });

  it.each([
    {
      flip: { modeControlsDisabled: true },
      label: 'the controls lock',
    },
    {
      flip: {
        modeControlsDisabled: true,
        availableModes: [] as string[],
      },
      label: 'the controls lock and the list empties',
    },
  ])(
    'hands focus from an open picker row to the composer when $label',
    ({ flip }) => {
      const props = {
        visibleToolbarActions: ['approvalMode'] as const,
        availableModes: ['default', 'auto'],
      };
      const container = renderChatEditor(props);
      act(() =>
        container
          .querySelector<HTMLButtonElement>('[data-web-shell-mode-button]')!
          .click(),
      );
      const row = document.querySelector<HTMLElement>(
        '[data-web-shell-mode-popover] button[title]',
      )!;
      act(() => row.focus());
      composerCoreState.focus.mockClear();
      // The picker's rows are portaled, so they are never inside the toolbar;
      // the handoff must still find them through the ownership record.
      rerenderChatEditor(container, { ...props, ...flip });
      expect(composerCoreState.focus).toHaveBeenCalled();
    },
  );

  it('leaves an open model dropdown alone when the mode list empties', () => {
    const props = {
      visibleToolbarActions: ['approvalMode', 'model'] as const,
      availableModes: ['default', 'auto'],
      availableModels: [{ id: 'qwen' }, { id: 'other' }],
      currentModel: 'qwen',
    };
    const container = renderChatEditor(props);
    act(() =>
      container
        .querySelector<HTMLButtonElement>('[data-web-shell-model-button]')!
        .click(),
    );
    const popover = () =>
      document.querySelector('[data-web-shell-toolbar-popover]');
    expect(popover()).not.toBeNull();
    const option = popover()!.querySelector<HTMLElement>('button[title]')!;
    act(() => option.focus());
    composerCoreState.focus.mockClear();
    rerenderChatEditor(container, { ...props, availableModes: [] });
    expect(composerCoreState.focus).not.toHaveBeenCalled();
    expect(popover()).not.toBeNull();
  });

  it.each([
    { flip: { disabled: true }, label: 'the input is disabled' },
    { flip: { modeControlsDisabled: true }, label: 'the mode controls lock' },
  ])(
    'leaves an open model dropdown alone with an empty list when $label',
    ({ flip }) => {
      const props = {
        visibleToolbarActions: ['approvalMode', 'model'] as const,
        availableModes: [] as string[],
        availableModels: [{ id: 'qwen' }, { id: 'other' }],
        currentModel: 'qwen',
      };
      const container = renderChatEditor(props);
      act(() =>
        container
          .querySelector<HTMLButtonElement>('[data-web-shell-model-button]')!
          .click(),
      );
      const popover = () =>
        document.querySelector('[data-web-shell-toolbar-popover]');
      expect(popover()).not.toBeNull();
      const option = popover()!.querySelector<HTMLElement>('button[title]')!;
      act(() => option.focus());
      composerCoreState.focus.mockClear();
      rerenderChatEditor(container, { ...props, ...flip });
      expect(composerCoreState.focus).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(option);
      expect(popover()).not.toBeNull();
    },
  );

  it('does not pull focus from another editor instance when its own list empties', () => {
    const props = {
      visibleToolbarActions: ['approvalMode'] as const,
      availableModes: ['default', 'auto'],
    };
    const first = renderChatEditor(props);
    act(() =>
      first
        .querySelector<HTMLButtonElement>('[data-web-shell-mode-button]')!
        .click(),
    );
    const row = document.querySelector<HTMLElement>(
      '[data-web-shell-mode-popover] button[title]',
    )!;
    act(() => row.focus());
    const second = renderChatEditor(props);
    composerCoreState.focus.mockClear();
    rerenderChatEditor(second, { ...props, availableModes: [] });
    expect(composerCoreState.focus).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(row);
    expect(
      document.querySelector('[data-web-shell-mode-popover]'),
    ).not.toBeNull();
  });

  it('does not pull focus from another instance when this one holds a stale ownership record', () => {
    const props = {
      visibleToolbarActions: ['approvalMode'] as const,
      availableModes: ['default', 'auto'],
    };
    const first = renderChatEditor(props);
    const firstButton = first.querySelector<HTMLButtonElement>(
      '[data-web-shell-mode-button]',
    )!;
    // This instance's control held focus and lost it to nowhere, so its
    // ownership record outlives the focus...
    act(() => firstButton.focus());
    act(() => firstButton.blur());
    // ...while the user moves on to another instance's open picker.
    const second = renderChatEditor(props);
    act(() =>
      second
        .querySelector<HTMLButtonElement>('[data-web-shell-mode-button]')!
        .click(),
    );
    const row = document.querySelector<HTMLElement>(
      '[data-web-shell-mode-popover] button[title]',
    )!;
    act(() => row.focus());
    composerCoreState.focus.mockClear();
    rerenderChatEditor(first, { ...props, availableModes: [] });
    expect(composerCoreState.focus).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(row);
  });

  it('hands focus past a disabled model control when the list empties', () => {
    const props = {
      visibleToolbarActions: ['approvalMode', 'model'] as const,
      availableModes: ['default', 'auto'],
      availableModels: [{ id: 'qwen' }],
      currentModel: 'qwen',
      modelControlsDisabled: true,
      disabled: true,
    };
    const container = renderChatEditor(props);
    const modeButton = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-mode-button]',
    )!;
    const modelButton = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-model-button]',
    )!;
    expect(modelButton.disabled).toBe(true);
    act(() => modeButton.focus());
    const modelFocus = vi.spyOn(modelButton, 'focus');
    composerCoreState.focus.mockClear();
    rerenderChatEditor(container, { ...props, availableModes: [] });
    // The disabled model control cannot take focus, and with the input
    // disabled too the handoff goes nowhere rather than to a dead target.
    expect(modelFocus).not.toHaveBeenCalled();
    expect(composerCoreState.focus).not.toHaveBeenCalled();
  });

  it('hands focus to an enabled model control when the list empties with the input disabled', () => {
    const props = {
      visibleToolbarActions: ['approvalMode', 'model'] as const,
      availableModes: ['default', 'auto'],
      availableModels: [{ id: 'qwen' }],
      currentModel: 'qwen',
      disabled: true,
    };
    const container = renderChatEditor(props);
    const modeButton = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-mode-button]',
    )!;
    const modelButton = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-model-button]',
    )!;
    expect(modelButton.disabled).toBe(false);
    act(() => modeButton.focus());
    const modelFocus = vi.spyOn(modelButton, 'focus');
    rerenderChatEditor(container, { ...props, availableModes: [] });
    expect(modelFocus).toHaveBeenCalled();
    expect(composerCoreState.focus).not.toHaveBeenCalled();
  });

  it('falls back to the composer on a coarse pointer when no toolbar control can take focus', () => {
    const props = {
      visibleToolbarActions: ['approvalMode'] as const,
      availableModes: ['default', 'auto'],
    };
    const container = renderChatEditor(props);
    const modeButton = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-mode-button]',
    )!;
    act(() => modeButton.focus());
    composerCoreState.focus.mockClear();
    const media = vi.mocked(window.matchMedia).mockImplementation(
      (query: string) =>
        ({
          matches: query === '(hover: none) and (pointer: coarse)',
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        }) as unknown as MediaQueryList,
    );
    try {
      rerenderChatEditor(container, { ...props, availableModes: [] });
      expect(composerCoreState.focus).toHaveBeenCalled();
    } finally {
      media.mockImplementation(
        () =>
          ({
            matches: false,
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
          }) as unknown as MediaQueryList,
      );
    }
  });

  it('hands focus to an enabled toolbar control rather than the composer on a coarse pointer', () => {
    const props = {
      visibleToolbarActions: ['approvalMode', 'model'] as const,
      availableModes: ['default', 'auto'],
      availableModels: [{ id: 'qwen' }],
      currentModel: 'qwen',
    };
    const container = renderChatEditor(props);
    const modeButton = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-mode-button]',
    )!;
    const modelButton = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-model-button]',
    )!;
    expect(modelButton.disabled).toBe(false);
    act(() => modeButton.focus());
    const modelFocus = vi.spyOn(modelButton, 'focus');
    composerCoreState.focus.mockClear();
    const media = vi.mocked(window.matchMedia).mockImplementation(
      (query: string) =>
        ({
          matches: query === '(hover: none) and (pointer: coarse)',
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        }) as unknown as MediaQueryList,
    );
    try {
      rerenderChatEditor(container, { ...props, availableModes: [] });
      // A programmatic composer focus outside a gesture claims the active
      // element on touch devices without raising the keyboard; an enabled
      // toolbar control takes the handoff instead.
      expect(modelFocus).toHaveBeenCalled();
      expect(composerCoreState.focus).not.toHaveBeenCalled();
    } finally {
      media.mockImplementation(
        () =>
          ({
            matches: false,
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
          }) as unknown as MediaQueryList,
      );
    }
  });

  it('does not hand focus to a busy plan chip when the list empties on a coarse pointer', () => {
    const onTogglePlan = vi.fn();
    const props = {
      visibleToolbarActions: ['addMenu', 'approvalMode', 'plan'] as const,
      availableModes: ['default', 'auto'],
      planMode: true,
      onTogglePlan,
    };
    const container = renderChatEditor(props);
    const modeButton = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-mode-button]',
    )!;
    const chip = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-plan-chip]',
    )!;
    expect(chip.getAttribute('aria-disabled')).toBeNull();
    act(() => modeButton.focus());
    const chipFocus = vi.spyOn(chip, 'focus');
    composerCoreState.focus.mockClear();
    const media = vi.mocked(window.matchMedia).mockImplementation(
      (query: string) =>
        ({
          matches: query === '(hover: none) and (pointer: coarse)',
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        }) as unknown as MediaQueryList,
    );
    try {
      // The mode change's round trip is still in flight when the list
      // empties: the busy chip is inert and must not take the handoff.
      rerenderChatEditor(container, {
        ...props,
        availableModes: [],
        modeControlsDisabled: true,
      });
      expect(chip.getAttribute('aria-disabled')).toBe('true');
      expect(chipFocus).not.toHaveBeenCalled();
      expect(document.activeElement).not.toBe(chip);
      expect(composerCoreState.focus).toHaveBeenCalled();
    } finally {
      media.mockImplementation(
        () =>
          ({
            matches: false,
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
          }) as unknown as MediaQueryList,
      );
    }
  });

  it('can disable Plan independently while keeping execution approval selectable', () => {
    const onSelectMode = vi.fn();
    const onTogglePlan = vi.fn();
    const container = renderChatEditor({
      visibleToolbarActions: ['approvalMode', 'plan'],
      planControlsDisabled: true,
      planMode: true,
      currentMode: 'default',
      onSelectMode,
      onTogglePlan,
    });
    const plan = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-plan-button]',
    );
    expect(plan?.disabled).toBe(true);
    act(() => plan!.click());
    act(() =>
      container
        .querySelector<HTMLButtonElement>('[data-web-shell-mode-button]')
        ?.click(),
    );
    const choice = Array.from(
      document.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent?.includes('Full Access'));
    expect(choice).toBeDefined();
    act(() => choice!.click());
    expect(onSelectMode).toHaveBeenCalledWith('yolo');
    expect(onTogglePlan).not.toHaveBeenCalled();
  });

  it('keeps permission and Plan controls operable while approval disables input', () => {
    const onSelectMode = vi.fn();
    const onTogglePlan = vi.fn();
    const container = renderChatEditor({
      visibleToolbarActions: ['approvalMode', 'plan'],
      disabled: true,
      planMode: true,
      currentMode: 'default',
      onSelectMode,
      onTogglePlan,
    });
    act(() =>
      container
        .querySelector<HTMLButtonElement>('[data-web-shell-mode-button]')
        ?.click(),
    );
    const option = Array.from(
      document.querySelectorAll<HTMLButtonElement>(
        '[data-web-shell-toolbar-popover] button',
      ),
    ).find((button) => button.textContent?.includes('(yolo)'));
    expect(option).toBeDefined();
    act(() => option!.click());
    expect(onSelectMode).toHaveBeenCalledWith('yolo');
    act(() =>
      container
        .querySelector<HTMLButtonElement>('[data-web-shell-plan-button]')
        ?.click(),
    );
    expect(onTogglePlan).toHaveBeenCalledOnce();
  });

  it('disables both controls during a plan handoff and restores them afterward', () => {
    const onSelectMode = vi.fn();
    const onTogglePlan = vi.fn();
    const props = {
      visibleToolbarActions: ['approvalMode', 'plan'] as const,
      planMode: true,
      modeControlsDisabled: true,
      onSelectMode,
      onTogglePlan,
    };
    const container = renderChatEditor(props);
    const mode = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-mode-button]',
    )!;
    const plan = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-plan-button]',
    )!;
    expect(mode.disabled).toBe(true);
    expect(plan.disabled).toBe(true);
    const planControl = plan.closest('[data-web-shell-plan-control]')!;
    expect(planControl.hasAttribute('data-disabled')).toBe(true);
    act(() => {
      mode.click();
      plan.click();
    });
    expect(onTogglePlan).not.toHaveBeenCalled();
    expect(
      document.querySelector('[data-web-shell-toolbar-popover]'),
    ).toBeNull();
    rerenderChatEditor(container, { ...props, modeControlsDisabled: false });
    expect(mode.disabled).toBe(false);
    expect(plan.disabled).toBe(false);
    expect(planControl.hasAttribute('data-disabled')).toBe(false);
    act(() => plan.click());
    expect(onTogglePlan).toHaveBeenCalledOnce();
  });

  it('places the controlled toggle immediately after permission and allows use while running', () => {
    const onTogglePlan = vi.fn();
    const props = {
      visibleToolbarActions: ['approvalMode', 'plan', 'model'] as const,
      currentMode: 'yolo',
      onTogglePlan,
      isRunning: true,
    };
    const container = renderChatEditor(props);
    const button = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-plan-button]',
    )!;
    const controls = Array.from(
      container.querySelectorAll('[data-web-shell-toolbar-leading] button'),
    );
    expect(controls.indexOf(button)).toBe(
      controls.indexOf(
        container.querySelector('[data-web-shell-mode-button]')!,
      ) + 1,
    );
    expect(button.getAttribute('role')).toBe('switch');
    expect(button.getAttribute('aria-label')).toBe('Plan');
    expect(button.getAttribute('aria-checked')).toBe('false');
    act(() => button.click());
    expect(onTogglePlan).toHaveBeenCalledOnce();
    expect(button.getAttribute('aria-checked')).toBe('false');
    rerenderChatEditor(container, { ...props, planMode: true });
    expect(button.getAttribute('aria-checked')).toBe('true');
    rerenderChatEditor(container, { ...props, planMode: false });
    expect(button.getAttribute('aria-checked')).toBe('false');
    expect(
      container
        .querySelector('[data-web-shell-mode-button]')
        ?.getAttribute('aria-description'),
    ).toBe('Full Access');
  });

  it.each([
    { width: 0, label: '' },
    { width: 300, label: 'Plan' },
  ])(
    'fits the Plan label to available toolbar width $width',
    ({ width, label }) => {
      const bounds = vi
        .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
        .mockImplementation(function () {
          if (this.matches('[data-toolbar-measure="plan:expanded"]'))
            return { width: 72 } as DOMRect;
          if (this.matches('[data-toolbar-measure="plan:collapsed"]'))
            return { width: 54 } as DOMRect;
          if (this.querySelector(':scope > [data-web-shell-toolbar-leading]'))
            return { width } as DOMRect;
          return { width: 0 } as DOMRect;
        });
      try {
        const container = renderChatEditor({
          visibleToolbarActions: ['approvalMode', 'plan'],
          onTogglePlan: vi.fn(),
        });
        const button = container.querySelector('[data-web-shell-plan-button]')!;
        const control = container.querySelector(
          '[data-web-shell-plan-control]',
        )!;
        expect(control.textContent).toBe(label);
        expect(control.querySelector('[aria-hidden="true"]') !== null).toBe(
          label === '',
        );
        expect(
          button.querySelector('[data-slot="switch-thumb"]'),
        ).not.toBeNull();
        expect(button.getAttribute('role')).toBe('switch');
        expect(button.getAttribute('aria-label')).toBe('Plan');
      } finally {
        bounds.mockRestore();
      }
    },
  );

  it.each([undefined, [], ['approvalMode']] as const)(
    'requires an explicit Plan toolbar action: %j',
    (visibleToolbarActions) => {
      const container = renderChatEditor({
        visibleToolbarActions,
        onTogglePlan: vi.fn(),
      });
      expect(
        container.querySelector('[data-web-shell-plan-button]'),
      ).toBeNull();
    },
  );
});

describe('ChatEditor toolbar popovers', () => {
  it('opens the approval mode popover and restores editor focus after selection', async () => {
    const onSelectMode = vi.fn();
    const container = renderChatEditor({
      visibleToolbarActions: ['approvalMode'],
      onSelectMode,
    });
    const focusTarget = document.createElement('input');
    container.appendChild(focusTarget);
    composerCoreState.focus.mockImplementation(() => focusTarget.focus());

    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-web-shell-mode-button]')
        ?.click();
    });

    const popover = document.querySelector('[data-web-shell-toolbar-popover]');
    expect(popover).not.toBeNull();
    expect(popover?.getAttribute('data-side')).toBe('top');

    const yolo = Array.from(popover?.querySelectorAll('button') ?? []).find(
      (button) => button.textContent?.includes('(yolo)'),
    );
    await act(async () => {
      yolo?.click();
      // Long enough to catch a focus restore that arrives from the popover's
      // post-unmount timeout, which is what this asserts does not happen.
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    expect(onSelectMode).toHaveBeenCalledWith('yolo');
    expect(document.activeElement).toBe(focusTarget);
    expect(
      document.querySelector('[data-web-shell-toolbar-popover]'),
    ).toBeNull();
  });

  it('observes custom toolbar render roots when measuring available width', () => {
    const originalResizeObserver = globalThis.ResizeObserver;
    const observed = new Set<Element>();
    globalThis.ResizeObserver = class ResizeObserverMock {
      constructor(_callback: ResizeObserverCallback) {}

      observe(element: Element) {
        observed.add(element);
      }

      unobserve() {}

      disconnect() {}
    };

    try {
      renderChatEditor({
        visibleToolbarActions: [],
        customization: {
          renderComposerToolbarStart: () => (
            <span data-test-toolbar-start>start</span>
          ),
          renderComposerToolbarEnd: () => (
            <span data-test-toolbar-end>end</span>
          ),
          renderComposerToolbarRight: () => (
            <span data-test-toolbar-right>right</span>
          ),
        },
      });

      const toolbarLeading = document.querySelector(
        '[data-web-shell-toolbar-leading]',
      )!;
      expect(observed.has(toolbarLeading)).toBe(false);
      expect(observed.has(toolbarLeading.parentElement!)).toBe(true);
      for (const measurement of document.querySelectorAll(
        '[data-toolbar-measure]',
      )) {
        expect(observed.has(measurement)).toBe(true);
      }

      expect(
        observed.has(document.querySelector('[data-test-toolbar-start]')!),
      ).toBe(true);
      expect(
        observed.has(document.querySelector('[data-test-toolbar-end]')!),
      ).toBe(true);
      expect(
        observed.has(document.querySelector('[data-test-toolbar-right]')!),
      ).toBe(true);
    } finally {
      globalThis.ResizeObserver = originalResizeObserver;
    }
  });

  it('remeasures the toolbar when addMenu visibility changes', () => {
    const originalResizeObserver = globalThis.ResizeObserver;
    let observers = 0;
    globalThis.ResizeObserver = class ResizeObserverMock {
      constructor(_callback: ResizeObserverCallback) {
        observers += 1;
      }

      observe() {}
      unobserve() {}
      disconnect() {}
    };

    try {
      const container = renderChatEditor({
        visibleToolbarActions: ['approvalMode'],
      });
      const before = observers;
      rerenderChatEditor(container, {
        visibleToolbarActions: ['addMenu', 'approvalMode'],
      });
      expect(observers).toBeGreaterThan(before);
    } finally {
      globalThis.ResizeObserver = originalResizeObserver;
    }
  });

  it('does not synchronously loop when toolbar measurements alternate', () => {
    let leadingWidthReads = 0;
    const bounds = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function () {
        if (this.matches('[data-toolbar-measure="plan:expanded"]')) {
          return { width: 50 } as DOMRect;
        }
        if (this.matches('[data-toolbar-measure="plan:collapsed"]')) {
          return { width: 10 } as DOMRect;
        }
        if (
          !this.hasAttribute('data-web-shell-toolbar-leading') &&
          this.querySelector('[data-web-shell-toolbar-leading]')
        ) {
          return { width: 100 } as DOMRect;
        }
        return { width: 0 } as DOMRect;
      });
    const scrollWidth = vi
      .spyOn(HTMLElement.prototype, 'scrollWidth', 'get')
      .mockImplementation(function () {
        if (!this.hasAttribute('data-web-shell-toolbar-leading')) return 0;
        leadingWidthReads += 1;
        return this.querySelector('[data-web-shell-plan-control]')?.textContent
          ? 101
          : 50;
      });

    try {
      expect(() =>
        renderChatEditor({
          visibleToolbarActions: ['approvalMode', 'plan'],
          onTogglePlan: vi.fn(),
        }),
      ).not.toThrow();
      expect(leadingWidthReads).toBe(1);
    } finally {
      bounds.mockRestore();
      scrollWidth.mockRestore();
    }
  });

  it('gives the Plan label first use of the width toggle space', () => {
    const mode = '[data-web-shell-plan-control]';
    const toggle = 'button[aria-label="Ultra wide"]';
    let toolbarWidth = 213;
    const resizeCallbacks = new Map<Element, () => void>();
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(private readonly update: () => void) {}

        observe(element: Element) {
          resizeCallbacks.set(element, this.update);
        }

        disconnect() {}
      },
    );
    const bounds = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function () {
        if (this.matches('[data-toolbar-measure="plan:expanded"]')) {
          return { width: 68 } as DOMRect;
        }
        if (this.matches('[data-toolbar-measure="plan:collapsed"]')) {
          return { width: 20 } as DOMRect;
        }
        if (this.querySelector(':scope > [data-web-shell-toolbar-leading]')) {
          return { width: toolbarWidth } as DOMRect;
        }
        if (this.querySelector(':scope > [data-web-shell-composer-submit]')) {
          return { width: this.querySelector(toggle) ? 92 : 60 } as DOMRect;
        }
        return { width: this.matches(toggle) ? 32 : 0 } as DOMRect;
      });
    const scrollWidth = vi
      .spyOn(HTMLElement.prototype, 'scrollWidth', 'get')
      .mockImplementation(function () {
        return this.querySelector(mode)?.textContent ? 138 : 90;
      });

    try {
      const container = renderChatEditor({
        showChatWidthToggle: true,
        visibleToolbarActions: ['approvalMode', 'plan', 'widthMode'],
        onTogglePlan: vi.fn(),
        onChatWidthModeChange: vi.fn(),
      });
      const toolbar = container.querySelector(
        '[data-web-shell-toolbar-leading]',
      )!.parentElement!;
      const resize = resizeCallbacks.get(toolbar)!;
      for (const width of [213, 260, 213, 185, 213]) {
        toolbarWidth = width;
        for (let frame = 0; frame < 3; frame++) {
          act(resize);
          expect(Boolean(container.querySelector(mode)?.textContent)).toBe(
            width >= 213,
          );
          expect(Boolean(container.querySelector(toggle))).toBe(width === 260);
        }
      }
    } finally {
      bounds.mockRestore();
      scrollWidth.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('refreshes the catalog each time the model popover opens', () => {
    const refresh = vi.fn().mockResolvedValue(undefined);
    const container = renderChatEditor({
      visibleToolbarActions: ['model'],
      availableModels: [{ id: 'qwen-plus', label: 'Qwen Plus' }],
      modelRefresh: { refresh, refreshing: false },
    });
    const openButton = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-model-button]',
    )!;

    act(() => openButton.click());
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(
      document.querySelector('button[aria-label="Refresh models"]'),
    ).toBeNull();
    expect(document.querySelector('input[type="search"]')).toBeNull();

    act(() => openButton.click());
    expect(refresh).toHaveBeenCalledTimes(1);

    act(() => openButton.click());
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('opens a searchable model popover and selects the filtered model', () => {
    const onSelectModel = vi.fn();
    const container = renderChatEditor({
      visibleToolbarActions: ['model'],
      availableModels: [
        ...extraModels,
        { id: 'qwen-plus', label: 'Qwen Plus' },
        { id: 'qwen-max', label: 'Qwen Max' },
      ],
      onSelectModel,
    });

    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-web-shell-model-button]')
        ?.click();
    });

    const search = document.querySelector<HTMLInputElement>(
      '[data-web-shell-toolbar-popover] input[type="search"]',
    );
    expect(search).not.toBeNull();
    expect(document.activeElement).toBe(search);
    expect(search?.getAttribute('data-slot')).toBe('input');
    act(() => {
      const valueSetter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set;
      valueSetter?.call(search, 'max');
      search?.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const options = Array.from(
      document.querySelectorAll<HTMLButtonElement>(
        '[data-web-shell-toolbar-popover] button',
      ),
    );
    expect(options.map((option) => option.textContent)).toEqual(['Qwen Max']);
    act(() => options[0]?.click());

    expect(onSelectModel).toHaveBeenCalledWith('qwen-max');
    expect(
      document.querySelector('[data-web-shell-toolbar-popover]'),
    ).toBeNull();
  });

  it('shows vendor icons on model rows without changing their names', () => {
    renderChatEditor({
      visibleToolbarActions: ['model'],
      availableModels: [
        {
          id: 'deepseek-v4.1-flash',
          label: 'DeepSeek V4.1',
          authType: 'anthropic',
          baseUrl: 'https://relay.example/api',
        },
        { id: 'qwen-plus', label: 'Qwen Plus' },
      ],
    });
    act(() => {
      document
        .querySelector<HTMLButtonElement>('[data-web-shell-model-button]')
        ?.click();
    });
    const vendor = (id: string) =>
      document
        .querySelector(`[data-model-id="${id}"] [data-model-vendor]`)
        ?.getAttribute('data-model-vendor');
    expect(vendor('deepseek-v4.1-flash')).toBe('deepseek');
    expect(vendor('qwen-plus')).toBe('qwen');
  });

  it.each([
    [
      {
        enabled: false,
        effort: 'medium',
        defaultEffort: 'medium',
        efforts: ['low', 'medium', 'high', 'xhigh'],
      },
      ['none', 'low', 'medium', 'high', 'xhigh'],
      'none',
    ],
    [
      { enabled: false, effort: 'default', efforts: [] },
      ['none', 'default'],
      'default',
    ],
    [
      {
        enabled: false,
        effort: 'default',
        efforts: ['low', 'high'],
        canEnable: false,
      },
      ['none', 'low', 'high'],
      undefined,
    ],
    [
      { enabled: false, effort: 'default', efforts: [], canEnable: false },
      ['none', 'default'],
      undefined,
    ],
    [
      {
        enabled: true,
        effort: 'high',
        efforts: ['low', 'high'],
        canEnable: false,
      },
      ['none', 'low', 'high'],
      'none',
    ],
    [
      {
        enabled: false,
        effort: 'medium',
        defaultEffort: 'medium',
        enableValue: 'default',
        efforts: ['medium'],
      },
      ['none', 'default'],
      'default',
    ],
    [
      {
        enabled: true,
        effort: 'medium',
        defaultEffort: 'medium',
        efforts: ['medium'],
        canDisable: false,
      },
      ['medium'],
      undefined,
    ],
  ] as const)(
    'shows leftmost Off (unless mandatory) and restricts locked directions in hover card for %j',
    async (reasoning, expectedStops, clickTarget) => {
      const onSelectReasoningEffort = vi.fn();
      const container = renderChatEditor({
        visibleToolbarActions: ['model'],
        currentModel: 'gpt-5.4',
        availableModels: [{ id: 'gpt-5.4', label: 'GPT-5.4' }],
        reasoning: { ...reasoning, efforts: [...reasoning.efforts] },
        onSelectReasoningEffort,
      });
      act(() =>
        container
          .querySelector<HTMLButtonElement>('[data-web-shell-model-button]')
          ?.click(),
      );
      expect(
        document.querySelector('[data-web-shell-model-hover-card]'),
      ).toBeNull();
      act(() =>
        document
          .querySelector<HTMLButtonElement>('[data-model-id="gpt-5.4"]')
          ?.focus(),
      );
      const card = document.querySelector('[data-web-shell-model-hover-card]')!;
      expect(card).not.toBeNull();
      const buttons = Array.from(
        card.querySelectorAll<HTMLButtonElement>('[data-web-shell-effort]'),
      );
      expect(
        buttons.map((button) => button.getAttribute('data-web-shell-effort')),
      ).toEqual(expectedStops);
      if (clickTarget) {
        const target = card.querySelector<HTMLButtonElement>(
          `[data-web-shell-effort="${clickTarget}"]`,
        )!;
        expect(target.disabled).toBe(false);
        await act(async () => target.click());
        expect(onSelectReasoningEffort).toHaveBeenCalledWith(clickTarget);
      } else {
        expect(
          buttons
            .filter((button) => button.getAttribute('aria-pressed') === 'false')
            .every((button) => button.disabled),
        ).toBe(true);
      }
    },
  );

  it.each([
    ['official', ['none', 'low', 'high', 'max']],
    ['maas-pro', ['none', 'high', 'max']],
  ] as const)(
    'renders leftmost Off and supported DeepSeek %s efforts in the hover card',
    async (route, expectedStops) => {
      const onSelectReasoningEffort = vi.fn();
      const props: ChatEditorRenderProps = {
        visibleToolbarActions: ['model'],
        currentModel: route,
        availableModels: [{ id: route, label: 'DeepSeek' }],
        reasoning: {
          enabled: true,
          effort: 'high',
          defaultEffort: 'high',
          efforts: expectedStops.slice(1) as Array<'low' | 'high' | 'max'>,
        },
        onSelectReasoningEffort,
      };
      const container = renderChatEditor(props);
      const modelButton = container.querySelector<HTMLButtonElement>(
        '[data-web-shell-model-button]',
      )!;
      act(() => modelButton.click());
      act(() =>
        document
          .querySelector<HTMLButtonElement>(`[data-model-id="${route}"]`)
          ?.focus(),
      );
      let controls = document.querySelector(
        '[data-web-shell-model-hover-card] [data-web-shell-model-reasoning]',
      );
      expect(
        Array.from(
          controls?.querySelectorAll('[data-web-shell-effort]') ?? [],
        ).map((button) => button.getAttribute('data-web-shell-effort')),
      ).toEqual(expectedStops);
      expect(
        controls?.querySelector('[data-web-shell-effort="high"]')?.className,
      ).toContain('hoverCardEffortOptionActive');
      expect(
        controls?.querySelector('[data-web-shell-effort="max"]')?.className,
      ).not.toContain('hoverCardEffortOptionActive');
      await act(async () =>
        controls
          ?.querySelector<HTMLButtonElement>('[data-web-shell-effort="max"]')
          ?.click(),
      );
      expect(onSelectReasoningEffort).toHaveBeenLastCalledWith('max');
      expect(
        document.querySelector('[data-web-shell-toolbar-popover]'),
      ).toBeNull();
      rerenderChatEditor(container, {
        ...props,
        reasoning: { ...props.reasoning!, effort: 'max' },
      });
      act(() => modelButton.click());
      act(() =>
        document
          .querySelector<HTMLButtonElement>(`[data-model-id="${route}"]`)
          ?.focus(),
      );
      controls = document.querySelector(
        '[data-web-shell-model-hover-card] [data-web-shell-model-reasoning]',
      );
      expect(
        controls?.querySelector('[data-web-shell-effort="max"]')?.className,
      ).toContain('hoverCardEffortOptionActive');
      expect(
        controls?.querySelector('[data-web-shell-effort="high"]')?.className,
      ).not.toContain('hoverCardEffortOptionActive');
      await act(async () =>
        controls
          ?.querySelector<HTMLButtonElement>('[data-web-shell-effort="none"]')
          ?.click(),
      );
      expect(onSelectReasoningEffort).toHaveBeenLastCalledWith('none');
    },
  );

  it('renders an unknown provider default as Thinking without a Default effort', () => {
    const container = renderChatEditor({
      visibleToolbarActions: ['model'],
      currentModel: 'reasoning-model',
      availableModels: [{ id: 'reasoning-model', label: 'Reasoning Model' }],
      reasoning: {
        enabled: true,
        effort: 'default',
        efforts: ['low', 'max'],
      },
    });

    const modelButton = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-model-button]',
    );
    expect(modelButton?.textContent).toBe('Reasoning Model · Thinking');
    expect(modelButton?.title).toBe('Reasoning Model · Thinking');
    expect(modelButton?.getAttribute('aria-label')).toContain(
      'Reasoning Model · Thinking',
    );
    expect(
      container.querySelector('[data-web-shell-effort-button]'),
    ).toBeNull();

    act(() => modelButton?.click());
    act(() =>
      document
        .querySelector<HTMLButtonElement>('[data-model-id="reasoning-model"]')
        ?.focus(),
    );
    const controls = document.querySelector(
      '[data-web-shell-model-hover-card] [data-web-shell-model-reasoning]',
    );
    expect(controls?.textContent).not.toContain('Default');
    expect(
      Array.from(controls!.querySelectorAll('[data-web-shell-effort]')).map(
        (button) => button.getAttribute('aria-pressed'),
      ),
    ).toEqual(['false', 'false', 'false']);
  });

  it('clears the cached model label when the selection and model catalog are empty', () => {
    const props = {
      visibleToolbarActions: ['model'] as const,
      currentModel: 'subscription-model',
      availableModels: [
        { id: 'subscription-model', label: 'Subscription Model' },
      ],
    };
    const container = renderChatEditor(props);
    const button = () =>
      container.querySelector('[data-web-shell-model-button]');
    expect(button()?.getAttribute('aria-label')).toContain(
      'Subscription Model',
    );
    rerenderChatEditor(container, {
      ...props,
      currentModel: '',
      availableModels: [],
    });
    expect(button()?.getAttribute('aria-label')).not.toContain(
      'Subscription Model',
    );
  });

  it('displays the model label instead of an opaque route id', () => {
    const routeId = 'qwen-route:v1:abcdefghijklmnop';
    const container = renderChatEditor({
      visibleToolbarActions: ['model'],
      currentModel: routeId,
      availableModels: [{ id: routeId, label: 'Provider One' }],
    });

    const button = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-model-button]',
    );
    expect(button?.textContent).toContain('Provider One');
    expect(button?.textContent).not.toContain(routeId);
  });

  it('exposes the complete model name on dropdown items for hover', () => {
    const modelLabel =
      'Qwen Very Long Model Name For Web Shell Reproduction 2026';
    const container = renderChatEditor({
      visibleToolbarActions: ['model'],
      currentModel: 'long-model',
      availableModels: [{ id: 'long-model', label: modelLabel }],
    });

    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-web-shell-model-button]')
        ?.click();
    });

    const option = Array.from(
      document.querySelectorAll<HTMLButtonElement>(
        '[data-web-shell-toolbar-popover] button',
      ),
    ).find((button) => button.textContent?.includes(modelLabel));
    expect(option).not.toBeUndefined();
    expect(option?.title).toBe(modelLabel);
  });

  it('renders host-injected models as disabled and ignores their selection', () => {
    const onSelectModel = vi.fn();
    const container = renderChatEditor({
      visibleToolbarActions: ['model'],
      currentModel: 'qwen-plus',
      availableModels: [{ id: 'qwen-plus', label: 'Qwen Plus' }],
      unavailableModels: [
        { id: 'qwen-max', label: 'Qwen Max', tooltip: 'Need Pro' },
      ],
      onSelectModel,
    });

    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-web-shell-model-button]')
        ?.click();
    });

    const disabled = document.querySelector<HTMLButtonElement>(
      '[data-web-shell-unavailable-model][data-model-id="qwen-max"]',
    );
    expect(disabled?.getAttribute('aria-disabled')).toBe('true');
    expect(disabled?.textContent).toContain('Qwen Max');
    expect(
      disabled?.querySelector('[data-web-shell-unavailable-model-lock]'),
    ).not.toBeNull();
    act(() => disabled?.click());
    expect(onSelectModel).not.toHaveBeenCalled();
    expect(
      document.querySelector('[data-web-shell-toolbar-popover]'),
    ).not.toBeNull();

    const available = Array.from(
      document.querySelectorAll<HTMLButtonElement>(
        '[data-web-shell-toolbar-popover] button',
      ),
    ).find((button) => button.textContent?.includes('Qwen Plus'));
    act(() => available?.click());
    expect(onSelectModel).toHaveBeenCalledWith('qwen-plus');
  });

  it('shows a host string tooltip on focus of a disabled model', () => {
    const container = renderChatEditor({
      visibleToolbarActions: ['model'],
      currentModel: 'qwen-plus',
      availableModels: [{ id: 'qwen-plus', label: 'Qwen Plus' }],
      unavailableModels: [
        { id: 'qwen-max', label: 'Qwen Max', tooltip: 'Need Pro' },
      ],
    });

    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-web-shell-model-button]')
        ?.click();
    });
    const disabled = document.querySelector<HTMLButtonElement>(
      '[data-web-shell-unavailable-model][data-model-id="qwen-max"]',
    );
    act(() => disabled?.focus());
    const hint = document.querySelector(
      '[data-web-shell-unavailable-model-tooltip]',
    );
    expect(
      hint?.querySelector('[data-web-shell-unavailable-model-title]')
        ?.textContent,
    ).toBe('Qwen Max');
    expect(hint?.textContent).toContain('Need Pro');
  });

  it('mounts host tooltip content and keeps the picker open when a button is clicked', () => {
    const onSelectModel = vi.fn();
    const authorize = vi.fn();
    const mount: WebShellUnavailableModelTooltipMount = (container, info) => {
      const button = container.ownerDocument.createElement('button');
      button.type = 'button';
      button.textContent = `Authorize ${info.model.id}`;
      button.addEventListener('click', () => authorize(info.model.id));
      container.append(button);
      return {
        update() {},
        dispose() {
          container.replaceChildren();
        },
      };
    };
    const container = renderChatEditor({
      visibleToolbarActions: ['model'],
      currentModel: 'qwen-plus',
      availableModels: [{ id: 'qwen-plus', label: 'Qwen Plus' }],
      unavailableModels: [{ id: 'qwen-max', label: 'Qwen Max' }],
      mountUnavailableModelTooltip: mount,
      onSelectModel,
    });

    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-web-shell-model-button]')
        ?.click();
    });
    const disabled = document.querySelector<HTMLButtonElement>(
      '[data-web-shell-unavailable-model][data-model-id="qwen-max"]',
    );
    act(() => disabled?.focus());
    const authorizeButton = Array.from(
      document.querySelectorAll<HTMLButtonElement>(
        '[data-web-shell-unavailable-model-tooltip] button',
      ),
    ).find((button) => button.textContent === 'Authorize qwen-max');
    expect(authorizeButton).toBeDefined();
    act(() => authorizeButton?.click());
    expect(authorize).toHaveBeenCalledWith('qwen-max');
    expect(onSelectModel).not.toHaveBeenCalled();
    expect(
      document.querySelector('[data-web-shell-toolbar-popover]'),
    ).not.toBeNull();
  });

  it('keeps disabled models visible in search results', () => {
    const container = renderChatEditor({
      visibleToolbarActions: ['model'],
      currentModel: 'qwen-plus',
      availableModels: [
        ...extraModels,
        { id: 'qwen-plus', label: 'Qwen Plus' },
      ],
      unavailableModels: [{ id: 'qwen-max', label: 'Qwen Max' }],
    });

    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-web-shell-model-button]')
        ?.click();
    });
    const search = document.querySelector<HTMLInputElement>(
      '[data-web-shell-toolbar-popover] input[type="search"]',
    );
    expect(search).not.toBeNull();
    act(() => {
      const valueSetter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set;
      valueSetter?.call(search, 'Max');
      search!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(document.querySelector('[data-model-id="qwen-plus"]')).toBeNull();
    expect(
      document.querySelector(
        '[data-web-shell-unavailable-model][data-model-id="qwen-max"]',
      ),
    ).not.toBeNull();
  });

  it('switches between sibling toolbar popovers without dismissing the target', async () => {
    const container = renderChatEditor({
      visibleToolbarActions: ['approvalMode', 'model'],
      currentModel: 'qwen-plus',
      availableModels: [{ id: 'qwen-plus', label: 'Qwen Plus' }],
    });
    const modeButton = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-mode-button]',
    );
    const modelButton = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-model-button]',
    );

    act(() => modeButton?.click());
    expect(modeButton?.getAttribute('aria-expanded')).toBe('true');

    await act(async () => {
      modelButton?.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(modelButton?.getAttribute('aria-expanded')).toBe('true');
    expect(
      document.querySelector('[data-web-shell-model-picker]'),
    ).not.toBeNull();

    await act(async () => {
      modeButton?.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(modeButton?.getAttribute('aria-expanded')).toBe('true');
    expect(document.querySelector('[data-web-shell-model-picker]')).toBeNull();
  });

  it('localizes the approval-mode button accessible name', () => {
    const english = renderChatEditor({
      visibleToolbarActions: ['approvalMode'],
      language: 'en',
    });
    const chinese = renderChatEditor({
      visibleToolbarActions: ['approvalMode'],
      language: 'zh-CN',
    });

    expect(
      english
        .querySelector('[data-web-shell-mode-button]')
        ?.getAttribute('aria-label'),
    ).toBe('Approval mode');
    expect(
      chinese
        .querySelector('[data-web-shell-mode-button]')
        ?.getAttribute('aria-label'),
    ).toBe('审批模式');
  });
});

describe('ChatEditor model picker host content', () => {
  const modelA = { id: 'shared-model(openai)', label: 'Shared Model' };
  const modelB = { id: 'shared-model(anthropic)', label: 'Shared Model' };
  const scope = {
    sessionId: 'picker-session',
    workspaceCwd: '/picker-workspace',
    daemonBaseUrl: 'https://models.example/daemon/proxy',
  };

  function row(id: string) {
    const element = document.querySelector<HTMLButtonElement>(
      `[data-web-shell-toolbar-popover] [data-model-id="${id}"]`,
    );
    expect(element).not.toBeNull();
    return element!;
  }

  function open(container: HTMLDivElement) {
    act(() =>
      container
        .querySelector<HTMLButtonElement>('[data-web-shell-model-button]')!
        .click(),
    );
  }

  // A real coarse-pointer device matches both queries: the sheet's own query
  // and the raw pointer check the touch sizing is gated on. The file-level
  // afterEach never resets matchMedia, so every caller must restore.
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

  function filter(query: string) {
    const search = document.querySelector<HTMLInputElement>(
      '[data-web-shell-toolbar-popover] input[type="search"]',
    )!;
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(search, query);
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  function createRowMount() {
    const update = vi.fn<(context: WebShellModelPickerItemContext) => void>();
    const dispose = vi.fn();
    const mount = vi.fn<
      WebShellModelPickerMount<WebShellModelPickerItemContext>
    >((target, context) => {
      const draw = (next: WebShellModelPickerItemContext) => {
        target.textContent = `Custom ${next.model.id}`;
      };
      draw(context);
      return {
        update(next) {
          draw(next);
          update(next);
        },
        dispose,
      };
    });
    return { mount, update, dispose };
  }

  it('matches raw model ids and preserves the native row for an unmatched id', () => {
    const { mount } = createRowMount();
    const unmatched = vi.fn(() => null);
    const container = renderChatEditor({
      visibleToolbarActions: ['model'],
      currentModel: modelA.id,
      availableModels: [modelA, modelB],
      modelPickerScope: scope,
      customization: {
        modelPicker: {
          displayContentByModelId: {
            [modelA.id]: mount,
            [modelA.label]: unmatched,
            'not-in-catalog': unmatched,
          },
        },
      },
    });
    open(container);
    expect(row(modelA.id).textContent).toContain(`Custom ${modelA.id}`);
    expect(row(modelA.id).hasAttribute('title')).toBe(false);
    expect(row(modelA.id).getAttribute('aria-label')).toBe(modelA.label);
    expect(row(modelB.id).textContent).toBe(modelB.label);
    expect(row(modelB.id).title).toBe(modelB.label);
    expect(unmatched).not.toHaveBeenCalled();
    expect(
      document.querySelector('[data-model-id="not-in-catalog"]'),
    ).toBeNull();
    expect(mount).toHaveBeenCalledTimes(1);
    expect(mount.mock.calls[0]![1]).toMatchObject({
      ...scope,
      currentModelId: modelA.id,
      model: { id: modelA.id, label: modelA.label, disabled: false },
      isSelected: true,
    });
    expect(mount.mock.calls[0]![1].rowElement).toBe(row(modelA.id));
  });

  it('keeps custom unavailable rows disabled and gives their hover ownership to the host', () => {
    const { mount } = createRowMount();
    const originalTooltip = vi.fn(() => null);
    const onSelectModel = vi.fn();
    const container = renderChatEditor({
      visibleToolbarActions: ['model'],
      currentModel: modelA.id,
      availableModels: [modelA],
      unavailableModels: [{ ...modelB, tooltip: 'Subscription required' }],
      mountUnavailableModelTooltip: originalTooltip,
      onSelectModel,
      customization: {
        modelPicker: { displayContentByModelId: { [modelB.id]: mount } },
      },
    });
    open(container);
    const disabled = row(modelB.id);
    expect(disabled.getAttribute('aria-disabled')).toBe('true');
    expect(
      disabled.querySelector('[data-web-shell-unavailable-model-lock]'),
    ).not.toBeNull();
    expect(mount.mock.calls[0]![1]).toMatchObject({
      model: {
        id: modelB.id,
        disabled: true,
        tooltip: 'Subscription required',
      },
      isSelected: false,
    });
    act(() => {
      disabled.focus();
      disabled.click();
    });
    expect(onSelectModel).not.toHaveBeenCalled();
    expect(originalTooltip).not.toHaveBeenCalled();
    expect(
      document.querySelector('[data-web-shell-unavailable-model-tooltip]'),
    ).toBeNull();
  });

  it.each(['decline', 'throw'] as const)(
    'restores the original unavailable explanation when custom content %s',
    (result) => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const mount = vi.fn<
          WebShellModelPickerMount<WebShellModelPickerItemContext>
        >(() => {
          if (result === 'throw') throw new Error('Custom content failed');
          return null;
        });
        const container = renderChatEditor({
          visibleToolbarActions: ['model'],
          currentModel: modelA.id,
          availableModels: [modelA],
          unavailableModels: [{ ...modelB, tooltip: 'Subscription required' }],
          customization: {
            modelPicker: { displayContentByModelId: { [modelB.id]: mount } },
          },
        });
        open(container);
        act(() => row(modelB.id).focus());
        expect(row(modelB.id).textContent).toContain(modelB.label);
        expect(
          document.querySelector('[data-web-shell-unavailable-model-tooltip]')
            ?.textContent,
        ).toContain('Subscription required');
        expect(mount).toHaveBeenCalledTimes(1);
      } finally {
        error.mockRestore();
      }
    },
  );

  it('honors host native click cancellation and restores selection when content is removed', () => {
    const onSelectModel = vi.fn();
    const dispose = vi.fn();
    const mount: WebShellModelPickerMount<WebShellModelPickerItemContext> = (
      target,
      context,
    ) => {
      target.textContent = 'Host display';
      const cancelClick = (event: Event) => event.preventDefault();
      context.rowElement.addEventListener('click', cancelClick);
      return {
        update() {},
        dispose() {
          context.rowElement.removeEventListener('click', cancelClick);
          dispose();
        },
      };
    };
    const props: ChatEditorRenderProps = {
      visibleToolbarActions: ['model'],
      currentModel: modelA.id,
      availableModels: [modelA],
      onSelectModel,
      customization: {
        modelPicker: { displayContentByModelId: { [modelA.id]: mount } },
      },
    };
    const container = renderChatEditor(props);
    open(container);
    act(() => row(modelA.id).click());
    expect(onSelectModel).not.toHaveBeenCalled();
    rerenderChatEditor(container, { ...props, customization: {} });
    expect(dispose).toHaveBeenCalledTimes(1);
    act(() => row(modelA.id).click());
    expect(onSelectModel).toHaveBeenCalledWith(modelA.id);
  });

  it('updates a stable row factory for map and selection changes without remounting', () => {
    const { mount, update } = createRowMount();
    const props: ChatEditorRenderProps = {
      visibleToolbarActions: ['model'],
      currentModel: modelA.id,
      availableModels: [modelA, modelB],
      customization: {
        modelPicker: { displayContentByModelId: { [modelA.id]: mount } },
      },
    };
    const container = renderChatEditor(props);
    open(container);
    const originalRow = row(modelA.id);
    rerenderChatEditor(container, {
      ...props,
      currentModel: modelB.id,
      customization: {
        modelPicker: { displayContentByModelId: { [modelA.id]: mount } },
      },
    });
    expect(mount).toHaveBeenCalledTimes(1);
    expect(row(modelA.id)).toBe(originalRow);
    expect(update).toHaveBeenLastCalledWith(
      expect.objectContaining({
        currentModelId: modelB.id,
        isSelected: false,
      }),
    );
  });

  it('disposes filtered rows and mounts fresh content when they return or the picker reopens', () => {
    const first = { id: 'first-model', label: 'First Model' };
    const second = { id: 'second-model', label: 'Second Model' };
    const { mount, dispose } = createRowMount();
    const container = renderChatEditor({
      visibleToolbarActions: ['model'],
      currentModel: first.id,
      availableModels: [first, second, ...extraModels],
      customization: {
        modelPicker: { displayContentByModelId: { [first.id]: mount } },
      },
    });
    open(container);
    filter('Second');
    expect(document.querySelector('[data-model-id="first-model"]')).toBeNull();
    expect(row(second.id)).not.toBeNull();
    expect(dispose).toHaveBeenCalledTimes(1);
    filter('');
    expect(mount).toHaveBeenCalledTimes(2);
    open(container);
    expect(dispose).toHaveBeenCalledTimes(2);
    open(container);
    expect(mount).toHaveBeenCalledTimes(3);
  });

  it('disposes old header and row content when the composer scope changes', () => {
    const content = createRowMount();
    const headerDispose = vi.fn();
    const mountHeader = vi.fn<
      WebShellModelPickerMount<WebShellModelPickerContext>
    >(() => ({
      update() {},
      dispose: headerDispose,
    }));
    const props: ChatEditorRenderProps = {
      visibleToolbarActions: ['model'],
      currentModel: modelA.id,
      availableModels: [modelA],
      modelPickerScope: scope,
      customization: {
        modelPicker: {
          mountHeader,
          displayContentByModelId: { [modelA.id]: content.mount },
        },
      },
    };
    const container = renderChatEditor(props);
    open(container);
    rerenderChatEditor(container, {
      ...props,
      modelPickerScope: { ...scope, sessionId: 'next-session' },
    });
    expect(content.mount).toHaveBeenCalledTimes(2);
    expect(content.dispose).toHaveBeenCalledTimes(1);
    expect(mountHeader).toHaveBeenCalledTimes(2);
    expect(headerDispose).toHaveBeenCalledTimes(1);
    expect(mountHeader.mock.calls[1]![1].sessionId).toBe('next-session');
  });

  it('counts distinct unfiltered rows and clears a hidden query after a reload', () => {
    const eight: ChatEditorRenderProps = {
      visibleToolbarActions: ['model'],
      availableModels: [modelA, ...extraModels],
      unavailableModels: [modelA],
    };
    const nine = { ...eight, unavailableModels: [modelA, modelB] };
    const container = renderChatEditor(eight);
    open(container);
    const search = () =>
      document.querySelector<HTMLInputElement>('input[type="search"]');
    expect(search()).toBeNull();
    rerenderChatEditor(container, nine);
    filter('anthropic');
    expect(search()?.value).toBe('anthropic');
    expect(document.querySelectorAll('[data-model-id]')).toHaveLength(1);
    rerenderChatEditor(container, eight);
    expect(search()).toBeNull();
    expect(document.querySelectorAll('[data-model-id]')).toHaveLength(8);
    rerenderChatEditor(container, nine);
    expect(search()?.value).toBe('');
    expect(document.querySelectorAll('[data-model-id]')).toHaveLength(9);
  });

  it('mounts the header before model rows and follows only its composer selection', () => {
    const update = vi.fn<(context: WebShellModelPickerContext) => void>();
    const mountHeader = vi.fn<
      WebShellModelPickerMount<WebShellModelPickerContext>
    >((target) => {
      target.dataset.testid = 'custom-model-header';
      target.textContent = 'Model promotion';
      return { update, dispose() {} };
    });
    const props: ChatEditorRenderProps = {
      visibleToolbarActions: ['model'],
      currentModel: modelA.id,
      availableModels: [modelA, modelB],
      modelPickerScope: scope,
      reasoning: { enabled: true, effort: 'high', efforts: ['low', 'high'] },
      customization: { modelPicker: { mountHeader } },
    };
    const container = renderChatEditor(props);
    open(container);
    const header = document.querySelector(
      '[data-testid="custom-model-header"]',
    )!;
    expect(
      header.compareDocumentPosition(row(modelA.id)) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(mountHeader.mock.calls[0]![1]).toMatchObject({
      ...scope,
      currentModelId: modelA.id,
    });

    rerenderChatEditor(container, { ...props, currentModel: modelB.id });
    expect(mountHeader).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenLastCalledWith(
      expect.objectContaining({ currentModelId: modelB.id }),
    );
    act(() => row(modelA.id).focus());
    expect(update.mock.lastCall?.[0].currentModelId).toBe(modelB.id);
  });

  it('opens the model picker as a bottom sheet on coarse pointers', async () => {
    const restoreMedia = mockCoarsePointerMedia();
    try {
      const onSelectModel = vi.fn();
      const props: ChatEditorRenderProps = {
        visibleToolbarActions: ['model'],
        currentModel: modelA.id,
        availableModels: [modelA, modelB, ...extraModels],
        onSelectModel,
        reasoning: { enabled: true, effort: 'high', efforts: ['low', 'high'] },
      };
      const container = renderChatEditor(props);
      open(container);
      const sheet = document.querySelector('[data-web-shell-model-sheet]')!;
      expect(sheet).not.toBeNull();
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(sheet.contains(document.activeElement)).toBe(true);
      expect(document.activeElement).not.toBe(sheet.querySelector('input'));
      const controls = sheet.querySelector('[data-web-shell-model-reasoning]')!;
      expect(
        controls.querySelector('[data-web-shell-effort-range]'),
      ).not.toBeNull();
      expect(
        Array.from(controls.querySelectorAll('[data-web-shell-effort]')).map(
          (button) => button.getAttribute('data-web-shell-effort'),
        ),
      ).toEqual(['none', 'low', 'high']);
      const list = sheet.querySelector<HTMLElement>(
        '[data-web-shell-model-sheet-list]',
      )!;
      expect(list.contains(document.activeElement)).toBe(true);
      expect(
        list.compareDocumentPosition(controls) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(
        sheet.querySelector(`[data-model-id="${modelA.id}"]`),
      ).not.toBeNull();
      expect(
        sheet.querySelector(`[data-model-id="${modelB.id}"]`),
      ).not.toBeNull();

      const search = sheet.querySelector<HTMLInputElement>(
        'input[type="search"]',
      )!;
      act(() => {
        Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          'value',
        )!.set!.call(search, 'anthropic');
        search.dispatchEvent(new Event('input', { bubbles: true }));
      });
      expect(sheet.querySelector(`[data-model-id="${modelA.id}"]`)).toBeNull();
      expect(
        sheet.querySelector(`[data-model-id="${modelB.id}"]`),
      ).not.toBeNull();

      act(() =>
        sheet
          .querySelector<HTMLButtonElement>(`[data-model-id="${modelB.id}"]`)!
          .click(),
      );
      expect(onSelectModel).toHaveBeenCalledWith(modelB.id);
      expect(document.activeElement).toBe(
        sheet.querySelector('[data-web-shell-model-sheet-footer]'),
      );
      expect(
        document.querySelector('[data-web-shell-model-sheet]'),
      ).not.toBeNull();
      expect(sheet.querySelector('[data-web-shell-model-sheet-list]')).toBe(
        list,
      );
      rerenderChatEditor(container, { ...props, modelControlsDisabled: true });
      expect(
        document.querySelector('[data-web-shell-model-sheet]'),
      ).not.toBeNull();
      rerenderChatEditor(container, props);
      expect(search.value).toBe('');
      expect(sheet.querySelectorAll('[data-model-id]')).toHaveLength(9);
      expect(
        sheet.querySelector('[data-web-shell-model-reasoning]'),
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
      await vi.waitFor(() => {
        expect(document.activeElement).toBe(
          document.querySelector('[data-web-shell-model-button]'),
        );
      });
    } finally {
      restoreMedia();
    }
  });

  it('gives the sheet search field a touch height and a 16px floor', () => {
    const restoreMedia = mockCoarsePointerMedia();
    try {
      const container = renderChatEditor({
        visibleToolbarActions: ['model'],
        currentModel: modelA.id,
        availableModels: [modelA, modelB, ...extraModels],
      });
      open(container);
      const sheet = document.querySelector('[data-web-shell-model-sheet]')!;
      expect(sheet).not.toBeNull();
      const search = sheet.querySelector<HTMLInputElement>(
        'input[type="search"]',
      )!;
      expect(search).not.toBeNull();
      // Whole tokens, not substrings: 'md:h-11' contains 'h-11' but leaves
      // the phone at the primitive's h-8.
      const tokens = search.className.split(/\s+/);
      expect(tokens).toContain('h-11');
      // The shared Input shrinks to text-sm at md, which a landscape tablet
      // still matches; iOS zooms the page below 16px.
      expect(tokens).toContain('md:text-base');
      expect(search.getAttribute('autocapitalize')).toBe('off');
      expect(search.getAttribute('autocorrect')).toBe('off');
      expect(search.getAttribute('enterkeyhint')).toBe('search');
      expect(search.getAttribute('spellcheck')).toBe('false');
    } finally {
      restoreMedia();
    }
  });

  it('leaves the desktop popover search field at its default size', () => {
    const container = renderChatEditor({
      visibleToolbarActions: ['model'],
      currentModel: modelA.id,
      availableModels: [modelA, modelB, ...extraModels],
    });
    open(container);
    const search = document.querySelector<HTMLInputElement>(
      '[data-web-shell-toolbar-popover] input[type="search"]',
    )!;
    expect(search).not.toBeNull();
    const tokens = search.className.split(/\s+/);
    expect(tokens).not.toContain('h-11');
    expect(tokens).not.toContain('md:text-base');
    expect(search.getAttribute('enterkeyhint')).toBeNull();
  });

  it('keeps the compact field when the sheet stands in for a narrow desktop window', () => {
    // MODEL_SHEET_QUERY also matches (max-width: 639px), so a mouse-driven
    // narrow window gets the sheet without being a touch device.
    const restoreMedia = mockCoarsePointerMedia({ coarse: false });
    try {
      const container = renderChatEditor({
        visibleToolbarActions: ['model'],
        currentModel: modelA.id,
        availableModels: [modelA, modelB, ...extraModels],
      });
      open(container);
      const sheet = document.querySelector('[data-web-shell-model-sheet]')!;
      expect(sheet).not.toBeNull();
      const search = sheet.querySelector<HTMLInputElement>(
        'input[type="search"]',
      )!;
      const tokens = search.className.split(/\s+/);
      expect(tokens).not.toContain('h-11');
      expect(tokens).not.toContain('md:text-base');
      expect(search.getAttribute('enterkeyhint')).toBeNull();
      expect(search.getAttribute('spellcheck')).toBeNull();
    } finally {
      restoreMedia();
    }
  });

  it('opens the mode picker as a bottom sheet on coarse pointers and closes on selection', () => {
    const restoreMedia = mockCoarsePointerMedia();
    const onSelectMode = vi.fn();
    try {
      const container = renderChatEditor({
        visibleToolbarActions: ['approvalMode'],
        currentMode: 'default',
        availableModes: ['default', 'auto-edit'],
        onSelectMode,
      });
      act(() =>
        container
          .querySelector<HTMLButtonElement>('[data-web-shell-mode-button]')!
          .click(),
      );
      expect(document.querySelector('[data-web-shell-model-sheet]')).toBeNull();
      expect(
        document.querySelector('[data-web-shell-mode-popover]'),
      ).toBeNull();
      const modeSheet = document.querySelector('[data-web-shell-mode-sheet]');
      expect(modeSheet).not.toBeNull();
      const options = Array.from(
        modeSheet!.querySelectorAll<HTMLButtonElement>('button'),
      ).filter(
        (button) => !button.hasAttribute('data-web-shell-mode-sheet-done'),
      );
      expect(options.length).toBe(2);
      act(() => options[1]!.click());
      expect(onSelectMode).toHaveBeenCalledWith('auto-edit');
      expect(document.querySelector('[data-web-shell-mode-sheet]')).toBeNull();
    } finally {
      restoreMedia();
    }
  });

  it('keeps the bottom sheet open when interacting with host overlays', async () => {
    const restoreMedia = mockCoarsePointerMedia();
    try {
      const hostAction = vi.fn();
      const mountHeader = vi.fn<
        WebShellModelPickerMount<WebShellModelPickerContext>
      >((target, context) => {
        const button = document.createElement('button');
        button.textContent = 'Host overlay action';
        button.addEventListener('click', hostAction);
        context.overlayContainer.append(button);
        return { update() {}, dispose() {} };
      });
      const container = renderChatEditor({
        visibleToolbarActions: ['model'],
        currentModel: modelA.id,
        availableModels: [modelA, modelB],
        reasoning: { enabled: true, effort: 'high', efforts: ['low', 'high'] },
        customization: { modelPicker: { mountHeader } },
      });
      open(container);
      const overlayRoot = document.querySelector<HTMLElement>(
        '[data-web-shell-model-picker-overlays]',
      )!;
      expect(overlayRoot.style.pointerEvents).toBe('auto');
      const overlayButton =
        overlayRoot.querySelector<HTMLButtonElement>('button')!;
      expect(overlayButton).not.toBeNull();

      const escapeEvent = new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      });
      act(() => overlayButton.dispatchEvent(escapeEvent));
      expect(escapeEvent.defaultPrevented).toBe(true);
      expect(
        document.querySelector('[data-web-shell-model-sheet]'),
      ).not.toBeNull();

      act(() =>
        overlayButton.dispatchEvent(
          new MouseEvent('pointerdown', {
            bubbles: true,
            button: 0,
            cancelable: true,
          }),
        ),
      );
      act(() =>
        overlayButton.dispatchEvent(
          new MouseEvent('click', { bubbles: true, button: 0 }),
        ),
      );
      expect(hostAction).toHaveBeenCalledTimes(1);
      expect(
        document.querySelector('[data-web-shell-model-sheet]'),
      ).not.toBeNull();

      const sheet = document.querySelector<HTMLElement>(
        '[data-web-shell-model-sheet]',
      )!;
      act(() =>
        sheet.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Escape',
            bubbles: true,
            cancelable: true,
          }),
        ),
      );
      await vi.waitFor(() => {
        expect(
          document.querySelector('[data-web-shell-model-sheet]'),
        ).toBeNull();
      });

      act(() =>
        container
          .querySelector<HTMLButtonElement>('[data-web-shell-model-button]')!
          .click(),
      );
      const backdrop = document.querySelector<HTMLElement>(
        '[data-slot="drawer-overlay"]',
      )!;
      act(() => {
        backdrop.dispatchEvent(
          new MouseEvent('pointerdown', {
            bubbles: true,
            button: 0,
            cancelable: true,
          }),
        );
        backdrop.dispatchEvent(
          new MouseEvent('click', { bubbles: true, button: 0 }),
        );
      });
      await vi.waitFor(() => {
        expect(
          document.querySelector('[data-web-shell-model-sheet]'),
        ).toBeNull();
      });
    } finally {
      restoreMedia();
    }
  });
});

describe('ChatEditor slash command popovers', () => {
  it.each([
    { source: 'plugin-command', extensionName: undefined },
    { source: 'skill', extensionName: 'suite' },
  ])(
    'shows only the Skill name in the slash menu and highlights the Extension in the hover detail for $source',
    ({ source, extensionName }) => {
      const name = 'suite:rust:chat';
      composerCoreState.slashMenu = {
        kind: 'command',
        from: 0,
        to: 1,
        query: '',
        selectedIndex: 0,
        items: [
          {
            id: name,
            label: `/${name}`,
            apply: `/${name} `,
            detail: 'Chat',
            category: 'skill',
          },
        ],
      };
      renderChatEditor({
        commands: [{ name, description: 'Chat', source }],
        skills: [{ name, description: 'Chat', extensionName }],
      });
      const option = document.querySelector(
        '[data-web-shell-slash-menu] [role="option"]',
      );
      const commandLabel = option?.querySelector(`.${styles.slashCommand}`);
      expect(commandLabel?.textContent).toBe('/rust:chat');
      expect(option?.textContent).not.toContain('suite:');
      act(() =>
        option?.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })),
      );
      const detail = document.querySelector('[data-web-shell-slash-detail]');
      expect(detail?.firstElementChild?.children[0]?.textContent).toBe(
        'rust:chat',
      );
      const extensionRow = detail?.querySelector(
        `.${styles.slashDetailExtension}`,
      );
      expect(extensionRow).not.toBeNull();
      expect(extensionRow?.classList.contains(styles.slashDetailText)).toBe(
        false,
      );
      expect(
        extensionRow?.querySelector(`.${styles.slashDetailExtensionLabel}`)
          ?.textContent,
      ).toBe('Extension');
      expect(
        extensionRow?.querySelector(`.${styles.slashDetailExtensionName}`)
          ?.textContent,
      ).toBe('suite');
      expect(
        detail?.querySelector(`.${styles.slashDetailText}`)?.textContent,
      ).toBe('Chat');
    },
  );

  it('shows the hover detail for an Extension Skill without a description', () => {
    const name = 'suite:rust:chat';
    composerCoreState.slashMenu = {
      kind: 'command',
      from: 0,
      to: 1,
      query: '',
      selectedIndex: 0,
      items: [
        { id: name, label: `/${name}`, apply: `/${name} `, category: 'skill' },
      ],
    };
    renderChatEditor({
      commands: [{ name, description: '', source: 'skill' }],
      skills: [{ name, description: '', extensionName: 'suite' }],
    });
    const option = document.querySelector(
      '[data-web-shell-slash-menu] [role="option"]',
    );
    expect(option?.querySelector(`.${styles.slashCommand}`)?.textContent).toBe(
      '/rust:chat',
    );
    act(() =>
      option?.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })),
    );
    const detail = document.querySelector('[data-web-shell-slash-detail]');
    expect(
      detail?.querySelector(`.${styles.slashDetailCommand}`)?.textContent,
    ).toBe('rust:chat');
    expect(
      detail?.querySelector(`.${styles.slashDetailExtensionName}`)?.textContent,
    ).toBe('suite');
    expect(detail?.querySelector(`.${styles.slashDetailText}`)).toBeNull();
  });

  it('uses the host command label in details when a same-named Skill exists', () => {
    composerCoreState.slashMenu = {
      kind: 'command',
      from: 0,
      to: 1,
      query: '',
      selectedIndex: 0,
      items: [
        {
          id: 'account',
          label: 'Account',
          detail: 'Manage your account',
          apply: '/account ',
          category: 'custom',
        },
      ],
    };
    renderChatEditor({
      skills: [{ name: 'account', description: 'Account Skill' }],
    });

    const option = document.querySelector(
      '[data-web-shell-slash-menu] [role="option"]',
    );
    act(() =>
      option?.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })),
    );
    expect(
      document.querySelector(
        `[data-web-shell-slash-detail] .${styles.slashDetailCommand}`,
      )?.textContent,
    ).toBe('Account');
  });

  it('strips the Extension prefix in /skills subcommand rows while leaving other subcommands intact', () => {
    const name = 'suite:rust:chat';
    composerCoreState.slashMenu = {
      kind: 'subcommand',
      from: 0,
      to: 8,
      query: '',
      selectedIndex: 0,
      items: [
        {
          id: `/skills ${name}`,
          label: name,
          apply: `/skills ${name} `,
          detail: 'Chat',
          type: 'skill',
        },
        {
          id: name,
          label: name,
          apply: `/other ${name} `,
          detail: 'Plain subcommand',
        },
      ],
    };
    renderChatEditor({
      commands: [{ name, description: 'Chat', source: 'skill' }],
      skills: [{ name, description: 'Chat', extensionName: 'suite' }],
    });
    const options = document.querySelectorAll(
      '[data-web-shell-slash-menu] [role="option"]',
    );
    expect(
      options[0]?.querySelector(`.${styles.slashCommand}`)?.textContent,
    ).toBe('rust:chat');
    expect(
      options[1]?.querySelector(`.${styles.slashCommand}`)?.textContent,
    ).toBe(name);

    act(() =>
      options[0]?.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })),
    );
    const detail = document.querySelector('[data-web-shell-slash-detail]');
    expect(
      detail?.querySelector(`.${styles.slashDetailCommand}`)?.textContent,
    ).toBe('rust:chat');
    expect(
      detail?.querySelector(`.${styles.slashDetailExtensionName}`)?.textContent,
    ).toBe('suite');

    act(() =>
      options[1]?.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })),
    );
    expect(
      detail?.querySelector(`.${styles.slashDetailCommand}`)?.textContent,
    ).toBe(name);
    expect(detail?.querySelector(`.${styles.slashDetailExtension}`)).toBeNull();
  });

  it.each([true, false])(
    'preserves colon names without an Extension (Skill: %s)',
    (isSkill) => {
      const name = 'analysis:report';
      composerCoreState.slashMenu = {
        kind: 'command',
        from: 0,
        to: 1,
        query: '',
        selectedIndex: 0,
        items: [
          {
            id: name,
            label: `/${name}`,
            apply: `/${name} `,
            detail: 'Report',
            category: isSkill ? 'skill' : 'custom',
          },
        ],
      };
      renderChatEditor({
        commands: [
          {
            name,
            description: 'Report',
            source: isSkill ? 'skill-dir-command' : 'plugin-command',
          },
        ],
        skills: isSkill ? [{ name, description: 'Report' }] : [],
      });
      const option = document.querySelector(
        '[data-web-shell-slash-menu] [role="option"]',
      );
      expect(
        option?.querySelector(`.${styles.slashCommand}`)?.textContent,
      ).toBe(`/${name}`);
      act(() =>
        option?.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })),
      );
      const detail = document.querySelector('[data-web-shell-slash-detail]');
      expect(detail?.firstElementChild?.children[0]?.textContent).toBe(
        isSkill ? name : `/${name}`,
      );
      expect(
        detail?.querySelector(`.${styles.slashDetailExtension}`),
      ).toBeNull();
      expect(detail?.textContent).not.toContain('Extension');
    },
  );

  it('keeps Skill status messages out of populated local command menus', () => {
    composerCoreState.slashMenu = {
      kind: 'command',
      from: 0,
      to: 3,
      query: 'th',
      selectedIndex: 0,
      items: [{ id: 'theme', label: '/theme', apply: '/theme ' }],
    };
    const container = renderChatEditor({ skillsLoading: true });
    expect(
      document.querySelector('[data-web-shell-slash-menu]')?.textContent,
    ).toContain('/theme');
    expect(
      document.querySelector('[data-web-shell-slash-menu]')?.textContent,
    ).not.toContain('Loading skills...');
    rerenderChatEditor(container, { skillsLoadError: true });
    expect(
      document.querySelector('[data-web-shell-slash-menu]')?.textContent,
    ).not.toContain('Failed to load results');
  });

  it('requests Skills when slash suggestions open and shows loading and failure states', () => {
    const onSkillsOpenChange = vi.fn();
    const props = { onSkillsOpenChange, skillsLoading: true };
    const container = renderChatEditor(props);
    expect(onSkillsOpenChange).not.toHaveBeenCalledWith(true);
    composerCoreState.slashMenu = {
      kind: 'command',
      from: 0,
      to: 7,
      query: 'review',
      selectedIndex: 0,
      items: [],
    };
    rerenderChatEditor(container, props);
    expect(onSkillsOpenChange).toHaveBeenLastCalledWith(true);
    expect(
      document.querySelector('[data-web-shell-slash-menu]')?.textContent,
    ).toContain('Loading...');
    expect(
      document
        .querySelector('[data-web-shell-slash-menu]')
        ?.getAttribute('role'),
    ).toBeNull();
    rerenderChatEditor(container, {
      ...props,
      skillsLoading: false,
      skillsLoadError: true,
    });
    expect(
      document.querySelector('[data-web-shell-slash-menu]')?.textContent,
    ).toContain('Failed to load results');
    rerenderChatEditor(container, { onSkillsOpenChange, skillsLoaded: false });
    expect(
      document.querySelector('[data-web-shell-slash-menu] [role="status"]'),
    ).toBeNull();
    // A settled catalog renders no status row: the composed app closes an
    // empty panel via allowEmptySlashMenu, so a "no results" arm would only
    // ever flash for one frame.
    rerenderChatEditor(container, { onSkillsOpenChange, skillsLoaded: true });
    expect(
      document.querySelector('[data-web-shell-slash-menu] [role="status"]'),
    ).toBeNull();
    composerCoreState.slashMenu = null;
    rerenderChatEditor(container, props);
    expect(onSkillsOpenChange).toHaveBeenLastCalledWith(false);
  });

  it('uses shadcn popovers for the command panel and hover detail', () => {
    composerCoreState.slashMenu = {
      kind: 'command',
      from: 0,
      to: 1,
      query: '',
      selectedIndex: 0,
      items: [
        {
          id: 'help',
          label: '/help',
          apply: '/help',
          detail: 'Show available commands',
          section: 'Commands',
        },
        {
          id: 'history-collapse',
          label: '/history collapse-on-resume',
          apply: '/history collapse-on-resume',
          section: 'Commands',
        },
      ],
    };

    renderChatEditor({ visibleToolbarActions: [] });

    const panel = document.querySelector('[data-web-shell-slash-menu]');
    expect(panel?.getAttribute('data-slot')).toBe('popover-content');
    expect(
      panel
        ?.querySelectorAll('[role="option"]')[1]
        ?.hasAttribute('data-has-description'),
    ).toBe(false);

    const composingEscape = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
      isComposing: true,
    });
    act(() => document.body.dispatchEvent(composingEscape));
    expect(composingEscape.defaultPrevented).toBe(false);
    expect(document.querySelector('[data-web-shell-slash-menu]')).toBe(panel);

    const command = panel?.querySelector<HTMLButtonElement>('[role="option"]');
    act(() => {
      command?.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });

    const detail = document.querySelector('[data-web-shell-slash-detail]');
    expect(detail?.getAttribute('data-slot')).toBe('popover-content');
    expect(detail?.textContent).toContain('Show available commands');

    act(() => {
      detail?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    });
    expect(composerCoreState.closeSlashMenu).not.toHaveBeenCalled();
  });
});

describe('ChatEditor mobile composer actions', () => {
  function mobileComposer(value = ''): MobileComposerBackend {
    const backend = {
      textareaRef: createRef<HTMLTextAreaElement>(),
      expandedTextareaRef: createRef<HTMLTextAreaElement>(),
      value,
      onChange: vi.fn(),
      onBlur: vi.fn(),
      placeholder: 'Ask anything',
    };
    composerCoreState.mobileComposer = backend;
    return backend;
  }

  async function clickButton(label: string) {
    const button = Array.from(document.querySelectorAll('button')).find(
      (candidate) =>
        candidate.textContent === label ||
        candidate.getAttribute('aria-label') === label,
    );
    expect(button).toBeDefined();
    await act(async () => {
      button!.click();
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
  }

  it('keeps Send from blurring the mobile editor before its click', () => {
    const backend = mobileComposer('draft');
    composerCoreState.hasContent = true;
    const container = renderChatEditor({});
    act(() => backend.textareaRef.current!.focus());
    const send = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-composer-submit]',
    )!;
    const mouseDown = new MouseEvent('mousedown', {
      bubbles: true,
      cancelable: true,
    });

    act(() => {
      send.dispatchEvent(new Event('touchstart', { bubbles: true }));
      send.dispatchEvent(mouseDown);
    });

    expect(mouseDown.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(backend.textareaRef.current);
    expect(backend.onBlur).not.toHaveBeenCalled();
    act(() => send.click());
    expect(composerCoreState.submitText).toHaveBeenCalledOnce();
  });

  it('guards the mobile Stop touch-down the same way as Send', () => {
    mobileComposer('draft');
    composerCoreState.hasContent = true;
    const onCancel = vi.fn();
    const container = renderChatEditor({ isRunning: true, onCancel });
    const stop = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-composer-stop]',
    );
    expect(stop).not.toBeNull();
    const mouseDown = new MouseEvent('mousedown', {
      bubbles: true,
      cancelable: true,
    });

    act(() => {
      stop!.dispatchEvent(new Event('touchstart', { bubbles: true }));
      stop!.dispatchEvent(mouseDown);
    });

    expect(mouseDown.defaultPrevented).toBe(true);
    act(() => stop!.click());
    expect(onCancel).toHaveBeenCalledOnce();
  });

  it('leaves the desktop Send mousedown unprevented so outside clicks still close', () => {
    composerCoreState.hasContent = true;
    const container = renderChatEditor({});
    const send = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-composer-submit]',
    )!;
    const mouseDown = new MouseEvent('mousedown', {
      bubbles: true,
      cancelable: true,
    });

    act(() => {
      send.dispatchEvent(mouseDown);
    });

    // The history-search panel closes on an unprevented window `mousedown`;
    // preventing a desktop click on Send would leave the panel open over the
    // just-cleared editor and restore the sent draft on the next click.
    expect(mouseDown.defaultPrevented).toBe(false);
  });

  it('leaves a mouse click on Send unprevented while the mobile backend is active', () => {
    mobileComposer('draft');
    composerCoreState.hasContent = true;
    const container = renderChatEditor({});
    const send = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-composer-submit]',
    )!;
    const mouseDown = new MouseEvent('mousedown', {
      bubbles: true,
      cancelable: true,
    });

    // The guard keys on the pointer, not `core.mobileComposer`: a mouse press
    // must reach the history-search panel's window `mousedown` outside handler
    // unprevented, or that panel survives over the just-sent draft.
    act(() => {
      send.dispatchEvent(mouseDown);
    });

    expect(mouseDown.defaultPrevented).toBe(false);
  });

  it('clears the touch flag when the press starts from a real mouse pointer', () => {
    mobileComposer('draft');
    composerCoreState.hasContent = true;
    const container = renderChatEditor({});
    const send = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-composer-submit]',
    )!;
    const pointerDown = new MouseEvent('pointerdown', { bubbles: true });
    Object.defineProperty(pointerDown, 'pointerType', { value: 'mouse' });
    const mouseDown = new MouseEvent('mousedown', {
      bubbles: true,
      cancelable: true,
    });

    // A hybrid device sends `pointerdown` for the mouse press that follows a
    // touch press; that writer is the only one clearing the flag, so without
    // it this `mousedown` stays prevented and the history-search outside
    // handler bails, leaving the panel over the sent draft.
    act(() => {
      send.dispatchEvent(new Event('touchstart', { bubbles: true }));
      send.dispatchEvent(pointerDown);
      send.dispatchEvent(mouseDown);
    });

    expect(mouseDown.defaultPrevented).toBe(false);
  });

  it('marks a touch pointer press as touch so its mousedown stays prevented', () => {
    mobileComposer('draft');
    composerCoreState.hasContent = true;
    const container = renderChatEditor({});
    const send = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-composer-submit]',
    )!;
    const pointerDown = new MouseEvent('pointerdown', { bubbles: true });
    Object.defineProperty(pointerDown, 'pointerType', { value: 'touch' });
    const mouseDown = new MouseEvent('mousedown', {
      bubbles: true,
      cancelable: true,
    });

    act(() => {
      send.dispatchEvent(pointerDown);
      send.dispatchEvent(mouseDown);
    });

    expect(mouseDown.defaultPrevented).toBe(true);
  });

  it('opens history from the add drawer without simulated keyboard keys', async () => {
    mobileComposer();
    renderChatEditor({ visibleToolbarActions: ['addMenu'] });
    await clickButton('Add to message');
    expect(
      document.querySelector('[data-web-shell-mobile-add-menu]'),
    ).not.toBeNull();
    expect(document.querySelector('[aria-label="more actions"]')).toBeNull();
    expect(
      Array.from(document.querySelectorAll('button')).some((button) =>
        ['Tab', 'Esc', '←', '→'].includes(button.textContent ?? ''),
      ),
    ).toBe(false);
    const drawer = document.querySelector('[data-web-shell-mobile-add-menu]')!;
    const historyRow = Array.from(drawer.querySelectorAll('button')).find(
      (button) => button.textContent === 'Input history',
    )!;
    await act(async () => {
      historyRow.click();
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(composerCoreState.openHistorySearch).toHaveBeenCalledOnce();
  });

  it('keeps Input history one tap away when the add menu owns the toolbar', async () => {
    mobileComposer();
    const container = renderChatEditor({ visibleToolbarActions: ['addMenu'] });
    const history = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-mobile-history]',
    )!;
    expect(history.getAttribute('aria-label')).toBe('Input history');
    expect(
      history.closest('[data-web-shell-mobile-editing-keys]'),
    ).not.toBeNull();
    await act(async () => {
      history.click();
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(composerCoreState.openHistorySearch).toHaveBeenCalledOnce();
    expect(
      document.querySelector('[data-web-shell-mobile-add-menu]'),
    ).toBeNull();
  });

  it('renders one Input history control, not a toolbar copy, without the add menu', () => {
    mobileComposer();
    const container = renderChatEditor({ visibleToolbarActions: [] });
    const controls = container.querySelectorAll(
      'button[aria-label="Input history"]',
    );
    expect(controls).toHaveLength(1);
    expect(
      controls[0]!.closest('[data-web-shell-mobile-editing-keys]'),
    ).not.toBeNull();
  });

  it('hides the mobile Shell entry for Managed while retaining the ordinary default', () => {
    mobileComposer();
    const container = renderChatEditor({
      visibleToolbarActions: [],
      shellModeEnabled: false,
    });
    expect(
      container.querySelector('[data-web-shell-mobile-editing-actions]'),
    ).not.toBeNull();
    const shellButton = () =>
      container.querySelector<HTMLButtonElement>(
        'button[aria-label="Run command"]',
      );
    expect(shellButton()).toBeNull();
    rerenderChatEditor(container, { visibleToolbarActions: [] });
    expect(shellButton()).not.toBeNull();
    expect(
      shellButton()!.closest('[data-web-shell-mobile-editing-actions]'),
    ).toBe(null);
  });

  it('returns focus to the composer after entering Shell from the drawer', async () => {
    mobileComposer('draft');
    renderChatEditor({ visibleToolbarActions: ['addMenu'] });
    await clickButton('Add to message');
    composerCoreState.focus.mockClear();
    await clickButton('Run command');
    expect(composerCoreState.toggleShellMode).toHaveBeenCalledOnce();
    expect(composerCoreState.focus).toHaveBeenCalledOnce();
    expect(
      document.querySelector('[data-web-shell-mobile-add-menu]'),
    ).toBeNull();
  });

  it('renders mobile slash menu with stacked layout, accepts on click across iOS touch-blur, and closes on expand/hide/add', async () => {
    const backend = mobileComposer('/ver');
    composerCoreState.slashMenu = {
      kind: 'command',
      query: 'ver',
      from: 0,
      to: 4,
      selectedIndex: 0,
      items: [
        {
          id: 'verify-pr',
          label: '/verify-pr',
          apply: '/verify-pr ',
          type: 'skill',
          category: 'skill',
          section: 'Skills',
          detail: 'Verify a pull request',
        },
      ],
    };
    const container = renderChatEditor({
      visibleToolbarActions: ['addMenu'],
      skills: [{ name: 'verify-pr', description: 'Verify a pull request' }],
    });

    const panel = document.querySelector<HTMLElement>(
      '[data-web-shell-slash-menu]',
    );
    expect(panel).not.toBeNull();
    expect(panel?.hasAttribute('data-web-shell-mobile-slash-menu')).toBe(true);
    expect(panel?.hasAttribute('data-web-shell-compact-overlay')).toBe(true);

    const option = panel!.querySelector<HTMLButtonElement>('[role="option"]')!;
    expect(option.textContent).toContain('/verify-pr');

    // Touch hover must not spawn desktop detail popovers on mobile.
    act(() => {
      option.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
    expect(document.querySelector('[data-web-shell-slash-detail]')).toBeNull();

    // Simulate iOS tap: touchstart -> touchend -> textarea blur(relatedTarget: null) -> mousedown -> click.
    const textarea = container.querySelector<HTMLTextAreaElement>(
      '[data-web-shell-composer-editor]',
    )!;
    act(() => {
      option.dispatchEvent(new Event('touchstart', { bubbles: true }));
      option.dispatchEvent(new Event('touchend', { bubbles: true }));
    });
    act(() => {
      textarea.dispatchEvent(
        new FocusEvent('focusout', { bubbles: true, relatedTarget: null }),
      );
    });
    expect(backend.onBlur).toHaveBeenCalledWith(expect.anything(), {
      keepSlashMenu: true,
    });

    // mousedown preserves focus without prematurely accepting before click.
    const mouseDown = new MouseEvent('mousedown', {
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      option.dispatchEvent(mouseDown);
    });
    expect(mouseDown.defaultPrevented).toBe(true);
    expect(composerCoreState.acceptSlashCompletion).not.toHaveBeenCalled();

    act(() => {
      option.click();
    });
    expect(composerCoreState.acceptSlashCompletion).toHaveBeenCalledWith(
      0,
      true,
    );

    // Hiding the keyboard closes an open slash menu even right after panel
    // touch. On device the editing-keys row is covered by the panel while the
    // menu is open (the e2e pins that geometry); these clicks exercise the
    // shared handlers, which the expanded dialog also uses.
    act(() => {
      textarea.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    });
    act(() => {
      option.dispatchEvent(new Event('touchstart', { bubbles: true }));
      option.dispatchEvent(new Event('touchend', { bubbles: true }));
    });
    composerCoreState.closeSlashMenu.mockClear();
    composerCoreState.closeAtMenu.mockClear();
    await clickButton('Hide keyboard');
    expect(composerCoreState.closeSlashMenu).toHaveBeenCalled();
    expect(composerCoreState.closeAtMenu).toHaveBeenCalled();

    // Expanding the mobile editor or opening AddMenu closes an open slash menu.
    composerCoreState.closeSlashMenu.mockClear();
    composerCoreState.closeAtMenu.mockClear();
    await clickButton('Expand editor');
    expect(composerCoreState.closeSlashMenu).toHaveBeenCalled();
    expect(composerCoreState.closeAtMenu).toHaveBeenCalled();
    await clickButton('Done');

    composerCoreState.closeSlashMenu.mockClear();
    composerCoreState.closeAtMenu.mockClear();
    await clickButton('Add to message');
    expect(composerCoreState.closeSlashMenu).toHaveBeenCalled();
    expect(composerCoreState.closeAtMenu).toHaveBeenCalled();
  });

  it('caps mobile slash panel max-height to visible room above composer using visualViewport', () => {
    mobileComposer('/');
    composerCoreState.slashMenu = {
      kind: 'command',
      query: '',
      from: 0,
      to: 1,
      selectedIndex: 0,
      items: [
        {
          id: 'verify-pr',
          label: '/verify-pr',
          apply: '/verify-pr ',
          type: 'skill',
          category: 'skill',
          section: 'Skills',
          detail: 'Verify a pull request',
        },
      ],
    };

    const listeners = new Map<string, Set<EventListener>>();
    const fakeVisualViewport = {
      height: 400,
      offsetTop: 300,
      addEventListener: (type: string, fn: EventListener) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: EventListener) => {
        listeners.get(type)?.delete(fn);
      },
    };
    const originalVisualViewport = Object.getOwnPropertyDescriptor(
      window,
      'visualViewport',
    );
    const originalGetBoundingClientRect =
      HTMLElement.prototype.getBoundingClientRect;
    Object.defineProperty(window, 'visualViewport', {
      configurable: true,
      value: fakeVisualViewport,
    });
    HTMLElement.prototype.getBoundingClientRect = function () {
      if (this.hasAttribute('data-web-shell-composer-surface')) {
        return {
          top: 600,
          bottom: 680,
          left: 12,
          right: 378,
          width: 366,
          height: 80,
          x: 12,
          y: 600,
          toJSON: () => ({}),
        };
      }
      return originalGetBoundingClientRect.call(this);
    };

    try {
      renderChatEditor({ visibleToolbarActions: ['addMenu'] });
      const panelInner = document.querySelector<HTMLElement>(
        '[data-web-shell-slash-menu] > div',
      );
      expect(
        panelInner?.style.getPropertyValue('--slash-panel-viewport-max-height'),
      ).toBe('296px');

      fakeVisualViewport.offsetTop = 360;
      act(() => {
        for (const fn of listeners.get('resize') ?? []) {
          fn(new Event('resize'));
        }
      });
      expect(
        panelInner?.style.getPropertyValue('--slash-panel-viewport-max-height'),
      ).toBe('236px');

      // The panel covers the editing-keys row between the composer's top
      // edge and the textarea, so the cap grows by that overlap (640-600-4)
      // instead of stopping at the composer's top edge.
      HTMLElement.prototype.getBoundingClientRect = function () {
        if (this.hasAttribute('data-web-shell-composer-surface')) {
          return {
            top: 600,
            bottom: 680,
            left: 12,
            right: 378,
            width: 366,
            height: 80,
            x: 12,
            y: 600,
            toJSON: () => ({}),
          };
        }
        if (this.matches('textarea[data-web-shell-composer-editor]')) {
          return {
            top: 640,
            bottom: 684,
            left: 12,
            right: 378,
            width: 366,
            height: 44,
            x: 12,
            y: 640,
            toJSON: () => ({}),
          };
        }
        return originalGetBoundingClientRect.call(this);
      };
      fakeVisualViewport.offsetTop = 300;
      act(() => {
        for (const fn of listeners.get('resize') ?? []) {
          fn(new Event('resize'));
        }
      });
      expect(
        panelInner?.style.getPropertyValue('--slash-panel-viewport-max-height'),
      ).toBe('332px');

      // The span covers whatever chrome sits above the input, not just the
      // editing keys: a follow-up chips row between them (textarea top 680)
      // grows the overlap to 76 and the cap with it.
      HTMLElement.prototype.getBoundingClientRect = function () {
        if (this.hasAttribute('data-web-shell-composer-surface')) {
          return {
            top: 600,
            bottom: 680,
            left: 12,
            right: 378,
            width: 366,
            height: 80,
            x: 12,
            y: 600,
            toJSON: () => ({}),
          };
        }
        if (this.matches('textarea[data-web-shell-composer-editor]')) {
          return {
            top: 680,
            bottom: 724,
            left: 12,
            right: 378,
            width: 366,
            height: 44,
            x: 12,
            y: 680,
            toJSON: () => ({}),
          };
        }
        return originalGetBoundingClientRect.call(this);
      };
      act(() => {
        for (const fn of listeners.get('resize') ?? []) {
          fn(new Event('resize'));
        }
      });
      expect(
        panelInner?.style.getPropertyValue('--slash-panel-viewport-max-height'),
      ).toBe('372px');
    } finally {
      HTMLElement.prototype.getBoundingClientRect =
        originalGetBoundingClientRect;
      if (originalVisualViewport) {
        Object.defineProperty(window, 'visualViewport', originalVisualViewport);
      } else {
        Reflect.deleteProperty(window, 'visualViewport');
      }
    }
  });

  it('prevents mousedown default on the remaining migrated buttons', async () => {
    mobileComposer('draft');
    renderChatEditor({ visibleToolbarActions: [] });

    expect(
      document
        .querySelector('[data-web-shell-mobile-editing-actions]')!
        .querySelectorAll('button'),
    ).toHaveLength(8);
    const insertAtButton = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Insert @"]',
    )!;
    const historyButton = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Input history"]',
    )!;
    const shellButton = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Run command"]',
    )!;
    expect(
      historyButton.closest('[data-web-shell-mobile-editing-actions]'),
    ).not.toBeNull();
    expect(
      shellButton.closest('[data-web-shell-mobile-editing-actions]'),
    ).toBeNull();

    const expectMousedownPrevented = (button: HTMLButtonElement) => {
      const pointerDown = new Event('pointerdown', {
        bubbles: true,
        cancelable: true,
      });
      button.dispatchEvent(pointerDown);
      expect(pointerDown.defaultPrevented).toBe(false);
      const mouseDown = new MouseEvent('mousedown', {
        bubbles: true,
        cancelable: true,
      });
      button.dispatchEvent(mouseDown);
      expect(mouseDown.defaultPrevented).toBe(true);
    };

    expectMousedownPrevented(insertAtButton);
    expectMousedownPrevented(historyButton);
    expectMousedownPrevented(shellButton);

    await clickButton('Expand editor');
    expectMousedownPrevented(
      document.querySelector<HTMLButtonElement>(
        '[data-web-shell-expanded-editor] [aria-label="Hide keyboard"]',
      )!,
    );
  });

  it('disables the editing row actions when the composer is disabled', () => {
    mobileComposer('draft');
    const container = renderChatEditor({ disabled: true });
    for (const label of ['Input history', 'Expand editor']) {
      const button = container.querySelector<HTMLButtonElement>(
        `[aria-label="${label}"]`,
      )!;
      expect(button.disabled).toBe(true);
      act(() => button.click());
    }
    expect(composerCoreState.openHistorySearch).not.toHaveBeenCalled();
  });

  it.each([['approvalMode', 'model'], ['commands']] as const)(
    'preserves shell and history without add opt-in: %j',
    async (...actions) => {
      mobileComposer();
      renderChatEditor({ visibleToolbarActions: actions });
      await clickButton('Input history');
      await clickButton('Run command');
      expect(composerCoreState.openHistorySearch).toHaveBeenCalledOnce();
      expect(composerCoreState.toggleShellMode).toHaveBeenCalledOnce();
      expect(
        document.querySelector('[aria-label="Add to message"]'),
      ).toBeNull();
    },
  );

  it('opens commands-only without exposing attachments and hides it in shell mode', async () => {
    mobileComposer();
    const props: ChatEditorRenderProps = {
      visibleToolbarActions: ['commands'],
      commands: [{ name: 'goal', description: 'Set a goal' }],
    };
    const container = renderChatEditor(props);
    await clickButton('All commands');
    const drawer = document.querySelector('[data-web-shell-mobile-add-menu]')!;
    expect(drawer.textContent).toContain('/goal');
    expect(drawer.textContent).not.toContain('Photos');
    await clickButton('close');
    composerCoreState.shellMode = true;
    rerenderChatEditor(container, props);
    expect(
      document.querySelector('[data-testid="composer-add-menu-trigger"]'),
    ).toBeNull();
  });

  it('cannot submit a disabled draft or exit shell', async () => {
    mobileComposer('draft');
    composerCoreState.hasContent = true;
    composerCoreState.shellMode = true;
    const container = renderChatEditor({ disabled: true });
    expect(
      container.querySelector<HTMLButtonElement>(
        '[data-web-shell-composer-submit]',
      )!.disabled,
    ).toBe(true);
    await clickButton('Exit shell mode');
    expect(composerCoreState.toggleShellMode).not.toHaveBeenCalled();
  });

  it('stops with an empty draft and from the expanded editor without submitting', async () => {
    mobileComposer();
    const onCancel = vi.fn();
    const container = renderChatEditor({ isRunning: true, onCancel });
    expect(
      container.querySelector('[data-web-shell-composer-stop]'),
    ).toBeNull();
    await clickButton('Stop');
    expect(onCancel).toHaveBeenCalledOnce();
    expect(composerCoreState.submitText).not.toHaveBeenCalled();
    await clickButton('Expand editor');
    const stop = [
      ...document.querySelectorAll<HTMLButtonElement>(
        '[data-web-shell-expanded-editor] button',
      ),
    ].find((b) => b.textContent === 'Stop')!;
    act(() => stop.click());
    expect(onCancel).toHaveBeenCalledTimes(2);
    expect(composerCoreState.submitText).not.toHaveBeenCalled();

    // The expanded Stop must survive submit finalization too — while the
    // modal is open it is the only reachable stop control.
    composerCoreState.submitPreparing = true;
    rerenderChatEditor(container, { isRunning: true, onCancel });
    const stopDuringFlush = [
      ...document.querySelectorAll<HTMLButtonElement>(
        '[data-web-shell-expanded-editor] button',
      ),
    ].find((b) => b.textContent === 'Stop')!;
    expect(stopDuringFlush.disabled).toBe(false);
    act(() => stopDuringFlush.click());
    expect(onCancel).toHaveBeenCalledTimes(3);
    expect(composerCoreState.submitText).not.toHaveBeenCalled();
  });

  it.each([
    { tokenCount: 10, contextWindow: 100 },
    { contextUsageAlwaysVisible: true },
  ])('retains the requested context control on mobile: %j', (props) => {
    mobileComposer();
    const container = renderChatEditor({
      ...props,
      visibleToolbarActions: ['contextUsage'],
    });
    expect(
      container.querySelector('[data-web-shell-context-usage]'),
    ).not.toBeNull();
  });

  it('keeps the service-owned Git control once in the mobile context row', () => {
    mobileComposer();
    const container = renderChatEditor({
      contextChipPlacement: 'below',
      gitContextControl: <button type="button">Managed worktree</button>,
      visibleToolbarActions: [],
    });
    const row = container.querySelector('[class*="mobileContextRow"]')!;
    expect(row.textContent).toContain('Managed worktree');
    expect(
      [...container.querySelectorAll('button')].filter(
        (button) => button.textContent === 'Managed worktree',
      ),
    ).toHaveLength(1);
    expect(
      container.querySelector('[data-web-shell-composer-context-row]'),
    ).toBeNull();
  });

  it.each([{ sessionId: 'b' }, { atWorkspaceCwd: '/b' }, { disabled: true }])(
    'closes expanded editing only when its owner changes: %j',
    async (change) => {
      const backend = mobileComposer('draft');
      const props = { sessionId: 'a', atWorkspaceCwd: '/a' };
      const container = renderChatEditor(props);
      await clickButton('Expand editor');
      rerenderChatEditor(container, { ...props, currentModel: 'another' });
      expect(
        document.querySelector('[data-web-shell-expanded-editor]'),
      ).not.toBeNull();
      const expanded = document.querySelector<HTMLTextAreaElement>(
        '[data-web-shell-expanded-editor] textarea',
      )!;
      expect(expanded.getAttribute('aria-label')).toBe('Ask anything');
      expect(expanded.placeholder).toBe('Ask anything');
      expect(expanded.getAttribute('autocapitalize')).toBe('off');
      expect(expanded.getAttribute('autocorrect')).toBe('off');
      expect(expanded.getAttribute('spellcheck')).toBe('false');
      await act(async () => {
        rerenderChatEditor(container, { ...props, ...change });
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 50));
      });
      expect(
        document.querySelector('[data-web-shell-expanded-editor]'),
      ).toBeNull();
      expect(document.activeElement).not.toBe(document.body);
      if ('disabled' in change)
        expect(document.activeElement).not.toBe(backend.textareaRef.current);
    },
  );

  it('does not steal focus from the next dialog when expanded editing becomes disabled', async () => {
    mobileComposer('draft');
    const container = renderChatEditor({});
    await clickButton('Expand editor');
    const approval = document.createElement('button');
    document.body.append(approval);
    try {
      await act(async () => rerenderChatEditor(container, { disabled: true }));
      approval.focus();
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
      expect(document.activeElement).toBe(approval);
    } finally {
      approval.remove();
    }
  });

  it('keeps Hide keyboard in sync with focus across session changes and allows clicks to bubble', async () => {
    const backend = mobileComposer('draft');
    const container = renderChatEditor({ sessionId: 'a' });
    act(() => backend.textareaRef.current!.focus());
    rerenderChatEditor(container, { sessionId: 'b' });
    expect(
      document.querySelector('[aria-label="Hide keyboard"]'),
    ).not.toBeNull();
    const onClick = vi.fn();
    document.addEventListener('click', onClick);
    try {
      await clickButton('Hide keyboard');
      expect(onClick).toHaveBeenCalledOnce();
      expect(document.activeElement).not.toBe(backend.textareaRef.current);
    } finally {
      document.removeEventListener('click', onClick);
    }
  });

  it('reuses the keyboard slot for Hide input when blurred, stays enabled when disabled, and closes open composer overlays without refocusing', async () => {
    const backend = mobileComposer('draft');
    const onCollapseComposer = vi.fn();
    const container = renderChatEditor({
      sessionId: 'a',
      onCollapseComposer,
      disabled: true,
    });

    // Blurred + callback provided -> the slot renders enabled Hide input button
    // even while the composer itself is disabled.
    const collapseButton = () =>
      container.querySelector<HTMLButtonElement>(
        '[data-web-shell-mobile-collapse-composer]',
      );
    expect(collapseButton()).not.toBeNull();
    expect(collapseButton()!.getAttribute('aria-label')).toBe('Hide input');
    expect(collapseButton()!.disabled).toBe(false);
    expect(
      container.querySelector(
        '[data-web-shell-mobile-editing-actions] [aria-label="Hide keyboard"]',
      ),
    ).toBeNull();
    expect(
      container.querySelectorAll('[data-web-shell-mobile-editing-keys] button')
        .length,
    ).toBe(8);

    // Focused -> the slot switches to Hide keyboard; blurring returns Hide input
    // as a distinct DOM node (separate React keys prevent click-through).
    rerenderChatEditor(container, {
      sessionId: 'a',
      onCollapseComposer,
      disabled: false,
    });
    act(() => backend.textareaRef.current!.focus());
    expect(collapseButton()).toBeNull();
    const hideKeyboardButton = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-mobile-editing-actions] [aria-label="Hide keyboard"]',
    );
    expect(hideKeyboardButton).not.toBeNull();
    await clickButton('Hide keyboard');
    expect(document.activeElement).not.toBe(backend.textareaRef.current);
    expect(collapseButton()).not.toBeNull();
    expect(collapseButton()).not.toBe(hideKeyboardButton);

    // Open history search, then collapse: overlays must close without pulling
    // focus back to the textarea.
    composerCoreState.searchMode = true;
    rerenderChatEditor(container, {
      sessionId: 'a',
      onCollapseComposer,
      disabled: false,
    });
    expect(
      container.querySelector('[data-web-shell-composer-history-search]'),
    ).not.toBeNull();
    composerCoreState.focus.mockClear();
    composerCoreState.closeSlashMenu.mockClear();
    composerCoreState.closeAtMenu.mockClear();
    composerCoreState.closeSearch.mockClear();
    act(() => {
      collapseButton()!.click();
    });
    expect(onCollapseComposer).toHaveBeenCalledOnce();
    expect(composerCoreState.closeSlashMenu).toHaveBeenCalled();
    expect(composerCoreState.closeAtMenu).toHaveBeenCalled();
    expect(composerCoreState.closeSearch).toHaveBeenCalledWith(true, false);
    expect(composerCoreState.focus).not.toHaveBeenCalled();
    expect(document.activeElement).not.toBe(backend.textareaRef.current);
    composerCoreState.searchMode = false;

    // When searchMode is false, collapsing must NOT call closeSearch (which
    // would overwrite the live draft with a stale search snapshot).
    rerenderChatEditor(container, {
      sessionId: 'a',
      onCollapseComposer,
      disabled: false,
    });
    onCollapseComposer.mockClear();
    composerCoreState.closeSearch.mockClear();
    act(() => {
      collapseButton()!.click();
    });
    expect(onCollapseComposer).toHaveBeenCalledOnce();
    expect(composerCoreState.closeSearch).not.toHaveBeenCalled();

    // Without onCollapseComposer, the blurred slot reverts to the hidden
    // Hide keyboard placeholder.
    rerenderChatEditor(container, {
      sessionId: 'a',
      onCollapseComposer: undefined,
      disabled: false,
    });
    expect(collapseButton()).toBeNull();
    const placeholder = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-mobile-editing-actions] [aria-label="Hide keyboard"]',
    );
    expect(placeholder).not.toBeNull();
    expect(placeholder!.disabled).toBe(true);
    expect(placeholder!.getAttribute('aria-hidden')).toBe('true');
  });

  function historyPanelFit(container: HTMLElement) {
    const panel = container.querySelector<HTMLElement>(
      '[data-web-shell-composer-history-search]',
    )!.parentElement!.parentElement!;
    return {
      room: panel.style.getPropertyValue('--chat-editor-search-room'),
      shift: panel.style.getPropertyValue('--chat-editor-search-shift'),
    };
  }

  // Only the composer surface and hidden-overflow ancestors get a real top, so
  // measuring any other node changes the result.
  function mockComposerGeometry(geometry: {
    composerTop: number;
    clipTop: number;
  }) {
    return vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        if (this.matches('[data-web-shell-composer-surface]')) {
          return { top: geometry.composerTop } as DOMRect;
        }
        return {
          top: this.style.overflowY === 'hidden' ? geometry.clipTop : -1000,
        } as DOMRect;
      });
  }

  type CapturedResizeObserver = {
    callback: ResizeObserverCallback;
    targets: Set<Element>;
  };

  // The harness ResizeObserver stub never fires, so re-measure paths wired
  // through observe() are only reachable when the test invokes the callback.
  function captureResizeObservers(): {
    observers: CapturedResizeObserver[];
    restore: () => void;
  } {
    const observers: CapturedResizeObserver[] = [];
    const original = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      private readonly captured: CapturedResizeObserver;
      constructor(callback: ResizeObserverCallback) {
        this.captured = { callback, targets: new Set() };
        observers.push(this.captured);
      }
      observe(target: Element) {
        this.captured.targets.add(target);
      }
      unobserve(target: Element) {
        this.captured.targets.delete(target);
      }
      disconnect() {
        this.captured.targets.clear();
      }
    } as typeof ResizeObserver;
    return {
      observers,
      restore: () => {
        globalThis.ResizeObserver = original;
      },
    };
  }

  function fireResize(
    observers: readonly CapturedResizeObserver[],
    target: Element,
  ): void {
    for (const observer of observers) {
      if (observer.targets.has(target)) {
        observer.callback([], {} as ResizeObserver);
      }
    }
  }

  it('limits the history panel to the room above the composer', () => {
    mobileComposer('draft');
    composerCoreState.searchMode = true;
    const rect = mockComposerGeometry({ composerTop: 182, clipTop: 0 });
    try {
      const container = renderChatEditor({});
      expect(historyPanelFit(container)).toEqual({
        room: '174px',
        shift: '0px',
      });
    } finally {
      rect.mockRestore();
    }
  });

  it('re-measures the history panel and keeps it below a clipping ancestor', async () => {
    mobileComposer('draft');
    composerCoreState.searchMode = true;
    const geometry = { composerTop: 182, clipTop: 0 };
    const rect = mockComposerGeometry(geometry);
    const settle = (dispatch: () => void) =>
      act(async () => {
        dispatch();
        await new Promise((resolve) => window.requestAnimationFrame(resolve));
      });
    try {
      const container = renderChatEditor({});
      expect(historyPanelFit(container).room).toBe('174px');

      // A header above the clipping pane leaves less than the minimum height,
      // so the panel moves down over the composer instead of under the header.
      container.style.overflowY = 'hidden';
      geometry.clipTop = 120;
      await settle(() => window.dispatchEvent(new Event('resize')));
      expect(historyPanelFit(container)).toEqual({
        room: '96px',
        shift: '42px',
      });

      geometry.composerTop = 300;
      await settle(() => container.dispatchEvent(new Event('scroll')));
      expect(historyPanelFit(container)).toEqual({
        room: '172px',
        shift: '0px',
      });
    } finally {
      rect.mockRestore();
    }
  });

  it('re-measures the history panel when the composer itself resizes', async () => {
    mobileComposer('draft');
    composerCoreState.searchMode = true;
    const geometry = { composerTop: 182, clipTop: 0 };
    const rect = mockComposerGeometry(geometry);
    const { observers, restore } = captureResizeObservers();
    try {
      const container = renderChatEditor({});
      const surface = container.querySelector<HTMLElement>(
        '[data-web-shell-composer-surface]',
      )!;
      expect(historyPanelFit(container)).toEqual({
        room: '174px',
        shift: '0px',
      });

      // The composer grows (a multi-line draft, a new attachment); the panel
      // re-fits through the ResizeObserver on the container.
      geometry.composerTop = 300;
      await act(async () => {
        fireResize(observers, surface);
        await new Promise((resolve) => window.requestAnimationFrame(resolve));
      });
      expect(historyPanelFit(container)).toEqual({
        room: '292px',
        shift: '0px',
      });
    } finally {
      rect.mockRestore();
      restore();
    }
  });

  it('fits the history panel to its rendered height, not its minimum', async () => {
    mobileComposer('draft');
    composerCoreState.searchMode = true;
    const rect = mockComposerGeometry({ composerTop: 182, clipTop: 120 });
    const { observers, restore } = captureResizeObservers();
    const height = vi
      .spyOn(HTMLElement.prototype, 'offsetHeight', 'get')
      .mockImplementation(function (this: HTMLElement) {
        return this.className.includes('searchPanel') ? 70 : 0;
      });
    try {
      const container = renderChatEditor({});
      expect(historyPanelFit(container)).toEqual({
        room: '174px',
        shift: '0px',
      });

      // With no matches the panel is just the search bar (70px), so once the
      // room drops to 54px the panel overlaps the composer by its own 16px
      // overflow rather than the 42px the 96px minimum would charge. The
      // re-measure arrives through the ResizeObserver on the panel, which a
      // change in match count resizes without touching the container.
      const panel = container.querySelector<HTMLElement>(
        '[class*="searchPanel"]',
      )!;
      container.style.overflowY = 'hidden';
      await act(async () => {
        fireResize(observers, panel);
        await new Promise((resolve) => window.requestAnimationFrame(resolve));
      });
      expect(historyPanelFit(container)).toEqual({
        room: '70px',
        shift: '16px',
      });
    } finally {
      height.mockRestore();
      rect.mockRestore();
      restore();
    }
  });

  it('adds the measured workspace row height to the composer cap', () => {
    mobileComposer('draft');
    const { observers, restore } = captureResizeObservers();
    const height = vi
      .spyOn(HTMLElement.prototype, 'offsetHeight', 'get')
      .mockImplementation(function (this: HTMLElement) {
        return this.className.includes('mobileContextRow') ? 92 : 0;
      });
    try {
      // The branch usually arrives after the composer mounts.
      const container = renderChatEditor({});
      const surface = container.querySelector<HTMLElement>(
        '[data-web-shell-composer-surface]',
      )!;
      expect(
        surface.style.getPropertyValue('--chat-editor-context-row-height'),
      ).toBe('');
      rerenderChatEditor(container, { gitBranch: 'main' });
      expect(
        surface.style.getPropertyValue('--chat-editor-context-row-height'),
      ).toBe('92px');

      // A long branch can wrap an already-mounted row; only the
      // ResizeObserver refreshes the allowance then.
      const row = surface.querySelector<HTMLElement>(
        '[class*="mobileContextRow"]',
      )!;
      height.mockImplementation(function (this: HTMLElement) {
        return this.className.includes('mobileContextRow') ? 136 : 0;
      });
      act(() => fireResize(observers, row));
      expect(
        surface.style.getPropertyValue('--chat-editor-context-row-height'),
      ).toBe('136px');
    } finally {
      height.mockRestore();
      restore();
    }
  });

  it('gates the drawer Live entry by support and host voice opt-in and opens the controlled dialog', async () => {
    mobileComposer();
    const props: ChatEditorRenderProps = {
      visibleToolbarActions: ['addMenu', 'voice'],
    };
    const container = renderChatEditor(props);
    await clickButton('Add to message');
    expect(
      document.querySelector('[data-web-shell-mobile-add-menu]')!.textContent,
    ).not.toContain('Open Live Voice');
    await clickButton('close');
    liveVoiceState.supported = true;
    rerenderChatEditor(container, props);
    await clickButton('Add to message');
    await clickButton('Open Live Voice');
    expect(
      container
        .querySelector('[data-testid="live-voice-button"]')!
        .getAttribute('data-open'),
    ).toBe('true');
    rerenderChatEditor(container, { visibleToolbarActions: ['addMenu'] });
    await clickButton('Add to message');
    expect(
      document.querySelector('[data-web-shell-mobile-add-menu]')!.textContent,
    ).not.toContain('Open Live Voice');
    await clickButton('close');
    rerenderChatEditor(container, {
      visibleToolbarActions: ['addMenu', 'voice'],
      composerIntegrations: undefined,
    });
    expect(
      container.querySelector('[data-testid="live-voice-button"]'),
    ).toBeNull();
    await clickButton('Add to message');
    expect(
      document.querySelector('[data-web-shell-mobile-add-menu]')!.textContent,
    ).not.toContain('Open Live Voice');
  });

  it('keeps stop and send reachable with a draft without clearing it', async () => {
    const backend = mobileComposer('keep this draft');
    composerCoreState.hasContent = true;
    const onCancel = vi.fn();
    const container = renderChatEditor({ isRunning: true, onCancel });
    const stop = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-composer-stop]',
    )!;
    expect(stop.disabled).toBe(false);
    expect(
      container.querySelector<HTMLButtonElement>(
        '[data-web-shell-composer-submit]',
      )!.disabled,
    ).toBe(false);
    act(() => stop.click());
    expect(onCancel).toHaveBeenCalledOnce();
    expect(backend.textareaRef.current!.value).toBe('keep this draft');
    expect(composerCoreState.setText).not.toHaveBeenCalled();
  });

  it('blurs the textarea without bubbling back into composer focus', async () => {
    const backend = mobileComposer('draft');
    renderChatEditor({});
    act(() => backend.textareaRef.current!.focus());
    composerCoreState.focus.mockClear();
    await clickButton('Hide keyboard');
    expect(document.activeElement).not.toBe(backend.textareaRef.current);
    expect(composerCoreState.focus).not.toHaveBeenCalled();
    expect(backend.textareaRef.current!.value).toBe('draft');
  });

  it('expands the same draft and restores selection without dropping attachments', async () => {
    const backend = mobileComposer('hello world');
    const container = renderChatEditor({
      pastedFiles: [
        { name: 'notes.txt', media_type: 'text/plain', text: 'notes' },
      ],
    });
    backend.textareaRef.current!.setSelectionRange(2, 5);
    await clickButton('Expand editor');
    const expanded = document.querySelector<HTMLTextAreaElement>(
      '[data-web-shell-expanded-editor] textarea',
    )!;
    expect(expanded.value).toBe('hello world');
    expect([expanded.selectionStart, expanded.selectionEnd]).toEqual([2, 5]);
    act(() => {
      expanded.setSelectionRange(6, 6);
      expanded.focus();
      expanded.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      expanded.blur();
    });
    await clickButton('Done');
    expect(backend.textareaRef.current!.value).toBe('hello world');
    expect([
      backend.textareaRef.current!.selectionStart,
      backend.textareaRef.current!.selectionEnd,
    ]).toEqual([6, 6]);
    expect(
      container.querySelector('[data-web-shell-composer-attachments]')!
        .textContent,
    ).toContain('notes');
    expect(mockComposerCoreState.pastedFiles).toHaveLength(1);
  });

  it('closes expanded editing when the owning session changes', async () => {
    mobileComposer('draft');
    const container = renderChatEditor({ sessionId: 'a' });
    await clickButton('Expand editor');
    rerenderChatEditor(container, { sessionId: 'b' });
    expect(
      document.querySelector('[data-web-shell-expanded-editor]'),
    ).toBeNull();
  });

  it('offers explicit shell exit without canceling a turn', async () => {
    mobileComposer();
    composerCoreState.shellMode = true;
    const onCancel = vi.fn();
    renderChatEditor({ isRunning: true, onCancel });
    const toggle = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Exit shell mode"]:not([data-web-shell-shell-mode-exit])',
    );
    expect(toggle).not.toBeNull();
    await act(async () => {
      toggle!.click();
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(composerCoreState.toggleShellMode).toHaveBeenCalledOnce();
    expect(onCancel).not.toHaveBeenCalled();
  });

  it('retains the reduced toolbar during mobile voice capture', () => {
    mobileComposer();
    const container = renderChatEditor({
      currentModel: 'qwen-test',
      availableModels: [{ id: 'qwen-test' }],
    });
    act(() => voiceButtonState.onActiveChange?.(true));
    expect(
      container.querySelector('[data-mobile-voice-active="true"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-web-shell-composer-submit]'),
    ).not.toBeNull();
    act(() => voiceButtonState.onActiveChange?.(false));
    expect(
      container.querySelector('[data-mobile-voice-active="true"]'),
    ).toBeNull();
  });

  it('places mode, plan, and model on a dedicated labelled row on narrow new-session mobile viewports only', () => {
    mobileComposer('draft');
    const mediaSpy = vi.mocked(window.matchMedia).mockImplementation(
      (query: string) =>
        ({
          matches: query === TOUCH_COMPOSER_QUERY,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        }) as unknown as MediaQueryList,
    );
    const { observers, restore } = captureResizeObservers();
    let containerWidth = 350;
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        if (this.matches('[data-web-shell-composer-surface]')) {
          return { width: containerWidth } as DOMRect;
        }
        return { width: 0 } as DOMRect;
      });
    try {
      const baseProps: ChatEditorRenderProps = {
        mobileControlsRow: true,
        currentMode: 'yolo',
        availableModes: ['default', 'yolo'],
        currentModel: 'qwen3.5-plus',
        availableModels: [{ id: 'qwen3.5-plus', label: 'qwen3.5-plus' }],
        planMode: true,
        onTogglePlan: vi.fn(),
        visibleToolbarActions: ['addMenu', 'approvalMode', 'plan', 'model'],
      };
      const container = renderChatEditor(baseProps);

      const controlsRow = container.querySelector(
        '[data-web-shell-mobile-controls-row]',
      )!;
      expect(controlsRow).not.toBeNull();
      const modeButton = controlsRow.querySelector<HTMLButtonElement>(
        '[data-web-shell-mode-button]',
      )!;
      const planButton = controlsRow.querySelector<HTMLButtonElement>(
        '[data-web-shell-plan-button]',
      )!;
      const modelButton = controlsRow.querySelector<HTMLButtonElement>(
        '[data-web-shell-model-button]',
      )!;
      expect(modeButton.textContent).toBe('');
      expect(modeButton.getAttribute('aria-description')).toBe('Full Access');
      expect(modeButton.className).toContain('toolBtnCompact');
      expect(planButton.textContent).toContain('Plan');
      expect(modelButton.textContent).toContain('qwen3.5-plus');
      expect(modelButton.className).not.toContain('toolBtnCompact');
      // Each session control must render once (in the dedicated row only, never
      // duplicated into the bottom toolbar).
      expect(
        container.querySelectorAll('[data-web-shell-mode-button]'),
      ).toHaveLength(1);
      expect(
        container.querySelectorAll('[data-web-shell-plan-button]'),
      ).toHaveLength(1);
      expect(
        container.querySelectorAll('[data-web-shell-model-button]'),
      ).toHaveLength(1);
      // Add menu stays in the bottom action toolbar below the controls row.
      const toolbarLeading = container.querySelector(
        '[data-web-shell-toolbar-leading]',
      )!;
      expect(toolbarLeading.contains(modeButton)).toBe(false);
      expect(
        toolbarLeading.querySelector('[data-web-shell-mode-button]'),
      ).toBeNull();
      expect(
        toolbarLeading.querySelector('[data-web-shell-model-button]'),
      ).toBeNull();
      expect(
        toolbarLeading.querySelector(
          '[data-testid="composer-add-menu-trigger"]',
        ),
      ).not.toBeNull();

      // Pending model label stays compact until modelLabelReady becomes true.
      rerenderChatEditor(container, {
        ...baseProps,
        currentModel: '',
        availableModels: [],
      });
      const pendingModel = container.querySelector<HTMLButtonElement>(
        '[data-web-shell-mobile-controls-row] [data-web-shell-model-button]',
      )!;
      expect(pendingModel.className).toContain('toolBtnCompact');
      expect(pendingModel.textContent?.trim()).toBe('');

      // Focus handoff inside the dedicated controls row moves to the model
      // button when the focused approval mode control becomes disabled.
      rerenderChatEditor(container, baseProps);
      const activeMode = container.querySelector<HTMLButtonElement>(
        '[data-web-shell-mobile-controls-row] [data-web-shell-mode-button]',
      )!;
      act(() => activeMode.focus());
      expect(document.activeElement).toBe(activeMode);
      rerenderChatEditor(container, {
        ...baseProps,
        planMode: false,
        modeControlsDisabled: true,
      });
      expect(document.activeElement).toBe(
        container.querySelector(
          '[data-web-shell-mobile-controls-row] [data-web-shell-model-button]',
        ),
      );

      // Focus handoff when an open mode picker loses its control while the
      // dedicated row is mounted, while transitioning to the single-row
      // toolbar, or while both row and toolbarLeading unmount into simple mode.
      rerenderChatEditor(container, { ...baseProps, planMode: false });
      act(() =>
        container
          .querySelector<HTMLButtonElement>(
            '[data-web-shell-mobile-controls-row] [data-web-shell-mode-button]',
          )!
          .click(),
      );
      const openRowInControlsRow = document.querySelector<HTMLElement>(
        '[data-web-shell-mode-popover] button[title]',
      )!;
      expect(openRowInControlsRow).not.toBeNull();
      act(() => openRowInControlsRow.focus());
      rerenderChatEditor(container, {
        ...baseProps,
        planMode: false,
        modeControlsDisabled: true,
      });
      expect(
        document.querySelector('[data-web-shell-mode-popover]'),
      ).toBeNull();
      expect(document.activeElement).toBe(
        container.querySelector(
          '[data-web-shell-mobile-controls-row] [data-web-shell-model-button]',
        ),
      );

      // Simultaneous first-send transition (dedicated row unmounts as the
      // session starts and mode controls lock) still closes the picker and
      // hands focus to the single-row toolbar's model trigger.
      rerenderChatEditor(container, { ...baseProps, planMode: false });
      act(() =>
        container
          .querySelector<HTMLButtonElement>(
            '[data-web-shell-mobile-controls-row] [data-web-shell-mode-button]',
          )!
          .click(),
      );
      const openRowOnSend = document.querySelector<HTMLElement>(
        '[data-web-shell-mode-popover] button[title]',
      )!;
      act(() => openRowOnSend.focus());
      rerenderChatEditor(container, {
        ...baseProps,
        planMode: false,
        mobileControlsRow: false,
        modeControlsDisabled: true,
      });
      expect(
        container.querySelector('[data-web-shell-mobile-controls-row]'),
      ).toBeNull();
      expect(
        document.querySelector('[data-web-shell-mode-popover]'),
      ).toBeNull();
      expect(document.activeElement).toBe(
        container.querySelector(
          '[data-web-shell-toolbar-leading] [data-web-shell-model-button]',
        ),
      );

      // Prop-driven row unmount (first send) with the MODEL trigger focused and
      // mode controls still enabled: focus must follow the moved control.
      rerenderChatEditor(container, { ...baseProps, planMode: false });
      act(() =>
        container
          .querySelector<HTMLButtonElement>(
            '[data-web-shell-mobile-controls-row] [data-web-shell-model-button]',
          )!
          .focus(),
      );
      rerenderChatEditor(container, {
        ...baseProps,
        planMode: false,
        mobileControlsRow: false,
      });
      expect(document.activeElement).toBe(
        container.querySelector(
          '[data-web-shell-toolbar-leading] [data-web-shell-model-button]',
        ),
      );

      // When both mobileControlsRowRef and toolbarLeadingRef unmount (entering
      // simple mode) while mode locks, toolbarRef keeps focus handoff intact
      // (returns to composer) and never steals focus from an unrelated element.
      rerenderChatEditor(container, { ...baseProps, planMode: false });
      act(() =>
        container
          .querySelector<HTMLButtonElement>(
            '[data-web-shell-mobile-controls-row] [data-web-shell-mode-button]',
          )!
          .click(),
      );
      const openRowBeforeSimple = document.querySelector<HTMLElement>(
        '[data-web-shell-mode-popover] button[title]',
      )!;
      act(() => openRowBeforeSimple.focus());
      composerCoreState.focus.mockClear();
      rerenderChatEditor(container, {
        ...baseProps,
        planMode: false,
        customization: { composerVariant: 'simple' },
        modeControlsDisabled: true,
      });
      expect(
        container.querySelector('[data-web-shell-mobile-controls-row]'),
      ).toBeNull();
      expect(
        container.querySelector('[data-web-shell-toolbar-leading]'),
      ).toBeNull();
      expect(composerCoreState.focus).toHaveBeenCalled();

      // External focus must NOT be stolen when both refs unmount and mode locks,
      // even if hadFocus stayed true after a body-level blur prior to external focus.
      const externalButton = document.createElement('button');
      document.body.appendChild(externalButton);
      try {
        rerenderChatEditor(container, { ...baseProps, planMode: false });
        act(() =>
          container
            .querySelector<HTMLButtonElement>(
              '[data-web-shell-mobile-controls-row] [data-web-shell-mode-button]',
            )!
            .click(),
        );
        const openRowBeforeExternal = document.querySelector<HTMLElement>(
          '[data-web-shell-mode-popover] button[title]',
        )!;
        act(() => openRowBeforeExternal.focus());
        // Emulate a body-level blur (relatedTarget === null) that leaves
        // modeControlHadFocusRef true before focus lands on an external button.
        act(() => openRowBeforeExternal.blur());
        act(() => externalButton.focus());
        composerCoreState.focus.mockClear();
        rerenderChatEditor(container, {
          ...baseProps,
          planMode: false,
          customization: { composerVariant: 'simple' },
          modeControlsDisabled: true,
        });
        expect(document.activeElement).toBe(externalButton);
        expect(composerCoreState.focus).not.toHaveBeenCalled();
      } finally {
        externalButton.remove();
      }

      // Focus handoff when the focused Plan chip turns off inside the row.
      rerenderChatEditor(container, baseProps);
      const activePlan = container.querySelector<HTMLButtonElement>(
        '[data-web-shell-mobile-controls-row] [data-web-shell-plan-button]',
      )!;
      act(() => activePlan.focus());
      rerenderChatEditor(container, { ...baseProps, planMode: false });
      expect(document.activeElement).toBe(
        container.querySelector(
          '[data-web-shell-mobile-controls-row] [data-web-shell-mode-button]',
        ),
      );

      // Resizing across the 420px boundary preserves focus on the moved
      // mode/model control in both directions instead of dropping to body.
      const surface = container.querySelector<HTMLElement>(
        '[data-web-shell-composer-surface]',
      )!;
      expect(document.activeElement).toBe(
        container.querySelector(
          '[data-web-shell-mobile-controls-row] [data-web-shell-mode-button]',
        ),
      );
      containerWidth = 500;
      act(() => fireResize(observers, surface));
      expect(
        container.querySelector('[data-web-shell-mobile-controls-row]'),
      ).toBeNull();
      const wideModeButton = container.querySelector(
        '[data-web-shell-toolbar-leading] [data-web-shell-mode-button]',
      );
      expect(wideModeButton).not.toBeNull();
      expect(document.activeElement).toBe(wideModeButton);

      // Returning to narrow restores the row and keeps focus on mode.
      containerWidth = 350;
      act(() => fireResize(observers, surface));
      const narrowModeButton = container.querySelector(
        '[data-web-shell-mobile-controls-row] [data-web-shell-mode-button]',
      );
      expect(narrowModeButton).not.toBeNull();
      expect(document.activeElement).toBe(narrowModeButton);

      // Model trigger focus also survives narrow -> wide rotation.
      const narrowModelButton = container.querySelector<HTMLButtonElement>(
        '[data-web-shell-mobile-controls-row] [data-web-shell-model-button]',
      )!;
      act(() => narrowModelButton.focus());
      expect(document.activeElement).toBe(narrowModelButton);
      containerWidth = 500;
      act(() => fireResize(observers, surface));
      expect(document.activeElement).toBe(
        container.querySelector(
          '[data-web-shell-toolbar-leading] [data-web-shell-model-button]',
        ),
      );

      // Blurring a trigger to body before rotating must NOT restore focus back
      // onto the trigger on the subsequent tier change.
      containerWidth = 350;
      act(() => fireResize(observers, surface));
      const blurredModel = container.querySelector<HTMLButtonElement>(
        '[data-web-shell-mobile-controls-row] [data-web-shell-model-button]',
      )!;
      act(() => blurredModel.focus());
      act(() => blurredModel.blur());
      expect(document.activeElement).toBe(document.body);
      containerWidth = 500;
      act(() => fireResize(observers, surface));
      expect(document.activeElement).toBe(document.body);

      // Returning to narrow restores the row, and existing sessions
      // (mobileControlsRow: false) or empty control sets never render it.
      containerWidth = 350;
      act(() => fireResize(observers, surface));
      expect(
        container.querySelector('[data-web-shell-mobile-controls-row]'),
      ).not.toBeNull();

      rerenderChatEditor(container, { ...baseProps, mobileControlsRow: false });
      expect(
        container.querySelector('[data-web-shell-mobile-controls-row]'),
      ).toBeNull();

      rerenderChatEditor(container, {
        ...baseProps,
        mobileControlsRow: true,
        visibleToolbarActions: ['addMenu'],
      });
      expect(
        container.querySelector('[data-web-shell-mobile-controls-row]'),
      ).toBeNull();
    } finally {
      rectSpy.mockRestore();
      restore();
      mediaSpy.mockImplementation(
        () =>
          ({
            matches: false,
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
          }) as unknown as MediaQueryList,
      );
    }
  });

  it('suppresses the touch mousedown default on row controls so a press cannot blur the editor', () => {
    mobileComposer('draft');
    const mediaSpy = vi.mocked(window.matchMedia).mockImplementation(
      (query: string) =>
        ({
          matches: query === TOUCH_COMPOSER_QUERY,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        }) as unknown as MediaQueryList,
    );
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        if (this.matches('[data-web-shell-composer-surface]')) {
          return { width: 350 } as DOMRect;
        }
        return { width: 0 } as DOMRect;
      });
    try {
      const container = renderChatEditor({
        mobileControlsRow: true,
        currentMode: 'yolo',
        availableModes: ['default', 'yolo'],
        currentModel: 'qwen3.5-plus',
        availableModels: [{ id: 'qwen3.5-plus', label: 'qwen3.5-plus' }],
        visibleToolbarActions: ['addMenu', 'approvalMode', 'model'],
      });
      const row = container.querySelector(
        '[data-web-shell-mobile-controls-row]',
      )!;
      for (const attr of [
        'data-web-shell-mode-button',
        'data-web-shell-model-button',
      ]) {
        const trigger = row.querySelector<HTMLButtonElement>(`[${attr}]`)!;
        expect(trigger).not.toBeNull();
        // A finger press: pointerdown(touch) then the compatibility mousedown.
        // Without the guard the mousedown blurs the editor, the keyboard
        // placeholder collapses, and the row shifts out from under the finger
        // before mouseup — the click then retargets to an ancestor and the
        // control is dead.
        const pointerDown = new MouseEvent('pointerdown', {
          bubbles: true,
          cancelable: true,
        });
        Object.defineProperty(pointerDown, 'pointerType', { value: 'touch' });
        act(() => {
          trigger.dispatchEvent(pointerDown);
        });
        const mouseDown = new MouseEvent('mousedown', {
          bubbles: true,
          cancelable: true,
        });
        act(() => {
          trigger.dispatchEvent(mouseDown);
        });
        expect(mouseDown.defaultPrevented).toBe(true);
      }
    } finally {
      rectSpy.mockRestore();
      mediaSpy.mockImplementation(
        () =>
          ({
            matches: false,
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
          }) as unknown as MediaQueryList,
      );
    }
  });

  it('keeps the dedicated row off for embedders that never pass mobileControlsRow', () => {
    mobileComposer('draft');
    const mediaSpy = vi.mocked(window.matchMedia).mockImplementation(
      (query: string) =>
        ({
          matches: query === TOUCH_COMPOSER_QUERY,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        }) as unknown as MediaQueryList,
    );
    const { observers, restore } = captureResizeObservers();
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        if (this.matches('[data-web-shell-composer-surface]')) {
          return { width: 350 } as DOMRect;
        }
        return { width: 0 } as DOMRect;
      });
    try {
      // Deliberately omit mobileControlsRow: flipping the embedder-facing
      // default to true must fail here even though every other suite passes
      // the prop explicitly.
      const container = renderChatEditor({
        currentMode: 'yolo',
        availableModes: ['default', 'yolo'],
        currentModel: 'qwen3.5-plus',
        availableModels: [{ id: 'qwen3.5-plus', label: 'qwen3.5-plus' }],
        planMode: true,
        onTogglePlan: vi.fn(),
        visibleToolbarActions: ['addMenu', 'approvalMode', 'plan', 'model'],
      });
      const surface = container.querySelector<HTMLElement>(
        '[data-web-shell-composer-surface]',
      )!;
      act(() => fireResize(observers, surface));
      expect(
        container.querySelector('[data-web-shell-mobile-controls-row]'),
      ).toBeNull();
      expect(
        container.querySelector(
          '[data-web-shell-toolbar-leading] [data-web-shell-mode-button]',
        ),
      ).not.toBeNull();
    } finally {
      rectSpy.mockRestore();
      restore();
      mediaSpy.mockImplementation(
        () =>
          ({
            matches: false,
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
          }) as unknown as MediaQueryList,
      );
    }
  });

  it('switches mobile context placement across wide (iPad), medium (split), and narrow (phone 3A) widths', () => {
    const backend = mobileComposer('draft');
    const { observers, restore } = captureResizeObservers();
    let containerWidth = 768;
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        if (this.matches('[data-web-shell-composer-surface]')) {
          return { width: containerWidth } as DOMRect;
        }
        return { width: 0 } as DOMRect;
      });
    const workspaces = [
      {
        id: 'w1',
        label: 'primary',
        cwd: '/tmp/primary',
        primary: true,
        trusted: true,
      },
      {
        id: 'w2',
        label: 'secondary',
        cwd: '/tmp/secondary',
        primary: false,
        trusted: true,
      },
    ];
    try {
      const container = renderChatEditor({
        workspaces,
        selectedWorkspaceCwd: '/tmp/secondary',
        onSelectWorkspace: vi.fn(),
        gitBranch: 'feature/mobile-bar',
        contextChipPlacement: 'below',
      });
      const surface = container.querySelector<HTMLElement>(
        '[data-web-shell-composer-surface]',
      )!;
      const actions = () =>
        container.querySelector<HTMLElement>(
          '[data-web-shell-mobile-editing-actions]',
        )!;

      // Wide (iPad): inline workspace + full git branch alongside the keys.
      expect(actions().getAttribute('data-mobile-layout')).toBe('wide');
      expect(
        actions().querySelector('[class*="mobileContextRow"]'),
      ).not.toBeNull();
      expect(
        actions().querySelector('[aria-label="Workspace"]')?.textContent,
      ).toContain('secondary');
      expect(
        actions().querySelector('[data-web-shell-git-branch]')?.className,
      ).not.toContain('gitBranchChipCompact');
      expect(
        container.querySelector('[data-web-shell-composer-context-row]'),
      ).toBeNull();

      // Medium (iPad narrow split): inline workspace + compact git branch.
      containerWidth = 480;
      act(() => fireResize(observers, surface));
      expect(actions().getAttribute('data-mobile-layout')).toBe('medium');
      expect(
        actions().querySelector('[class*="mobileContextRow"]'),
      ).not.toBeNull();
      expect(
        actions().querySelector('[aria-label="Workspace"]')?.textContent,
      ).toContain('secondary');
      expect(
        actions().querySelector('[data-web-shell-git-branch]')?.className,
      ).toContain('gitBranchChipCompact');
      expect(
        container.querySelector('[data-web-shell-composer-context-row]'),
      ).toBeNull();

      // Narrow (phone 3A): top row has only the editing keys; workspace + git
      // move below the composer while blurred and hide while focused.
      containerWidth = 390;
      act(() => fireResize(observers, surface));
      expect(actions().getAttribute('data-mobile-layout')).toBe('narrow');
      expect(actions().querySelector('[class*="mobileContextRow"]')).toBeNull();
      const belowRow = container.querySelector(
        '[data-web-shell-composer-context-row]',
      )!;
      expect(belowRow).not.toBeNull();
      expect(
        belowRow.querySelector('[aria-label="Workspace"]')?.textContent,
      ).toContain('secondary');
      expect(
        belowRow.querySelector('[data-web-shell-git-branch]')?.textContent,
      ).toContain('feature/mobile-bar');

      act(() => backend.textareaRef.current!.focus());
      expect(
        container.querySelector('[data-web-shell-composer-context-row]'),
      ).toBeNull();

      act(() => backend.textareaRef.current!.blur());
      expect(
        container.querySelector('[data-web-shell-composer-context-row]'),
      ).not.toBeNull();

      // Narrow + existing session (`header`): workspace is owned by the header
      // and is not duplicated under the composer.
      rerenderChatEditor(container, {
        workspaces,
        selectedWorkspaceCwd: '/tmp/secondary',
        onSelectWorkspace: vi.fn(),
        gitBranch: 'feature/mobile-bar',
        contextChipPlacement: 'header',
      });
      const headerBelowRow = container.querySelector(
        '[data-web-shell-composer-context-row]',
      )!;
      expect(headerBelowRow).not.toBeNull();
      expect(
        headerBelowRow.querySelector('[aria-label="Workspace"]'),
      ).toBeNull();
      expect(
        headerBelowRow.querySelector('[data-web-shell-git-branch]'),
      ).not.toBeNull();
      for (const width of [480, 560]) {
        containerWidth = width;
        act(() => fireResize(observers, surface));
        expect(actions().querySelector('[aria-label="Workspace"]')).toBeNull();
        expect(
          actions().querySelector('[data-web-shell-git-branch]'),
        ).not.toBeNull();
      }

      // Without git either, existing sessions render zero rows below.
      rerenderChatEditor(container, {
        workspaces,
        selectedWorkspaceCwd: '/tmp/secondary',
        onSelectWorkspace: vi.fn(),
        contextChipPlacement: 'header',
      });
      expect(
        container.querySelector('[data-web-shell-composer-context-row]'),
      ).toBeNull();
      for (const [width, tier] of [
        [419, 'narrow'],
        [420, 'medium'],
        [559, 'medium'],
        [560, 'wide'],
      ] as const) {
        containerWidth = width;
        act(() => fireResize(observers, surface));
        expect(actions().getAttribute('data-mobile-layout')).toBe(tier);
        if (tier !== 'narrow') {
          expect(
            actions().querySelector('[class*="mobileContextRow"]'),
          ).toBeNull();
        }
        expect(container.querySelector('[aria-label="Workspace"]')).toBeNull();
      }
    } finally {
      rectSpy.mockRestore();
      restore();
    }
  });

  it('preserves the read-only workspace indicator through responsive context placement', () => {
    const backend = mobileComposer('draft');
    const { observers, restore } = captureResizeObservers();
    let containerWidth = 768;
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        if (this.matches('[data-web-shell-composer-surface]')) {
          return { width: containerWidth } as DOMRect;
        }
        return { width: 0 } as DOMRect;
      });
    const props = {
      workspaceName: 'api',
      workspaceTitle: 'api',
      workspaceFeaturesEnabled: true,
      visibleToolbarActions: ['workspace'] as const,
      contextChipPlacement: 'below' as const,
    };
    try {
      const container = renderChatEditor(props);
      const surface = container.querySelector<HTMLElement>(
        '[data-web-shell-composer-surface]',
      )!;
      const actions = () =>
        container.querySelector('[data-web-shell-mobile-editing-actions]')!;
      for (const width of [768, 480]) {
        containerWidth = width;
        act(() => fireResize(observers, surface));
        const selector = actions().querySelector('[data-web-shell-workspace]')!;
        expect(selector).not.toBeNull();
        expect(selector.getAttribute('data-web-shell-workspace-title')).toBe(
          'api',
        );
      }
      containerWidth = 390;
      act(() => fireResize(observers, surface));
      const below = () =>
        container.querySelector('[data-web-shell-composer-context-row]')!;
      expect(actions().querySelector('[class*="mobileContextRow"]')).toBeNull();
      expect(
        below().querySelector('[data-web-shell-workspace]'),
      ).not.toBeNull();
      act(() => backend.textareaRef.current!.focus());
      expect(
        container.querySelector('[data-web-shell-composer-context-row]'),
      ).toBeNull();
      act(() => backend.textareaRef.current!.blur());
      expect(below()).not.toBeNull();

      rerenderChatEditor(container, {
        ...props,
        contextChipPlacement: 'header',
      });
      containerWidth = 390;
      act(() => fireResize(observers, surface));
      expect(
        container.querySelector('[data-web-shell-composer-context-row]'),
      ).toBeNull();
    } finally {
      rectSpy.mockRestore();
      restore();
    }
  });

  it('clears stale Git menu ownership when Git capability disappears and recovers', () => {
    mobileComposer('draft');
    const onGitModeIntentChange = vi.fn();
    const withGit = {
      gitBranch: 'feature/mobile-bar',
      gitModeIntent: { mode: 'current' as const },
      onGitModeIntentChange,
      visibleToolbarActions: ['gitBranch'] as const,
      contextChipPlacement: 'below' as const,
    };
    const container = renderChatEditor(withGit);
    const chip = container.querySelector<HTMLButtonElement>(
      '[data-testid="git-mode-chip"]',
    )!;
    expect(chip).not.toBeNull();

    act(() => chip.click());
    expect(
      document.querySelector('[data-slot="popover-content"]'),
    ).not.toBeNull();

    // Simulate a failed Git poll removing gitBranch and gitModeIntent.
    rerenderChatEditor(container, {
      visibleToolbarActions: ['gitBranch'] as const,
      contextChipPlacement: 'below' as const,
    });
    expect(document.querySelector('[data-slot="popover-content"]')).toBeNull();

    // Restoring the same Git props must keep the popover closed until tapped again.
    rerenderChatEditor(container, withGit);
    expect(document.querySelector('[data-slot="popover-content"]')).toBeNull();

    const restoredChip = container.querySelector<HTMLButtonElement>(
      '[data-testid="git-mode-chip"]',
    )!;
    act(() => restoredChip.click());
    expect(
      document.querySelector('[data-slot="popover-content"]'),
    ).not.toBeNull();
  });

  function visibleFollowup() {
    composerCoreState.followupState = {
      isVisible: true,
      suggestion: 'run the tests',
    };
  }

  it('shows the follow-up chip bar as the only touch accept surface', () => {
    mobileComposer();
    visibleFollowup();
    const container = renderChatEditor({ visibleToolbarActions: [] });
    expect(
      container.querySelector('[data-web-shell-mobile-followup]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-web-shell-mobile-followup-accept]')
        ?.textContent,
    ).toBe('run the tests');
    const editingRow = container.querySelector(
      '[data-web-shell-mobile-editing-actions]',
    )!;
    expect(editingRow).not.toBeNull();
    expect(
      editingRow.querySelector('[data-web-shell-mobile-followup-accept]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-web-shell-mobile-followup-fill]'),
    ).toBeNull();
    const accept = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-mobile-followup-accept]',
    )!;
    const mouseDown = new MouseEvent('mousedown', {
      bubbles: true,
      cancelable: true,
    });
    accept.dispatchEvent(mouseDown);
    expect(mouseDown.defaultPrevented).toBe(true);
    expect(
      container
        .querySelector('[data-web-shell-mobile-caret-right]')
        ?.getAttribute('aria-label'),
    ).toBe('Accept suggestion');
  });

  it('wires the editing-row direction and completion keys to the composer core', async () => {
    mobileComposer('draft');
    const container = renderChatEditor({ visibleToolbarActions: [] });
    for (const [hook, key] of [
      ['[data-web-shell-mobile-caret-up]', 'up'],
      ['[data-web-shell-mobile-caret-down]', 'down'],
      ['[data-web-shell-mobile-caret-right]', 'right'],
      ['[data-web-shell-mobile-insert-slash]', 'slash'],
      ['[data-web-shell-mobile-insert-at]', 'at'],
    ] as const) {
      const button = container.querySelector<HTMLButtonElement>(hook)!;
      expect(button).not.toBeNull();
      await act(async () => {
        button.click();
      });
      expect(composerCoreState.pressEditingKey).toHaveBeenCalledWith(key);
    }
    expect(composerCoreState.pressEditingKey).toHaveBeenCalledTimes(5);
  });

  it('announces caret movement for any non-empty draft', () => {
    mobileComposer('run');
    visibleFollowup();
    const container = renderChatEditor({ visibleToolbarActions: [] });
    expect(
      container
        .querySelector('[data-web-shell-mobile-caret-right]')
        ?.getAttribute('aria-label'),
    ).toBe('Move cursor right');
    mobileComposer('other');
    rerenderChatEditor(container, { visibleToolbarActions: [] });
    expect(
      container
        .querySelector('[data-web-shell-mobile-caret-right]')
        ?.getAttribute('aria-label'),
    ).toBe('Move cursor right');
    mobileComposer('run the tests');
    rerenderChatEditor(container, { visibleToolbarActions: [] });
    expect(
      container
        .querySelector('[data-web-shell-mobile-caret-right]')
        ?.getAttribute('aria-label'),
    ).toBe('Move cursor right');
  });

  it('keeps the editing-row keys out of the simple variant', () => {
    mobileComposer();
    const container = renderChatEditor({
      customization: { composerVariant: 'simple' },
    });
    expect(
      container.querySelector('[data-web-shell-mobile-caret-up]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-web-shell-mobile-insert-slash]'),
    ).toBeNull();
  });

  it('accepts the follow-up into the draft without submitting', async () => {
    mobileComposer();
    visibleFollowup();
    renderChatEditor({ visibleToolbarActions: [] });
    await clickButton('run the tests');
    expect(composerCoreState.onAcceptFollowup).toHaveBeenCalledWith('tab');
    expect(composerCoreState.submitText).not.toHaveBeenCalled();
  });

  it('dismisses the follow-up suggestion without accepting it', async () => {
    mobileComposer();
    visibleFollowup();
    renderChatEditor({ visibleToolbarActions: [] });
    await clickButton('Dismiss suggestion');
    expect(composerCoreState.onDismissFollowup).toHaveBeenCalledOnce();
    expect(composerCoreState.onAcceptFollowup).not.toHaveBeenCalled();
  });

  it('dismisses without focusing the empty textarea', async () => {
    mobileComposer();
    visibleFollowup();
    renderChatEditor({ visibleToolbarActions: [] });
    await clickButton('Dismiss suggestion');
    expect(composerCoreState.focus).not.toHaveBeenCalled();
  });

  it('wires IME composition and caret-column resets on the touch textarea', () => {
    const backend = mobileComposer();
    renderChatEditor({ visibleToolbarActions: [] });
    const textarea = backend.textareaRef.current!;
    act(() => {
      textarea.dispatchEvent(
        new CompositionEvent('compositionstart', { bubbles: true }),
      );
    });
    expect(composerCoreState.setComposing).toHaveBeenLastCalledWith(true);
    act(() => {
      textarea.dispatchEvent(
        new CompositionEvent('compositionend', { bubbles: true }),
      );
    });
    expect(composerCoreState.setComposing).toHaveBeenLastCalledWith(false);
    // React synthesizes onSelect from selectionchange/keyup, not from a
    // native select event, and suppresses it while a mousedown is open —
    // sibling tests dispatch unpaired mousedowns, so close one first.
    act(() => {
      textarea.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      textarea.focus();
      textarea.setSelectionRange(1, 2);
      document.dispatchEvent(new Event('selectionchange'));
    });
    expect(composerCoreState.resetVerticalColumn).toHaveBeenCalled();
  });

  it('keeps the suggestion on the expanded textarea while the draft is empty', async () => {
    const backend = mobileComposer();
    visibleFollowup();
    const container = renderChatEditor({ visibleToolbarActions: [] });
    await clickButton('Expand editor');
    const expanded = document.querySelector<HTMLTextAreaElement>(
      '[data-web-shell-expanded-editor] textarea',
    )!;
    expect(expanded.placeholder).toBe('run the tests');
    expect(expanded.getAttribute('aria-label')).toBe('run the tests');
    backend.value = 'draft';
    rerenderChatEditor(container, { visibleToolbarActions: [] });
    expect(expanded.placeholder).toBe('Ask anything');
    expect(expanded.getAttribute('aria-label')).toBe('Ask anything');
  });

  it('hides the follow-up controls once the draft has text', () => {
    mobileComposer('draft');
    visibleFollowup();
    const container = renderChatEditor({ visibleToolbarActions: [] });
    expect(
      container.querySelector('[data-web-shell-mobile-followup]'),
    ).toBeNull();
  });

  it('hides the follow-up controls when no suggestion is visible', () => {
    mobileComposer();
    const container = renderChatEditor({ visibleToolbarActions: [] });
    expect(
      container.querySelector('[data-web-shell-mobile-followup]'),
    ).toBeNull();
  });

  it('keeps the follow-up controls off the desktop backend', () => {
    visibleFollowup();
    const container = renderChatEditor({});
    expect(
      container.querySelector('[data-web-shell-mobile-followup]'),
    ).toBeNull();
  });

  it('hides the follow-up controls while the composer is disabled', () => {
    mobileComposer();
    visibleFollowup();
    const container = renderChatEditor({
      disabled: true,
      visibleToolbarActions: [],
    });
    expect(
      container.querySelector('[data-web-shell-mobile-followup]'),
    ).toBeNull();
  });

  it('shows the follow-up chip bar in the simple variant', () => {
    mobileComposer();
    visibleFollowup();
    const container = renderChatEditor({
      customization: { composerVariant: 'simple' },
    });
    expect(
      container.querySelector('[data-web-shell-mobile-followup]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-web-shell-mobile-editing-actions]'),
    ).toBeNull();
  });
});

describe('ChatEditor at mention context fallback', () => {
  const tablesProvider = {
    id: 'tables',
    label: 'Tables',
    async search() {
      return [];
    },
  };
  const hostFilesProvider = {
    id: 'files-host',
    label: 'Host files',
    async search() {
      return [];
    },
  };

  it('uses customization atProviders when ChatEditor props omit them', () => {
    const contextProviders = [tablesProvider];
    renderChatEditor({
      customization: { atProviders: contextProviders },
    });
    expect(latestComposerCoreOptions.current?.atProviders).toBe(
      contextProviders,
    );
  });

  it('prefers explicit atProviders props over customization', () => {
    const contextProviders = [tablesProvider];
    const propProviders = [hostFilesProvider];
    renderChatEditor({
      customization: { atProviders: contextProviders },
      atProviders: propProviders,
    });
    expect(latestComposerCoreOptions.current?.atProviders).toBe(propProviders);
  });

  it('uses customization builtinAtProviders when ChatEditor props omit them', () => {
    const builtinAtProviders = { exclude: ['extensions'] as const };
    renderChatEditor({
      customization: { builtinAtProviders },
    });
    expect(latestComposerCoreOptions.current?.builtinAtProviders).toBe(
      builtinAtProviders,
    );
  });

  it('prefers explicit builtinAtProviders props over customization', () => {
    renderChatEditor({
      customization: { builtinAtProviders: { exclude: ['extensions'] } },
      builtinAtProviders: { exclude: ['files'] },
    });
    expect(latestComposerCoreOptions.current?.builtinAtProviders).toEqual({
      exclude: ['files'],
    });
  });
});

describe('ChatEditor file upload gating', () => {
  const makeWorkspace = (
    features: string[],
    trusted = true,
    maxUploadBytes = 50 * 1024 * 1024,
  ) => ({
    client: { uploadWorkspaceFile: vi.fn() },
    capabilities: {
      features,
      limits: { maxWorkspaceFileUploadBytes: maxUploadBytes },
      workspaces: [{ cwd: '/workspace', primary: true, trusted }],
    },
  });

  const dispatchDrag = (
    target: Element,
    type: string,
    types: string[],
    files: File[] = [],
    items?: Array<{ file: File; isDirectory?: boolean }>,
  ) => {
    const event = new Event(type, { bubbles: true, cancelable: true });
    // When `items` is provided it mimics the DataTransfer items API (how
    // browsers expose dropped folders); without it the handler falls back to
    // `dataTransfer.files`.
    const transferItems = items?.map(({ file, isDirectory }) => ({
      kind: 'file',
      getAsFile: () => file,
      webkitGetAsEntry: () => ({ isDirectory: isDirectory === true }),
    }));
    Object.defineProperty(event, 'dataTransfer', {
      value: {
        types,
        files,
        ...(transferItems ? { items: transferItems } : {}),
      },
    });
    act(() => target.dispatchEvent(event));
    return event;
  };

  const chooseDropAction = (action: 'cancel' | 'reference' | 'upload') => {
    const button = document.querySelector<HTMLButtonElement>(
      `[data-web-shell-drop-choice-dialog] [data-drop-action="${action}"]`,
    );
    expect(button).not.toBeNull();
    act(() => button?.click());
  };

  afterEach(() => {
    uploadWorkspaceState.current = undefined;
  });

  it('enables the upload entry point when the capability is present', () => {
    uploadWorkspaceState.current = makeWorkspace(['workspace_file_upload']);
    const container = renderChatEditor({});
    expect(
      container.querySelector('[data-web-shell-upload-input]'),
    ).not.toBeNull();
  });

  it('uploads through an explicit Managed target without enabling daemon features', async () => {
    const metadata = { managedUpload: { source: 'managed-workspace' } };
    const client = {
      uploadWorkspaceFile: vi.fn(async () => ({
        kind: 'file_upload' as const,
        path: 'a.pdf',
        sizeBytes: 3,
        hash: `sha256:${'a'.repeat(64)}` as const,
      })),
    };
    const target = {
      client,
      targetKey: 'managed-workspace',
      maxBytes: 8 * 1024 * 1024,
      createReference: (path: string): WebShellComposerTag => ({
        id: `file:${path}`,
        kind: 'file',
        value: path,
        serialized: `@${path}`,
        metadata,
      }),
    };
    const container = renderChatEditor({
      workspaceFeaturesEnabled: false,
      attachmentsEnabled: false,
      fileUploadTarget: target,
    });
    const input = container.querySelector<HTMLInputElement>(
      '[data-web-shell-upload-input]',
    )!;
    expect(input).not.toBeNull();
    act(() => composerCoreState.onFileUploadRequest?.('.'));
    Object.defineProperty(input, 'files', {
      value: [new File(['pdf'], 'a.pdf')],
    });
    await act(async () =>
      input.dispatchEvent(new Event('change', { bubbles: true })),
    );
    expect(client.uploadWorkspaceFile).toHaveBeenCalledTimes(1);
    expect(composerCoreState.addTags).toHaveBeenCalledWith(
      [expect.objectContaining({ value: 'a.pdf', metadata })],
      { placement: 'inline', position: 'end' },
    );
    rerenderChatEditor(container, {
      workspaceFeaturesEnabled: false,
      fileUploadTarget: target,
      customization: { fileUploadEnabled: false },
    });
    expect(container.querySelector('[data-web-shell-upload-input]')).toBeNull();
  });

  it('fileUploadEnabled={false} force-disables even with the capability', () => {
    uploadWorkspaceState.current = makeWorkspace(['workspace_file_upload']);
    const container = renderChatEditor({
      customization: { fileUploadEnabled: false },
    });
    expect(container.querySelector('[data-web-shell-upload-input]')).toBeNull();
    expect(composerCoreState.onFileUploadRequest).toBeUndefined();
  });

  it('fileUploadEnabled={false} keeps attachment drag-and-drop enabled', () => {
    uploadWorkspaceState.current = makeWorkspace(['workspace_file_upload']);
    renderChatEditor({ customization: { fileUploadEnabled: false } });
    expect(latestComposerCoreOptions.current?.fileDragEnabled).toBe(true);
  });

  it('disables attachment drag feedback when attachments are disabled', () => {
    renderChatEditor({ attachmentsEnabled: false });
    expect(latestComposerCoreOptions.current?.fileDragEnabled).toBe(false);
  });

  it('does not advertise upload for an attach-only drop preference', () => {
    uploadWorkspaceState.current = makeWorkspace(['workspace_file_upload']);
    const container = renderChatEditor({
      customization: { fileDropAction: 'attach' },
    });
    dispatchDrag(
      container.querySelector('[data-web-shell-composer-editor]')!,
      'dragenter',
      ['Files'],
    );
    expect(container.querySelector('[data-upload-drag-active]')).toBeNull();
  });

  it('enables file drag-and-drop in the composer core by default', () => {
    uploadWorkspaceState.current = makeWorkspace(['workspace_file_upload']);
    renderChatEditor({});
    expect(latestComposerCoreOptions.current?.fileDragEnabled).toBe(true);
  });

  it('fileUploadEnabled={false} routes drops to attachments without asking', () => {
    const workspace = makeWorkspace(['workspace_file_upload']);
    uploadWorkspaceState.current = workspace;
    composerCoreState.imageDropCapture.mockImplementation((event: Event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    const container = renderChatEditor({
      customization: { fileUploadEnabled: false },
    });
    const editor = container.querySelector('[data-web-shell-composer-editor]')!;
    const drop = dispatchDrag(
      editor,
      'drop',
      ['Files'],
      [new File(['abc'], 'notes.txt')],
    );
    expect(drop.defaultPrevented).toBe(true);
    expect(composerCoreState.imageDropCapture).toHaveBeenCalledTimes(1);
    expect(
      document.querySelector('[data-web-shell-drop-choice-dialog]'),
    ).toBeNull();
    expect(workspace.client.uploadWorkspaceFile).not.toHaveBeenCalled();
    expect(composerCoreState.addTags).not.toHaveBeenCalled();
    expect(container.querySelector('[data-web-shell-upload-strip]')).toBeNull();
  });

  it.each([
    ['upload', true],
    ['attach', true],
    [undefined, false],
    ['attach', false],
  ] as const)(
    'routes default %s with attachments %s without asking',
    async (fileDropAction, attachmentsEnabled) => {
      const workspace = makeWorkspace(['workspace_file_upload']);
      workspace.client.uploadWorkspaceFile.mockResolvedValue({
        kind: 'file_upload',
        path: 'uploads/notes.txt',
        sizeBytes: 3,
        hash: `sha256:${'a'.repeat(64)}`,
      });
      uploadWorkspaceState.current = workspace;
      const container = renderChatEditor({
        attachmentsEnabled,
        customization: { fileDropAction, fileUploadDirectory: 'uploads' },
      });
      const files = [new File(['abc'], 'notes.txt')];
      const drop = dispatchDrag(
        container.querySelector('[data-web-shell-composer-editor]')!,
        'drop',
        ['Files'],
        files,
      );
      await act(async () => {
        await Promise.resolve();
      });
      expect(drop.defaultPrevented).toBe(true);
      expect(
        document.querySelector('[data-web-shell-drop-choice-dialog]'),
      ).toBeNull();
      expect(composerCoreState.focus).toHaveBeenCalled();
      if (fileDropAction === 'attach' && attachmentsEnabled) {
        expect(composerCoreState.ingestFiles).toHaveBeenCalledWith(files);
        expect(workspace.client.uploadWorkspaceFile).not.toHaveBeenCalled();
      } else {
        expect(workspace.client.uploadWorkspaceFile).toHaveBeenCalledTimes(1);
        expect(workspace.client.uploadWorkspaceFile).toHaveBeenCalledWith(
          expect.objectContaining({
            path: 'uploads/notes.txt',
            data: files[0],
          }),
        );
        expect(composerCoreState.ingestFiles).not.toHaveBeenCalled();
      }
    },
  );

  it('falls back to attachments when the preferred upload is unavailable', () => {
    uploadWorkspaceState.current = makeWorkspace([]);
    const container = renderChatEditor({
      customization: { fileDropAction: 'upload' },
    });
    dispatchDrag(
      container.querySelector('[data-web-shell-composer-editor]')!,
      'drop',
      ['Files'],
      [new File(['abc'], 'notes.txt')],
    );
    expect(composerCoreState.imageDropCapture).toHaveBeenCalledTimes(1);
    expect(
      document.querySelector('[data-web-shell-drop-choice-dialog]'),
    ).toBeNull();
  });

  it('cancels drops when neither destination is available', () => {
    const workspace = makeWorkspace([]);
    uploadWorkspaceState.current = workspace;
    const container = renderChatEditor({
      attachmentsEnabled: false,
      customization: { fileDropAction: 'upload' },
    });
    const onDrop = vi.fn();
    container.addEventListener('drop', onDrop);
    const drop = dispatchDrag(
      container.querySelector('[data-web-shell-composer-editor]')!,
      'drop',
      ['Files'],
      [new File(['abc'], 'notes.txt')],
    );
    expect(onDrop).toHaveBeenCalledTimes(1);
    expect(drop.defaultPrevented).toBe(true);
    expect(composerCoreState.imageDropCapture).not.toHaveBeenCalled();
    expect(composerCoreState.ingestFiles).not.toHaveBeenCalled();
    expect(workspace.client.uploadWorkspaceFile).not.toHaveBeenCalled();
    expect(
      document.querySelector('[data-web-shell-drop-choice-dialog]'),
    ).toBeNull();
  });

  it.each([
    { attachmentsEnabled: false },
    { customization: { fileDropAction: 'attach' as const } },
  ])('closes a pending choice when routing changes: %j', (props) => {
    const workspace = makeWorkspace(['workspace_file_upload']);
    uploadWorkspaceState.current = workspace;
    const container = renderChatEditor({});
    dispatchDrag(
      container.querySelector('[data-web-shell-composer-editor]')!,
      'drop',
      ['Files'],
      [new File(['abc'], 'notes.txt')],
    );
    expect(
      document.querySelector('[data-web-shell-drop-choice-dialog]'),
    ).not.toBeNull();
    rerenderChatEditor(container, props);
    expect(
      document.querySelector('[data-web-shell-drop-choice-dialog]'),
    ).toBeNull();
    expect(composerCoreState.ingestFiles).not.toHaveBeenCalled();
    expect(workspace.client.uploadWorkspaceFile).not.toHaveBeenCalled();
  });

  it('asks whether dropped files should be referenced or uploaded', () => {
    const workspace = makeWorkspace(['workspace_file_upload']);
    uploadWorkspaceState.current = workspace;
    const container = renderChatEditor({});
    const editor = container.querySelector('[data-web-shell-composer-editor]')!;
    const files = [new File(['png'], 'photo.png', { type: 'image/png' })];

    dispatchDrag(editor, 'drop', ['Files'], files);

    expect(
      document.querySelector('[data-web-shell-drop-choice-dialog]'),
    ).not.toBeNull();
    expect(composerCoreState.ingestFiles).not.toHaveBeenCalled();
    expect(workspace.client.uploadWorkspaceFile).not.toHaveBeenCalled();

    chooseDropAction('reference');
    expect(composerCoreState.ingestFiles).toHaveBeenCalledWith(files);
    expect(workspace.client.uploadWorkspaceFile).not.toHaveBeenCalled();
  });

  it('keeps the first drop while its choice dialog is open', () => {
    const workspace = makeWorkspace(['workspace_file_upload']);
    uploadWorkspaceState.current = workspace;
    const container = renderChatEditor({});
    const editor = container.querySelector('[data-web-shell-composer-editor]')!;
    const firstFiles = [new File(['a'], 'first.txt')];

    dispatchDrag(editor, 'drop', ['Files'], firstFiles);
    dispatchDrag(editor, 'drop', ['Files'], [new File(['b'], 'second.txt')]);
    chooseDropAction('reference');

    expect(composerCoreState.ingestFiles).toHaveBeenCalledTimes(1);
    expect(composerCoreState.ingestFiles).toHaveBeenCalledWith(firstFiles);
  });

  it('cancels a dropped-file choice without ingesting or uploading', () => {
    const workspace = makeWorkspace(['workspace_file_upload']);
    uploadWorkspaceState.current = workspace;
    const container = renderChatEditor({});
    const editor = container.querySelector('[data-web-shell-composer-editor]')!;

    dispatchDrag(editor, 'drop', ['Files'], [new File(['x'], 'notes.txt')]);
    chooseDropAction('cancel');

    expect(composerCoreState.ingestFiles).not.toHaveBeenCalled();
    expect(workspace.client.uploadWorkspaceFile).not.toHaveBeenCalled();
  });

  it('closes a dropped-file choice when the session target changes', () => {
    const workspace = makeWorkspace(['workspace_file_upload']);
    uploadWorkspaceState.current = workspace;
    const container = renderChatEditor({ sessionId: 'session-a' });
    const editor = container.querySelector('[data-web-shell-composer-editor]')!;

    dispatchDrag(editor, 'drop', ['Files'], [new File(['x'], 'notes.txt')]);
    expect(
      document.querySelector('[data-web-shell-drop-choice-dialog]'),
    ).not.toBeNull();

    rerenderChatEditor(container, { sessionId: 'session-b' });

    expect(
      document.querySelector('[data-web-shell-drop-choice-dialog]'),
    ).toBeNull();
    expect(composerCoreState.ingestFiles).not.toHaveBeenCalled();
    expect(workspace.client.uploadWorkspaceFile).not.toHaveBeenCalled();
  });

  it('lets an arbitrary file be referenced', () => {
    const workspace = makeWorkspace(['workspace_file_upload']);
    workspace.client.uploadWorkspaceFile.mockResolvedValue({
      kind: 'file_upload',
      path: 'uploaded-file',
      sizeBytes: 3,
      hash: `sha256:${'a'.repeat(64)}`,
    });
    uploadWorkspaceState.current = workspace;
    const container = renderChatEditor({});
    const editor = container.querySelector('[data-web-shell-composer-editor]')!;

    dispatchDrag(
      editor,
      'drop',
      ['Files'],
      [new File(['pdf'], 'report.pdf', { type: 'application/pdf' })],
    );

    expect(
      document.querySelector('[data-web-shell-drop-choice-dialog]'),
    ).not.toBeNull();
    chooseDropAction('reference');
    expect(composerCoreState.ingestFiles).toHaveBeenCalledWith([
      expect.objectContaining({ name: 'report.pdf' }),
    ]);
    expect(workspace.client.uploadWorkspaceFile).not.toHaveBeenCalled();
  });

  it('lets the attachment ingestion path decide whether a large file can be referenced', () => {
    const workspace = makeWorkspace(['workspace_file_upload']);
    uploadWorkspaceState.current = workspace;
    const container = renderChatEditor({});
    const editor = container.querySelector('[data-web-shell-composer-editor]')!;
    const files = [
      new File([new Uint8Array(512 * 1024 + 1)], 'large.txt', {
        type: 'text/plain',
      }),
    ];

    dispatchDrag(editor, 'drop', ['Files'], files);

    expect(
      document.querySelector<HTMLButtonElement>(
        '[data-drop-action="reference"]',
      )?.disabled,
    ).toBe(false);
    expect(workspace.client.uploadWorkspaceFile).not.toHaveBeenCalled();

    chooseDropAction('reference');
    expect(composerCoreState.ingestFiles).toHaveBeenCalledWith(files);
  });

  it('uploads dropped files into the configured directory', async () => {
    const workspace = makeWorkspace(['workspace_file_upload']);
    workspace.client.uploadWorkspaceFile.mockResolvedValue({
      kind: 'file_upload',
      path: 'uploads/notes.txt',
      sizeBytes: 3,
      hash: `sha256:${'b'.repeat(64)}`,
    });
    uploadWorkspaceState.current = workspace;
    const container = renderChatEditor({
      customization: { fileUploadDirectory: 'uploads' },
    });
    const editor = container.querySelector('[data-web-shell-composer-editor]')!;
    dispatchDrag(editor, 'drop', ['Files'], [new File(['abc'], 'notes.txt')]);
    chooseDropAction('upload');
    await act(async () => {});

    expect(workspace.client.uploadWorkspaceFile).toHaveBeenCalledTimes(1);
    expect(workspace.client.uploadWorkspaceFile.mock.calls[0][0].path).toBe(
      'uploads/notes.txt',
    );
    // The directory flows through the whole chain: request path, server
    // response, and the inserted @reference.
    expect(composerCoreState.addTags).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          kind: 'file',
          value: 'uploads/notes.txt',
        }),
      ],
      { placement: 'inline', position: 'end' },
    );
  });

  it('uploads dropped files to the workspace root by default', async () => {
    const workspace = makeWorkspace(['workspace_file_upload']);
    workspace.client.uploadWorkspaceFile.mockResolvedValue({
      kind: 'file_upload',
      path: 'notes.txt',
      sizeBytes: 3,
      hash: `sha256:${'d'.repeat(64)}`,
    });
    uploadWorkspaceState.current = workspace;
    const container = renderChatEditor({});
    const editor = container.querySelector('[data-web-shell-composer-editor]')!;
    dispatchDrag(editor, 'drop', ['Files'], [new File(['abc'], 'notes.txt')]);
    chooseDropAction('upload');
    await act(async () => {});

    expect(workspace.client.uploadWorkspaceFile).toHaveBeenCalledTimes(1);
    expect(workspace.client.uploadWorkspaceFile.mock.calls[0][0].path).toBe(
      'notes.txt',
    );
  });

  it('fileUploadEnabled={true} still requires the capability (AND, not override)', () => {
    // No workspace_file_upload capability: upload stays disabled even though
    // the host prop opts in — the prop does not bypass the capability check.
    uploadWorkspaceState.current = makeWorkspace([]);
    const container = renderChatEditor({
      customization: { fileUploadEnabled: true },
    });
    expect(container.querySelector('[data-web-shell-upload-input]')).toBeNull();
    expect(composerCoreState.onFileUploadRequest).toBeUndefined();
  });

  it('stays disabled without the capability and without the prop', () => {
    uploadWorkspaceState.current = makeWorkspace([]);
    const container = renderChatEditor({});
    expect(container.querySelector('[data-web-shell-upload-input]')).toBeNull();
    expect(composerCoreState.onFileUploadRequest).toBeUndefined();
  });

  it('stays disabled for an untrusted legacy-primary workspace', () => {
    uploadWorkspaceState.current = makeWorkspace(
      ['workspace_file_upload'],
      false,
    );
    const container = renderChatEditor({});
    expect(container.querySelector('[data-web-shell-upload-input]')).toBeNull();
    expect(composerCoreState.onFileUploadRequest).toBeUndefined();
  });

  it('does not intercept non-file drops', () => {
    uploadWorkspaceState.current = makeWorkspace(['workspace_file_upload']);
    const container = renderChatEditor({});
    const surface = container.querySelector(
      '[data-web-shell-composer-surface]',
    )!;
    const event = dispatchDrag(surface, 'drop', ['text/plain']);
    expect(event.defaultPrevented).toBe(false);
  });

  it('clears the file-drop overlay when dragleave omits data-transfer types', () => {
    uploadWorkspaceState.current = makeWorkspace(['workspace_file_upload']);
    const container = renderChatEditor({});
    const surface = container.querySelector(
      '[data-web-shell-composer-surface]',
    )!;
    dispatchDrag(surface, 'dragenter', ['Files']);
    expect(
      container.querySelector('[data-web-shell-upload-drop-overlay]'),
    ).not.toBeNull();

    dispatchDrag(surface, 'dragleave', []);
    expect(
      container.querySelector('[data-web-shell-upload-drop-overlay]'),
    ).toBeNull();
  });

  it('keeps the overlay until nested dragenter depth fully drains', () => {
    uploadWorkspaceState.current = makeWorkspace(['workspace_file_upload']);
    const container = renderChatEditor({});
    const surface = container.querySelector(
      '[data-web-shell-composer-surface]',
    )!;
    dispatchDrag(surface, 'dragenter', ['Files']);
    dispatchDrag(surface, 'dragenter', ['Files']);
    dispatchDrag(surface, 'dragleave', ['Files']);
    expect(
      container.querySelector('[data-web-shell-upload-drop-overlay]'),
    ).not.toBeNull();
    dispatchDrag(surface, 'dragleave', ['Files']);
    expect(
      container.querySelector('[data-web-shell-upload-drop-overlay]'),
    ).toBeNull();
  });

  it('clears the upload drag state on window dragend and blur', () => {
    uploadWorkspaceState.current = makeWorkspace(['workspace_file_upload']);
    const container = renderChatEditor({});
    const surface = container.querySelector(
      '[data-web-shell-composer-surface]',
    )!;
    for (const type of ['dragend', 'blur']) {
      dispatchDrag(surface, 'dragenter', ['Files']);
      expect(
        container.querySelector('[data-web-shell-upload-drop-overlay]'),
      ).not.toBeNull();
      act(() => {
        window.dispatchEvent(new Event(type));
      });
      expect(
        container.querySelector('[data-web-shell-upload-drop-overlay]'),
      ).toBeNull();
    }
  });

  it('suppresses the image-drag highlight while an upload drag is active', () => {
    uploadWorkspaceState.current = makeWorkspace(['workspace_file_upload']);
    composerCoreState.imageDragActive = true;
    const container = renderChatEditor({});
    const surface = container.querySelector(
      '[data-web-shell-composer-surface]',
    )!;
    expect(surface.getAttribute('data-image-drag-active')).toBe('true');

    dispatchDrag(surface, 'dragenter', ['Files']);
    expect(surface.getAttribute('data-upload-drag-active')).toBe('true');
    expect(surface.hasAttribute('data-image-drag-active')).toBe(false);

    dispatchDrag(surface, 'dragleave', ['Files']);
    expect(surface.hasAttribute('data-upload-drag-active')).toBe(false);
    expect(surface.getAttribute('data-image-drag-active')).toBe('true');
  });

  it('ignores file drag-and-drop while the composer is disabled', () => {
    const workspace = makeWorkspace(['workspace_file_upload']);
    uploadWorkspaceState.current = workspace;
    const container = renderChatEditor({ disabled: true });
    const surface = container.querySelector(
      '[data-web-shell-composer-surface]',
    )!;
    const editor = surface.querySelector('[data-web-shell-composer-editor]')!;

    dispatchDrag(editor, 'dragenter', ['Files']);
    expect(
      container.querySelector('[data-web-shell-upload-drop-overlay]'),
    ).toBeNull();

    const drop = dispatchDrag(
      editor,
      'drop',
      ['Files'],
      [new File(['abc'], 'report.txt')],
    );
    // Cancelled so the browser cannot navigate to the dropped file, but
    // nothing is ingested on any lane.
    expect(drop.defaultPrevented).toBe(true);
    expect(workspace.client.uploadWorkspaceFile).not.toHaveBeenCalled();
    expect(composerCoreState.addTags).not.toHaveBeenCalled();
    expect(composerCoreState.imageDropCapture).not.toHaveBeenCalled();
  });

  it('keeps capability-off file drops on the legacy image lane', () => {
    const workspace = makeWorkspace([]);
    uploadWorkspaceState.current = workspace;
    composerCoreState.imageDropCapture.mockImplementation((event: Event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    const container = renderChatEditor({});
    const editor = container.querySelector('[data-web-shell-composer-editor]')!;
    const drop = dispatchDrag(
      editor,
      'drop',
      ['Files'],
      [new File(['x'], 'notes.txt')],
    );
    expect(drop.defaultPrevented).toBe(true);
    expect(composerCoreState.imageDropCapture).toHaveBeenCalledTimes(1);
    expect(workspace.client.uploadWorkspaceFile).not.toHaveBeenCalled();
    expect(composerCoreState.addTags).not.toHaveBeenCalled();
    expect(container.querySelector('[data-web-shell-upload-strip]')).toBeNull();
  });

  it('lets every file in a mixed batch be referenced', () => {
    const workspace = makeWorkspace(['workspace_file_upload']);
    uploadWorkspaceState.current = workspace;
    const container = renderChatEditor({});
    const editor = container.querySelector('[data-web-shell-composer-editor]')!;
    const drop = dispatchDrag(
      editor,
      'drop',
      ['Files'],
      [
        new File(['png'], 'photo.png', { type: 'image/png' }),
        new File(['csv'], 'data.csv', { type: 'text/csv' }),
        new File(['pdf'], 'report.pdf', { type: 'application/pdf' }),
      ],
    );
    expect(drop.defaultPrevented).toBe(true);
    expect(composerCoreState.imageDropCapture).not.toHaveBeenCalled();
    expect(
      document.querySelector('[data-web-shell-drop-choice-dialog]'),
    ).not.toBeNull();
    chooseDropAction('reference');
    expect(composerCoreState.ingestFiles).toHaveBeenCalledWith([
      expect.objectContaining({ name: 'photo.png' }),
      expect.objectContaining({ name: 'data.csv' }),
      expect.objectContaining({ name: 'report.pdf' }),
    ]);
    expect(workspace.client.uploadWorkspaceFile).not.toHaveBeenCalled();
  });

  it('intercepts file drops before the editor and renders status above it', () => {
    const workspace = makeWorkspace(['workspace_file_upload'], true, 1);
    uploadWorkspaceState.current = workspace;
    const container = renderChatEditor({});
    const surface = container.querySelector(
      '[data-web-shell-composer-surface]',
    )!;
    const editor = surface.querySelector('[data-web-shell-composer-editor]')!;
    const editorDrop = vi.fn();
    editor.addEventListener('drop', editorDrop);
    const drop = dispatchDrag(
      editor,
      'drop',
      ['Files'],
      [new File(['xx'], 'large.txt')],
    );
    chooseDropAction('upload');

    const strip = container.querySelector('[data-web-shell-upload-strip]');
    expect(drop.defaultPrevented).toBe(true);
    expect(editorDrop).not.toHaveBeenCalled();
    expect(composerCoreState.imageDropCapture).not.toHaveBeenCalled();
    expect(composerCoreState.clearImageDragState).toHaveBeenCalledTimes(1);
    expect(strip).not.toBeNull();
    expect(strip?.nextElementSibling).toBe(surface);
    expect(surface.contains(strip)).toBe(false);
    // The daemon-advertised 1-byte cap must reach the size pre-check: the
    // 2-byte file fails locally and is never sent.
    expect(strip?.querySelector('[data-status="error"]')).not.toBeNull();
    expect(workspace.client.uploadWorkspaceFile).not.toHaveBeenCalled();
  });

  it('cancels file drops on the upload strip so the tab cannot navigate', () => {
    // The 1-byte cap yields a persistent error row without any HTTP call, so
    // the strip — which renders outside the drop-handling surface — exists.
    const workspace = makeWorkspace(['workspace_file_upload'], true, 1);
    uploadWorkspaceState.current = workspace;
    const container = renderChatEditor({});
    const editor = container.querySelector('[data-web-shell-composer-editor]')!;
    dispatchDrag(editor, 'drop', ['Files'], [new File(['xx'], 'large.txt')]);
    chooseDropAction('upload');
    const strip = container.querySelector('[data-web-shell-upload-strip]')!;
    expect(strip).not.toBeNull();

    // Without the shell-level guard the browser navigates the tab to a file
    // released over the strip, tearing down the SPA mid-turn.
    const dragOver = dispatchDrag(strip, 'dragover', ['Files']);
    expect(dragOver.defaultPrevented).toBe(true);
    const drop = dispatchDrag(
      strip,
      'drop',
      ['Files'],
      [new File(['yy'], 'other.txt')],
    );
    expect(drop.defaultPrevented).toBe(true);
    expect(workspace.client.uploadWorkspaceFile).not.toHaveBeenCalled();
  });

  it('uploads picker selections into the captured directory and inserts a tag', async () => {
    const onAttachmentPreview = vi.fn();
    const workspace = makeWorkspace(['workspace_file_upload']);
    workspace.client.uploadWorkspaceFile.mockResolvedValue({
      kind: 'file_upload',
      path: 'docs/notes.txt',
      sizeBytes: 3,
      hash: `sha256:${'a'.repeat(64)}`,
    });
    uploadWorkspaceState.current = workspace;
    const container = renderChatEditor({ onAttachmentPreview });
    const input = container.querySelector<HTMLInputElement>(
      '[data-web-shell-upload-input]',
    )!;

    // The @ panel's Upload item captures the browsed directory, then clicks
    // the hidden input.
    act(() => {
      composerCoreState.onFileUploadRequest?.('docs');
    });
    Object.defineProperty(input, 'files', {
      value: [new File(['abc'], 'notes.txt')],
      configurable: true,
    });
    // jsdom (like browsers) rejects non-empty programmatic values on file
    // inputs, so shadow the accessor to observe the handler's reset.
    let inputValue = 'C:\\fakepath\\notes.txt';
    Object.defineProperty(input, 'value', {
      configurable: true,
      get: () => inputValue,
      set: (next: string) => {
        inputValue = next;
      },
    });
    act(() => {
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(async () => {});

    // Clearing the input lets re-selecting the same file fire a new change
    // event in real browsers.
    expect(input.value).toBe('');

    expect(workspace.client.uploadWorkspaceFile).toHaveBeenCalledTimes(1);
    expect(workspace.client.uploadWorkspaceFile.mock.calls[0][0].path).toBe(
      'docs/notes.txt',
    );
    expect(composerCoreState.addTags).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          kind: 'file',
          value: 'docs/notes.txt',
        }),
      ],
      { placement: 'inline', position: 'end' },
    );
    act(() => {
      container
        .querySelector<HTMLElement>(
          '[data-status="done"] button[class*="uploadRowPreview"]',
        )
        ?.click();
    });
    expect(onAttachmentPreview).toHaveBeenCalledWith({
      name: 'notes.txt',
      workspacePath: 'docs/notes.txt',
    });
  });

  it('restores the removed mention when the upload picker is canceled', () => {
    uploadWorkspaceState.current = makeWorkspace(['workspace_file_upload']);
    const container = renderChatEditor({});
    const input = container.querySelector<HTMLInputElement>(
      '[data-web-shell-upload-input]',
    )!;

    // The @ panel passes a restore callback for the mention it deleted
    // before opening the picker; a canceled picker must invoke it exactly
    // once (one picker session, one undo).
    const restore = vi.fn();
    act(() => {
      composerCoreState.onFileUploadRequest?.('docs', restore);
    });
    act(() => {
      input.dispatchEvent(new Event('cancel'));
    });
    expect(restore).toHaveBeenCalledTimes(1);

    act(() => {
      input.dispatchEvent(new Event('cancel'));
    });
    expect(restore).toHaveBeenCalledTimes(1);
  });

  it('does not restore the mention once the picker produced a change', async () => {
    const workspace = makeWorkspace(['workspace_file_upload']);
    workspace.client.uploadWorkspaceFile.mockResolvedValue({
      kind: 'file_upload',
      path: 'notes.txt',
      sizeBytes: 3,
      hash: `sha256:${'a'.repeat(64)}`,
    });
    uploadWorkspaceState.current = workspace;
    const container = renderChatEditor({});
    const input = container.querySelector<HTMLInputElement>(
      '[data-web-shell-upload-input]',
    )!;

    const restore = vi.fn();
    act(() => {
      composerCoreState.onFileUploadRequest?.('docs', restore);
    });
    Object.defineProperty(input, 'files', {
      value: [new File(['abc'], 'notes.txt')],
      configurable: true,
    });
    act(() => {
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    // Flush the upload this change started: without it the pending promise
    // resolves after the test body (state updates outside act, a dismiss
    // timer firing into a later test), and every sibling test flushes too.
    await act(async () => {});
    act(() => {
      input.dispatchEvent(new Event('cancel'));
    });
    expect(restore).not.toHaveBeenCalled();
  });

  it('ignores picker changes whose captured target no longer matches', () => {
    const workspace = makeWorkspace(['workspace_file_upload']);
    uploadWorkspaceState.current = workspace;
    const container = renderChatEditor({});
    const input = container.querySelector<HTMLInputElement>(
      '[data-web-shell-upload-input]',
    )!;

    // The captured key never matches the current target when the picker was
    // not opened for it (e.g. the workspace switched while the OS picker
    // was open): the stale-target guard must block the upload.
    Object.defineProperty(input, 'files', {
      value: [new File(['abc'], 'notes.txt')],
      configurable: true,
    });
    let inputValue = 'C:\\fakepath\\notes.txt';
    Object.defineProperty(input, 'value', {
      configurable: true,
      get: () => inputValue,
      set: (next: string) => {
        inputValue = next;
      },
    });
    act(() => {
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });

    // Positive control: the handler ran (it always clears the input), so
    // the negative assertion proves the stale-target guard blocked it.
    expect(input.value).toBe('');
    expect(workspace.client.uploadWorkspaceFile).not.toHaveBeenCalled();
  });

  it('does not infer reference intent from an image file type', () => {
    const workspace = makeWorkspace(['workspace_file_upload']);
    uploadWorkspaceState.current = workspace;
    composerCoreState.imageDropCapture.mockImplementation((event: Event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    const container = renderChatEditor({});
    const editor = container.querySelector('[data-web-shell-composer-editor]')!;
    const drop = dispatchDrag(
      editor,
      'drop',
      ['Files'],
      [new File(['png'], 'photo.png', { type: 'image/png' })],
    );

    expect(drop.defaultPrevented).toBe(true);
    expect(composerCoreState.imageDropCapture).not.toHaveBeenCalled();
    expect(
      document.querySelector('[data-web-shell-drop-choice-dialog]'),
    ).not.toBeNull();
    expect(workspace.client.uploadWorkspaceFile).not.toHaveBeenCalled();
  });

  it('inserts a successful upload as an inline file tag', async () => {
    const workspace = makeWorkspace(['workspace_file_upload']);
    workspace.client.uploadWorkspaceFile.mockResolvedValue({
      kind: 'file_upload',
      path: 'report (1).txt',
      sizeBytes: 3,
      hash: `sha256:${'c'.repeat(64)}`,
    });
    uploadWorkspaceState.current = workspace;
    const container = renderChatEditor({});
    const editor = container.querySelector('[data-web-shell-composer-editor]')!;

    dispatchDrag(editor, 'drop', ['Files'], [new File(['abc'], 'report.txt')]);
    chooseDropAction('upload');
    await act(async () => {});

    expect(composerCoreState.addTags).toHaveBeenCalledWith(
      [
        {
          id: 'file:@report\\ \\(1\\).txt',
          kind: 'file',
          value: 'report (1).txt',
          serialized: '@report\\ \\(1\\).txt',
        },
      ],
      { placement: 'inline', position: 'end' },
    );
    // The strip must explain why the final name differs from the drop.
    const row = container.querySelector(
      '[data-web-shell-upload-strip] [data-status="done"]',
    );
    expect(row?.textContent).toContain('Saved as report (1).txt');
    expect(
      row?.querySelector('[title="Saved as report (1).txt"]'),
    ).not.toBeNull();
  });

  it('shows the plain Uploaded copy when the file kept its name', async () => {
    const workspace = makeWorkspace(['workspace_file_upload']);
    workspace.client.uploadWorkspaceFile.mockResolvedValue({
      kind: 'file_upload',
      path: 'report.txt',
      sizeBytes: 3,
      hash: `sha256:${'e'.repeat(64)}`,
    });
    uploadWorkspaceState.current = workspace;
    const container = renderChatEditor({});
    const editor = container.querySelector('[data-web-shell-composer-editor]')!;

    dispatchDrag(editor, 'drop', ['Files'], [new File(['abc'], 'report.txt')]);
    chooseDropAction('upload');
    await act(async () => {});

    const row = container.querySelector(
      '[data-web-shell-upload-strip] [data-status="done"]',
    );
    expect(row?.textContent).toContain('Uploaded');
    expect(row?.textContent).not.toContain('Saved as');
  });

  it('falls back to the 50 MiB default when a capable daemon omits the limit', async () => {
    const workspace = {
      client: { uploadWorkspaceFile: vi.fn() },
      capabilities: {
        features: ['workspace_file_upload'],
        workspaces: [{ cwd: '/workspace', primary: true, trusted: true }],
      },
    };
    workspace.client.uploadWorkspaceFile.mockResolvedValue({
      kind: 'file_upload',
      path: 'small.txt',
      sizeBytes: 2,
      hash: `sha256:${'a'.repeat(64)}`,
    });
    uploadWorkspaceState.current = workspace;
    const container = renderChatEditor({});
    const editor = container.querySelector('[data-web-shell-composer-editor]')!;

    const oversized = new File(['x'], 'big.bin');
    Object.defineProperty(oversized, 'size', {
      value: 50 * 1024 * 1024 + 1,
    });
    dispatchDrag(
      editor,
      'drop',
      ['Files'],
      [oversized, new File(['ok'], 'small.txt')],
    );
    chooseDropAction('upload');
    await act(async () => {});

    const strip = container.querySelector('[data-web-shell-upload-strip]');
    expect(strip?.textContent).toContain(
      'File exceeds the 50 MiB upload limit',
    );
    expect(workspace.client.uploadWorkspaceFile).toHaveBeenCalledTimes(1);
    expect(workspace.client.uploadWorkspaceFile.mock.calls[0][0].path).toBe(
      'small.txt',
    );
  });

  it('skips dropped folders instead of publishing phantom files', async () => {
    const workspace = makeWorkspace(['workspace_file_upload']);
    workspace.client.uploadWorkspaceFile.mockResolvedValue({
      kind: 'file_upload',
      path: 'data.csv',
      sizeBytes: 3,
      hash: `sha256:${'a'.repeat(64)}`,
    });
    uploadWorkspaceState.current = workspace;
    const container = renderChatEditor({});
    const editor = container.querySelector('[data-web-shell-composer-editor]')!;
    const folder = new File([], 'myfolder');
    const file = new File(['csv'], 'data.csv', { type: 'text/csv' });
    const drop = dispatchDrag(
      editor,
      'drop',
      ['Files'],
      [folder, file],
      [{ file: folder, isDirectory: true }, { file }],
    );
    chooseDropAction('upload');
    await act(async () => {});

    expect(drop.defaultPrevented).toBe(true);
    expect(workspace.client.uploadWorkspaceFile).toHaveBeenCalledTimes(1);
    expect(workspace.client.uploadWorkspaceFile.mock.calls[0][0].path).toBe(
      'data.csv',
    );
    expect(composerCoreState.addTags).toHaveBeenCalledTimes(1);
  });

  it('routes folder-only drops to the image lane without uploading', () => {
    const workspace = makeWorkspace(['workspace_file_upload']);
    uploadWorkspaceState.current = workspace;
    const container = renderChatEditor({});
    const editor = container.querySelector('[data-web-shell-composer-editor]')!;
    const folder = new File([], 'myfolder');
    dispatchDrag(
      editor,
      'drop',
      ['Files'],
      [folder],
      [{ file: folder, isDirectory: true }],
    );

    expect(composerCoreState.imageDropCapture).toHaveBeenCalledTimes(1);
    expect(workspace.client.uploadWorkspaceFile).not.toHaveBeenCalled();
  });

  it('gates the composer submit while an upload is in flight', async () => {
    const workspace = makeWorkspace(['workspace_file_upload']);
    let resolveUpload!: (
      value: Awaited<ReturnType<typeof workspace.client.uploadWorkspaceFile>>,
    ) => void;
    workspace.client.uploadWorkspaceFile.mockReturnValue(
      new Promise((resolve) => {
        resolveUpload = resolve;
      }),
    );
    uploadWorkspaceState.current = workspace;
    const container = renderChatEditor({});
    const editor = container.querySelector('[data-web-shell-composer-editor]')!;
    expect(composerCoreState.workspaceUploadBusy).toBe(false);

    dispatchDrag(editor, 'drop', ['Files'], [new File(['abc'], 'notes.txt')]);
    chooseDropAction('upload');
    await act(async () => {});
    expect(workspace.client.uploadWorkspaceFile).toHaveBeenCalledTimes(1);
    expect(composerCoreState.workspaceUploadBusy).toBe(true);

    await act(async () => {
      resolveUpload({
        kind: 'file_upload',
        path: 'notes.txt',
        sizeBytes: 3,
        hash: `sha256:${'a'.repeat(64)}`,
      });
    });
    expect(composerCoreState.workspaceUploadBusy).toBe(false);
  });

  it('cancels an in-flight upload when the session switches', async () => {
    const workspace = makeWorkspace(['workspace_file_upload']);
    let signal: AbortSignal | undefined;
    workspace.client.uploadWorkspaceFile.mockImplementation((req) => {
      signal = req.signal;
      return new Promise(() => {});
    });
    uploadWorkspaceState.current = workspace;
    composerCoreState.addTags.mockClear();
    const container = renderChatEditor({ sessionId: 'session-a' });
    const editor = container.querySelector('[data-web-shell-composer-editor]')!;

    dispatchDrag(editor, 'drop', ['Files'], [new File(['abc'], 'notes.txt')]);
    chooseDropAction('upload');
    await act(async () => {});
    expect(workspace.client.uploadWorkspaceFile).toHaveBeenCalledTimes(1);
    expect(
      container.querySelector('[data-web-shell-upload-strip]'),
    ).not.toBeNull();

    // Same workspace, different session: the shared ChatEditor now shows
    // session B's draft, so session A's upload must be canceled instead of
    // appending its @file reference to session B's draft on completion.
    rerenderChatEditor(container, { sessionId: 'session-b' });
    await act(async () => {});
    expect(signal?.aborted).toBe(true);
    expect(container.querySelector('[data-web-shell-upload-strip]')).toBeNull();

    await act(async () => {});
    expect(composerCoreState.addTags).not.toHaveBeenCalled();
  });

  it('blocks a picker selection after switching sessions', async () => {
    const workspace = makeWorkspace(['workspace_file_upload']);
    uploadWorkspaceState.current = workspace;
    const container = renderChatEditor({ sessionId: 'session-a' });
    const input = container.querySelector<HTMLInputElement>(
      '[data-web-shell-upload-input]',
    )!;
    const restore = vi.fn();
    act(() => {
      composerCoreState.onFileUploadRequest?.('docs', restore);
    });

    rerenderChatEditor(container, { sessionId: 'session-b' });
    // The target switch flushed the pending restore synchronously, handing
    // the typed query back to session A's draft BEFORE the swap persists it;
    // the later picker event must find nothing left to restore.
    expect(restore).toHaveBeenCalledOnce();

    Object.defineProperty(input, 'files', {
      value: [new File(['abc'], 'notes.txt')],
      configurable: true,
    });
    act(() => {
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(async () => {});

    expect(workspace.client.uploadWorkspaceFile).not.toHaveBeenCalled();
    expect(restore).toHaveBeenCalledOnce();
  });

  it('restores the mention when every picker selection is locally rejected', async () => {
    const workspace = makeWorkspace(['workspace_file_upload']);
    uploadWorkspaceState.current = workspace;
    const container = renderChatEditor({});
    const input = container.querySelector<HTMLInputElement>(
      '[data-web-shell-upload-input]',
    )!;

    const restore = vi.fn();
    act(() => {
      composerCoreState.onFileUploadRequest?.('docs', restore);
    });
    const oversized = new File(['x'], 'big.bin');
    Object.defineProperty(oversized, 'size', {
      value: 50 * 1024 * 1024 + 1,
    });
    Object.defineProperty(input, 'files', {
      value: [oversized],
      configurable: true,
    });
    act(() => {
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(async () => {});

    // Nothing was queued, so the picker closed without any upload and the
    // consumed restore must give the typed query back.
    expect(workspace.client.uploadWorkspaceFile).not.toHaveBeenCalled();
    expect(restore).toHaveBeenCalledTimes(1);
  });

  describe('qualified upload targeting', () => {
    const makeQualifiedWorkspace = (
      features: string[],
      workspaces: Array<{ cwd: string; primary: boolean; trusted: boolean }>,
    ) => {
      const qualifiedClient = { uploadWorkspaceFile: vi.fn() };
      qualifiedClient.uploadWorkspaceFile.mockResolvedValue({
        kind: 'file_upload',
        path: 'report.txt',
        sizeBytes: 3,
        hash: `sha256:${'a'.repeat(64)}`,
      });
      const workspaceByCwd = vi.fn(() => qualifiedClient);
      const workspace = {
        client: { uploadWorkspaceFile: vi.fn(), workspaceByCwd },
        capabilities: {
          features,
          limits: { maxWorkspaceFileUploadBytes: 50 * 1024 * 1024 },
          workspaces,
        },
      };
      return { workspace, qualifiedClient, workspaceByCwd };
    };
    const qualifiedFeatures = [
      'workspace_file_upload',
      'workspace_qualified_rest_core',
    ];
    const primaryAndSecondary = [
      { cwd: '/workspace', primary: true, trusted: true },
      { cwd: '/secondary', primary: false, trusted: true },
    ];

    it('routes the upload through the qualified client for a trusted cwd match', async () => {
      const { workspace, qualifiedClient, workspaceByCwd } =
        makeQualifiedWorkspace(qualifiedFeatures, primaryAndSecondary);
      uploadWorkspaceState.current = workspace;
      const container = renderChatEditor({ atWorkspaceCwd: '/secondary' });
      expect(
        container.querySelector('[data-web-shell-upload-input]'),
      ).not.toBeNull();
      const editor = container.querySelector(
        '[data-web-shell-composer-editor]',
      )!;

      dispatchDrag(
        editor,
        'drop',
        ['Files'],
        [new File(['abc'], 'report.txt')],
      );
      chooseDropAction('upload');
      await act(async () => {});

      expect(workspaceByCwd).toHaveBeenCalledWith('/secondary');
      expect(qualifiedClient.uploadWorkspaceFile).toHaveBeenCalledTimes(1);
      expect(workspace.client.uploadWorkspaceFile).not.toHaveBeenCalled();
    });

    it('stays disabled without the qualified-rest capability', () => {
      const { workspace } = makeQualifiedWorkspace(
        ['workspace_file_upload'],
        primaryAndSecondary,
      );
      uploadWorkspaceState.current = workspace;
      const container = renderChatEditor({ atWorkspaceCwd: '/secondary' });
      expect(
        container.querySelector('[data-web-shell-upload-input]'),
      ).toBeNull();
    });

    it('stays disabled when the cwd matches more than one workspace', () => {
      const { workspace } = makeQualifiedWorkspace(qualifiedFeatures, [
        { cwd: '/secondary', primary: false, trusted: true },
        { cwd: '/secondary', primary: false, trusted: true },
      ]);
      uploadWorkspaceState.current = workspace;
      const container = renderChatEditor({ atWorkspaceCwd: '/secondary' });
      expect(
        container.querySelector('[data-web-shell-upload-input]'),
      ).toBeNull();
    });

    it('stays disabled when the matching workspace is untrusted', () => {
      const { workspace } = makeQualifiedWorkspace(qualifiedFeatures, [
        { cwd: '/workspace', primary: true, trusted: true },
        { cwd: '/secondary', primary: false, trusted: false },
      ]);
      uploadWorkspaceState.current = workspace;
      const container = renderChatEditor({ atWorkspaceCwd: '/secondary' });
      expect(
        container.querySelector('[data-web-shell-upload-input]'),
      ).toBeNull();
    });

    it('blocks a picker upload after the target workspace switched', async () => {
      const { workspace, qualifiedClient } = makeQualifiedWorkspace(
        qualifiedFeatures,
        primaryAndSecondary,
      );
      uploadWorkspaceState.current = workspace;
      const container = renderChatEditor({});
      const input = container.querySelector<HTMLInputElement>(
        '[data-web-shell-upload-input]',
      )!;

      // The picker opens against the primary target, then the workspace
      // selection switches while the OS picker (which does not block the
      // page) is still open.
      act(() => {
        composerCoreState.onFileUploadRequest?.('docs');
      });
      rerenderChatEditor(container, { atWorkspaceCwd: '/secondary' });
      // Premise pin: the switched-to target keeps the input mounted; an
      // unmounted input would make the dispatch below vacuous.
      expect(
        container.querySelector('[data-web-shell-upload-input]'),
      ).not.toBeNull();

      Object.defineProperty(input, 'files', {
        value: [new File(['abc'], 'notes.txt')],
        configurable: true,
      });
      let inputValue = 'C:\\fakepath\\notes.txt';
      Object.defineProperty(input, 'value', {
        configurable: true,
        get: () => inputValue,
        set: (next: string) => {
          inputValue = next;
        },
      });
      act(() => {
        input.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await act(async () => {});

      // Positive control: the handler ran (it always clears the input), so
      // the negative assertions prove the stale-target guard blocked it.
      expect(input.value).toBe('');
      expect(workspace.client.uploadWorkspaceFile).not.toHaveBeenCalled();
      expect(qualifiedClient.uploadWorkspaceFile).not.toHaveBeenCalled();
    });

    it('restores the mention query when the stale-target guard blocks the picker', async () => {
      const { workspace, qualifiedClient } = makeQualifiedWorkspace(
        qualifiedFeatures,
        primaryAndSecondary,
      );
      uploadWorkspaceState.current = workspace;
      const container = renderChatEditor({});
      const input = container.querySelector<HTMLInputElement>(
        '[data-web-shell-upload-input]',
      )!;

      const restore = vi.fn();
      act(() => {
        composerCoreState.onFileUploadRequest?.('docs', restore);
      });
      rerenderChatEditor(container, { atWorkspaceCwd: '/secondary' });

      Object.defineProperty(input, 'files', {
        value: [new File(['abc'], 'notes.txt')],
        configurable: true,
      });
      let inputValue = 'C:\\fakepath\\notes.txt';
      Object.defineProperty(input, 'value', {
        configurable: true,
        get: () => inputValue,
        set: (next: string) => {
          inputValue = next;
        },
      });
      act(() => {
        input.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await act(async () => {});

      expect(qualifiedClient.uploadWorkspaceFile).not.toHaveBeenCalled();
      // The guard blocked the upload, but the deleted mention query must
      // come back instead of vanishing silently.
      expect(restore).toHaveBeenCalledTimes(1);
    });
  });
});

describe('ChatEditor Workflow mode', () => {
  const ready = {
    workflowModeStatus: 'ready' as const,
    workflowMode: { requested: true, available: true, effective: true },
  };
  const workflowSwitch = (container: HTMLElement) =>
    container.querySelector<HTMLElement>(
      '[data-web-shell-workflow-switch] [role="switch"]',
    );

  it('moves Workflow into the menu and keeps it usable during a running response', async () => {
    const onWorkflowModeChange = vi.fn();
    const container = renderChatEditor({
      ...ready,
      isRunning: true,
      disabled: true,
      visibleToolbarActions: ['addMenu', 'plan', 'workflowMode', 'model'],
      onTogglePlan: vi.fn(),
      onWorkflowModeChange,
    });
    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="composer-add-menu-trigger"]',
    )!;
    expect(trigger.disabled).toBe(false);
    await act(async () =>
      trigger.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      ),
    );
    const portal = mounted.find(
      (entry) => entry.container === container,
    )!.portalRoot;
    const control = portal.querySelector<HTMLElement>(
      '[data-testid="composer-add-menu-workflow"]',
    )!;
    expect(control.getAttribute('aria-checked')).toBe('true');
    expect(control.getAttribute('data-disabled')).toBeNull();
    expect(
      portal.querySelector('[data-testid="composer-add-menu-file"]'),
    ).toBeNull();
    await act(async () => control.click());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(onWorkflowModeChange).toHaveBeenCalledExactlyOnceWith(false);
    expect(composerCoreState.submitText).not.toHaveBeenCalled();
  });

  it('shows a dismissible chip while Workflow is requested, even mid-response', () => {
    const onWorkflowModeChange = vi.fn();
    const props = {
      ...ready,
      isRunning: true,
      disabled: true,
      visibleToolbarActions: ['addMenu', 'workflowMode', 'model'] as const,
      onWorkflowModeChange,
    };
    const container = renderChatEditor(props);
    const chip = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-workflow-chip]',
    )!;
    expect(chip.getAttribute('aria-pressed')).toBe('true');
    expect(chip.getAttribute('aria-disabled')).toBeNull();
    expect(chip.hasAttribute('data-unavailable')).toBe(false);
    act(() => chip.click());
    expect(onWorkflowModeChange).toHaveBeenCalledExactlyOnceWith(false);

    rerenderChatEditor(container, {
      ...props,
      workflowMode: { requested: false, available: true, effective: false },
    });
    expect(
      container.querySelector('[data-web-shell-workflow-chip]'),
    ).toBeNull();
  });

  it('keeps the zh-CN workflow chip visible text a substring of its accessible name', () => {
    const container = renderChatEditor({
      ...ready,
      language: 'zh-CN',
      visibleToolbarActions: ['addMenu', 'workflowMode', 'model'],
      onWorkflowModeChange: vi.fn(),
    });
    const chip = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-workflow-chip]',
    )!;
    const aria = chip.getAttribute('aria-label') ?? '';
    expect(aria).toBe('工作流模式');
    expect(chip.textContent?.trim()).toBe('工作流');
    expect(aria).toContain(chip.textContent!.trim());
  });

  it('keeps the chip dismissible but marked while the requested mode is unavailable', () => {
    const onWorkflowModeChange = vi.fn();
    const container = renderChatEditor({
      workflowModeStatus: 'ready',
      workflowMode: {
        requested: true,
        available: false,
        effective: false,
        reason: 'workflow_unavailable',
      },
      visibleToolbarActions: ['addMenu', 'workflowMode'],
      onWorkflowModeChange,
    });
    const chip = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-workflow-chip]',
    )!;
    expect(chip.hasAttribute('data-unavailable')).toBe(true);
    act(() => chip.click());
    expect(onWorkflowModeChange).toHaveBeenCalledExactlyOnceWith(false);
  });

  it('makes the chip inert while a Workflow write is pending', () => {
    const onWorkflowModeChange = vi.fn();
    const container = renderChatEditor({
      ...ready,
      workflowModePending: true,
      visibleToolbarActions: ['addMenu', 'workflowMode'],
      onWorkflowModeChange,
    });
    const chip = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-workflow-chip]',
    )!;
    expect(chip.getAttribute('aria-disabled')).toBe('true');
    act(() => chip.click());
    expect(onWorkflowModeChange).not.toHaveBeenCalled();
  });

  it('hands focus to the composer when the focused chip goes away', () => {
    const props = {
      ...ready,
      visibleToolbarActions: ['addMenu', 'workflowMode'] as const,
      onWorkflowModeChange: vi.fn(),
    };
    const container = renderChatEditor(props);
    const chip = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-workflow-chip]',
    )!;
    act(() => chip.focus());
    composerCoreState.focus.mockClear();
    rerenderChatEditor(container, {
      ...props,
      workflowMode: { requested: false, available: true, effective: false },
    });
    expect(composerCoreState.focus).toHaveBeenCalled();
  });

  it('keeps a Workflow switch when the host excludes the add menu', () => {
    const container = renderChatEditor({
      ...ready,
      visibleToolbarActions: ['workflowMode', 'model'],
    });
    expect(
      container.querySelector('[data-testid="composer-add-menu-trigger"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-web-shell-workflow-chip]'),
    ).toBeNull();
    expect(workflowSwitch(container)).not.toBeNull();
  });

  it('keeps Workflow dismissible from the switch when the host owns the add menu', () => {
    const onWorkflowModeChange = vi.fn();
    const container = renderChatEditor({
      ...ready,
      customization: { hostOwnsAddMenu: true },
      visibleToolbarActions: ['addMenu', 'workflowMode'],
      onWorkflowModeChange,
    });
    expect(
      container.querySelector('[data-testid="composer-add-menu-trigger"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-web-shell-workflow-chip]'),
    ).toBeNull();
    const control = workflowSwitch(container)!;
    expect(control.getAttribute('aria-checked')).toBe('true');
    expect(control.disabled).toBe(false);
    act(() => control.click());
    expect(onWorkflowModeChange).toHaveBeenCalledExactlyOnceWith(false);
  });

  it('lets the host turn Workflow back on from the switch', () => {
    const onWorkflowModeChange = vi.fn();
    const container = renderChatEditor({
      workflowModeStatus: 'ready',
      workflowMode: { requested: false, available: true, effective: false },
      customization: { hostOwnsAddMenu: true },
      visibleToolbarActions: ['addMenu', 'workflowMode'],
      onWorkflowModeChange,
    });
    const control = workflowSwitch(container)!;
    expect(control.getAttribute('aria-checked')).toBe('false');
    act(() => control.click());
    expect(onWorkflowModeChange).toHaveBeenCalledExactlyOnceWith(true);
  });

  it('keeps no switch while the add menu holds the Workflow entry', () => {
    const container = renderChatEditor({
      ...ready,
      visibleToolbarActions: ['addMenu', 'workflowMode'],
      onWorkflowModeChange: vi.fn(),
    });
    expect(workflowSwitch(container)).toBeNull();
  });

  it.each([
    {
      name: 'allowed and supported',
      allowWorkflow: true,
      status: 'ready' as const,
      visible: true,
    },
    {
      name: 'excluded by the host',
      allowWorkflow: false,
      status: 'ready' as const,
      visible: false,
    },
    {
      name: 'unsupported',
      allowWorkflow: true,
      status: 'unsupported' as const,
      visible: false,
    },
    {
      name: 'not reported',
      allowWorkflow: true,
      status: undefined,
      visible: false,
    },
  ])(
    'checks the opened menu when Workflow is $name',
    async ({ allowWorkflow, status, visible }) => {
      const onWorkflowModeChange = vi.fn();
      const container = renderChatEditor({
        ...ready,
        workflowModeStatus: status,
        visibleToolbarActions: allowWorkflow
          ? ['addMenu', 'workflowMode']
          : ['addMenu'],
        onWorkflowModeChange,
      });
      const trigger = container.querySelector<HTMLButtonElement>(
        '[data-testid="composer-add-menu-trigger"]',
      )!;
      await act(async () =>
        trigger.dispatchEvent(
          new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
        ),
      );
      const portal = mounted.find(
        (entry) => entry.container === container,
      )!.portalRoot;
      expect(portal.querySelector('[role="menu"]')).not.toBeNull();
      const row = portal.querySelector<HTMLElement>(
        '[data-testid="composer-add-menu-workflow"]',
      );
      expect(Boolean(row)).toBe(visible);
      if (row) {
        expect(row.getAttribute('role')).toBe('menuitemcheckbox');
        expect(row.getAttribute('aria-checked')).toBe('true');
        await act(async () => row.click());
        await act(
          async () => new Promise((resolve) => setTimeout(resolve, 50)),
        );
        expect(onWorkflowModeChange).toHaveBeenCalledExactlyOnceWith(false);
      } else {
        expect(onWorkflowModeChange).not.toHaveBeenCalled();
      }
    },
  );
});

describe('ChatEditor composerIntegrations boundary', () => {
  it('omits voice, live voice, and branch picker when composerIntegrations is not provided', () => {
    const container = renderChatEditor({
      visibleToolbarActions: ['voice', 'gitBranch'],
      gitBranch: 'main',
      composerIntegrations: undefined,
    });

    expect(container.querySelector('[data-testid="voice-button"]')).toBeNull();
    expect(
      container.querySelector('[data-testid="live-voice-button"]'),
    ).toBeNull();
    expect(container.querySelector('[data-testid="branch-picker"]')).toBeNull();
    expect(
      container.querySelector('[data-toolbar-measure="gitBranch:expanded"]'),
    ).toBeNull();
  });

  it('still renders GitModePopover when gitModeIntent is provided without BranchPickerPopover', () => {
    const container = renderChatEditor({
      visibleToolbarActions: ['gitBranch'],
      gitBranch: 'main',
      gitModeIntent: { mode: 'current' },
      onGitModeIntentChange: vi.fn(),
      composerIntegrations: undefined,
    });

    expect(container.querySelector('[data-testid="branch-picker"]')).toBeNull();
    expect(
      container.querySelector('[data-testid="git-mode-chip"]'),
    ).not.toBeNull();
  });

  it('injects only the voice button when only VoiceButton is provided', () => {
    const container = renderChatEditor({
      visibleToolbarActions: ['voice'],
      composerIntegrations: { VoiceButton: TestVoiceButton },
    });

    expect(
      container.querySelector('[data-testid="voice-button"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="live-voice-button"]'),
    ).toBeNull();
  });

  it('injects only live voice when only LiveVoiceButton is provided', () => {
    const container = renderChatEditor({
      visibleToolbarActions: ['voice'],
      composerIntegrations: { LiveVoiceButton: TestLiveVoiceButton },
    });

    expect(
      container.querySelector('[data-testid="live-voice-button"]'),
    ).not.toBeNull();
    expect(container.querySelector('[data-testid="voice-button"]')).toBeNull();
  });

  it('injects only the branch picker when only BranchPickerPopover is provided', () => {
    const container = renderChatEditor({
      visibleToolbarActions: ['voice', 'gitBranch'],
      gitBranch: 'main',
      composerIntegrations: { BranchPickerPopover: TestBranchPickerPopover },
    });

    expect(
      container.querySelector('[data-testid="branch-picker"]'),
    ).not.toBeNull();
    expect(container.querySelector('[data-testid="voice-button"]')).toBeNull();
    expect(
      container.querySelector('[data-testid="live-voice-button"]'),
    ).toBeNull();
  });

  it('resets active voice state when VoiceButton integration is removed', () => {
    const container = renderChatEditor({
      visibleToolbarActions: ['voice'],
      composerIntegrations: TEST_COMPOSER_INTEGRATIONS,
    });
    const entry = mounted.find((item) => item.container === container)!;

    act(() => voiceButtonState.onActiveChange?.(true));
    const submitBefore = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-composer-submit]',
    )!;
    expect(submitBefore.disabled).toBe(false);

    renderChatEditorInto(entry.root, entry.portalRoot, {
      visibleToolbarActions: ['voice'],
      composerIntegrations: undefined,
    });

    expect(container.querySelector('[data-testid="voice-button"]')).toBeNull();
    const submitAfter = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-composer-submit]',
    )!;
    expect(submitAfter.disabled).toBe(true);
  });

  it('notifies onSubmitBlockedChange across submitBlocked, submitPreparing, and unmount', () => {
    const onSubmitBlockedChange = vi.fn();
    const container = renderChatEditor({ onSubmitBlockedChange });
    const entry = mounted.find((item) => item.container === container)!;
    expect(onSubmitBlockedChange).toHaveBeenLastCalledWith(false);

    composerCoreState.submitBlocked = true;
    renderChatEditorInto(entry.root, entry.portalRoot, {
      onSubmitBlockedChange,
    });
    expect(onSubmitBlockedChange).toHaveBeenLastCalledWith(true);

    composerCoreState.submitBlocked = false;
    composerCoreState.submitPreparing = true;
    renderChatEditorInto(entry.root, entry.portalRoot, {
      onSubmitBlockedChange,
    });
    expect(onSubmitBlockedChange).toHaveBeenLastCalledWith(true);

    act(() => entry.root.unmount());
    mounted.splice(mounted.indexOf(entry), 1);
    expect(onSubmitBlockedChange).toHaveBeenLastCalledWith(false);
  });

  it('bridges collapsed voice availability, inserts without focusing to auto-expand, and keeps Direct Send collapsed via flush', async () => {
    const slot = document.createElement('div');
    document.body.appendChild(slot);
    const onStateChange = vi.fn();
    const onTranscriptInserted = vi.fn();
    liveVoiceState.supported = true;
    liveVoiceState.active = true;

    renderChatEditor({
      sessionId: 'session-collapsed-1',
      visibleToolbarActions: ['voice'],
      composerIntegrations: TEST_COMPOSER_INTEGRATIONS,
      liveVoicePortalContainer: slot,
      collapsedVoice: {
        livePortalVariant: 'collapsed',
        voicePortalContainer: slot,
        onStateChange,
        onTranscriptInserted,
      },
    });
    const entry = mounted[mounted.length - 1]!;

    expect(liveVoiceState.portalVariant).toBe('collapsed');
    expect(voiceButtonState.portalContainer).toBe(slot);
    expect(voiceButtonState.portalVariant).toBe('collapsed');

    act(() => {
      voiceButtonState.onAvailableChange?.(true);
      voiceButtonState.onActiveChange?.(true);
    });
    expect(onStateChange).toHaveBeenLastCalledWith({
      voiceAvailable: true,
      voiceActive: true,
      liveAvailable: true,
      liveActive: true,
    });

    // Normal dictation stop while collapsed: insert text WITHOUT focusing the
    // textarea and invoke onTranscriptInserted to expand the composer.
    composerCoreState.focus.mockClear();
    composerCoreState.insertText.mockClear();
    act(() => voiceButtonState.onInsert?.('hello from collapsed mic'));
    expect(composerCoreState.insertText).toHaveBeenCalledWith(
      'hello from collapsed mic ',
    );
    expect(composerCoreState.focus).not.toHaveBeenCalled();
    expect(onTranscriptInserted).toHaveBeenCalledOnce();

    // Collapsed Direct Send: calls core.submitText, and prepareSubmit flushes
    // without focusing or expanding.
    onTranscriptInserted.mockClear();
    composerCoreState.focus.mockClear();
    composerCoreState.insertText.mockClear();
    voiceButtonState.flush.mockResolvedValue('direct send phrase');
    act(() => voiceButtonState.onSend?.());
    expect(composerCoreState.submitText).toHaveBeenCalledOnce();
    const prepareSubmit = latestComposerCoreOptions.current?.prepareSubmit as
      | (() => Promise<void>)
      | undefined;
    expect(prepareSubmit).toBeTypeOf('function');
    await act(async () => {
      await prepareSubmit!();
    });
    expect(voiceButtonState.flush).toHaveBeenCalledOnce();
    expect(composerCoreState.insertText).toHaveBeenCalledWith(
      'direct send phrase ',
    );
    expect(composerCoreState.focus).not.toHaveBeenCalled();
    expect(onTranscriptInserted).not.toHaveBeenCalled();

    // Collapsed Review Card Send: inserts without focusing or expanding and submits directly.
    composerCoreState.submitText.mockClear();
    composerCoreState.focus.mockClear();
    composerCoreState.insertText.mockClear();
    onTranscriptInserted.mockClear();
    act(() => voiceButtonState.onSendTranscript?.('reviewed collapsed prompt'));
    expect(composerCoreState.insertText).toHaveBeenCalledWith(
      'reviewed collapsed prompt ',
    );
    expect(composerCoreState.submitText).toHaveBeenCalledOnce();
    expect(composerCoreState.focus).not.toHaveBeenCalled();
    expect(onTranscriptInserted).not.toHaveBeenCalled();

    // Switching sessions mid-flush discards the stale flushed transcript instead of inserting into the new session.
    let resolveStaleFlush!: (text: string) => void;
    voiceButtonState.flush.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          resolveStaleFlush = resolve;
        }),
    );
    composerCoreState.insertText.mockClear();
    const staleFlushPending = prepareSubmit!();
    renderChatEditorInto(entry.root, entry.portalRoot, {
      sessionId: 'session-collapsed-2',
      visibleToolbarActions: ['voice'],
      composerIntegrations: TEST_COMPOSER_INTEGRATIONS,
      liveVoicePortalContainer: slot,
      collapsedVoice: {
        livePortalVariant: 'collapsed',
        voicePortalContainer: slot,
        onStateChange,
        onTranscriptInserted,
      },
    });
    await act(async () => {
      resolveStaleFlush('must not insert into session 2');
      await staleFlushPending;
    });
    expect(composerCoreState.insertText).not.toHaveBeenCalled();

    slot.remove();
  });
});
