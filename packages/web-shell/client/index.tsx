import { type ReactNode } from 'react';
import type { WebShellUrlNavigationOptions } from './navigation';
export type { WebShellUrlNavigationOptions, WebShellPage } from './navigation';
import {
  DaemonWorkspaceProvider,
  type DaemonInitialCapabilities,
  type DaemonWorkspaceProviderProps,
  type DaemonProductSessionContext,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { App, type WebShellProps } from './App';
import {
  BrowserTurnNotifications,
  type WebShellBrowserNotificationsOptions,
} from './browser-turn-notifications';
import { ErrorBoundary } from './components/ErrorBoundary';
import { RootErrorFallback } from './components/RootErrorFallback';
import { WorkspaceSessionProvider } from './components/WorkspaceSessionProvider';
import { normalizeLanguage, type WebShellLanguage } from './i18n';
import type { SessionAdapter } from './daemon/session/session-adapter';
export type {
  WebShellSessionAdapter,
  WebShellWorkspaceSessionAdapter,
} from './daemon/session/session-adapter';
export { WebShellTranscript } from './components/WebShellTranscript';
export type { WebShellTranscriptProps } from './components/WebShellTranscript';
export * from './daemon-react-sdk';
export type { WebShellApprovalMode } from './utils/planMode';
export type {
  WebShellBrowserNotificationDiagnostic,
  WebShellBrowserNotificationsOptions,
} from './browser-turn-notifications';
export type {
  WebShellWelcomeSuggestion,
  WebShellWelcomeSuggestionRenderProps,
  WebShellWelcomeSuggestionScope,
  WebShellWelcomeSuggestionsOptions,
  WebShellWelcomeSuggestionWorkspace,
} from './welcome-suggestions';
export {
  JavaManagedAgentClient,
  JavaManagedAgentHttpError,
  type JavaAgentCommandAdmission,
  type JavaAgentTurnAdmission,
  type JavaAgentEnvironment,
  type JavaAgentEvent,
  type JavaAgentSession,
  type JavaAgentTranscript,
  type JavaAgentTurn,
  type JavaManagedAgentClientOptions,
} from './components/managed/java-managed-agent-client';
export {
  createJavaManagedAgentProvider,
  type JavaManagedAgentProviderOptions,
} from './components/managed/java-managed-agent-provider';
export type {
  ManagedSideQuery,
  ManagedSideQueryKind,
  ManagedSideQueryCreate,
  ManagedSideQueryContext,
  ManagedSideQueryPage,
  ManagedSideQueriesProvider,
} from './components/managed/managed-side-query-types';
export { ManagedAgentWebShell } from './components/LazyPages';
export type { ManagedAgentWebShellProps } from './ManagedAgentWebShell';
export type {
  ManagedArtifact,
  ManagedArtifactPage,
  ManagedArtifactResponse,
  ManagedArtifactSave,
  ManagedToolResult,
  ManagedToolResultReader,
  ManagedToolResultResponse,
  ManagedWorkspaceArtifactReader,
} from './components/managed/managed-tool-result-types';
export type {
  ManagedDeliverableArtifact,
  ManagedDeliverableArtifactPage,
  ManagedDeliverableContentOptions,
  ManagedDeliverableQueryOptions,
  ManagedDeliverableQueryRequest,
  ManagedDeliverablesProvider,
} from './components/managed/managed-deliverables-types';
export {
  createManagedDeliverablesArtifactsProvider,
  toWebShellDeliverableArtifact,
} from './components/managed/managed-deliverables-adapter';
export {
  WEB_SHELL_CAPABILITIES,
  WEB_SHELL_SESSION_ARTIFACTS_CAPABILITY,
  isArtifactContentReadBlocked,
  isHttpArtifactUrl,
  type WebShellArtifactClickHandler,
  type WebShellArtifactContentStatus,
  type WebShellArtifactHookContext,
  type WebShellArtifactMetaResolver,
  type WebShellArtifactResolvedMeta,
  type WebShellArtifactRole,
  type WebShellArtifactTurnAction,
  type WebShellArtifactTurnAttribution,
  type WebShellArtifactsListParams,
  type WebShellArtifactsListResult,
  type WebShellArtifactsProvider,
  type WebShellSessionArtifact,
} from './components/artifacts/session-artifact-contract';
export {
  type ManagedAgentCommandOptions,
  type ManagedAgentPendingAction,
  type ManagedAgentPendingPermissionAction,
  type ManagedAgentPendingQuestionAction,
  type ManagedAgentQuestionAnswer,
  type ManagedAgentQuestionResponse,
  type ManagedAgentActionResponse,
  type ManagedAgentProvider,
  type ManagedAgentRequestOptions,
  type ManagedAgentRuntimeState,
  type ManagedAgentSessionEvent,
  type ManagedAgentSessionEventType,
  type ManagedAgentSessionPhase,
  type ManagedAgentSessionSummary,
  type ManagedAgentSessionTranscript,
  type ManagedAgentTurnAdmission,
  type ManagedRuntimeNode,
  type ManagedWorkspaceDirectory,
  type ManagedWorkspaceCreateOperation,
  type ManagedWorkspaceRegistration,
} from './components/managed/managed-agent-provider';

export interface WebShellWithProvidersProps extends WebShellProps {
  clientType?: DaemonWorkspaceProviderProps['clientType'];
  /** Unmount the chat view and its portals while keeping the daemon session attached. */
  viewHidden?: boolean;
  /**
   * Opt in to URL routing. Explicit initial session target props override the
   * URL; later target prop changes replace it. Stop host history writes when
   * enabled. Omit to keep host-owned navigation. basePath defaults to root.
   */
  urlNavigation?: WebShellUrlNavigationOptions;
  /** Connect browser notifications with optional branding and an initial preference (off by default). */
  browserNotifications?: WebShellBrowserNotificationsOptions;
  /** Daemon API base URL. Defaults to the browser origin when omitted. */
  baseUrl?: string;
  /**
   * Synchronous, one-shot `/capabilities` snapshot supplied by an embedding
   * host to skip the initial mount fetch when `baseUrl` matches. Never a
   * Promise, so mounting never blocks waiting on host bootstrap requests, and
   * subsequent refreshes or reconnects continue fetching live data.
   */
  initialCapabilities?: DaemonInitialCapabilities;
  /** Standalone by default. Workspace adapters must opt in via supportsWorkspace. */
  sessionAdapter?: SessionAdapter;
  /** Bearer token passed to daemon requests. */
  token?: string;
  /** Custom `fetch` implementation used for daemon HTTP and SSE requests. */
  fetch?: typeof globalThis.fetch;
  /** Session id to load. Undefined starts on an empty page. */
  sessionId?: string;
  /** Registered daemon workspace id for the session. Undefined uses primary. */
  workspaceId?: string;
  /** Registered daemon workspace path for the session. Takes precedence over workspaceId. */
  workspaceCwd?: string;
  /** Explicit product context. Use standalone without workspaceId/workspaceCwd. */
  sessionContext?: DaemonProductSessionContext;
  /**
   * Workspace path to lock this shell to. Missing paths are registered
   * persistently before rendering. Takes precedence over workspaceCwd and workspaceId.
   */
  lockWorkspaceCwd?: string;
  /** Client identity to reuse when attaching to an externally created session. */
  clientId?: string;
  /**
   * Restart a live SSE event stream after each accepted prompt. Disabled by
   * default. A stream that is already down is always rebuilt immediately on
   * prompt admission, regardless of this flag.
   */
  restartSseOnPrompt?: boolean;
  /** Target records per chat history page. Defaults to 100 (range 1–500). */
  historyPageSize?: number;
}

function resolveBaseUrl(baseUrl: string | undefined): string {
  if (baseUrl) return baseUrl;
  if (typeof window !== 'undefined') return window.location.origin;
  return '';
}

/**
 * Top-level boundary so a catastrophic render failure degrades to a recoverable
 * fallback instead of taking down the host page. Place it at the outermost point
 * each entry owns: a boundary nested *inside* the daemon providers can't catch a
 * throw from the providers themselves, so the batteries-included paths wrap the
 * providers too.
 */
function RootBoundary({
  language,
  children,
}: {
  language?: WebShellLanguage;
  children: ReactNode;
}) {
  return (
    <ErrorBoundary
      label="web-shell-root"
      fallback={(error, reset) => (
        <RootErrorFallback error={error} onRetry={reset} language={language} />
      )}
    >
      {children}
    </ErrorBoundary>
  );
}

/**
 * Low-level UI component. Requires ancestor `DaemonWorkspaceProvider` and
 * `DaemonSessionProvider` from `@qwen-code/web-shell`. The consumer
 * owns those providers, so this boundary covers only what we render (`App`).
 */
export function WebShell(props: WebShellProps) {
  return (
    <RootBoundary
      language={props.language ? normalizeLanguage(props.language) : undefined}
    >
      <App {...props} />
    </RootBoundary>
  );
}

/**
 * Batteries-included component for product integrations. It wraps WebShell
 * with both daemon providers, so MCP/tools/skills/memory/agents/session APIs
 * are available without extra setup.
 */
export function WebShellWithProviders(props: WebShellWithProvidersProps) {
  const {
    browserNotifications,
    clientType,
    urlNavigation,
    baseUrl,
    initialCapabilities,
    sessionAdapter,
    token,
    fetch,
    sessionId,
    workspaceId,
    workspaceCwd,
    sessionContext,
    lockWorkspaceCwd,
    clientId,
    restartSseOnPrompt,
    historyPageSize,
    viewHidden,
    ...webShellProps
  } = props;
  const resolvedBaseUrl = resolveBaseUrl(baseUrl);
  const explicitlyScopedWorkspace =
    sessionContext?.kind === 'workspace' ||
    Boolean(lockWorkspaceCwd || workspaceCwd || workspaceId);
  const activeAdapter =
    (sessionContext?.kind === 'standalone' && !explicitlyScopedWorkspace) ||
    (sessionAdapter?.supportsWorkspace &&
      explicitlyScopedWorkspace &&
      (!sessionContext || sessionContext.kind === 'workspace'))
      ? sessionAdapter
      : undefined;
  const shell = (
    <DaemonWorkspaceProvider
      clientType={clientType}
      baseUrl={resolvedBaseUrl}
      token={token}
      fetch={fetch}
      initialCapabilities={initialCapabilities}
      sessionAdapter={activeAdapter}
    >
      <WorkspaceSessionProvider
        urlNavigation={urlNavigation}
        sessionId={sessionId}
        workspaceId={workspaceId}
        workspaceCwd={workspaceCwd}
        sessionContext={sessionContext}
        sessionAdapter={activeAdapter}
        lockWorkspaceCwd={lockWorkspaceCwd}
        clientId={clientId}
        restartSseOnPrompt={restartSseOnPrompt}
        historyPageSize={historyPageSize}
        viewHidden={viewHidden}
        webShellProps={webShellProps}
      />
    </DaemonWorkspaceProvider>
  );

  return (
    <RootBoundary
      language={
        webShellProps.language
          ? normalizeLanguage(webShellProps.language)
          : undefined
      }
    >
      <BrowserTurnNotifications
        language={normalizeLanguage(webShellProps.language)}
        options={browserNotifications}
        active={browserNotifications !== undefined}
      >
        {shell}
      </BrowserTurnNotifications>
    </RootBoundary>
  );
}

/** Alias for consumers who prefer a standalone naming style. */
export const StandaloneWebShell = WebShellWithProviders;
export type StandaloneWebShellProps = WebShellWithProvidersProps;

export type {
  WebShellApi,
  WebShellComposerPlaceholders,
  WebShellComposerPlaceholderState,
  WebShellSlashCommand,
  WebShellSlashCommandHandler,
  WebShellProps,
  WebShellSidebarOptions,
  BugReportInfo,
  SessionChangeEvent,
} from './App';
export type { WebShellShadowDom, WebShellShadowDomOptions } from './shadowDom';
export type { ToastTone } from './components/ToastHost';
export type {
  WebShellSidebarBranding,
  WebShellSidebarCustomItem,
  WebShellSidebarCustomPageContext,
  WebShellSidebarFooterItem,
  WebShellSidebarFooterOptions,
  WebShellSidebarFooterSlots,
  WebShellSidebarSlotContent,
  WebShellSidebarLockedWorkspace,
  WebShellSidebarPrimaryNavOptions,
  WebShellSidebarPrimaryNavItem,
  WebShellSidebarSessionActionsOptions,
  WebShellSidebarSessionActionItem,
  WebShellSidebarSessionInlineActionItem,
  WebShellSidebarWorkspaceOverviewOptions,
  WorkspaceManagementTarget,
  WorkspaceOverviewItem,
} from './components/sidebar/WebShellSidebar';
export type { WebShellLanguage } from './i18n';
export type { WebShellTheme } from './themeContext';
export type { WebShellPresetId, WebShellThemePresets } from './themes/presets';
export type { WebShellBrand, WebShellResolvedBrand } from './brandContext';
export type {
  CommandDisplayCategory,
  CommandDisplayCategoryOrder,
} from './utils/commandDisplay';
export type { ComposerToolbarAction } from './components/ChatEditor';
export type {
  CodeBlockRenderer,
  MarkdownContentSource,
  MarkdownTableMode,
  MarkdownRenderContext,
  ToolHeaderExtraRenderer,
  ToolHeaderExtraRenderInfo,
  ToolHeaderKind,
  ComposerTagClickHandler,
  ComposerTagRenderer,
  AssistantTurnFooterRenderer,
  UserMessageContentRenderer,
  UserMessageContentRenderInfo,
  UserMessageContentParser,
  ComposerHeaderRenderer,
  ComposerFooterRenderer,
  ComposerToolbarStartRenderer,
  ComposerToolbarRightRenderer,
  WebShellAtItemRenderInfo,
  WebShellAtItemRenderer,
  WebShellComposerApi,
  WebShellBuiltinComposerTagKind,
  WebShellBuiltinAtProviderId,
  WebShellBuiltinAtProvidersConfig,
  WebShellComposerInput,
  WebShellComposerTag,
  WebShellComposerTagIconMap,
  WebShellComposerTagKind,
  WebShellComposerTagOptions,
  WebShellComposerTagPlacement,
  WebShellComposerToolbarRenderInfo,
  WebShellComposerToolbarStartRenderInfo,
  WebShellComposerToolbarRightRenderInfo,
  WebShellComposerTextOptions,
  WelcomeFooterRenderer,
  WelcomeHeaderRenderer,
  ChatHeaderRenderer,
  ChatHeaderRenderInfo,
  WebShellChatHeaderItem,
  WebShellChatHeaderOptions,
  WebShellRightPanelItem,
  WebShellRightPanelOptions,
  WebShellEnvironmentPanelItem,
  WebShellEnvironmentPanelOptions,
  WebShellFooterRenderInfo,
  FooterRenderer,
  LoadingPhrasesResolver,
  WebShellAtProviderTab,
  WebShellAtItem,
  WebShellAssetProvider,
  WebShellAssetReference,
  WebShellAtProvider,
  WebShellWorkspaceDirectoryPicker,
  WebShellBottomStatusItem,
  WebShellCodeBlockRenderInfo,
  WebShellMarkdownChartCustomization,
  WebShellMarkdownCustomization,
  WebShellFootnote,
  WebShellSource,
  WebShellSourceReference,
  WebShellSourceIconResolver,
  WebShellFootnoteIconResolver,
  WebShellFootnotePreviewInfo,
  WebShellFootnotePreviewHandle,
  WebShellFootnotePreviewMount,
  WebShellAssistantMessageInfo,
  WebShellAssistantTurnOutcome,
  WebShellAssistantTurnSettledEvent,
  WebShellAssistantTurnFooterRenderInfo,
  ArtifactActionsRenderInfo,
  ArtifactActionsRenderer,
  ArtifactImageRenderer,
  WebShellArtifactCustomization,
  WebShellBackendCapabilities,
  ResolvedWebShellBackendCapabilities,
  WebShellIconSource,
  WebShellTaskInfo,
  WebShellUserMessagePart,
  WebShellAgentTask,
  WebShellShellTask,
  WebShellMonitorTask,
  WebShellWorkflowTask,
  WebShellPreparedSubmit,
  WebShellSubmitSnapshot,
  WebShellSessionArtifactsChange,
  WebShellSessionArtifactsChangeReason,
  WebShellModelInfo,
  WebShellSkillInfo,
  WebShellAssistantFeedbackInfo,
  WebShellAssistantFeedbackOptions,
  WebShellAssistantFeedbackRating,
  WebShellAssistantFeedbackUserMessage,
  AssistantFeedbackHandler,
} from './customization';
export type { WelcomeHeaderProps } from './components/WelcomeHeader';
export type {
  PaneHeaderActionsInfo,
  PaneHeaderActionsRenderer,
} from './components/ChatPane';
export type {
  ArtifactFilter,
  TurnOutputKind,
  TurnOutputOpenRequest,
} from './components/artifacts/TurnOutputs';
export {
  ECHARTS_FULLDATA_LANGUAGE,
  EchartsFullDataBlock,
  createMarkdownChartRegistry,
  createEchartsFullDataRenderer,
} from './components/messages/MarkdownChartRenderer';
export type {
  DatasetCell,
  EchartsFullDataBlockProps,
  EchartsFullDataOption,
  EchartsFullDataRefMeta,
  EchartsFullDataRefResolver,
  EchartsFullDataResolvedDataset,
  EchartsFullDataRendererOptions,
  EchartsInstance,
  EchartsRuntime,
  EchartsRuntimeLoader,
} from './components/messages/MarkdownChartRenderer';

export { WEB_SHELL_SETTING_ITEM_IDS } from './settings';
export type {
  WebShellSettingItemId,
  WebShellSettingsOptions,
} from './settings';

export type { WebShellModelManagementOptions } from './modelManagement';
export type {
  WebShellModelPickerContext,
  WebShellModelPickerItemContext,
  WebShellModelPickerItemDetailsContext,
  WebShellModelPickerMount,
  WebShellModelPickerOptions,
} from './model-picker';
export type {
  WebShellUnavailableModel,
  WebShellUnavailableModelTooltipHandle,
  WebShellUnavailableModelTooltipInfo,
  WebShellUnavailableModelTooltipMount,
} from './unavailableModels';
export type {
  WebShellMessageNavigationRequest,
  WebShellMessageNavigationResult,
} from './hooks/useMessageNavigation';
export { highlightCode } from './components/messages/codeHighlighter';
export type { CodeHighlightRequest } from './components/messages/codeHighlighter';

export {
  QwenSubscriptionPanel,
  QwenSubscriptionFlow,
} from './components/messages/QwenSubscriptionPanel';

export {
  createWebShellSlotRegistry,
  EMPTY_WEB_SHELL_SLOT_REGISTRY,
  WebShellSlotConflictError,
  type WebShellChainSlotEntry,
  type WebShellChainSlotRegistration,
  type WebShellKeyedSlotEntry,
  type WebShellKeyedSlotRegistration,
  type WebShellListSlotEntry,
  type WebShellListSlotRegistration,
  type WebShellPlugin,
  type WebShellPluginApi,
  type WebShellSingleSlotEntry,
  type WebShellSingleSlotRegistration,
  type WebShellSlotConflictReason,
  type WebShellSlotDisposer,
  type WebShellSlotRegistry,
} from './plugins/slot-registry';
export {
  WebShellSlotProvider,
  useWebShellSlotRegistry,
  type WebShellSlotProviderProps,
} from './plugins/WebShellSlotProvider';
export {
  createExtensionWebUiPlugin,
  ExtensionWebUiSandbox,
  type CreateExtensionWebUiPluginOptions,
  type ExtensionWebUiPluginSource,
  type ExtensionWebUiSandboxProps,
} from './plugins/ExtensionWebUiSandbox';
export type {
  WebShellArtifactActionSlotProps,
  WebShellArtifactActionSurface,
  WebShellChangesLensSlotProps,
  WebShellDiffLineAnnotationSlotProps,
  WebShellDiffLineType,
  WebShellExtensionDetailSectionSlotProps,
  WebShellFileActionSlotProps,
  WebShellFileActionSurface,
  WebShellMarkdownFenceSlotProps,
  WebShellOpenPluginTabRequest,
  WebShellPluginManagerTabPanelSlotProps,
  WebShellPluginManagerTabTriggerDescriptor,
  WebShellPluginManagerTabTriggerSlotProps,
  WebShellRightPanelEmptyActionSlotProps,
  WebShellRightPanelMenuItemDescriptor,
  WebShellRightPanelMenuItemSlotProps,
  WebShellRightPanelTabSlotProps,
  WebShellSettingsSectionSlotProps,
  WebShellSidebarSessionMenuItemDescriptor,
  WebShellSidebarSessionMenuItemSlotProps,
  WebShellSidebarSessionRowSlotProps,
  WebShellSlotContract,
  WebShellSlotKey,
  WebShellSlotKind,
  WebShellSlotMap,
  WebShellSlotName,
  WebShellSlotNamesByKind,
  WebShellSlotProps,
  WebShellToolAnnotationSlotProps,
  WebShellToolViewSlotProps,
} from './plugins/slot-types';
