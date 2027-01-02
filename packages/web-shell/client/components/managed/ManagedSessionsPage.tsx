import { InfoIcon, TerminalIcon } from 'lucide-react';
import { ManagedUserMessageQueue } from './ManagedUserMessageQueue';
import { useManagedUserMessages } from './use-managed-user-messages';
import { useManagedSideQueries } from './use-managed-side-queries';
import { ManagedSideQueryPanel } from './ManagedSideQueryPanel';
import { AutoRecapHint } from '../composer/AutoRecapHint';
import { startsWithShellBang } from '../composer/shell-mode-input';
import { useManagedCompressCommand } from './use-managed-compress-command';
import { managedSideQueryCommand } from './managed-side-query-command';
import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { languageDirection, useI18n } from '../../i18n';
import { modelShortcutKey, recordModelSwitch } from '../model-shortcuts';
import { useManagedRecoveryText } from './managed-recovery-messages';
import shellStyles from '../../App.module.css';
import pageStyles from './ManagedSessionsPage.module.css';
import type { Message } from '../../adapters/types';
import type { MessageListHandle } from '../MessageList';
import {
  managedTrajectoryOwnerKey,
  useManagedTrajectoryNavigation,
} from '../../trajectory/use-managed-trajectory-navigation';
import {
  ToolDetailsContext,
  type ToolDetailsLoader,
} from '../messages/tools/ToolDetailsContext';
import { managedToolDetailsLoader } from './managed-tool-details';
import { ChatSurface } from '../../chat-core/ChatSurface';
import { ManagedConversationSearch } from './ManagedConversationSearch';
import type { WorkspaceSelectorOption } from '../WorkspaceSelector';
import { WelcomeHeader } from '../WelcomeHeader';
import { managedAssetSource } from './managed-asset-reference';
import { useWebShellCustomization } from '../../customization';
import { ChatContextHeader } from '../ChatContextHeader';
import { SessionRenameDialog } from '../dialogs/SessionRenameDialog';
import type {
  EditorHandle,
  ComposerSubmitCommit,
} from '../../hooks/useComposerCore';
import {
  captureComposerDraftGuard,
  getComposerDraftStorageKey,
} from '../../hooks/useComposerCore';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { Drawer, DrawerContent, DrawerTitle } from '../ui/drawer';
import { createManagedMessageProjector } from './managed-session-messages';
import {
  getManagedClientId,
  managedRequestId,
} from './managed-session-storage';
import {
  getComposerPlaceholderKey,
  getComposerPlaceholderState,
} from '../../utils/composerInputState';
import { useManagedFileReferences } from './use-managed-file-references';
import type { ComposerSubmitMetadata } from '../../hooks/useComposerCore';
import {
  useManagedSession,
  type ManagedRequestClock,
} from './use-managed-session';
import {
  ManagedSessionActions,
  ManagedLifecycleConfirmation,
} from './ManagedSessionActions';
import { ManagedSessionHooksDialog } from './ManagedSessionHooksDialog';
import {
  ManagedSessionLifecycleStatusBanner,
  fallbackLifecycleStateFromSummary,
  lifecycleCodeText,
  managedSessionStateLabel,
} from './ManagedSessionLifecycleStatus';
import { useManagedSessionLifecycle } from './use-managed-session-lifecycle';
import { notifyManagedWorkspaceRefresh } from './local-workspace-managed-import-state';
import { downloadManagedSession } from './managed-session-export';
import { JavaManagedAgentHttpError } from './java-managed-agent-client';
import type { ManagedLifecycleAction } from './managed-agent-provider';
import { useManagedRecovery } from './use-managed-recovery';
import { ManagedExternalReattachBanner } from './ManagedExternalReattachBanner';
import {
  useManagedTurnCancel,
  type ManagedTurnCancelObserver,
} from './use-managed-turn-cancel';
import { useManagedSessionRename } from './use-managed-session-rename';
import { managedActionKey, useManagedActions } from './use-managed-actions';
import { useManagedChatControllerFromState } from './use-managed-chat-controller';
import {
  exceedsManagedQuestionAnswerLimits,
  managedQuestionAnswersFromDraft,
} from './managed-question-response';
import { useManagedContextCompression } from './use-managed-context-compression';
import { useManagedModelChange } from './use-managed-model-change';
import { toManagedSessionModelProps } from './managed-reasoning-controls';
import { useManagedModelHealth } from './use-managed-model-health';
import { useManagedApprovalChange } from './use-managed-approval-change';
import { useManagedPermissionRulesControl } from './ManagedPermissionRulesDialog';
import { useManagedSkills } from './use-managed-skills';
import { useManagedMcp } from './use-managed-mcp';
import { isNonRetryableClientError } from './managed-request-error';
import { ManagedSessionProgress } from './ManagedSessionProgress';
import { WorkspaceBindingCreator } from './WorkspaceBindingCreator';
import { ManagedWorktreeStatus } from './ManagedSessionWorktrees';
import { buildManagedSessionHeaderLocation } from './ExternalWorkspaceExecutionBadge';
import { getComputeNodesMessages } from './compute-nodes/compute-nodes-messages';
import type { ManagedCreationSkillsSource } from './managed-creation-skills';
import {
  ManagedGatewayContext,
  ManagedGatewayDraftContext,
  ManagedSheetContext,
  ManagedStandaloneSidebar,
} from './ManagedStandaloneSidebar';
import { useLocalWorkersNavigation } from './LocalWorkersPage';
import { ManagedGatewayNavigation } from './ManagedGatewayNavigation';
import { ManagedStatusEmbeddedEntry } from './status/ManagedStatusLauncher';
import {
  EMPTY_MANAGED_SEARCH_STATE,
  fetchManagedSessionCatalogOrSearch,
  managedSearchTargetKey,
  mergeManagedSessionCatalog,
  planManagedSessionListFetch,
  replaceManagedSessionCatalog,
  withManagedListAttention,
  resolveManagedSearchTarget,
  useManagedBackgroundPoll,
  syncManagedSessionSummary,
  useManagedSidebarBridge,
  type ManagedNavigationSearchScope,
  type ManagedSessionListScope,
  type ManagedSidebarHostFilters,
  type ManagedSidebarPage,
  type ManagedSidebarSnapshot,
  type ManagedSidebarWorkspaceOrder,
} from './managed-sidebar-bridge';
import { ListLoadMore } from '../../sidebar-core/AsyncListFeedback';
import { ManagedWorkspaceNavigation } from './ManagedWorkspaceNavigation';
import { useManagedGitCatalog } from './managed-git-session';
import {
  ManagedChangesTrigger,
  useManagedGitDialog,
} from './use-managed-git-dialog';
import { useManagedSessionHeaderWorkspaceDisplay } from './ManagedSessionWorkspaceBadges';
import { ManagedSessionNavigationRow } from './ManagedSessionNavigationRow';
import { ManagedSessionUnreadSlot } from './ManagedSessionUnreadSlot';
import { managedSessionListsComplete } from './managed-session-lists-complete';
import { useManagedSessionDetails } from './ManagedSessionDetailsDialog';
import { ManagedGitHubPrsDialogs } from './ManagedGitHubPrsDialogs';
import { useManagedGitHubPrs } from './use-managed-github-prs';
import {
  ManagedArchivedSessions,
  type ManagedArchivedSessionsStatus,
} from './ManagedArchivedSessions';
import {
  canRetryManagedLifecycleOperation,
  isManagedSessionRunning,
  isManagedSessionTransitioningLifecycle,
} from './managed-agent-provider';
import { ManagedRightPanel } from './ManagedRightPanel';
import {
  hasAnyManagedRightPanelSurface,
  isManagedRightPanelAvailable,
  managedPanelFiles,
  markManagedPanelClosed,
  readPersistedManagedPanelSession,
  useManagedRightPanelLayout,
  useManagedTerminalRegistry,
} from './use-managed-right-panel-layout';
import { useIsLargeScreen } from '../../hooks/useIsLargeScreen';
import { RIGHT_PANEL_DRAWER_WIDTH_CLASSES } from '../right-panel/RightPanelShell';
import { useIsTouchComposer } from '../../hooks/useIsTouchComposer';
import {
  hasOpenBlockingModal,
  useManagedEscapeCancel,
} from './use-managed-escape-cancel';
import {
  findRetryableManagedTurnError,
  markRetryableManagedTurnError,
} from './managed-turn-retry';
import { ManagedInboxStatusPanel } from './ManagedInboxStatusPanel';
import { ManagedPendingActionsHeader } from './ManagedPendingActionsHeader';
import { ManagedArtifactLibraryPage } from './ManagedArtifactLibraryPage';
import { ManagedDeliverablePanel } from './ManagedDeliverablePanel';
import { useManagedDeliverables } from './use-managed-deliverables';
import { useManagedTurnArtifacts } from './use-managed-turn-artifacts';
import type { TurnOutputOpenRequest } from '../artifacts/TurnOutputs';
import {
  ManagedSurfaceDecisionsDialog,
  managedSurfaceDecisionsTitle,
} from './ManagedSurfaceDecisionsDialog';
import { ManagedUpgrade } from './ManagedUpgrade';
import { ManagedTaskPanel, taskCancelMessage } from './ManagedTaskPanel';
import { validWorkerEnvironment } from './ManagedWorkerEnvironment';
import { useManagedTaskPanel } from './use-managed-task-panel';
import { ManagedChildSessionView } from './ManagedChildSessionView';
import { ManagedDiagnosticsPanel } from './ManagedDiagnosticsPanel';
import { managedDiagnosticStatsToUsageSnapshot } from './managed-usage-stats';
import type { ManagedDiagnosticsTab } from './use-managed-diagnostics';
import { useManagedDiagnosticsText } from './managed-diagnostics-messages';
import { useManagedTaskCancel } from './use-managed-task-cancel';
import { ComposerUsageStats } from '../ComposerUsageStats';
import { TodoFullList } from '../messages/TodoView';
import { getLatestSuccessfulTodos } from '../../utils/todos';
import { getShadowAwareActiveElement } from '../../utils/dom';
import { useWebShellPortalRoot } from '../../portalRoot';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
  ManagedAgentWorkspace,
  ManagedInputBlock,
} from './managed-agent-provider';
import { ManagedLocalFilesControl } from '../ManagedLocalFilesControl';
import type { PromptImage, PromptFile } from '../../adapters/promptTypes';
import { encodeManagedInput } from './managed-input';
import {
  readManagedPending,
  saveManagedPending as persistPending,
} from './managed-pending-storage';
import {
  managedSnapshots,
  pendingAsset,
  pendingDraft,
  pendingDraftSnapshot,
  readPending,
  type PendingElsewhereAction,
  type PendingPrompt,
} from './managed-pending-prompt';
import {
  ManagedComposerStatus,
  useManagedComposerStatus,
} from './managed-composer-status';
import {
  clearAcceptedManagedDraft,
  submitRetriedTurn,
  useRestorePendingDraft,
} from './managed-pending-restore';
import {
  appendOptimisticManagedMessage,
  createOptimisticManagedMessage,
  hasReconciledManagedOptimisticMessage,
  type OptimisticManagedMessage,
} from './optimistic-managed-messages';

interface ManagedSessionListError {
  readonly httpError?: JavaManagedAgentHttpError;
}

export function ManagedSessionsPage({
  sessionId,
  workspaceCreationOpen,
  onWorkspaceCreationOpenChange,
  onWorkspaceCreated,
  onOpenLocalWorkspace,
  daemonWorkspaces,
  onSelectDaemonWorkspace,
  onWorkspacesChange,
  onSelectSession,
  onOpenSession,
  onOpenExtensions,
  workspaceId,
  onSelectWorkspace,
  onSessionWorkspaceChange,
  managedAgentProvider,
  enableDeploymentUpgrade,
  enableServiceStatus = false,
  hostSessionOnly = false,
  navigationTarget,
  archivedNavigationTarget,
  onArchivedSessionsStatusChange,
  renderNavigation,
  renderArchivedNavigation,
  interactive = true,
  creationSkills,
  navigationActive = interactive,
  navigationSearch = '',
  onRightPanelOpen,
  sidebarHostFilters,
  onSidebarSnapshotChange,
  buildTraceUrl,
}: {
  sessionId?: string;
  workspaceCreationOpen?: boolean;
  onWorkspaceCreationOpenChange?: (open: boolean) => void;
  onWorkspaceCreated?: (workspaceId: string) => void;
  onOpenLocalWorkspace?: () => void;
  daemonWorkspaces?: WorkspaceSelectorOption[];
  onSelectDaemonWorkspace?: (workspace: WorkspaceSelectorOption) => void;
  onWorkspacesChange?: (workspaces: ManagedAgentWorkspace[]) => void;
  onSelectSession: (
    sessionId: string | undefined,
    workspaceId?: string,
  ) => void;
  onOpenSession?: (sessionId: string, workspaceId?: string) => void;
  onOpenExtensions?: () => void;
  workspaceId?: string;
  onSelectWorkspace?: (workspaceId: string) => void;
  onSessionWorkspaceChange?: (workspaceId: string | null) => void;
  managedAgentProvider?: ManagedAgentProvider;
  enableDeploymentUpgrade?: boolean;
  enableServiceStatus?: boolean;
  hostSessionOnly?: boolean;
  /** Null keeps home layout while its sidebar slot is temporarily unmounted. */
  navigationTarget?: HTMLElement | null;
  archivedNavigationTarget?: HTMLElement | null;
  onArchivedSessionsStatusChange?: (
    status: ManagedArchivedSessionsStatus,
  ) => void;
  /** Wraps the portaled Session list so a host slot outside the shell keeps scoped CSS. */
  renderNavigation?: (navigation: ReactNode) => ReactNode;
  renderArchivedNavigation?: (archived: ReactNode) => ReactNode;
  interactive?: boolean;
  creationSkills?: ManagedCreationSkillsSource;
  navigationActive?: boolean;
  navigationSearch?: string;
  onRightPanelOpen?: (request: TurnOutputOpenRequest) => boolean | void;
  sidebarHostFilters?: ManagedSidebarHostFilters;
  onSidebarSnapshotChange?: (snapshot: ManagedSidebarSnapshot) => void;
  buildTraceUrl?: (traceId: string) => string | undefined;
}) {
  const { t } = useI18n();
  if (managedAgentProvider) {
    return (
      <ManagedSessionsContent
        key={managedAgentProvider.storageKey}
        sessionId={sessionId}
        workspaceCreationOpen={workspaceCreationOpen}
        onWorkspaceCreationOpenChange={onWorkspaceCreationOpenChange}
        onWorkspaceCreated={onWorkspaceCreated}
        onOpenLocalWorkspace={onOpenLocalWorkspace}
        daemonWorkspaces={daemonWorkspaces}
        onSelectDaemonWorkspace={onSelectDaemonWorkspace}
        onWorkspacesChange={onWorkspacesChange}
        onSelectSession={onSelectSession}
        onOpenSession={onOpenSession}
        onOpenExtensions={onOpenExtensions}
        workspaceId={workspaceId}
        onSelectWorkspace={onSelectWorkspace}
        onSessionWorkspaceChange={onSessionWorkspaceChange}
        provider={managedAgentProvider}
        showUpgrade={enableDeploymentUpgrade === true && !hostSessionOnly}
        enableServiceStatus={enableServiceStatus === true}
        hostSessionOnly={hostSessionOnly}
        cancellationEnabled={managedAgentProvider.canCancel}
        navigationTarget={navigationTarget}
        archivedNavigationTarget={archivedNavigationTarget}
        onArchivedSessionsStatusChange={onArchivedSessionsStatusChange}
        renderNavigation={renderNavigation}
        renderArchivedNavigation={renderArchivedNavigation}
        interactive={interactive}
        creationSkills={creationSkills}
        navigationActive={navigationActive}
        navigationSearch={navigationSearch}
        onRightPanelOpen={onRightPanelOpen}
        sidebarHostFilters={sidebarHostFilters}
        onSidebarSnapshotChange={onSidebarSnapshotChange}
        buildTraceUrl={buildTraceUrl}
      />
    );
  }
  return <p role="status">{t('managed.unavailable')}</p>;
}

const FAILURE_MESSAGES = {
  model_payment_required: [
    'Model API payment required (HTTP 402). Check the provider account balance and billing before retrying.',
    '模型接口要求支付（HTTP 402），可能是余额不足或计费受限。请检查供应商账户余额与计费状态后重试。',
    '模型介面要求支付（HTTP 402），可能是餘額不足或計費受限。請檢查供應商帳戶餘額與計費狀態後重試。',
    'Требуется оплата API модели (HTTP 402). Перед повтором проверьте баланс и биллинг аккаунта поставщика.',
  ],
  model_authentication_failed: [
    'Model API authentication failed (HTTP 401). Check the configured provider credentials.',
    '模型接口鉴权失败（HTTP 401）。请检查供应商凭据配置。',
    '模型介面鑑權失敗（HTTP 401）。請檢查供應商憑證配置。',
    'Ошибка аутентификации API модели (HTTP 401). Проверьте настроенные учётные данные поставщика.',
  ],
  model_access_denied: [
    'Model API access denied (HTTP 403). Check the provider account and model permissions.',
    '模型接口拒绝访问（HTTP 403）。请检查供应商账户与模型访问权限。',
    '模型介面拒絕訪問（HTTP 403）。請檢查供應商帳戶與模型訪問權限。',
    'Доступ к API модели запрещён (HTTP 403). Проверьте аккаунт поставщика и права на модель.',
  ],
  model_request_timeout: [
    'The model API request timed out. Try again later.',
    '模型接口请求超时，请稍后重试。',
    '模型介面請求超時，請稍後重試。',
    'Запрос к API модели превысил время ожидания. Попробуйте позже.',
  ],
  model_rate_limited: [
    'Model API rate limit exceeded (HTTP 429). Wait and try again later.',
    '模型接口触发限流（HTTP 429），请稍后重试。',
    '模型介面觸發限流（HTTP 429），請稍後重試。',
    'Превышен лимит запросов API модели (HTTP 429). Подождите и попробуйте позже.',
  ],
  model_request_rejected: [
    'The model API rejected the request. Check the model configuration and input.',
    '模型接口拒绝了请求，请检查模型配置与输入内容。',
    '模型介面拒絕了請求，請檢查模型配置與輸入內容。',
    'API модели отклонил запрос. Проверьте конфигурацию модели и входные данные.',
  ],
  model_service_unavailable: [
    'The model API service is unavailable. Try again later.',
    '模型接口服务暂不可用，请稍后重试。',
    '模型介面服務暫不可用，請稍後重試。',
    'Сервис API модели недоступен. Попробуйте позже.',
  ],
  model_request_failed: [
    'Model API request failed. Check the server logs for this session before retrying.',
    '模型接口请求失败，请根据当前会话检查服务日志后再重试。',
    '模型介面請求失敗，請根據當前會話檢查服務日誌後再重試。',
    'Запрос к API модели не удался. Перед повтором проверьте журналы сервера для этой сессии.',
  ],
  hosted_turn_failed: [
    'The turn failed. Check the server logs for this session to identify the cause.',
    '本轮执行失败，请根据当前会话检查服务日志以定位具体原因。',
    '本輪執行失敗，請根據當前會話檢查服務日誌以定位具體原因。',
    'Ход не удался. Проверьте журналы сервера для этой сессии, чтобы найти причину.',
  ],
} as const satisfies Record<string, readonly [string, string, string, string]>;

const FAILURE_AR_MESSAGES: Record<keyof typeof FAILURE_MESSAGES, string> = {
  model_payment_required:
    'يتطلب واجهة برمجة النموذج الدفع (HTTP 402). تحقق من رصيد حساب المزوّد والفوترة قبل إعادة المحاولة.',
  model_authentication_failed:
    'فشلت مصادقة واجهة برمجة النموذج (HTTP 401). تحقق من بيانات اعتماد المزوّد المهيأة.',
  model_access_denied:
    'تم رفض الوصول إلى واجهة برمجة النموذج (HTTP 403). تحقق من حساب المزوّد وأذونات النموذج.',
  model_request_timeout:
    'انتهت مهلة طلب واجهة برمجة النموذج. حاول مرة أخرى لاحقاً.',
  model_rate_limited:
    'تم تجاوز حد المعدل لواجهة برمجة النموذج (HTTP 429). انتظر وحاول لاحقاً.',
  model_request_rejected:
    'رفضت واجهة برمجة النموذج الطلب. تحقق من تهيئة النموذج والإدخال.',
  model_service_unavailable:
    'خدمة واجهة برمجة النموذج غير متاحة. حاول مرة أخرى لاحقاً.',
  model_request_failed:
    'فشل طلب واجهة برمجة النموذج. افحص سجلات الخادم لهذه الجلسة قبل إعادة المحاولة.',
  hosted_turn_failed: 'فشل الدور. افحص سجلات الخادم لهذه الجلسة لتحديد السبب.',
};

const FAILURE_JA_MESSAGES: Record<keyof typeof FAILURE_MESSAGES, string> = {
  model_payment_required:
    'モデル API の支払いが必要です (HTTP 402)。再試行する前に、プロバイダーのアカウント残高と請求状況を確認してください。',
  model_authentication_failed:
    'モデル API の認証に失敗しました (HTTP 401)。設定されているプロバイダーの認証情報を確認してください。',
  model_access_denied:
    'モデル API へのアクセスが拒否されました (HTTP 403)。プロバイダーのアカウントとモデルの権限を確認してください。',
  model_request_timeout:
    'モデル API のリクエストがタイムアウトしました。しばらくしてから再試行してください。',
  model_rate_limited:
    'モデル API のレート制限を超過しました (HTTP 429)。しばらく待ってから再試行してください。',
  model_request_rejected:
    'モデル API がリクエストを拒否しました。モデルの設定と入力を確認してください。',
  model_service_unavailable:
    'モデル API サービスが利用できません。しばらくしてから再試行してください。',
  model_request_failed:
    'モデル API のリクエストに失敗しました。再試行する前に、このセッションのサーバーログを確認してください。',
  hosted_turn_failed:
    'ターンが失敗しました。原因を特定するには、このセッションのサーバーログを確認してください。',
};

function ManagedSessionsContent({
  sessionId,
  workspaceCreationOpen,
  onWorkspaceCreationOpenChange,
  onWorkspaceCreated,
  onOpenLocalWorkspace,
  daemonWorkspaces,
  onSelectDaemonWorkspace,
  onWorkspacesChange,
  onSelectSession,
  onOpenSession,
  onOpenExtensions,
  workspaceId: hostWorkspaceId,
  onSelectWorkspace: onHostSelectWorkspace,
  onSessionWorkspaceChange,
  provider,
  showUpgrade,
  enableServiceStatus,
  hostSessionOnly,
  cancellationEnabled,
  navigationTarget,
  archivedNavigationTarget,
  onArchivedSessionsStatusChange,
  renderNavigation,
  renderArchivedNavigation,
  interactive: hostInteractive,
  creationSkills,
  navigationActive,
  navigationSearch,
  onRightPanelOpen,
  sidebarHostFilters,
  onSidebarSnapshotChange,
  buildTraceUrl,
}: {
  sessionId?: string;
  workspaceCreationOpen?: boolean;
  onWorkspaceCreationOpenChange?: (open: boolean) => void;
  onWorkspaceCreated?: (workspaceId: string) => void;
  onOpenLocalWorkspace?: () => void;
  daemonWorkspaces?: WorkspaceSelectorOption[];
  onSelectDaemonWorkspace?: (workspace: WorkspaceSelectorOption) => void;
  onWorkspacesChange?: (workspaces: ManagedAgentWorkspace[]) => void;
  onSelectSession: (
    sessionId: string | undefined,
    workspaceId?: string,
  ) => void;
  onOpenSession?: (sessionId: string, workspaceId?: string) => void;
  onOpenExtensions?: () => void;
  workspaceId?: string;
  onSelectWorkspace?: (workspaceId: string) => void;
  onSessionWorkspaceChange?: (workspaceId: string | null) => void;
  provider: ManagedAgentProvider;
  showUpgrade: boolean;
  enableServiceStatus: boolean;
  hostSessionOnly: boolean;
  cancellationEnabled: boolean;
  navigationTarget?: HTMLElement | null;
  archivedNavigationTarget?: HTMLElement | null;
  onArchivedSessionsStatusChange?: (
    status: ManagedArchivedSessionsStatus,
  ) => void;
  renderNavigation?: (navigation: ReactNode) => ReactNode;
  renderArchivedNavigation?: (archived: ReactNode) => ReactNode;
  interactive: boolean;
  creationSkills?: ManagedCreationSkillsSource;
  navigationActive: boolean;
  navigationSearch: string;
  onRightPanelOpen?: (request: TurnOutputOpenRequest) => boolean | void;
  sidebarHostFilters?: ManagedSidebarHostFilters;
  onSidebarSnapshotChange?: (snapshot: ManagedSidebarSnapshot) => void;
  buildTraceUrl?: (traceId: string) => string | undefined;
}) {
  const { t, language } = useI18n();
  // 宿主定制（欢迎头等）经 WebShellCustomizationProvider 已传入；此前 Managed 页未消费，
  // 导致同一宿主下 Managed 与普通会话呈现两套欢迎区。这里与普通分支同一口径消费。
  // 与 ChatPane 消费同一份 customization：宿主传入的定制品此处同样生效，
  // 不新增宿主 API；此前只有 WelcomeHeader 被消费，导致 Managed 与 ordinary 呈现两套外壳。
  const {
    renderWelcomeHeader,
    renderWelcomeFooter,
    renderComposerFooter: CustomComposerFooter,
    showManagedSessionHeader = true,
    alignManagedChatWithHost = false,
    composerPlaceholders,
    assetProvider,
    artifactsProvider,
  } = useWebShellCustomization();
  const diagnosticsText = useManagedDiagnosticsText();
  const recoveryText = useManagedRecoveryText();
  const home = hostSessionOnly || navigationTarget !== undefined;
  const gateway = useContext(ManagedGatewayContext) && !home;
  const gatewayDraft = useContext(ManagedGatewayDraftContext);
  const workspaceId = gatewayDraft?.workspaceId ?? hostWorkspaceId;
  const onSelectWorkspace =
    gatewayDraft?.selectWorkspace ?? onHostSelectWorkspace;
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const pageRef = useRef<HTMLDivElement>(null);
  const sidebarTrigger = useRef<HTMLButtonElement>(null);
  const workersNav = useLocalWorkersNavigation(
    () => setSidebarOpen(false),
    () => pageRef.current?.focus({ preventScroll: true }),
    sessionId,
  );
  const interactive = hostInteractive && !workersNav.page;
  const [canOpenLibrary, setCanOpenLibrary] = useState<boolean | undefined>(
    undefined,
  );
  useEffect(() => setCanOpenLibrary(undefined), [provider]);
  const [conversationSearchOpen, setConversationSearchOpen] = useState(false);
  const clientId = useMemo(
    () => getManagedClientId(provider.storageKey),
    [provider.storageKey],
  );
  const recoveryRequestSeqRef = useRef(0);
  const recoveryRequestClock = useMemo<ManagedRequestClock>(
    () => ({
      next: () => ++recoveryRequestSeqRef.current,
      latest: () => recoveryRequestSeqRef.current,
    }),
    [],
  );
  const detail = useManagedSession(
    provider,
    clientId,
    sessionId,
    recoveryRequestClock,
  );
  const summary = detail.summary;
  const currentSummary = summary?.sessionId === sessionId ? summary : undefined;
  // 面板关闭或隐藏保活时不再 3s 轮询任务列表；未结算的取消意图仍需后台对账
  const [cancelPending, setCancelPending] = useState(false);
  const { tasks, tasksEnabled, taskPanelOpen, setTaskPanelSession } =
    useManagedTaskPanel(provider, clientId, sessionId, currentSummary, {
      denied: !!(
        detail.signals?.session?.final || detail.signals?.session?.authFailure
      ),
      interactive,
      hostSessionOnly,
      cancelPending,
    });
  const deliverablesState = useManagedDeliverables({
    sessionId,
    clientId,
    deliverables: provider.deliverables,
    artifactsProvider,
    version: detail.deliverablesVersion,
    interactive,
  });
  const [deliverablePanelState, setDeliverablePanelState] = useState<
    { sessionId: string; selectedArtifactId?: string } | undefined
  >(undefined);
  const deliverablePanelOpen =
    Boolean(sessionId) && deliverablePanelState?.sessionId === sessionId;
  const toggleDeliverablePanel = useCallback(
    (targetSessionId: string | undefined) => {
      if (!targetSessionId) return;
      if (!deliverablePanelOpen) {
        setTaskPanelSession(undefined);
        setOutputTarget(undefined);
      }
      setDeliverablePanelState(
        deliverablePanelOpen ? undefined : { sessionId: targetSessionId },
      );
    },
    [deliverablePanelOpen, setTaskPanelSession],
  );
  const handleTurnOutputOpen = useCallback(
    (request: TurnOutputOpenRequest) => {
      const normalized =
        sessionId && !request.sourceSessionId
          ? { ...request, sourceSessionId: sessionId }
          : request;
      if (onRightPanelOpen && onRightPanelOpen(normalized) !== false) {
        return;
      }
      if (normalized.kind === 'artifact' && sessionId) {
        setTaskPanelSession(undefined);
        setOutputTarget(undefined);
        setDeliverablePanelState({
          sessionId,
          selectedArtifactId: normalized.artifactId,
        });
      }
    },
    [onRightPanelOpen, sessionId, setTaskPanelSession],
  );
  useEffect(() => {
    const selectedId = deliverablePanelState?.selectedArtifactId;
    if (
      !deliverablePanelOpen ||
      !selectedId ||
      deliverablesState.loading ||
      deliverablesState.artifacts.some((item) => item.id === selectedId)
    ) {
      return;
    }
    setDeliverablePanelState((current) =>
      current && current.selectedArtifactId === selectedId
        ? { sessionId: current.sessionId }
        : current,
    );
  }, [
    deliverablePanelOpen,
    deliverablePanelState?.selectedArtifactId,
    deliverablesState.artifacts,
    deliverablesState.loading,
  ]);
  const worktreeReady =
    !summary?.worktree || summary.worktree.state === 'ready';
  const active = summary && isManagedSessionRunning(summary.phase);
  const recovery = useManagedRecovery(
    provider,
    clientId,
    detail.summary,
    interactive,
    detail.refreshSummary,
    detail.summaryRequestSeq,
    recoveryRequestClock,
    detail.summaryTurnConflictRef,
  );
  const confirmExternalReattach = useMemo(
    () =>
      sessionId && provider.recovery?.confirmReattach
        ? (request: {
            idempotencyKey: string;
            reason?: string;
            requestId: string;
            signal?: AbortSignal;
          }) =>
            provider.recovery!.confirmReattach!(sessionId, {
              clientId,
              ...request,
            })
        : undefined,
    [clientId, provider.recovery, sessionId],
  );
  // The recovery hold can disagree with the raw summary while the hook keeps a
  // confirmed verdict through one replica miss, so send gates follow the hook.
  const recoveryCanSend = recovery.canSend ?? summary?.capabilities.canSend;
  const sessionEnded = recovery.value?.reasonCode === 'session_not_active';
  const cancelObserverRef = useRef<ManagedTurnCancelObserver | undefined>(
    undefined,
  );
  const turnCancelObserver = useMemo<ManagedTurnCancelObserver>(
    () => ({
      onAccepted: (admission) =>
        cancelObserverRef.current?.onAccepted?.(admission),
      onSettlement: (settlement) =>
        cancelObserverRef.current?.onSettlement?.(settlement),
      onError: (error) => cancelObserverRef.current?.onError?.(error),
    }),
    [],
  );
  const turnCancel = useManagedTurnCancel(
    provider,
    clientId,
    hostSessionOnly && !cancellationEnabled ? undefined : sessionId,
    detail.summary,
    interactive && (!hostSessionOnly || cancellationEnabled),
    detail.refreshSummary,
    turnCancelObserver,
  );
  const sessionWorkspaceId =
    sessionId && detail.summary?.sessionId === sessionId
      ? (detail.summary.workspace?.workspaceId ?? null)
      : undefined;
  useEffect(() => {
    if (sessionWorkspaceId !== undefined) {
      onSessionWorkspaceChange?.(sessionWorkspaceId);
    }
  }, [sessionWorkspaceId, onSessionWorkspaceChange]);
  const handleClearWorkspace = useCallback(() => {
    onSessionWorkspaceChange?.(null);
  }, [onSessionWorkspaceChange]);
  const inputAttachmentsEnabled =
    summary?.capabilities.inputAttachments === true &&
    summary.sessionId === sessionId &&
    worktreeReady;
  const fileReferences = useManagedFileReferences(
    provider,
    clientId,
    inputAttachmentsEnabled ? summary.workspace : undefined,
    sessionId,
  );
  const skills = useManagedSkills(provider, clientId, sessionId);
  const mcp = useManagedMcp(provider, clientId, sessionId, String(interactive));
  const referenceActions = useMemo(
    () =>
      fileReferences.actions || mcp
        ? {
            ...fileReferences.actions,
            ...mcp,
            scopeKey: JSON.stringify([
              fileReferences.actions?.scopeKey,
              mcp?.scopeKey,
            ]),
          }
        : undefined,
    [fileReferences.actions, mcp],
  );
  const portalRoot = useWebShellPortalRoot();
  const headerActionsTriggerRef = useRef<HTMLButtonElement | null>(null);
  const [surfaceDecisionsOpen, setSurfaceDecisionsOpen] = useState(false);
  const surfaceDecisionsTriggerRef = useRef<HTMLElement | null>(null);
  const openSurfaceDecisions = useCallback((trigger?: HTMLElement | null) => {
    surfaceDecisionsTriggerRef.current = trigger ?? null;
    setSurfaceDecisionsOpen(true);
  }, []);
  const [diagnosticsOwner, setDiagnosticsOwner] = useState<{
    provider: ManagedAgentProvider;
    clientId: string;
    sessionId: string;
    initialTab: ManagedDiagnosticsTab;
    trigger: HTMLElement | null;
  }>();
  useEffect(
    () => setDiagnosticsOwner(undefined),
    [provider, clientId, sessionId],
  );
  useEffect(() => {
    if (detail.signals?.session) setDiagnosticsOwner(undefined);
  }, [detail.signals?.session]);
  const [wideTasks, setWideTasks] = useState(false);
  const workerEnvironment = validWorkerEnvironment(
    currentSummary?.workerEnvironment,
  );
  const contentGridRef = useRef<HTMLDivElement>(null);
  const { terminalId, ensureTerminalId, clearTerminalId } =
    useManagedTerminalRegistry(provider.storageKey, sessionId);
  const publicChildren = detail.summary?.capabilities.childAgents === true;
  const [childView, setChildView] = useState<{
    provider: ManagedAgentProvider;
    clientId: string;
    root: string;
    child: string;
    trigger: Element | null;
  }>();
  useEffect(() => setChildView(undefined), [provider, clientId, sessionId]);
  const taskSnapshots = useMemo(
    () => (tasks.task ? [...tasks.page.data, tasks.task] : tasks.page.data),
    [tasks.page.data, tasks.task],
  );
  const taskCancel = useManagedTaskCancel(
    provider,
    clientId,
    sessionId,
    taskSnapshots,
    tasks.refresh,
    tasks.apply,
  );
  const cancelOutstanding = taskCancel.pendingTaskIds.length > 0;
  const tasksAvailable = Boolean(
    provider.tasks && (tasksEnabled || (currentSummary && cancelOutstanding)),
  );
  const environmentAvailable =
    tasksAvailable || !!workerEnvironment || taskPanelOpen;
  useEffect(() => setCancelPending(cancelOutstanding), [cancelOutstanding]);
  useEffect(() => {
    const element = pageRef.current;
    if (!element) return;
    const resize = () =>
      setWideTasks(element.getBoundingClientRect().width >= 1100);
    resize();
    const observer =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(resize)
        : undefined;
    observer?.observe(element);
    window.addEventListener('resize', resize);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', resize);
    };
    // A host that mounts before it has a session renders the ref-less waiting
    // section, so the measured pane appears on a later commit of the same
    // instance; without re-running here the observer never attaches. The
    // Worker page hides the pane, so re-measure when it opens or closes.
  }, [sessionId, hostSessionOnly, workersNav.open]);
  useEffect(() => setDeliverablePanelState(undefined), [provider, sessionId]);
  const [sessions, setSessions] = useState<ManagedAgentSessionSummary[]>([]);
  const [unfilteredSessions, setUnfilteredSessions] = useState<
    ManagedAgentSessionSummary[]
  >([]);
  const [unfilteredTruncated, setUnfilteredTruncated] = useState(false);
  const { gitCatalog, recordGitPage, clearGitCatalog } =
    useManagedGitCatalog(provider);
  const [archivedSummaries, setArchivedSummaries] = useState<
    ManagedAgentSessionSummary[]
  >([]);
  const [standaloneArchiveState, setArchiveState] = useState<
    'unarchived' | 'archived'
  >('unarchived');
  const archiveState = home ? 'unarchived' : standaloneArchiveState;
  const [titleQuery, setTitleQuery] = useState<string>();
  const [confirmation, setConfirmation] = useState<{
    session: ManagedAgentSessionSummary;
    action: ManagedLifecycleAction;
  }>();
  const [hooksOwner, setHooksOwner] = useState<{
    provider: ManagedAgentProvider;
    session: ManagedAgentSessionSummary;
  }>();
  useEffect(() => setHooksOwner(undefined), [provider, sessionId]);
  const [exporting, setExporting] = useState<Record<string, boolean>>({});
  const exports = useRef(new Map<string, AbortController>());
  useEffect(() => {
    setExporting({});
    const requests = exports.current;
    return () => {
      for (const abort of requests.values()) abort.abort();
      requests.clear();
    };
  }, [provider]);
  const [nextCursor, setNextCursor] = useState<string>();
  const [archivedListsComplete, setArchivedListsComplete] = useState(true);
  const [listLoading, setListLoading] = useState(false);
  const [listLoaded, setListLoaded] = useState(false);
  const [listError, setListError] = useState<ManagedSessionListError>();
  const [listRevision, setListRevision] = useState(0);
  const rename = useManagedSessionRename(
    provider,
    clientId,
    sessionId,
    detail.summary,
    hostInteractive,
    (renamedSessionId, displayName) => {
      detail.applyTitle(renamedSessionId, displayName);
      listLifetime.current?.abort();
      setSessions((current) =>
        current.map((session) =>
          session.sessionId === renamedSessionId
            ? { ...session, title: displayName }
            : session,
        ),
      );
      setUnfilteredSessions((current) =>
        current.map((session) =>
          session.sessionId === renamedSessionId
            ? { ...session, title: displayName }
            : session,
        ),
      );
      setListRevision((current) => current + 1);
    },
  );
  const [workspaceRevision, setWorkspaceRevision] = useState(0);
  const [pickerRevision, setPickerRevision] = useState(0);
  // A failure is raised on one conversation (or the new-task page). Only its
  // owner shows it, and only a request failure reads as a conversation turn —
  // an export or side-command refusal is not a failed turn in this Session.
  const [raisedError, setRaisedError] = useState<{
    sessionId?: string;
    message: string;
    submitError?: Error;
    pageLevel?: boolean;
  }>();
  const setError = useCallback(
    (
      message?: string,
      pageLevel = false,
      owner: string | undefined = sessionId,
      submitError?: Error,
    ) =>
      setRaisedError(
        message === undefined
          ? undefined
          : { sessionId: owner, message, pageLevel, submitError },
      ),
    [sessionId],
  );
  const error =
    raisedError && raisedError.sessionId === sessionId
      ? raisedError.message
      : undefined;
  const requestError = raisedError?.pageLevel ? undefined : error;
  // A request failure is a conversation message; anything else keeps the
  // page-level alert instead of posing as a failed turn in this Session. A
  // page failure has no owning conversation — exporting another Session from
  // the sidebar must still report it here.
  const pageError = raisedError?.pageLevel ? raisedError.message : undefined;
  const [discarded, setDiscarded] = useState(false);
  const [text, setText] = useState('');
  const composerStatus = useManagedComposerStatus(
    `${provider.storageKey}:${sessionId ?? ''}`,
  );
  const [hasComposerAttachments, setHasComposerAttachments] = useState(false);
  const [busy, setBusy] = useState(false);
  const [restoreBusy, setRestoreBusy] = useState(true);
  const userMessages = useManagedUserMessages(
    provider,
    interactive ? sessionId : undefined,
  );
  // The composer, the footer and the submit guard share this send gate.
  const sendsBlocked = Boolean(
    sessionId &&
      (sessionEnded ||
        detail.summaryTurnConflict === true ||
        ((!recoveryCanSend || recovery.value?.nextTurnAllowed === false) &&
          !userMessages.supported)),
  );
  const sideQueries = useManagedSideQueries(provider, clientId, sessionId, {
    idle:
      !!summary &&
      !active &&
      !busy &&
      (!provider.userMessages || !!userMessages.snapshot) &&
      !userMessages.snapshot?.messages.length,
    interactive,
    workspaceId: sessionWorkspaceId ?? workspaceId,
    btw: summary?.sessionId === sessionId && summary?.capabilities.btw === true,
    recap:
      summary?.sessionId === sessionId && summary?.capabilities.recap === true,
  });
  const [pendingRestoreFailed, setPendingRestoreFailed] = useState(false);
  const outputRequestSeq = useRef(0);
  const outputTriggerRef = useRef<HTMLElement | null>(null);
  const captureOutputTrigger = useCallback(() => {
    const activeEl = getShadowAwareActiveElement(pageRef.current);
    outputTriggerRef.current =
      activeEl instanceof HTMLElement ? activeEl : null;
  }, []);
  const restoreOutputFocus = useCallback(() => {
    const trigger = outputTriggerRef.current;
    outputTriggerRef.current = null;
    const target = trigger?.isConnected
      ? trigger
      : (sessionsNavRef.current ?? pageRef.current);
    if (!target) return;
    // Mark programmatic focus return so triggers with focus-open popovers
    // (such as the context-usage ring) keep focus without re-popping a card
    // immediately after the user dismissed the panel.
    target.dataset.focusRestore = '1';
    try {
      target.focus();
    } finally {
      delete target.dataset.focusRestore;
    }
  }, []);
  const [outputTarget, setOutputTarget] = useState<{
    sessionId: string;
    itemId?: string;
    kind?: string;
    requestId: number;
  }>();
  const openRightPanel = useCallback(
    (target: { sessionId: string; itemId?: string; kind?: string }) => {
      captureOutputTrigger();
      setDeliverablePanelState(undefined);
      setOutputTarget({ ...target, requestId: ++outputRequestSeq.current });
    },
    [captureOutputTrigger],
  );
  const hasAnyRightPanelSurface = hasAnyManagedRightPanelSurface(provider);
  const restoredPanelRef = useRef<{
    provider: ManagedAgentProvider;
    sessionId: string;
  } | null>(null);
  const outputTargetRef = useRef(outputTarget);
  outputTargetRef.current = outputTarget;
  useEffect(() => {
    outputTriggerRef.current = null;
  }, [provider, sessionId, hasAnyRightPanelSurface]);
  useEffect(() => {
    if (!sessionId || !hasAnyRightPanelSurface) {
      restoredPanelRef.current = null;
      setOutputTarget(undefined);
      return;
    }
    if (
      restoredPanelRef.current?.provider === provider &&
      restoredPanelRef.current.sessionId === sessionId
    ) {
      return;
    }
    // Wait for this session's summary so the restored panel mounts with real
    // capabilities instead of falling back to provider-wide readers and firing
    // artifact requests for diagnostics-only sessions.
    if (!summary || summary.sessionId !== sessionId) return;
    restoredPanelRef.current = { provider, sessionId };
    if (outputTargetRef.current?.sessionId === sessionId) return;
    const persisted = readPersistedManagedPanelSession(
      `${provider.storageKey}:${sessionId}`,
    );
    if (persisted?.open) {
      setDeliverablePanelState(undefined);
    }
    setOutputTarget(
      persisted?.open
        ? { sessionId, requestId: ++outputRequestSeq.current }
        : undefined,
    );
  }, [provider, sessionId, hasAnyRightPanelSurface, summary]);
  const canDockRightPanel = useIsLargeScreen('(min-width: 1001px)');
  // Revision bumps briefly drop the summary while the panel stays mounted;
  // keep the last known capabilities so the open tab and its gates survive
  // the reload window instead of falling back to provider-wide readers.
  // The owner keys ride in the ref and are matched at render time: an
  // effect-only clear would leave the previous session's capabilities
  // readable in the synchronous first frame of a session switch.
  const lastCapabilitiesRef = useRef<{
    provider: ManagedAgentProvider;
    sessionId: string;
    capabilities: ManagedAgentSessionSummary['capabilities'];
  } | null>(null);
  useEffect(() => {
    if (summary && summary.sessionId === sessionId)
      lastCapabilitiesRef.current = {
        provider,
        sessionId,
        capabilities: summary.capabilities,
      };
  }, [summary, sessionId, provider]);
  const knownCapabilities = lastCapabilitiesRef.current;
  const panelCapabilities =
    summary?.capabilities ??
    (knownCapabilities &&
    knownCapabilities.provider === provider &&
    knownCapabilities.sessionId === sessionId
      ? knownCapabilities.capabilities
      : undefined);
  const lastFilesSummaryRef = useRef<{
    provider: ManagedAgentProvider;
    sessionId: string;
    summary: ManagedAgentSessionSummary;
  } | null>(null);
  const filesTerminated =
    sessionEnded ||
    detail.signals?.session?.final ||
    detail.signals?.session?.authFailure;
  useEffect(() => {
    if (filesTerminated) {
      lastFilesSummaryRef.current = null;
      return;
    }
    if (summary && summary.sessionId === sessionId)
      lastFilesSummaryRef.current = { provider, sessionId, summary };
  }, [filesTerminated, summary, sessionId, provider]);
  const knownFiles = lastFilesSummaryRef.current;
  const filesSummary = filesTerminated
    ? undefined
    : (summary ??
      (knownFiles &&
      knownFiles.provider === provider &&
      knownFiles.sessionId === sessionId
        ? knownFiles.summary
        : undefined));
  const panelFiles = useMemo(
    () => managedPanelFiles(provider, sessionId, filesSummary),
    [provider, sessionId, filesSummary],
  );
  const rightPanelAvailable = isManagedRightPanelAvailable(
    provider,
    panelCapabilities,
    panelFiles,
  );
  useEffect(() => {
    if (detail.summary && !rightPanelAvailable) setOutputTarget(undefined);
  }, [detail.summary, rightPanelAvailable]);
  // Keep the right panel mounted across transient `interactive` dips (opening
  // a side panel or view switch) so opened tabs and running terminals detach
  // cleanly instead of releasing a live PTY; `interactive` closes any drawer.
  const outputPanelVisible = Boolean(
    outputTarget &&
      outputTarget.sessionId === sessionId &&
      sessionId &&
      (!summary || rightPanelAvailable) &&
      hasAnyRightPanelSurface,
  );
  // The wide task panel owns the dock; the right panel floats over it rather
  // than squeezing the chat column, mirroring the daemon split-view choice.
  const rightPanelFloating = taskPanelOpen && wideTasks;
  const rightPanelDocked = outputPanelVisible && canDockRightPanel;
  const deliverablePanelDocked = deliverablePanelOpen && canDockRightPanel;
  const rightPanelLayout = useManagedRightPanelLayout({
    containerRef: contentGridRef,
    interactive,
    isRtl: languageDirection(language) === 'rtl',
    active: outputPanelVisible,
  });
  // The library belongs to the workspace, not the open session: it survives
  // session selection and clears only when the provider identity changes.
  const [artifactLibraryWorkspace, setArtifactLibraryWorkspace] = useState<{
    workspaceId: string;
    label: string;
  }>();
  useEffect(() => setArtifactLibraryWorkspace(undefined), [provider]);
  const githubPrs = useManagedGitHubPrs({
    provider,
    workspaceId,
    interactive: hostInteractive,
    clientId,
    t,
    setSessions,
    setListRevision,
    applyOpenSessionPrs: detail.applyPrs,
  });
  const loadToolDetails = useMemo<ToolDetailsLoader | undefined>(() => {
    const reader = provider.toolDetails;
    if (!sessionId || !reader) return undefined;
    return managedToolDetailsLoader(
      reader,
      sessionId,
      clientId,
      t('managed.truncated'),
    );
  }, [provider, sessionId, clientId, t]);
  const openTranscriptResult = useCallback(
    (itemId: string) => {
      if (sessionId) openRightPanel({ sessionId, itemId });
    },
    [openRightPanel, sessionId],
  );
  const pendingKey = `qwen-managed-pending:${provider.storageKey}:${clientId}${hostSessionOnly ? `:host:${sessionId ?? ''}` : ''}`;
  const [pending, setPending] = useState<PendingPrompt | undefined>(() =>
    readPending(pendingKey),
  );
  const [optimisticMessage, setOptimisticMessage] = useState<
    OptimisticManagedMessage | undefined
  >(undefined);
  // 未确认记录仍按原 client key 保存；切会话只改变展示归属，不能覆盖或重放别人的请求。
  const pendingHere = pending?.sessionId === sessionId ? pending : undefined;
  const pendingElsewhere = pending !== undefined && pendingHere === undefined;
  const pendingRef = useRef(pending);
  const failedRetryTurnRef = useRef<string | undefined>(undefined);
  // 跨会话只拦提交：Retry / Discard 先回到归属会话，再复用该会话原有的
  // 重试与草稿恢复逻辑，避免在异会话里直接操作另一条会话的输入。
  const pendingElsewhereIntent = useRef<
    { idempotencyKey: string; action: PendingElsewhereAction } | undefined
  >(undefined);
  const encoding = useRef(false);
  const focusComposer = useRef<{ sessionId: string | undefined } | undefined>(
    undefined,
  );
  // The element a discard parked focus on. Comparing against that node — not
  // against the page wrapper itself — keeps the latch dead for a user who
  // clicked any other element inside that pane.
  const discardParked = useRef<HTMLElement | null>(null);
  const composerRef = useRef<EditorHandle | null>(null);
  const [composerShellMode, setComposerShellMode] = useState(false);
  const composerContainerRef = useRef<HTMLDivElement | null>(null);
  const focusAfterExternalReattach = useCallback(() => {
    const composer = composerContainerRef.current?.querySelector<HTMLElement>(
      '[contenteditable="true"], textarea:not([disabled])',
    );
    (composer ?? pageRef.current)?.focus();
  }, []);
  const markSessionClosed = detail.markSessionClosed;
  const markSessionEnded = recovery.markSessionEnded;
  const markExternalReattachSessionEnded = useCallback(() => {
    markSessionClosed();
    markSessionEnded();
  }, [markSessionClosed, markSessionEnded]);
  const composerCommit = useRef<ComposerSubmitCommit | undefined>(undefined);
  const sessionsNavRef = useRef<HTMLElement | null>(null);
  const standaloneListScrollRef = useRef<HTMLDivElement | null>(null);
  const lifetime = useRef<AbortController | undefined>(undefined);
  const shellRequest = useRef<AbortController | undefined>(undefined);
  const listLifetime = useRef<AbortController | undefined>(undefined);
  const listBusy = useRef(false);
  const selection = useRef(sessionId);
  selection.current = sessionId;
  const gatewayDraftId = useRef(workspaceId);
  gatewayDraftId.current = gateway ? workspaceId : undefined;
  const composerVisible = Boolean(
    (!hostSessionOnly || !!sessionId) &&
      (hostSessionOnly ||
        !summary?.workspace ||
        summary.capabilities.workspaceTurns) &&
      (!provider.workspaceBinding || (sessionId && summary)),
  );
  const assetSource = managedAssetSource(
    assetProvider,
    provider,
    currentSummary,
    workspaceId,
  );
  const ownerLoading = Boolean(pendingHere && sessionId && detail.loading);
  const snapshotsLoading =
    ownerLoading && Boolean(pendingHere?.snapshots?.length);
  const ownerWritableFor = (prompt: PendingPrompt | undefined) =>
    Boolean(
      prompt &&
        interactive &&
        !sendsBlocked &&
        !(prompt && sessionId && detail.loading) &&
        (!sessionId ||
          (currentSummary &&
            worktreeReady &&
            (!prompt.workspaceId ||
              prompt.workspaceId === sessionWorkspaceId) &&
            (!workspaceId || workspaceId === sessionWorkspaceId) &&
            (prompt.queued
              ? userMessages.supported
              : recoveryCanSend && currentSummary.capabilities.canSend))),
    );
  const restoreSnapshotsFor = (prompt: PendingPrompt | undefined) =>
    ownerWritableFor(prompt) &&
    !composerShellMode &&
    prompt?.workspaceId === currentSummary?.workspace?.workspaceId;
  const allowSnapshots = restoreSnapshotsFor(pendingHere);
  const canRestorePending =
    composerVisible && !restoreBusy && !pendingRestoreFailed && !busy;
  const canRetryPending =
    !pendingAsset(pendingHere) &&
    (pendingHere?.snapshots?.length
      ? canRestorePending && allowSnapshots
      : ownerWritableFor(pendingHere));
  const catalogRef = useRef(assetSource);
  catalogRef.current = assetSource;
  const navigationSummaries = useMemo(
    () =>
      summary ? syncManagedSessionSummary(sessions, summary, true) : sessions,
    [sessions, summary],
  );
  const lifecycleSummaries = useMemo(
    () => [
      ...new Map(
        [...archivedSummaries, ...navigationSummaries].map((session) => [
          session.sessionId,
          session,
        ]),
      ).values(),
    ],
    [archivedSummaries, navigationSummaries],
  );
  const [gitWorkspaces, setGitWorkspaces] = useState<ManagedAgentWorkspace[]>(
    [],
  );
  const lifecycle = useManagedSessionLifecycle(
    provider,
    clientId,
    lifecycleSummaries,
    (id, action, targetWorkspace) => {
      setListRevision((value) => value + 1);
      notifyManagedWorkspaceRefresh(provider.storageKey);
      if (selection.current !== id) return;
      if (
        action === 'delete' ||
        action === 'archive' ||
        action === 'close_archive'
      ) {
        onSelectSession(undefined, targetWorkspace);
      } else if (action === 'unarchive') {
        setArchiveState('unarchived');
        onSelectSession(id, targetWorkspace);
        detail.reload();
      } else detail.reload();
    },
  );
  function lifecycleAction(
    session: ManagedAgentSessionSummary,
    action: ManagedLifecycleAction,
  ) {
    if (['close', 'close_archive', 'delete'].includes(action))
      setConfirmation({ session, action });
    else lifecycle.start(session, action);
  }
  async function exportSession(id: string, format: 'html' | 'md') {
    if (exports.current.has(id)) return;
    const abort = new AbortController();
    exports.current.set(id, abort);
    setExporting((value) => ({ ...value, [id]: true }));
    try {
      await downloadManagedSession(
        provider,
        clientId,
        id,
        format,
        abort.signal,
      );
    } catch (failure) {
      if (!abort.signal.aborted)
        setError(
          t(
            failure instanceof Error && failure.message === 'export_not_ready'
              ? 'managed.exportNotReady'
              : failure instanceof Error &&
                  failure.message === 'export_too_large'
                ? 'managed.exportTooLarge'
                : failure instanceof Error &&
                    (failure.message === 'invalid_export_snapshot' ||
                      failure.message.includes('cursor_expired') ||
                      (failure instanceof JavaManagedAgentHttpError &&
                        failure.code === 'cursor_expired'))
                  ? 'managed.exportChanged'
                  : 'managed.exportFailed',
          ),
          true,
          id,
        );
    } finally {
      if (!abort.signal.aborted) {
        exports.current.delete(id);
        setExporting((value) => ({ ...value, [id]: false }));
      }
    }
  }
  const sessionActions = (
    session: ManagedAgentSessionSummary,
    sidebar = false,
  ) => {
    const prs = githubPrs.sessionActions(session);
    return (
      <ManagedSessionActions
        session={session}
        sidebar={sidebar}
        lifecycle={Boolean(provider.lifecycle)}
        state={lifecycle.states[session.sessionId]}
        exporting={exporting[session.sessionId]}
        onAction={workersNav.leave(lifecycleAction)}
        onConfirm={workersNav.leave(lifecycle.confirm)}
        onRename={
          sidebar && rename.canRename(session)
            ? workersNav.leave(() => rename.open(session))
            : undefined
        }
        onHooks={
          provider.hooks
            ? workersNav.leave(() => setHooksOwner({ provider, session }))
            : undefined
        }
        onGit={workersNav.leave(git.sessionAction(session))}
        onBindPr={workersNav.leave(prs.onBindPr)}
        onRefreshPrs={prs.onRefreshPrs}
        {...sessionDetails.actionProps(session, sidebar)}
        onExport={
          provider.exportSnapshot
            ? (id, format) => void exportSession(id, format)
            : undefined
        }
      />
    );
  };
  const messageProjector = useMemo(
    () => createManagedMessageProjector(),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- provider and sessionId are projector cache reset keys
    [provider, sessionId],
  );
  const truncatedLabel = t('managed.truncated');
  const transcriptMessages = useMemo(
    () => messageProjector(detail.events, truncatedLabel),
    [messageProjector, detail.events, truncatedLabel],
  );
  const failureMessage = summary?.failure
    ? ((language === 'ar'
        ? FAILURE_AR_MESSAGES[
            summary.failure.code as keyof typeof FAILURE_MESSAGES
          ]
        : language === 'ja'
          ? FAILURE_JA_MESSAGES[
              summary.failure.code as keyof typeof FAILURE_MESSAGES
            ]
          : FAILURE_MESSAGES[
              summary.failure.code as keyof typeof FAILURE_MESSAGES
            ]?.[
              language === 'zh-TW'
                ? 2
                : language === 'zh-CN'
                  ? 1
                  : language === 'ru'
                    ? 3
                    : 0
            ]) ?? summary.failure.message)
    : undefined;
  const currentLifecycleState =
    (sessionId ? lifecycle.states[sessionId] : undefined) ??
    fallbackLifecycleStateFromSummary(summary);
  const sessionTransitioningLifecycle = isManagedSessionTransitioningLifecycle(
    summary,
    currentLifecycleState,
  );
  const recoveryError =
    recovery.value &&
    recovery.value.state !== 'ready' &&
    recovery.value.reasonCode !== 'turn_active' &&
    !(
      recovery.value.reasonCode === 'session_not_active' &&
      sessionTransitioningLifecycle
    )
      ? recoveryText(
          recovery.value.reasonCode === 'session_not_active'
            ? 'managed.recovery.explanation.ended'
            : `managed.recovery.explanation.${recovery.value.state}`,
        )
      : undefined;
  // A failed recovery read leaves the last verdict standing, so say that it
  // could not be confirmed rather than letting it read as current. A held
  // first miss has no published verdict at all: without this the composer is
  // disabled with nothing on the page explaining why.
  const recoveryNotice = recovery.error
    ? recoveryText('managed.recovery.requestFailed')
    : interactive &&
        sendsBlocked &&
        // Only a recovery-driven restriction may claim reconciliation. A
        // Session the server simply refuses to send to is not recovering,
        // and saying so would promise an outcome that never arrives.
        summary?.recovery !== undefined &&
        recovery.value === undefined
      ? recoveryText('managed.recovery.explanation.recovering')
      : undefined;
  const previousOptimisticSessionIdRef = useRef(sessionId);
  useEffect(() => {
    if (previousOptimisticSessionIdRef.current !== sessionId) {
      previousOptimisticSessionIdRef.current = sessionId;
      setOptimisticMessage((current) =>
        current && current.sessionId !== sessionId ? undefined : current,
      );
    }
  }, [sessionId]);
  useEffect(() => {
    if (
      optimisticMessage &&
      optimisticMessage.sessionId !== undefined &&
      optimisticMessage.sessionId === sessionId &&
      hasReconciledManagedOptimisticMessage(optimisticMessage, detail.events)
    ) {
      setOptimisticMessage(undefined);
    }
  }, [optimisticMessage, sessionId, detail.events]);
  const submitError = requestError ? raisedError?.submitError : undefined;
  const httpError =
    submitError instanceof JavaManagedAgentHttpError ? submitError : undefined;
  const submitMessage = submitError
    ? [
        t('chat.failedToSend'),
        httpError ? httpError.serverMessage : submitError.message,
        httpError &&
          [
            t('managed.errorDetails', {
              status: httpError.status,
              code: httpError.code,
              requestId: httpError.requestId ?? '',
            }),
            httpError.traceId ? `Trace ID: ${httpError.traceId}` : undefined,
          ]
            .filter(Boolean)
            .join(' · '),
      ]
        .filter(Boolean)
        .join('\n')
    : undefined;
  const requestFailure =
    requestError ?? (pendingHere && !busy ? t('managed.uncertain') : undefined);
  const baseMessages = useMemo<Message[]>(() => {
    // Only the unconfirmed request itself can be retried via the pending key.
    // A transcript read failure or a recovery verdict describes a different
    // condition; terminal turn failures are marked with `source: 'turn_error'`
    // so they gain copy + retry controls when the session allows sending.
    const failures = [
      ...new Set(
        [
          detail.stoppedReason,
          detail.error,
          requestFailure,
          failureMessage,
          recoveryError,
          recoveryNotice,
        ].filter((message): message is string => Boolean(message)),
      ),
    ];
    const visibleTranscriptMessages = appendOptimisticManagedMessage(
      transcriptMessages,
      optimisticMessage,
      sessionId,
      detail.events,
    );
    const existingErrors = new Set(
      visibleTranscriptMessages.flatMap((message) =>
        message.role === 'system' && message.variant === 'error'
          ? [message.content]
          : [],
      ),
    );
    return [
      ...visibleTranscriptMessages,
      ...failures
        .filter(
          (message) =>
            (submitMessage && message === requestFailure) ||
            !existingErrors.has(message),
        )
        .map((content): Message => {
          const isTurnError =
            summary?.phase === 'failed' && content === failureMessage;
          return {
            id: `managed-error:${sessionId ?? 'new'}:${content}`,
            role: 'system',
            variant: 'error',
            ...(isTurnError ? { source: 'turn_error' as const } : {}),
            retryable: content === requestFailure,
            content:
              content === requestFailure && submitMessage
                ? submitMessage
                : content,
            timestamp: Date.now(),
          };
        }),
    ];
  }, [
    transcriptMessages,
    optimisticMessage,
    detail.events,
    detail.stoppedReason,
    detail.error,
    requestFailure,
    submitMessage,
    failureMessage,
    summary?.phase,
    recoveryError,
    recoveryNotice,
    sessionId,
  ]);
  const deliverablesByTurn = useManagedTurnArtifacts(
    baseMessages,
    deliverablesState.artifacts,
  );
  const handleTranscriptError = useCallback(
    (failure: unknown, fallback: string) => {
      setError(
        failure instanceof Error && failure.message
          ? failure.message
          : fallback,
      );
    },
    [setError],
  );
  const latestSuccessfulTodos = useMemo(
    () => getLatestSuccessfulTodos(baseMessages),
    [baseMessages],
  );
  // The caveat sits beside the card rather than inside the panel, so the panel
  // is told about it: without this the dialog describes only the tool name and
  // a screen-reader user confirms an approval whose arguments are missing.
  const argumentsCaveatId = useId();
  const answerNoticeId = useId();
  const delegationNoticeId = useId();
  const approvals = useManagedActions(
    provider,
    sessionId,
    clientId,
    // Unknown while the summary reloads, so the shown approval is kept.
    detail.summary ? detail.summary.capabilities.actions === true : undefined,
    detail.events,
    publicChildren,
    !detail.summary && Boolean(detail.signals?.session?.final),
    detail.summary?.activeTurnId,
  );
  const hasPendingActions =
    approvals.actions.length > 0 || approvals.inboxStatus === 'loading';
  const hasPendingActionsRef = useRef(false);
  hasPendingActionsRef.current = hasPendingActions;
  const childApprovalSessions = useMemo(
    () =>
      new Set(
        approvals.actions
          .filter((action) => action.sessionId !== sessionId)
          .map((action) => action.sessionId),
      ),
    [approvals.actions, sessionId],
  );
  const questionAction =
    approvals.action?.kind === 'question' ? approvals.action : undefined;
  const activeActionExpiresAt = approvals.action?.expiresAt;
  const [expiredFor, setExpiredFor] = useState<number>();
  const actionExpired =
    activeActionExpiresAt !== undefined &&
    (expiredFor === activeActionExpiresAt ||
      Date.now() >= activeActionExpiresAt);
  useEffect(() => {
    if (activeActionExpiresAt === undefined) return;
    const remaining = activeActionExpiresAt - Date.now();
    if (remaining <= 0 || remaining > 2_147_483_647) return;
    const timer = setTimeout(
      () => setExpiredFor(activeActionExpiresAt),
      remaining,
    );
    return () => clearTimeout(timer);
  }, [activeActionExpiresAt]);
  const questionTooLarge = useMemo(() => {
    if (!questionAction) return false;
    return exceedsManagedQuestionAnswerLimits(
      managedQuestionAnswersFromDraft(questionAction, approvals.questionDraft),
    );
  }, [questionAction, approvals.questionDraft]);
  const modelShortcutsKey = useMemo(
    () =>
      modelShortcutKey({
        providerKey: provider.storageKey,
        workspaceId: sessionWorkspaceId,
      }),
    [provider.storageKey, sessionWorkspaceId],
  );
  const modelChange = useManagedModelChange(
    provider,
    clientId,
    sessionId,
    detail.summary,
    detail.refreshSummary,
    interactive,
  );
  const modelHealthWorkspaceId = sessionWorkspaceId ?? workspaceId;
  const { healthByModelId, refreshModelHealth } = useManagedModelHealth(
    provider,
    modelHealthWorkspaceId
      ? { workspaceId: modelHealthWorkspaceId }
      : undefined,
  );
  const approvalChange = useManagedApprovalChange(
    provider,
    clientId,
    sessionId,
    detail.summary,
    detail.refreshSummary,
    interactive,
  );
  const compression = useManagedContextCompression(
    provider,
    clientId,
    sessionId,
    detail.summary,
    detail.refreshSummary,
    () =>
      interactive &&
      !busy &&
      !encoding.current &&
      !detail.loading &&
      !pendingRef.current &&
      !hasPendingActions &&
      !approvals.action &&
      !modelChange.isBlocked() &&
      !approvalChange.isBlocked() &&
      ['created', 'completed', 'failed', 'cancelled'].includes(
        detail.summary?.phase ?? '',
      ),
  );
  const [retriedTurnErrorId, setRetriedTurnErrorId] = useState<string>();
  useEffect(() => {
    setRetriedTurnErrorId(undefined);
    failedRetryTurnRef.current = undefined;
  }, [provider, sessionId, summary?.activeTurnId]);
  const canRetryFailedTurn =
    !pendingHere &&
    !pendingElsewhere &&
    !requestFailure &&
    !busy &&
    !compression.blocked &&
    !active &&
    !hasPendingActions &&
    !approvals.action &&
    !pendingRestoreFailed &&
    !lifecycle.blocked(sessionId) &&
    !modelChange.isBlocked() &&
    !approvalChange.isBlocked() &&
    interactive &&
    recoveryCanSend !== false &&
    !sendsBlocked &&
    summary?.sessionId === sessionId &&
    summary?.phase === 'failed' &&
    summary?.capabilities.canSend === true;
  const retryableTurnTarget = useMemo(
    () =>
      findRetryableManagedTurnError(
        baseMessages,
        canRetryFailedTurn,
        retriedTurnErrorId,
      ),
    [baseMessages, canRetryFailedTurn, retriedTurnErrorId],
  );
  const messages = useMemo(
    () =>
      markRetryableManagedTurnError(
        baseMessages,
        retryableTurnTarget?.errorMessageId,
      ),
    [baseMessages, retryableTurnTarget?.errorMessageId],
  );
  const messageListRef = useRef<MessageListHandle | null>(null);
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const trajectoryOwnerRef = useRef<string | undefined>(undefined);
  trajectoryOwnerRef.current = managedTrajectoryOwnerKey(
    provider.storageKey,
    sessionId,
  );
  const setRightPanelFullscreen = rightPanelLayout.setFullscreen;
  const closeRightPanelForLocate = useCallback(() => {
    if (sessionId) {
      markManagedPanelClosed(`${provider.storageKey}:${sessionId}`);
    }
    setRightPanelFullscreen(false);
    setOutputTarget(undefined);
  }, [provider.storageKey, sessionId, setRightPanelFullscreen]);
  const restoreRightPanelForLocate = useCallback(
    () => setRightPanelFullscreen(false),
    [setRightPanelFullscreen],
  );
  const openTrajectoryFromChat = useCallback(
    (targetSessionId: string) =>
      openRightPanel({ sessionId: targetSessionId, kind: 'trajectory' }),
    [openRightPanel],
  );
  const currentTrajectoryOwner = useCallback(
    () => trajectoryOwnerRef.current,
    [],
  );
  const currentTrajectoryMessages = useCallback(() => messagesRef.current, []);
  const currentTrajectoryTranscript = useCallback(
    () => messageListRef.current,
    [],
  );
  const { trajectorySessionId, openFromChat, trajectoryNavigation } =
    useManagedTrajectoryNavigation({
      providerKey: provider.storageKey,
      sessionId,
      canOpenTrajectory: typeof provider.getTranscript === 'function',
      interactive,
      open: outputPanelVisible,
      currentOwner: currentTrajectoryOwner,
      messages: currentTrajectoryMessages,
      transcript: currentTrajectoryTranscript,
      floating: !canDockRightPanel || rightPanelFloating,
      onClosePanel: closeRightPanelForLocate,
      onRestoreLayout: restoreRightPanelForLocate,
      onOpenTrajectory: openTrajectoryFromChat,
    });
  const chatController = useManagedChatControllerFromState({
    provider,
    clientId,
    sessionId,
    detail,
    pending: approvals,
    turnCancel,
    cancelObserverRef,
    messages,
    selectedAction: approvals.action,
    retainExpiredActions: true,
    canRespondAction: () => !compression.isBlocked(),
    canCancel: cancellationEnabled && !busy,
  });
  const pendingApproval =
    chatController.pendingApprovals[0]?.request ??
    chatController.pendingQuestions[0]?.request ??
    null;
  const pendingActionsBlocked = hasPendingActions || Boolean(pendingApproval);
  // The reason line below is mounted exactly when this holds, so the dialog can
  // point at it without ever leaving a dangling IDREF. A latch-only render has
  // no `alert` node and no operable option left, so this line is the only place
  // a screen-reader user can hear why the card is dead.
  const answerNoticeShown =
    approvals.answerError !== undefined || approvals.respondForbidden;

  const delegationNoticeShown =
    approvals.action !== undefined &&
    approvals.action.kind !== 'question' &&
    approvals.action.toolName === 'create_sub_session';

  useEffect(() => {
    const abort = new AbortController();
    lifetime.current = abort;
    setPendingRestoreFailed(false);
    setRestoreBusy(true);
    // The pending key changed, so the previous controller was aborted and any
    // send it owned can never reach its own `setBusy(false)` (R7-7). Only this
    // effect may clear it: a non-host switch keeps the same key and leaves a
    // live send running under it.
    setBusy(false);
    void readManagedPending(pendingKey).then(
      (value) => {
        if (abort.signal.aborted) return;
        const saved = readPending(pendingKey, value);
        pendingRef.current = saved;
        setPending(saved);
        setRestoreBusy(false);
      },
      () => {
        if (!abort.signal.aborted) {
          setPendingRestoreFailed(true);
          setRestoreBusy(false);
        }
      },
    );
    return () => abort.abort();
  }, [pendingKey]);

  useEffect(() => {
    if (!hostSessionOnly) return;
    // host-session-only: failure and discard notices describe the conversation
    // they came from, so a session switch drops them. The list error shares
    // this slot — switching hides it without a retry because the list effect
    // does not depend on sessionId.
    setError(undefined);
    setDiscarded(false);
  }, [provider, sessionId, hostSessionOnly, setError]);

  // submit and discardPending are recreated on every render, so the intent
  // effect below reads them through refs: depending on them directly would
  // re-run a guard that can only early-return, and wrapping either in
  // useCallback would change when their large closures are captured.
  const submitRef = useRef(submit);
  const discardPendingRef = useRef<() => Promise<boolean>>(async () => false);
  const pendingHereRef = useRef(pendingHere);
  pendingHereRef.current = pendingHere;
  const retryTargetRef = useRef(retryableTurnTarget);
  retryTargetRef.current = retryableTurnTarget;
  const requestFailureRef = useRef(requestFailure);
  requestFailureRef.current = requestFailure;
  // MessageItem compares this prop by identity, so an inline arrow would
  // re-render every visible message row on each page render.
  const retryMessage = useCallback(() => {
    if (hasPendingActionsRef.current) return;
    if (pendingHereRef.current) {
      void submitRef.current();
      return;
    }
    const failedTurnRetry = failedRetryTurnRef.current;
    if (requestFailureRef.current) {
      if (failedTurnRetry !== undefined) {
        submitRetriedTurn(submitRef.current, failedTurnRetry);
        return;
      }
      const composer = composerRef.current;
      if (
        typeof composer?.submit === 'function' &&
        (composer.getText() || composer.getReplyQuotes?.().length)
      ) {
        composer.submit();
      } else {
        void submitRef.current();
      }
      return;
    }
    const target = retryTargetRef.current;
    if (!target) return;
    failedRetryTurnRef.current = target.promptText;
    setRetriedTurnErrorId(target.errorMessageId);
    submitRetriedTurn(submitRef.current, target.promptText);
  }, []);
  // An unconfirmed send disables the composer, so retry alone would strand the
  // only copy of the draft. Discard sits with the failure it resolves. The ref
  // keeps this identity stable for the message-list memo.
  const discardMessage = useCallback(() => discardPendingRef.current(), []);
  const discardPendingHere = !sessionId && pendingHere && !busy;
  const discardAction =
    pendingHere && !busy ? (
      <Button
        variant="ghost"
        size="sm"
        disabled={snapshotsLoading}
        onClick={() => void discardMessage()}
      >
        {t('managed.discard')}
      </Button>
    ) : undefined;

  const hasRetryAction = pendingHere
    ? canRetryPending
    : Boolean(requestFailure || retryableTurnTarget);
  useEffect(() => {
    if (
      !interactive ||
      !hasRetryAction ||
      busy ||
      compression.blocked ||
      pendingActionsBlocked
    )
      return;
    const retry = (event: KeyboardEvent) => {
      if (
        event.key !== 'y' ||
        !event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        event.shiftKey ||
        event.defaultPrevented ||
        event.isComposing
      )
        return;
      const target = event.composedPath()[0];
      // Ctrl+Y is redo in the page's other editable controls (session search,
      // workspace-creation fields) and yank in shell keymaps. Only the
      // composer's own retry is intended, so an editable target outside it
      // keeps its native binding.
      const editableElsewhere =
        target instanceof Element &&
        target.closest(
          'input, textarea, [contenteditable="true"], [data-web-terminal]',
        ) !== null &&
        !composerContainerRef.current?.contains(target);
      if (
        !(target instanceof Node) ||
        (target !== document.body && !pageRef.current?.contains(target)) ||
        editableElsewhere ||
        hasOpenBlockingModal(pageRef.current, portalRoot)
      )
        return;
      event.preventDefault();
      retryMessage();
    };
    window.addEventListener('keydown', retry, true);
    return () => window.removeEventListener('keydown', retry, true);
  }, [
    interactive,
    hasRetryAction,
    busy,
    compression.blocked,
    pendingActionsBlocked,
    retryMessage,
    portalRoot,
  ]);

  useEffect(() => {
    const intent = pendingElsewhereIntent.current;
    if (
      !intent ||
      busy ||
      ownerLoading ||
      !pendingHere ||
      pendingHere.idempotencyKey !== intent.idempotencyKey
    )
      return;
    pendingElsewhereIntent.current = undefined;
    if (intent.action === 'retry') void submitRef.current();
    else void discardPendingRef.current();
  }, [busy, pendingHere, sessionId, ownerLoading]);

  // The Discard button unmounts itself, dropping focus to <body>: land it on
  // the composer that just got the draft back. The move must wait for the
  // clear to commit — the textarea is disabled while pending is set — and
  // the composer can still be absent (a workspace-binding creator replaces
  // the form) or disabled (the session cannot send), so fall back to the
  // session list landmark rather than leave the user at <body>. The latch is
  // scoped to the session whose discard armed it, and it dies as soon as
  // focus sits somewhere the discard did not put it: a user who moved on is
  // never pulled back. While the disablement can still lift — the summary
  // unknown, or an admitted Turn gating sends for its whole life — the latch
  // stays armed and retries when the summary changes.
  useEffect(() => {
    if (!interactive) return;
    const armed = focusComposer.current;
    if (!armed || pending) return;
    if (armed.sessionId !== sessionId) {
      focusComposer.current = undefined;
      return;
    }
    const composer = composerContainerRef.current?.querySelector(
      '[contenteditable="true"], textarea:not([disabled])',
    );
    // document.activeElement retargets to the shadow host in portal mode; read
    // the focused node from the page wrapper's own root instead. A shadow root
    // with nothing focused reports null there — but so does a shadow root
    // whose user's focus sits on a host-page element outside the root, so fall
    // through to the document's active element to tell those states apart.
    const parked =
      getShadowAwareActiveElement(pageRef.current) ?? document.activeElement;
    const unclaimed = parked === null || parked === document.body;
    // hostSessionOnly renders no list, so the fallback below parks focus on the
    // page wrapper; the latch accepts the node it parked on itself, so a user
    // who merely clicked inside that pane is still recognised as having moved
    // on.
    const ours =
      unclaimed ||
      parked === sessionsNavRef.current ||
      (discardParked.current !== null && parked === discardParked.current);
    if (composer) {
      focusComposer.current = undefined;
      if (ours) composerRef.current?.focus();
      return;
    }
    if (!ours) {
      focusComposer.current = undefined;
      return;
    }
    discardParked.current = sessionsNavRef.current ?? pageRef.current;
    discardParked.current?.focus();
    // detail.summary is the re-arm trigger: a poll or clean pass lifts the
    // disablement by delivering a new summary without touching the record.
  }, [pending, sessionId, detail.summary, interactive]);

  const supportsContentSearch = typeof provider.searchSessions === 'function';
  const rawListQuery =
    provider.titleSearch || supportsContentSearch
      ? (home ? navigationSearch : (titleQuery ?? '')).trim()
      : '';
  const [settledListQuery, setSettledListQuery] = useState('');
  const [searchState, setSearchState] = useState(EMPTY_MANAGED_SEARCH_STATE);
  const [navSearchScope, setNavSearchScope] =
    useState<ManagedNavigationSearchScope>('all');
  const activeManagedWorkspaceId =
    sessionWorkspaceId === null
      ? undefined
      : (sessionWorkspaceId ?? workspaceId);
  const searchTarget = resolveManagedSearchTarget({
    home,
    navigationActive,
    query: rawListQuery,
    supportsContentSearch,
    scope: navSearchScope,
    activeWorkspaceId: activeManagedWorkspaceId,
  });
  const searchTargetKey = managedSearchTargetKey(searchTarget);
  const searchSuppressed = searchTarget.mode === 'suppressed';
  const searchWorkspaceId =
    searchTarget.mode === 'workspace' ? searchTarget.workspaceId : undefined;
  const searchUnassignedOnly = searchTarget.mode === 'unassigned';
  const listTitleQuery = searchSuppressed ? '' : rawListQuery;
  const searching = gateway && Boolean(listTitleQuery);
  const sidebarUsesCatalog = gateway || (home && !!onSidebarSnapshotChange);
  const sidebarQuery =
    sidebarUsesCatalog || (home && supportsContentSearch) ? '' : listTitleQuery;
  const sidebarPages = useRef(new Map<string, ManagedSidebarPage>());
  const prevListScope = useRef<ManagedSessionListScope | undefined>(undefined);
  useEffect(() => {
    if (hostSessionOnly) {
      prevListScope.current = undefined;
      return;
    }
    const scope = {
      provider,
      clientId,
      archiveState,
      listRevision,
      searchTargetKey,
      titleQuery: rawListQuery,
    };
    if (searchSuppressed) {
      if (
        prevListScope.current &&
        (prevListScope.current.provider !== provider ||
          prevListScope.current.clientId !== clientId)
      )
        clearGitCatalog();
      prevListScope.current = scope;
      setListLoading(false);
      return;
    }
    const searchTargetChanged =
      prevListScope.current !== undefined &&
      prevListScope.current.searchTargetKey !== searchTargetKey;
    const { catalogChanged, preserveSessions, delayMs } =
      planManagedSessionListFetch(prevListScope.current, scope, {
        gateway,
        home,
        titleQuery: listTitleQuery,
      });
    prevListScope.current = scope;
    if (catalogChanged) sidebarPages.current.clear();
    const abort = new AbortController();
    listLifetime.current = abort;
    listBusy.current = false;
    if (!preserveSessions) {
      setSessions([]);
      if (catalogChanged) {
        setUnfilteredSessions([]);
        setUnfilteredTruncated(false);
        clearGitCatalog();
      }
      setSettledListQuery('');
      setSearchState(EMPTY_MANAGED_SEARCH_STATE);
      setListLoaded(false);
    } else if (!listTitleQuery || searchTargetChanged) {
      setSearchState(EMPTY_MANAGED_SEARCH_STATE);
    }
    setNextCursor(undefined);
    setListError(undefined);
    setListLoading(true);
    const runFetch = () => {
      void fetchManagedSessionCatalogOrSearch(provider, {
        clientId,
        archiveState,
        query: listTitleQuery,
        useContentSearch: home || gateway,
        ...(searchWorkspaceId ? { workspaceId: searchWorkspaceId } : {}),
        ...(searchUnassignedOnly ? { unassignedOnly: true } : {}),
        limit: 50,
        signal: abort.signal,
      })
        .then((page) => {
          if (abort.signal.aborted) return;
          setSessions((current) =>
            preserveSessions
              ? replaceManagedSessionCatalog(current, page.sessions)
              : mergeManagedSessionCatalog(current, page.sessions),
          );
          recordGitPage(page.sessions);
          if (listTitleQuery === sidebarQuery) {
            sidebarPages.current.clear();
            for (const snapshot of page.sessions) {
              sidebarPages.current.set(snapshot.sessionId, { snapshot });
            }
          }
          if (!listTitleQuery) {
            setUnfilteredSessions(page.sessions);
            setUnfilteredTruncated(Boolean(page.nextCursor));
          }
          setSearchState({
            matches: page.searchMatches,
            truncated: page.truncated,
          });
          setSettledListQuery(listTitleQuery);
          setNextCursor(page.nextCursor);
          setListLoaded(true);
        })
        .catch((failure: unknown) => {
          if (!abort.signal.aborted) {
            if (preserveSessions) {
              setSessions([]);
              setSettledListQuery('');
              setSearchState(EMPTY_MANAGED_SEARCH_STATE);
            }
            setListError({
              ...(failure instanceof JavaManagedAgentHttpError
                ? { httpError: failure }
                : {}),
            });
          }
        })
        .finally(() => {
          if (!abort.signal.aborted) setListLoading(false);
        });
    };
    const timer = delayMs ? setTimeout(runFetch, delayMs) : undefined;
    if (!delayMs) runFetch();
    return () => {
      if (timer !== undefined) clearTimeout(timer);
      abort.abort();
    };
  }, [
    gateway,
    provider,
    recordGitPage,
    clearGitCatalog,
    clientId,
    listRevision,
    archiveState,
    rawListQuery,
    listTitleQuery,
    sidebarQuery,
    searchTargetKey,
    searchSuppressed,
    searchWorkspaceId,
    searchUnassignedOnly,
    hostSessionOnly,
    home,
  ]);

  const listsComplete =
    !searchSuppressed &&
    !listTitleQuery &&
    managedSessionListsComplete({
      listLoaded,
      listLoading,
      listError,
      nextCursor,
      unfilteredTruncated,
    });
  const sessionUnavailable = detail.signals?.session?.final;
  useEffect(() => {
    const current = detail.summary;
    if (
      !current ||
      current.sessionId !== sessionId ||
      (provider.lifecycle &&
        (current.lifecycleStatus === 'archived') !==
          (archiveState === 'archived'))
    )
      return;
    if (sessionUnavailable) {
      if (listsComplete && !sidebarPages.current.has(current.sessionId)) {
        const withoutStaleRow = (rows: ManagedAgentSessionSummary[]) =>
          rows.some((row) => row.sessionId === current.sessionId)
            ? rows.filter((row) => row.sessionId !== current.sessionId)
            : rows;
        setSessions(withoutStaleRow);
        setUnfilteredSessions(withoutStaleRow);
      }
      return;
    }
    setSessions((rows) => syncManagedSessionSummary(rows, current, !searching));
    setUnfilteredSessions((rows) =>
      syncManagedSessionSummary(rows, current, true),
    );
  }, [
    detail.summary,
    sessionUnavailable,
    listsComplete,
    sessionId,
    sessions,
    provider.lifecycle,
    archiveState,
    searching,
  ]);

  const attentionPage = useRef(0);
  useManagedBackgroundPoll({
    provider,
    clientId,
    archiveState,
    sidebarQuery,
    listRevision,
    hostSessionOnly,
    navigationTarget,
    listLoading,
    sessionId,
    navigationActive,
    sidebarUsesCatalog,
    sessions,
    unfilteredSessions,
    pages: sidebarPages.current,
    nextPage: () => attentionPage.current++,
    onUpdate(applyUpdates) {
      setSessions(applyUpdates);
      setUnfilteredSessions(applyUpdates);
    },
  });

  const reloadSession = detail.reload;
  const refresh = useCallback(() => {
    setError(undefined);
    setListRevision((current) => current + 1);
    setWorkspaceRevision((current) => current + 1);
    reloadSession();
  }, [reloadSession, setError]);

  async function loadMore() {
    const abort = listLifetime.current;
    if (!nextCursor || listBusy.current || !abort || abort.signal.aborted)
      return;
    listBusy.current = true;
    setListError(undefined);
    setListLoading(true);
    try {
      const page = await provider.listSessions({
        clientId,
        ...(provider.lifecycle ? { archiveState } : {}),
        ...(listTitleQuery ? { titleQuery: listTitleQuery } : {}),
        cursor: nextCursor,
        limit: 50,
        signal: abort.signal,
      });
      if (abort.signal.aborted) return;
      if (listTitleQuery === sidebarQuery) {
        for (const snapshot of page.sessions) {
          sidebarPages.current.set(snapshot.sessionId, {
            snapshot,
            cursor: nextCursor,
          });
        }
      }
      recordGitPage(page.sessions);
      setSessions((current) => [
        ...new Map(
          [
            ...current,
            ...mergeManagedSessionCatalog(current, page.sessions),
          ].map((item) => [item.sessionId, item]),
        ).values(),
      ]);
      if (!listTitleQuery) {
        setUnfilteredTruncated(Boolean(page.nextCursor));
        setUnfilteredSessions((current) => [
          ...new Map(
            [
              ...current,
              ...mergeManagedSessionCatalog(current, page.sessions),
            ].map((item) => [item.sessionId, item]),
          ).values(),
        ]);
      }
      setNextCursor(page.nextCursor);
    } catch (failure) {
      if (!abort.signal.aborted)
        setListError({
          ...(failure instanceof JavaManagedAgentHttpError
            ? { httpError: failure }
            : {}),
        });
    } finally {
      if (!abort.signal.aborted) {
        listBusy.current = false;
        setListLoading(false);
      }
    }
  }

  async function runUserShellCommand(
    command: string,
    commit?: ComposerSubmitCommit,
    hasAttachments = false,
  ) {
    const abort = lifetime.current;
    if (
      !interactive ||
      !sessionId ||
      summary?.sessionId !== sessionId ||
      summary.capabilities.userShell !== true ||
      !provider.runUserShell ||
      !abort ||
      abort.signal.aborted
    ) {
      setError(t('managed.shell.unavailable'), true);
      return;
    }
    if (
      busy ||
      pendingRef.current ||
      encoding.current ||
      shellRequest.current === abort ||
      active ||
      sendsBlocked ||
      userMessages.snapshot?.messages.length ||
      userMessages.snapshot?.paused
    ) {
      setError(t('managed.shell.idle'), true);
      return;
    }
    if (!command.trim() || hasAttachments) {
      setError(t('managed.shell.textOnly'), true);
      return;
    }
    shellRequest.current = abort;
    setError(undefined);
    setBusy(true);
    try {
      await provider.runUserShell(sessionId, command, {
        clientId,
        signal: abort.signal,
      });
      if (!abort.signal.aborted) commit?.();
    } catch (failure) {
      if (!abort.signal.aborted) {
        setError(
          failure instanceof Error
            ? failure.message
            : t('managed.shell.unavailable'),
          true,
          sessionId,
        );
      }
    } finally {
      if (shellRequest.current === abort) {
        shellRequest.current = undefined;
        if (!abort.signal.aborted) setBusy(false);
      }
    }
  }

  const compressCommand = useManagedCompressCommand({
    provider,
    clientId,
    sessionId,
    active,
    compression,
    skills,
    isSelected: () => selection.current === sessionId,
    hasPending: () =>
      Boolean(pendingRef.current || hasPendingActionsRef.current),
    hasAttachments: () => Boolean(composerRef.current?.hasAttachments?.()),
    notify: composerStatus.notify,
  });

  async function submit(
    submittedText = text,
    commit?: ComposerSubmitCommit,
    images?: PromptImage[],
    files?: PromptFile[],
    metadata?: ComposerSubmitMetadata,
    options?: { retryTurn?: boolean; resolvedSkill?: boolean },
  ): Promise<void> {
    if (hasPendingActionsRef.current) return;
    const retryTurn = options?.retryTurn === true;
    composerStatus.clear();
    const handling =
      !retryTurn &&
      !options?.resolvedSkill &&
      compressCommand.handle(
        submittedText,
        composerDisabled,
        commit,
        images,
        files,
        metadata,
      );
    if (handling) {
      if ((await handling) || !compressCommand.canResume(metadata)) return;
      // Queue and turn state may have changed during the Skill lookup.
      return submitRef.current(submittedText, commit, images, files, metadata, {
        resolvedSkill: true,
      });
    }
    if (
      !pendingRef.current &&
      !retryTurn &&
      startsWithShellBang(submittedText) &&
      (metadata?.shellMode === true || !/[\r\n]/.test(submittedText))
    ) {
      await runUserShellCommand(
        submittedText.slice(1),
        commit,
        Boolean(
          images?.length ||
            files?.length ||
            metadata?.inputAnnotations?.some(
              ({ reference }) => reference.kind === 'table-selection',
            ),
        ),
      );
      return;
    }
    const sideCommand =
      pendingRef.current || retryTurn
        ? undefined
        : managedSideQueryCommand(submittedText);
    if (sideCommand) {
      if (
        !interactive ||
        !sessionId ||
        !provider.sideQueries ||
        !sideQueries.context
      ) {
        setError(
          language === 'zh-TW'
            ? '此會話暫不支援 BTW/回顧。'
            : language === 'zh-CN'
              ? '此会话暂不支持 BTW/回顾。'
              : language === 'ru'
                ? 'BTW/обзор недоступны для этой сессии.'
                : language === 'ar'
                  ? 'الأسئلة الجانبية والملخص غير متاحين لهذه الجلسة.'
                  : language === 'ja'
                    ? 'このセッションでは BTW/要約を利用できません。'
                    : 'BTW/recap is unavailable for this session.',
          true,
        );
        return;
      }
      if (
        images?.length ||
        files?.length ||
        (sideCommand.kind === 'recap' && sideCommand.argument)
      ) {
        setError(
          language === 'zh-TW'
            ? 'BTW 僅支援文字問題，/recap 不接受參數。'
            : language === 'zh-CN'
              ? 'BTW 仅支持文本问题，/recap 不接受参数。'
              : language === 'ru'
                ? 'BTW принимает только текст; /recap не принимает аргументы.'
                : language === 'ar'
                  ? 'يقبل BTW نصاً فقط؛ ولا يقبل /recap أي وسائط.'
                  : language === 'ja'
                    ? 'BTW はテキストのみ受け付けます。/recap は引数を受け付けません。'
                    : 'BTW accepts text only; /recap accepts no arguments.',
          true,
        );
        return;
      }
      if (sideCommand.kind === 'btw' && !sideCommand.argument) {
        sideQueries.show('btw');
        commit?.();
        return;
      }
      if (!sideQueries.available(sideCommand.kind)) {
        setError(
          language === 'zh-TW'
            ? '此會話暫不支援 BTW/回顧生成。'
            : language === 'zh-CN'
              ? '此会话暂不支持 BTW/回顾生成。'
              : language === 'ru'
                ? 'Генерация BTW/обзора недоступна для этой сессии.'
                : language === 'ar'
                  ? 'توليد الأسئلة الجانبية/الملخص غير متاح لهذه الجلسة.'
                  : language === 'ja'
                    ? 'このセッションでは BTW/要約の生成を利用できません。'
                    : 'BTW/recap generation is unavailable for this session.',
          true,
        );
        return;
      }
      if (
        await sideQueries.create(
          sideCommand.kind === 'btw'
            ? { kind: 'btw', question: sideCommand.argument }
            : { kind: 'recap', trigger: 'manual' },
        )
      )
        commit?.();
      return;
    }
    const abort = lifetime.current;
    if (
      (hostSessionOnly && !sessionId) ||
      (pendingRef.current && pendingRef.current.sessionId !== sessionId) ||
      !abort ||
      abort.signal.aborted ||
      shellRequest.current === abort ||
      busy ||
      pendingRestoreFailed ||
      encoding.current ||
      lifecycle.blocked(sessionId) ||
      modelChange.isBlocked() ||
      approvalChange.isBlocked() ||
      compression.isBlocked()
    ) {
      setRetriedTurnErrorId(undefined);
      return;
    }
    setDiscarded(false);
    let attempt = pendingRef.current;
    if (attempt && !canRetryPending) return;
    if (!retryTurn && !attempt) failedRetryTurnRef.current = undefined;
    const ownerSession = attempt ? attempt.sessionId : sessionId;
    const draftKey = getComposerDraftStorageKey(
      undefined,
      `managed:${provider.storageKey}:${ownerSession ?? 'new'}`,
    );
    const isDraftUnchanged = captureComposerDraftGuard(draftKey);
    const currentComposerText = composerRef.current?.getText();
    const submittedFromComposer =
      !retryTurn &&
      (metadata?.assetReference === true ||
        submittedText === text ||
        submittedText === currentComposerText ||
        (metadata?.draftText !== undefined &&
          (metadata.draftText === text ||
            metadata.draftText === currentComposerText)));
    const draftInlineTagPlacements = [
      ...(composerRef.current?.getInlineTagPlacements?.() ?? []),
    ];
    const draftQuotes = [...(composerRef.current?.getReplyQuotes?.() ?? [])];
    const draftDirectFileCount = files?.length ?? 0;
    if (!attempt) {
      if (
        (!submittedText.trim() && !images?.length && !files?.length) ||
        sendsBlocked
      ) {
        setRetriedTurnErrorId(undefined);
        return;
      }
      let input: ManagedInputBlock[];
      encoding.current = true;
      setBusy(true);
      try {
        const prepared = await fileReferences.prepareInput(
          submittedText,
          files,
          metadata,
        );
        if (sessionId && (images?.length || prepared.files.length)) {
          if (!inputAttachmentsEnabled)
            throw new Error(t('composerAdd.file.attachDisabled'));
          if (active && !userMessages.supported)
            throw new Error(t('managed.queue.attachmentsIdleOnly'));
        }
        if (
          userMessages.supported &&
          images?.length &&
          (active ||
            userMessages.snapshot?.messages.length ||
            userMessages.snapshot?.paused)
        )
          throw new Error(t('managed.queue.imagesIdleOnly'));
        input = await encodeManagedInput(prepared.text, images, prepared.files);
        fileReferences.assertCurrent();
      } catch (failure) {
        setRetriedTurnErrorId(undefined);
        setError(
          failure instanceof Error ? failure.message : String(failure),
          false,
          ownerSession,
        );
        return;
      } finally {
        encoding.current = false;
        setBusy(false);
      }
      const assetChanged = () =>
        metadata?.assetReference &&
        (selection.current !== sessionId ||
          catalogRef.current?.catalog !== assetProvider ||
          catalogRef.current?.revision !== assetSource?.revision ||
          catalogRef.current?.workspaceId !== assetSource?.workspaceId);
      if (
        abort.signal.aborted ||
        selection.current !== sessionId ||
        assetChanged()
      )
        return;
      const draftInlineTags =
        draftInlineTagPlacements.length > 0
          ? draftInlineTagPlacements.map(({ tag }) => tag)
          : (composerRef.current?.getInlineTags?.() ?? []);
      attempt = {
        idempotencyKey: managedRequestId(),
        queued:
          !!sessionId &&
          userMessages.supported &&
          (!!active ||
            !!userMessages.snapshot?.messages.length ||
            !!userMessages.snapshot?.paused),
        text: submittedText,
        assetReference: metadata?.assetReference === true,
        snapshots: managedSnapshots(submittedText, metadata),
        ...pendingDraftSnapshot(
          retryTurn,
          submittedText,
          {
            draftText: currentComposerText,
            draftQuotes,
            draftDirectFileCount,
            draftHasInput: Boolean(composerRef.current?.hasInput?.()),
            ...(draftInlineTags.length > 0 ? { draftInlineTags } : {}),
            ...(draftInlineTagPlacements.length > 0
              ? { draftInlineTagPlacements }
              : {}),
          },
          metadata?.draftTags ?? composerRef.current?.getTags?.(),
        ),
        sessionId,
        workspaceId: summary?.workspace?.workspaceId,
        ...(input.some(
          (block) =>
            block.type !== 'input_text' || block.text !== submittedText,
        )
          ? { input }
          : {}),
      };
      encoding.current = true;
      setBusy(true);
      const persisted = await persistPending(pendingKey, attempt);
      const stale = persisted && !abort.signal.aborted && assetChanged();
      const removed = stale && (await persistPending(pendingKey, undefined));
      encoding.current = false;
      if (abort.signal.aborted) return;
      if (!persisted || stale) {
        setRetriedTurnErrorId(undefined);
        if (!removed)
          setError(
            t('managed.workspaceStorageUnavailable'),
            false,
            ownerSession,
          );
        setBusy(false);
        return;
      }
      pendingRef.current = attempt;
      setPending(attempt);
      composerCommit.current = commit;
      if (selection.current !== sessionId) {
        setBusy(false);
        return;
      }
    }
    setBusy(true);
    setError(undefined);
    const selectedAtSubmit = selection.current;
    const optimisticId = `optimistic-managed:${attempt.idempotencyKey}`;
    if (!attempt.queued) {
      setOptimisticMessage(
        createOptimisticManagedMessage({
          id: optimisticId,
          sessionId: attempt.sessionId,
          afterEventId:
            attempt.sessionId !== undefined && attempt.sessionId === sessionId
              ? (detail.events.at(-1)?.id ?? 0)
              : 0,
          text: attempt.text,
          input: attempt.input,
        }),
      );
    }
    try {
      const opts = {
        clientId,
        idempotencyKey: attempt.idempotencyKey,
        signal: abort.signal,
      };
      if (attempt.queued && !provider.userMessages)
        throw new Error('User message queue unavailable');
      const admission =
        attempt.sessionId && attempt.queued
          ? await provider
              .userMessages!.command(
                attempt.sessionId,
                {
                  action: 'submit',
                  input: attempt.input ?? [
                    { type: 'input_text', text: attempt.text },
                  ],
                },
                {
                  idempotencyKey: attempt.idempotencyKey,
                  signal: abort.signal,
                },
              )
              .then(() => ({ sessionId: attempt.sessionId! }))
          : attempt.sessionId
            ? await provider.submitPrompt(
                attempt.sessionId,
                {
                  text: attempt.text,
                  ...(attempt.input ? { input: attempt.input } : {}),
                },
                opts,
              )
            : await provider.createSession(
                {
                  text: attempt.text,
                  ...(attempt.input ? { input: attempt.input } : {}),
                },
                opts,
              );
      if (abort.signal.aborted) {
        if (!attempt.queued) {
          setOptimisticMessage((current) =>
            current?.id === optimisticId ? undefined : current,
          );
        }
        return;
      }
      if (!attempt.queued) {
        if (selection.current !== selectedAtSubmit) {
          setOptimisticMessage((current) =>
            current?.id === optimisticId ? undefined : current,
          );
        } else {
          const turnId =
            'turnId' in admission && typeof admission.turnId === 'string'
              ? admission.turnId
              : undefined;
          setOptimisticMessage((current) =>
            current?.id === optimisticId
              ? {
                  ...current,
                  sessionId: admission.sessionId,
                  turnId,
                  afterEventId:
                    admission.sessionId === attempt.sessionId
                      ? current.afterEventId
                      : 0,
                }
              : current,
          );
        }
      }
      sideQueries.mainInputAccepted();
      if (attempt.queued) void userMessages.refresh();
      pendingRef.current = undefined;
      setPending(undefined);
      failedRetryTurnRef.current = undefined;
      await persistPending(pendingKey, undefined);
      if (abort.signal.aborted) return;
      setListRevision((current) => current + 1);
      const clearDraft = submittedFromComposer && isDraftUnchanged();
      composerCommit.current?.();
      composerCommit.current = undefined;
      if (clearDraft) {
        clearAcceptedManagedDraft(
          attempt,
          draftKey,
          composerRef.current,
          selection.current,
          setText,
        );
      }
      if (selection.current === selectedAtSubmit) {
        if (summary?.workspace)
          onSelectSession(admission.sessionId, summary.workspace.workspaceId);
        else onSelectSession(admission.sessionId);
        detail.reload();
      }
    } catch (failure) {
      setRetriedTurnErrorId(undefined);
      if (!attempt.queued) {
        setOptimisticMessage((current) =>
          current?.id === optimisticId ? undefined : current,
        );
      }
      if (abort.signal.aborted) return;
      if (isNonRetryableClientError(failure)) {
        failedRetryTurnRef.current = attempt.retryTurn
          ? attempt.text
          : undefined;
        pendingRef.current = undefined;
        setPending(undefined);
        await persistPending(pendingKey, undefined);
        if (abort.signal.aborted) return;
        if (selection.current === selectedAtSubmit && submittedFromComposer) {
          restorePendingDraft(attempt, restoreSnapshotsFor(attempt));
        }
      }
      if (selection.current === selectedAtSubmit) {
        const cause =
          failure instanceof Error ? failure : new Error(String(failure));
        setError(cause.message, false, attempt.sessionId, cause);
      }
    } finally {
      if (!abort.signal.aborted) setBusy(false);
    }
  }

  // Keep the intent effect on the latest closure without re-running it.
  submitRef.current = submit;

  const attachmentCapability = useRef({ sessionId, enabled: false });
  if (attachmentCapability.current.sessionId !== sessionId)
    attachmentCapability.current = { sessionId, enabled: false };
  if (summary) attachmentCapability.current.enabled = inputAttachmentsEnabled;
  const cancel = useCallback(async () => {
    const abort = lifetime.current;
    if (!abort || abort.signal.aborted) return;
    await chatController.cancel();
  }, [chatController]);

  const btwAvailable = Boolean(
    provider.sideQueries &&
      sideQueries.context &&
      (currentSummary?.capabilities.btw ||
        sideQueries.queries.some((query) => query.kind === 'btw')),
  );
  const recapAvailable = Boolean(
    provider.sideQueries &&
      sideQueries.context &&
      (currentSummary?.capabilities.recap ||
        sideQueries.context.latestRecapContentVersion ||
        sideQueries.queries.some((query) => query.kind === 'recap')),
  );
  const recapLabel =
    language === 'zh-TW'
      ? '回顧'
      : language === 'zh-CN'
        ? '回顾'
        : language === 'ru'
          ? 'Обзор'
          : language === 'ar'
            ? 'ملخص'
            : language === 'ja'
              ? '要約'
              : 'Recap';
  const diagnosticsAvailable = Boolean(
    currentSummary?.capabilities.diagnostics &&
      !detail.signals?.session &&
      provider.diagnostics,
  );
  const contextUsageRevision = currentSummary
    ? `${currentSummary.compactionRevision}:${currentSummary.modelSelection?.revision}:${currentSummary.workspace?.contextRevision}:${currentSummary.phase}:${currentSummary.activeTurnId}`
    : undefined;
  const openDiagnostics = useCallback(
    (initialTab: ManagedDiagnosticsTab, trigger?: HTMLElement | null) => {
      if (!currentSummary || !diagnosticsAvailable) return;
      const activeEl = getShadowAwareActiveElement(pageRef.current);
      setDiagnosticsOwner({
        provider,
        clientId,
        sessionId: currentSummary.sessionId,
        initialTab,
        trigger:
          trigger ??
          (activeEl instanceof HTMLElement
            ? activeEl
            : headerActionsTriggerRef.current),
      });
    },
    [clientId, currentSummary, diagnosticsAvailable, provider],
  );
  const loadManagedUsageStats = useCallback(
    async (targetSessionId: string, signal?: AbortSignal) => {
      const diagnostics = provider.diagnostics;
      if (!diagnostics) {
        return { sessionId: targetSessionId, promptCount: 0, models: {} };
      }
      const stats = await diagnostics.getStatistics(targetSessionId, {
        clientId,
        signal,
      });
      return managedDiagnosticStatsToUsageSnapshot(stats);
    },
    [clientId, provider],
  );
  const terminalAvailable =
    currentSummary?.capabilities.terminal === true && !!provider.terminal;
  const terminalPanelOpen =
    outputPanelVisible &&
    outputTarget?.kind === 'terminal' &&
    terminalAvailable;
  function toggleTerminal() {
    if (!sessionId || !currentSummary || !terminalAvailable) return;
    ensureTerminalId();
    openRightPanel({ sessionId, kind: 'terminal' });
  }
  const surfaceDecisionsLabel = managedSurfaceDecisionsTitle(language);
  const headerSessionActions = (
    session: ManagedAgentSessionSummary,
    triggerClassName: string,
  ) => {
    const prs = githubPrs.sessionActions(session);
    return (
      <ManagedSessionActions
        session={session}
        triggerClassName={triggerClassName}
        triggerRef={headerActionsTriggerRef}
        lifecycle={Boolean(provider.lifecycle)}
        state={lifecycle.states[session.sessionId]}
        exporting={exporting[session.sessionId]}
        onAction={workersNav.leave(lifecycleAction)}
        onConfirm={workersNav.leave(lifecycle.confirm)}
        onRename={
          rename.supported
            ? workersNav.leave(() => rename.open(session))
            : undefined
        }
        onDiagnostics={
          diagnosticsAvailable
            ? (trigger) => openDiagnostics('context', trigger)
            : undefined
        }
        diagnosticsLabel={diagnosticsText('title')}
        onBtw={btwAvailable ? () => sideQueries.show('btw') : undefined}
        onRecap={recapAvailable ? () => sideQueries.show('recap') : undefined}
        recapLabel={recapLabel}
        onHooks={
          provider.hooks
            ? workersNav.leave(() => setHooksOwner({ provider, session }))
            : undefined
        }
        onGit={workersNav.leave(git.sessionAction(session))}
        onBindPr={workersNav.leave(prs.onBindPr)}
        onRefreshPrs={prs.onRefreshPrs}
        onExport={
          provider.exportSnapshot
            ? (id, format) => void exportSession(id, format)
            : undefined
        }
        onSurfaceDecisions={(trigger) => openSurfaceDecisions(trigger)}
        surfaceDecisionsLabel={surfaceDecisionsLabel}
      />
    );
  };
  const modelContext = currentSummary?.modelContext;
  const selectedModel = modelChange.selection?.modelId;
  const sessionModelProps = toManagedSessionModelProps(
    modelChange.options,
    modelChange.selection,
    modelContext?.modelId,
  );
  const displayedModel =
    hostSessionOnly && !modelChange.supported
      ? ''
      : (selectedModel ??
        modelContext?.modelId ??
        (hostSessionOnly ? undefined : currentSummary?.agentId) ??
        '');
  const contextUsageKnown =
    !compression.usageInvalidated &&
    (!selectedModel || modelContext?.modelId === selectedModel) &&
    modelContext?.inputTokens !== undefined &&
    Number.isSafeInteger(modelContext.inputTokens) &&
    modelContext.inputTokens >= 0 &&
    modelContext.contextWindowSize !== undefined &&
    Number.isSafeInteger(modelContext.contextWindowSize) &&
    modelContext.contextWindowSize > 0;
  const isTouchComposer = useIsTouchComposer();
  const canCancelActiveTurn = Boolean(
    cancellationEnabled &&
      !busy &&
      summary?.capabilities.canCancel &&
      summary?.activeTurnId,
  );
  const cancelArmed = useManagedEscapeCancel({
    canCancel: canCancelActiveTurn,
    blocked:
      !interactive ||
      pendingActionsBlocked ||
      busy ||
      Boolean(
        confirmation ||
          rename.editor ||
          diagnosticsOwner ||
          surfaceDecisionsOpen ||
          childView ||
          sidebarOpen ||
          conversationSearchOpen,
      ),
    sessionKey: `${provider.storageKey}:${sessionId ?? ''}`,
    pageRef,
    onCancel: () => {
      void cancel();
    },
  });
  // Cancel authority differs from submit authority: the creator may stop a
  // running bound Turn after the Workspace stops admitting new work, so the
  // control is not tied to the composer and the server's 409 is the gate.
  const cancelButton =
    cancellationEnabled &&
    summary?.capabilities.canCancel &&
    summary.activeTurnId ? (
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={busy}
        onClick={() => void cancel()}
      >
        {t('managed.cancel')}
      </Button>
    ) : null;
  function openPendingOwner(current: PendingPrompt | undefined) {
    const owner = current?.sessionId;
    // Route through openSession like every other navigation entry: it clears
    // the draft/error of the conversation being left and forwards the owner's
    // workspace. A request with no owner clears the selection instead.
    if (!owner) {
      onSelectSession(undefined);
      setText('');
      setError(undefined);
      return;
    }
    openSession(
      owner,
      // The owner may not be on the current (filtered, paginated, or
      // host-mode empty) page, so prefer the workspace captured when the
      // request was submitted.
      current?.workspaceId ??
        lifecycleSummaries.find((session) => session.sessionId === owner)
          ?.workspace?.workspaceId,
    );
  }
  // Retry / Discard belong to the conversation that owns the unconfirmed
  // send: navigate there first, then let the effect above reuse that
  // conversation's own retry (same idempotency key) or draft restoration.
  function runPendingElsewhereAction(action: PendingElsewhereAction) {
    const current = pendingRef.current;
    if (!current) return;
    pendingElsewhereIntent.current = {
      idempotencyKey: current.idempotencyKey,
      action,
    };
    openPendingOwner(current);
  }
  // 放弃的是一条无法确认的发送意图，不是已经落库的消息；恢复到原会话
  // 输入框后继续编辑，避免用户丢失唯一一份草稿。持久记录先清除成功才放手：
  // 清除失败时它是唯一一份持久副本，不能只清掉内存里的状态。
  async function discardPending(): Promise<boolean> {
    const current = pendingRef.current;
    if (!current || current.sessionId !== sessionId) return false;
    const abort = lifetime.current;
    if (!(await persistPending(pendingKey, undefined))) {
      if (!abort?.signal.aborted)
        setError(t('managed.pendingDiscardFailed'), true);
      return false;
    }
    if (abort?.signal.aborted || pendingRef.current !== current) return false;
    pendingRef.current = undefined;
    setPending(undefined);
    failedRetryTurnRef.current = undefined;
    setOptimisticMessage(undefined);
    composerCommit.current = undefined;
    if (selection.current !== sessionId) return true;
    restorePendingDraft(current);
    setError(undefined);
    // A create that committed server-side before an unconfirmed failure is
    // otherwise invisible until the user happens to press Refresh.
    if (current.sessionId === undefined) setListRevision((value) => value + 1);
    focusComposer.current = { sessionId };
    setDiscarded(true);
    return true;
  }

  discardPendingRef.current = discardPending;

  function goHome(targetWorkspaceId?: string) {
    workersNav.close();
    approvals.cancelInboxFocus();
    if (targetWorkspaceId) onSelectWorkspace?.(targetWorkspaceId);
    else onSelectSession(undefined);
    setError(undefined);
    if (gateway) {
      setSidebarOpen(false);
      setTitleQuery(undefined);
      setArchiveState('unarchived');
    }
  }

  function newSession() {
    if (gateway && gatewayDraft?.workspaceId) goHome(gatewayDraft.workspaceId);
    else goHome();
    setText('');
  }

  function openSession(id: string, targetWorkspaceId?: string) {
    workersNav.close();
    approvals.cancelInboxFocus();
    if (gateway) {
      setSidebarOpen(false);
      setTitleQuery(undefined);
    }
    const open = onOpenSession ?? onSelectSession;
    if (targetWorkspaceId) open(id, targetWorkspaceId);
    else open(id);
    setText('');
    setError(undefined);
  }

  const retrySearch = useCallback(() => {
    setListRevision((current) => current + 1);
  }, []);
  const [managedWorkspaceOrder, setManagedWorkspaceOrder] =
    useState<ManagedSidebarWorkspaceOrder>();
  const grouped = (home || gateway) && provider.workspaceBinding;
  const sidebarSessionTitles = useMemo(
    () =>
      lifecycleSummaries.map((item) => ({
        sessionId: item.sessionId,
        title: item.title,
      })),
    [lifecycleSummaries],
  );
  const {
    navigationSessions,
    workspaceLabelMap,
    workspaceSearchLabels,
    handleKnownWorkspacesChange,
    managedWorkspaceFilterId,
  } = useManagedSidebarBridge({
    sessions,
    unfilteredSessions,
    navigationSummaries,
    listTitleQuery,
    lifecycleEnabled: Boolean(provider.lifecycle),
    sidebarHostFilters,
    onWorkspacesChange,
    onSidebarSnapshotChange,
    onSelectSession: openSession,
    searchLoading: listLoading,
    searchFailed: Boolean(listError),
    searchTruncated: searchState.truncated,
    searchMatches: searchState.matches,
    onRetrySearch: retrySearch,
    onSearchScopeChange: setNavSearchScope,
    activeWorkspaceId: activeManagedWorkspaceId,
    workspaceOrder:
      grouped && managedWorkspaceOrder?.scope === provider.storageKey
        ? managedWorkspaceOrder
        : undefined,
    activeWorkspaceCwdRelative: summary?.workspace?.cwdRelative,
    activeSessionTitle: summary?.title,
    artifactLibraryAvailable: grouped ? canOpenLibrary : false,
    sessionTitles: sidebarSessionTitles,
  });
  const sessionDetails = useManagedSessionDetails({
    provider,
    clientId,
    sessions: unfilteredSessions,
    searchSessions: sessions,
    archivedSessions: archivedSummaries,
    listsComplete: listsComplete && archivedListsComplete,
    isSessionListed: (id) => sidebarPages.current.has(id),
    openSummary: summary,
    activeSessionId:
      navigationActive && !workersNav.open ? sessionId : undefined,
    workspaceLabels: workspaceLabelMap,
    sessionsNavRef,
    getPrActions: githubPrs.sessionActions,
    wrapOpenDetails: workersNav.leave,
  });
  const recordWorkspaces = useCallback(
    (items: ManagedAgentWorkspace[], canCreateWorkspace: boolean) => {
      setGitWorkspaces(items);
      handleKnownWorkspacesChange(items, canCreateWorkspace);
    },
    [handleKnownWorkspacesChange],
  );
  const git = useManagedGitDialog({
    workspaces: gitWorkspaces,
    workspaceLabels: workspaceLabelMap,
    provider,
    workspaceId,
    sessionId,
    interactive: hostInteractive,
    summary: filesSummary,
    findSession: (id) =>
      lifecycleSummaries.find((s) => s.sessionId === id) ??
      unfilteredSessions.find((s) => s.sessionId === id),
    catalog: { rows: gitCatalog, clientId },
  });
  const headerWorkspaceDisplay = useManagedSessionHeaderWorkspaceDisplay({
    summary,
    lifecycleState: currentLifecycleState,
    workspaceLabelMap,
    showManagedSessionHeader,
  });

  const inArchiveState = (session: ManagedAgentSessionSummary) =>
    !provider.lifecycle ||
    (session.lifecycleStatus === 'archived') === (archiveState === 'archived');
  const catalogSessions = grouped
    ? unfilteredSessions.filter(inArchiveState)
    : [];
  const navigation = (
    <nav
      ref={sessionsNavRef}
      data-managed-sessions-nav
      tabIndex={-1}
      aria-label={t('managed.sessions')}
      className={`flex min-h-0 flex-col gap-1 overflow-y-auto ${home || gateway ? '' : 'max-h-48 md:max-h-none'}`}
    >
      {!hostInteractive && error && (
        <p
          role="alert"
          className="whitespace-pre-line text-sm text-destructive"
        >
          {submitMessage ?? error}
        </p>
      )}
      {Object.entries(lifecycle.states).map(([id, state]) => (
        <div
          key={id}
          role="status"
          className="flex flex-wrap items-center gap-2 text-sm"
        >
          <span>
            {lifecycleSummaries.find((session) => session.sessionId === id)
              ?.title || id}
            : {t(`managed.lifecycle.${state.status}`)}
          </span>
          {state.action === 'close_archive' &&
            state.kind === 'archive' &&
            ['failed', 'unconfirmed'].includes(state.status) && (
              <span>{t('managed.lifecycle.archiveIncomplete')}</span>
            )}
          {state.code && <span>{lifecycleCodeText(state.code, t)}</span>}
          {state.code === 'turn_active' && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                if (selection.current === id) void cancel();
                else
                  openSession(
                    id,
                    lifecycleSummaries.find(
                      (session) => session.sessionId === id,
                    )?.workspace?.workspaceId,
                  );
              }}
            >
              {t(
                selection.current === id
                  ? 'managed.cancel'
                  : 'managed.lifecycle.openTask',
              )}
            </Button>
          )}
          {state.canConfirm &&
            !state.busy &&
            (state.status !== 'failed' ||
              canRetryManagedLifecycleOperation(
                lifecycleSummaries.find((session) => session.sessionId === id),
                state,
              )) && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => lifecycle.confirm(id)}
              >
                {t(
                  state.status === 'failed'
                    ? 'managed.lifecycle.retry'
                    : 'managed.lifecycle.confirm',
                )}
              </Button>
            )}
        </div>
      ))}
      {!home && provider.lifecycle && (
        <div className="flex gap-1" aria-label={t('managed.historyFilter')}>
          {(['unarchived', 'archived'] as const).map((state) => (
            <Button
              key={state}
              size="sm"
              variant={archiveState === state ? 'secondary' : 'ghost'}
              aria-pressed={archiveState === state}
              onClick={() => setArchiveState(state)}
            >
              {t(`managed.history.${state}`)}
            </Button>
          ))}
        </div>
      )}
      {!home && !gateway && provider.titleSearch && (
        <label className="px-2 py-1">
          <span className="sr-only">{t('managed.titleSearch')}</span>
          <Input
            type="search"
            value={titleQuery ?? ''}
            maxLength={512}
            placeholder={t('managed.titleSearchPlaceholder')}
            aria-label={t('managed.titleSearch')}
            onChange={(event) => setTitleQuery(event.target.value)}
          />
        </label>
      )}
      {listError && (
        <div
          role="alert"
          className="flex flex-wrap items-center gap-2 p-2 text-sm text-destructive"
        >
          <span className="min-w-0">
            <span className="block">{t('managed.listLoadFailed')}</span>
            {listError.httpError && (
              <span className="block break-words text-xs">
                {[
                  t('managed.errorDetails', {
                    status: listError.httpError.status,
                    code: listError.httpError.code,
                    requestId: listError.httpError.requestId ?? '',
                  }),
                  listError.httpError.traceId
                    ? `Trace ID: ${listError.httpError.traceId}`
                    : undefined,
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </span>
            )}
          </span>
          <Button
            variant="outline"
            size="sm"
            disabled={listLoading}
            onClick={() => {
              if (listLoaded) void loadMore();
              else setListRevision((current) => current + 1);
            }}
          >
            {t('managed.listRetry')}
          </Button>
        </div>
      )}
      {grouped ? (
        <ManagedWorkspaceNavigation
          sessionsTruncated={unfilteredTruncated}
          overviewSessions={catalogSessions}
          provider={provider}
          clientId={clientId}
          sessions={
            gateway || onSidebarSnapshotChange
              ? catalogSessions
              : navigationSessions.filter(inArchiveState)
          }
          renderSessionActions={(session) => sessionActions(session, true)}
          sessionId={sessionId}
          workspaceId={workspaceId}
          workspaceFilterId={home ? managedWorkspaceFilterId : undefined}
          mixed={home && sidebarHostFilters?.mixed === true}
          workspaceTargets={
            home ? sidebarHostFilters?.workspaceTargets : undefined
          }
          hostReorder={home ? sidebarHostFilters?.workspaceReorder : undefined}
          scrollContainerRef={
            gateway ? standaloneListScrollRef : sessionsNavRef
          }
          onWorkspaceOrderChange={
            onSidebarSnapshotChange ? setManagedWorkspaceOrder : undefined
          }
          active={navigationActive}
          search={home && !onSidebarSnapshotChange ? navigationSearch : ''}
          revision={workspaceRevision}
          onWorkspaceRenamed={() => setPickerRevision((value) => value + 1)}
          onWorkspaceRestored={() => {
            setListRevision((value) => value + 1);
            setPickerRevision((value) => value + 1);
          }}
          onWorkspaceRemoved={(id) => {
            listLifetime.current?.abort();
            const exclude = (rows: ManagedAgentSessionSummary[]) =>
              rows.filter((row) => row.workspace?.workspaceId !== id);
            setSessions(exclude);
            setUnfilteredSessions(exclude);
            setArchivedSummaries(exclude);
            sidebarHostFilters?.onWorkspaceRemoved?.(id);
            setListRevision((value) => value + 1);
            setPickerRevision((value) => value + 1);
            // Clearing the draft target would rebind its input to the default.
            if (activeManagedWorkspaceId === id && (!gateway || sessionId)) {
              onSessionWorkspaceChange?.(null);
              onSelectSession(undefined);
            }
          }}
          onSelectWorkspace={
            gateway && onSelectWorkspace
              ? goHome
              : workersNav.leave(onSelectWorkspace)
          }
          onClearWorkspace={handleClearWorkspace}
          onSelectSession={openSession}
          onWorkspacesChange={recordWorkspaces}
          onArtifactLibraryChange={
            gateway || onSidebarSnapshotChange ? setCanOpenLibrary : undefined
          }
          onOpenArtifactLibrary={
            hostInteractive
              ? (workspaceId, label) => {
                  workersNav.close();
                  setArtifactLibraryWorkspace({ workspaceId, label });
                }
              : undefined
          }
          onOpenExtensions={
            hostInteractive &&
            sessionId &&
            summary?.sessionId === sessionId &&
            summary.workspace?.workspaceId === workspaceId
              ? workersNav.leave(onOpenExtensions)
              : undefined
          }
          onOpenGit={workersNav.leave(git.openGit)}
          gitWorkspace={git.gitWorkspace}
          onOpenGitHubPrs={workersNav.leave(githubPrs.openWorkspace)}
          onInvalidatePrPreview={githubPrs.invalidatePreview}
          completedUnreadIds={sessionDetails.unread}
          getRefreshPrsAction={sessionDetails.getRefreshPrsAction}
        />
      ) : (
        (gateway ? unfilteredSessions : sessions)
          .filter((session) =>
            `${summary?.sessionId === session.sessionId ? summary.title : session.title} ${session.sessionId}`
              .toLocaleLowerCase()
              .includes(navigationSearch.trim().toLocaleLowerCase()),
          )
          .map((session) => {
            const current =
              summary?.sessionId === session.sessionId
                ? withManagedListAttention(summary, session)
                : session;
            const rowActive =
              navigationActive && sessionId === session.sessionId;
            const unread = sessionDetails.unread.has(session.sessionId);
            if (home || gateway) {
              return (
                <ManagedSessionNavigationRow
                  key={session.sessionId}
                  session={current}
                  active={rowActive}
                  completedUnread={unread}
                  onRefreshPrs={sessionDetails.getRefreshPrsAction(current)}
                  onSelect={() =>
                    openSession(
                      session.sessionId,
                      session.workspace?.workspaceId,
                    )
                  }
                  actions={sessionActions(current, true)}
                />
              );
            }
            return (
              <div
                key={session.sessionId}
                className="flex min-w-0 items-center"
              >
                <Button
                  data-managed-session-id={session.sessionId}
                  variant={rowActive ? 'secondary' : 'ghost'}
                  className="h-auto min-w-0 flex-1 shrink justify-start py-2 text-start"
                  aria-current={rowActive ? 'page' : undefined}
                  onClick={() =>
                    openSession(
                      session.sessionId,
                      session.workspace?.workspaceId,
                    )
                  }
                >
                  <ManagedSessionUnreadSlot unread={unread} />
                  <span className="min-w-0">
                    <span className="block truncate">
                      {current.title || session.sessionId}
                    </span>
                    <span className="block text-xs text-muted-foreground">
                      {managedSessionStateLabel(
                        current,
                        lifecycle.states[current.sessionId],
                        t,
                      )}
                    </span>
                  </span>
                </Button>
                {sessionActions(current, true)}
              </div>
            );
          })
      )}
      {listLoaded &&
        !listError &&
        !(gateway ? unfilteredSessions : sessions).length &&
        !listLoading &&
        !grouped && (
          <p className="p-2 text-sm text-muted-foreground">
            {t('managed.empty')}
          </p>
        )}
      {listLoading && (
        <p role="status" className="p-2 text-sm">
          {t('managed.loading')}
        </p>
      )}
      {nextCursor && (
        <ListLoadMore
          ghost
          ariaLabel={`${t('managed.more')} ${t('managed.sessions')}`}
          loading={listLoading}
          onClick={() => void loadMore()}
          label={t('managed.more')}
        />
      )}
    </nav>
  );
  const scopedNavigation = (
    <ManagedSheetContext.Provider
      value={sidebarHostFilters?.useActionSheet === true}
    >
      <div className="flex min-h-0 flex-col gap-2">
        {navigation}
        {enableServiceStatus && !gateway && !home && !hostSessionOnly && (
          <ManagedStatusEmbeddedEntry
            provider={provider}
            clientId={clientId}
            onSelectSession={openSession}
          />
        )}
      </div>
    </ManagedSheetContext.Provider>
  );
  // The host composer footer must not disagree with the composer it sits under,
  // so both read this single predicate (ChatPane passes one expression too).
  const composerDisabled =
    !interactive ||
    busy ||
    restoreBusy ||
    pendingRestoreFailed ||
    Boolean(pendingHere) ||
    lifecycle.blocked(sessionId) ||
    modelChange.blocked ||
    compression.blocked ||
    approvalChange.blocked ||
    sendsBlocked;
  const permissionRules = useManagedPermissionRulesControl({
    storageKey: provider.storageKey,
    sessionId,
    interactive,
    approvalMode: summary?.approvalMode,
    options: approvalChange.options,
    busy: approvalChange.busy,
    errorCode: approvalChange.errorCode,
    disabled:
      !approvalChange.options?.supported ||
      approvalChange.optionsLoading ||
      approvalChange.isBlocked() ||
      compression.isBlocked() ||
      modelChange.isBlocked() ||
      busy ||
      Boolean(active) ||
      pendingActionsBlocked ||
      Boolean(pending) ||
      approvalChange.options.approvalRevision !==
        (summary?.approvalRevision ?? 0),
    onSave: (mode, rules) => approvalChange.submit(mode, undefined, rules),
    composerContainerRef,
    composerRef,
    isTouchComposer,
  });
  const tableComposer =
    sessionId && currentSummary
      ? {
          scope: JSON.stringify([
            provider.storageKey,
            sessionWorkspaceId,
            sessionId,
          ]),
          editor: composerRef,
          enabled:
            !composerDisabled &&
            !composerShellMode &&
            !detail.loading &&
            currentSummary.capabilities.canSend === true &&
            (!workspaceId || workspaceId === sessionWorkspaceId),
          isCurrent: () => selection.current === sessionId,
        }
      : undefined;
  const restorePendingDraft = useRestorePendingDraft(
    pendingHere,
    canRestorePending &&
      !snapshotsLoading &&
      (!pendingElsewhereIntent.current || !!pendingHere?.snapshots?.length),
    composerRef,
    setText,
    allowSnapshots,
  );
  const runUserShellCommandRef = useRef(runUserShellCommand);
  runUserShellCommandRef.current = runUserShellCommand;
  const toggleTerminalRef = useRef(toggleTerminal);
  toggleTerminalRef.current = toggleTerminal;
  const userShellActions = useMemo(() => {
    if (!composerVisible) return undefined;
    return {
      onRerunCommand: (command: string) => {
        void runUserShellCommandRef.current(command);
      },
      onEditCommand:
        restoreBusy || pendingHere
          ? undefined
          : (command: string) => {
              const editor = composerRef.current;
              if (!editor) return;
              editor.editShellCommand(command);
              editor.focus();
            },
      ...(terminalAvailable
        ? { onOpenTerminal: () => toggleTerminalRef.current() }
        : {}),
    };
  }, [composerVisible, terminalAvailable, restoreBusy, pendingHere]);
  if (hostSessionOnly && !sessionId) {
    return (
      <section
        aria-label={t('managed.conversation')}
        data-managed-host-waiting
      />
    );
  }
  const pendingElsewhereBanner =
    pendingElsewhere && !busy ? (
      <div
        role="status"
        className="mx-auto mt-auto mb-2 flex w-full max-w-[var(--chat-shell-width)] flex-col gap-2 text-sm text-muted-foreground sm:flex-row sm:items-center"
      >
        {/* Stacked on a narrow composer: three actions cannot share a
            row with the notice without squeezing it to a few chars. */}
        <p className="min-w-0 sm:flex-1">{t('managed.pendingElsewhere')}</p>
        <div className="flex flex-wrap items-center gap-2">
          {!pendingAsset(pending) && (
            <Button
              size="sm"
              onClick={() => runPendingElsewhereAction('retry')}
            >
              {t('managed.retry')}
            </Button>
          )}
          <Button
            variant="ghost"
            size="sm"
            onClick={() => runPendingElsewhereAction('discard')}
          >
            {t('managed.discard')}
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={() => openPendingOwner(pending)}
          >
            {t('managed.openPendingOwner')}
          </Button>
        </div>
      </div>
    ) : null;
  const deliverablePanel =
    deliverablePanelOpen && sessionId ? (
      <ManagedDeliverablePanel
        artifacts={deliverablesState.artifacts}
        selectedArtifactId={deliverablePanelState?.selectedArtifactId}
        loading={deliverablesState.loading}
        error={deliverablesState.error}
        truncated={deliverablesState.truncated}
        onSelectArtifact={(artifactId) =>
          setDeliverablePanelState({
            sessionId,
            selectedArtifactId: artifactId,
          })
        }
        onRefresh={deliverablesState.refresh}
        onDownload={deliverablesState.downloadArtifact}
        onReadContent={deliverablesState.readArtifactContent}
        onClose={() => setDeliverablePanelState(undefined)}
      />
    ) : null;
  const page = (
    <div
      ref={pageRef}
      tabIndex={-1}
      // A non-interactive focus parking spot (discard/task-panel fallback):
      // the composer's global keydown gate treats focus here like body focus
      // so "type anywhere" keeps working after a click inside the pane.
      data-web-shell-focus-region
      className={
        workersNav.page
          ? shellStyles.chatViewHidden
          : home
            ? 'flex h-full min-h-0 flex-col'
            : pageStyles.standalonePage
      }
    >
      {/* The uncertain-request action unmounts on the Discard click itself, so
          a persistent region announces the outcome wherever focus lands. */}
      <p role="status" className="sr-only">
        {discarded ? t('managed.discarded') : ''}
      </p>
      {pageError && (
        <p role="alert" className="text-sm text-destructive">
          {pageError}
        </p>
      )}
      {!hostSessionOnly &&
        home &&
        provider.lifecycle &&
        archivedNavigationTarget &&
        (() => {
          const archived = (
            <ManagedSheetContext.Provider
              value={sidebarHostFilters?.useActionSheet === true}
            >
              <ManagedArchivedSessions
                key={listRevision}
                navigationRef={sessionDetails.archivedNavRef}
                provider={provider}
                clientId={clientId}
                sessionId={sessionId}
                active={navigationActive}
                searchQuery={sidebarHostFilters?.archivedSearchQuery}
                workspaceFilter={sidebarHostFilters?.archivedWorkspaceFilter}
                workspaceNames={workspaceLabelMap}
                onSelectSession={openSession}
                getRefreshPrsAction={sessionDetails.getRefreshPrsAction}
                renderSessionActions={(session) =>
                  sessionActions(session, true)
                }
                onSessionsChange={setArchivedSummaries}
                onListsCompleteChange={setArchivedListsComplete}
                onFetchedSessions={recordGitPage}
                onStatusChange={onArchivedSessionsStatusChange}
              />
            </ManagedSheetContext.Provider>
          );
          return renderArchivedNavigation
            ? renderArchivedNavigation(archived)
            : createPortal(archived, archivedNavigationTarget);
        })()}
      {sessionDetails.dialog}
      {confirmation && (
        <ManagedLifecycleConfirmation
          {...confirmation}
          onClose={() => setConfirmation(undefined)}
          onConfirm={() => {
            lifecycle.start(confirmation.session, confirmation.action);
            setConfirmation(undefined);
          }}
        />
      )}
      {git.gitDialog}
      {hooksOwner?.provider === provider && provider.hooks && (
        <ManagedSessionHooksDialog
          key={hooksOwner.session.sessionId}
          reader={provider.hooks}
          session={hooksOwner.session}
          clientId={clientId}
          onClose={() => setHooksOwner(undefined)}
        />
      )}
      {rename.editor && (
        <SessionRenameDialog
          value={rename.editor.value}
          busy={rename.editor.busy}
          error={rename.editor.error}
          onChange={rename.setValue}
          onSubmit={(displayName) => void rename.submit(displayName)}
          onClose={rename.close}
        />
      )}
      <ManagedSurfaceDecisionsDialog
        open={surfaceDecisionsOpen}
        onOpenChange={setSurfaceDecisionsOpen}
        showTrigger={false}
        returnFocusRef={surfaceDecisionsTriggerRef}
      />
      {!home && !gateway && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Button variant="outline" onClick={newSession} disabled={busy}>
            {t('managed.new')}
          </Button>
          <div className="flex flex-wrap items-center gap-2">
            {showUpgrade && <ManagedUpgrade actionsEnabled={interactive} />}
            {!summary && interactive && (
              <ManagedChangesTrigger
                action={git.conversationChanges}
                className={pageStyles.emptyStateAction}
                onOpen={workersNav.leave(git.conversationChanges?.open)}
              />
            )}
            {!summary && (
              <button
                type="button"
                className={pageStyles.emptyStateAction}
                data-managed-surface-decisions-trigger
                aria-label={surfaceDecisionsLabel}
                title={surfaceDecisionsLabel}
                onClick={(event) => openSurfaceDecisions(event.currentTarget)}
              >
                <InfoIcon aria-hidden="true" />
              </button>
            )}
            <Button variant="ghost" onClick={refresh}>
              {t('managed.refresh')}
            </Button>
          </div>
        </div>
      )}
      {pendingRestoreFailed && (
        <div>
          <p role="alert" className="text-sm text-destructive">
            {t('managed.pendingRestoreFailed')}
          </p>
          <Button
            variant="outline"
            onClick={async () => {
              const abort = lifetime.current;
              if (!abort || abort.signal.aborted) return;
              const discarded = await persistPending(pendingKey, undefined);
              if (abort.signal.aborted) return;
              if (!discarded) {
                setError(t('managed.pendingDiscardFailed'), true);
                return;
              }
              pendingRef.current = undefined;
              setPending(undefined);
              setOptimisticMessage(undefined);
              setPendingRestoreFailed(false);
              setRestoreBusy(false);
              setError(undefined);
            }}
          >
            {t('managed.discard')}
          </Button>
        </div>
      )}
      <div
        ref={contentGridRef}
        className={`grid min-h-0 flex-1 gap-4 ${home || gateway ? 'grid-cols-1' : `grid-cols-1 md:grid-cols-[minmax(180px,240px)_minmax(0,1fr)] ${pageStyles.standaloneGrid}`}`}
        style={
          rightPanelFloating || deliverablePanelDocked
            ? {
                gridTemplateColumns:
                  home || gateway
                    ? 'minmax(0,1fr) 360px'
                    : 'minmax(180px,240px) minmax(0,1fr) 360px',
              }
            : rightPanelDocked && !rightPanelLayout.fullscreen
              ? {
                  // The sidebar grid child renders null for home/gateway, so
                  // the docked template must drop its track too (same rule as
                  // the floating branch above).
                  gridTemplateColumns:
                    home || gateway
                      ? `minmax(0,1fr) minmax(320px,${rightPanelLayout.width}px)`
                      : `minmax(180px,240px) minmax(0,1fr) minmax(320px,${rightPanelLayout.width}px)`,
                }
              : undefined
        }
      >
        {hostSessionOnly || gateway
          ? null
          : home
            ? navigationTarget
              ? renderNavigation
                ? renderNavigation(scopedNavigation)
                : createPortal(scopedNavigation, navigationTarget)
              : null
            : scopedNavigation}
        <section
          className={
            home
              ? shellStyles.chatPane
              : `${shellStyles.chatPane} ${pageStyles.standalonePane}`
          }
          data-managed-home={home || undefined}
          data-managed-empty={
            home &&
            messages.length === 0 &&
            !detail.loading &&
            // The restore window (`restoreBusy`) is not empty-state yet; a
            // failed restore keeps the marker because the pane stays empty
            // until the user discards the pending record.
            ((!busy && !restoreBusy) || pendingRestoreFailed) &&
            !summary?.failure
              ? true
              : undefined
          }
          aria-label={t('managed.conversation')}
        >
          {!summary && (home || gateway) && (
            <div className={pageStyles.emptyStateChrome}>
              {interactive && (
                <ManagedChangesTrigger
                  action={git.conversationChanges}
                  className={pageStyles.emptyStateAction}
                  onOpen={workersNav.leave(git.conversationChanges?.open)}
                />
              )}
              {showUpgrade && <ManagedUpgrade actionsEnabled={interactive} />}
              <button
                type="button"
                className={pageStyles.emptyStateAction}
                data-managed-surface-decisions-trigger
                aria-label={surfaceDecisionsLabel}
                title={surfaceDecisionsLabel}
                onClick={(event) => openSurfaceDecisions(event.currentTarget)}
              >
                <InfoIcon aria-hidden="true" />
              </button>
            </div>
          )}
          {summary && (
            <div className={pageStyles.sessionHeaderWrap}>
              <ChatContextHeader
                content={
                  showManagedSessionHeader ? (
                    <span
                      className="block min-w-0 truncate"
                      title={summary.title}
                      onDoubleClick={() => rename.open()}
                    >
                      {summary.title === summary.sessionId
                        ? summary.sessionId.slice(0, 8)
                        : summary.title}
                    </span>
                  ) : null
                }
                secondaryContent={
                  pendingApproval && cancelButton ? cancelButton : undefined
                }
                hideWorkspaceIcon={!showManagedSessionHeader}
                workspaceName={headerWorkspaceDisplay.workspaceName}
                workspacePath={headerWorkspaceDisplay.workspacePath}
                workspaceRemote={headerWorkspaceDisplay.workspaceRemote}
                onOpenFiles={
                  panelFiles
                    ? () =>
                        openRightPanel({
                          sessionId: summary.sessionId,
                          kind: 'files',
                        })
                    : undefined
                }
                location={buildManagedSessionHeaderLocation({
                  summary,
                  language,
                  baseLocation: headerWorkspaceDisplay.location,
                  filePreview: panelFiles?.readOnly === true,
                })}
                environmentOpen={taskPanelOpen}
                environmentAvailable={environmentAvailable}
                environmentLabel={
                  tasksAvailable && !workerEnvironment
                    ? t('managed.tasks.title')
                    : undefined
                }
                onToggleEnvironment={() => {
                  if (!taskPanelOpen) {
                    setDeliverablePanelState(undefined);
                  }
                  setTaskPanelSession(taskPanelOpen ? undefined : sessionId);
                }}
                onOpenTokenUsage={
                  diagnosticsAvailable
                    ? () =>
                        openRightPanel({
                          sessionId: summary.sessionId,
                          kind: 'usage',
                        })
                    : undefined
                }
                rightPanelOpen={Boolean(outputTarget) || deliverablePanelOpen}
                rightPanelAvailable={rightPanelAvailable}
                onToggleRightPanel={() => {
                  if (outputTarget) {
                    markManagedPanelClosed(
                      `${provider.storageKey}:${summary.sessionId}`,
                    );
                    setOutputTarget(undefined);
                    // Docked has no Radix FocusScope; drawer unmount restores
                    // focus through ManagedRightPanel's onCloseAutoFocus hook.
                    if (canDockRightPanel && !rightPanelFloating)
                      restoreOutputFocus();
                    return;
                  }
                  openRightPanel({ sessionId: summary.sessionId });
                }}
                artifactCount={deliverablesState.artifacts.length}
                artifactsTabActive={deliverablePanelOpen}
                onOpenArtifacts={
                  deliverablesState.artifacts.length > 0 || deliverablePanelOpen
                    ? () => toggleDeliverablePanel(summary.sessionId)
                    : undefined
                }
                renderLeadingAction={(actionClassName) => (
                  <>
                    {(home || gateway) && showUpgrade && (
                      <ManagedUpgrade actionsEnabled={interactive} />
                    )}
                    {interactive && (
                      <ManagedChangesTrigger
                        action={git.conversationChanges}
                        className={actionClassName}
                        onOpen={workersNav.leave(git.conversationChanges?.open)}
                      />
                    )}
                    {interactive && terminalAvailable && (
                      <button
                        type="button"
                        className={actionClassName}
                        aria-label={t('terminal.title')}
                        aria-pressed={terminalPanelOpen}
                        aria-expanded={terminalPanelOpen}
                        title={t('terminal.title')}
                        data-testid="managed-terminal-trigger"
                        onClick={toggleTerminal}
                      >
                        <TerminalIcon aria-hidden="true" />
                      </button>
                    )}
                    {provider.clientFiles &&
                      currentSummary?.capabilities.clientFiles && (
                        <ManagedLocalFilesControl
                          provider={provider}
                          sessionId={currentSummary.sessionId}
                          sessionName={
                            currentSummary.title === currentSummary.sessionId
                              ? undefined
                              : currentSummary.title
                          }
                          triggerClassName={actionClassName}
                        />
                      )}
                  </>
                )}
                renderTrailingAction={(actionClassName) =>
                  headerSessionActions(summary, actionClassName)
                }
              />
            </div>
          )}
          {summary?.workspace?.filesSupported === false &&
            summary.capabilities.foregroundShell === false && (
              <p
                role="status"
                className={`${pageStyles.sessionNoticeBand} py-1 text-xs text-muted-foreground`}
              >
                {
                  getComputeNodesMessages(language)
                    .sessionModeExternalShellDisabledReason
                }
              </p>
            )}
          {Object.keys(taskCancel.states).length > 0 && (
            <div
              className={`${pageStyles.sessionNoticeBand} flex flex-wrap items-center gap-2 text-xs text-muted-foreground`}
            >
              {Object.entries(taskCancel.states).map(([taskId, state]) => (
                <span key={taskId} role="status">
                  {t(taskCancelMessage(state))}
                </span>
              ))}
            </div>
          )}
          {summary?.workspace && !summary.capabilities.workspaceTurns && (
            <p
              role="status"
              className={`${pageStyles.sessionNoticeBand} py-1 text-xs text-muted-foreground ${pendingApproval ? pageStyles.decisionActiveChrome : ''}`}
            >
              {t('managed.workspaceExecutionUnavailable')}
            </p>
          )}
          {summary?.worktree &&
            (!home || summary.worktree.state !== 'ready') && (
              <div
                className={`${pageStyles.sessionNoticeBand} ${
                  !home && summary.worktree.state === 'ready'
                    ? `${pageStyles.standaloneSecondaryChrome} ${pendingApproval ? pageStyles.decisionActiveChrome : ''}`
                    : ''
                }`}
              >
                <ManagedWorktreeStatus
                  worktree={summary.worktree}
                  compact={home}
                />
              </div>
            )}

          {turnCancel.status && (
            <div
              role="status"
              className={`${pageStyles.sessionNoticeBand} flex items-center gap-2 text-sm`}
            >
              <span>
                {recoveryText(`managed.recovery.cancel.${turnCancel.status}`)}
              </span>
              {turnCancel.pending && turnCancel.status === 'unconfirmed' && (
                <Button
                  variant="outline"
                  disabled={!interactive || turnCancel.busy}
                  onClick={() => void turnCancel.retry()}
                >
                  {recoveryText('managed.recovery.recheck')}
                </Button>
              )}
            </div>
          )}
          {sessionId && currentLifecycleState && (
            <ManagedSessionLifecycleStatusBanner
              state={currentLifecycleState}
              summary={summary}
              interactive={interactive}
              onCancel={() => void cancel()}
              onConfirm={() => lifecycle.confirm(sessionId)}
            />
          )}
          {provider.workspaceBinding &&
            (!sessionId || workspaceCreationOpen) && (
              <WorkspaceBindingCreator
                key={!sessionId ? 'new' : 'workspace'}
                workspaceRevision={pickerRevision}
                provider={provider}
                workspaceCreationOpen={workspaceCreationOpen}
                onWorkspaceCreationOpenChange={onWorkspaceCreationOpenChange}
                onOpenLocalWorkspace={onOpenLocalWorkspace}
                daemonWorkspaces={daemonWorkspaces}
                onSelectDaemonWorkspace={onSelectDaemonWorkspace}
                creationOnly={Boolean(sessionId)}
                onGitSelection={git.onGitSelection}
                clientId={clientId}
                workspaceId={workspaceId}
                guardedWorkspaceRef={gatewayDraft?.guardedWorkspaceRef}
                onSelectWorkspace={
                  !sessionId
                    ? (gatewayDraft?.confirmWorkspace ??
                      onSessionWorkspaceChange ??
                      onSelectWorkspace)
                    : undefined
                }
                interactive={interactive}
                creationSkills={creationSkills}
                modelHealthById={healthByModelId}
                onRefreshModelHealth={refreshModelHealth}
                onWorkspaceRestored={() =>
                  setListRevision((value) => value + 1)
                }
                onWorkspaceCreated={(id) => {
                  setWorkspaceRevision((current) => current + 1);
                  onWorkspaceCreated?.(id);
                }}
                onCreated={(createdId, createdWorkspaceId) => {
                  setListRevision((current) => current + 1);
                  notifyManagedWorkspaceRefresh(provider.storageKey);
                  if (
                    gatewayDraftId.current &&
                    gatewayDraftId.current !== createdWorkspaceId
                  )
                    return;
                  onSelectSession(createdId, createdWorkspaceId);
                }}
                onSessionImported={() => {
                  setListRevision((current) => current + 1);
                  notifyManagedWorkspaceRefresh(provider.storageKey);
                }}
                onAbandoned={() => setListRevision((current) => current + 1)}
                unconfirmed={
                  discardPendingHere
                    ? {
                        text: pendingDraft(pendingHere),
                        input: pendingHere.input,
                      }
                    : undefined
                }
                onUnconfirmedRetry={
                  discardPendingHere && hasRetryAction
                    ? retryMessage
                    : undefined
                }
                onUnconfirmedDiscard={
                  discardPendingHere ? discardMessage : undefined
                }
                renderWelcomeHeader={renderWelcomeHeader}
                renderWelcomeFooter={renderWelcomeFooter}
                renderComposerFooter={CustomComposerFooter}
                alignManagedChatWithHost={alignManagedChatWithHost}
              />
            )}
          {latestSuccessfulTodos !== undefined &&
            latestSuccessfulTodos.length > 0 && (
              <div
                className={`${pageStyles.sessionNoticeBand} ${!home ? pageStyles.standaloneSecondaryChrome : ''}`}
              >
                <section
                  className={`max-h-[35vh] overflow-y-auto rounded-md border px-3 py-2 ${approvals.action ? pageStyles.todoListDecision : ''}`}
                  aria-label={t('todo.title')}
                  data-managed-todo-list
                >
                  <div className="mb-2 text-sm font-medium">
                    {t('todo.title')}
                  </div>
                  <TodoFullList todos={latestSuccessfulTodos} numbered />
                </section>
              </div>
            )}
          {sessionId && detail.olderCursor && (
            <p
              data-managed-loaded-window-notice
              className={`${pageStyles.sessionNoticeBand} text-xs text-muted-foreground`}
            >
              {t('managed.todo.loadedWindow')}
            </p>
          )}
          <ManagedInboxStatusPanel inbox={approvals} session={sessionId} />
          {!sessionId && provider.workspaceBinding && pendingElsewhereBanner}
          {!(!sessionId && provider.workspaceBinding) && (
            <ToolDetailsContext.Provider value={loadToolDetails}>
              <ChatSurface
                controller={chatController}
                className={pageStyles.chatSurface}
                header={
                  <ManagedConversationSearch
                    active={interactive}
                    sessionId={sessionId}
                    provider={provider}
                    clientId={clientId}
                    messages={messages}
                    olderCursor={detail.olderCursor}
                    loadingOlder={detail.loadingOlder}
                    loadOlder={detail.loadOlder}
                    truncatedLabel={truncatedLabel}
                    messageListRef={messageListRef}
                    triggerClassName={pageStyles.conversationSearchTrigger}
                    onOpenChange={setConversationSearchOpen}
                  />
                }
                transcriptRef={messageListRef}
                transcriptClassName={`${shellStyles.content} ${pageStyles.chatTranscript}`}
                transcriptProps={{
                  trajectorySessionId,
                  trajectoryOpenFromChat: openFromChat,
                  userShellActions,
                  showRetryHint:
                    hasRetryAction &&
                    !hasPendingActions &&
                    !busy &&
                    !compression.blocked,
                  onRetryClick: retryMessage,
                  tailContent: discardAction,
                  tailKey: 'managed-pending-discard',
                  onToolResultOpen:
                    summary?.capabilities.artifacts && provider.toolResults
                      ? openTranscriptResult
                      : undefined,
                  turnArtifacts:
                    deliverablesByTurn.size > 0
                      ? deliverablesByTurn
                      : undefined,
                  sourceSessionId: sessionId,
                  onTurnOutputOpen:
                    deliverablesByTurn.size > 0
                      ? handleTurnOutputOpen
                      : undefined,
                  onDownloadArtifact:
                    deliverablesByTurn.size > 0
                      ? deliverablesState.downloadArtifact
                      : undefined,
                  onError: handleTranscriptError,
                  activeTurnStartedAt: active ? summary?.admittedAt : undefined,
                  hideSessionTimeline: true,
                  welcomeHeader:
                    messages.length === 0 &&
                    !detail.loading &&
                    !summary?.failure
                      ? (() => {
                          // Best-effort mirror of App's welcomeHeaderProps:
                          // real workspace values, not literal placeholders.
                          // Managed surfaces have no absolute cwd, no daemon
                          // version and no hideTips flag — see
                          // WelcomeHeaderProps for the documented shape.
                          const welcomeProps = {
                            version: '',
                            cwd: summary?.workspace?.cwdRelative ?? '',
                            currentModel: displayedModel,
                            currentMode: summary?.approvalMode ?? '',
                          };
                          return (
                            <>
                              {renderWelcomeHeader ? (
                                renderWelcomeHeader(welcomeProps)
                              ) : (
                                <WelcomeHeader {...welcomeProps} />
                              )}
                              {/* Same pairing App keeps on the ordinary path:
                                  a host that supplies both slots gets both. */}
                              {renderWelcomeFooter?.(welcomeProps)}
                            </>
                          );
                        })()
                      : undefined,
                }}
                decisionClassName={`${home ? shellStyles.footer : 'shrink-0'} ${pageStyles.decisionSheet}`}
                decisionTestId="managed-approval"
                decisionHeader={
                  <ManagedPendingActionsHeader
                    actions={approvals.actions}
                    selectedAction={approvals.action}
                    sessionId={sessionId}
                    onSelect={approvals.select}
                  />
                }
                decisionFooter={
                  <>
                    {actionExpired && (
                      <p
                        role="status"
                        className="mt-2 text-sm text-muted-foreground"
                      >
                        {t(
                          approvals.action?.kind === 'question'
                            ? 'managed.question.expired'
                            : 'managed.actions.expired',
                        )}
                      </p>
                    )}
                    {approvals.action?.kind === 'question' &&
                      questionTooLarge && (
                        <p
                          role="alert"
                          className="mt-2 text-sm text-destructive"
                        >
                          {t('managed.question.tooLarge')}
                        </p>
                      )}
                    {delegationNoticeShown && (
                      <p
                        id={delegationNoticeId}
                        className="text-sm text-muted-foreground"
                      >
                        {t('managed.tasks.delegationApproval')}
                      </p>
                    )}
                    {approvals.action?.kind !== 'question' &&
                      pendingApproval?.rawInput === undefined && (
                        <p
                          id={argumentsCaveatId}
                          role="status"
                          className="text-sm text-muted-foreground"
                        >
                          {approvals.action?.inputPreview
                            ? t(
                                approvals.action.inputPreview.truncated
                                  ? 'managed.approval.previewTruncated'
                                  : 'managed.approval.previewComplete',
                                {
                                  bytes:
                                    approvals.action.inputPreview.byteLength,
                                },
                              )
                            : t('managed.approval.argumentsUnavailable')}
                        </p>
                      )}
                  </>
                }
                approvalKey={
                  approvals.action && managedActionKey(approvals.action)
                }
                questionKey={
                  approvals.action &&
                  `${managedActionKey(approvals.action)}:${approvals.questionRetry}`
                }
                planExecutionMode={
                  approvals.action?.sessionId === sessionId &&
                  approvals.action?.toolName === 'exit_plan_mode' &&
                  approvals.action.turnId === detail.summary?.activeTurnId
                    ? detail.summary?.approvalMode
                    : undefined
                }
                approvalDisabled={
                  approvals.respondForbidden ||
                  approvals.submitting ||
                  compression.blocked ||
                  actionExpired
                }
                approvalKeyboardActive={false}
                approvalExtraDescriptionId={
                  [
                    pendingApproval?.rawInput === undefined
                      ? argumentsCaveatId
                      : null,
                    delegationNoticeShown ? delegationNoticeId : null,
                    answerNoticeShown ? answerNoticeId : null,
                  ]
                    .filter(Boolean)
                    .join(' ') || undefined
                }
                askUserFreeTextLabel={t('managed.question.other')}
                askUserInitialDraft={approvals.questionDraft}
                askUserOnDraftChange={(draft) => {
                  if (approvals.action?.kind === 'question') {
                    approvals.setQuestionDraft(approvals.action, draft);
                  }
                }}
                askUserSubmitDisabled={questionTooLarge}
                hideComposerWhenCardActive={true}
                pendingActionsActive={hasPendingActions}
                onError={() => {
                  /* Managed surfaces render action and cancel errors in dedicated status lines. */
                }}
                panels={
                  <>
                    {pendingElsewhereBanner}
                    {approvals.loadError !== undefined && (
                      <div
                        role="alert"
                        className="flex items-center gap-2 text-sm text-destructive"
                      >
                        <span>
                          {t(
                            approvals.loaded
                              ? 'managed.approval.refreshFailed'
                              : 'managed.approval.loadFailed',
                          )}
                        </span>
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={approvals.retry}
                        >
                          {t('managed.approval.retry')}
                        </Button>
                      </div>
                    )}
                    {/* `answerError` is only exposed for the Action on screen, so this
                        guard only bounds the latch: the reason describes a card, and
                        once the Session has none there is nothing left to explain. */}
                    {pendingApproval !== null && answerNoticeShown && (
                      <div className="flex items-center gap-2">
                        <p
                          id={answerNoticeId}
                          // The first refusal is news; the latch that keeps every
                          // later approval of this Session disabled only restates it,
                          // so it is a status line rather than a second alert.
                          role={
                            approvals.answerError !== undefined
                              ? 'alert'
                              : 'status'
                          }
                          className="text-sm text-destructive"
                        >
                          {t(
                            approvals.respondForbidden
                              ? approvals.action?.kind === 'question'
                                ? 'managed.question.forbidden'
                                : 'managed.approval.forbidden'
                              : approvals.action?.kind === 'question'
                                ? 'managed.question.failed'
                                : 'managed.approval.failed',
                          )}
                        </p>
                        {approvals.respondForbidden && (
                          // The refusal came from the viewer's role row, which an
                          // operator can raise while the page stays open — unlike the
                          // load-error retry this renders without a `loadError`.
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={approvals.retry}
                          >
                            {t('managed.approval.retry')}
                          </Button>
                        )}
                      </div>
                    )}
                    <ManagedExternalReattachBanner
                      sessionId={sessionId}
                      recovery={
                        detail.summary?.sessionId === sessionId
                          ? recovery.value
                          : undefined
                      }
                      interactive={interactive}
                      onConfirmReattach={confirmExternalReattach}
                      onRefreshRecovery={recovery.refresh}
                      onReattachConfirmed={recovery.invalidateActions}
                      onReattachRejected={recovery.invalidateActions}
                      onSessionEnded={markExternalReattachSessionEnded}
                      onFocusFallback={focusAfterExternalReattach}
                      runningTurnKey={
                        active ? (summary?.activeTurnId ?? '') : undefined
                      }
                      className={`${shellStyles.footer} pb-2 max-sm:pb-0 [@media(max-height:520px)]:pb-0`}
                    />
                    <div className={home ? shellStyles.footer : undefined}>
                      <ManagedSessionProgress
                        events={detail.events}
                        summary={summary}
                        submitting={
                          busy &&
                          Boolean(pending) &&
                          pending?.sessionId === sessionId
                        }
                        loading={detail.loading}
                      />
                    </div>
                  </>
                }
                tableComposer={tableComposer}
                composerVisible={composerVisible}
                composerContainerRef={composerContainerRef}
                composerClassName={shellStyles.footer}
                composerKey={`${provider.storageKey}:${sessionId ?? 'new'}`}
                composerRef={composerRef}
                composerScopeKey={`managed:${provider.storageKey}:${sessionId ?? 'new'}`}
                composerStatus={
                  <>
                    {(sideQueries.automaticRecap ||
                      fileReferences.error ||
                      composerStatus.notice) && (
                      <div className="mb-2 flex flex-col gap-2">
                        <AutoRecapHint
                          recap={sideQueries.automaticRecap}
                          onDismiss={sideQueries.dismissAutomatic}
                        />
                        {fileReferences.error && (
                          <p role="alert" className="text-xs text-destructive">
                            {fileReferences.error}
                          </p>
                        )}
                        <ManagedComposerStatus notice={composerStatus.notice} />
                      </div>
                    )}
                    {userMessages.snapshot &&
                      (!(
                        sessionEnded ||
                        sessionTransitioningLifecycle ||
                        (summary?.lifecycleStatus !== undefined &&
                          summary.lifecycleStatus !== 'active')
                      ) ||
                        userMessages.snapshot.messages.length > 0) && (
                        <ManagedUserMessageQueue
                          key={sessionId}
                          snapshot={userMessages.snapshot}
                          command={userMessages.command}
                          active={active}
                          docked
                        />
                      )}
                  </>
                }
                commands={[
                  ...skills.commands,
                  ...compressCommand.commands,
                  ...(sideQueries.available('btw')
                    ? [
                        {
                          name: 'btw',
                          description:
                            language === 'zh-TW'
                              ? '私下繼續追問當前會話'
                              : language === 'zh-CN'
                                ? '私下继续追问当前会话'
                                : language === 'ru'
                                  ? 'Задать частный уточняющий вопрос'
                                  : language === 'ar'
                                    ? 'طرح سؤال متابعة خاص'
                                    : language === 'ja'
                                      ? '非公開のフォローアップ質問をする'
                                      : 'Ask a private follow-up',
                          source: 'builtin-command',
                          displayCategory: 'system' as const,
                        },
                      ]
                    : []),
                  ...(sideQueries.available('recap')
                    ? [
                        {
                          name: 'recap',
                          description:
                            language === 'zh-TW'
                              ? '回顧已完成的對話'
                              : language === 'zh-CN'
                                ? '回顾已完成的对话'
                                : language === 'ru'
                                  ? 'Обзор завершённого разговора'
                                  : language === 'ar'
                                    ? 'تلخيص المحادثة المكتملة'
                                    : language === 'ja'
                                      ? '完了した会話を要約する'
                                      : 'Recap the completed conversation',
                          source: 'builtin-command',
                          displayCategory: 'system' as const,
                        },
                      ]
                    : []),
                ]}
                workspaceFeaturesEnabled={false}
                visibleToolbarActions={
                  interactive
                    ? [
                        ...(summary?.capabilities.inputAttachments ||
                        referenceActions ||
                        summary?.planModeSupported ||
                        skills.supported
                          ? ['addMenu' as const]
                          : []),
                        ...(summary?.planModeSupported || summary?.planMode
                          ? ['plan' as const]
                          : []),
                        ...(summary?.approvalMode
                          ? ['approvalMode' as const]
                          : []),
                        ...(displayedModel ? ['model' as const] : []),
                        ...(sessionId ? ['contextUsage' as const] : []),
                      ]
                    : []
                }
                composerSubmitBlocked={pendingElsewhere}
                composerCancelEnabled={canCancelActiveTurn}
                onComposerSubmit={(value, images, files, commit, metadata) => {
                  void submit(value, commit, images, files, metadata);
                  return false;
                }}
                composerProps={{
                  sessionId: undefined,
                  isRunning:
                    Boolean(active || summary?.capabilities.canCancel) &&
                    (!hostSessionOnly ||
                      Boolean(
                        cancellationEnabled &&
                          summary?.capabilities.canCancel &&
                          summary.activeTurnId,
                      )),
                  cancelArmed,
                  disableLegacyHistoryFallback: true,
                  shellModeEnabled:
                    !pendingHere?.snapshots?.length &&
                    currentSummary?.capabilities.userShell === true &&
                    provider.runUserShell !== undefined,
                  oneShotShellMode: true,
                  onShellModeChange: setComposerShellMode,
                  onImageIngestionNotice: composerStatus.notify,
                  onInputTextChange: setText,
                  onAttachmentsChange: setHasComposerAttachments,
                  btwEnabled: sideQueries.available('btw'),
                  reservedSlashCommandNames: sessionId
                    ? ['btw', 'recap', 'compress']
                    : ['btw', 'recap'],
                  skills: skills.skills,
                  onSkillsOpenChange: skills.supported
                    ? skills.onOpenChange
                    : undefined,
                  skillsLoading: skills.loading,
                  skillsLoadError: skills.error,
                  skillsLoaded: skills.loaded,
                  assetSource:
                    !detail.loading && !pending && !active
                      ? assetSource
                      : undefined,
                  fileReferenceActions: referenceActions,
                  fileUploadTarget: fileReferences.uploadTarget,
                  managedFileMenu: true,
                  persistFileReferences: true,
                  // A capability revocation clears draft attachments. A running
                  // turn only changes delivery; submit checks queue eligibility.
                  attachmentsEnabled: attachmentCapability.current.enabled,
                  currentModel: displayedModel,
                  modelShortcutsKey: modelChange.options?.supported
                    ? modelShortcutsKey
                    : undefined,
                  modelPickerScope: {
                    sessionId,
                    workspaceId: sessionId
                      ? (sessionWorkspaceId ?? undefined)
                      : workspaceId,
                  },
                  availableModels: modelChange.options?.supported
                    ? sessionModelProps.availableModels
                    : displayedModel
                      ? [{ id: displayedModel, label: displayedModel }]
                      : [],
                  modelHealthById: healthByModelId,
                  onRefreshModelHealth: refreshModelHealth,
                  reasoning: sessionModelProps.reasoning,
                  onSelectReasoningEffort:
                    modelChange.supported &&
                    modelChange.options?.reasoningEffortSupported
                      ? (value) =>
                          !interactive ||
                          approvalChange.isBlocked() ||
                          compression.isBlocked()
                            ? false
                            : modelChange.submitReasoningEffort(
                                value,
                                sessionModelProps.activeModelId,
                              )
                      : undefined,
                  modelControlsDisabled:
                    !interactive ||
                    !modelChange.supported ||
                    !modelChange.options?.supported ||
                    modelChange.busy ||
                    approvalChange.busy ||
                    modelChange.blocked ||
                    approvalChange.blocked ||
                    compression.blocked,
                  onSelectModel: modelChange.supported
                    ? async (modelId) => {
                        if (
                          !interactive ||
                          approvalChange.isBlocked() ||
                          compression.isBlocked()
                        )
                          return false;
                        const success = await modelChange.submit(modelId);
                        if (success)
                          recordModelSwitch(modelShortcutsKey, modelId);
                        return success;
                      }
                    : undefined,
                  tokenCount: contextUsageKnown ? modelContext!.inputTokens : 0,
                  contextWindow: contextUsageKnown
                    ? modelContext!.contextWindowSize
                    : 0,
                  contextUsageKnown,
                  contextUsageAlwaysVisible: Boolean(sessionId),
                  contextUsageControls: interactive
                    ? compression.controls
                    : undefined,
                  onOpenContextUsage: diagnosticsAvailable
                    ? () => {
                        if (sessionId)
                          openRightPanel({ sessionId, kind: 'context' });
                      }
                    : undefined,
                  currentMode: summary?.approvalMode ?? '',
                  planMode: summary?.planMode === true,
                  planControlsDisabled:
                    !interactive ||
                    !approvalChange.supported ||
                    !approvalChange.options?.supported ||
                    approvalChange.optionsLoading ||
                    approvalChange.isBlocked() ||
                    compression.isBlocked() ||
                    busy ||
                    Boolean(active) ||
                    pendingActionsBlocked ||
                    Boolean(pending) ||
                    modelChange.isBlocked() ||
                    approvalChange.options.approvalRevision !==
                      (summary?.approvalRevision ?? 0),
                  onTogglePlan:
                    summary?.planModeSupported && summary.approvalMode
                      ? () => {
                          if (
                            !busy &&
                            !encoding.current &&
                            !active &&
                            !pendingActionsBlocked &&
                            !pendingRef.current &&
                            !modelChange.isBlocked() &&
                            !compression.isBlocked()
                          )
                            void approvalChange.submit(
                              summary.approvalMode!,
                              !summary.planMode,
                            );
                        }
                      : undefined,
                  availableModes:
                    approvalChange.options?.availableApprovalModes ??
                    (summary?.approvalMode ? [summary.approvalMode] : []),
                  approvalMenuAction: permissionRules.menuAction,
                  modeControlsDisabled:
                    !interactive ||
                    !approvalChange.supported ||
                    !approvalChange.options?.supported ||
                    approvalChange.optionsLoading ||
                    approvalChange.busy ||
                    approvalChange.blocked ||
                    compression.blocked ||
                    busy ||
                    ((Boolean(active) || pendingActionsBlocked) &&
                      !approvalChange.options.liveSupported) ||
                    summary?.phase === 'cancelling' ||
                    Boolean(pending) ||
                    modelChange.blocked ||
                    modelChange.busy ||
                    approvalChange.options.approvalRevision !==
                      (summary?.approvalRevision ?? 0),
                  onSelectMode: approvalChange.supported
                    ? (mode) => {
                        if (
                          !interactive ||
                          busy ||
                          encoding.current ||
                          pendingRef.current ||
                          ((active || pendingActionsBlocked) &&
                            !approvalChange.options?.liveSupported) ||
                          summary?.phase === 'cancelling' ||
                          modelChange.isBlocked() ||
                          compression.isBlocked()
                        )
                          return;
                        if (
                          mode === 'default' ||
                          mode === 'auto-edit' ||
                          mode === 'auto' ||
                          mode === 'yolo'
                        )
                          void approvalChange.submit(mode);
                      }
                    : undefined,
                  showChatWidthToggle: false,
                  isPreparing:
                    busy ||
                    fileReferences.busy ||
                    compression.blocked ||
                    modelChange.busy ||
                    approvalChange.busy,
                  dialogOpen:
                    !interactive ||
                    conversationSearchOpen ||
                    permissionRules.open,
                  disabled: composerDisabled,
                  placeholderText: t(
                    alignManagedChatWithHost
                      ? (() => {
                          // Resolve exactly like the ordinary composer in App:
                          // the host override map wins per state, otherwise the
                          // localized default for that state. The default keeps
                          // the queue-support gate: without the user-messages
                          // API a running turn submits a fresh prompt, so it
                          // must not promise queueing.
                          const input = {
                            isPreparingPrompt: busy || restoreBusy,
                            isStreaming: Boolean(active),
                          };
                          const custom =
                            composerPlaceholders?.[
                              getComposerPlaceholderState(input)
                            ];
                          return custom?.trim()
                            ? custom
                            : active && !userMessages.supported
                              ? t('managed.prompt')
                              : t(getComposerPlaceholderKey(input));
                        })()
                      : active && userMessages.supported
                        ? 'managed.queue.placeholder'
                        : 'managed.prompt',
                  ),
                }}
                composerFooter={
                  <div className="space-y-2 empty:hidden">
                    {interactive && compression.blocked && (
                      <div
                        className="flex items-center gap-2 text-xs text-muted-foreground"
                        role="status"
                      >
                        <span>
                          {t(
                            compression.errorCode === 'recovery_blocked'
                              ? 'managed.compression.recoveryBlocked'
                              : compression.busy
                                ? 'contextUsage.compressing'
                                : 'managed.compression.unconfirmed',
                          )}
                        </span>
                        {!compression.busy && (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={!provider.contextCompression}
                            onClick={() => void compression.confirm()}
                          >
                            {t('managed.compression.confirm')}
                          </Button>
                        )}
                      </div>
                    )}
                    {interactive &&
                      compression.errorCode &&
                      !compression.blocked && (
                        <p className="text-xs text-destructive" role="alert">
                          {t(
                            compression.errorCode === 'storage_unavailable'
                              ? 'managed.compression.storage'
                              : compression.errorCode ===
                                  'storage_update_failed'
                                ? 'managed.compression.storageUpdate'
                                : compression.errorCode ===
                                    'compaction_revision_conflict'
                                  ? 'managed.compression.conflict'
                                  : compression.errorCode ===
                                      'session_context_busy'
                                    ? 'managed.compression.busy'
                                    : 'contextUsage.compressFailed',
                          )}
                          {compression.errorDetail
                            ? ` (${compression.errorDetail})`
                            : ''}
                        </p>
                      )}
                    {interactive &&
                      (modelChange.busy ||
                        modelChange.optionsLoading ||
                        modelChange.optionsError) && (
                        <div
                          className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground"
                          role="status"
                        >
                          <span>
                            {t(
                              modelChange.busy
                                ? 'managed.model.changing'
                                : modelChange.optionsLoading
                                  ? 'managed.model.loading'
                                  : 'managed.model.optionsError',
                            )}
                          </span>
                          {modelChange.optionsError && !modelChange.blocked && (
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              onClick={modelChange.reloadOptions}
                            >
                              {t('managed.model.reload')}
                            </Button>
                          )}
                        </div>
                      )}
                    {interactive && modelChange.errorCode && (
                      <p className="text-xs text-destructive" role="alert">
                        {t(
                          modelChange.errorCode === 'model_selection_conflict'
                            ? 'managed.model.conflict'
                            : ['turn_active', 'session_context_busy'].includes(
                                  modelChange.errorCode,
                                )
                              ? 'managed.model.busy'
                              : 'managed.model.failed',
                        )}
                      </p>
                    )}
                    {interactive &&
                      (approvalChange.busy ||
                        approvalChange.blocked ||
                        approvalChange.optionsLoading ||
                        approvalChange.optionsError) && (
                        <div
                          className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground"
                          role="status"
                        >
                          <span>
                            {t(
                              approvalChange.busy
                                ? 'managed.approvalChange.changing'
                                : approvalChange.blocked
                                  ? 'managed.approvalChange.unconfirmed'
                                  : approvalChange.optionsLoading
                                    ? 'managed.approvalChange.loading'
                                    : 'managed.approvalChange.optionsError',
                            )}
                          </span>
                          {approvalChange.pending && (
                            <span>{approvalChange.pending.approvalMode}</span>
                          )}
                          {approvalChange.blocked && (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              disabled={
                                approvalChange.busy || !provider.approvalChange
                              }
                              onClick={() => void approvalChange.confirm()}
                            >
                              {t('managed.approvalChange.confirm')}
                            </Button>
                          )}
                          {approvalChange.optionsError &&
                            !approvalChange.blocked && (
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                onClick={approvalChange.reloadOptions}
                              >
                                {t('managed.approvalChange.reload')}
                              </Button>
                            )}
                        </div>
                      )}
                    {interactive &&
                      approvalChange.errorCode &&
                      approvalChange.errorCode !== 'unconfirmed' && (
                        <p className="text-xs text-destructive" role="alert">
                          {t(
                            approvalChange.errorCode === 'storage_unavailable'
                              ? 'managed.approvalChange.storage'
                              : approvalChange.errorCode ===
                                  'approval_selection_conflict'
                                ? 'managed.approvalChange.conflict'
                                : [
                                      'turn_active',
                                      'session_context_busy',
                                    ].includes(approvalChange.errorCode)
                                  ? 'managed.approvalChange.busy'
                                  : 'managed.approvalChange.failed',
                          )}
                        </p>
                      )}
                    {CustomComposerFooter && (
                      <CustomComposerFooter
                        disabled={composerDisabled}
                        isRunning={Boolean(active)}
                        currentMode={summary?.approvalMode ?? 'default'}
                        currentModel={displayedModel ?? ''}
                        sessionName={summary?.title}
                      />
                    )}
                    {!CustomComposerFooter &&
                      !alignManagedChatWithHost &&
                      displayedModel &&
                      !modelChange.supported && (
                        <p
                          className={`text-xs text-muted-foreground ${pageStyles.composerFixedHint}`}
                        >
                          {t('managed.modelFixed')}
                        </p>
                      )}
                    {!CustomComposerFooter &&
                      !alignManagedChatWithHost &&
                      summary?.approvalMode &&
                      !approvalChange.supported && (
                        <p
                          className={`text-xs text-muted-foreground ${pageStyles.composerFixedHint}`}
                        >
                          {t('managed.approvalFixed')}
                        </p>
                      )}
                    {!isTouchComposer &&
                      (Boolean(text.trim()) || hasComposerAttachments) &&
                      cancelButton && (
                        <div className="flex items-center justify-end gap-2">
                          {cancelButton}
                        </div>
                      )}
                  </div>
                }
                footerTrailing={
                  diagnosticsAvailable && currentSummary ? (
                    <ComposerUsageStats
                      key={`${provider.storageKey}:${clientId}`}
                      sessionId={currentSummary.sessionId}
                      loadStats={loadManagedUsageStats}
                      refreshSignal={`${currentSummary.compactionRevision}:${modelContext?.observedAt ?? ''}:${currentSummary.activeTurnId ?? ''}:${currentSummary.phase}`}
                      currentModel={
                        selectedModel ?? modelContext?.modelId ?? undefined
                      }
                      running={isManagedSessionRunning(currentSummary.phase)}
                      active={interactive}
                      onOpen={() =>
                        openRightPanel({
                          sessionId: currentSummary.sessionId,
                          kind: 'usage',
                        })
                      }
                    />
                  ) : undefined
                }
              />
            </ToolDetailsContext.Provider>
          )}
          {!composerVisible && !pendingActionsBlocked && cancelButton && (
            <div className="flex shrink-0 justify-end">{cancelButton}</div>
          )}
          {interactive &&
            artifactLibraryWorkspace &&
            provider.workspaceArtifacts &&
            provider.toolResults && (
              <ManagedArtifactLibraryPage
                key={`${provider.storageKey}:${artifactLibraryWorkspace.workspaceId}`}
                library={provider.workspaceArtifacts}
                reader={provider.toolResults}
                workspaceId={artifactLibraryWorkspace.workspaceId}
                workspaceLabel={artifactLibraryWorkspace.label}
                clientId={clientId}
                sessions={lifecycleSummaries}
                onClose={() => setArtifactLibraryWorkspace(undefined)}
              />
            )}
          {permissionRules.dialog}
          <ManagedGitHubPrsDialogs
            controller={githubPrs}
            restoreFocusRef={
              gateway && !sidebarOpen ? sidebarTrigger : undefined
            }
            sessions={lifecycleSummaries}
            onOpenSession={openSession}
          />
        </section>
        {deliverablePanel &&
          (deliverablePanelDocked ? (
            deliverablePanel
          ) : (
            <Drawer
              open={interactive}
              direction={
                languageDirection(language) === 'rtl' ? 'left' : 'right'
              }
              shouldScaleBackground={false}
              onOpenChange={(open) => {
                if (!open) setDeliverablePanelState(undefined);
              }}
            >
              <DrawerContent
                overlayProps={{ className: 'bg-black/35 backdrop-blur-[1px]' }}
                className={RIGHT_PANEL_DRAWER_WIDTH_CLASSES}
                onEscapeKeyDown={(event) => {
                  if (event.isComposing || event.keyCode === 229) {
                    event.preventDefault();
                  }
                }}
              >
                <DrawerTitle className="sr-only">
                  {t('environment.artifacts')}
                </DrawerTitle>
                <div className="flex min-h-0 flex-1">{deliverablePanel}</div>
              </DrawerContent>
            </Drawer>
          ))}
        {interactive && taskPanelOpen && sessionId && environmentAvailable && (
          <ManagedTaskPanel
            workerEnvironment={workerEnvironment}
            tasksAvailable={tasksAvailable}
            key={JSON.stringify([
              provider.storageKey,
              clientId,
              activeManagedWorkspaceId,
              sessionId,
            ])}
            targetProvider={
              hostSessionOnly || !tasksEnabled || listError
                ? undefined
                : provider
            }
            catalogRevision={listRevision}
            wide={wideTasks}
            tasks={tasks}
            waitingSessions={childApprovalSessions}
            onOpenChild={(child) =>
              setChildView({
                provider,
                clientId,
                root: sessionId,
                child,
                trigger: getShadowAwareActiveElement(pageRef.current),
              })
            }
            onOpenTarget={openSession}
            cancel={taskCancel}
            canCancel={tasksEnabled && !!provider.tasks?.cancel}
            reader={
              summary?.capabilities.artifacts === true
                ? provider.toolResults
                : undefined
            }
            clientId={clientId}
            sessionId={sessionId}
            onClose={() => setTaskPanelSession(undefined)}
            restoreFocus={() => {
              const trigger =
                tasksAvailable || workerEnvironment
                  ? pageRef.current?.querySelector<HTMLElement>(
                      '[data-web-shell-environment-menu], [data-web-shell-environment-toggle]',
                    )
                  : undefined;
              if (trigger?.isConnected) trigger.focus();
              else (sessionsNavRef.current ?? pageRef.current)?.focus();
            }}
          />
        )}
        {outputPanelVisible &&
          outputTarget &&
          sessionId &&
          (!summary || rightPanelAvailable) &&
          hasAnyRightPanelSurface && (
            <ManagedRightPanel
              key={sessionId}
              tableComposer={
                tableComposer &&
                composerVisible &&
                !pendingApproval &&
                !pendingElsewhere &&
                chatController.phase !== 'submitting' &&
                chatController.transcriptState === 'ready'
                  ? {
                      ...tableComposer,
                      reveal: () => {
                        if (!canDockRightPanel || rightPanelFloating)
                          closeRightPanelForLocate();
                        else setRightPanelFullscreen(false);
                      },
                    }
                  : undefined
              }
              reader={
                panelCapabilities
                  ? panelCapabilities.artifacts
                    ? provider.toolResults
                    : undefined
                  : provider.toolResults
              }
              provider={provider}
              files={panelFiles}
              capabilities={panelCapabilities}
              messages={messages}
              transcriptState={chatController.transcriptState}
              running={Boolean(active)}
              sessionId={sessionId}
              clientId={clientId}
              currentModel={selectedModel ?? modelContext?.modelId ?? undefined}
              compression={compression.controls}
              contextRevision={contextUsageRevision}
              trajectoryNavigation={trajectoryNavigation}
              initialItemId={outputTarget.itemId}
              openRequestId={outputTarget.requestId}
              initialKind={outputTarget.kind}
              onOpenResult={(itemId) =>
                setOutputTarget({
                  sessionId,
                  itemId,
                  requestId: ++outputRequestSeq.current,
                })
              }
              onClose={() => setOutputTarget(undefined)}
              floating={rightPanelFloating}
              interactive={interactive}
              persistSessionState
              layout={rightPanelLayout}
              terminalId={terminalId}
              ensureTerminalId={ensureTerminalId}
              onTerminalReleased={clearTerminalId}
              restoreFocus={restoreOutputFocus}
              buildTraceUrl={buildTraceUrl}
              onOpenChanges={
                interactive && git.conversationChanges
                  ? workersNav.leave(git.conversationChanges.open)
                  : undefined
              }
            />
          )}
        {provider.sideQueries && (
          <ManagedSideQueryPanel
            sideQueries={sideQueries}
            interactive={interactive}
          />
        )}
        {diagnosticsAvailable &&
          provider.diagnostics &&
          currentSummary &&
          diagnosticsOwner?.provider === provider &&
          diagnosticsOwner.clientId === clientId &&
          diagnosticsOwner.sessionId === sessionId && (
            <ManagedDiagnosticsPanel
              key={`${provider.storageKey}:${clientId}:${sessionId}`}
              provider={provider.diagnostics}
              sessionId={diagnosticsOwner.sessionId}
              clientId={clientId}
              running={isManagedSessionRunning(currentSummary.phase)}
              revision={`${currentSummary.compactionRevision}:${currentSummary.modelSelection?.revision}:${currentSummary.workspace?.contextRevision}:${currentSummary.phase}:${currentSummary.activeTurnId}`}
              initialTab={diagnosticsOwner.initialTab}
              onClose={() => setDiagnosticsOwner(undefined)}
              restoreFocus={() =>
                (diagnosticsOwner.trigger?.isConnected
                  ? diagnosticsOwner.trigger
                  : headerActionsTriggerRef.current
                )?.focus()
              }
              onOpenChild={(child) => {
                setDiagnosticsOwner(undefined);
                setChildView({
                  provider,
                  clientId,
                  root: diagnosticsOwner.sessionId,
                  child,
                  trigger: diagnosticsOwner.trigger?.isConnected
                    ? diagnosticsOwner.trigger
                    : headerActionsTriggerRef.current,
                });
              }}
            />
          )}
        {childView &&
          childView.provider === provider &&
          childView.clientId === clientId &&
          childView.root === sessionId && (
            <ManagedChildSessionView
              key={`${provider.storageKey}:${sessionId}:${childView.child}`}
              provider={provider}
              clientId={clientId}
              sessionId={childView.child}
              onClose={() => setChildView(undefined)}
              restoreFocus={() => {
                if (
                  childView.trigger instanceof HTMLElement &&
                  childView.trigger.isConnected
                )
                  childView.trigger.focus();
                else
                  pageRef.current
                    ?.querySelector<HTMLElement>(
                      '[data-web-shell-environment-menu], [data-web-shell-environment-toggle]',
                    )
                    ?.focus();
              }}
            />
          )}
      </div>
    </div>
  );
  return gateway ? (
    <ManagedStandaloneSidebar
      mobileTriggerRef={sidebarTrigger}
      listScrollRef={standaloneListScrollRef}
      navigation={navigation}
      primaryNavigation={
        <ManagedGatewayNavigation
          workersEntry={workersNav.entry}
          provider={provider}
          clientId={clientId}
          sessionId={sessionId}
          workspace={summary?.workspace}
          workspaceLabels={workspaceLabelMap}
          openPullRequests={githubPrs.openWorkspace}
          onHome={() => goHome()}
          onSessions={() => {
            workersNav.close();
            setTitleQuery(undefined);
            setArchiveState('unarchived');
            sessionsNavRef.current?.focus({ preventScroll: true });
            sessionsNavRef.current?.scrollIntoView?.({ block: 'start' });
          }}
          onCloseSidebar={workersNav.leave(() => setSidebarOpen(false))}
          onOpenSession={openSession}
          onFocusInboxItem={approvals.focusInboxAction}
          onOpenArtifactLibrary={
            canOpenLibrary ? setArtifactLibraryWorkspace : undefined
          }
        />
      }
      busy={busy}
      onNew={newSession}
      onRefresh={refresh}
      query={titleQuery}
      onSearch={
        provider.titleSearch || supportsContentSearch
          ? setTitleQuery
          : undefined
      }
      loading={listLoading}
      open={sidebarOpen}
      onOpenChange={setSidebarOpen}
      statusContext={
        provider.status
          ? { provider, clientId, onSelectSession: openSession }
          : undefined
      }
      searchSessions={sessions}
      unfilteredSessions={unfilteredSessions}
      settledSearchQuery={settledListQuery}
      searchMatches={searchState.matches}
      searchTruncated={searchState.truncated}
      contentSearch={Boolean(provider.contentSearch || supportsContentSearch)}
      workspaceLabelMap={workspaceLabelMap}
      workspaceSearchLabels={workspaceSearchLabels}
      archiveState={provider.lifecycle ? archiveState : undefined}
      onArchiveStateChange={provider.lifecycle ? setArchiveState : undefined}
      searchError={listError}
      onRetrySearch={retrySearch}
      onSelectSession={openSession}
    >
      {page}
      {workersNav.page}
    </ManagedStandaloneSidebar>
  ) : (
    page
  );
}
