import type { WebShellApprovalMode } from './utils/planMode';
import type { ArtifactFilter } from './components/artifacts/TurnOutputs';
import type {
  WebShellArtifactClickHandler,
  WebShellArtifactMetaResolver,
  WebShellArtifactsProvider,
} from './components/artifacts/session-artifact-contract';
import {
  createContext,
  useContext,
  type CSSProperties,
  type ComponentType,
  type ReactNode,
} from 'react';
import type { Components, Options } from 'react-markdown';
import type {
  ChartRendererRegistry,
  MarkdownChartLabelOverrides,
} from '@datafe-open/markdown-chart';
import type { MarkdownChartReactErrorHandler } from '@datafe-open/markdown-chart-react';
import type {
  DaemonInputAnnotation,
  DaemonSessionArtifact,
  DaemonSessionAttachmentReference,
  DaemonSessionPrInfo,
  PromptContentBlock,
  SessionSource,
  GoalSnapshotV2,
} from '@qwen-code/sdk/daemon';
import type {
  DaemonProductSessionContext,
  DaemonSessionActions,
  DaemonStreamingState,
} from '@qwen-code/web-shell/daemon-react-sdk';
import type { ACPToolCall } from './adapters/types';
import type { WelcomeHeaderProps } from './components/WelcomeHeader';
import type { WebShellTheme } from './themeContext';
import type { ComposerPlaceholderState } from './utils/composerInputState';
import type { ComposerTextReplacementOptions } from './utils/prompt-link-fill';
import type { WebShellModelPickerOptions } from './model-picker';

export type MarkdownContentSource = 'assistant' | 'thinking';

/** Select an existing directory on the connected daemon, or cancel with undefined. */
export type WebShellWorkspaceDirectoryPicker = (opts?: {
  signal?: AbortSignal;
}) => Promise<string | undefined>;

export interface MarkdownRenderContext {
  source: MarkdownContentSource;
  /**
   * 当前消息的生成态；历史或静态内容为 false。所属 MessageList 空闲
   * （isResponding=false）时，恢复 replay 中残留的 streaming 标记也会被
   * 收口为 false，且已收口的行在会话重新响应时、内容不变的前提下保持收口。
   */
  isStreaming: boolean;
}

export interface WebShellCodeBlockRenderInfo {
  /**
   * Raw fenced-code language from the markdown class name, restricted to safe
   * fence-language characters.
   */
  language: string;
  /**
   * Canonical Shiki language id after applying built-in aliases, or `text`
   * when the language is unsupported by the fallback highlighter.
   */
  resolvedLanguage: string;
  className?: string;
  code: string;
  /** True while the assistant message is still streaming partial content. */
  isStreaming: boolean;
  /** True only when this block is the active unterminated tail fence. */
  isIncomplete: boolean;
  source: MarkdownContentSource;
  theme: WebShellTheme;
}

/**
 * Return a React node to replace the default code block rendering. Return
 * `null`, `undefined`, or `false` to decline and fall back to the built-in code
 * block renderer. Expensive renderers should defer parsing while
 * `info.isIncomplete` is true; `info.isStreaming` describes the surrounding
 * assistant message and may remain true after this block has closed.
 */
export type CodeBlockRenderer = (
  info: WebShellCodeBlockRenderInfo,
) => ReactNode | null | undefined;

export interface WebShellMarkdownChartCustomization {
  registry: ChartRendererRegistry;
  loadingLabel?: string;
  labels?: MarkdownChartLabelOverrides;
  onError?: MarkdownChartReactErrorHandler;
  chartClassName?: string;
  chartStyle?: CSSProperties;
}

export interface WebShellFootnote {
  readonly id: string;
  readonly number: number;
  readonly definitionMarkdown: string;
  readonly title?: string;
  readonly summary: string;
  readonly href?: string;
  readonly source?: string;
  readonly image?: string;
}

/** Synchronous, side-effect-free selection for a complete group of footnotes. */
export type WebShellFootnoteIconResolver = (
  footnotes: readonly WebShellFootnote[],
) => WebShellIconSource | null | undefined;

export type WebShellSource =
  | { readonly type: 'source'; readonly source: SessionSource }
  | {
      readonly type: 'attachment';
      readonly attachment: DaemonSessionAttachmentReference;
    };

export interface WebShellSourceReference {
  readonly sessionId: string;
  readonly turnId: string;
  readonly sourceId: string;
}

export type WebShellSourceIconResolver = (
  sources: readonly WebShellSource[],
) => WebShellIconSource | null | undefined;

export interface WebShellFootnotePreviewInfo {
  readonly footnotes: readonly WebShellFootnote[];
  readonly footnote: WebShellFootnote;
  readonly index: number;
  readonly title: string;
  readonly sourceLabel: string;
  /** Place this Qwen-managed element in the layout without replacing its children. */
  readonly sourceLink: HTMLElement;
}

export interface WebShellFootnotePreviewHandle {
  update(info: WebShellFootnotePreviewInfo): void;
  dispose(): void;
}

/** Mounts current-page content only. Keep this synchronous function stable. */
export type WebShellFootnotePreviewMount = (
  container: HTMLElement,
  info: WebShellFootnotePreviewInfo,
) => WebShellFootnotePreviewHandle | null | undefined;

export interface WebShellMarkdownCustomization {
  getInlineFootnoteIcon?: WebShellFootnoteIconResolver;
  mountFootnotePreview?: WebShellFootnotePreviewMount;
  transformMarkdown?: (
    markdown: string,
    context: MarkdownRenderContext,
  ) => string;
  /**
   * Override Web Shell's built-in Markdown chart registry or its presentation
   * callbacks. The complete chart customization object must remain
   * referentially stable while a chart is mounted.
   */
  chart?: WebShellMarkdownChartCustomization;
  renderCodeBlock?: CodeBlockRenderer;
  /**
   * Custom markdown components override Web Shell's built-ins. In particular,
   * `components.code` replaces the default code renderer, so `renderCodeBlock`
   * will not be called for that source. Internal footnote references and
   * backreferences keep the built-in link behavior. Providing `components.sup`
   * disables footnote grouping.
   */
  components?: Components;
  remarkPlugins?: Options['remarkPlugins'];
  rehypePlugins?: Options['rehypePlugins'];
}

export type MarkdownTableMode = 'basic' | 'advanced';

export type ToolHeaderKind =
  | 'agent'
  | 'ask'
  | 'edit'
  | 'fetch'
  | 'read'
  | 'shell'
  | 'todo'
  | 'write'
  | 'other';

export interface ToolHeaderExtraRenderInfo {
  kind: ToolHeaderKind;
  tool: ACPToolCall;
  displayName: string;
  description: string;
  elapsed: string;
  workspaceCwd?: string;
}

export type ToolHeaderExtraRenderer = (
  info: ToolHeaderExtraRenderInfo,
) => ReactNode;

export type WelcomeHeaderRenderer = (props: WelcomeHeaderProps) => ReactNode;
export type WelcomeFooterRenderer = (props: WelcomeHeaderProps) => ReactNode;

export type WebShellChatHeaderItem =
  | 'title'
  | 'sessionPr'
  | 'environment'
  | 'rightPanel'
  | 'scheduledTasks'
  | 'loopWakeup'
  | 'artifacts'
  | 'tokenUsage'
  | 'contextUsage';

/**
 * Exhaustive key record checked by `tsc` (production code, unlike test files):
 * adding a union member without listing it here fails typecheck. The shipped
 * standalone shell builds its header item list from these keys in order.
 */
export const ALL_CHAT_HEADER_ITEMS: Record<WebShellChatHeaderItem, true> = {
  title: true,
  sessionPr: true,
  environment: true,
  rightPanel: true,
  scheduledTasks: true,
  loopWakeup: true,
  artifacts: true,
  tokenUsage: true,
  contextUsage: true,
};

export interface WebShellChatHeaderOptions {
  /** Show the mobile-access QR entry in chat headers. Defaults to false. */
  showMobileAccess?: boolean;
  /** Built-in header actions to show. Token and context usage are opt-in. */
  items?: readonly WebShellChatHeaderItem[];
}

export type WebShellRightPanelItem =
  | 'files'
  | 'review'
  | 'sideTask'
  | 'terminal'
  | 'webPreview'
  | 'trajectory'
  /**
   * Enables git delivery-unit scopes (Uncommitted, bound PRs, commits) inside
   * the unified Changes panel; `'review'` and `'changeOverview'` render a
   * single Changes entry when listed together.
   */
  | 'changeOverview';

export interface WebShellRightPanelOptions {
  /** Empty-state actions to show. Defaults to review and sideTask. */
  items?: readonly WebShellRightPanelItem[];
}

export type WebShellEnvironmentPanelItem =
  | 'environment'
  | 'sources'
  | 'subagents'
  | 'subSessions'
  | 'backgroundTasks'
  | 'scheduledTasks'
  /** Legacy attachment-only view in the Sources section. */
  | 'attachments'
  | 'artifacts';

export interface WebShellEnvironmentPanelOptions {
  /**
   * Panel sections to show. Sources includes attachments; both keys render one
   * section. Omitting both keys does not disable the turn source footer or its
   * metadata loading.
   */
  items?: readonly WebShellEnvironmentPanelItem[];
}

/** Context passed to the chat header renderer. */
export interface ChatHeaderRenderInfo {
  /** Current session id, if connected. */
  sessionId?: string;
  /** Display name for the current session. */
  sessionName?: string;
  /** Workspace cwd for the current session. */
  workspaceCwd?: string;
  /** Header actions enabled by the host. */
  items: readonly WebShellChatHeaderItem[];
  /** Whether the environment panel is currently open. */
  environmentPanelOpen: boolean;
  /** Whether the right extension panel is currently open. */
  rightPanelOpen: boolean;
  /** Opens or closes the environment panel. */
  onEnvironmentPanelOpenChange: (open: boolean) => void;
  /** Opens or closes the right extension panel. */
  onRightPanelOpenChange: (open: boolean) => void;
  /** Opens token usage for the current session, when available. */
  onOpenTokenUsage?: () => void;
  /** Opens context usage for the current session, when available. */
  onOpenContextUsage?: () => void;
  /**
   * Number of session artifacts. Published together with `onOpenArtifacts`
   * only when the artifacts list tab can actually be opened or closed, so a
   * count never appears without a way to act on it: either there are artifacts
   * to reveal, or the artifacts list tab is the active right-panel tab and the
   * entry serves as its close affordance.
   */
  artifactCount?: number;
  /**
   * Toggles the right panel's artifacts list tab, when available. Opening
   * reveals the session's artifacts; clicking again closes the right panel.
   */
  onOpenArtifacts?: () => void;
  /**
   * Whether the artifacts list tab is the active right-panel tab. With zero
   * artifacts the entry renders only in that case (as the close affordance),
   * not while unrelated right-panel tabs are open.
   */
  artifactsTabActive?: boolean;
  /** Scheduled tasks belonging to this session, including paused entries. */
  scheduledTaskCount?: number;
  /** Scheduled tasks in this session that can still fire. */
  scheduledTaskActiveCount?: number;
  /** Earliest next fire time among active session tasks. */
  scheduledTaskNextRunAt?: number | null;
  /** Opens this session's scheduled-tasks section when the host includes it. */
  onOpenScheduledTasks?: () => void;
  /**
   * Fire time of the session's pending one-shot loop wakeup, when the host
   * includes the `loopWakeup` header item; undefined when none is armed.
   */
  loopNextTickAt?: number;
  /** Opens Settings deep-linked to Local Control (Daemon category). */
  onOpenLocalControlSettings?: () => void;
  /**
   * Openable PR bindings of the active chat session. Populated only when
   * `'sessionPr'` is enabled and that session resolves with at least one
   * openable binding, whatever the session list's visibility. `undefined`
   * means there is nothing to show — the item is disabled, no chat session is
   * active, or the session has no openable binding — not "zero bindings".
   */
  sessionPrs?: readonly DaemonSessionPrInfo[];
  /**
   * Triggers a lightweight single-session status refresh for bound PRs.
   * Populated exactly when `sessionPrs` is.
   */
  onRefreshSessionPrs?: () => void;
}

/**
 * Replaces the complete persistent chat header. Only rendered when a session
 * is active (not in the welcome/empty state).
 */
export type ChatHeaderRenderer = (info: ChatHeaderRenderInfo) => ReactNode;

export interface UserMessageContentRenderInfo {
  content: string;
  images?: readonly { data: string; mimeType: string }[];
  files?: readonly {
    name: string;
    mimeType: string;
    data?: Blob;
    text?: string;
    attachmentId?: string;
  }[];
  inputAnnotations?: readonly DaemonInputAnnotation[];
}

export interface WebShellPreparedSubmit {
  prompt: string;
  inputAnnotations?: readonly DaemonInputAnnotation[];
  /**
   * Optional extra content blocks (such as `resource_link` entries) to append
   * to `PromptRequest.prompt` alongside the prepared text and attachments.
   */
  extraBlocks?: readonly PromptContentBlock[];
}

export interface WebShellSubmitSnapshot {
  sessionId?: string;
  prompt: string;
  inputAnnotations: readonly DaemonInputAnnotation[];
  source?: 'mcp-app';
}

export type UserMessageContentRenderer = (
  info: UserMessageContentRenderInfo,
) => ReactNode;

export interface WebShellBottomStatusItem {
  id: string;
  label: ReactNode;
  title?: string;
  ariaLabel?: string;
  onClick?: () => void;
}

export type WebShellIconSource = string;

export interface WebShellAssistantMessageInfo {
  id: string;
  content: string;
  isStreaming?: boolean;
  timestamp?: number;
}

export type WebShellAssistantTurnOutcome = 'completed' | 'cancelled' | 'failed';

export interface WebShellAssistantTurnSettledEvent {
  sessionId: string;
  /** Daemon terminal prompt identifier and stable host idempotency key. */
  promptId: string;
  outcome: WebShellAssistantTurnOutcome;
  /** Daemon terminal reason. Present for completed and cancelled turns. */
  stopReason?: string;
  /** Final visible assistant message when retained in the mounted transcript. */
  message?: WebShellAssistantMessageInfo;
  error?: {
    message: string;
    code?: string;
  };
}

export interface WebShellAssistantTurnFooterRenderInfo {
  /** User-message id for the head of the completed turn. */
  turnId: string;
  message: WebShellAssistantMessageInfo;
}

export type WebShellSessionArtifactsChangeReason = 'restore' | 'change';

export interface WebShellSessionArtifactsChange {
  reason: WebShellSessionArtifactsChangeReason;
  sessionId: string;
  sequence: number;
  artifacts: readonly DaemonSessionArtifact[];
  artifactsByTurn: ReadonlyMap<string, readonly DaemonSessionArtifact[]>;
}

export type AssistantTurnFooterRenderer = (
  info: WebShellAssistantTurnFooterRenderInfo,
) => ReactNode | null | undefined;

export type WebShellAssistantFeedbackRating = 'up' | 'down';

/** The prompt that started a marked turn. */
export interface WebShellAssistantFeedbackUserMessage {
  /**
   * The prompt's most recent characters, or a placeholder naming what the
   * prompt carried when it had no text at all.
   */
  text: string;
  /** Wall-clock epoch ms of the prompt, when the transcript knows it. */
  timestamp?: number;
}

export interface WebShellAssistantFeedbackInfo {
  /** The new mark; `null` when the user cleared it by clicking the lit icon. */
  rating: WebShellAssistantFeedbackRating | null;
  /** The mark the turn carried before this change, when there was one. */
  previousRating?: WebShellAssistantFeedbackRating;
  /** The session the marked turn belongs to. */
  sessionId?: string;
  /**
   * Admitted prompt id of the marked turn. This is the daemon's own per-turn
   * identity: unlike a transcript block id it survives a reload, and it is
   * what the daemon addresses a turn by (`/session/:id/turns/:promptId`).
   */
  promptId: string;
  /** The prompt that started the marked turn. */
  userMessage: WebShellAssistantFeedbackUserMessage;
}

export type AssistantFeedbackHandler = (
  info: WebShellAssistantFeedbackInfo,
) => void;

export interface WebShellAssistantFeedbackOptions {
  /** Passing the object shows the icons; `false` hides them again. */
  enabled?: boolean;
  /**
   * Notified after every change, including clearing a mark. This is a
   * notification, not a gate: the icon is already lit (or dark) when it runs,
   * and neither a throw nor a later rejection changes that.
   */
  onRate?: AssistantFeedbackHandler;
}

/** Return custom artifact artwork, or null/undefined/false for the built-in icon. */
export type ArtifactImageRenderer = (
  artifact: DaemonSessionArtifact,
) => ReactNode | null | undefined;

export interface ArtifactActionsRenderInfo {
  artifact: DaemonSessionArtifact;
  turnId: string;
  sourceSessionId?: string;
  workspaceCwd?: string;
  /** Whether the built-in open/preview action is available (covers external URLs and workspace artifacts). */
  canOpen: boolean;
  /** Localized explanation when the workspace artifact is unavailable. */
  openBlockedReason?: string;
  /** True when the built-in primary action uses Preview semantics instead of Open. */
  isPreview: boolean;
  /** Validated external URL when the artifact opens externally. */
  externalUrl?: string;
  /** Whether the built-in workspace download action is available. */
  canDownload: boolean;
  /** Whether a built-in download is currently in progress. */
  isDownloading: boolean;
  /** Triggers the built-in open/preview flow (respects onRightPanelOpen and external URLs). */
  open?: () => void;
  /** Triggers the built-in workspace download flow (shares isDownloading and onError). */
  download?: () => Promise<void>;
  /** Built-in download button node, or null when the artifact cannot be downloaded. */
  defaultDownloadAction: ReactNode | null;
  /** Built-in open/preview action node (anchor for external URLs, button otherwise), or null when no open action is rendered. */
  defaultOpenAction: ReactNode | null;
  /** Combined built-in actions node (defaultDownloadAction + defaultOpenAction). */
  defaultActions: ReactNode;
}

/**
 * Customizes the right-side action area of a turn-tail artifact card.
 * Return `undefined` to keep the built-in actions, `null` or `false` to hide
 * the action area completely, or a custom React node (which may compose
 * `defaultActions`, `defaultDownloadAction`, or `defaultOpenAction`).
 */
export type ArtifactActionsRenderer = (
  info: ArtifactActionsRenderInfo,
) => ReactNode | undefined;

export interface WebShellArtifactCustomization {
  renderImage?: ArtifactImageRenderer;
  renderActions?: ArtifactActionsRenderer;
  /**
   * Pure-data metadata overrides for artifact cards. Safe to pass across React
   * major-version boundaries in embedded or module-federated hosts.
   */
  resolveMeta?: WebShellArtifactMetaResolver;
  /**
   * Pure-data click handler for artifact cards. Return `true` when the host
   * handles navigation/preview; return `false` or `undefined` to fall back to
   * WebShell's built-in open/preview flow.
   */
  onClick?: WebShellArtifactClickHandler;
}

export type WebShellBuiltinComposerTagKind =
  | 'extension'
  | 'mcp'
  | 'file'
  | 'skill';

export type WebShellComposerTagKind =
  | WebShellBuiltinComposerTagKind
  | (string & {});

export type WebShellComposerTagIconMap = Readonly<Record<string, string>>;

export interface WebShellComposerTag {
  id: string;
  label?: string;
  value?: string;
  removable?: boolean;
  kind?: WebShellComposerTagKind;
  icon?: WebShellIconSource;
  metadata?: unknown;
  serialized?: string;
}

export type WebShellComposerTagPlacementContext = 'composer' | 'user-message';

export interface WebShellComposerTagRenderInfo {
  tag: WebShellComposerTag;
  placement: WebShellComposerTagPlacementContext;
  readonly: boolean;
  anchorRect?: DOMRectReadOnly;
}

/**
 * Custom composer tag content. Inline composer tags are mounted from
 * CodeMirror-managed React roots, so JSX returned for inline tags must not
 * depend on React context from the surrounding app tree.
 */
export type ComposerTagRenderer = (
  info: WebShellComposerTagRenderInfo,
) => ReactNode | null | undefined;

export type ComposerTagClickHandler = (
  info: WebShellComposerTagRenderInfo,
) => void;

export type WebShellUserMessagePart =
  | { type: 'text'; text: string }
  | {
      type: 'tag';
      tag: WebShellComposerTag;
      sourceRange?: readonly [number, number];
    };

export type UserMessageContentParser = (
  content: string,
) => readonly WebShellUserMessagePart[] | undefined | null;

export type WebShellComposerTagPlacement = 'top' | 'inline';

export interface WebShellComposerTagOptions {
  placement?: WebShellComposerTagPlacement;
  /**
   * Inline placement only: insert at the caret (default, synchronous user
   * gestures) or append after the document end (asynchronous producers,
   * which must not interrupt typing or steal focus).
   */
  position?: 'caret' | 'end';
}

export interface WebShellComposerTextOptions {
  /** Keep this draft out of background session suggestions until cleared. */
  suppressSessionSuggestion?: boolean;
  mode?: 'append' | 'replace';
  /**
   * Insertion target when `mode` is not `'replace'`. Defaults to `'cursor'`
   * (inserts at the current selection). `'start'` prepends at offset 0 and
   * `'end'` appends at the end of the document, preserving inline tags.
   */
  position?: 'cursor' | 'start' | 'end';
}

export interface WebShellComposerInput {
  text?: string;
  tags?: readonly WebShellComposerTag[];
  tagPlacement?: WebShellComposerTagPlacement;
  clearAttachments?: boolean;
  submit?: boolean;
  forceSlash?: boolean;
  preserveDraft?: boolean;
}

export interface WebShellAssetReference {
  type: 'table' | 'column' | 'dataset' | 'metric';
  assetId: string;
  displayName: string;
  qualifiedName?: string;
  revision?: string;
}

export interface WebShellAssetProvider {
  provider: string;
  label: string;
  /** Opt in only for Managed sessions that accept untrusted reference text. */
  managedText?: boolean;
  search(params: {
    query: string;
    signal: AbortSignal;
    sessionId?: string;
    workspaceId?: string;
    workspaceCwd?: string;
  }): Promise<readonly WebShellAssetReference[]>;
}

export interface WebShellAtItem {
  id: string;
  label: string;
  subtitle?: string;
  description?: string;
  detail?: string;
  icon?: WebShellIconSource;
  iconMode?: 'mask' | 'image';
  iconColor?: string;
  iconSpin?: boolean;
  iconTooltip?: string;
  insertText?: string;
  composerTag?: WebShellComposerTag;
  /**
   * Makes the item an action instead of a reference: choosing it removes the
   * typed `@query` and calls this, inserting nothing.
   */
  onSelect?: () => void;
}

export type WebShellBuiltinAtProviderId =
  | 'files'
  | 'sessions'
  | 'extensions'
  | 'mcp-resources';

export type WebShellBuiltinAtProvidersConfig =
  | boolean
  | readonly WebShellBuiltinAtProviderId[]
  | {
      enabled?: boolean;
      include?: readonly WebShellBuiltinAtProviderId[];
      exclude?: readonly WebShellBuiltinAtProviderId[];
    };

export interface WebShellAtProviderTab {
  id: string;
  label: ReactNode;
  textValue?: string;
  disabled?: boolean;
}

export interface WebShellAtItemRenderInfo {
  item: WebShellAtItem;
  provider: WebShellAtProvider;
  selected: boolean;
}

export type WebShellAtItemRenderer = (
  info: WebShellAtItemRenderInfo,
) => ReactNode | null | undefined;

export interface WebShellAtProvider {
  id: string;
  label: ReactNode;
  textValue?: string;
  description?: string;
  order?: number;
  tabs?: readonly WebShellAtProviderTab[];
  renderItem?: WebShellAtItemRenderer;
  /**
   * Claims a typed `@query` that names no category, so it searches this
   * provider instead of falling back to files.
   */
  claimsTypedQuery?(query: string): boolean;
  search(params: {
    query: string;
    signal: AbortSignal;
    tabId?: string;
  }): Promise<readonly WebShellAtItem[]>;
}

export interface WebShellComposerApi {
  /** Prepare this composer's session without submitting a prompt. */
  ensureSession?(): Promise<string>;
  focus?(): void;
  getText(): string;
  insertText(text: string, options?: WebShellComposerTextOptions): void;
  setText(text: string, options?: ComposerTextReplacementOptions): void;
  /** Saves the current nonblank prompt text to Input history without sending it. */
  saveCurrentDraftToHistory(): void;
  addTags(
    tags: readonly WebShellComposerTag[],
    options?: WebShellComposerTagOptions,
  ): void;
  removeTag(id: string): void;
  /** Clears text and/or top tags. Inline tags are part of the editor text. */
  clear(options?: { text?: boolean; tags?: boolean }): void;
  submit(input?: WebShellComposerInput): void;
}

export interface WebShellComposerToolbarRenderInfo {
  disabled: boolean;
  isRunning: boolean;
  currentMode: string;
  currentModel: string;
  sessionName?: string;
}

export type WebShellComposerToolbarStartRenderInfo =
  WebShellComposerToolbarRenderInfo;

export type WebShellComposerToolbarRightRenderInfo =
  WebShellComposerToolbarRenderInfo;

export type ComposerToolbarStartRenderer =
  ComponentType<WebShellComposerToolbarStartRenderInfo>;

export type ComposerToolbarEndRenderer =
  ComponentType<WebShellComposerToolbarRenderInfo>;

export type ComposerToolbarRightRenderer =
  ComponentType<WebShellComposerToolbarRightRenderInfo>;

export type ComposerHeaderRenderer =
  ComponentType<WebShellComposerToolbarRenderInfo>;

export type ComposerFooterRenderer =
  ComponentType<WebShellComposerToolbarRenderInfo>;

// ---- Background task info (public type for footer renderer) ----

interface WebShellTaskBase {
  id: string;
  label: string;
  description: string;
  runtimeMs: number;
  startTime: number;
  endTime?: number;
  error?: string;
}

export interface WebShellAgentTask extends WebShellTaskBase {
  kind: 'agent';
  status: 'running' | 'paused' | 'completed' | 'failed' | 'cancelled';
  subagentType?: string;
  isBackgrounded: boolean;
  prompt?: string;
}

export interface WebShellShellTask extends WebShellTaskBase {
  kind: 'shell';
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  command: string;
  cwd: string;
  pid?: number;
  exitCode?: number;
}

export interface WebShellMonitorTask extends WebShellTaskBase {
  kind: 'monitor';
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  command: string;
  pid?: number;
  exitCode?: number;
}

export interface WebShellWorkflowTask extends WebShellTaskBase {
  kind: 'workflow';
  status:
    | 'running'
    | 'pausing'
    | 'paused'
    | 'completed'
    | 'failed'
    | 'cancelled';
  currentPhase?: string;
  agentsDispatched: number;
  agentsCompleted: number;
  tokensSpent: number;
  tokenBudgetTotal?: number;
}

export type WebShellTaskInfo =
  | WebShellAgentTask
  | WebShellShellTask
  | WebShellMonitorTask
  | WebShellWorkflowTask;

// ---- Model info (public type for footer renderer) ----

export interface WebShellModelInfo {
  id: string;
  label?: string;
  contextWindow?: number;
}

// ---- Skill info (public type for footer renderer) ----

export interface WebShellSkillInfo {
  name: string;
  description: string;
}

// ---- Footer renderer ----

export interface WebShellFooterRenderInfo {
  connected: boolean;
  mode: string;
  model: string;
  streamingState: DaemonStreamingState;
  contextUsageRatio: number;
  /** Canonical daemon-owned Goal state for the active session. */
  goalSnapshot: GoalSnapshotV2 | null;
  /** @deprecated Prefer goalSnapshot. */
  activeGoal: { condition: string; setAt: number } | null;
  tasks: readonly WebShellTaskInfo[];
  availableModes: readonly string[];
  availableModels: readonly WebShellModelInfo[];
  /** Skills visible in the composer after applying `hiddenSlashCommands`. */
  skills: readonly WebShellSkillInfo[];

  onSelectMode: (mode: string) => void;
  onSelectModel: (model: string) => void;
}

export type FooterRenderer = ComponentType<WebShellFooterRenderInfo>;

// ---- Loading phrases (deprecated) ----

/**
 * @deprecated Rotating loading phrases have been removed; this resolver type is
 * retained only for backwards compatibility and is ignored at runtime.
 */
export type LoadingPhrasesResolver = (
  language: string,
) => readonly string[] | undefined | null;

export interface WebShellBackendCapabilities {
  /** Whether the session backend supports context usage queries and `/context`. Defaults to `true`. */
  contextUsage?: boolean;
  /** Whether the session backend supports plan mode and `/plan`. Defaults to `true`. */
  plan?: boolean;
  /** Whether the session backend supports approval mode changes and `/approval-mode`. Defaults to `true`. */
  approval?: boolean;
  /** Whether the session backend supports background task queries and `/tasks`. Defaults to `true`. */
  tasks?: boolean;
  /**
   * Whether Web Shell should itself query context usage on connect and after
   * each settled turn. Only backends that expose `getContextUsage` without
   * pushing `usage_update` or eager workspace context-window metadata need it.
   * Defaults to `false`, so the daemon path issues no extra request.
   */
  contextUsageSync?: boolean;
  /**
   * Optional backend-specific context compression handler replacing `/compress`
   * prompt dispatch. Compression lives on the context-usage surface, so it is
   * dropped when `contextUsage` is `false`.
   */
  compressContext?: (
    sessionId: string,
    signal?: AbortSignal,
  ) => Promise<{ outcome: 'compressed' | 'noop' }>;
}

export interface ResolvedWebShellBackendCapabilities {
  contextUsage: boolean;
  plan: boolean;
  approval: boolean;
  tasks: boolean;
  contextUsageSync: boolean;
  compressContext?: WebShellBackendCapabilities['compressContext'];
}

export function resolveWebShellBackendCapabilities(
  capabilities?: WebShellBackendCapabilities,
): ResolvedWebShellBackendCapabilities {
  const contextUsage = capabilities?.contextUsage ?? true;
  return {
    contextUsage,
    plan: capabilities?.plan ?? true,
    approval: capabilities?.approval ?? true,
    tasks: capabilities?.tasks ?? true,
    contextUsageSync: capabilities?.contextUsageSync ?? false,
    ...(contextUsage && capabilities?.compressContext
      ? { compressContext: capabilities.compressContext }
      : {}),
  };
}

export function resolveComposerScopeKey(
  composerScopeKey: string | undefined,
  sessionContext: DaemonProductSessionContext | undefined,
): string | undefined {
  const trimmed = composerScopeKey?.trim();
  if (trimmed) return trimmed;
  if (sessionContext?.kind === 'standalone') return 'standalone';
  if (sessionContext?.kind === 'live') return 'live';
  return undefined;
}

export interface WebShellCustomization {
  modelPicker?: WebShellModelPickerOptions;
  onRefreshModels?: Parameters<DaemonSessionActions['refreshModels']>[0];
  allowedApprovalModes?: readonly WebShellApprovalMode[];
  /** Normalized slash command names hidden from completion and local help. */
  hiddenCommands?: ReadonlySet<string>;
  hiddenSlashCommandScope?: 'all' | 'builtins';
  filterArtifact?: ArtifactFilter;
  artifact?: WebShellArtifactCustomization;
  /** Optional backend capability gates and compression override for custom session adapters. */
  backendCapabilities?: WebShellBackendCapabilities;
  /** Optional transport-agnostic artifact provider replacing daemon `actions.loadArtifacts()`. */
  artifactsProvider?: WebShellArtifactsProvider;
  /** Host-specific label for the Ask User Question free-text choice. */
  askUserFreeTextLabel?: string;
  renderToolHeaderExtra?: ToolHeaderExtraRenderer;
  /**
   * 与普通会话对齐 Managed 对话区文案与能力提示口径。默认 false 保持独立版行为。
   *
   * 宿主已有自己的外壳与能力表达：控件不可用即灰掉，不额外解释。
   * 置 true 后 Managed 会：
   * - placeholder 改用与普通会话相同的解析口径
   *   （`composerPlaceholders?.[state] ?? t(getComposerPlaceholderKey(state))`，
   *   进行中的会话同样按 processing 态对齐，而不是停在 managed 队列提示）
   * - 不再渲染「模型已固定 / 审批模式已固定 / 请新建任务后发送」这类解释文案
   *   （能力仍由后端 capabilities 决定并静默禁用，不放宽任何限制）
   */
  alignManagedChatWithHost?: boolean;
  /**
   * Show the managed session header (title / workspace / phase badge). Defaults to true.
   * 宿主外壳已展示会话身份（如宿主侧栏）时置 false，避免对话区重复一遍。
   */
  showManagedSessionHeader?: boolean;
  /**
   * Host welcome slots. Managed surfaces (the managed session empty state and
   * the workspace-binding creation screen) invoke the same renderers but can
   * only supply a workspace-relative `cwd`, no daemon `version`, and no
   * `hideTips` flag — renderers that branch on those fields must tolerate the
   * managed shape (see `WelcomeHeaderProps`).
   */
  renderWelcomeHeader?: WelcomeHeaderRenderer;
  renderWelcomeFooter?: WelcomeFooterRenderer;
  parseUserMessageContent?: UserMessageContentParser;
  renderUserMessageContent?: UserMessageContentRenderer;
  composerTagIcons?: WebShellComposerTagIconMap;
  composerVariant?: 'default' | 'simple';
  composerGlowEnabled?: boolean;
  /**
   * Built-in / host @ mention providers. Split-view panes share this context
   * so they match the main composer without ChatPane prop drilling.
   */
  builtinAtProviders?: WebShellBuiltinAtProvidersConfig;
  atProviders?: readonly WebShellAtProvider[];
  assetProvider?: WebShellAssetProvider;
  renderComposerTag?: ComposerTagRenderer;
  renderComposerTagTooltip?: ComposerTagRenderer;
  onComposerTagClick?: ComposerTagClickHandler;
  renderAssistantTurnFooter?: AssistantTurnFooterRenderer;
  showHookStatisticsManageButton?: boolean;
  /**
   * Main-composer copy by semantic state, mirrored for the managed composer
   * when `alignManagedChatWithHost` is on. Omitted or blank entries retain the
   * localized default for that state.
   */
  composerPlaceholders?: Readonly<
    Partial<Record<ComposerPlaceholderState, string>>
  >;
  /**
   * Satisfied / not-satisfied marks on each completed assistant turn. Omit the
   * object to leave Web Shell's answer footer unchanged.
   */
  assistantFeedback?: WebShellAssistantFeedbackOptions;
  getAssistantSourcesIcon?: WebShellSourceIconResolver;
  sourceReferences?: readonly WebShellSourceReference[];
  renderComposerToolbarStart?: ComposerToolbarStartRenderer;
  renderComposerToolbarEnd?: ComposerToolbarEndRenderer;
  renderComposerToolbarRight?: ComposerToolbarRightRenderer;
  /**
   * The host already renders its own add ("+") entry in
   * `renderComposerToolbarStart`. Hides the built-in composer AddMenu in the
   * main, split-pane, and managed composers, and the touch composer's
   * commands trigger (slash icon, "All commands" label), so the two entries
   * do not sit side by side.
   *
   * Workflow loses its menu entry with the menu, so the default-variant
   * toolbar carries a switch for it instead. That switch drives both
   * directions and is disabled only while the host reports no usable state
   * (unbound, syncing, unknown, a pending write, no change handler, or
   * unavailable with nothing requested); when Workflow is requested but
   * currently unavailable, the switch stays enabled so the preference can
   * still be turned off.
   *
   * `composerVariant: 'simple'` does not render the composer toolbar leading
   * area where this switch lives — the host's own
   * `renderComposerToolbarStart` is skipped there as well — so that variant
   * has no Workflow fallback, and setting this flag only takes its built-in
   * menu away. The flag is meant for the default variant.
   *
   * Unlike leaving `addMenu` out of `composerToolbarActions`, which only
   * reaches the main composer, this flag applies to every composer's
   * built-in menu.
   */
  hostOwnsAddMenu?: boolean;
  renderComposerHeader?: ComposerHeaderRenderer;
  renderComposerFooter?: ComposerFooterRenderer;
  renderFooter?: FooterRenderer;
  compactThinking?: boolean;
  hostOwnsEditDiffPreview?: boolean;
  /**
   * The embedding host claims right-panel open requests and may render artifact
   * previews itself. Managed-storage artifacts have no content in the default
   * panel (metadata only), so the card only promises Preview for them when this
   * is set; otherwise it keeps the generic Open.
   */
  hostOwnsArtifactPreview?: boolean;
  /**
   * Auto-collapse each completed turn's intermediate steps (thinking, tool
   * calls, mid-turn assistant text) behind a toggle on the prompt row, leaving
   * just the prompt and the final answer. The active turn always stays
   * expanded. Defaults to enabled when unset.
   */
  collapseCompletedTurns?: boolean;
  overscan?: number;
  markdownTableMode?: MarkdownTableMode;
  markdown?: WebShellMarkdownCustomization;
  /**
   * @deprecated Rotating loading phrases have been removed; this option is ignored.
   */
  loadingPhrases?: LoadingPhrasesResolver;
  /**
   * Controls composer uploads (drag-and-drop and the @ panel upload item)
   * and Files tree drag-and-drop uploads. Does not disable attachments.
   * Works alongside the daemon's
   * `workspace_file_upload` capability, not instead of it: setting `false`
   * force-disables upload even when the daemon advertises the capability,
   * while `true`/omitted still requires the capability (and the workspace
   * trust / qualified-route safety checks) to be satisfied.
   */
  fileUploadEnabled?: boolean;
  /** Preferred file-drop destination. Omitted: ask only when both are available.
   * If the preference is unavailable, use the sole available destination.
   */
  fileDropAction?: 'upload' | 'attach';
  /**
   * Directory that composer-dropped files upload into, **relative to the
   * workspace root**. Use a relative path WITHOUT a leading `/` — e.g.
   * `'uploads'`, `'uploads/images'`, or omit it to upload into the
   * workspace root (the default). A leading-slash path like `'/uploads'`
   * is rejected by the daemon as outside the workspace. The directory
   * (including intermediate components) is created automatically on upload
   * when it does not exist. Files tree drops use the explicit tree destination
   * instead of this setting.
   */
  fileUploadDirectory?: string;
}

const WebShellCustomizationContext = createContext<WebShellCustomization>({});

export const WebShellCustomizationProvider =
  WebShellCustomizationContext.Provider;

export function useWebShellCustomization(): WebShellCustomization {
  return useContext(WebShellCustomizationContext);
}
