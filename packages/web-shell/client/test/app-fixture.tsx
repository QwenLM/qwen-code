import { afterEach, beforeEach, expect, vi } from 'vitest';
import { StrictMode, act, useEffect, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { DAEMON_APPROVAL_MODES } from '../test/sidebarHarness';

import type {
  ContextUsageControls,
  RegisterContextUsageControls,
} from '../hooks/useContextUsageControls';
import type { DaemonProductSessionContext } from '../daemon/session/types';
import { TurnNotificationNavigationContext } from '../daemon/session/turn-notification-context';

import {
  type DaemonInputAnnotation,
  type DaemonSessionBtwStreamEvent,
  type DaemonSessionArtifact,
  type DaemonSessionClient,
  type DaemonSessionSummary,
  type DaemonSessionContextStatus,
  type DaemonSessionContextUsageStatus,
  type DaemonSessionMonitorTaskStatus,
  type DaemonSessionShellTaskStatus,
  type DaemonBrand,
  type DaemonSessionTaskStatus,
  type DaemonSessionTaskWithWorkflowStatus,
  type DaemonSessionWorkflowTaskStatus,
  type DaemonSettingDescriptor,
  type DaemonSkillToggleMutation,
  type DaemonWorkspaceGitStatus,
  type DaemonWorkspaceVoiceStatus,
  type DaemonWorkspaceProviderStatus,
  type DaemonWorkspaceProvidersStatus,
  type GoalSnapshotV2,
  type SessionSource,
  type SessionSourcesResult,
} from '@qwen-code/sdk/daemon';

import type { ArtifactPanel } from '../components/artifacts/ArtifactPanel';
import type { RestoredPromptLinkAttribution } from '../utils/prompt-link-restore';
import type { WebShellSettingsOptions } from '../settings';
import type { WebShellModelManagementOptions } from '../modelManagement';
import type { WebShellModelPickerOptions } from '../model-picker';

import type {
  TurnOutputFileChange,
  TurnOutputOpenRequest,
} from '../components/artifacts/TurnOutputs';
import type {
  VoiceStatusRevision,
  VoiceWorkspaceTarget,
} from '../voice/voice-workspace-target';
import type {
  WebShellArtifactCustomization,
  WebShellAssistantFeedbackOptions,
} from '../customization';

import { StandaloneContext } from '../config/standalone';
import { DaemonAvailabilityContext } from '../daemon/availability-context.js';

import type { offlineDaemon } from '../daemon/availability.test-fixtures.js';
import { WebShellNavigationBoundary } from '../navigation';

import type { ManagedAgentProvider } from '../components/managed/managed-agent-provider';
import type {
  WorkspaceSelectorMenuItems,
  WorkspaceSelectorOption,
} from '../components/WorkspaceSelector';
import type { ComposerIntegrations } from '../components/composer/composer-integrations';

import type { DaemonStatusCardRenderers } from '../components/messages/daemon-status-cards-context';

const notificationScrollToBottom = vi.hoisted(() => vi.fn());
const messageListScrollToMessage = vi.hoisted(() =>
  vi.fn((_messageId: string, _callId?: string) => true),
);
const approvalModesProbe = vi.hoisted(() => ({
  cwd: undefined as string | undefined,
  setting: undefined as unknown,
}));
vi.mock('../hooks/useApprovalModes', async () => {
  const { resolveApprovalModes } = await import('../utils/planMode');
  const { useMemo } = await import('react');
  return {
    useApprovalModes: (
      cwd: string | undefined,
      allowed: readonly string[] | undefined,
    ) => {
      approvalModesProbe.cwd = cwd;
      // Identity-stable like the real hook's memo, so a fresh-but-equal host
      // array only churns the result when App drops its stabilization.
      const setting = approvalModesProbe.setting;
      return useMemo(
        () => resolveApprovalModes(allowed ?? (cwd ? setting : undefined)),
        [allowed, cwd, setting],
      );
    },
  };
});

const editorAddTags = vi.hoisted(() => vi.fn());
const editorCarryDraft = vi.hoisted(() => vi.fn(async () => {}));

vi.mock('../components/managed/ManagedSessionsPage', async () => {
  const React = await import('react');
  const { createPortal } = await import('react-dom');
  const { ModelHealthEnabledContext } = await import(
    '../ModelHealthEnabledContext'
  );
  return {
    ManagedSessionsPage: (props: {
      sessionId?: string;
      onSelectSession: (id: string | undefined, workspaceId?: string) => void;
      onOpenSession?: (id: string, workspaceId?: string) => void;
      onOpenExtensions?: () => void;
      workspaceId?: string;
      onSelectWorkspace?: (workspaceId: string) => void;
      daemonWorkspaces?: WorkspaceSelectorOption[];
      onSelectDaemonWorkspace?: (workspace: WorkspaceSelectorOption) => void;
      onWorkspacesChange?: (
        workspaces: {
          workspaceId: string;
          displayName: string;
          state: string;
          canCreateSession: boolean;
        }[],
      ) => void;
      onSessionWorkspaceChange?: (workspaceId: string | null) => void;
      navigationActive?: boolean;
      navigationSearch?: string;
      navigationTarget?: HTMLElement | null;
      archivedNavigationTarget?: HTMLElement | null;
      interactive?: boolean;
      enableDeploymentUpgrade?: boolean;
      creationSkills?: { workspaceCwd: string };
      workspaceCreationOpen?: boolean;
      onWorkspaceCreationOpenChange?: (open: boolean) => void;
      onOpenLocalWorkspace?: () => void;
      onWorkspaceCreated?: (workspaceId: string) => void;
      onSidebarSnapshotChange?: (snapshot: {
        workspaces: unknown[];
        canCreateWorkspace?: boolean;
      }) => void;
    }) => {
      testState.onSidebarSnapshotChange = props.onSidebarSnapshotChange;
      const [draft, setDraft] = React.useState('');
      const modelHealthEnabled = React.useContext(ModelHealthEnabledContext);
      return (
        <section
          data-testid="managed-conversation"
          data-session={props.sessionId ?? 'new'}
          data-model-health-enabled={String(modelHealthEnabled)}
          data-navigation-target={String(props.navigationTarget)}
          data-interactive={props.interactive}
          data-enable-upgrade={String(props.enableDeploymentUpgrade)}
          data-skills-workspace={props.creationSkills?.workspaceCwd}
          data-workspace={props.workspaceId}
          data-search={props.navigationSearch}
          data-workspace-creation-open={Boolean(props.workspaceCreationOpen)}
        >
          <input
            aria-label="Managed draft"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
          />
          {props.daemonWorkspaces?.map((workspace) => (
            <button
              key={workspace.id}
              onClick={() => props.onSelectDaemonWorkspace?.(workspace)}
            >
              Choose daemon {workspace.label}
            </button>
          ))}
          <button
            onClick={() =>
              props.onWorkspacesChange?.([
                {
                  workspaceId: 'managed-target',
                  displayName: 'Managed Project',
                  state: 'active',
                  canCreateSession: true,
                },
                {
                  workspaceId: 'blocked-target',
                  displayName: 'Blocked Project',
                  state: 'active',
                  canCreateSession: false,
                },
              ])
            }
          >
            Discover Managed workspaces
          </button>
          <button onClick={() => props.onWorkspaceCreationOpenChange?.(false)}>
            Close workspace creation
          </button>
          <button
            onClick={() => {
              props.onWorkspaceCreationOpenChange?.(false);
              props.onOpenLocalWorkspace?.();
            }}
          >
            Select Local workspace creation
          </button>
          <button
            onClick={() => {
              props.onWorkspaceCreated?.('created-workspace');
              props.onWorkspaceCreationOpenChange?.(false);
            }}
          >
            Complete Managed workspace creation
          </button>
          <button
            onClick={() =>
              props.onSessionWorkspaceChange?.('resolved-workspace')
            }
          >
            Resolve Managed workspace
          </button>
          {props.onOpenExtensions && (
            <button onClick={props.onOpenExtensions}>Managed extensions</button>
          )}
          <button onClick={() => props.onSessionWorkspaceChange?.(null)}>
            Resolve unbound Managed workspace
          </button>
          <button onClick={() => props.onSelectSession(props.sessionId)}>
            Complete Managed submission
          </button>
          <button
            onClick={() =>
              props.sessionId && props.onOpenSession?.(props.sessionId)
            }
          >
            Reopen selected Managed session
          </button>
          <button
            data-testid="complete-managed-creation"
            onClick={() =>
              props.onSelectSession('managed-created', 'created-workspace')
            }
          >
            Complete Managed creation
          </button>
          {props.navigationTarget &&
            createPortal(
              <nav aria-label="Managed sessions">
                <button
                  onClick={() =>
                    (props.onOpenSession ?? props.onSelectSession)(
                      'managed-history',
                      'managed-workspace',
                    )
                  }
                >
                  Managed history
                </button>
                <button
                  onClick={() => props.onSelectWorkspace?.('managed-workspace')}
                >
                  New Managed workspace task
                </button>
              </nav>,
              props.navigationTarget,
            )}
          {props.archivedNavigationTarget &&
            createPortal(
              <nav aria-label="Managed archived sessions">
                <button>Archived managed sessions</button>
              </nav>,
              props.archivedNavigationTarget,
            )}
        </section>
      );
    },
  };
});

type McpAppMessageHost = Parameters<
  typeof import('../hooks/useMcpAppMessages').useMcpAppMessages
>[0];
const mcpAppMessageHost = vi.hoisted(() => ({
  current: undefined as McpAppMessageHost | undefined,
}));
vi.mock('../hooks/useMcpAppMessages', () => ({
  useMcpAppMessages: (host: McpAppMessageHost) => {
    mcpAppMessageHost.current = host;
    return { context: undefined, review: null };
  },
}));

type StreamingState = 'idle' | 'responding';

type MockConnection = {
  status: 'connected' | 'connecting' | 'disconnected' | 'error';
  sessionId: string | undefined;
  retainedWorktree?: { sessionId: string; workspaceCwd: string };
  runtimeStopped?: boolean;
  context?: DaemonSessionContextStatus;
  clientId: string;
  displayName: string | undefined;
  titleSource?: 'manual' | 'auto';
  workspaceCwd: string;
  currentModel: string | undefined;
  providers?: DaemonWorkspaceProvidersStatus;
  currentMode: string | undefined;
  planExecutionMode?: string;
  models: Array<{
    id: string;
    label?: string;
    baseModelId?: string;
    disabled?: boolean;
    reasoningPreview?: {
      enabled: boolean;
      effort: string;
      efforts: string[];
      defaultEffort: string;
      canDisable?: boolean;
    };
  }>;
  commands: unknown[];
  skills: string[] | undefined;
  supportedCommands?: { workflowsEnabled?: boolean };
  capabilities: { qwenCodeVersion: string; features: string[] };
  loadingTranscript: boolean;
  catchingUp: boolean;
  restoredArtifacts?: DaemonSessionArtifact[];
  restoredArtifactsSessionId?: string;
  artifactCountHint?: number;
  artifactCountHintSessionId?: string;
  error?: string;
  errorStatus?: number;
  missingSession?: boolean;
  sessionContext?:
    | { kind: 'workspace'; cwd: string }
    | { kind: 'standalone' }
    | { kind: 'live' };
  gitBranch?: string;
  gitStatus?: DaemonWorkspaceGitStatus;
  voiceTarget?: VoiceWorkspaceTarget;
  voiceStatusRevision?: VoiceStatusRevision;
  backgroundTurn?: {
    turnId: string;
    taskId: string;
    kind: 'agent' | 'monitor' | 'shell' | 'workflow' | 'peer';
    startedAt: number;
    label?: string;
  };
  goalState?: GoalSnapshotV2;
  standaloneSession?: {
    creationRecovery?: {
      state: 'creating';
      sessionId: string;
    };
    errorCode?: 'working_directory_missing';
  };
};

function activeGoalSnapshot(
  objective = 'ship it',
  revision = 1,
): GoalSnapshotV2 {
  return {
    v: 2,
    activity: 'idle',
    goal: {
      goalId: 'goal-1',
      revision,
      objective,
      status: 'active',
      evidenceCursor: { recordId: null },
      turnCount: 2,
      activeTimeMs: 1_000,
      createdAt: 123,
      updatedAt: 456,
    },
  };
}

type ChatEditorTestProps = {
  continueAction?: { label: string; pending: boolean; onClick: () => void };
  slashArgumentCompleter?: import('../completions/slashCompletion').SlashArgumentCompleter;
  onDraftReplaced?: () => void;
  btwEnabled?: boolean;
  contextChipPlacement?: 'toolbar' | 'below' | 'header' | 'external';
  mobileControlsRow?: boolean;
  liveVoicePortalContainer?: HTMLElement | null;
  collapsedVoice?: import('../components/composer/CollapsedComposerBar').CollapsedComposerVoiceBridge;
  composerIntegrations?: ComposerIntegrations;
  onSkillsOpenChange?: (open: boolean) => void;
  skillsLoading?: boolean;
  skillsLoadError?: boolean;
  skillsLoaded?: boolean;
  currentMode?: string;
  availableModes?: readonly string[];
  onCycleMode?: () => void;
  planMode?: boolean;
  modeControlsDisabled?: boolean;
  onTogglePlan?: () => void;
  onSelectMode?: (mode: string) => void;
  onSubmit: (
    text: string,
    images?: { data: string; media_type: string }[],
    files?: { name: string; media_type: string; text: string }[],
    commitAccepted?: () => void,
    metadata?: {
      inputAnnotations?: DaemonInputAnnotation[];
      isCurrentDraft?: (options?: {
        allowSessionAssignment?: boolean;
      }) => boolean;
      shellMode?: boolean;
      continuationCommand?: { text: string; referenceId: string };
    },
  ) => boolean | void;
  onCancel?: () => void;
  onAttachmentPreview?: (file: {
    name: string;
    attachmentId?: string;
    mimeType?: string;
    text?: string;
  }) => void;
  onInputTextChange?: (text: string) => void;
  onPromptLinkFillMarkers?: (
    markers: readonly { token: string; active: boolean }[],
  ) => void;
  onAttachmentsChange?: (hasAttachments: boolean) => void;
  onCollapseComposer?: () => void;
  onStartNewSessionSuggestion?: () => void;
  addMenuScopeKey?: string;
  newSessionSuggestion?: { isVisible: boolean; classifiedInput: string } | null;
  skills?: Array<{ name: string; description: string }>;
  commands?: Array<{ name: string }>;
  isPreparing?: boolean;
  cancelArmed?: boolean;
  disabled?: boolean;
  submitDisabled?: boolean;
  dialogOpen?: boolean;
  onToggleShortcuts?: () => void;
  reasoning?: {
    enabled: boolean;
    effort: string;
    efforts: string[];
    defaultEffort: string;
    canDisable?: boolean;
  };
  onSelectModel?: (modelId: string) => void;
  currentModel?: string;
  availableModels?: Array<{ id: string; label: string }>;
  modelPolicyHint?: string;
  onConnectModel?: () => void;
  onSelectReasoningEffort?: (value: string) => Promise<void> | void;
  voiceTarget?: VoiceWorkspaceTarget;
  voiceStatusRevision?: VoiceStatusRevision;
  placeholderText?: string;
  sessionName?: string;
  workspaces?: Array<{
    id: string;
    cwd: string;
    label: string;
    primary: boolean;
    trusted: boolean;
  }>;
  atWorkspaceCwd?: string;
  modelPickerScope?: {
    sessionId?: string;
    workspaceId?: string;
    workspaceCwd?: string;
    daemonBaseUrl?: string;
  };
  composerScopeKey?: string;
  workspaceFeaturesEnabled?: boolean;
  attachmentsEnabled?: boolean;
  selectedWorkspaceCwd?: string;
  workspaceMenuItems?: WorkspaceSelectorMenuItems;
  onSelectWorkspace?: (cwd: string | undefined) => void;
  standaloneTargetSupported?: boolean;
  selectedStandaloneTarget?: boolean;
  onSelectStandaloneTarget?: () => void;
  onCreateScratchWorkspace?: () => void;
  onOpenExistingWorkspace?: () => void;
  scratchWorkspaceSupported?: boolean;
  existingFolderWorkspaceSupported?: boolean;
  gitModeIntent?: { mode: string; name?: string; slug?: string };
  onGitModeIntentChange?: (intent: {
    mode: string;
    name?: string;
    slug?: string;
  }) => void;
  activeContextMenu?: 'workspace' | 'git' | 'branch' | null;
  onActiveContextMenuChange?: (
    next:
      | ('workspace' | 'git' | 'branch' | null)
      | ((
          current: 'workspace' | 'git' | 'branch' | null,
        ) => 'workspace' | 'git' | 'branch' | null),
  ) => void;
  gitModeDraft?: {
    selectedMode: 'current' | 'branch' | 'worktree';
    branchName: string;
  };
  onGitModeDraftChange?: (
    update: (current: {
      selectedMode: 'current' | 'branch' | 'worktree';
      branchName: string;
    }) => {
      selectedMode: 'current' | 'branch' | 'worktree';
      branchName: string;
    },
  ) => void;
  gitBranch?: string;
  gitStatus?: DaemonWorkspaceGitStatus;
  gitWorktree?: boolean;
  gitCwd?: string;
  onCreateWorktreeBranch?: (name: string) => Promise<void>;
  onHandoff?: (to: 'local' | 'worktree') => Promise<void>;
  onOpenGitDiff?: () => void;
  visibleToolbarActions?: string[];
  tokenCount?: number;
  contextWindow?: number;
  onShowContextUsage?: () => void;
  onOpenContextUsage?: () => void;
  contextUsageControls?: ContextUsageControls;
  onChatWidthModeChange?: (mode: '1000' | 'wide') => void;
};

type MockComposerHandle = {
  clear: () => void;
  carryDraftToWorkspace: (nextScopeKey: string | undefined) => Promise<void>;
  addTags: (tags: unknown, options?: unknown) => void;
  hasAttachments: () => boolean;
  hasInput: () => boolean;
  insertText: (text: string) => void;
  selectFollowupChip: (text: string, commitAccepted: () => void) => boolean;
  getText: () => string;
  setText: (
    text: string,
    options?: { isolateHistory?: boolean; fillToken?: string },
  ) => void;
  isShellMode: () => boolean;
  editShellCommand: (command: string) => void;
  saveCurrentDraftToHistory: () => void;
  restoreImages: (
    images: readonly { data: string; media_type: string }[],
  ) => void;
  restoreFiles: (
    files: readonly { name: string; media_type: string; text: string }[],
  ) => void;
  restoreInputAnnotations: (
    inputAnnotations: readonly DaemonInputAnnotation[],
  ) => void;
  retainDraftDuringSessionCreation: <T>(
    operation: (onSessionAllocated: (sessionId: string) => void) => Promise<T>,
  ) => Promise<T>;
  submit: (input?: { text?: string }) => void;
  focus: () => void;
};

type AddWorkspaceDialogTestProps = {
  executionMode?: 'daemon' | 'managed';
  onExecutionModeChange?: (mode: 'daemon' | 'managed') => void;
  onClose: () => void;
  onAdd: (cwd: string, persist: boolean, displayName?: string) => Promise<void>;
  onSuggest?: (prefix: string) => Promise<unknown>;
  onPick?: () => Promise<string | undefined>;
  browseDirectories?: boolean;
  initialPath?: string;
  locations?: Array<{ origin: string; label: string; remote: boolean }>;
  selectedLocation?: string;
  onLocationChange?: (origin: string) => boolean | void;
  displayNameEnabled?: boolean;
  persistenceSupported?: boolean;
};

function voiceSetting(effective: string): DaemonSettingDescriptor {
  return {
    key: 'voiceModel',
    type: 'string',
    label: 'Voice model',
    category: 'model',
    requiresRestart: false,
    default: '',
    values: { effective, workspace: effective },
  };
}

function voiceWorkspaceStatus(
  workspaceCwd: string,
): DaemonWorkspaceVoiceStatus {
  return {
    v: 1,
    workspaceCwd,
    enabled: true,
    mode: 'hold',
    language: 'auto',
    voiceModel: null,
    availableVoiceModels: [
      { id: 'qwen3-asr-flash', transport: 'qwen-asr-chat' },
    ],
  };
}

function sessionWorkflowSetting(): DaemonSettingDescriptor {
  return {
    key: 'experimental.sessionWorkflow',
    type: 'boolean',
    label: 'Session Workflow Plan & Review',
    category: 'Experimental',
    requiresRestart: false,
    default: false,
    values: { effective: true },
  };
}

function goalStagesSetting(): DaemonSettingDescriptor {
  return {
    key: 'experimental.goalStages',
    type: 'boolean',
    label: 'Goal Stages Workflow',
    category: 'Experimental',
    requiresRestart: true,
    default: false,
    values: { effective: true },
  };
}

const {
  mockCollectSystemInfo,
  mockConnection,
  mockPaneSessionActions,
  mockSessionActions,
  paneContextFixture,
  mockWorkspace,
  mockWorkspaceActions,
  mockMcp,
  mockStore,
  mockFollowup,
  testState,
  rawEnqueuePrompt,
  queuedTexts,
  editLastQueuedPrompt,
  clearQueuedPrompts,
  editorClear,
  editorCommit,
  editorFocus,
  editorSaveDraftHistory,
  editorInsertText,
  editorRestoreImages,
  editorRestoreFiles,
  editorRestoreInputAnnotations,
  settingsReload,
  secondarySettingsReload,
  providersReload,
  secondaryProvidersReload,
  settingsSetValue,
  settingsUnsetValue,
  qualifiedWorkspaceSettings,
  rootWorkspaceVoice,
  qualifiedWorkspaceVoice,
  qualifiedSetWorkspaceSetting,
  qualifiedUnsetWorkspaceSetting,
  qualifiedSetVisionBridgeSettings,
  sessionCatalogController,
  mockReleaseDetachedWebTerminal,
  mockReleaseWebTerminal,
  mockUseWorkspaceSessionLiveState,
  mockUseDaemonSessionActivityBridge,
  mockUseDaemonActivePromptBridge,
  mockPeekSessionCatalogDisplayName,
} = vi.hoisted(() => {
  const transcriptListeners = new Set<() => void>();
  const connection: MockConnection = {
    status: 'connected',
    sessionId: 'session-1',
    clientId: 'client-1',
    displayName: 'Session One',
    workspaceCwd: '/tmp/project',
    currentModel: 'qwen',
    currentMode: 'default',
    models: [{ id: 'qwen', label: 'Qwen' }],
    commands: [],
    skills: [],
    capabilities: { qwenCodeVersion: '1.2.3', features: [] },
    loadingTranscript: false,
    catchingUp: false,
  };
  const loadSkillsStatus = vi.fn().mockResolvedValue({ skills: [] });
  const qualifiedWorkspaceSettings = vi.fn();
  const rootWorkspaceVoice = vi.fn();
  const qualifiedWorkspaceVoice = vi.fn();
  const qualifiedSetWorkspaceSetting = vi.fn();
  const qualifiedUnsetWorkspaceSetting = vi.fn();
  const qualifiedSetVisionBridgeSettings = vi.fn();
  const runtimeStop = vi.fn();
  const workspaceClient = {
    workspaceJsonRequest: vi.fn(),
    getRestartRecoveries: vi.fn(),
    continueRestartRecoveries: vi.fn(),
    dismissRestartRecoveries: vi.fn(),
    sendToSubSession: vi.fn(),
    runtimeStopOptions: vi.fn(),
    liveSetupStatus: vi
      .fn()
      .mockResolvedValue({ enabled: false, install: { state: 'missing' } }),
    workspaceAcpPreheat: vi.fn().mockResolvedValue({ ready: true }),
    workspaceByCwd: vi.fn(() => ({
      modelConfigurations: vi.fn().mockResolvedValue({ models: [] }),
      getSessionToolCalls: vi.fn(),
      getSessionTurnIndexPage: vi.fn(),
      getSessionTranscriptPage: vi.fn().mockResolvedValue({
        v: 1,
        sessionId: 'session-1',
        events: [],
        hasMore: false,
      }),
      workspaceGit: vi.fn().mockResolvedValue({ branch: 'main' }),
      workspaceSkills: loadSkillsStatus,
      workspaceGitHubPullRequests: vi.fn().mockResolvedValue({
        v: 1,
        workspaceCwd: '/workspace',
        available: true,
        pullRequests: [],
      }),
      workspaceGitHubResolvePullRequest: vi.fn().mockResolvedValue({
        v: 1,
        workspaceCwd: '/workspace',
        status: 'error',
        reason: 'failed',
      }),
      updateSessionMetadata: vi.fn().mockResolvedValue({
        sessionId: 'session-1',
        prs: [],
      }),
      setWorkspaceSetting: qualifiedSetWorkspaceSetting,
      unsetWorkspaceSetting: qualifiedUnsetWorkspaceSetting,
      updateModelConfiguration: vi
        .fn()
        .mockResolvedValue({ updated: true, requiresRestart: true }),
      updateModelContextWindow: vi
        .fn()
        .mockResolvedValue({ updated: true, requiresRestart: true }),
      testModelConnection: vi
        .fn()
        .mockResolvedValue({ ok: true, code: 'ok', message: 'Connected' }),
      deleteModel: vi.fn().mockResolvedValue({
        removed: true,
        clearedActiveModel: false,
        requiresRestart: false,
      }),
    })),
    workspaceVoice: rootWorkspaceVoice,
    workspaceById: vi.fn(() => ({
      stopRuntime: runtimeStop,
      workspaceSettings: qualifiedWorkspaceSettings,
      workspaceVoice: qualifiedWorkspaceVoice,
      setWorkspaceSetting: qualifiedSetWorkspaceSetting,
      unsetWorkspaceSetting: qualifiedUnsetWorkspaceSetting,
      setVisionBridgeSettings: qualifiedSetVisionBridgeSettings,
    })),
    sessionStatus: vi.fn(() =>
      Promise.resolve({ workspaceCwd: '/tmp/project' }),
    ),
    sessionReport: {
      get: vi.fn().mockResolvedValue({ revision: 0, document: null }),
      put: vi.fn(),
      delete: vi.fn(),
      discard: vi.fn(),
      preview: vi.fn(),
    },
    sessionSupportedCommands: vi.fn(),
    startLive: vi.fn().mockResolvedValue({
      v: 1,
      available: true,
      state: 'listening',
      shortcut: 'Command+Q',
    }),
    getStandaloneSession: vi.fn().mockResolvedValue({
      sessionId: 'session-1',
      sourceType: 'standalone',
      context: { kind: 'standalone' },
      isArchived: false,
    }),
    listWorkspaceSessions: vi.fn(() => Promise.resolve([])),
    archiveSessionsData: vi.fn().mockResolvedValue({
      archived: [],
      alreadyArchived: [],
      resolvedConflicts: [],
      notFound: [],
      errors: [],
    }),
    unarchiveSessionsData: vi.fn().mockResolvedValue({
      unarchived: [],
      alreadyActive: [],
      resolvedConflicts: [],
      notFound: [],
      errors: [],
    }),
    createSideTaskSession: vi.fn().mockResolvedValue({
      sessionId: 'side-session-1',
      clientId: 'side-client-1',
      displayName: 'Side task',
    }),
    detachSession: vi.fn().mockResolvedValue(undefined),
    getSessionTurnIndexPage: vi.fn().mockResolvedValue({
      snapshot: 'snapshot',
      start: 0,
      totalTurns: 0,
      turns: [],
    }),
    getSessionToolCalls: vi.fn(),
    getSessionTranscriptPage: vi.fn().mockResolvedValue({
      v: 1,
      sessionId: 'session-1',
      events: [],
      hasMore: false,
    }),
    getWorkspaceSessionLiveState: vi.fn(),
    sessionTaskRuntime: vi.fn().mockResolvedValue({
      v: 1,
      sessionId: 'nested-session',
      taskId: 'shell-1',
      runtime: { outputTail: 'restored output' },
    }),
    sessionTasks: vi.fn().mockResolvedValue({
      v: 1,
      sessionId: 'session-1',
      tasks: [],
    }),
    sessionAgents: vi.fn().mockResolvedValue({
      v: 1,
      sessionId: 'session-1',
      tasks: [],
    }),
    sessionAgentTrace: vi.fn().mockResolvedValue({
      v: 1,
      sessionId: 'session-1',
      nodes: [],
      rootAgentIds: [],
      warnings: [],
    }),
    listSessionArtifacts: vi.fn().mockResolvedValue({
      v: 1,
      sessionId: 'session-1',
      artifacts: [],
      generatedAt: '2026-08-26T00:00:00.000Z',
      limits: { maxArtifacts: 100 },
    }),
    readSessionArtifactContent: vi
      .fn()
      .mockResolvedValue('<h1>Saved version</h1>'),
    sessionStats: vi.fn().mockResolvedValue({}),
    sessionContextUsage: vi.fn().mockResolvedValue({}),
    sessionTaskCancel: vi.fn().mockResolvedValue({ cancelled: true }),
    renameStandaloneSession: vi.fn().mockResolvedValue(undefined),
    unarchiveStandaloneSessions: vi.fn().mockResolvedValue({
      unarchived: [],
      alreadyActive: [],
      notFound: [],
      errors: [],
    }),
    repairStandaloneSessionDirectory: vi.fn().mockResolvedValue(undefined),
    resolveSubagentSession: vi
      .fn()
      .mockRejectedValue(new Error('Subagent details unavailable')),
  };
  const settingsSetValue = vi.fn().mockResolvedValue(undefined);
  const settingsUnsetValue = vi.fn().mockResolvedValue(undefined);
  const mockCollectSystemInfo = vi.fn();
  const paneContextFixture: DaemonSessionContextUsageStatus = {
    v: 1,
    sessionId: 's1',
    workspaceCwd: '/tmp/project',
    formattedText: '',
    usage: {
      modelName: 'pane-only-model',
      totalTokens: 60,
      contextWindowSize: 100,
      breakdown: {
        systemPrompt: 10,
        builtinTools: 10,
        mcpTools: 0,
        memoryFiles: 0,
        skills: 0,
        messages: 40,
        freeSpace: 30,
        autocompactBuffer: 10,
      },
      builtinTools: [],
      mcpTools: [],
      memoryFiles: [],
      skills: [],
      isEstimated: false,
    },
  };
  const mockSessionActions = {
    getContext: vi.fn(),
    refreshModels: vi.fn().mockResolvedValue(undefined),
    restoreWorktreeSession: vi.fn(),
    setDaemonActivePrompt: vi.fn(),
    sendPrompt: vi.fn().mockResolvedValue(undefined),
    sendDetachedPrompt: vi.fn().mockResolvedValue({ promptId: 'prompt-1' }),
    continueSession: vi.fn().mockResolvedValue(undefined),
    btwSessionStream: vi.fn(
      async function* (): AsyncGenerator<DaemonSessionBtwStreamEvent> {
        yield {
          v: 1,
          type: 'done',
          requestId: 'btw-request',
          answer: 'side answer',
        } as const;
      },
    ),
    generateSessionContent: vi.fn(async function* () {}),
    createSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
    attachSession: vi.fn().mockResolvedValue(undefined),
    clearSession: vi.fn().mockResolvedValue(undefined),
    releaseSession: vi.fn().mockResolvedValue(undefined),
    renameSession: vi.fn().mockResolvedValue(undefined),
    bindSessionPr: vi.fn().mockResolvedValue({
      sessionId: 'session-1',
      prs: [],
    }),
    unbindSessionPr: vi.fn().mockResolvedValue({
      sessionId: 'session-1',
      prs: [],
    }),
    recapSession: vi.fn().mockResolvedValue({
      sessionId: 'session-1',
      recap: null,
    }),
    rateAssistantTurn: vi.fn().mockResolvedValue(undefined),
    refreshCommands: vi.fn().mockResolvedValue(undefined),
    setModel: vi.fn().mockResolvedValue(undefined),
    setReasoningEffort: vi.fn().mockResolvedValue(undefined),
    setApprovalMode: vi.fn().mockResolvedValue(undefined),
    getRewindSnapshots: vi.fn().mockResolvedValue([]),
    rewindSession: vi.fn().mockResolvedValue(undefined),
    branchSession: vi.fn().mockResolvedValue({
      sessionId: 'branch-1',
      displayName: 'Historical branch',
      switchStarted: true,
    }),
    submitPermission: vi.fn().mockResolvedValue(true),
    respondToPermission: vi.fn().mockResolvedValue(true),
    clearGoal: vi.fn().mockResolvedValue(undefined),
    getGoal: vi.fn().mockResolvedValue({
      snapshot: { v: 2, activity: 'idle', goal: null },
    }),
    getGoalStages: vi.fn().mockResolvedValue({ stages: [] }),
    getTeam: vi.fn().mockResolvedValue({ state: 'not_found', team: null }),
    getSwarm: vi
      .fn()
      .mockResolvedValue({ state: 'not_found', unchanged: false, swarm: null }),
    acknowledgeGoalStage: vi.fn().mockResolvedValue({ stages: [] }),
    controlGoal: vi.fn().mockResolvedValue({
      snapshot: { v: 2, activity: 'idle', goal: null },
    }),
    applyGoalSnapshot: vi.fn((sessionId: string, snapshot: unknown) => {
      if (mockConnection.sessionId === sessionId) {
        mockConnection.goalState = snapshot as never;
      }
    }),
    forkSession: vi.fn().mockResolvedValue({ launched: false }),
    sendShellCommand: vi.fn().mockResolvedValue(undefined),
    cancelShellCommand: vi.fn(),
    cancel: vi.fn().mockResolvedValue(undefined),
    cancelTask: vi.fn(
      (...args: Parameters<typeof mockWorkspace.client.sessionTaskCancel>) =>
        mockWorkspace.client.sessionTaskCancel(...args),
    ),
    getStats: vi.fn().mockResolvedValue({}),
    getContextUsage: vi.fn().mockResolvedValue({}),
    readAttachment: vi.fn().mockResolvedValue({
      data: 'aGVsbG8=',
      mimeType: 'text/plain',
    }),
    listAttachments: vi.fn().mockResolvedValue([]),
    listSources: vi
      .fn<() => Promise<SessionSourcesResult>>()
      .mockResolvedValue({ revision: 0, sources: [] }),
    getTaskRuntime: vi.fn(),
    getTasks: vi.fn().mockResolvedValue({
      v: 1,
      sessionId: 'session-1',
      now: 1,
      tasks: [],
    }),
    getWorkflowTasks: vi.fn().mockResolvedValue({
      v: 1,
      sessionId: 'session-1',
      now: 1,
      tasks: [],
    }),
    loadArtifacts: vi.fn().mockResolvedValue({ artifacts: [] }),
    addArtifact: vi.fn().mockResolvedValue({}),
    loadSession: vi.fn().mockResolvedValue(undefined),
    reloadSession: vi.fn().mockResolvedValue(undefined),
    handoffWorktree: vi.fn().mockResolvedValue({
      sessionId: 'session-1',
      worktree: null,
      currentCwd: '/workspace',
    }),
    createWorktreeBranch: vi.fn().mockResolvedValue({
      worktree: {
        slug: 'feat-a',
        path: '/workspace/.qwen/worktrees/feat-a',
        branch: 'feat/new',
      },
    }),
  };
  const mockPaneSessionActions = {
    ...mockSessionActions,
    getStats: vi.fn().mockResolvedValue({}),
    getContextUsage: vi.fn().mockResolvedValue(paneContextFixture),
  };
  const mockWorkspaceActions = {
    setUiLanguage: vi.fn().mockImplementation(async (language: string) => ({
      language,
      outputLanguage: null,
      refresh: { runtimes: 1, sessions: 1, failed: 0 },
    })),
    readWorkspaceFile: vi.fn().mockResolvedValue({
      content: '',
      truncated: false,
    }),
    stat: vi.fn().mockResolvedValue({
      kind: 'stat',
      path: '',
      type: 'file',
      sizeBytes: 0,
      modifiedMs: 0,
    }),
    loadSkillsStatus,
    loadProviders: vi.fn().mockResolvedValue({ current: null }),
    getSubscriptionConfig: vi.fn().mockResolvedValue({ enabled: false }),
    signOutSubscription: vi.fn().mockResolvedValue(undefined),
    loadPreflight: vi.fn().mockResolvedValue(null),
    loadEnv: vi.fn().mockResolvedValue(null),
    loadMcpStatus: vi.fn().mockResolvedValue({ servers: [] }),
    loadMcpTools: vi.fn().mockResolvedValue([]),
    loadMcpResources: vi.fn().mockResolvedValue([]),
    addWorkspace: vi.fn(),
    addScratchWorkspace: vi.fn(),
    suggestWorkspacePaths: vi.fn(),
    pickWorkspaceDirectory: vi.fn(),
    listScheduledTasks: vi.fn(),
    listAutofixPrWatches: vi.fn().mockResolvedValue({
      available: true,
      watches: [],
    }),
    listAutofixPrWatchesBatch: vi.fn().mockResolvedValue(new Map()),
    updateScheduledTask: vi.fn(),
    deleteScheduledTask: vi.fn(),
    runScheduledTask: vi.fn(),
    assertScheduledTaskOwnerSelection: vi.fn().mockResolvedValue(undefined),
    deleteModel: vi.fn().mockResolvedValue(undefined),
    unarchiveSession: vi.fn().mockResolvedValue(undefined),
    controlGoal: vi.fn().mockResolvedValue({
      snapshot: { v: 2, activity: 'idle', goal: null },
    }),
  };
  return {
    mockCollectSystemInfo,
    mockConnection: connection,
    mockPaneSessionActions,
    mockSessionActions,
    paneContextFixture,
    mockWorkspace: {
      baseUrl: '',
      capabilities: {
        workspaces: [{ id: 'primary', cwd: '/workspace', primary: true }],
      },
      workspaceCwd: undefined as string | undefined,
      brand: undefined as DaemonBrand | undefined,
      brandSettled: false,
      status: 'connected' as 'connected' | 'error',
      client: workspaceClient,
      actions: mockWorkspaceActions,
      refreshCapabilities: vi.fn(),
      refreshBrand: vi.fn(),
    },
    mockWorkspaceActions,
    mockMcp: {
      ensureRuntime: vi.fn().mockResolvedValue({}),
      runtimeStatus: vi.fn().mockResolvedValue({
        runtimeLive: true,
        runtimeEpoch: 1,
        capabilities: {
          mcp: { state: 'ready', revision: 0, runtimeEpoch: 1 },
        },
      }),
      initialize: vi.fn().mockResolvedValue({ accepted: true }),
      reloadConfig: vi.fn().mockResolvedValue({ accepted: true }),
      reload: vi.fn(),
      loadTools: vi.fn(),
      loadResources: vi.fn(),
      restartServer: vi.fn(),
      manageServer: vi.fn(),
      addServer: vi.fn(),
      removeServer: vi.fn(),
      setConfigServer: vi.fn(),
      removeConfigServer: vi.fn(),
      setConfigServerEnabled: vi.fn(),
      loading: false,
      error: undefined,
    },
    mockStore: {
      getSnapshot: vi.fn(() => ({ blocks: testState.blocks })),
      subscribe: vi.fn((listener: () => void) => {
        transcriptListeners.add(listener);
        return () => {
          transcriptListeners.delete(listener);
        };
      }),
      dispatch: vi.fn(),
      reset: vi.fn(),
      appendLocalUserMessage: vi.fn(),
      appendLocalAssistantMessage: vi.fn(),
    },
    mockFollowup: {
      clear: vi.fn(),
      onAcceptFollowup: vi.fn(),
      onDismissFollowup: vi.fn(),
      followupSuggestions: [] as string[],
      inline: null as string | null,
      latestOnAccept: undefined as ((suggestion: string) => void) | undefined,
    },
    testState: {
      transcriptListeners,
      sessionAgentListRuns: vi.fn(() =>
        Promise.resolve({ frames: [], authoritative: true }),
      ),
      turnChoices:
        [] as import('@qwen-code/sdk/daemon').DaemonSessionTurnIndexEntry[],
      turnLocations: new Map<
        string,
        import('../daemon/session/turn-navigation-store').DaemonTurnLocation
      >(),
      provisionalTurns:
        [] as import('../daemon/session/turn-navigation-store').DaemonProvisionalTurn[],
      promptStatus: 'idle' as 'idle' | 'running',
      notices: [] as import('../daemon/session/types').DaemonSessionNotice[],
      dismissNotice: vi.fn(),
      ownerVersion: 0,
      workspaceRuntime: undefined as typeof mockWorkspace | undefined,
      recoveryVersion: 0,
      prompt: 'hello',
      chatEditorShellMode: false,
      chatEditorTags: [] as unknown[],
      promptDraftHistory: [] as string[],
      shellDraftHistory: [] as string[],
      inputAnnotations: undefined as DaemonInputAnnotation[] | undefined,
      promptImages: undefined as
        | { data: string; media_type: string }[]
        | undefined,
      streamingState: 'idle' as StreamingState,
      sessionHasActivePrompt: false,
      blocks: [] as unknown[],
      liveBlocks: undefined as unknown[] | undefined,
      snapshotCallOptions: [] as Array<
        { structuralOnly?: boolean } | undefined
      >,
      messages: [] as unknown[],
      streamingTailMessages: undefined as unknown[] | undefined,
      queuedPromptHoldHistory: [] as boolean[],
      queuedPrompts: [] as Array<{ id: number; text: string }>,
      queuedPromptSendNow: (async () => {}) as (id: number) => Promise<void>,
      latestQueuedPromptDisplayProps: null as Record<string, unknown> | null,
      renderRealQueuedPromptDisplay: false,
      transcriptHasMore: false,
      promptSettledListeners: new Set<
        (
          event: import('../daemon/session/types').DaemonPromptSettledEvent,
        ) => void
      >(),
      queuedPromptWriteBlocked: false,
      queuedPromptDispatchError: undefined as
        | ((text: string) => string | undefined)
        | undefined,
      queuedPromptStreamingState: 'idle',
      queuedPromptSessionHasActivePrompt: false,
      chatEditorRenderCount: 0,
      latestChatEditorProps: null as ChatEditorTestProps | null,
      latestCommandPalette: null as
        | import('../components/sidebar/command-palette-items').CommandPaletteContextProps
        | null,
      latestSidebarSelectedWorkspaceCwd: undefined as string | undefined,
      onSidebarSnapshotChange: undefined as
        | ((snapshot: {
            workspaces: unknown[];
            canCreateWorkspace?: boolean;
          }) => void)
        | undefined,
      latestSidebarOnLoadSession: undefined as
        | ((id: string, cwd: string) => Promise<void> | void)
        | undefined,
      latestSidebarOnSelectWorkspace: undefined as
        | ((workspaceCwd: string | undefined) => void)
        | undefined,
      lastChatEditorSetTextOptions: undefined as
        | { isolateHistory?: boolean; fillToken?: string }
        | undefined,
      latestModelPicker: undefined as WebShellModelPickerOptions | undefined,
      latestArtifactCustomization: undefined as
        | WebShellArtifactCustomization
        | undefined,
      onChatEditorLayout: null as ((props: ChatEditorTestProps) => void) | null,
      latestToastHostElevated: false,
      latestToastHostToasts: [] as Array<{ message: string }>,
      toastHosts: [] as Array<{
        elevated: boolean;
        toasts: Array<{ message: string }>;
        className?: string;
        style?: Record<string, unknown>;
      }>,
      toastRequestScopes: [] as Array<{ message: string; scope: unknown }>,
      latestTaskChipsTasks: null as
        | readonly DaemonSessionTaskWithWorkflowStatus[]
        | null,
      latestTaskChipsIncludeAgents: null as boolean | null,
      latestTaskChipsOnSelectTask: null as
        | ((
            task: DaemonSessionTaskWithWorkflowStatus,
            toggle?: boolean,
          ) => void)
        | null,
      latestTaskChipsIsTaskOpen: null as
        | ((task: DaemonSessionTaskWithWorkflowStatus) => boolean)
        | null,
      latestTaskChipsOnExplainTask: null as
        | ((task: DaemonSessionTaskWithWorkflowStatus) => void)
        | null,
      latestTaskChipsOnReturnToInput: null as ((text?: string) => void) | null,
      latestTaskChipsMainPromptIdle: null as boolean | null,
      latestTaskChipsOnCancelTask: null as
        | ((task: DaemonSessionTaskWithWorkflowStatus) => Promise<void> | void)
        | null,
      latestTaskChipsListContainerRef: null as {
        current: HTMLElement | null;
      } | null,
      latestTaskChipsSessionKey: null as string | null,
      latestTaskChipsSubSessionFleet: null as Record<string, unknown> | null,
      latestTaskChipsTaskSnapshotAt: undefined as number | undefined,
      openTurnCalls: undefined as
        | ((
            turnId: string,
            recordId?: string,
            promptId?: string,
            promptLabel?: string,
          ) => void)
        | undefined,
      daemonStatusCards: undefined as DaemonStatusCardRenderers | undefined,
      backgroundDetails: undefined as
        | ((turn: import('@qwen-code/sdk/daemon').DaemonBackgroundTurn) => void)
        | undefined,
      openSessionFromReply: undefined as
        | ((request: {
            sessionId: string;
            workspaceCwd?: string;
            title?: string;
          }) => void)
        | undefined,
      capturedHostOwnsArtifactPreview: undefined as boolean | undefined,
      capturedAssistantFeedback: undefined as
        | WebShellAssistantFeedbackOptions
        | undefined,
      messageListIsMessageSettled: undefined as
        | ((messageId: string) => boolean | undefined)
        | undefined,
      latestMessageListProps: null as {
        sessionViewportComponent?: unknown;
        onTurnOutputOpen?: (request: TurnOutputOpenRequest) => void;
        turnFileChanges?: ReadonlyMap<string, readonly TurnOutputFileChange[]>;
        messages?: Array<{
          role?: string;
          content?: string;
          answer?: string;
          isPending?: boolean;
        }>;
        showRetryHint?: boolean;
        onRetryClick?: () => void;
        failedPromptMessageId?: string;
        failedPromptStatus?: 'failed' | 'uncertain';
        onRetryFailedPrompt?: () => void;
        onEditUserMessage?: (
          turnIndex: number,
          content: string,
        ) => boolean | void;
        onSubmitUserMessageEdit?: (
          turnIndex: number,
          content: string,
        ) => boolean | void | Promise<boolean | void>;
        onBranchSession?: (branchRecordId?: string) => void | Promise<void>;
        onAttachmentPreview?: (file: {
          name: string;
          attachmentId?: string;
        }) => void;
        isResponding?: boolean;
        transcriptReloadPaused?: boolean;
        activeTurnStartedAt?: number;
        transcriptBlockCount?: number;
        terminalBackgroundShellTaskIds?: ReadonlySet<string>;
      } | null,
      latestBtwMessageProps: null as {
        question: string;
        answer: string;
        isPending: boolean;
        hidePrefix?: boolean;
      } | null,
      latestAddWorkspaceDialogProps: null as AddWorkspaceDialogTestProps | null,
      latestSessionOverviewProps: null as {
        onOpenSession?: (
          sessionId: string,
          workspaceCwd?: string,
          sessionContext?: DaemonProductSessionContext,
          restoredSession?: DaemonSessionClient,
          options?: { onRestoreAccepted?: () => void },
        ) => void | Promise<void>;
        onOpenSplit?: (sessionIds: string[]) => void;
        onCurrentSessionRemoved?: (session: {
          sessionId: string;
          workspaceCwd: string;
        }) => Promise<boolean | void> | boolean | void;
        onSessionsDeleted?: (sessionIds: readonly string[]) => void;
        manageLiveState?: boolean;
        onLiveStateWorkspaceCwdsChange?: (cwds: readonly string[]) => void;
        hostLiveStateWorkspaceCwds?: readonly string[];
        resourceHealth?: {
          loadAdmission?: import('../components/sidebar/daemon-resource-headroom').DaemonLoadAdmissionSnapshot;
          hostMemory?: import('../daemon/index.js').DaemonHostMemorySnapshot;
          diskSpace?: import('../daemon/index.js').DaemonDiskSpaceSnapshot;
        };
        onInspectDaemonResource?: (tab: 'metrics' | 'overview') => void;
      } | null,
      latestPluginManagerProps: null as React.ComponentProps<
        typeof import('../components/plugins/PluginManagerPage').PluginManagerPage
      > | null,
      latestChannelsManagerProps: null as React.ComponentProps<
        typeof import('../components/channels/ChannelsManagerPage').ChannelsManagerPage
      > | null,
      onOpenGitPrs: undefined as ((workspaceCwd: string) => void) | undefined,
      sendStackSyncFollowUp: undefined as
        | import('../components/sidebar/session-pr-stack-context').StackSyncFollowUpHandler
        | undefined,
      openPrConsole: undefined as
        | import('../components/SessionPrBadge').OpenPrConsoleHandler
        | undefined,
      onOpenWorkspaceManagement: undefined as
        | ((
            target:
              | 'mcp'
              | 'skills'
              | 'extensions'
              | 'channels'
              | 'settings'
              | 'context'
              | 'hooks',
            workspaceCwd: string,
          ) => void)
        | undefined,
      latestToolApprovalDisabled: false,
      latestToolApprovalKeyboardActive: null as boolean | null,
      toolApprovalKeyboardActiveHistory: [] as Array<boolean | null>,
      latestToolApprovalPlanTodos: [] as Array<{ id: string }>,
      latestToolApprovalOnConfirm: null as
        | ((id: string, selectedOption: string) => void | Promise<void>)
        | null,
      latestAskUserQuestionKeyboardActive: null as boolean | null,
      askUserKeyboardActiveHistory: [] as Array<boolean | null>,
      latestTodoPanelTodos: [] as Array<{
        id: string;
        blockedBy?: string[];
      }>,
      latestTodoPanelOnOpen: null as (() => void) | null,
      latestAskUserQuestionOnError: null as
        | ((error: unknown, fallback: string) => void)
        | null,
      latestAskUserQuestionOnConfirm: null as
        | ((
            id: string,
            selectedOption: string,
            answers?: Record<string, string>,
          ) => boolean | void | Promise<boolean | void>)
        | null,
      latestAskUserQuestionOnAskDetails: null as (() => void) | null,
      latestBackgroundTasksRefreshTrigger: null as number | null,
      latestHasRunningBackgroundTasks: false,
      latestBackgroundTasksOnSnapshotReceived: null as
        | ((at: number) => void)
        | null,
      backgroundTasks: [] as DaemonSessionTaskStatus[],
      sessionScheduledTasks: undefined as
        | readonly import('@qwen-code/sdk/daemon').DaemonSessionScheduledTaskStatus[]
        | undefined,
      latestMonitorDetailsOnOpen: null as
        | ((tool: {
            callId: string;
            toolName: string;
            status: 'completed';
          }) => Promise<boolean>)
        | null,
      latestTasksStatusProps: null as {
        planTodos?: Array<{ id: string }>;
        agentTools?: Array<{ callId: string }>;
        includeWorkflows?: boolean;
        onWorkflowRunStarted?: () => void;
        onOpenMonitor?: (task: DaemonSessionMonitorTaskStatus) => void;
      } | null,
      settings: [] as DaemonSettingDescriptor[],
      settingsByWorkspace: {} as Record<string, DaemonSettingDescriptor[]>,
      providers: [] as DaemonWorkspaceProviderStatus[],
      settingsLoading: false,
      // A background revalidation: the real resource sets loading:true while
      // keeping the last-known-good data and status.
      settingsReloading: false,
      settingsError: undefined as Error | undefined,
      latestSettingsHookOptions: undefined as
        | {
            workspaceCwd?: string;
            autoLoad?: boolean;
            enabled?: boolean;
          }
        | undefined,
      latestProvidersHookOptions: undefined as
        | { autoLoad?: boolean; enabled?: boolean }
        | undefined,
      latestScopedProvidersHookOptions: undefined as
        | { autoLoad?: boolean; enabled?: boolean; workspaceCwd?: string }
        | undefined,
      providersByWorkspace: {} as Record<
        string,
        DaemonWorkspaceProviderStatus[]
      >,
      providersLoading: false,
      providersError: undefined as Error | undefined,
      providersLoadingByWorkspace: {} as Record<string, boolean>,
      providersErrorByWorkspace: {} as Record<string, Error | undefined>,
      // Opt-in mirror of ModelDialog's defaultOptionLabel prepend. Off by
      // default so suites asserting the exact offered catalogue keep the raw
      // list; a suite that needs to select the '' row turns it on.
      modelDialogDefaultRow: false,
      workspaceEventSignals: {
        artifactsVersion: 0,
        sourcesVersion: 0,
        extensionsVersion: 0,
        skillsVersion: 0,
        subSessionTaskVersions: undefined as Record<string, number> | undefined,
        lastSkillMutation: undefined as DaemonSkillToggleMutation | undefined,
        skillMutationsByCwd: undefined as
          | Record<string, DaemonSkillToggleMutation[]>
          | undefined,
      },
      latestSettingsState: null as {
        settings: DaemonSettingDescriptor[];
        setValue: (
          scope: 'workspace' | 'user',
          key: string,
          value: unknown,
        ) => Promise<unknown>;
        liveSetup?: unknown;
        unsetValue?: (
          scope: 'workspace' | 'user',
          key: string,
        ) => Promise<unknown>;
      } | null,
      latestSettingsWorkspaceControl: null as ReactNode,
      latestSettingsWorkspaceDirectoriesSection: null as ReactNode,
      latestSettingsDesktopConversationsSection: null as ReactNode,
      artifactPanelExtra: null as ReactNode,
      captureArtifactPanelOnly: false,
      latestArtifactPanelProps: null as React.ComponentProps<
        typeof ArtifactPanel
      > | null,
      terminalPanelProps: new Map<
        string,
        {
          terminalId: string;
          cwd?: string;
          enabled?: boolean;
          unavailable?: boolean;
          onUnavailable?: (
            id: string,
            unavailable: boolean,
            replayedExit?: boolean,
          ) => void;
          onLive?: (id: string) => () => void;
        }
      >(),
      splitPaneWorkspaces: {} as Record<string, string | undefined>,
      latestSplitViewProps: null as {
        sessionIds?: string[];
        onPanesChange?: (ids: string[]) => void;
        onRightPanelOpen?: (request: unknown) => void;
        registerContextUsageControls?: RegisterContextUsageControls;
        onBeforeContextCompress?: (sessionId: string) => void;
        onOpenContextUsage?: (
          sessionId: string,
          actions: typeof mockPaneSessionActions,
        ) => void;
        onPendingPanesChange?: (ids: string[]) => void;
        onPaneWorkspacesChange?: (cwds: readonly string[]) => void;
        onActivePaneChange?: (
          pane: { sessionId: string; workspaceCwd?: string } | undefined,
        ) => void;
        onOpenGoals?: () => void;
        onOpenSessionInChat?: (
          sessionId: string,
          workspaceCwd?: string,
        ) => void;
        toolbarActions?: unknown;
        showSessionDetails?: boolean;
        includeOtherWorkspaces?: boolean;
        workspaceCwd?: string;
        sessionWorkflowEnabled?: boolean;
        modelManagement?: WebShellModelManagementOptions;
      } | null,
      latestSettingsInitialCategory: undefined as string | undefined,
      latestSettingsInitialScope: undefined as 'workspace' | 'user' | undefined,
      latestSettingsOnNavigationChange: undefined as
        | ((next: { category?: string; scope?: 'workspace' | 'user' }) => void)
        | undefined,
      latestSettingsOnSettingReset: undefined as
        | ((
            key: string,
            scope: 'workspace' | 'user',
            effective: unknown,
            userEffective?: unknown,
            resetOwner?: { isCurrent: () => boolean },
          ) => void)
        | undefined,
      latestSettingsOnOpenDaemonStatus: undefined as (() => void) | undefined,
      latestDaemonStatusOnOpenDaemonSettings: undefined as
        | (() => void)
        | undefined,
      latestDaemonConnectionsOnOpenDaemonSettings: undefined as
        | (() => void)
        | undefined,
      latestSettingsPresentation: undefined as
        | WebShellSettingsOptions
        | undefined,
      latestModelManagement: null as {
        busy?: boolean;
        providers?: DaemonWorkspaceProviderStatus[];
        configurations?: unknown[];
        currentModelId?: string;
        allowAdd?: boolean;
        allowDelete?: boolean;
        allowSelect?: boolean;
        otherWorkspaceNotice?: boolean;
        onUpdateContextWindow?: (
          key: string,
          size: number | null,
        ) => Promise<unknown>;
        onAddModel?: () => void;
        onSelectModel?: (modelId: string) => void;
        onDeleteModel?: (target: {
          authType: string;
          modelId: string;
          baseUrl?: string;
        }) => void;
      } | null,
      latestScheduledTasksProps: null as {
        onRunPrompt?: (
          prompt: string,
          sessionId: string | null,
          workspaceCwd?: string,
        ) => Promise<void>;
        onCreateViaChat?: () => void;
        workspaces?: Array<{ id: string; cwd: string }>;
        lockedWorkspace?: { id: string; cwd: string; primary: boolean };
        currentSession?: {
          sessionId?: string;
          pendingInteractionCount?: number;
        };
        currentSessionSchedulingAvailable?: boolean;
        autofixPrWatchesAvailable?: boolean;
        shouldRefuseManualRun?: (task: {
          recurring: boolean;
          sessionId: string | null;
          sessionMode?: 'persistent' | 'per_run';
        }) => boolean;
        isTaskDeleted?: (task: {
          id: string;
          workspaceId?: string;
          sessionId?: string | null;
        }) => boolean;
        onTaskDeleted?: (task: {
          id: string;
          workspaceId?: string;
          sessionId?: string | null;
        }) => void;
        onError?: (error: unknown, fallback: string) => void;
      } | null,
      autofixCtx: null as {
        getWatchListForWorkspace?: (workspaceCwd?: string) =>
          | {
              available: boolean;
              watches: Array<{ pr: number; session?: string | null }>;
            }
          | undefined;
        isWatchStateReady?: (workspaceCwd?: string) => boolean;
        errorForWorkspace?: (workspaceCwd?: string) => string | null;
        reload?: () => Promise<void>;
        refresh?: () => Promise<{ ok: boolean; error: string | null }>;
        startInNewSession?: (request: {
          prompt: string;
          workspaceCwd?: string;
          sessionTitle?: string;
        }) => Promise<void>;
        startInSession?: (request: {
          prompt: string;
          sessionId: string;
          workspaceCwd?: string;
          failureFallback?: string;
        }) => Promise<void>;
      } | null,
      latestPrWatchesProps: null as {
        onRunPrompt?: (
          prompt: string,
          sessionId: string,
          workspaceCwd?: string,
        ) => Promise<void>;
        onOpenSession?: (sessionId: string, workspaceCwd?: string) => void;
        onStartWatch?: (request: {
          prompt: string;
          workspaceCwd?: string;
          sessionTitle?: string;
        }) => Promise<void>;
        onError?: (
          error: unknown,
          fallback: string,
          includeErrorContext?: boolean,
        ) => void;
      } | null,
      latestGoalsProps: null as {
        onCreateGoal?: (
          condition: string,
          workspaceCwd?: string,
        ) => boolean | void | Promise<boolean | void>;
        onOpenSession?: (sessionId: string, workspaceCwd?: string) => void;
      } | null,
      latestArtifactLibraryProps: null as {
        workspaceCwd?: string;
        onOpenSession?: (
          sessionId: string,
          archiveState: 'active' | 'archived',
        ) => void;
        onJumpToSessionArtifact?: (
          sessionId: string,
          artifactId: string,
          archiveState: 'active' | 'archived',
        ) => void;
      } | null,
      latestWorkflowRunsProps: null as {
        onCreateViaChat?: () => void;
        onWorkflowRunStarted?: () => void;
      } | null,
    },
    rawEnqueuePrompt: vi.fn(() => true),
    queuedTexts: [] as string[],
    editLastQueuedPrompt: vi.fn(() => false),
    clearQueuedPrompts: vi.fn(() => false),
    onRestorePromptLink: undefined as
      | ((restore: RestoredPromptLinkAttribution) => void)
      | undefined,
    editorClear: vi.fn(),
    editorCommit: vi.fn(),
    editorFocus: vi.fn(),
    editorSaveDraftHistory: vi.fn(),
    editorInsertText: vi.fn(),
    editorRestoreImages: vi.fn(),
    editorRestoreFiles: vi.fn(),
    editorRestoreInputAnnotations: vi.fn(),
    settingsReload: vi.fn().mockResolvedValue(undefined),
    secondarySettingsReload: vi.fn().mockResolvedValue(undefined),
    providersReload: vi.fn().mockResolvedValue(undefined),
    secondaryProvidersReload: vi.fn().mockResolvedValue(undefined),
    settingsSetValue,
    settingsUnsetValue,
    qualifiedWorkspaceSettings,
    rootWorkspaceVoice,
    qualifiedWorkspaceVoice,
    qualifiedSetWorkspaceSetting,
    qualifiedUnsetWorkspaceSetting,
    qualifiedSetVisionBridgeSettings,
    sessionCatalogController: {
      invalidateWorkspace: vi.fn(),
      refreshWorkspace: vi.fn(),
      sessionCreated: vi.fn(),
      promptAdmitted: vi.fn(),
      promptAdmissionUncertain: vi.fn(),
      renamed: vi.fn(),
      setPendingSessionTitle: vi.fn(),
      clearPendingSessionTitle: vi.fn(),
      turnCompleted: vi.fn(),
    },
    mockReleaseWebTerminal: vi.fn(),
    mockReleaseDetachedWebTerminal: vi.fn(),
    mockUseWorkspaceSessionLiveState: vi.fn(() => new Map()),
    mockUseDaemonSessionActivityBridge: vi.fn(),
    mockUseDaemonActivePromptBridge: vi.fn(),
    mockPeekSessionCatalogDisplayName: vi.fn(),
  };
});

vi.mock('../components/artifacts/ArtifactPanel', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('../components/artifacts/ArtifactPanel')
    >();
  return {
    ...actual,
    ArtifactPanel: (props: React.ComponentProps<typeof ArtifactPanel>) => {
      testState.latestArtifactPanelProps = props;
      return testState.captureArtifactPanelOnly ? null : (
        <>
          <actual.ArtifactPanel {...props} />
          {testState.artifactPanelExtra}
        </>
      );
    },
  };
});

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => {
  const ownerGuard = {
    capture: (options?: { includeRecovery?: boolean }) => {
      const ownerVersion = testState.ownerVersion;
      const recoveryVersion = testState.recoveryVersion;
      return {
        isCurrent: () =>
          testState.ownerVersion === ownerVersion &&
          (!options?.includeRecovery ||
            testState.recoveryVersion === recoveryVersion),
      };
    },
  };
  return {
    DAEMON_APPROVAL_MODES,
    // This harness only models the parent session connection.
    DaemonSessionProvider: ({
      children,
      clientId,
    }: {
      children: ReactNode;
      clientId?: string;
    }) => (clientId?.startsWith('side-task:') ? null : children),
    useActions: () => mockSessionActions,
    useConnection: () => mockConnection,
    useDaemonSessionOwnerGuard: () => ownerGuard,
    useDaemonFollowupSuggestion: (options?: {
      onAccept?: (suggestion: string) => void;
    }) => {
      mockFollowup.latestOnAccept = options?.onAccept;
      return {
        followupState: mockFollowup.inline
          ? { suggestion: mockFollowup.inline, isVisible: true, shownAt: 1 }
          : null,
        clear: mockFollowup.clear,
        onAcceptFollowup: mockFollowup.onAcceptFollowup,
        onDismissFollowup: mockFollowup.onDismissFollowup,
        followupSuggestions: mockFollowup.followupSuggestions,
      };
    },
    useSessionNotices: () => ({
      notices: testState.notices,
      dismissNotice: testState.dismissNotice,
    }),
    usePromptStatus: () => testState.promptStatus,
    useTurnNavigationState: () => ({
      mode: 'ready',
      totalTurns: testState.turnChoices.length,
      effectiveTurnCount:
        testState.turnChoices.length + testState.provisionalTurns.length,
      indexPages: new Map([[0, { turns: testState.turnChoices }]]),
      provisionalTurns: testState.provisionalTurns,
      locations: testState.turnLocations,
    }),
    useTurnNavigationStore: () => ({
      refreshHead: vi.fn(),
      loadOrdinal: vi.fn(),
    }),
    useSettings: (options?: {
      workspaceCwd?: string;
      autoLoad?: boolean;
      enabled?: boolean;
    }) => {
      testState.latestSettingsHookOptions = options;
      // An unseeded workspace must not silently serve the session payload: the
      // real hook never does, and the fallback would hide a wrong-cwd regression.
      const scopedSettings = options?.workspaceCwd
        ? (testState.settingsByWorkspace[options.workspaceCwd] ?? [])
        : testState.settings;
      const reload = options?.workspaceCwd
        ? secondarySettingsReload
        : settingsReload;
      return {
        settings: scopedSettings,
        setValue: settingsSetValue,
        reload,
        reloadWithOutcome: async () => {
          try {
            const data = await reload();
            return { data, superseded: false };
          } catch (error) {
            return {
              data: undefined,
              superseded: false,
              error: error instanceof Error ? error : new Error(String(error)),
            };
          }
        },
        unsetValue: settingsUnsetValue,
        status:
          testState.settingsLoading || testState.settingsError
            ? undefined
            : { v: 1, settings: scopedSettings },
        loading: testState.settingsLoading || testState.settingsReloading,
        error: testState.settingsError,
      };
    },
    useProviders: (options?: {
      autoLoad?: boolean;
      enabled?: boolean;
      workspaceCwd?: string;
    }) => {
      // The Settings pickers ask for another workspace's catalog; keep that
      // call separate so the session-catalog assertions stay about the session.
      if (options && 'workspaceCwd' in options) {
        testState.latestScopedProvidersHookOptions = options;
      } else {
        testState.latestProvidersHookOptions = options;
      }
      const scopedCwd = options?.workspaceCwd;
      const providers = scopedCwd
        ? (testState.providersByWorkspace[scopedCwd] ?? [])
        : testState.providers;
      const loading =
        scopedCwd && scopedCwd in testState.providersLoadingByWorkspace
          ? testState.providersLoadingByWorkspace[scopedCwd]
          : testState.providersLoading;
      const error =
        scopedCwd && scopedCwd in testState.providersErrorByWorkspace
          ? testState.providersErrorByWorkspace[scopedCwd]
          : testState.providersError;
      return {
        data: loading || error ? undefined : { v: 1, providers },
        providers,
        current: undefined,
        // Per-workspace so a test can make the scoped catalogue unresolved while
        // the session one has settled; a shared flag would hide that difference.
        loading,
        // `in` rather than `??`: an explicit undefined means "this workspace has
        // no error", which must not fall back to the session's error.
        error,
        reload: scopedCwd ? secondaryProvidersReload : providersReload,
      };
    },
    useStreamingState: () => testState.streamingState,
    useTranscriptBlocks: () => testState.blocks,
    useTranscriptHistory: () => ({
      hasMore: testState.transcriptHasMore,
      loading: false,
      capacityReached: false,
      paginationError: false,
      loadMore: vi.fn(),
      release: vi.fn(),
    }),
    useTranscriptStore: () => mockStore,
    useWorkspace: () => testState.workspaceRuntime ?? mockWorkspace,
    useWorkspaceActions: () => mockWorkspaceActions,
    useMcp: () => mockMcp,
    useWorkspaceEventSignals: () => testState.workspaceEventSignals,
    // ProjectHooksApprovalCard mounts inside the chat slot; no workspace in
    // this harness, so the card stays hidden and issues no daemon reads.
    useOptionalWorkspace: () => undefined,
  };
});

vi.mock('@qwen-code/sdk/daemon', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@qwen-code/sdk/daemon')>();
  class DaemonHttpError extends Error {
    constructor(
      readonly status: number,
      readonly body: unknown,
      message: string,
    ) {
      super(message);
    }
  }
  return {
    ...actual,
    DaemonHttpError,
    GOAL_PAUSE_REASON_COMMAND: 'Paused with /goal pause.',
    DAEMON_GOAL_STATUS_SENTINEL_PREFIX: 'qwen-goal-status:',
    STANDALONE_SESSIONS_CAPABILITY: 'standalone_sessions_v1',
    isDaemonTurnError: (error: unknown) =>
      typeof error === 'object' &&
      error !== null &&
      (error as { _daemonTurnError?: unknown })._daemonTurnError === true,
    isStaleBranchPointError: (error: unknown): boolean =>
      error instanceof DaemonHttpError &&
      error.status === 409 &&
      typeof error.body === 'object' &&
      error.body !== null &&
      (error.body as Record<string, unknown>)['code'] ===
        'branch_point_invalid',
    isStandaloneSessionNotFoundError: (error: unknown): boolean =>
      error instanceof DaemonHttpError &&
      error.status === 404 &&
      typeof error.body === 'object' &&
      error.body !== null &&
      (error.body as Record<string, unknown>)['code'] ===
        'standalone_session_not_found',
  };
});

// 历史定位有独立 hook 与浏览器测试；本测试设施只模拟父会话连接。
vi.mock('../hooks/useMessageNavigation', () => {
  const navigate = vi.fn(async () => ({ status: 'not_ready' as const }));
  return { useMessageNavigation: () => navigate };
});

vi.mock('../components/ConversationSearch', () => ({
  ConversationSearch: ({
    children,
  }: {
    children: (trigger: ReactNode) => ReactNode;
  }) => children(undefined),
}));

vi.mock('../hooks/useMessages', () => ({
  useMessages: () => testState.messages,
  useMessagesFromBlocks: (_t: unknown, blocks?: unknown) =>
    blocks === testState.liveBlocks && testState.streamingTailMessages
      ? testState.streamingTailMessages
      : testState.messages,
}));

vi.mock('../hooks/useAppTranscriptSummary', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../hooks/useAppTranscriptSummary')>();
  const { useMockAppTranscriptSummary } = await import(
    './mock-app-transcript-summary'
  );
  return {
    ...actual,
    useAppTranscriptSummary: (
      opts: import('../hooks/useAppTranscriptSummary').UseAppTranscriptSummaryOptions,
    ) =>
      useMockAppTranscriptSummary(
        testState.blocks as import('@qwen-code/sdk/daemon').DaemonTranscriptBlock[],
        testState.messages as import('../adapters/types').Message[],
        opts,
      ),
  };
});

vi.mock('../session-catalog/workspace-session-live-state', () => ({
  useWorkspaceSessionLiveState: mockUseWorkspaceSessionLiveState,
}));

vi.mock('../hooks/useAnimationFrameTranscriptBlocks', () => ({
  useAnimationFrameTranscriptSnapshot: (options?: {
    structuralOnly?: boolean;
  }) => {
    testState.snapshotCallOptions.push(options);
    return {
      blocks:
        options?.structuralOnly === true
          ? testState.blocks
          : (testState.liveBlocks ?? testState.blocks),
    };
  },
}));

vi.mock('../hooks/useBackgroundTasks', () => ({
  useBackgroundTasks: (
    _sessionId: string | undefined,
    _taskActivityKey: string,
    _taskActivityActive: boolean,
    _connected: boolean,
    refreshTrigger = 0,
    _workflowsEnabled: boolean,
    onScheduledTasks?: (
      tasks: readonly import('@qwen-code/sdk/daemon').DaemonSessionScheduledTaskStatus[],
    ) => void,
    scheduledTaskActivityKey = '',
    onSnapshotReceived?: (at: number) => void,
    _skipInitialRefresh = false,
    hasRunningBackgroundTasks = false,
  ) => {
    testState.latestBackgroundTasksRefreshTrigger = refreshTrigger;
    testState.latestBackgroundTasksOnSnapshotReceived =
      onSnapshotReceived ?? null;
    testState.latestHasRunningBackgroundTasks = hasRunningBackgroundTasks;
    // Mirror the real channel only when scheduling activity is present; the
    // default fixture must not invent an always-on fetch or empty snapshot.
    useEffect(() => {
      if (scheduledTaskActivityKey && testState.sessionScheduledTasks) {
        onScheduledTasks?.(testState.sessionScheduledTasks);
      }
    }, [onScheduledTasks, scheduledTaskActivityKey]);
    return testState.backgroundTasks;
  },
}));

vi.mock('../hooks/useAnimationFrameValue', () => ({
  useAnimationFrameValue: (value: unknown) => value,
}));

vi.mock('../hooks/useQueuedPrompts', () => ({
  useQueuedPrompts: (args: {
    getPromptDispatchError?: (text: string) => string | undefined;
    holdQueuedPromptsLocally?: boolean;
    writeBlocked?: boolean;
    streamingState: string;
    sessionHasActivePrompt?: boolean;
    onRestorePromptLink?: (restore: RestoredPromptLinkAttribution) => void;
  }) => {
    testState.queuedPromptDispatchError = args.getPromptDispatchError;
    testState.queuedPromptWriteBlocked = args.writeBlocked === true;
    testState.queuedPromptHoldHistory.push(
      args.holdQueuedPromptsLocally === true,
    );
    testState.queuedPromptStreamingState = args.streamingState;
    testState.queuedPromptSessionHasActivePrompt =
      args.sessionHasActivePrompt === true;
    testState.onRestorePromptLink = args.onRestorePromptLink;
    return {
      queuedPrompts: testState.queuedPrompts,
      queuedTexts,
      enqueuePrompt: rawEnqueuePrompt,
      sendQueuedPromptNow: testState.queuedPromptSendNow,
      removeQueuedPrompt: vi.fn(),
      editQueuedPrompt: vi.fn(),
      editLastQueuedPrompt,
      clearQueuedPrompts,
    };
  },
}));

vi.mock('../utils/systemInfo', () => ({
  collectSystemInfo: mockCollectSystemInfo,
}));

// The harness replaces the provider, so the prompt settlement bus is driven by
// the tests through `testState.promptSettledListeners`.
vi.mock('../daemon/session/DaemonSessionProvider', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('../daemon/session/DaemonSessionProvider')
    >();
  const React = await import('react');
  return {
    ...actual,
    useDaemonPromptSettled: (
      listener:
        | ((
            event: import('../daemon/session/types').DaemonPromptSettledEvent,
          ) => void)
        | undefined,
    ) => {
      const listenerRef = React.useRef(listener);
      listenerRef.current = listener;
      React.useEffect(() => {
        const forward = (
          event: import('../daemon/session/types').DaemonPromptSettledEvent,
        ) => listenerRef.current?.(event);
        testState.promptSettledListeners.add(forward);
        return () => {
          testState.promptSettledListeners.delete(forward);
        };
      }, []);
    },
  };
});

// This harness renders App without a DaemonWorkspaceProvider; the overload
// pause hook reads the workspace status resource, so stub it here with a
// per-test controllable state (default unpaused, reset in beforeEach).
const overloadPauseStub = vi.hoisted(() => ({
  paused: false,
  pollOverloaded: false,
  loadAdmission: undefined as
    | {
        enabled: boolean;
        overloaded: boolean;
        reason: string | null;
        loadRatio: number;
        eventLoopLagP99Ms: number;
        sampledAtMs: number;
      }
    | undefined,
  hostMemory: undefined as
    | import('../daemon/index.js').DaemonHostMemorySnapshot
    | undefined,
  diskSpace: undefined as
    | import('../daemon/index.js').DaemonDiskSpaceSnapshot
    | undefined,
  refusalMessage: undefined as string | undefined,
  healthStatus: undefined as 'ok' | 'warning' | 'error' | undefined,
  issueCount: 0,
  issues:
    [] as readonly import('@qwen-code/sdk/daemon').DaemonStatusReportIssue[],
  lastSuspended: undefined as boolean | undefined,
  suspendedHistory: [] as Array<boolean | undefined>,
  syncSummary: vi.fn(),
}));

vi.mock('../daemon/workspace/hooks/useDaemonOverloadPause.js', () => ({
  OVERLOAD_REFUSAL_TTL_MS: 15_000,
  useDaemonOverloadPause: (options?: {
    enabled?: boolean;
    suspended?: boolean;
    refusal?: { message: string; expiresAt: number } | null;
  }) => {
    overloadPauseStub.lastSuspended = options?.suspended;
    overloadPauseStub.suspendedHistory.push(options?.suspended);
    const enabled = options?.enabled !== false;
    const refusal = options?.refusal ?? null;
    const reactiveActive = refusal !== null && Date.now() < refusal.expiresAt;
    return {
      paused: (enabled && overloadPauseStub.paused) || reactiveActive,
      pollOverloaded: enabled && overloadPauseStub.pollOverloaded,
      loadAdmission: enabled ? overloadPauseStub.loadAdmission : undefined,
      hostMemory: enabled ? overloadPauseStub.hostMemory : undefined,
      diskSpace: enabled ? overloadPauseStub.diskSpace : undefined,
      refusalMessage: refusal?.message ?? overloadPauseStub.refusalMessage,
      healthStatus: enabled ? overloadPauseStub.healthStatus : undefined,
      issueCount: enabled ? overloadPauseStub.issueCount : 0,
      issues: enabled ? overloadPauseStub.issues : [],
      syncSummary: overloadPauseStub.syncSummary,
    };
  },
}));

vi.mock('../components/ChatEditor', async () => {
  const React = await import('react');
  const { useWebShellCustomization } = await import('../customization');
  const { WorkspaceSelector } = await import('../components/WorkspaceSelector');
  return {
    ChatEditor: React.memo(
      React.forwardRef(function ChatEditor(
        props: ChatEditorTestProps,
        ref: React.ForwardedRef<MockComposerHandle>,
      ) {
        testState.chatEditorRenderCount += 1;
        testState.latestChatEditorProps = props;
        const { onAttachmentsChange } = props;
        const customization = useWebShellCustomization();
        testState.latestModelPicker = customization.modelPicker;
        testState.latestArtifactCustomization = customization.artifact;
        React.useEffect(() => {
          onAttachmentsChange?.(
            Boolean(
              testState.promptImages?.length ||
                testState.inputAnnotations?.length,
            ),
          );
        }, [onAttachmentsChange]);
        React.useLayoutEffect(() => {
          testState.onChatEditorLayout?.(props);
        });
        const latestPropsRef = React.useRef(props);
        latestPropsRef.current = props;
        const handleRef = React.useRef<MockComposerHandle | null>(null);
        if (!handleRef.current) {
          handleRef.current = {
            clear: () => {
              testState.prompt = '';
              testState.promptImages = undefined;
              latestPropsRef.current.onInputTextChange?.('');
              editorClear();
            },
            hasAttachments: () =>
              Boolean(
                testState.promptImages?.length ||
                  testState.inputAnnotations?.length,
              ),
            hasInput: () => testState.prompt.trim().length > 0,
            addTags: editorAddTags,
            carryDraftToWorkspace: editorCarryDraft,
            insertText: editorInsertText,
            selectFollowupChip: (text, commitAccepted) => {
              latestPropsRef.current.onSubmit(
                text,
                undefined,
                undefined,
                commitAccepted,
              );
              return true;
            },
            getText: () => testState.prompt,
            setText: (text, options) => {
              testState.prompt = text;
              testState.lastChatEditorSetTextOptions = options;
              if (options?.fillToken) {
                latestPropsRef.current.onPromptLinkFillMarkers?.([
                  { token: options.fillToken, active: true },
                ]);
              }
            },
            isShellMode: () => testState.chatEditorShellMode,
            editShellCommand: (command) => {
              latestPropsRef.current.onDraftReplaced?.();
              editorSaveDraftHistory();
              const draft = testState.prompt.trim();
              if (draft) {
                const bucket = testState.chatEditorShellMode
                  ? testState.shellDraftHistory
                  : testState.promptDraftHistory;
                bucket.push(draft);
              }
              testState.chatEditorTags = [];
              testState.promptImages = undefined;
              testState.inputAnnotations = undefined;
              testState.chatEditorShellMode = true;
              testState.prompt = command;
              latestPropsRef.current.onInputTextChange?.(command);
            },
            saveCurrentDraftToHistory: editorSaveDraftHistory,
            restoreImages: editorRestoreImages,
            restoreFiles: editorRestoreFiles,
            restoreInputAnnotations: editorRestoreInputAnnotations,
            retainDraftDuringSessionCreation: async (operation) =>
              operation(() => {}),
            submit: (input) => {
              const accepted = latestPropsRef.current.onSubmit(
                input?.text ?? testState.prompt,
                testState.promptImages,
                undefined,
                editorCommit,
                testState.inputAnnotations
                  ? { inputAnnotations: testState.inputAnnotations }
                  : undefined,
              );
              if (accepted) editorCommit();
            },
            // The panel focus effect calls editorRef.current?.focus() when a
            // panel closes with no pending approval (e.g. resuming a session).
            focus: editorFocus,
          };
        }
        React.useImperativeHandle(ref, () => handleRef.current!, []);
        return React.createElement(
          'div',
          {
            'data-web-shell-composer': '',
            'data-file-upload-enabled':
              customization.fileUploadEnabled === undefined
                ? undefined
                : String(customization.fileUploadEnabled),
            'data-file-upload-directory': customization.fileUploadDirectory,
            'data-artifact-image-renderer': String(
              Boolean(customization.artifact?.renderImage),
            ),
            'data-file-drop-action': customization.fileDropAction,
          },
          props.workspaceMenuItems
            ? React.createElement(WorkspaceSelector, {
                workspaces: props.workspaces ?? [],
                selectedWorkspaceCwd: props.selectedWorkspaceCwd,
                alwaysVisible: true,
                scratchSupported: false,
                existingFolderSupported: false,
                onSelectWorkspace: props.onSelectWorkspace ?? (() => {}),
                onCreateScratch: () => {},
                onOpenExistingFolder: () => {},
                menuItems: props.workspaceMenuItems,
              })
            : null,
          React.createElement(
            'button',
            {
              'data-testid': 'submit',
              'data-preparing': props.isPreparing ? 'true' : 'false',
              onClick: () => {
                const submitted = testState.chatEditorShellMode
                  ? `!${testState.prompt}`
                  : testState.prompt;
                const shellMetadata = testState.chatEditorShellMode
                  ? { shellMode: true }
                  : undefined;
                if (testState.inputAnnotations) {
                  props.onSubmit(
                    submitted,
                    undefined,
                    undefined,
                    editorCommit,
                    {
                      inputAnnotations: testState.inputAnnotations,
                      ...shellMetadata,
                    },
                  );
                  return;
                }
                props.onSubmit(
                  submitted,
                  undefined,
                  undefined,
                  editorCommit,
                  shellMetadata,
                );
              },
              type: 'button',
            },
            'submit',
          ),
          props.newSessionSuggestion
            ? React.createElement(
                'div',
                { 'data-testid': 'new-session-suggestion' },
                React.createElement(
                  'button',
                  {
                    'data-testid': 'new-session-suggestion-start',
                    onClick: () => props.onStartNewSessionSuggestion?.(),
                    type: 'button',
                  },
                  'This looks like a new topic',
                ),
              )
            : null,
        );
      }),
    ),
  };
});

vi.mock('../components/TranscriptViewport', async () => {
  const React = await import('react');
  const { useInteractionBlocker } = await import('../interactionBlockContext');
  const { useSubagentDetails } = await import('../subagentDetailsContext');
  const { useOpenTurnCalls } = await import('../turnCallsContext');
  const { useDaemonStatusCards } = await import(
    '../components/messages/daemon-status-cards-context'
  );
  const { useWebShellCustomization } = await import('../customization');
  function InteractionBlockerProbe() {
    const registerInteractionBlocker = useInteractionBlocker();
    const releaseRef = React.useRef<(() => void) | null>(null);
    return React.createElement(
      'button',
      {
        'data-testid': 'interaction-blocker',
        onClick: () => {
          if (releaseRef.current) {
            releaseRef.current();
            releaseRef.current = null;
          } else {
            releaseRef.current = registerInteractionBlocker();
          }
        },
        type: 'button',
      },
      releaseRef.current ? 'release blocker' : 'register blocker',
    );
  }
  return {
    TranscriptViewport: React.forwardRef(function TranscriptViewport(
      props: {
        turnFileChanges?: ReadonlyMap<string, readonly TurnOutputFileChange[]>;
        messages?: Array<{
          role?: string;
          content?: string;
          answer?: string;
          isPending?: boolean;
        }>;
        showRetryHint?: boolean;
        onRetryClick?: () => void;
        failedPromptMessageId?: string;
        failedPromptStatus?: 'failed' | 'uncertain';
        onRetryFailedPrompt?: () => void;
        onBranchSession?: (branchRecordId?: string) => void | Promise<void>;
        onAttachmentPreview?: (file: {
          name: string;
          attachmentId?: string;
        }) => void;
        isResponding?: boolean;
        transcriptReloadPaused?: boolean;
        activeTurnStartedAt?: number;
        terminalBackgroundShellTaskIds?: ReadonlySet<string>;
        welcomeHeader?: React.ReactNode;
      },
      ref: React.ForwardedRef<{ scrollToBottom: () => void }>,
    ) {
      testState.latestMessageListProps = props;
      testState.backgroundDetails = useSubagentDetails()?.onOpenBackground;
      testState.openSessionFromReply = useSubagentDetails()?.onOpenSession;
      testState.openTurnCalls = useOpenTurnCalls();
      testState.daemonStatusCards = useDaemonStatusCards();
      // The main transcript mounts inside mainChatCustomization, so this reads
      // the hostOwnsArtifactPreview value App derives from onRightPanelOpen.
      testState.capturedHostOwnsArtifactPreview =
        useWebShellCustomization().hostOwnsArtifactPreview;
      testState.capturedAssistantFeedback =
        useWebShellCustomization().assistantFeedback;
      React.useImperativeHandle(ref, () => ({
        scrollToBottom: notificationScrollToBottom,
        scrollToMessage: messageListScrollToMessage,
        isMessageSettled: (messageId: string) =>
          testState.messageListIsMessageSettled?.(messageId),
      }));
      return React.createElement(
        'div',
        { 'data-testid': 'messages' },
        props.welcomeHeader ?? null,
        React.createElement(InteractionBlockerProbe),
        props.showRetryHint
          ? React.createElement(
              'button',
              {
                'data-testid': 'retry',
                onClick: props.onRetryClick,
                type: 'button',
              },
              'retry',
            )
          : null,
        props.failedPromptMessageId
          ? React.createElement(
              'button',
              {
                'data-testid': 'failed-prompt-retry',
                'data-failed-status': props.failedPromptStatus,
                onClick: props.onRetryFailedPrompt,
                type: 'button',
              },
              props.failedPromptMessageId,
            )
          : null,
        props.tailContent ?? null,
      );
    }),
  };
});

// SettingsMessage / ModelDialog expose their callbacks as buttons so tests can
// walk the fast-model path: open Settings -> onSubDialog('fastModel') opens the
// model picker -> onSelect fires handleFastModelSelect.
vi.mock('../components/messages/SettingsMessage', async () => {
  const React = await import('react');
  return {
    SettingsMessage: (props: {
      settingsState: NonNullable<typeof testState.latestSettingsState>;
      initialCategory?: string;
      presentation?: WebShellSettingsOptions;
      workspaceControl?: ReactNode;
      workspaceDirectoriesSection?: ReactNode;
      desktopConversationsSection?: ReactNode;
      onSubDialog?: (key: string, scope: 'user' | 'workspace') => void;
      connections?: React.ReactNode;
      initialScope?: 'workspace' | 'user';
      onNavigationChange?: (next: {
        category?: string;
        scope?: 'workspace' | 'user';
      }) => void;
      onOpenDaemonStatus?: () => void;
      onLanguageChange?: (
        language: string,
        scope: 'user' | 'workspace',
      ) => void;
      onSettingReset?: (
        key: string,
        scope: 'user' | 'workspace',
        effective: unknown,
        isSecondaryWorkspace: boolean,
        userEffective?: unknown,
        resetOwner?: { isCurrent: () => boolean },
      ) => void;
      isSecondaryWorkspace?: boolean;
      onOutputLanguageChange?: (language: string) => void;
      presentation?: WebShellSettingsOptions;
      modelManagementSectionProps?: {
        busy?: boolean;
        onAddModel?: () => void;
        onSelectModel?: (modelId: string) => void;
        onDeleteModel?: (target: {
          authType: string;
          modelId: string;
          baseUrl?: string;
        }) => void;
      };
    }) => {
      testState.latestSettingsState = props.settingsState;
      testState.latestSettingsInitialCategory = props.initialCategory;
      testState.latestSettingsInitialScope = props.initialScope;
      testState.latestSettingsOnNavigationChange = props.onNavigationChange;
      testState.latestSettingsOnSettingReset = props.onSettingReset
        ? (key, scope, effective, userEffective, resetOwner) =>
            props.onSettingReset?.(
              key,
              scope,
              effective,
              Boolean(props.isSecondaryWorkspace),
              userEffective,
              resetOwner,
            )
        : undefined;
      testState.latestSettingsOnOpenDaemonStatus = props.onOpenDaemonStatus;
      testState.latestSettingsPresentation = props.presentation;
      testState.latestSettingsWorkspaceControl = props.workspaceControl ?? null;
      testState.latestSettingsWorkspaceDirectoriesSection =
        props.workspaceDirectoriesSection ?? null;
      testState.latestSettingsDesktopConversationsSection =
        props.desktopConversationsSection ?? null;
      testState.latestModelManagement =
        props.modelManagementSectionProps ?? null;
      return React.createElement(
        'div',
        { 'data-testid': 'settings-message' },
        props.connections ?? null,
        React.createElement(
          'button',
          {
            'data-testid': 'open-fast-model',
            type: 'button',
            // The real panel forwards the active tab's scope; default is
            // workspace, which drives the `--project` flag below.
            onClick: () => props.onSubDialog?.('fastModel', 'workspace'),
          },
          'fast model',
        ),
        React.createElement(
          'button',
          {
            'data-testid': 'open-fast-model-user',
            type: 'button',
            // User tab → drives the `--global` flag.
            onClick: () => props.onSubDialog?.('fastModel', 'user'),
          },
          'fast model (user)',
        ),
        ...[
          'compactionModel',
          'visionModel',
          'modelFallbacks',
          'advisorModel',
          'imageModel',
          'videoModel',
        ].flatMap((key) =>
          (['user', 'workspace'] as const).map((scope) =>
            React.createElement(
              'button',
              {
                key: `${key}-${scope}`,
                'data-testid': `open-${key}-${scope}`,
                type: 'button',
                onClick: () => props.onSubDialog?.(key, scope),
              },
              key,
            ),
          ),
        ),
        React.createElement(
          'button',
          {
            'data-testid': 'open-voice-model',
            type: 'button',
            onClick: () => props.onSubDialog?.('voiceModel', 'workspace'),
          },
          'voice model',
        ),
        React.createElement(
          'button',
          {
            'data-testid': 'open-voice-model-user',
            type: 'button',
            onClick: () => props.onSubDialog?.('voiceModel', 'user'),
          },
          'voice model (user)',
        ),
        React.createElement(
          'button',
          {
            'data-testid': 'change-language-workspace',
            type: 'button',
            onClick: () => props.onLanguageChange?.('en', 'workspace'),
          },
          'language (workspace)',
        ),
        React.createElement(
          'button',
          {
            'data-testid': 'change-output-language',
            type: 'button',
            onClick: () => props.onOutputLanguageChange?.('English'),
          },
          'output language',
        ),
        React.createElement(
          'button',
          {
            'data-testid': 'change-output-language-auto',
            type: 'button',
            onClick: () => props.onOutputLanguageChange?.(''),
          },
          'output language (auto)',
        ),
      );
    },
  };
});

// Expose the Local Control popover's settings callback as a plain button so
// tests can drive the pane-header deep link without opening a Radix popover.
vi.mock('../components/LocalControlQrButton', async () => {
  const React = await import('react');
  return {
    LocalControlQrButton: (props: { onOpenSettings: () => void }) =>
      React.createElement(
        'button',
        {
          type: 'button',
          'aria-label': 'Mobile access',
          onClick: props.onOpenSettings,
        },
        'mobile access',
      ),
  };
});

vi.mock('../components/dialogs/ModelDialog', async () => {
  const React = await import('react');
  return {
    ModelDialog: (props: {
      mode?: string;
      models?: Array<{ id: string; label?: string; disabled?: boolean }>;
      onSelect?: (id: string) => void;
      currentModelId?: string;
      loading?: boolean;
      error?: Error;
      defaultOptionLabel?: string;
    }) => {
      type Row = { id: string; label?: string; disabled?: boolean };
      const base: Row[] = props.models ?? mockConnection.models ?? [];
      const currentModel =
        props.currentModelId ??
        ((props.mode ?? 'main') === 'main'
          ? mockConnection.currentModel
          : '') ??
        '';
      // Same prepend and same guards as the real dialog: no default row while
      // the catalogue is unresolved, and never a duplicate '' row.
      const offered: Row[] =
        testState.modelDialogDefaultRow &&
        props.defaultOptionLabel &&
        !props.loading &&
        !props.error &&
        (base.length > 0 || Boolean(currentModel)) &&
        !base.some((m) => m.id === '')
          ? [{ id: '', label: props.defaultOptionLabel }, ...base]
          : base;
      return React.createElement(
        React.Fragment,
        null,
        React.createElement(
          'button',
          {
            'data-testid': 'model-select',
            'data-mode': props.mode ?? 'main',
            // Mirror the real dialog: without an explicit list it offers the
            // session's ACP models, so a scope-gating assertion sees what the
            // user would actually get.
            'data-models': JSON.stringify(offered),
            'data-default-option-label': props.defaultOptionLabel ?? '',
            type: 'button',
            ...(props.currentModelId !== undefined
              ? { 'data-current-model-id': props.currentModelId }
              : {}),
            'data-loading': props.loading ? 'true' : 'false',
            'data-error': props.error?.message ?? '',
            onClick: () => {
              // Mirror the real confirm(): it refuses while the catalogue is
              // unresolved and never selects a disabled row, so the click must not
              // fall back to a pinned disabled entry.
              if (props.loading || props.error) return;
              // Same effective list the data-models attribute exposes: an
              // undefined models prop means the dialog offers the session's ACP
              // models, so the selection must come from that list too.
              const enabled = offered.find(
                (m) => m.id !== '' && !m.disabled,
              )?.id;
              const id =
                props.mode === 'video' ||
                props.mode === 'image' ||
                props.mode === 'advisor' ||
                props.mode === 'compaction' ||
                props.mode === 'vision' ||
                props.mode === 'voice'
                  ? enabled
                  : 'fast-model-x';
              if (id !== undefined) props.onSelect?.(id);
            },
          },
          'select model',
        ),
        React.createElement(
          'button',
          {
            'data-testid': 'model-select-force',
            type: 'button',
            onClick: () => {
              const id = offered[0]?.id;
              if (id !== undefined) props.onSelect?.(id);
            },
          },
          'force select first offered model',
        ),
      );
    },
  };
});

vi.mock('../components/dialogs/ModelFallbacksDialog', async () => {
  const React = await import('react');
  return {
    ModelFallbacksDialog: (props: {
      models?: Array<{ baseId: string; label: string }>;
      current?: string[];
      loading?: boolean;
      error?: Error;
      onConfirm: (ids: string[]) => void;
    }) =>
      React.createElement(
        'button',
        {
          'data-testid': 'fallbacks-confirm',
          'data-current-fallbacks': JSON.stringify(props.current ?? []),
          'data-models': JSON.stringify(props.models ?? []),
          'data-loading': props.loading ? 'true' : 'false',
          'data-error': props.error?.message ?? '',
          type: 'button',
          disabled: props.loading || Boolean(props.error),
          onClick: () => props.onConfirm(['fast-model-x']),
        },
        'save fallbacks',
      ),
  };
});

// The /diff intercept opens this dialog; render it through the (mocked)
// DialogShell so tests can detect it via [data-testid="dialog-shell"] without
// exercising the dialog's diff-fetching hooks.
vi.mock('../components/dialogs/GitDiffDialog', async () => {
  const React = await import('react');
  const { DialogShell } = await import('../components/dialogs/DialogShell');
  return {
    GitDiffDialog: () =>
      React.createElement(DialogShell, null, 'changes dialog'),
    GitDiffContent: (props: { gitCwd?: string; gitSessionId?: string }) =>
      React.createElement(
        'div',
        {
          'data-testid': 'git-diff-content',
          'data-git-cwd': props.gitCwd ?? '',
          'data-git-session-id': props.gitSessionId ?? '',
        },
        'changes dialog',
      ),
  };
});

// Render DialogShell as an observable container so tests can detect an open
// sub-dialog (model picker, approval-mode picker) via [data-testid="dialog-shell"].
// It also carries the real component's [data-web-shell-dialog] marker, which
// the drawer's touch-scroll blocker keys its dialog exemption off.
vi.mock('../components/dialogs/DialogShell', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../components/dialogs/DialogShell')>();
  const React = await import('react');
  return {
    ...actual,
    DialogShell: (props: {
      children?: React.ReactNode;
      title?: React.ReactNode;
    }) =>
      React.createElement(
        'div',
        {
          'data-testid': 'dialog-shell',
          'data-web-shell-dialog': '',
          ...(typeof props.title === 'string'
            ? { 'data-dialog-title': props.title }
            : {}),
        },
        props.children,
      ),
  };
});

vi.mock('../components/sidebar/WebShellSidebar', async (importOriginal) => {
  const React = await import('react');
  const autofixContext = await import(
    '../components/autofixPr/AutofixPrContext'
  );
  const prConsoleContext = await import('../components/SessionPrBadge');
  const stackContext = await import(
    '../components/sidebar/session-pr-stack-context'
  );
  const actual =
    await importOriginal<
      typeof import('../components/sidebar/WebShellSidebar')
    >();
  return {
    ...actual,
    WebShellSidebar: (props: {
      collapsed?: boolean;
      onCollapsedChange?: (collapsed: boolean) => void;
      activePage?: string;
      onOpenHome?: () => void;
      onOpenSettings?: () => void;
      onOpenAgents?: (view?: 'agents' | 'tasks') => void;
      onOpenPlugins?: () => void;
      onOpenChannels?: () => void;
      onOpenLive?: () => void;
      onOpenDaemonStatus?: () => void;
      onInspectOverload?: () => void;
      loadAdmission?: import('../components/sidebar/daemon-resource-headroom').DaemonLoadAdmissionSnapshot;
      hostMemory?: import('../daemon/index.js').DaemonHostMemorySnapshot;
      diskSpace?: import('../daemon/index.js').DaemonDiskSpaceSnapshot;
      showResourceStrip?: boolean;
      onInspectDiskSpace?: () => void;
      daemonHealthStatus?: 'ok' | 'warning' | 'error';
      daemonIssueCount?: number;
      daemonIssues?: readonly import('@qwen-code/sdk/daemon').DaemonStatusReportIssue[];
      onOpenScheduledTasks?: () => void;
      onOpenPrWatches?: () => void;
      onOpenArtifacts?: () => void;
      onOpenSessions?: () => void;
      onOpenSplitView?: () => void;
      onAddSessionToSplitView?: (sessionId: string) => void;
      splitSessionIds?: readonly string[];
      onMobileClose?: () => void;
      onNewSession?: (workspaceCwd?: string) => Promise<boolean> | boolean;
      onNewWorktreeSession?: (
        workspaceCwd?: string,
      ) => Promise<boolean> | boolean | void;
      onSelectWorkspace?: (workspaceCwd: string | undefined) => void;
      onOpenWorkspacesOverview?: () => void;
      onOpenWorkspaceManagement?: (
        target:
          | 'mcp'
          | 'skills'
          | 'extensions'
          | 'channels'
          | 'settings'
          | 'context'
          | 'hooks',
        workspaceCwd: string,
      ) => void;
      onLoadSession?: (
        sessionId: string,
        workspaceCwd?: string,
        artifactCount?: number,
      ) => Promise<void> | void;
      onLoadStandaloneSession?: (
        sessionId: string,
        displayName?: string,
      ) => Promise<void> | void;
      onSelectCurrentSession?: () => void;
      onSessionsDeleted?: (
        sessionIds: string[],
        meta?: { attachedSessionId?: string },
      ) => void;
      onOpenAddWorkspace?: () => void;
      newWorkspaceLabeled?: boolean;
      onOpenGitDiff?: (workspaceCwd: string) => void;
      onOpenCommit?: (workspaceCwd: string) => void;
      onOpenGitPrs?: (workspaceCwd: string) => void;
      onThemeChange?: (theme: 'light' | 'dark') => void;
      showSessionSourceSwitch?: boolean;
      showLive?: boolean;
      primaryNav?: { items?: readonly string[] };
      layout?: 'single' | 'rail';
      projectFeaturesEnabled?: boolean;
      canOpenSessionsOverview?: boolean;
      canOpenSplitView?: boolean;
      sessionContent?: ReactNode;
      sessionHeader?: ReactNode;
      managedWorkspaces?: ReactNode;
      onSearchQueryChange?: (query: string) => void;
      currentSessionActive?: boolean;
      selectedWorkspaceCwd?: string;
      commandPalette?: import('../components/sidebar/command-palette-items').CommandPaletteContextProps;
    }) => {
      testState.latestCommandPalette = props.commandPalette ?? null;
      testState.latestSidebarSelectedWorkspaceCwd = props.selectedWorkspaceCwd;
      testState.latestSidebarOnLoadSession = props.onLoadSession;
      testState.latestSidebarOnSelectWorkspace = props.onSelectWorkspace;
      testState.onOpenWorkspaceManagement = props.onOpenWorkspaceManagement;
      testState.onOpenGitPrs = props.onOpenGitPrs;
      // The real menu is not rendered here, so capture the context App provides
      // to let tests drive the production in-session dispatch and its catch.
      testState.autofixCtx = autofixContext.useAutofixPrOptional();
      testState.openPrConsole = prConsoleContext.usePrConsoleOpener();
      testState.sendStackSyncFollowUp =
        stackContext.useStackSyncFollowUpHandler();
      // Expose the Daemon Status / Session Overview openers so tests can
      // exercise those activePanel branches (neither has a slash command).
      return React.createElement(
        'div',
        {
          'data-testid': 'sidebar',
          'data-collapsed': String(Boolean(props.collapsed)),
          'data-active-page': props.activePage,
          'data-show-session-source-switch': String(
            props.showSessionSourceSwitch,
          ),
          'data-show-live': String(props.showLive),
          'data-primary-nav-items': JSON.stringify(
            props.primaryNav?.items ?? [],
          ),
          'data-sidebar-layout': props.layout,
          'data-project-features-enabled': String(props.projectFeaturesEnabled),
          'data-has-open-agents': String(Boolean(props.onOpenAgents)),
          'data-has-git-diff': String(Boolean(props.onOpenGitDiff)),
          'data-has-commit': String(Boolean(props.onOpenCommit)),
          'data-current-session-active': String(props.currentSessionActive),
          'data-has-live-monitor-handler': String(
            Object.prototype.hasOwnProperty.call(props, 'onOpenLiveMonitor'),
          ),
          'data-can-open-sessions-overview': String(
            Boolean(props.canOpenSessionsOverview),
          ),
          'data-can-open-split-view': String(Boolean(props.canOpenSplitView)),
          'data-split-session-ids': JSON.stringify(props.splitSessionIds ?? []),
          'data-show-resource-strip': String(Boolean(props.showResourceStrip)),
          'data-has-load-admission': String(Boolean(props.loadAdmission)),
          'data-host-memory-level': props.hostMemory?.level ?? '',
          'data-disk-space-level': props.diskSpace?.level ?? '',
        },
        props.sessionHeader,
        props.sessionContent,
        props.managedWorkspaces,
        React.createElement(
          'button',
          {
            'data-testid': 'open-sidebar-settings',
            type: 'button',
            onClick: props.onOpenSettings,
          },
          'settings',
        ),
        React.createElement(
          'button',
          {
            'data-testid': 'open-home',
            type: 'button',
            onClick: props.onOpenHome,
          },
          'home',
        ),
        React.createElement(
          'button',
          {
            'data-testid': 'toggle-sidebar-collapse',
            type: 'button',
            onClick: () => props.onCollapsedChange?.(!props.collapsed),
          },
          'toggle collapse',
        ),
        React.createElement(
          'button',
          {
            'data-testid': 'change-sidebar-theme',
            type: 'button',
            onClick: () => props.onThemeChange?.('dark'),
          },
          'change theme',
        ),
        React.createElement(
          'button',
          {
            'data-testid': 'open-add-workspace',
            'data-has-add-workspace': String(Boolean(props.onOpenAddWorkspace)),
            'data-new-workspace-labeled': String(
              Boolean(props.newWorkspaceLabeled),
            ),
            type: 'button',
            onClick: props.onOpenAddWorkspace,
          },
          'add workspace',
        ),
        React.createElement(
          'button',
          {
            'data-testid': 'new-session',
            type: 'button',
            onClick: props.onNewSession,
          },
          'new session',
        ),
        React.createElement(
          'button',
          {
            'data-testid': 'new-session-primary-workspace',
            type: 'button',
            onClick: () => void props.onNewSession?.('/workspace'),
          },
          'new session in primary workspace',
        ),
        React.createElement(
          'button',
          {
            'data-testid': 'new-worktree-session',
            type: 'button',
            onClick: () => void props.onNewWorktreeSession?.(),
          },
          'new worktree session',
        ),
        React.createElement(
          'button',
          {
            'data-testid': 'new-worktree-session-other',
            type: 'button',
            onClick: () => void props.onNewWorktreeSession?.('/other'),
          },
          'new worktree session in other',
        ),
        React.createElement(
          'button',
          {
            'data-testid': 'open-scheduled-tasks',
            type: 'button',
            onClick: () => props.onOpenScheduledTasks?.(),
          },
          'open scheduled tasks',
        ),
        React.createElement(
          'button',
          {
            'data-testid': 'open-pr-watches',
            'data-has-pr-watches': String(Boolean(props.onOpenPrWatches)),
            type: 'button',
            onClick: () => props.onOpenPrWatches?.(),
          },
          'open pr watches',
        ),
        React.createElement(
          'button',
          {
            'data-testid': 'open-artifacts-library',
            'data-has-artifacts-library': String(
              Boolean(props.onOpenArtifacts),
            ),
            type: 'button',
            onClick: () => props.onOpenArtifacts?.(),
          },
          'open artifacts library',
        ),
        React.createElement(
          'button',
          {
            'data-testid': 'open-workspaces-overview',
            type: 'button',
            onClick: () => props.onOpenWorkspacesOverview?.(),
          },
          'open workspaces overview',
        ),
        React.createElement(
          'button',
          {
            'data-testid': 'select-other-workspace',
            type: 'button',
            onClick: () => props.onSelectWorkspace?.('/other'),
          },
          'select other workspace',
        ),
        React.createElement(
          'button',
          {
            'data-testid': 'load-session',
            type: 'button',
            onClick: () => props.onLoadSession?.('session-2'),
          },
          'load session',
        ),
        React.createElement(
          'button',
          {
            'data-testid': 'load-session-with-count',
            type: 'button',
            onClick: () =>
              props.onLoadSession?.('session-2', '/tmp/project', 3),
          },
          'load session with count',
        ),
        React.createElement(
          'button',
          {
            'data-testid': 'load-standalone-session',
            type: 'button',
            onClick: () => {
              void Promise.resolve(
                props.onLoadStandaloneSession?.(
                  'standalone-session-2',
                  'Standalone sidebar title',
                ),
              ).catch(() => undefined);
            },
          },
          'load standalone session',
        ),
        React.createElement(
          'button',
          {
            'data-testid': 'select-current-session',
            type: 'button',
            onClick: props.onSelectCurrentSession,
          },
          'select current session',
        ),
        React.createElement(
          'button',
          {
            'data-testid': 'delete-session',
            type: 'button',
            onClick: () => props.onSessionsDeleted?.(['session-1']),
          },
          'delete session',
        ),
        // Stands in for a sidebar row delete whose confirmation happened while
        // the client was still attached: the real sidebar reports the id it
        // captured at confirm time, because the daemon's terminal
        // `session_closed` frame clears the attachment before the delete
        // response resolves (#12619).
        React.createElement(
          'button',
          {
            'data-testid': 'delete-session-after-close',
            type: 'button',
            onClick: () =>
              props.onSessionsDeleted?.(['session-1'], {
                attachedSessionId: 'session-1',
              }),
          },
          'delete session after close',
        ),
        React.createElement(
          'button',
          {
            'data-testid': 'open-plugins',
            type: 'button',
            onClick: props.onOpenPlugins,
          },
          'plugins',
        ),
        props.onOpenLive &&
          React.createElement(
            'button',
            {
              'data-testid': 'open-live',
              type: 'button',
              onClick: props.onOpenLive,
            },
            'Live',
          ),
        React.createElement(
          'button',
          {
            'data-testid': 'open-channels',
            type: 'button',
            onClick: props.onOpenChannels,
          },
          'channels',
        ),
        React.createElement(
          'button',
          {
            'data-testid': 'open-daemon-status',
            'data-daemon-health': props.daemonHealthStatus ?? '',
            'data-daemon-issue-count': String(props.daemonIssueCount ?? 0),
            'data-daemon-issues': JSON.stringify(props.daemonIssues ?? []),
            type: 'button',
            onClick: props.onOpenDaemonStatus,
          },
          'daemon status',
        ),
        React.createElement(
          'button',
          {
            'data-testid': 'inspect-overload',
            type: 'button',
            onClick: props.onInspectOverload,
          },
          'inspect overload',
        ),
        React.createElement(
          'button',
          {
            'data-testid': 'inspect-disk-space',
            type: 'button',
            'data-disk-level': props.diskSpace?.level ?? '',
            onClick: props.onInspectDiskSpace,
          },
          'inspect disk space',
        ),
        React.createElement(
          'button',
          {
            'data-testid': 'open-sessions-overview',
            type: 'button',
            onClick: props.onOpenSessions,
          },
          'sessions overview',
        ),
        React.createElement(
          'button',
          {
            'data-testid': 'open-split-view',
            type: 'button',
            onClick: props.onOpenSplitView,
          },
          'split view',
        ),
        ...['s1', 's2', 's3', 's4', 's5', 's6', 's7'].map((sessionId) =>
          React.createElement(
            'button',
            {
              key: sessionId,
              'data-testid': `add-split-${sessionId}`,
              type: 'button',
              onClick: () => props.onAddSessionToSplitView?.(sessionId),
            },
            `add ${sessionId} to split`,
          ),
        ),
        React.createElement(
          'button',
          {
            'data-testid': 'close-mobile-sidebar',
            type: 'button',
            onClick: props.onMobileClose,
          },
          'close mobile sidebar',
        ),
      );
    },
  };
});

vi.mock('../session-catalog/session-catalog-store', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('../session-catalog/session-catalog-store')
    >();
  type TestListClient = {
    listWorkspaceSessions?: (
      workspaceCwd: string,
      options?: Record<string, unknown>,
    ) => Promise<DaemonSessionSummary[]>;
    listWorkspaceSessionsPage?: (
      workspaceCwd: string,
      options?: Record<string, unknown>,
    ) => Promise<{ sessions: DaemonSessionSummary[] }>;
    workspaceByCwd: (workspaceCwd: string) => {
      listWorkspaceSessions?: (
        options?: Record<string, unknown>,
      ) => Promise<DaemonSessionSummary[]>;
      listWorkspaceSessionsPage?: (
        options?: Record<string, unknown>,
      ) => Promise<{ sessions: DaemonSessionSummary[] }>;
    };
  };
  return {
    ...actual,
    loadSessionCatalogOnce: async (
      client: TestListClient,
      query: {
        routeKind: 'legacy' | 'qualified';
        workspaceCwd: string;
        options?: Record<string, unknown>;
      },
    ) => {
      if (query.routeKind === 'qualified') {
        const scoped = client.workspaceByCwd(query.workspaceCwd);
        if (scoped.listWorkspaceSessionsPage) {
          return scoped.listWorkspaceSessionsPage(query.options);
        }
        return {
          sessions: scoped.listWorkspaceSessions
            ? await scoped.listWorkspaceSessions(query.options)
            : [],
        };
      }
      if (client.listWorkspaceSessionsPage) {
        return client.listWorkspaceSessionsPage(
          query.workspaceCwd,
          query.options,
        );
      }
      return {
        sessions: client.listWorkspaceSessions
          ? await client.listWorkspaceSessions(
              query.workspaceCwd,
              query.options,
            )
          : [],
      };
    },
    peekSessionCatalogDisplayName: mockPeekSessionCatalogDisplayName,
  };
});

vi.mock('../session-catalog/session-catalog-hooks', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('../session-catalog/session-catalog-hooks')
    >();
  const React = await import('react');
  const { getSessionCatalogStore } = await import(
    '../session-catalog/session-catalog-store'
  );
  return {
    useWorkspaceLiveStateCoverage: actual.useWorkspaceLiveStateCoverage,
    useSessionCatalogController: () => sessionCatalogController,
    useSessionActivePromptState: () => ({
      hasActivePrompt: testState.sessionHasActivePrompt,
      authoritative: true,
    }),
    useDaemonSessionActivityBridge: (
      client: Parameters<typeof actual.useDaemonSessionActivityBridge>[0],
      workspaceCwd: Parameters<typeof actual.useDaemonSessionActivityBridge>[1],
      sessionId: Parameters<typeof actual.useDaemonSessionActivityBridge>[2],
    ) => {
      const store = getSessionCatalogStore(client);
      const subscribe = React.useCallback(
        (listener: () => void) =>
          workspaceCwd
            ? store.subscribeLiveSessionObservations(workspaceCwd, listener)
            : () => undefined,
        [store, workspaceCwd],
      );
      const getSnapshot = React.useCallback(
        () =>
          workspaceCwd ? store.getLiveSessionRevision(workspaceCwd) : undefined,
        [store, workspaceCwd],
      );
      React.useSyncExternalStore(subscribe, getSnapshot, () => undefined);
      return mockUseDaemonSessionActivityBridge(
        client,
        workspaceCwd,
        sessionId,
      );
    },
    useDaemonActivePromptBridge: mockUseDaemonActivePromptBridge,
    useWebShellSessions: () => ({
      data: [],
      sessions: [],
      loading: false,
      error: undefined,
      reload: vi.fn(async () => []),
      deleteSession: vi.fn(async () => false),
      deleteSessions: vi.fn(async () => ({
        removed: [],
        notFound: [],
        errors: [],
      })),
      releaseSessionAction: undefined,
      nextCursor: undefined,
      liveMergeFailed: false,
      truncated: false,
      stale: false,
    }),
    useSessionCatalogQueries: () => [],
    // The Workspaces overview panel's per-row session counts; inert here.
    useSessionCatalogQuery: () => ({
      page: undefined,
      sessions: [],
      truncated: false,
      loading: false,
      stale: false,
      error: undefined,
      nextCursor: undefined,
      liveMergeFailed: false,
      reload: vi.fn(),
    }),
  };
});

vi.mock('../components/dialogs/AddWorkspaceDialog', async () => {
  const React = await import('react');
  return {
    AddWorkspaceDialog: (props: AddWorkspaceDialogTestProps) => {
      testState.latestAddWorkspaceDialogProps = props;
      return React.createElement('div', {
        'data-testid': 'add-workspace-dialog',
      });
    },
  };
});

function mockComponent(path: string, exportName: string): void {
  vi.doMock(path, async () => {
    const React = await import('react');
    return {
      [exportName]: () => React.createElement('div'),
    };
  });
}

vi.doMock('../components/ComposerTaskChips', async () => {
  const React = await import('react');
  const actual = await vi.importActual<
    typeof import('../components/ComposerTaskChips')
  >('../components/ComposerTaskChips');
  return {
    ...actual,
    ComposerTaskChips: React.forwardRef(function ComposerTaskChips(props: {
      tasks: readonly DaemonSessionTaskWithWorkflowStatus[];
      includeAgents: boolean;
      onSelectTask: (
        task: DaemonSessionTaskWithWorkflowStatus,
        toggle?: boolean,
      ) => void;
      isTaskOpen?: (task: DaemonSessionTaskWithWorkflowStatus) => boolean;
      onExplainTask?: (task: DaemonSessionTaskWithWorkflowStatus) => void;
      onCancelTask?: (
        task: DaemonSessionTaskWithWorkflowStatus,
      ) => Promise<void> | void;
      mainPromptIdle?: boolean;
      onReturnToInput?: (text?: string) => void;
      sessionKey?: string;
      subSessionFleet?: Record<string, unknown>;
      listContainerRef?: { current: HTMLElement | null };
      taskSnapshotAt?: number;
    }) {
      testState.latestTaskChipsTasks = props.tasks;
      testState.latestTaskChipsTaskSnapshotAt = props.taskSnapshotAt;
      testState.latestTaskChipsIncludeAgents = props.includeAgents;
      testState.latestTaskChipsOnSelectTask = props.onSelectTask;
      testState.latestTaskChipsIsTaskOpen = props.isTaskOpen ?? null;
      testState.latestTaskChipsOnExplainTask = props.onExplainTask ?? null;
      testState.latestTaskChipsOnCancelTask = props.onCancelTask ?? null;
      testState.latestTaskChipsMainPromptIdle = props.mainPromptIdle ?? null;
      testState.latestTaskChipsOnReturnToInput = props.onReturnToInput ?? null;
      testState.latestTaskChipsSessionKey = props.sessionKey ?? null;
      testState.latestTaskChipsSubSessionFleet = props.subSessionFleet ?? null;
      testState.latestTaskChipsListContainerRef =
        props.listContainerRef ?? null;
      return React.createElement('div', {
        'data-testid': 'composer-task-chips',
      });
    }),
  };
});
vi.doMock('../components/StreamingStatus', async () => {
  const React = await import('react');
  return {
    StreamingStatus: ({
      startedAt,
      hasActivePrompt,
      backgroundLabel,
      backgroundKind,
      onCancel,
      cancelArmed,
    }: {
      startedAt?: number;
      hasActivePrompt?: boolean;
      backgroundLabel?: string;
      backgroundKind?: string;
      onCancel?: () => void;
      cancelArmed?: boolean;
    }) =>
      React.createElement(
        'div',
        {
          'data-testid': 'streaming-status',
          'data-started-at': startedAt,
          'data-has-active-prompt': String(hasActivePrompt === true),
          'data-background-label': backgroundLabel,
          'data-background-kind': backgroundKind,
          'data-has-cancel': String(typeof onCancel === 'function'),
          'data-cancel-armed': String(cancelArmed === true),
        },
        React.createElement('button', {
          'data-testid': 'streaming-cancel-click',
          onClick: onCancel,
          disabled: !onCancel,
        }),
      ),
  };
});
vi.doMock('../components/ToastHost', async () => {
  const React = await import('react');
  const actual = await vi.importActual<Record<string, unknown>>(
    '../components/ToastHost',
  );
  return {
    ...actual,
    // Record the dispatch scope: a window listener cannot tell a scoped
    // dispatch from an unscoped one (bubbling delivers both), so the
    // mount-placement test asserts the third argument directly.
    requestToast: (...args: [string, string, unknown?]) => {
      testState.toastRequestScopes.push({ message: args[1], scope: args[2] });
      return (actual.requestToast as (...a: unknown[]) => void)(...args);
    },
    ToastHost: (props: {
      elevated?: boolean;
      toasts?: Array<{ message: string }>;
      className?: string;
      style?: Record<string, unknown>;
    }) => {
      const hostRef = React.useRef<{
        elevated: boolean;
        toasts: Array<{ message: string }>;
        className?: string;
        style?: Record<string, unknown>;
      } | null>(null);
      if (!hostRef.current) {
        hostRef.current = {
          elevated: false,
          toasts: [],
          className: undefined,
          style: undefined,
        };
        testState.toastHosts.push(hostRef.current);
      }
      const host = hostRef.current;
      host.elevated = props.elevated ?? false;
      host.toasts = props.toasts ?? [];
      host.className = props.className;
      host.style = props.style;
      const isPanelFlowHost =
        props.className?.includes('sideTaskToastInFlow') ?? false;
      if (!isPanelFlowHost) {
        testState.latestToastHostElevated = host.elevated;
        testState.latestToastHostToasts = host.toasts;
      }
      React.useEffect(
        () => () => {
          testState.toastHosts = testState.toastHosts.filter(
            (entry) => entry !== host,
          );
        },
        [host],
      );
      if (host.toasts.length === 0) return null;
      return React.createElement('div', {
        'data-testid': 'toast-host',
        'data-toast-class': props.className ?? '',
      });
    },
  };
});
vi.doMock('../components/panels/TodoPanel', async () => {
  const React = await import('react');
  return {
    TodoPanel: (props: {
      todos: Array<{ id: string; blockedBy?: string[] }>;
      onOpen?: () => void;
    }) => {
      testState.latestTodoPanelTodos = props.todos;
      testState.latestTodoPanelOnOpen = props.onOpen ?? null;
      return React.createElement('div');
    },
  };
});
mockComponent('../components/WelcomeHeader', 'WelcomeHeader');
vi.doMock('../components/dialogs/ApprovalModeDialog', async () => {
  const React = await import('react');
  return {
    ApprovalModeDialog: (props: { onSelect: (mode: string) => void }) =>
      React.createElement(
        'button',
        {
          type: 'button',
          'data-testid': 'select-local-approval-yolo',
          onClick: () => props.onSelect('yolo'),
        },
        'select Local yolo',
      ),
  };
});
mockComponent('../components/dialogs/ResumeDialog', 'ResumeDialog');
mockComponent('../components/dialogs/ToolsDialog', 'ToolsDialog');
mockComponent('../components/tools/ToolsManagerPage', 'ToolsManagerPage');
vi.doMock('../components/skills/SkillsManagerPage', async () => {
  const React = await import('react');
  return {
    SkillsManagerPage: (props: {
      onClose?: () => void;
      onUseSkill?: (name: string) => void;
    }) =>
      React.createElement(
        'div',
        { 'data-testid': 'skills-manager-page' },
        React.createElement(
          'button',
          {
            type: 'button',
            'data-testid': 'mock-use-skill',
            onClick: () => props.onUseSkill?.('my-skill'),
          },
          'Use skill',
        ),
      ),
  };
});
vi.doMock('../components/dialogs/DaemonStatusDialog', async () => {
  const React = await import('react');
  return {
    DaemonStatusDialog: (props: {
      initialTab?: string;
      tabRequestKey?: number;
      overloadHint?: string;
      overloadHintSource?: 'poll' | 'refusal';
      onSummarySync?: (update: unknown) => void;
      onPollingActiveChange?: (active: boolean) => void;
      onOpenDaemonSettings?: () => void;
    }) => {
      testState.latestDaemonStatusOnOpenDaemonSettings =
        props.onOpenDaemonSettings;
      const cbRef = React.useRef(props.onPollingActiveChange);
      cbRef.current = props.onPollingActiveChange;
      React.useEffect(() => {
        cbRef.current?.(true);
        return () => {
          cbRef.current?.(false);
        };
      }, []);
      return React.createElement(
        'div',
        {
          'data-testid': 'daemon-status-dialog',
          'data-initial-tab': props.initialTab ?? '',
          'data-tab-request-key': String(props.tabRequestKey ?? 0),
          'data-overload-hint': props.overloadHint ?? '',
          'data-overload-hint-source': props.overloadHintSource ?? '',
          'data-has-summary-sync': String(
            typeof props.onSummarySync === 'function',
          ),
          'data-summary-sync-wired': String(
            props.onSummarySync === overloadPauseStub.syncSummary,
          ),
        },
        React.createElement('button', {
          'data-testid': 'mock-dialog-sync-summary',
          type: 'button',
          onClick: () =>
            props.onSummarySync?.({
              report: { status: 'error', issues: [] },
              error: undefined,
            }),
        }),
        React.createElement('button', {
          'data-testid': 'mock-dialog-pause-poll',
          type: 'button',
          onClick: () => props.onPollingActiveChange?.(false),
        }),
        React.createElement('button', {
          'data-testid': 'mock-dialog-resume-poll',
          type: 'button',
          onClick: () => props.onPollingActiveChange?.(true),
        }),
      );
    },
    DaemonConnectionsSettings: (props?: {
      onOpenDaemonSettings?: () => void;
    }) => {
      testState.latestDaemonConnectionsOnOpenDaemonSettings =
        props?.onOpenDaemonSettings;
      return React.createElement('div', {
        'data-testid': 'daemon-connections-settings',
        'data-has-daemon-settings-link': String(
          Boolean(props?.onOpenDaemonSettings),
        ),
      });
    },
  };
});
vi.doMock('../components/SessionOverviewPanel', async () => {
  const React = await import('react');
  return {
    SessionOverviewPanel: (props: {
      onOpenSession?: (
        sessionId: string,
        workspaceCwd?: string,
        sessionContext?: DaemonProductSessionContext,
        restoredSession?: DaemonSessionClient,
        options?: { onRestoreAccepted?: () => void },
      ) => void | Promise<void>;
      onOpenSplit?: (sessionIds: string[]) => void;
      onCurrentSessionRemoved?: (session: {
        sessionId: string;
        workspaceCwd: string;
      }) => Promise<boolean | void> | boolean | void;
      manageLiveState?: boolean;
      onLiveStateWorkspaceCwdsChange?: (cwds: readonly string[]) => void;
      hostLiveStateWorkspaceCwds?: readonly string[];
    }) => {
      testState.latestSessionOverviewProps = props;
      return React.createElement('div', {
        'data-testid': 'session-overview-panel',
      });
    },
  };
});
vi.doMock('../components/plugins/PluginManagerPage', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('../components/plugins/PluginManagerPage')
    >();
  const React = await import('react');
  return {
    ...actual,
    PluginManagerPage: (
      props: React.ComponentProps<typeof actual.PluginManagerPage>,
    ) => {
      testState.latestPluginManagerProps = props;
      return React.createElement(actual.PluginManagerPage, props);
    },
  };
});
vi.doMock('../components/channels/ChannelsManagerPage', async () => {
  const React = await import('react');
  return {
    ChannelsManagerPage: (
      props: NonNullable<typeof testState.latestChannelsManagerProps>,
    ) => {
      testState.latestChannelsManagerProps = props;
      return React.createElement('div', {
        'data-testid': 'channels-manager-page',
      });
    },
  };
});
vi.doMock('../components/channels/ChannelEventsPage', async () => {
  const React = await import('react');
  return {
    ChannelEventsPage: () =>
      React.createElement('div', { 'data-testid': 'channel-events-page' }),
  };
});
vi.doMock('../components/SplitView', async () => {
  const React = await import('react');
  return {
    SplitView: (props: {
      onExit?: () => void;
      onOpenSessionInChat?: (sessionId: string, workspaceCwd?: string) => void;
      toolbarActions?: unknown;
      sessionIds?: string[];
      onPanesChange?: (ids: string[]) => void;
      onPendingPanesChange?: (ids: string[]) => void;
      onPaneWorkspacesChange?: (cwds: readonly string[]) => void;
      onActivePaneChange?: (
        pane: { sessionId: string; workspaceCwd?: string } | undefined,
      ) => void;
      onOpenGoals?: () => void;
      includeOtherWorkspaces?: boolean;
      workspaceCwd?: string;
      sessionWorkflowEnabled?: boolean;
      onPaneArtifactsChange?: (
        sessionId: string,
        artifacts: unknown[],
        workspaceActions: unknown,
      ) => void;
      onRightPanelOpen?: (request: unknown) => void;
      onOpenMonitor?: (
        task: DaemonSessionMonitorTaskStatus,
        sessionId: string,
        sessionActions: typeof mockSessionActions,
      ) => void;
      renderPaneHeaderActions?: (info: {
        sessionId: string;
        workspaceCwd?: string;
        sessionActions?: typeof mockSessionActions;
      }) => unknown;
      voiceWorkspaces?: readonly unknown[];
    }) => {
      testState.latestSplitViewProps = props;
      const { onActivePaneChange, sessionIds } = props;
      const paneIds =
        sessionIds && sessionIds.length > 0
          ? sessionIds
          : [mockConnection.sessionId ?? 'session-1'];
      const [selectedPaneId, setSelectedPaneId] = React.useState<
        string | undefined
      >(undefined);
      const activePaneId =
        selectedPaneId && paneIds.includes(selectedPaneId)
          ? selectedPaneId
          : paneIds[0]!;
      const activeWorkspace = Object.prototype.hasOwnProperty.call(
        testState.splitPaneWorkspaces,
        activePaneId,
      )
        ? testState.splitPaneWorkspaces[activePaneId]
        : mockConnection.workspaceCwd;
      React.useEffect(() => {
        onActivePaneChange?.({
          sessionId: activePaneId,
          workspaceCwd: activeWorkspace,
        });
      }, [activePaneId, activeWorkspace, onActivePaneChange]);
      React.useEffect(
        () => () => onActivePaneChange?.(undefined),
        [onActivePaneChange],
      );
      const artifact = {
        id: 'pane-artifact',
        kind: 'report',
        storage: 'memory',
        source: 'tool',
        status: 'available',
        title: 'Pane artifact',
        updatedAt: '2026-07-10T00:00:00Z',
        sizeBytes: 10,
      };
      const updatedArtifact = {
        ...artifact,
        title: 'Updated pane artifact',
        updatedAt: '2026-07-10T00:01:00Z',
        sizeBytes: 20,
      };
      const changedArtifact = {
        ...updatedArtifact,
        status: 'changed',
      };
      const mainArtifact = {
        id: 'main-artifact',
        kind: 'report',
        storage: 'memory',
        source: 'tool',
        status: 'available',
        title: 'Main artifact',
        updatedAt: '2026-07-10T00:00:00Z',
        sizeBytes: 10,
      };
      const paneScheduledTask = {
        id: 'pane-cron',
        toolCallId: 'pane-cron-call',
        title: 'Pane task',
        cron: '0 9 * * *',
        prompt: 'pane task prompt',
        recurring: true,
        durable: true,
        workspaceId: 'pane-ws',
      };
      const paneReviewChanges = [
        {
          path: 'notes.md',
          status: 'modified',
          toolCallId: 'tool-notes',
          isArtifact: false,
          diffs: [],
        },
      ];
      return React.createElement(
        'div',
        { 'data-testid': 'split-view-mock' },
        ...paneIds.map((paneId) =>
          React.createElement(
            'button',
            {
              key: paneId,
              'data-testid': `split-pane-${paneId}`,
              'data-pane-active': paneId === activePaneId ? '' : undefined,
              type: 'button',
              onClick: () => setSelectedPaneId(paneId),
            },
            paneId,
          ),
        ),
        // Surface the seed so a test can assert the App preserved / restored it.
        React.createElement(
          'span',
          { 'data-testid': 'split-initial' },
          (props.sessionIds ?? []).join(','),
        ),
        React.createElement(
          'span',
          { 'data-testid': 'split-voice-workspaces' },
          props.voiceWorkspaces === undefined
            ? 'legacy'
            : String(props.voiceWorkspaces.length),
        ),
        // Simulate the real SplitView reporting its live pane set up to the App.
        React.createElement(
          'button',
          {
            'data-testid': 'split-report-panes',
            type: 'button',
            onClick: () => props.onPanesChange?.(['s1', 's2', 's3']),
          },
          'report',
        ),
        React.createElement(
          'button',
          {
            'data-testid': 'split-remove-panes',
            type: 'button',
            onClick: () => props.onPanesChange?.([]),
          },
          'remove panes',
        ),
        React.createElement(
          'button',
          {
            'data-testid': 'split-report-artifact',
            type: 'button',
            onClick: () =>
              props.onPaneArtifactsChange?.('pane-session', [artifact]),
          },
          'artifact',
        ),
        React.createElement(
          'button',
          {
            'data-testid': 'split-report-updated-artifact',
            type: 'button',
            onClick: () =>
              props.onPaneArtifactsChange?.('pane-session', [updatedArtifact]),
          },
          'updated artifact',
        ),
        React.createElement(
          'button',
          {
            'data-testid': 'split-report-changed-artifact',
            type: 'button',
            onClick: () =>
              props.onPaneArtifactsChange?.('pane-session', [changedArtifact]),
          },
          'changed artifact',
        ),
        React.createElement(
          'button',
          {
            'data-testid': 'split-clear-artifacts',
            type: 'button',
            onClick: () => props.onPaneArtifactsChange?.('pane-session', []),
          },
          'clear artifacts',
        ),
        React.createElement(
          'button',
          {
            'data-testid': 'split-open-artifact',
            type: 'button',
            onClick: () =>
              props.onRightPanelOpen?.({
                id: 'artifact:pane-artifact:pane-session',
                kind: 'artifact',
                title: artifact.title,
                turnId: 'turn-1',
                artifactId: artifact.id,
                artifact,
                workspaceCwd: '/tmp/project',
                workspaceId: 'primary',
                sourceSessionId: 'pane-session',
                previewContent: '<p>stale</p>',
              }),
          },
          'open artifact',
        ),
        React.createElement(
          'button',
          {
            'data-testid': 'split-open-main-artifact',
            type: 'button',
            onClick: () =>
              props.onRightPanelOpen?.({
                id: 'artifact:main-artifact',
                kind: 'artifact',
                title: mainArtifact.title,
                turnId: 'turn-1',
                artifactId: mainArtifact.id,
                artifact: mainArtifact,
                workspaceCwd: '/tmp/project',
                workspaceId: 'primary',
              }),
          },
          'open main artifact',
        ),
        React.createElement(
          'button',
          {
            'data-testid': 'split-open-attachment-one',
            type: 'button',
            onClick: () =>
              props.onRightPanelOpen?.({
                id: 'attachment:shared.txt',
                kind: 'attachment',
                title: 'shared.txt',
                turnId: 'turn-1',
                data: new Blob(['one']),
                sourceSessionId: 'pane-session-1',
              }),
          },
          'open attachment one',
        ),
        React.createElement(
          'button',
          {
            'data-testid': 'split-open-attachment-two',
            type: 'button',
            onClick: () =>
              props.onRightPanelOpen?.({
                id: 'attachment:shared.txt',
                kind: 'attachment',
                title: 'shared.txt',
                turnId: 'turn-2',
                data: new Blob(['two']),
                sourceSessionId: 'pane-session-2',
              }),
          },
          'open attachment two',
        ),
        React.createElement(
          'button',
          {
            'data-testid': 'split-open-scheduled-task',
            type: 'button',
            onClick: () =>
              props.onRightPanelOpen?.({
                id: 'scheduled-task:pane-cron-call',
                kind: 'scheduled_task',
                title: 'Scheduled Tasks',
                turnId: 'turn-1',
                task: paneScheduledTask,
                workspaceCwd: '/tmp/pane',
                workspaceId: 'pane-ws',
                sourceSessionId: 'pane-session',
              }),
          },
          'open scheduled task',
        ),
        React.createElement(
          'button',
          {
            'data-testid': 'split-open-review',
            type: 'button',
            onClick: () =>
              props.onRightPanelOpen?.({
                id: 'review',
                kind: 'review',
                title: 'Review',
                turnId: 'turn-1',
                changes: paneReviewChanges,
                workspaceCwd: '/tmp/pane',
                workspaceId: 'pane-ws',
                sourceSessionId: 'pane-session',
              }),
          },
          'open review',
        ),
        React.createElement(
          'button',
          {
            'data-testid': 'split-open-monitor',
            type: 'button',
            onClick: () =>
              props.onOpenMonitor?.(
                {
                  kind: 'monitor',
                  id: 'monitor-1',
                  label: 'monitor-label',
                  description: 'watch pane logs',
                  status: 'running',
                  startTime: 1,
                  runtimeMs: 10,
                  command: 'tail -f pane.log',
                  eventCount: 1,
                  droppedLines: 0,
                  toolUseId: 'monitor-call',
                },
                'pane-session',
                mockSessionActions,
              ),
          },
          'open monitor',
        ),
        React.createElement(
          'button',
          {
            'data-testid': 'split-back',
            type: 'button',
            onClick: props.onExit,
          },
          'back',
        ),
        React.createElement(
          'span',
          { 'data-testid': 'split-has-header-actions' },
          props.renderPaneHeaderActions ? 'yes' : 'no',
        ),
        props.toolbarActions
          ? React.createElement(
              'div',
              { 'data-testid': 'split-toolbar-actions' },
              props.toolbarActions,
            )
          : null,
        // Surface the pane header actions so tests can drive them like a real
        // pane header would (the default action opens the token usage panel).
        props.renderPaneHeaderActions
          ? React.createElement(
              'div',
              { 'data-testid': 'split-header-actions' },
              props.renderPaneHeaderActions({
                sessionId: 's1',
                workspaceCwd: '/tmp/project',
                sessionActions: mockPaneSessionActions,
              }),
            )
          : null,
      );
    },
  };
});
// Capturing mock: stores the onRunPrompt handler (App's real runTaskManually)
// so tests can drive the manual-run orchestration directly, then renders a bare
// node like the other dialog mocks.
vi.doMock('../components/dialogs/ScheduledTasksDialog', async () => {
  const React = await import('react');
  return {
    ScheduledTasksDialog: (props: {
      onRunPrompt?: (
        prompt: string,
        sessionId: string | null,
        workspaceCwd?: string,
        isStale?: () => boolean,
      ) => Promise<void>;
      workspaces?: Array<{ id: string; cwd: string }>;
      lockedWorkspace?: { id: string; cwd: string; primary: boolean };
      currentSession?: {
        sessionId?: string;
        pendingInteractionCount?: number;
      };
      currentSessionSchedulingAvailable?: boolean;
      onError?: (error: unknown, fallback: string) => void;
    }) => {
      testState.latestScheduledTasksProps = props;
      return React.createElement('div');
    },
  };
});
vi.doMock('../components/dialogs/AutofixPrWatchesDialog', async () => {
  const React = await import('react');
  return {
    AutofixPrWatchesDialog: (props: {
      onRunPrompt?: (prompt: string, sessionId: string) => Promise<void>;
      onOpenSession?: (sessionId: string) => void;
      onStartWatch?: (request: {
        prompt: string;
        workspaceCwd?: string;
        sessionTitle?: string;
      }) => Promise<void>;
    }) => {
      testState.latestPrWatchesProps = props;
      return React.createElement('div');
    },
  };
});
// Capturing mock: stores App's real onCreateGoal / onOpenSession handlers so
// tests can drive the goal-creation orchestration without a daemon.
vi.doMock('../components/dialogs/GoalsDialog', async () => {
  const React = await import('react');
  return {
    GoalsDialog: (props: {
      onCreateGoal?: (
        condition: string,
        workspaceCwd?: string,
      ) => boolean | void | Promise<boolean | void>;
      onOpenSession?: (sessionId: string, workspaceCwd?: string) => void;
    }) => {
      testState.latestGoalsProps = props;
      return React.createElement('div');
    },
  };
});
vi.doMock('../components/artifacts/WorkspaceArtifactLibraryPage', async () => {
  const React = await import('react');
  return {
    WorkspaceArtifactLibraryPage: (props: {
      workspaceCwd?: string;
      onOpenSession?: (
        sessionId: string,
        archiveState: 'active' | 'archived',
      ) => void;
      onJumpToSessionArtifact?: (
        sessionId: string,
        artifactId: string,
        archiveState: 'active' | 'archived',
      ) => void;
    }) => {
      testState.latestArtifactLibraryProps = props;
      return React.createElement('div', {
        'data-testid': 'workspace-artifact-library-mock',
      });
    },
  };
});
vi.doMock('../components/workflows/WorkflowRunsPage', async () => {
  const React = await import('react');
  return {
    WorkflowRunsPage: (props: {
      onCreateViaChat?: () => void;
      onWorkflowRunStarted?: () => void;
    }) => {
      testState.latestWorkflowRunsProps = props;
      return React.createElement('div', {
        'data-testid': 'workflow-runs-content',
      });
    },
  };
});
vi.doMock('../components/extensions/ExtensionsManagerPage', async () => {
  const React = await import('react');
  return {
    ExtensionsManagerPage: (props: {
      onClose: () => void;
      initialFocusRef?: React.Ref<HTMLHeadingElement>;
      embedded?: unknown;
      managed?: {
        provider: ManagedAgentProvider;
        sessionId?: string;
        workspaceId?: string;
      };
    }) =>
      React.createElement(
        'div',
        {
          'data-testid': 'extensions-manager-page',
          'data-managed-provider': props.managed?.provider.storageKey,
          'data-managed-session': props.managed?.sessionId,
          'data-managed-workspace': props.managed?.workspaceId,
        },
        React.createElement(
          'h1',
          {
            ref: props.initialFocusRef,
            tabIndex: -1,
            'data-testid': 'extensions-manager-heading',
          },
          'Manage extensions',
        ),
        React.createElement('button', {
          'data-testid': 'extensions-manager-back',
          onClick: props.onClose,
        }),
      ),
  };
});
mockComponent('../components/dialogs/ThemeDialog', 'ThemeDialog');
mockComponent(
  '../components/dialogs/DeleteSessionDialog',
  'DeleteSessionDialog',
);
mockComponent(
  '../components/dialogs/ReleaseSessionDialog',
  'ReleaseSessionDialog',
);
mockComponent('../components/dialogs/RewindDialog', 'RewindDialog');
vi.doMock('../components/agents/AgentsManagerPage', async () => {
  const React = await import('react');
  return {
    AgentsManagerPage: (props: {
      onClose?: () => void;
      onMentionAgent?: (name: string) => void;
    }) =>
      React.createElement(
        'div',
        { 'data-testid': 'agents-manager-page' },
        React.createElement(
          'button',
          {
            type: 'button',
            'data-testid': 'mock-mention-agent',
            onClick: () => props.onMentionAgent?.('helper-agent'),
          },
          'Mention agent',
        ),
      ),
  };
});
mockComponent('../components/messages/MemoryMessage', 'MemoryMessage');
vi.doMock('../components/messages/AuthMessage', async () => {
  const React = await import('react');
  const { DialogShell } = await import('../components/dialogs/DialogShell');
  const { useI18n } = await import('../i18n');
  return {
    AuthMessage: (props: { dialog?: boolean; onClose?: () => void }) => {
      const { t } = useI18n();
      return props.dialog
        ? React.createElement(
            DialogShell,
            { title: t('auth.title'), onClose: props.onClose ?? vi.fn() },
            React.createElement(
              'button',
              {
                type: 'button',
                'data-testid': 'auth-dialog-close',
                onClick: props.onClose,
              },
              'Close',
            ),
          )
        : React.createElement('div');
    },
  };
});
// Record keyboardActive so app-level tests can assert the overlay is told to
// grab focus when it becomes topmost (the actual focus lives in the real
// components, covered by their own unit tests).
vi.doMock('../components/messages/ToolApproval', async () => {
  const React = await import('react');
  return {
    ToolApproval: (props: {
      keyboardActive?: boolean;
      disabled?: boolean;
      planTodos?: Array<{ id: string }>;
      planExecutionMode?: string;
      onConfirm?: (id: string, selectedOption: string) => void | Promise<void>;
    }) => {
      testState.latestToolApprovalDisabled = props.disabled ?? false;
      testState.latestToolApprovalKeyboardActive = props.keyboardActive ?? null;
      testState.toolApprovalKeyboardActiveHistory.push(
        props.keyboardActive ?? null,
      );
      testState.latestToolApprovalPlanTodos = props.planTodos ?? [];
      // Captured so app-level tests can drive the overlay's confirm path and
      // observe the promise contract the real component re-arms on.
      testState.latestToolApprovalOnConfirm = props.onConfirm ?? null;
      return React.createElement('div', {
        'data-web-shell-permission-panel': '',
        'data-plan-execution-mode': props.planExecutionMode,
      });
    },
  };
});
vi.doMock('../components/messages/AskUserQuestion', async () => {
  const React = await import('react');
  return {
    AskUserQuestion: (props: {
      keyboardActive?: boolean;
      onConfirm: (
        id: string,
        selectedOption: string,
        answers?: Record<string, string>,
      ) => boolean | void | Promise<boolean | void>;
      onError: (error: unknown, fallback: string) => void;
      onAskDetails?: () => void;
    }) => {
      testState.latestAskUserQuestionKeyboardActive =
        props.keyboardActive ?? null;
      testState.askUserKeyboardActiveHistory.push(props.keyboardActive ?? null);
      testState.latestAskUserQuestionOnConfirm = props.onConfirm;
      testState.latestAskUserQuestionOnError = props.onError;
      testState.latestAskUserQuestionOnAskDetails = props.onAskDetails ?? null;
      return React.createElement('div', { 'data-web-shell-ask-panel': '' });
    },
  };
});
vi.doMock('../components/messages/TasksStatusMessage', async () => {
  const React = await import('react');
  const actual = await vi.importActual<
    typeof import('../components/messages/TasksStatusMessage')
  >('../components/messages/TasksStatusMessage');
  return {
    shellTaskPanelTitle: actual.shellTaskPanelTitle,
    TasksStatusMessage: (props: {
      planTodos?: Array<{ id: string }>;
      agentTools?: Array<{ callId: string }>;
      includeWorkflows?: boolean;
      onWorkflowRunStarted?: () => void;
      onOpenMonitor?: (task: DaemonSessionMonitorTaskStatus) => void;
    }) => {
      testState.latestTasksStatusProps = props;
      return React.createElement('div');
    },
    MonitorTaskDetail: () => React.createElement('div'),
    ShellTaskDetail: (props: { task: DaemonSessionShellTaskStatus }) =>
      React.createElement(
        'div',
        null,
        `${props.task.command} ${props.task.cwd}`,
      ),
  };
});
vi.doMock('../monitorDetailsContext', async () => {
  const React = await import('react');
  return {
    MonitorDetailsProvider: (props: {
      onOpen: (tool: {
        callId: string;
        toolName: string;
        status: 'completed';
      }) => Promise<boolean>;
      children: React.ReactNode;
    }) => {
      testState.latestMonitorDetailsOnOpen = props.onOpen;
      return React.createElement(React.Fragment, null, props.children);
    },
  };
});
vi.doMock('../components/messages/BtwMessage', async () => {
  const React = await import('react');
  return {
    BtwMessage: (props: {
      question: string;
      answer: string;
      isPending: boolean;
    }) => {
      testState.latestBtwMessageProps = props;
      return React.createElement('div');
    },
  };
});
vi.doMock('../components/terminal/TerminalPanel', async () => {
  const React = await import('react');
  return {
    releaseDetachedWebTerminal: mockReleaseDetachedWebTerminal,
    releaseWebTerminal: mockReleaseWebTerminal,
    TerminalPanel: (props: {
      terminalId: string;
      cwd?: string;
      enabled?: boolean;
      unavailable?: boolean;
      onUnavailable?: (
        id: string,
        unavailable: boolean,
        replayedExit?: boolean,
      ) => void;
      onLive?: (id: string) => () => void;
    }) => {
      testState.terminalPanelProps.set(props.terminalId, props);
      return React.createElement('div', {
        'data-testid': 'terminal-panel',
        'data-web-terminal': '',
        'data-terminal-id': props.terminalId,
        'data-enabled': String(props.enabled !== false),
        'data-unavailable': String(Boolean(props.unavailable)),
      });
    },
  };
});
vi.doMock('../components/QueuedPromptDisplay', async (importOriginal) => {
  const React = await import('react');
  const actual =
    await importOriginal<typeof import('../components/QueuedPromptDisplay')>();
  return {
    QueuedPromptDisplay: (props: Record<string, unknown>) => {
      testState.latestQueuedPromptDisplayProps = props;
      return testState.renderRealQueuedPromptDisplay
        ? React.createElement(actual.QueuedPromptDisplay, props as never)
        : React.createElement('div');
    },
  };
});
// Agents' live runs read the daemon over fetch + SSE; inert here so a test
// that turns collaboration on opens no real connection. The mention spy
// lets navigation tests pin release-after-dispatch ordering.
const mentionApiSpy = vi.fn(() => Promise.resolve({ recordId: '', runs: [] }));
vi.doMock('../components/workspace-agents/session-agents-api', () => ({
  createSessionAgentsHttpApi: () => ({
    listRuns: () => testState.sessionAgentListRuns(),
    mention: mentionApiSpy,
    cancelRun: () => Promise.resolve({}),
    stopAll: () => Promise.resolve({}),
    respondToPermission: () => Promise.resolve({}),
    subscribe: () => () => {},
  }),
}));

const {
  App,
  getTaskActivityKey,
  getEnvironmentAgentTasks,
  mergeAgentTrace,
  canArchiveSideTaskSummary,
  mergeMonitorTaskSnapshot,
  mergeSideTaskCatalog,
} = await import('../App');
const { McpStatusMessage } = await import(
  '../components/messages/McpStatusMessage'
);
const { I18nProvider } = await import('../i18n');
const { SessionSearchDialog } = await import(
  '../components/sidebar/SessionSearchDialog'
);

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

/** A live workflow run with no tool call in the transcript. */
const unlinkedWorkflowTask: DaemonSessionWorkflowTaskStatus = {
  kind: 'workflow',
  id: 'workflow-unlinked',
  label: 'review-and-fix',
  description: 'Review and fix',
  status: 'running',
  startTime: 1,
  runtimeMs: 10,
  isBackgrounded: true,
  currentPhase: null,
  phaseVisits: [],
  dispatches: [],
  agentsDispatched: 0,
  agentsCompleted: 0,
  tokensSpent: 0,
  tokenBudgetTotal: null,
  recentLogs: [],
  pendingApprovalCount: 0,
};

async function renderOpenSource(overrides: Partial<SessionSource> = {}) {
  const source: SessionSource = {
    id: 'source-1',
    title: 'Old source title',
    kind: 'link',
    locator: { type: 'url', url: 'https://example.com' },
    createdAt: '2026-09-07T00:00:00Z',
    updatedAt: '2026-09-07T00:00:00Z',
    ...overrides,
  };
  mockConnection.capabilities.features = ['session_sources'];
  mockWorkspace.capabilities = {
    workspaceCwd: '/tmp/project',
    workspaces: [
      { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
    ],
  } as typeof mockWorkspace.capabilities;
  mockSessionActions.listSources.mockResolvedValue({
    revision: 1,
    sources: [source],
  });
  const view = renderApp({ environmentPanel: { items: ['sources'] } });
  await flush();
  await act(async () =>
    view.container
      .querySelector<HTMLButtonElement>(
        'button[aria-label="Toggle environment information"]',
      )
      ?.click(),
  );
  await flush();
  expect(mockSessionActions.listSources).toHaveBeenCalled();
  const sourceButton = view.container.querySelector<HTMLButtonElement>(
    '[data-testid="sources-section"] button[aria-label="Open source Old source title"]',
  );
  expect(sourceButton).not.toBeNull();
  await act(async () => sourceButton?.click());
  await flush();
  expect(
    view.container.querySelector('aside[aria-label="Right panel"]'),
  ).not.toBeNull();
  return { ...view, source };
}

function renderApp(
  props: React.ComponentProps<typeof App> = {},
  notificationTarget?: EventTarget,
  standalone = false,
  urlNavigation = false,
  availability?: ReturnType<typeof offlineDaemon>['availability'],
  strictMode = false,
): {
  container: HTMLElement;
  rerender: (nextProps?: React.ComponentProps<typeof App>) => void;
  unmount: () => void;
} {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const doRender = (nextProps: React.ComponentProps<typeof App> = props) => {
    act(() => {
      const content = (
        <StandaloneContext.Provider value={standalone}>
          <TurnNotificationNavigationContext.Provider
            value={notificationTarget}
          >
            {urlNavigation ? (
              <WebShellNavigationBoundary options={{}} externalTarget={{}}>
                {(target, onChange) => (
                  <App
                    sidebar={{ enabled: true }}
                    header={{}}
                    {...nextProps}
                    {...target}
                    onSessionIdChange={onChange}
                  />
                )}
              </WebShellNavigationBoundary>
            ) : (
              <App sidebar={{ enabled: true }} header={{}} {...nextProps} />
            )}
          </TurnNotificationNavigationContext.Provider>
        </StandaloneContext.Provider>
      );
      const tree = availability ? (
        <DaemonAvailabilityContext.Provider value={availability}>
          {content}
        </DaemonAvailabilityContext.Provider>
      ) : (
        content
      );
      root.render(strictMode ? <StrictMode>{tree}</StrictMode> : tree);
    });
  };
  doRender(props);
  const entry = { root, container };
  mounted.push(entry);
  const unmount = () => {
    const index = mounted.indexOf(entry);
    if (index >= 0) mounted.splice(index, 1);
    act(() => root.unmount());
    container.remove();
  };
  return { container, rerender: doRender, unmount };
}

async function flush(): Promise<void> {
  await act(async () => {
    await vi.dynamicImportSettled();
  });
}

async function clickSubmit(container: HTMLElement): Promise<void> {
  await act(async () => {
    container
      .querySelector<HTMLButtonElement>('[data-testid="submit"]')
      ?.click();
    await Promise.resolve();
  });
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value?: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value?: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = (value) => res(value as T | PromiseLike<T>);
    reject = rej;
  });
  return { promise, resolve, reject };
}

function skillCommandFixture(name: string, description: string) {
  return {
    name,
    description,
    source: 'skill',
    raw: {
      name,
      description,
      input: null,
      _meta: { source: 'skill' },
    },
  };
}

function emitSkillMutation(
  id: string,
  skills: Array<{ name: string; enabled: boolean }>,
  activation: 'applied' | 'deferred' | 'partial' = 'partial',
  sessionsRefreshed = activation === 'applied' ? 1 : 0,
): void {
  const mutation = {
    id,
    kind: 'skill_toggle' as const,
    skills,
    activation,
    sessionsRefreshed,
    sessionsFailed: activation === 'partial' ? 1 : 0,
  };
  const cwd = mockConnection.workspaceCwd;
  const previousByCwd = testState.workspaceEventSignals.skillMutationsByCwd;
  const existing = previousByCwd?.[cwd] ?? [];
  testState.workspaceEventSignals = {
    ...testState.workspaceEventSignals,
    skillsVersion: testState.workspaceEventSignals.skillsVersion + 1,
    lastSkillMutation: mutation,
    skillMutationsByCwd: {
      ...previousByCwd,
      [cwd]: existing.some((entry) => entry.id === mutation.id)
        ? existing
        : [...existing, mutation],
    },
  };
}

function emitPartialSkillMutation(
  id: string,
  skills: Array<{ name: string; enabled: boolean }>,
): void {
  emitSkillMutation(id, skills, 'partial');
}

function visibleRecapTexts(): string[] {
  return (testState.latestMessageListProps?.messages ?? []).flatMap(
    (message) =>
      message.role === 'system' && message.source === 'recap'
        ? [message.content]
        : [],
  );
}

function recapSetting(effective: boolean): DaemonSettingDescriptor {
  return {
    key: 'general.showSessionRecap',
    type: 'boolean',
    label: 'Show Session Recap',
    category: 'General',
    requiresRestart: false,
    default: false,
    values: { effective },
  };
}

function mockRecapAwayCycle() {
  let hidden = false;
  let now = 1;
  vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  return () => {
    hidden = true;
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    now += 3 * 60 * 1000;
    testState.blocks.push({
      kind: 'assistant',
      id: `reply-${now}`,
      text: `Progress ${now}`,
    });
    hidden = false;
    act(() => document.dispatchEvent(new Event('visibilitychange')));
  };
}

async function triggerAutoRecap({
  supported = true,
  enabled = true,
  draft,
}: {
  draft?: string;
  supported?: boolean;
  enabled?: boolean;
} = {}): Promise<{
  recap: ReturnType<
    typeof deferred<{ sessionId: string; recap: string | null }>
  >;
  container: HTMLElement;
  rerender: (nextProps?: React.ComponentProps<typeof App>) => void;
  returnFromAway: () => void;
}> {
  const recap = deferred<{ sessionId: string; recap: string | null }>();
  mockSessionActions.recapSession.mockReturnValueOnce(recap.promise);
  mockConnection.capabilities.features = supported ? ['session_recap'] : [];
  mockWorkspace.capabilities = {
    workspaces: [{ id: 'primary', cwd: '/tmp/project', primary: true }],
  };
  testState.settings = [recapSetting(enabled)];
  testState.blocks = [{}, {}, {}, {}];
  const returnFromAway = mockRecapAwayCycle();
  const { container, rerender } = renderApp();
  await flush();
  if (draft !== undefined) {
    act(() => testState.latestChatEditorProps?.onInputTextChange?.(draft));
  }
  returnFromAway();
  expect(mockSessionActions.recapSession).toHaveBeenCalledTimes(
    supported && enabled ? 1 : 0,
  );
  return { recap, container, rerender, returnFromAway };
}

// A transcript block shaped like extractPendingPermission() expects. Defaults to
// a non-AskUserQuestion tool (→ pendingToolApproval); pass toolName
// 'ask_user_question' to exercise the pendingAskUserApproval branch instead.
// isAskUserPermission() classifies by rawInput.questions being a non-empty
// array, so the ask-user variant carries a toolCall.input.questions payload
// (getPermissionRawInput reads toolCall.input) — a bare toolName isn't enough.
function makePendingPermissionBlock(
  overrides: {
    requestId?: string;
    resolved?: boolean;
    toolName?: string;
    kind?: string;
    todoPlan?: { planId: string; sourceCallId: string };
    options?: Array<{
      optionId: string;
      label: string;
      raw: Record<string, unknown>;
    }>;
    content?: unknown[];
    rawInput?: Record<string, unknown>;
  } = {},
): unknown {
  const toolName = overrides.toolName ?? 'run_shell_command';
  const isAskUser = toolName === 'ask_user_question';
  return {
    kind: 'permission',
    resolved: overrides.resolved ?? false,
    requestId: overrides.requestId ?? 'req-1',
    sessionId: 'session-1',
    title: 'Run ls',
    toolCall: {
      toolCallId: 'tc-1',
      kind: overrides.kind ?? (isAskUser ? 'other' : 'execute'),
      _meta: {
        toolName,
        ...(overrides.todoPlan ? { qwenTodoApproval: overrides.todoPlan } : {}),
      },
      ...(overrides.content ? { content: overrides.content } : {}),
      ...(overrides.rawInput ? { rawInput: overrides.rawInput } : {}),
      ...(isAskUser
        ? { input: { questions: [{ question: 'Pick one', options: [] }] } }
        : {}),
    },
    options: overrides.options ?? [
      { optionId: 'proceed_once', label: 'Allow', raw: {} },
      { optionId: 'cancel', label: 'Reject', raw: {} },
    ],
  };
}

function makePlanPermissionBlock() {
  return makePendingPermissionBlock({
    toolName: 'exit_plan_mode',
    kind: 'switch_mode',
    options: [
      {
        optionId: 'restore_previous',
        label: 'Approve',
        raw: { kind: 'allow_once' },
      },
      {
        optionId: 'cancel',
        label: 'Continue planning',
        raw: { kind: 'reject_once' },
      },
    ],
  });
}

beforeEach(() => {
  mcpAppMessageHost.current = undefined;
  testState.turnChoices = [];
  testState.turnLocations.clear();
  testState.provisionalTurns = [];
  testState.promptStatus = 'idle';
  testState.notices = [];
  testState.dismissNotice.mockReset();
  // Split persistence uses sessionStorage; clear it so one test's split doesn't
  // auto-restore into the next test's App mount.
  try {
    sessionStorage.clear();
    window.localStorage?.removeItem('qwen-code-web-shell-chat-width');
  } catch {
    // Web storage may be unavailable under storage-disabled jsdom contexts.
  }
  mockReleaseWebTerminal.mockReset();
  mockReleaseDetachedWebTerminal.mockReset();
  localStorage.removeItem('qwen-code-web-shell-environment-panel-open');
  localStorage.removeItem('qwen-code-web-shell-right-panel-state');
  localStorage.removeItem('qwen-code-web-shell-details-children');
  Object.defineProperty(document, 'hidden', {
    configurable: true,
    get: () => false,
  });
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    // Query-aware: report a large screen (min-width matches) so the Session
    // Overview entry point is available, while keeping the mobile (max-width)
    // query false as the other tests expect.
    value: vi.fn().mockImplementation((query: string) => ({
      matches: typeof query === 'string' && query.includes('min-width'),
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  });
  mockConnection.sessionId = 'session-1';
  mockConnection.clientId = 'client-1';
  mockConnection.sessionContext = undefined;
  mockConnection.context = undefined;
  mockConnection.workspaceCwd = '/tmp/project';
  mockConnection.status = 'connected';
  mockConnection.retainedWorktree = undefined;
  mockConnection.runtimeStopped = false;
  mockConnection.displayName = 'Session One';
  mockConnection.titleSource = undefined;
  mockConnection.currentMode = 'default';
  mockConnection.planExecutionMode = undefined;
  mockConnection.currentModel = 'qwen';
  mockConnection.providers = undefined;
  mockConnection.models = [{ id: 'qwen', label: 'Qwen' }];
  mockConnection.error = undefined;
  mockConnection.errorStatus = undefined;
  mockConnection.missingSession = false;
  mockConnection.commands = [];
  mockConnection.skills = [];
  mockConnection.supportedCommands = undefined;
  mockConnection.loadingTranscript = false;
  mockConnection.catchingUp = false;
  mockConnection.capabilities = {
    qwenCodeVersion: '1.2.3',
    features: [],
  };
  mockConnection.gitBranch = undefined;
  mockConnection.gitStatus = undefined;
  const usageConnection = mockConnection as typeof mockConnection & {
    tokenCount?: number;
    contextWindow?: number;
  };
  usageConnection.tokenCount = undefined;
  usageConnection.contextWindow = undefined;
  mockConnection.backgroundTurn = undefined;
  // A loaded session always carries a Goal snapshot; tests that exercise the
  // hydration window (goalState still unknown) set it back to undefined.
  mockConnection.goalState = { v: 2, activity: 'idle', goal: null };
  mockConnection.standaloneSession = undefined;
  testState.ownerVersion = 0;
  testState.workspaceRuntime = undefined;
  testState.recoveryVersion = 0;
  testState.workspaceEventSignals = {
    artifactsVersion: 0,
    sourcesVersion: 0,
    extensionsVersion: 0,
    skillsVersion: 0,
    subSessionTaskVersions: undefined,
    lastSkillMutation: undefined,
    skillMutationsByCwd: undefined,
  };
  mockWorkspace.capabilities = {
    workspaces: [{ id: 'primary', cwd: '/workspace', primary: true }],
  };
  mockWorkspace.baseUrl = '';
  mockWorkspace.workspaceCwd = undefined;
  mockUseWorkspaceSessionLiveState.mockClear();
  mockUseDaemonSessionActivityBridge.mockReset();
  mockUseDaemonSessionActivityBridge.mockImplementation(() => ({
    hasActivePrompt: testState.sessionHasActivePrompt,
    activeWorkState: undefined,
  }));
  mockUseDaemonActivePromptBridge.mockReset();
  mockUseDaemonActivePromptBridge.mockImplementation(
    () => testState.sessionHasActivePrompt,
  );
  mockPeekSessionCatalogDisplayName.mockReset();
  mockPeekSessionCatalogDisplayName.mockReturnValue(undefined);
  mockWorkspace.status = 'connected';
  mockWorkspace.brand = undefined;
  mockWorkspace.brandSettled = false;
  mockWorkspace.refreshCapabilities.mockReset();
  mockWorkspace.refreshCapabilities.mockResolvedValue(
    mockWorkspace.capabilities,
  );
  mockWorkspace.refreshBrand.mockReset();
  mockWorkspace.client.workspaceAcpPreheat
    .mockReset()
    .mockResolvedValue({ ready: true });
  mockWorkspace.client.liveSetupStatus
    .mockReset()
    .mockResolvedValue({ enabled: false, install: { state: 'missing' } });
  approvalModesProbe.setting = undefined;
  mockWorkspace.client.workspaceJsonRequest.mockReset();
  mockWorkspace.client.workspaceByCwd.mockReset();
  mockWorkspace.client.workspaceByCwd.mockImplementation(() => ({
    modelConfigurations: vi.fn().mockResolvedValue({ models: [] }),
    getSessionToolCalls: mockWorkspace.client.getSessionToolCalls,
    getSessionTurnIndexPage: mockWorkspace.client.getSessionTurnIndexPage,
    getSessionTranscriptPage: mockWorkspace.client.getSessionTranscriptPage,
    workspaceGit: vi.fn().mockResolvedValue({ branch: 'main' }),
    workspaceSkills: mockWorkspaceActions.loadSkillsStatus,
    workspaceGitHubPullRequests: vi.fn().mockResolvedValue({
      v: 1,
      workspaceCwd: '/workspace',
      available: true,
      pullRequests: [],
    }),
    workspaceGitHubResolvePullRequest: vi.fn().mockResolvedValue({
      v: 1,
      workspaceCwd: '/workspace',
      status: 'error',
      reason: 'failed',
    }),
    updateSessionMetadata: vi.fn().mockResolvedValue({
      sessionId: 'session-1',
      prs: [],
    }),
    setWorkspaceSetting: qualifiedSetWorkspaceSetting,
    unsetWorkspaceSetting: qualifiedUnsetWorkspaceSetting,
    updateModelConfiguration: vi
      .fn()
      .mockResolvedValue({ updated: true, requiresRestart: true }),
    updateModelContextWindow: vi
      .fn()
      .mockResolvedValue({ updated: true, requiresRestart: true }),
    testModelConnection: vi
      .fn()
      .mockResolvedValue({ ok: true, code: 'ok', message: 'Connected' }),
    deleteModel: vi.fn().mockResolvedValue({
      removed: true,
      clearedActiveModel: false,
      requiresRestart: false,
    }),
  }));
  mockWorkspace.client.workspaceById.mockClear();
  mockWorkspace.client.sessionStatus.mockReset();
  mockWorkspace.client.sessionStatus.mockResolvedValue({
    workspaceCwd: '/tmp/project',
  });
  mockWorkspace.client.sessionSupportedCommands.mockReset();
  mockWorkspace.client.sessionSupportedCommands.mockResolvedValue({
    v: 1,
    sessionId: 'session-1',
    availableCommands: [],
    availableSkills: [],
  });
  mockWorkspace.client.startLive.mockReset();
  mockWorkspace.client.startLive.mockResolvedValue({
    v: 1,
    available: true,
    state: 'listening',
    shortcut: 'Command+Q',
  });
  mockWorkspace.client.getStandaloneSession.mockReset();
  mockWorkspace.client.getStandaloneSession.mockResolvedValue({
    sessionId: 'session-1',
    sourceType: 'standalone',
    context: { kind: 'standalone' },
    isArchived: false,
  });
  mockWorkspace.client.listWorkspaceSessions.mockReset();
  mockWorkspace.client.listWorkspaceSessions.mockResolvedValue([]);
  // Details tests opt into an active-side-task list via listWorkspaceSessionsPage;
  // drop it so loadSessionCatalogOnce falls back to listWorkspaceSessions again.
  delete (mockWorkspace.client as Record<string, unknown>)
    .listWorkspaceSessionsPage;
  mockWorkspace.client.archiveSessionsData.mockReset();
  mockWorkspace.client.archiveSessionsData.mockResolvedValue({
    archived: [],
    alreadyArchived: [],
    resolvedConflicts: [],
    notFound: [],
    errors: [],
  });
  mockWorkspace.client.unarchiveSessionsData.mockReset();
  mockWorkspace.client.unarchiveSessionsData.mockResolvedValue({
    unarchived: [],
    alreadyActive: [],
    resolvedConflicts: [],
    notFound: [],
    errors: [],
  });
  mockWorkspace.client.createSideTaskSession.mockReset();
  mockWorkspace.client.createSideTaskSession.mockImplementation(
    () => new Promise(() => undefined),
  );
  mockWorkspace.client.detachSession.mockReset();
  mockWorkspace.client.detachSession.mockResolvedValue(undefined);
  mockWorkspace.client.getSessionToolCalls.mockReset();
  mockWorkspace.client.getSessionTurnIndexPage.mockReset();
  mockWorkspace.client.getSessionTurnIndexPage.mockResolvedValue({
    snapshot: 'snapshot',
    start: 0,
    totalTurns: 0,
    turns: [],
  });
  mockWorkspace.client.getSessionTranscriptPage.mockReset();
  mockWorkspace.client.getSessionTranscriptPage.mockResolvedValue({
    v: 1,
    sessionId: 'session-1',
    events: [],
    hasMore: false,
  });
  mockWorkspace.client.sessionTasks.mockReset();
  mockWorkspace.client.sessionTasks.mockResolvedValue({
    v: 1,
    sessionId: 'session-1',
    tasks: [],
  });
  mockWorkspace.client.sessionAgents.mockReset();
  mockWorkspace.client.sessionAgents.mockResolvedValue({
    v: 1,
    sessionId: 'session-1',
    tasks: [],
  });
  mockWorkspace.client.sessionAgentTrace.mockReset();
  mockWorkspace.client.sessionAgentTrace.mockResolvedValue({
    v: 1,
    sessionId: 'session-1',
    nodes: [],
    rootAgentIds: [],
    warnings: [],
  });
  mockWorkspace.client.listSessionArtifacts.mockReset();
  mockWorkspace.client.listSessionArtifacts.mockResolvedValue({
    v: 1,
    sessionId: 'session-1',
    artifacts: [],
    generatedAt: '2026-08-26T00:00:00.000Z',
    limits: { maxArtifacts: 100 },
  });
  mockWorkspace.client.readSessionArtifactContent.mockReset();
  mockWorkspace.client.readSessionArtifactContent.mockResolvedValue(
    '<h1>Saved version</h1>',
  );
  mockWorkspace.client.sessionStats.mockReset();
  mockWorkspace.client.sessionStats.mockResolvedValue({});
  mockWorkspace.client.sessionContextUsage.mockReset();
  mockWorkspace.client.sessionContextUsage.mockResolvedValue({});
  mockWorkspace.client.sessionReport.get
    .mockReset()
    .mockResolvedValue({ revision: 0, document: null });
  mockWorkspace.client.sessionReport.put.mockReset();
  mockWorkspace.client.sessionReport.delete.mockReset();
  mockWorkspace.client.sessionReport.discard.mockReset();
  mockWorkspace.client.sessionReport.preview.mockReset();
  mockPaneSessionActions.getStats.mockReset();
  mockPaneSessionActions.getStats.mockResolvedValue({});
  mockPaneSessionActions.getContextUsage.mockReset();
  mockPaneSessionActions.getContextUsage.mockResolvedValue(paneContextFixture);
  mockWorkspace.client.sessionTaskCancel.mockReset();
  mockWorkspace.client.sessionTaskCancel.mockResolvedValue({ cancelled: true });
  mockWorkspace.client.sessionTaskRuntime.mockReset();
  mockWorkspace.client.sessionTaskRuntime.mockResolvedValue({
    v: 1,
    sessionId: 'session-1',
    taskId: '',
    runtime: null,
  });
  mockWorkspace.client.renameStandaloneSession.mockReset();
  mockWorkspace.client.renameStandaloneSession.mockResolvedValue(undefined);
  mockWorkspace.client.unarchiveStandaloneSessions.mockReset();
  mockWorkspace.client.unarchiveStandaloneSessions.mockResolvedValue({
    unarchived: [],
    alreadyActive: [],
    notFound: [],
    errors: [],
  });
  mockWorkspace.client.repairStandaloneSessionDirectory.mockReset();
  mockWorkspace.client.repairStandaloneSessionDirectory.mockResolvedValue(
    undefined,
  );
  for (const method of Object.values(sessionCatalogController)) {
    method.mockReset();
  }
  mockWorkspace.client.resolveSubagentSession.mockReset();
  mockWorkspace.client.resolveSubagentSession.mockRejectedValue(
    new Error('Subagent details unavailable'),
  );
  testState.prompt = 'hello';
  testState.chatEditorShellMode = false;
  testState.chatEditorTags = [];
  testState.promptDraftHistory = [];
  testState.shellDraftHistory = [];
  testState.inputAnnotations = undefined;
  testState.promptImages = undefined;
  testState.streamingState = 'idle';
  testState.sessionHasActivePrompt = false;
  testState.blocks = [];
  testState.liveBlocks = undefined;
  testState.snapshotCallOptions = [];
  testState.messages = [];
  testState.streamingTailMessages = undefined;
  testState.queuedPromptHoldHistory = [];
  testState.queuedPrompts = [];
  testState.latestQueuedPromptDisplayProps = null;
  testState.renderRealQueuedPromptDisplay = false;
  testState.transcriptHasMore = false;
  testState.promptSettledListeners.clear();
  testState.transcriptListeners.clear();
  testState.queuedPromptStreamingState = 'idle';
  testState.queuedPromptSessionHasActivePrompt = false;
  testState.chatEditorRenderCount = 0;
  testState.latestChatEditorProps = null;
  testState.latestCommandPalette = null;
  testState.latestSidebarSelectedWorkspaceCwd = undefined;
  testState.latestSidebarOnLoadSession = undefined;
  testState.latestSidebarOnSelectWorkspace = undefined;
  testState.latestModelPicker = undefined;
  testState.latestArtifactCustomization = undefined;
  testState.onChatEditorLayout = null;
  testState.latestToastHostElevated = false;
  testState.latestToastHostToasts = [];
  testState.toastHosts = [];
  testState.toastRequestScopes = [];
  testState.latestTaskChipsTasks = null;
  testState.latestTaskChipsIncludeAgents = null;
  testState.latestTaskChipsOnSelectTask = null;
  testState.latestTaskChipsIsTaskOpen = null;
  testState.latestTaskChipsOnExplainTask = null;
  testState.latestTaskChipsOnReturnToInput = null;
  testState.latestTaskChipsMainPromptIdle = null;
  testState.latestTaskChipsOnCancelTask = null;
  testState.latestTaskChipsListContainerRef = null;
  testState.latestTaskChipsSessionKey = null;
  testState.latestTaskChipsSubSessionFleet = null;
  testState.latestTaskChipsTaskSnapshotAt = undefined;
  testState.latestMessageListProps = null;
  testState.backgroundDetails = undefined;
  testState.openSessionFromReply = undefined;
  testState.openTurnCalls = undefined;
  testState.daemonStatusCards = undefined;
  testState.capturedHostOwnsArtifactPreview = undefined;
  testState.capturedAssistantFeedback = undefined;
  testState.messageListIsMessageSettled = undefined;
  testState.latestBtwMessageProps = null;
  testState.latestAddWorkspaceDialogProps = null;
  testState.onSidebarSnapshotChange = undefined;
  testState.latestSessionOverviewProps = null;
  testState.latestPluginManagerProps = null;
  testState.latestChannelsManagerProps = null;
  testState.onOpenGitPrs = undefined;
  testState.openPrConsole = undefined;
  testState.sendStackSyncFollowUp = undefined;
  testState.onOpenWorkspaceManagement = undefined;
  testState.latestToolApprovalKeyboardActive = null;
  testState.toolApprovalKeyboardActiveHistory = [];
  testState.latestToolApprovalPlanTodos = [];
  testState.latestToolApprovalOnConfirm = null;
  testState.latestAskUserQuestionKeyboardActive = null;
  testState.askUserKeyboardActiveHistory = [];
  testState.latestTodoPanelTodos = [];
  testState.latestTodoPanelOnOpen = null;
  testState.latestTasksStatusProps = null;
  testState.latestAskUserQuestionOnError = null;
  testState.latestAskUserQuestionOnConfirm = null;
  testState.latestAskUserQuestionOnAskDetails = null;
  testState.latestBackgroundTasksRefreshTrigger = null;
  testState.latestHasRunningBackgroundTasks = false;
  testState.latestBackgroundTasksOnSnapshotReceived = null;
  testState.backgroundTasks = [];
  testState.sessionScheduledTasks = undefined;
  testState.latestMonitorDetailsOnOpen = null;
  testState.settings = [];
  testState.settingsByWorkspace = {};
  testState.settingsLoading = false;
  testState.settingsReloading = false;
  testState.providers = [];
  testState.settingsError = undefined;
  testState.latestSettingsHookOptions = undefined;
  testState.latestProvidersHookOptions = undefined;
  testState.latestScopedProvidersHookOptions = undefined;
  testState.providersByWorkspace = {};
  testState.providersLoading = false;
  testState.providersError = undefined;
  testState.providersLoadingByWorkspace = {};
  testState.providersErrorByWorkspace = {};
  testState.modelDialogDefaultRow = false;
  testState.latestSettingsState = null;
  testState.latestSettingsWorkspaceControl = null;
  testState.latestSettingsWorkspaceDirectoriesSection = null;
  testState.latestSettingsDesktopConversationsSection = null;
  testState.latestSettingsInitialCategory = undefined;
  testState.latestSettingsInitialScope = undefined;
  testState.latestSettingsOnNavigationChange = undefined;
  testState.latestSettingsOnSettingReset = undefined;
  testState.latestSettingsOnOpenDaemonStatus = undefined;
  testState.latestDaemonStatusOnOpenDaemonSettings = undefined;
  testState.latestDaemonConnectionsOnOpenDaemonSettings = undefined;
  testState.latestSettingsPresentation = undefined;
  testState.latestModelManagement = null;
  testState.latestScheduledTasksProps = null;
  overloadPauseStub.paused = false;
  overloadPauseStub.pollOverloaded = false;
  overloadPauseStub.loadAdmission = undefined;
  overloadPauseStub.hostMemory = undefined;
  overloadPauseStub.diskSpace = undefined;
  overloadPauseStub.refusalMessage = undefined;
  overloadPauseStub.healthStatus = undefined;
  overloadPauseStub.issueCount = 0;
  overloadPauseStub.issues = [];
  overloadPauseStub.lastSuspended = undefined;
  overloadPauseStub.suspendedHistory = [];
  overloadPauseStub.syncSummary.mockReset();
  testState.latestPrWatchesProps = null;
  testState.latestGoalsProps = null;
  testState.latestArtifactLibraryProps = null;
  testState.latestWorkflowRunsProps = null;
  testState.latestSplitViewProps = null;
  testState.latestArtifactPanelProps = null;
  testState.terminalPanelProps.clear();
  testState.splitPaneWorkspaces = {};
  testState.artifactPanelExtra = null;
  testState.captureArtifactPanelOnly = false;
  rawEnqueuePrompt.mockClear();
  editorClear.mockClear();
  editorCommit.mockClear();
  editorFocus.mockClear();
  editorSaveDraftHistory.mockClear();
  editorRestoreImages.mockClear();
  editorRestoreFiles.mockClear();
  editorRestoreInputAnnotations.mockClear();
  editorInsertText.mockClear();
  mockStore.appendLocalUserMessage.mockReset();
  settingsReload.mockClear();
  settingsReload.mockResolvedValue(undefined);
  secondarySettingsReload.mockClear();
  secondarySettingsReload.mockResolvedValue(undefined);
  providersReload.mockClear();
  providersReload.mockResolvedValue(undefined);
  secondaryProvidersReload.mockClear();
  secondaryProvidersReload.mockResolvedValue(undefined);
  settingsSetValue.mockReset();
  settingsSetValue.mockResolvedValue(undefined);
  settingsUnsetValue.mockReset();
  settingsUnsetValue.mockResolvedValue(undefined);
  qualifiedWorkspaceSettings.mockReset();
  qualifiedWorkspaceSettings.mockResolvedValue({
    v: 1,
    settings: [],
  });
  rootWorkspaceVoice.mockReset();
  rootWorkspaceVoice.mockResolvedValue(voiceWorkspaceStatus('/work/primary'));
  qualifiedWorkspaceVoice.mockReset();
  qualifiedWorkspaceVoice.mockResolvedValue(
    voiceWorkspaceStatus('/work/secondary'),
  );
  qualifiedSetWorkspaceSetting.mockReset();
  qualifiedUnsetWorkspaceSetting.mockReset();
  qualifiedUnsetWorkspaceSetting.mockResolvedValue({
    key: 'imageModel',
    scope: 'workspace',
    unset: true,
    requiresRestart: false,
  });
  qualifiedSetVisionBridgeSettings.mockReset();
  qualifiedSetVisionBridgeSettings.mockResolvedValue({ requiresRestart: true });
  qualifiedSetWorkspaceSetting.mockResolvedValue({
    key: 'voiceModel',
    scope: 'workspace',
    value: 'qwen3-asr-flash',
    requiresRestart: false,
  });
  mockFollowup.clear.mockClear();
  mockFollowup.followupSuggestions = [];
  mockFollowup.inline = null;
  mockFollowup.latestOnAccept = undefined;
  for (const value of Object.values(mockSessionActions)) {
    if (typeof value === 'function' && 'mockClear' in value) value.mockClear();
  }
  mockSessionActions.sendPrompt.mockResolvedValue(undefined);
  mockSessionActions.btwSessionStream.mockImplementation(async function* () {
    yield {
      v: 1,
      type: 'done',
      requestId: 'btw-request',
      answer: 'side answer',
    } as const;
  });
  mockSessionActions.createSession.mockResolvedValue({
    sessionId: 'session-1',
  });
  mockSessionActions.attachSession.mockResolvedValue(undefined);
  mockSessionActions.clearSession.mockResolvedValue(undefined);
  mockSessionActions.releaseSession.mockResolvedValue(undefined);
  mockSessionActions.renameSession.mockResolvedValue(undefined);
  mockSessionActions.bindSessionPr.mockResolvedValue({
    sessionId: 'session-1',
    prs: [],
  });
  mockSessionActions.recapSession.mockResolvedValue({
    sessionId: 'session-1',
    recap: null,
  });
  mockSessionActions.loadSession.mockResolvedValue(undefined);
  mockSessionActions.reloadSession.mockResolvedValue(undefined);
  mockSessionActions.refreshCommands.mockResolvedValue(undefined);
  mockSessionActions.setModel.mockResolvedValue(undefined);
  mockSessionActions.setReasoningEffort.mockResolvedValue(undefined);
  mockSessionActions.setApprovalMode.mockImplementation(
    async (mode: string, options?: { planMode?: boolean }) => ({
      mode: options?.planMode ? 'plan' : mode,
      ...(options?.planMode ? { planExecutionMode: mode } : {}),
    }),
  );
  mockSessionActions.getRewindSnapshots.mockResolvedValue([]);
  mockSessionActions.rewindSession.mockResolvedValue(undefined);
  mockSessionActions.branchSession.mockResolvedValue({
    sessionId: 'branch-1',
    displayName: 'Historical branch',
    switchStarted: true,
  });
  mockSessionActions.submitPermission.mockResolvedValue(undefined);
  mockSessionActions.clearGoal.mockResolvedValue(undefined);
  mockSessionActions.getGoal.mockResolvedValue({
    snapshot: { v: 2, activity: 'idle', goal: null },
  });
  mockSessionActions.getGoalStages.mockResolvedValue({ stages: [] });
  mockSessionActions.getTeam.mockResolvedValue({
    state: 'not_found',
    team: null,
  });
  mockSessionActions.acknowledgeGoalStage.mockResolvedValue({ stages: [] });
  mockSessionActions.controlGoal.mockResolvedValue({
    snapshot: { v: 2, activity: 'idle', goal: null },
  });
  mockSessionActions.forkSession.mockResolvedValue({ launched: false });
  mockSessionActions.sendShellCommand.mockResolvedValue(undefined);
  mockSessionActions.cancel.mockResolvedValue(undefined);
  mockSessionActions.getStats.mockResolvedValue({});
  mockSessionActions.getContextUsage.mockResolvedValue({});
  mockSessionActions.readAttachment.mockResolvedValue({
    data: 'aGVsbG8=',
    mimeType: 'text/plain',
  });
  mockSessionActions.listSources.mockReset();
  mockSessionActions.listSources.mockResolvedValue({
    revision: 0,
    sources: [],
  });
  mockSessionActions.getTasks.mockResolvedValue({
    v: 1,
    sessionId: 'session-1',
    now: 1,
    tasks: [],
  });
  mockSessionActions.getWorkflowTasks.mockResolvedValue({
    v: 1,
    sessionId: 'session-1',
    now: 1,
    tasks: [],
  });
  mockSessionActions.loadSession.mockResolvedValue(undefined);
  mockStore.reset.mockClear();
  mockStore.getSnapshot.mockClear();
  mockStore.dispatch.mockClear();
  mockWorkspaceActions.loadSkillsStatus.mockResolvedValue({ skills: [] });
  mockWorkspaceActions.setUiLanguage
    .mockReset()
    .mockImplementation(async (language: string) => ({
      language,
      outputLanguage: null,
      refresh: { runtimes: 1, sessions: 1, failed: 0 },
    }));
  mockWorkspaceActions.readWorkspaceFile.mockReset();
  mockWorkspaceActions.readWorkspaceFile.mockResolvedValue({
    content: '',
    truncated: false,
  });
  mockWorkspaceActions.stat.mockReset();
  mockWorkspaceActions.stat.mockResolvedValue({
    kind: 'stat',
    path: '',
    type: 'file',
    sizeBytes: 0,
    modifiedMs: 0,
  });
  mockWorkspaceActions.loadProviders.mockResolvedValue({ current: null });
  mockWorkspaceActions.getSubscriptionConfig.mockReset();
  mockWorkspaceActions.getSubscriptionConfig.mockResolvedValue({
    enabled: false,
  });
  mockWorkspaceActions.signOutSubscription.mockReset();
  mockWorkspaceActions.signOutSubscription.mockResolvedValue(undefined);
  mockSessionActions.refreshModels.mockReset().mockResolvedValue(undefined);
  mockWorkspaceActions.controlGoal.mockResolvedValue({
    snapshot: { v: 2, activity: 'idle', goal: null },
  });
  mockWorkspaceActions.listAutofixPrWatches
    .mockReset()
    .mockResolvedValue({ available: true, watches: [] });
  mockWorkspaceActions.listAutofixPrWatchesBatch
    .mockReset()
    .mockResolvedValue(new Map());
  mockWorkspaceActions.loadPreflight.mockResolvedValue(null);
  mockWorkspaceActions.loadEnv.mockResolvedValue(null);
  mockCollectSystemInfo.mockImplementation(() => ({
    nodeVersion: '',
    npmVersion: '',
    authSource: '',
    platform: '',
    arch: '',
    sandbox: '',
    proxy: '',
    memoryUsage: '',
  }));
  mockWorkspaceActions.loadMcpStatus.mockResolvedValue({ servers: [] });
  mockWorkspaceActions.loadMcpTools.mockResolvedValue([]);
  mockWorkspaceActions.loadMcpResources.mockResolvedValue([]);
  mockWorkspaceActions.addWorkspace.mockReset();
  mockWorkspaceActions.addScratchWorkspace.mockReset();
  mockWorkspaceActions.suggestWorkspacePaths.mockReset();
  mockWorkspaceActions.pickWorkspaceDirectory.mockReset();
  mockWorkspaceActions.listScheduledTasks.mockReset();
  mockWorkspaceActions.listScheduledTasks.mockResolvedValue([]);
  mockWorkspaceActions.updateScheduledTask.mockReset();
  mockWorkspaceActions.deleteScheduledTask.mockReset();
  mockWorkspaceActions.runScheduledTask.mockReset();
  mockWorkspaceActions.assertScheduledTaskOwnerSelection.mockReset();
  mockWorkspaceActions.assertScheduledTaskOwnerSelection.mockResolvedValue(
    undefined,
  );
  mockWorkspaceActions.deleteModel.mockReset();
  mockWorkspaceActions.deleteModel.mockResolvedValue(undefined);
  mockMcp.initialize.mockClear();
  mockMcp.initialize.mockResolvedValue({ accepted: true });
  mockMcp.ensureRuntime.mockClear();
  mockMcp.ensureRuntime.mockResolvedValue({});
  mockMcp.runtimeStatus.mockClear();
  mockMcp.runtimeStatus.mockResolvedValue({
    runtimeLive: true,
    runtimeEpoch: 1,
    capabilities: {
      mcp: { state: 'ready', revision: 0, runtimeEpoch: 1 },
    },
  });
  mockMcp.reloadConfig.mockClear();
  mockMcp.reloadConfig.mockResolvedValue({ accepted: true });
  mockMcp.reload.mockReset();
  mockMcp.loadTools.mockReset();
  mockMcp.loadResources.mockReset();
  mockMcp.restartServer.mockReset();
  mockMcp.restartServer.mockResolvedValue({
    serverName: 'server',
    restarted: true,
    durationMs: 1,
  });
  mockMcp.manageServer.mockReset();
  mockMcp.setConfigServer.mockReset();
  mockMcp.removeConfigServer.mockReset();
  mockMcp.setConfigServerEnabled.mockReset();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  const url = new URL(window.location.href);
  if (url.searchParams.has('view')) {
    url.searchParams.delete('view');
    window.history.replaceState(null, '', url);
  }
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function mockRuntimeStopChoice() {
  mockWorkspace.capabilities = {
    ...mockWorkspace.capabilities,
    features: ['workspace_runtime_stop'],
  };
  const stopRuntime = mockWorkspace.client.workspaceById('victim').stopRuntime;
  stopRuntime.mockResolvedValue({
    state: 'stopped',
    stopped: true,
    released: true,
    closedSessionIds: ['old'],
    remainingSessionIds: [],
    interruptedSessionIds: ['old'],
    affectedSessionIds: ['old'],
  });
  mockWorkspace.client.runtimeStopOptions.mockResolvedValue({
    committedAcpChildren: 1,
    maxConcurrentChildren: 1,
    workspaces: [
      {
        workspaceId: 'victim',
        cwd: '/other',
        canStop: true,
        blockedReasons: [],
        channelId: 'child',
        runtimeEpoch: 1,
        stopToken: 'token',
        sessions: [{ sessionId: 'old', queuedPrompts: 0 }],
      },
    ],
  });

  return stopRuntime;
}

const worktreeDefaultSetting = (
  effective: boolean,
): DaemonSettingDescriptor => ({
  key: 'worktree.defaultForNewSessions',
  type: 'boolean',
  label: 'Default Worktree For New Web Shell Sessions',
  category: 'Advanced',
  requiresRestart: false,
  default: true,
  values: { effective },
});

async function openComposerSkills(open = true) {
  await act(async () =>
    testState.latestChatEditorProps?.onSkillsOpenChange?.(open),
  );
  await flush();
}

// The read-site archive check asks the daemon for the parent's active side
// tasks; default to the details child being active so reuse paths attach it.
const mockDetailsChildActive = (childId = 'details-side-task') => {
  mockWorkspace.client.listWorkspaceSessionsPage = vi.fn(async () => ({
    sessions: [
      {
        sessionId: childId,
        isArchived: false,
        workspaceCwd: '/tmp/project',
        displayName: 'Details side task',
      },
    ],
  }));
};

function armVoiceWorkspacePicker() {
  mockConnection.workspaceCwd = '/work/secondary';
  mockWorkspace.capabilities = {
    workspaceCwd: '/work/primary',
    features: [
      'workspace_qualified_voice',
      'workspace_qualified_rest_core',
      'workspace_settings',
    ],
    workspaces: [
      {
        id: 'primary',
        cwd: '/work/primary',
        primary: true,
        trusted: true,
      },
      {
        id: 'secondary',
        cwd: '/work/secondary',
        primary: false,
        trusted: true,
      },
    ],
  } as typeof mockWorkspace.capabilities;
  const voiceStatus = voiceWorkspaceStatus('/work/secondary');
  const voiceResult = deferred<typeof voiceStatus>();
  qualifiedWorkspaceVoice.mockReturnValue(voiceResult.promise);
  return { voiceStatus, voiceResult };
}
export function notifyTranscriptUpdate(blocks: unknown[]): void {
  testState.blocks = blocks;
  for (const listener of testState.transcriptListeners) listener();
}

export {
  notificationScrollToBottom,
  messageListScrollToMessage,
  approvalModesProbe,
  editorAddTags,
  editorCarryDraft,
  mcpAppMessageHost,
  activeGoalSnapshot,
  voiceSetting,
  voiceWorkspaceStatus,
  sessionWorkflowSetting,
  goalStagesSetting,
  mockCollectSystemInfo,
  mockConnection,
  mockPaneSessionActions,
  mockSessionActions,
  paneContextFixture,
  mockWorkspace,
  mockWorkspaceActions,
  mockMcp,
  mockStore,
  mockFollowup,
  testState,
  rawEnqueuePrompt,
  queuedTexts,
  editLastQueuedPrompt,
  clearQueuedPrompts,
  editorClear,
  editorCommit,
  editorFocus,
  editorSaveDraftHistory,
  editorInsertText,
  editorRestoreImages,
  editorRestoreFiles,
  editorRestoreInputAnnotations,
  settingsReload,
  secondarySettingsReload,
  providersReload,
  secondaryProvidersReload,
  settingsSetValue,
  settingsUnsetValue,
  qualifiedWorkspaceSettings,
  rootWorkspaceVoice,
  qualifiedWorkspaceVoice,
  qualifiedSetWorkspaceSetting,
  qualifiedUnsetWorkspaceSetting,
  qualifiedSetVisionBridgeSettings,
  sessionCatalogController,
  mockReleaseDetachedWebTerminal,
  mockReleaseWebTerminal,
  mockUseWorkspaceSessionLiveState,
  mockUseDaemonSessionActivityBridge,
  mockUseDaemonActivePromptBridge,
  mockPeekSessionCatalogDisplayName,
  overloadPauseStub,
  mockComponent,
  mentionApiSpy,
  App,
  getTaskActivityKey,
  getEnvironmentAgentTasks,
  mergeAgentTrace,
  canArchiveSideTaskSummary,
  mergeMonitorTaskSnapshot,
  mergeSideTaskCatalog,
  McpStatusMessage,
  I18nProvider,
  SessionSearchDialog,
  mounted,
  unlinkedWorkflowTask,
  renderOpenSource,
  renderApp,
  flush,
  clickSubmit,
  deferred,
  skillCommandFixture,
  emitSkillMutation,
  emitPartialSkillMutation,
  visibleRecapTexts,
  recapSetting,
  mockRecapAwayCycle,
  triggerAutoRecap,
  makePendingPermissionBlock,
  makePlanPermissionBlock,
  mockRuntimeStopChoice,
  worktreeDefaultSetting,
  openComposerSkills,
  mockDetailsChildActive,
  armVoiceWorkspacePicker,
};
export type {
  McpAppMessageHost,
  StreamingState,
  MockConnection,
  ChatEditorTestProps,
  MockComposerHandle,
  AddWorkspaceDialogTestProps,
};
