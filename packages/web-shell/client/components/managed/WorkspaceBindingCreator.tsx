import {
  isManagedSessionSkills,
  type ManagedCreationSkillsSource,
} from './managed-creation-skills';
import { useManagedFileReferences } from './use-managed-file-references';
import { useManagedSkills } from './use-managed-skills';
import {
  managedModelKey,
  useManagedCreationModel,
} from './use-managed-creation-model';
import type { ComposerSubmitMetadata } from '../../hooks/useComposerCore';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import shellStyles from '../../App.module.css';
import { useI18n } from '../../i18n';
import { useManagedRecoveryText } from './managed-recovery-messages';
import {
  useManagedWorktreeReason,
  useManagedWorktreeText,
} from './managed-worktree-messages';
import { ManagedSessionWorktrees } from './ManagedSessionWorktrees';
import { ManagedWorktreePopover } from './ManagedWorktreePopover';
import { ChatEditor } from '../ChatEditor';
import type { WebShellModelRouteHealth } from '../model-health';
import type {
  WorkspaceSelectorMenuItem,
  WorkspaceSelectorOption,
} from '../WorkspaceSelector';
import { HostLabel } from '../workspaces/HostLabel';
import { WelcomeHeader, type WelcomeHeaderProps } from '../WelcomeHeader';
import {
  getComposerPlaceholderKey,
  getComposerPlaceholderState,
} from '../../utils/composerInputState';
import {
  useWebShellCustomization,
  type ComposerFooterRenderer,
} from '../../customization';
import { ManagedDirectoryImport } from './ManagedWorkspaceRestore';
import { WorkspaceExecutionSelect } from '../workspaces/WorkspaceExecutionSelect';
import { usePersonalWorkerCatalog } from './compute-nodes/PersonalWorkerCatalogProvider';
import { readPersonalWorkspace } from './compute-nodes/personal-worker-binding';
import { isPersonalWorkerWorkspaceId } from './compute-nodes/personal-worker-workspace-meta';
import { useWorkspaceBindingWorkerSupport } from './WorkspaceBindingWorkerSupport';
import type {
  ComposerSubmitCommit,
  EditorHandle,
} from '../../hooks/useComposerCore';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '../ui/alert-dialog';
import { Button } from '../ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';
import { Input } from '../ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../ui/select';
import { JavaManagedAgentHttpError } from './java-managed-agent-client';
import type {
  ManagedAgentProvider,
  ManagedAgentWorkspace,
  ManagedApprovalMode,
  ManagedModelOption,
  ManagedReasoningSelection,
  ManagedModelPreset,
  ManagedSessionOptions,
  ManagedInputBlock,
  ManagedSessionSkill,
  ManagedSessionWorktreeOptions,
} from './managed-agent-provider';
import {
  carryManagedReasoningEffort,
  isManagedReasoningSelection,
  resolveManagedReasoningSelection,
  toManagedAvailableModel,
  toManagedReasoningControls,
} from './managed-reasoning-controls';
import type { PromptImage, PromptFile } from '../../adapters/promptTypes';
import {
  encodeManagedInput,
  isManagedInput,
  managedInputText,
  restoreManagedAttachments,
} from './managed-input';
import {
  readManagedPending,
  saveManagedPending,
} from './managed-pending-storage';
import {
  isManagedInitialApprovalMode,
  isUnsupportedModelPreferencesError,
} from './managed-agent-provider';
import { managedRequestId } from './managed-session-storage';
import { RemoteWorkspaceRegistration } from './RemoteWorkspaceRegistration';
import {
  formatWorkerGatewayError,
  useComputeNodesMessages,
} from './compute-nodes/compute-nodes-messages';
import {
  directoryProbeReason,
  pathBasename,
  PersonalWorkerDirectoryBrowser,
} from './compute-nodes/PersonalWorkerDirectoryBrowser';
import {
  isWorkerGatewayClientError,
  type WorkerGatewayNode,
  type WorkspaceIsolationClass,
} from './compute-nodes/worker-gateway-client';
import type { WorkspaceExecutionTarget } from './compute-nodes/WorkspaceExecutionTargetSection';
import {
  isManagedExtensionPins,
  type ManagedExtensionPin,
  type ManagedExtensionCatalog,
} from './managed-extension-types';

interface PendingCreation {
  agentId: string;
  modelId?: string;
  reasoningEffort?: ManagedReasoningSelection;
  workspaceId: string;
  cwdRelative: string;
  input: ManagedInputBlock[];
  clientId: string;
  idempotencyKey: string;
  sessionId?: string;
  approvalMode?: ManagedApprovalMode;
  planMode?: boolean;
  skills?: ManagedSessionSkill[];
  extensionPins?: ManagedExtensionPin[];
  worktree?: { baseRef?: string };
}

interface PendingWorkspace {
  displayName: string;
  idempotencyKey: string;
  sourceWorkspaceId?: string;
  cwdRelative?: string;
  localPath?: string;
  personalWorkerNodeId?: string;
  personalWorkerPath?: string;
  personalWorkerIsolationClass?: WorkspaceIsolationClass;
  personalWorkerNameIsDefault?: boolean;
}

function personalWorkerPathBasename(rawPath: string): string {
  const candidate = pathBasename(rawPath)
    .replace(/\p{Cc}/gu, '')
    .trim()
    .slice(0, 128)
    .trim();
  return !candidate || candidate === '/' || candidate === '\\'
    ? 'Workspace'
    : candidate;
}

function validWorkspaceName(value: string): boolean {
  return value.length > 0 && value.length <= 128 && !/\p{Cc}/u.test(value);
}

function readPendingWorkspace(key: string): PendingWorkspace | undefined {
  try {
    const value: unknown = JSON.parse(sessionStorage.getItem(key) ?? 'null');
    if (typeof value !== 'object' || !value) return undefined;
    const item = value as Record<string, unknown>;
    const hasPersonalWorker =
      item['personalWorkerNodeId'] !== undefined ||
      item['personalWorkerPath'] !== undefined ||
      item['personalWorkerIsolationClass'] !== undefined;
    if (
      typeof item['displayName'] === 'string' &&
      item['displayName'] === item['displayName'].trim() &&
      validWorkspaceName(item['displayName']) &&
      typeof item['idempotencyKey'] === 'string' &&
      item['idempotencyKey'].length > 0 &&
      item['idempotencyKey'].length <= 128 &&
      ((item['sourceWorkspaceId'] === undefined &&
        item['cwdRelative'] === undefined) ||
        (typeof item['sourceWorkspaceId'] === 'string' &&
          typeof item['cwdRelative'] === 'string')) &&
      (item['localPath'] === undefined ||
        (typeof item['localPath'] === 'string' &&
          item['localPath'].startsWith('/') &&
          item['sourceWorkspaceId'] === undefined &&
          item['cwdRelative'] === undefined)) &&
      (!hasPersonalWorker ||
        (typeof item['personalWorkerNodeId'] === 'string' &&
          item['personalWorkerNodeId'].trim().length > 0 &&
          typeof item['personalWorkerPath'] === 'string' &&
          item['personalWorkerPath'].trim().length > 0 &&
          item['sourceWorkspaceId'] === undefined &&
          item['cwdRelative'] === undefined &&
          item['localPath'] === undefined &&
          (item['personalWorkerIsolationClass'] === undefined ||
            item['personalWorkerIsolationClass'] === 'session' ||
            item['personalWorkerIsolationClass'] === 'workspace'))) &&
      !('nodeId' in item) &&
      !('path' in item) &&
      !('operationId' in item)
    ) {
      return {
        displayName: item['displayName'],
        idempotencyKey: item['idempotencyKey'],
        sourceWorkspaceId: item['sourceWorkspaceId'] as string | undefined,
        cwdRelative: item['cwdRelative'] as string | undefined,
        localPath: item['localPath'] as string | undefined,
        personalWorkerNodeId: item['personalWorkerNodeId'] as
          | string
          | undefined,
        personalWorkerPath: item['personalWorkerPath'] as string | undefined,
        personalWorkerIsolationClass: item['personalWorkerIsolationClass'] as
          | WorkspaceIsolationClass
          | undefined,
        personalWorkerNameIsDefault:
          typeof item['personalWorkerNameIsDefault'] === 'boolean'
            ? item['personalWorkerNameIsDefault']
            : undefined,
      };
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function readPending(
  key: string,
  restored?: unknown,
): PendingCreation | undefined {
  try {
    const value: unknown =
      restored ?? JSON.parse(sessionStorage.getItem(key) ?? 'null');
    if (typeof value !== 'object' || !value) return undefined;
    const item = value as Record<string, unknown>;
    const input = item['input'];
    const worktree = item['worktree'];
    if (
      typeof item['agentId'] !== 'string' ||
      (item['modelId'] !== undefined &&
        (typeof item['modelId'] !== 'string' || !item['modelId'].trim())) ||
      (item['reasoningEffort'] !== undefined &&
        (!isManagedReasoningSelection(item['reasoningEffort']) ||
          item['modelId'] === undefined)) ||
      typeof item['workspaceId'] !== 'string' ||
      typeof item['cwdRelative'] !== 'string' ||
      typeof item['clientId'] !== 'string' ||
      typeof item['idempotencyKey'] !== 'string' ||
      (item['approvalMode'] !== undefined &&
        !isManagedInitialApprovalMode(item['approvalMode'])) ||
      (item['planMode'] !== undefined &&
        typeof item['planMode'] !== 'boolean') ||
      (item['skills'] !== undefined &&
        !isManagedSessionSkills(item['skills'])) ||
      (item['extensionPins'] !== undefined &&
        !isManagedExtensionPins(item['extensionPins'])) ||
      (worktree !== undefined &&
        (typeof worktree !== 'object' ||
          worktree === null ||
          Array.isArray(worktree) ||
          Object.keys(worktree).some((key) => key !== 'baseRef') ||
          ('baseRef' in worktree &&
            (typeof worktree.baseRef !== 'string' ||
              !worktree.baseRef.trim())))) ||
      !isManagedInput(input) ||
      (item['sessionId'] !== undefined && typeof item['sessionId'] !== 'string')
    )
      return undefined;
    return value as PendingCreation;
  } catch {
    return undefined;
  }
}

async function savePending(
  key: string,
  value?: PendingCreation,
): Promise<boolean> {
  return saveManagedPending(key, value);
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function WorkspaceBindingCreator({
  provider,
  workspaceCreationOpen,
  onWorkspaceCreationOpenChange,
  onOpenLocalWorkspace,
  daemonWorkspaces,
  onSelectDaemonWorkspace,
  creationOnly = false,
  clientId,
  onCreated,
  onAbandoned,
  workspaceId: explicitWorkspaceId,
  workspaceRevision,
  onGitSelection,
  onSelectWorkspace,
  onWorkspaceCreated,
  onWorkspaceRestored,
  interactive = true,
  creationSkills,
  handoff,
  onOpenHandoffSource,
  unconfirmed,
  onUnconfirmedRetry,
  onUnconfirmedDiscard,
  renderWelcomeHeader,
  renderWelcomeFooter,
  renderComposerFooter,
  alignManagedChatWithHost = false,
  modelHealthById,
  onRefreshModelHealth,
}: {
  provider: ManagedAgentProvider;
  workspaceRevision?: number;
  workspaceCreationOpen?: boolean;
  onWorkspaceCreationOpenChange?: (open: boolean) => void;
  onOpenLocalWorkspace?: () => void;
  daemonWorkspaces?: WorkspaceSelectorOption[];
  onSelectDaemonWorkspace?: (workspace: WorkspaceSelectorOption) => void;
  creationOnly?: boolean;
  clientId: string;
  onCreated: (sessionId: string, workspaceId: string) => void;
  onAbandoned?: () => void;
  workspaceId?: string;
  onGitSelection?: (target?: {
    workspaceId: string;
    cwdRelative: string;
  }) => void;
  onSelectWorkspace?: (workspaceId: string) => void;
  onWorkspaceCreated?: (workspaceId: string) => void;
  onWorkspaceRestored?: () => void;
  interactive?: boolean;
  creationSkills?: ManagedCreationSkillsSource;
  handoff?: import('./managed-recovery-handoff').ManagedRecoveryHandoff;
  onOpenHandoffSource?: () => void;
  /**
   * The page's unconfirmed new-task prompt. This surface replaces the
   * transcript, so the notice and both actions have to live here — and its
   * editor is the only place the draft can be handed back to.
   */
  unconfirmed?: { text: string; input?: readonly ManagedInputBlock[] };
  onUnconfirmedRetry?: () => void;
  /** Resolves false when the durable record could not be cleared. */
  onUnconfirmedDiscard?: () => Promise<boolean>;
  /**
   * Host welcome renderer for the creation surface, passed through from the
   * managed page so the first screen a user reaches does not keep the built-in
   * brand header while the session view shows the host's.
   */
  renderWelcomeHeader?: (props: WelcomeHeaderProps) => ReactNode;
  /**
   * Pairs with `renderWelcomeHeader` on this surface, like the managed session
   * empty state and App both keep: a host that supplies both slots gets both.
   */
  renderWelcomeFooter?: (props: WelcomeHeaderProps) => ReactNode;
  /**
   * Host composer footer for the creation surface, passed through from the
   * managed page like the welcome slots so the first screen does not drop the
   * footer the session view shows.
   */
  renderComposerFooter?: ComposerFooterRenderer;
  modelHealthById?: ReadonlyMap<string, WebShellModelRouteHealth>;
  onRefreshModelHealth?: () => void;
  /**
   * Mirrors the managed composer: aligned hosts get the ordinary placeholder,
   * not the managed-only prompt copy.
   */
  alignManagedChatWithHost?: boolean;
}) {
  const { t } = useI18n();
  const computeCopy = useComputeNodesMessages();
  const { composerPlaceholders } = useWebShellCustomization();
  const recoveryText = useManagedRecoveryText();
  const worktreeText = useManagedWorktreeText();
  const worktreeReason = useManagedWorktreeReason();
  const workspaceId = explicitWorkspaceId ?? handoff?.workspaceId;
  const binding = provider.workspaceBinding!;
  const catalog = usePersonalWorkerCatalog();
  const pendingKey = `qwen-managed-workspace-create:${provider.storageKey}`;
  const [pending, setPending] = useState(() => readPending(pendingKey));
  const pendingRef = useRef(pending);
  const [pendingRestoreState, setPendingRestoreState] = useState<{
    key: string;
    status: 'loading' | 'ready' | 'failed';
  }>(() => ({ key: pendingKey, status: 'loading' }));
  const pendingRestoreReady =
    pendingRestoreState.key === pendingKey &&
    pendingRestoreState.status === 'ready';
  const pendingRestoreFailed =
    pendingRestoreState.key === pendingKey &&
    pendingRestoreState.status === 'failed';
  const workspacePendingKey = `qwen-managed-workspace-registration:${provider.storageKey}`;
  const [pendingWorkspace, setPendingWorkspace] = useState(() =>
    readPendingWorkspace(workspacePendingKey),
  );
  const pendingWorkspaceRef = useRef(pendingWorkspace);
  const [workspaceDialogOpen, setWorkspaceDialogOpen] = useState(
    Boolean(pendingWorkspace),
  );
  const [workspaceName, setWorkspaceName] = useState(() => {
    if (!pendingWorkspace) return '';
    const { displayName, personalWorkerPath, personalWorkerNameIsDefault } =
      pendingWorkspace;
    return personalWorkerPath &&
      (personalWorkerNameIsDefault ??
        displayName === personalWorkerPathBasename(personalWorkerPath))
      ? ''
      : displayName;
  });
  const [workspaceCreating, setWorkspaceCreating] = useState(false);
  const workspaceCreatingRef = useRef(false);
  const [workspaceError, setWorkspaceError] = useState<string>();
  const [canCreateWorkspace, setCanCreateWorkspace] = useState(false);
  const [canSelectDirectory, setCanSelectDirectory] = useState(false);
  const [canImportLocalDirectory, setCanImportLocalDirectory] = useState(false);
  const [canRestore, setCanRestore] = useState(false);
  const [directorySource, setDirectorySource] = useState('');
  const [directoryPicker, setDirectoryPicker] = useState<{
    workspaceId?: string;
    root: string;
  }>();
  const [personalWorkerNodes, setPersonalWorkerNodes] = useState<
    readonly WorkerGatewayNode[]
  >([]);
  const [personalWorkersSupported, setPersonalWorkersSupported] =
    useState(false);
  const [personalWorkerNodesError, setPersonalWorkerNodesError] = useState<
    string | undefined
  >(undefined);
  const [personalWorkerNodesRetry, setPersonalWorkerNodesRetry] = useState(0);
  const [personalWorkerNodesLoading, setPersonalWorkerNodesLoading] =
    useState(false);
  const [personalWorkerBrowsing, setPersonalWorkerBrowsing] = useState(false);
  const [workerProbeError, setWorkerProbeError] = useState<string>();
  const personalWorkerBrowsingRef = useRef(false);
  const handlePersonalWorkerBrowsingChange = useCallback(
    (nextBusy: boolean) => {
      personalWorkerBrowsingRef.current = nextBusy;
      setPersonalWorkerBrowsing(nextBusy);
    },
    [],
  );
  const [creationTarget, setCreationTarget] =
    useState<WorkspaceExecutionTarget>(() =>
      pendingWorkspace?.personalWorkerNodeId ? 'remote-worker' : 'local',
    );
  const creationTargetRef = useRef(creationTarget);
  creationTargetRef.current = creationTarget;
  const [selectedRemoteNodeId, setSelectedRemoteNodeId] = useState<string>(
    () => pendingWorkspace?.personalWorkerNodeId ?? '',
  );
  const selectedRemoteNodeIdRef = useRef(selectedRemoteNodeId);
  selectedRemoteNodeIdRef.current = selectedRemoteNodeId;
  const personalWorkerLoadedSourceRef = useRef<{
    personalWorker: NonNullable<
      ManagedAgentProvider['workspaceBinding']
    >['personalWorker'];
    clientId: string;
  } | null>(null);
  const [personalWorkerPath, setPersonalWorkerPath] = useState<string>(
    () => pendingWorkspace?.personalWorkerPath ?? '',
  );
  const [personalWorkerIsolation, setPersonalWorkerIsolation] =
    useState<WorkspaceIsolationClass>(
      () => pendingWorkspace?.personalWorkerIsolationClass ?? 'session',
    );
  const [supportsApprovalModeSelection, setSupportsApprovalModeSelection] =
    useState(false);
  const [sessionOptions, setSessionOptions] = useState<
    ManagedSessionOptions & { agentId: string; workspaceId: string }
  >();
  const [catalogModels, setCatalogModels] = useState<
    readonly ManagedModelOption[] | null
  >(null);
  const [optionsLoading, setOptionsLoading] = useState(false);
  const [optionsError, setOptionsError] = useState<string>();
  const [optionsUnsupported, setOptionsUnsupported] = useState(false);
  const [optionsRevision, setOptionsRevision] = useState(0);
  const loadSessionOptions =
    supportsApprovalModeSelection || Boolean(provider.modelPreferences);
  const [planMode, setPlanMode] = useState(false);
  const skillsSourceRef = useRef(creationSkills);
  skillsSourceRef.current = creationSkills;
  const encoding = useRef(false);
  const [items, setItems] = useState<ManagedAgentWorkspace[]>([]);
  const selectionKey = `qwen-managed-workspace-selection:${provider.storageKey}`;
  const [selected, setSelected] = useState(() => {
    if (workspaceId) return workspaceId;
    try {
      return sessionStorage.getItem(selectionKey) ?? '';
    } catch {
      return '';
    }
  });
  const [extensionCatalog, setExtensionCatalog] =
    useState<ManagedExtensionCatalog>();
  const [extensionPins, setExtensionPins] = useState<ManagedExtensionPin[]>([]);
  useEffect(() => {
    const abort = new AbortController();
    setExtensionCatalog(undefined);
    setExtensionPins([]);
    if (selected && provider.extensions) {
      void provider.extensions
        .list(selected, { clientId, signal: abort.signal })
        .then((catalog) => {
          if (
            !abort.signal.aborted &&
            catalog.extensions.length <= 256 &&
            catalog.extensions.every((item) =>
              isManagedExtensionPins([item.pin]),
            ) &&
            new Set(catalog.extensions.map((item) => item.pin.extensionId))
              .size === catalog.extensions.length
          )
            setExtensionCatalog(catalog);
        })
        .catch(() => undefined);
    }
    return () => abort.abort();
  }, [selected, provider.extensions, clientId]);
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const selectionRemoved = useRef(false);
  const requestedWorkspaceRef = useRef(workspaceId);
  requestedWorkspaceRef.current = workspaceId;
  const handledWorkspaceRequest = useRef(workspaceId);
  const [selectingWorkspace, setSelectingWorkspace] = useState(false);
  const workspaceSelectionBlocked =
    selectingWorkspace ||
    Boolean(workspaceId && handledWorkspaceRequest.current !== workspaceId);
  const [cwdRelative, setCwdRelative] = useState(handoff?.cwdRelative ?? '.');
  const [worktreeMode, setWorktreeMode] = useState(Boolean(pending?.worktree));
  const [worktreesOpen, setWorktreesOpen] = useState(false);
  const [worktreePopoverOpen, setWorktreePopoverOpen] = useState(false);
  const [worktreeOptions, setWorktreeOptions] = useState<{
    source: string;
    value?: ManagedSessionWorktreeOptions;
    error?: string;
  }>();
  const [worktreeOptionsRevision, setWorktreeOptionsRevision] = useState(0);
  const branchScope = JSON.stringify([selected, cwdRelative]);
  const [branchObservation, setBranchObservation] = useState<{
    scope: string;
    branch: string | null;
  }>();
  const currentBranch =
    branchObservation?.scope === branchScope ? branchObservation.branch : null;
  const worktreeSource = JSON.stringify([selected, cwdRelative, worktreeMode]);
  const worktreeRequested = pending ? Boolean(pending.worktree) : worktreeMode;
  const worktreeReady =
    !worktreeRequested ||
    Boolean(
      worktreeOptions?.source === worktreeSource &&
        worktreeOptions.value?.supported,
    );
  const [cwdDraft, setCwdDraft] = useState<string>();
  const cwdEdited = useRef(Boolean(handoff?.cwdRelative));
  const modelPresets = binding.modelPresets ?? [];
  const otherAgentPresets = modelPresets.filter(
    (item) => item.agentId !== binding.agentId,
  );
  const includeDefaultPreset =
    modelPresets.length === 0 ||
    modelPresets.some(
      (item) => item.agentId === binding.agentId && !item.modelId,
    );
  const reservedPresetKeys = new Set<string>([
    ...(includeDefaultPreset ? [binding.agentId] : []),
    ...otherAgentPresets.map((item) => item.modelId ?? item.agentId),
  ]);
  const effectivePresets: readonly ManagedModelPreset[] =
    catalogModels !== null
      ? [
          ...(includeDefaultPreset || catalogModels.length === 0
            ? [
                {
                  agentId: binding.agentId,
                  label:
                    modelPresets.find(
                      (item) =>
                        item.agentId === binding.agentId && !item.modelId,
                    )?.label ?? t('managed.modelDefault'),
                },
              ]
            : []),
          ...catalogModels
            .filter((item) => !reservedPresetKeys.has(item.modelId))
            .map((item) => ({
              agentId: binding.agentId,
              modelId: item.modelId,
              label: item.label,
            })),
          ...otherAgentPresets,
        ]
      : modelPresets;
  const {
    availableModels,
    selectedModel,
    selectedPreset,
    setSelectedModel,
    reasoningEffort,
    loading: modelLoading,
    failed: modelPreferencesFailed,
    retryRequired: modelPreferencesRetryRequired,
    retry: retryModelPreferences,
  } = useManagedCreationModel(
    sessionOptions?.agentId === binding.agentId &&
      sessionOptions.modelSelectionSupported
      ? provider.modelPreferences
      : undefined,
    interactive && !creationOnly && !pending ? selected : '',
    effectivePresets,
    { agentId: binding.agentId, label: t('managed.modelDefault') },
    sessionOptions?.reasoningEffortSupported === true,
    handoff?.agentId,
  );
  const agentId =
    pending?.agentId ?? selectedPreset?.agentId ?? binding.agentId;
  const modelId = selectedPreset?.modelId;
  const [selectedReasoningEffort, setSelectedReasoningEffort] = useState<
    ManagedReasoningSelection | undefined
  >(undefined);

  const [nextCursor, setNextCursor] = useState<string>();
  const [supported, setSupported] = useState(false);
  const [loading, setLoading] = useState(true);
  const [unconfirmedRetention, setUnconfirmedRetention] = useState<string>();
  const gitTargetId =
    !creationOnly &&
    (!explicitWorkspaceId || explicitWorkspaceId === selected) &&
    items.some(
      (item) => item.workspaceId === selected && item.state === 'active',
    )
      ? selected
      : undefined;
  const gitSelectionCallback = useRef(onGitSelection);
  gitSelectionCallback.current = onGitSelection;
  const publishedTargetRef = useRef(false);
  const hasGitSelectionCallback = Boolean(onGitSelection);
  const pendingGitTargetId =
    pending &&
    !creationOnly &&
    items.some(
      (item) =>
        item.workspaceId === pending.workspaceId && item.state === 'active',
    )
      ? pending.workspaceId
      : undefined;
  const pendingGitCwd = pending?.cwdRelative ?? '.';
  const discoverySource = provider.gitDiscovery;
  const storageNamespace = provider.storageKey;
  useEffect(() => {
    const publishTo = gitSelectionCallback.current;
    if (!publishTo) return;
    const emit = (target?: { workspaceId: string; cwdRelative: string }) => {
      publishedTargetRef.current = target !== undefined;
      publishTo(target);
    };
    if (!pendingRestoreReady) {
      if (publishedTargetRef.current) emit(undefined);
      return;
    }
    if (loading) return;
    if (pending) {
      emit(
        pendingGitTargetId
          ? { workspaceId: pendingGitTargetId, cwdRelative: pendingGitCwd }
          : undefined,
      );
      return;
    }
    if (unconfirmedRetention && unconfirmedRetention === selected) return;
    if (!gitTargetId) {
      emit(undefined);
      return;
    }
    const publish = () => emit({ workspaceId: gitTargetId, cwdRelative });
    if (!cwdEdited.current) {
      publish();
      return;
    }
    const timer = setTimeout(publish, 300);
    return () => clearTimeout(timer);
  }, [
    gitTargetId,
    cwdRelative,
    loading,
    unconfirmedRetention,
    selected,
    hasGitSelectionCallback,
    pending,
    pendingGitTargetId,
    pendingGitCwd,
    pendingRestoreReady,
    discoverySource,
    storageNamespace,
  ]);
  useEffect(() => () => gitSelectionCallback.current?.(), []);
  const [busy, setBusy] = useState(true);
  const [renderedPendingKey, setRenderedPendingKey] = useState(pendingKey);
  if (renderedPendingKey !== pendingKey) {
    setRenderedPendingKey(pendingKey);
    const inline = readPending(pendingKey);
    pendingRef.current = inline;
    setPending(inline);
    setBusy(true);
  }
  // True only while a creation request is in flight. Neither `busy` (also set
  // by the pending-restore window) nor `workspaceCreating` (the add-workspace
  // flow) describes this, and the screen has no queue to report through.
  const [creatingSession, setCreatingSession] = useState(false);
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState<string>();
  const [pathError, setPathError] = useState<string>();
  const [switchTo, setSwitchTo] = useState<string>();
  const [registrationAvailable, setRegistrationAvailable] = useState(false);
  const [registrationOpen, setRegistrationOpen] = useState(false);
  const editor = useRef<EditorHandle | null>(null);
  const acceptedCommit = useRef<ComposerSubmitCommit | undefined>(undefined);
  const lifetime = useRef<AbortController | undefined>(undefined);
  // Commands must survive list reloads during same-identity credential refreshes.
  const commandLifetime = useRef<AbortController | undefined>(undefined);
  const creationInteractive =
    Boolean(workspaceCreationOpen) || (interactive && !creationOnly);

  useEffect(() => {
    if (workspaceCreationOpen) {
      setWorkspaceDialogOpen(true);
    }
  }, [workspaceCreationOpen]);

  const hostWorkspaceCreationSupported = Boolean(
    (canCreateWorkspace || canSelectDirectory || canImportLocalDirectory) &&
      binding.createWorkspace,
  );

  useEffect(() => {
    const personalWorker = binding.personalWorker;
    if (!creationInteractive || !personalWorker) return;
    const loaded = personalWorkerLoadedSourceRef.current;
    const alreadyLoadedForSource =
      loaded !== null &&
      loaded.personalWorker === personalWorker &&
      loaded.clientId === clientId;
    if (!workspaceDialogOpen && alreadyLoadedForSource) return;
    const abort = new AbortController();
    setPersonalWorkerNodesLoading(true);
    void personalWorker
      .listNodes({ clientId, signal: abort.signal })
      .then((result) => {
        if (abort.signal.aborted) return;
        personalWorkerLoadedSourceRef.current = { personalWorker, clientId };
        const activeNodes = result.nodes.filter(
          (node) => node.status !== 'REVOKED',
        );
        setPersonalWorkerNodesLoading(false);
        setPersonalWorkerNodesError(undefined);
        setPersonalWorkersSupported(result.supported && activeNodes.length > 0);
        setPersonalWorkerNodes(activeNodes);
        if (
          creationTargetRef.current === 'remote-worker' &&
          !pendingWorkspaceRef.current?.personalWorkerNodeId &&
          !activeNodes.some(
            (node) => node.nodeId === selectedRemoteNodeIdRef.current,
          )
        ) {
          setCreationTarget('local');
          setSelectedRemoteNodeId('');
          setPersonalWorkerPath('');
        }
      })
      .catch((failure: unknown) => {
        if (abort.signal.aborted) return;
        setPersonalWorkerNodesLoading(false);
        setPersonalWorkerNodesError(
          formatWorkerGatewayError(failure, computeCopy),
        );
        setPersonalWorkersSupported(false);
        setPersonalWorkerNodes([]);
        if (!pendingWorkspaceRef.current?.personalWorkerNodeId) {
          setCreationTarget('local');
          setSelectedRemoteNodeId('');
          setPersonalWorkerPath('');
        }
      });
    return () => abort.abort();
  }, [
    binding.personalWorker,
    clientId,
    computeCopy,
    creationInteractive,
    personalWorkerNodesRetry,
    workspaceDialogOpen,
  ]);

  useEffect(() => {
    if (
      !binding.personalWorker ||
      !workspaceDialogOpen ||
      loading ||
      personalWorkerNodesLoading ||
      hostWorkspaceCreationSupported ||
      pendingWorkspace ||
      creationTarget !== 'local' ||
      personalWorkerNodes.length === 0
    ) {
      return;
    }
    const preferred =
      personalWorkerNodes.find(
        (node) => node.online && !node.draining && node.status === 'ACTIVE',
      ) ?? personalWorkerNodes[0];
    if (!preferred) return;
    setCreationTarget('remote-worker');
    setSelectedRemoteNodeId(preferred.nodeId);
    setPersonalWorkerPath(preferred.allowedRoots[0] ?? '');
    setWorkerProbeError(undefined);
  }, [
    binding.personalWorker,
    creationTarget,
    hostWorkspaceCreationSupported,
    loading,
    pendingWorkspace,
    personalWorkerNodes,
    personalWorkerNodesLoading,
    workspaceDialogOpen,
  ]);

  useEffect(() => {
    if (!workspaceDialogOpen && creationTarget !== 'local') {
      setCreationTarget('local');
      return;
    }
    if (
      pendingWorkspace ||
      creationTarget !== 'remote-worker' ||
      selectedRemoteNodeId === '' ||
      personalWorkerNodes.some((node) => node.nodeId === selectedRemoteNodeId)
    ) {
      return;
    }
    setCreationTarget('local');
    setSelectedRemoteNodeId('');
    setPersonalWorkerPath('');
  }, [
    creationTarget,
    pendingWorkspace,
    personalWorkerNodes,
    selectedRemoteNodeId,
    workspaceDialogOpen,
  ]);

  const effectiveTarget: WorkspaceExecutionTarget = binding.personalWorker
    ? pendingWorkspace
      ? pendingWorkspace.personalWorkerNodeId
        ? 'remote-worker'
        : 'local'
      : creationTarget
    : 'local';
  const selectedPersonalWorkerNode =
    effectiveTarget === 'remote-worker' && selectedRemoteNodeId
      ? personalWorkerNodes.find((node) => node.nodeId === selectedRemoteNodeId)
      : undefined;

  const handleSelectedRemoteNodeChange = useCallback(
    (nodeId: string) => {
      if (nodeId === selectedRemoteNodeId) return;
      setSelectedRemoteNodeId(nodeId);
      setWorkspaceError(undefined);
      setWorkerProbeError(undefined);
      const nextNode = personalWorkerNodes.find(
        (node) => node.nodeId === nodeId,
      );
      setPersonalWorkerPath(nextNode?.allowedRoots[0] ?? '');
    },
    [personalWorkerNodes, selectedRemoteNodeId],
  );

  const handleCreationTargetChange = useCallback(
    (nextTarget: WorkspaceExecutionTarget) => {
      setWorkspaceError(undefined);
      setCreationTarget(nextTarget);
      if (nextTarget === 'local') return;
      const current = personalWorkerNodes.find(
        (node) =>
          node.nodeId === selectedRemoteNodeId &&
          node.online &&
          !node.draining &&
          node.status === 'ACTIVE',
      );
      const fallback =
        current ??
        personalWorkerNodes.find(
          (node) => node.online && !node.draining && node.status === 'ACTIVE',
        );
      if (fallback) {
        handleSelectedRemoteNodeChange(fallback.nodeId);
      } else if (
        !personalWorkerNodes.some(
          (node) => node.nodeId === selectedRemoteNodeId,
        )
      ) {
        setSelectedRemoteNodeId('');
        setPersonalWorkerPath('');
      }
    },
    [handleSelectedRemoteNodeChange, personalWorkerNodes, selectedRemoteNodeId],
  );

  function openLocalWorkspace() {
    if (busy || workspaceCreatingRef.current || pendingWorkspaceRef.current)
      return;
    setDirectoryPicker(undefined);
    setWorkspaceDialogOpen(false);
    onWorkspaceCreationOpenChange?.(false);
    onOpenLocalWorkspace?.();
  }

  useEffect(() => {
    const abort = new AbortController();
    commandLifetime.current = abort;
    setPendingRestoreState({ key: pendingKey, status: 'loading' });
    setBusy(true);
    void readManagedPending(pendingKey).then(
      (value) => {
        if (abort.signal.aborted) return;
        const saved = readPending(pendingKey, value);
        pendingRef.current = saved;
        setPending(saved);
        setPendingRestoreState({ key: pendingKey, status: 'ready' });
        if (saved?.worktree) {
          setWorktreeMode(true);
        }
        setBusy(false);
      },
      () => {
        if (!abort.signal.aborted) {
          setPendingRestoreState({ key: pendingKey, status: 'failed' });
        }
      },
    );
    return () => abort.abort();
  }, [pendingKey]);

  useEffect(() => {
    if (!selected || pending || !provider.sessionWorktrees) return;
    const abort = new AbortController();
    setWorktreeOptions(undefined);
    const timer = setTimeout(() => {
      void provider
        .sessionWorktrees!.options(
          {
            workspaceId: selected,
            cwdRelative,
          },
          { clientId, signal: abort.signal },
        )
        .then(
          (value) => {
            if (!abort.signal.aborted) {
              setWorktreeOptions({ source: worktreeSource, value });
              setBranchObservation({
                scope: branchScope,
                branch: value.currentBranch ?? null,
              });
            }
          },
          (failure: unknown) => {
            if (!abort.signal.aborted) {
              setWorktreeOptions({
                source: worktreeSource,
                error: message(failure),
              });
              setBranchObservation({ scope: branchScope, branch: null });
            }
          },
        );
    }, 200);
    return () => {
      abort.abort();
      clearTimeout(timer);
    };
  }, [
    provider.sessionWorktrees,
    clientId,
    selected,
    cwdRelative,
    branchScope,
    worktreeSource,
    worktreeMode,
    pending,
    worktreeOptionsRevision,
  ]);

  useEffect(() => {
    if (selected) selectionRemoved.current = false;
    try {
      sessionStorage.setItem(selectionKey, selected);
    } catch {
      /* Selection is advisory. */
    }
  }, [selectionKey, selected]);

  const newWorkspaceTriggerRef = useRef<HTMLButtonElement | null>(null);
  const creationDialogOpenerRef = useRef<HTMLElement | null>(null);
  const personalWorkerBrowserClient = useMemo(
    () =>
      binding.personalWorker
        ? {
            listDirectory: (
              nodeId: string,
              path: string,
              signal?: AbortSignal,
            ) =>
              binding.personalWorker!.listDirectory(nodeId, path, {
                clientId,
                signal,
              }),
            probeDirectory: (
              nodeId: string,
              path: string,
              signal?: AbortSignal,
            ) =>
              binding.personalWorker!.probeDirectory(nodeId, path, {
                clientId,
                signal,
              }),
          }
        : undefined,
    [binding.personalWorker, clientId],
  );
  const workerSupport = useWorkspaceBindingWorkerSupport({
    providerStorageKey: provider.storageKey,
    items,
    workspaceDialogOpen,
    directoryPickerOpen: Boolean(directoryPicker),
    creationInteractive,
    hasPendingWorkspace: Boolean(pendingWorkspace),
    busy: busy || workspaceCreating,
    managedModeLabel: t('managed.managedMode'),
    onRefreshRevision: (removedId) => {
      if (removedId && removedId === selectedRef.current) {
        // A draft for the removed Worker must not move to the local default.
        selectionRemoved.current = true;
        setSelected('');
        setCwdRelative('.');
        cwdEdited.current = false;
        setUnconfirmedRetention(undefined);
      }
      setRevision((current) => current + 1);
    },
    onCloseDirectoryPicker: () => setDirectoryPicker(undefined),
    onCloseWorkspaceDialog: () => setWorkspaceDialogOpen(false),
    onWorkspaceCreationOpenChange,
    returnFocusRef: newWorkspaceTriggerRef,
    managedBinding: { binding, clientId },
    inlinePersonalWorker: binding.personalWorker
      ? {
          nodes: personalWorkerNodes,
          loading: personalWorkerNodesLoading,
          error: personalWorkerNodesError,
          refresh: () => setPersonalWorkerNodesRetry((n) => n + 1),
          target: effectiveTarget,
          onTargetChange: handleCreationTargetChange,
          selectedNodeId: pendingWorkspace
            ? (pendingWorkspace.personalWorkerNodeId ?? '')
            : selectedRemoteNodeId,
          onSelectedNodeIdChange: handleSelectedRemoteNodeChange,
          disabled: busy || workspaceCreating || Boolean(pendingWorkspace),
          remoteContent:
            !pendingWorkspace &&
            selectedPersonalWorkerNode &&
            personalWorkerBrowserClient ? (
              <PersonalWorkerDirectoryBrowser
                node={selectedPersonalWorkerNode}
                client={personalWorkerBrowserClient}
                path={personalWorkerPath}
                onPathChange={(nextPath) => {
                  setPersonalWorkerPath(nextPath);
                  setWorkspaceError(undefined);
                }}
                isolationClass={personalWorkerIsolation}
                onIsolationClassChange={(isolation) => {
                  setPersonalWorkerIsolation(isolation);
                  setWorkspaceError(undefined);
                }}
                probeError={workerProbeError}
                onProbeErrorChange={setWorkerProbeError}
                onBrowsingChange={handlePersonalWorkerBrowsingChange}
                disabled={workspaceCreating}
              />
            ) : undefined,
        }
      : undefined,
    onBoundWorkspace: finishBinding,
  });

  function finishBinding(workspace: ManagedAgentWorkspace) {
    setUnconfirmedRetention(undefined);
    setItems((current) => [
      ...current.filter((item) => item.workspaceId !== workspace.workspaceId),
      workspace,
    ]);
    setSelected(workspace.workspaceId);
    setCwdRelative(workspace.defaultCwdRelative ?? '.');
    cwdEdited.current = false;
    setError(undefined);
    setPathError(undefined);
    onSelectWorkspace?.(workspace.workspaceId);
    onWorkspaceCreated?.(workspace.workspaceId);
    onWorkspaceCreationOpenChange?.(false);
  }
  const activeExecutionTarget = binding.personalWorker
    ? effectiveTarget
    : workerSupport.executionTarget;

  const showWorkspaceFields =
    activeExecutionTarget !== 'remote-worker' ||
    Boolean(binding.personalWorker);
  const submittingRemoteWorkspace =
    workspaceCreating && activeExecutionTarget === 'remote-worker';
  const remoteTargetCannotCreate =
    personalWorkerBrowsing ||
    Boolean(workerProbeError) ||
    !selectedPersonalWorkerNode?.online ||
    Boolean(selectedPersonalWorkerNode?.draining) ||
    selectedPersonalWorkerNode?.status !== 'ACTIVE' ||
    !personalWorkerPath.trim() ||
    personalWorkerPath.trim().length > 1024 ||
    (workspaceName.trim().length > 0 &&
      !validWorkspaceName(workspaceName.trim()));
  const cleanPersonalWorkerPath = personalWorkerPath.trim();

  async function updatePending(value?: PendingCreation) {
    const abort = commandLifetime.current;
    pendingRef.current = value;
    setPending(value);
    if (!(await savePending(pendingKey, value)) && !abort?.signal.aborted)
      setError(t('managed.workspaceStorageUnavailable'));
  }

  useEffect(() => {
    const abort = new AbortController();
    lifetime.current = abort;
    setLoading(true);
    setError(undefined);
    void (async () => {
      try {
        const page = await binding.list({
          clientId,
          limit: 50,
          signal: abort.signal,
        });
        if (abort.signal.aborted) return;
        setSupported(page.supported);
        setCanCreateWorkspace(page.canCreateWorkspace === true);
        setCanSelectDirectory(page.canSelectDirectory === true);
        setCanImportLocalDirectory(page.canImportLocalDirectory === true);
        setCanRestore(page.supported && page.canRestoreWorkspace === true);
        setSupportsApprovalModeSelection(
          page.supportsApprovalModeSelection === true,
        );
        setItems([
          ...new Map(
            [
              ...page.data,
              ...(page.defaultWorkspace ? [page.defaultWorkspace] : []),
            ].map((item) => [item.workspaceId, item]),
          ).values(),
        ]);
        setNextCursor(page.nextCursor);
        const previous = selectedRef.current;
        const explicit =
          previous === requestedWorkspaceRef.current ||
          isPersonalWorkerWorkspaceId(previous);
        if (previous) {
          try {
            const retained = await binding.get(previous, {
              clientId,
              signal: abort.signal,
            });
            if (abort.signal.aborted) return;
            if (retained.workspaceId !== previous)
              throw new Error(t('managed.workspaceLoadFailed'));
            setUnconfirmedRetention(undefined);
            if (!cwdEdited.current)
              setCwdRelative(retained.defaultCwdRelative ?? '.');
            setItems((current) => [
              ...new Map(
                [...current, retained].map((item) => [item.workspaceId, item]),
              ).values(),
            ]);
            if (
              isPersonalWorkerWorkspaceId(previous) &&
              retained.state !== 'active'
            ) {
              setError(computeCopy.remoteDirectoryWorkspaceUnavailable);
              return;
            }
            if (!retained.canCreateSession) {
              if (explicit) {
                setError(t('managed.workspacePermission'));
                return;
              }
              setSelected(
                page.defaultWorkspace?.workspaceId !== previous
                  ? (page.defaultWorkspace?.workspaceId ?? '')
                  : '',
              );
              setCwdRelative(page.defaultWorkspace?.defaultCwdRelative ?? '.');
            }
          } catch (failure) {
            if (abort.signal.aborted) return;
            if (explicit) {
              setUnconfirmedRetention(undefined);
              setItems((current) =>
                current.filter((item) => item.workspaceId !== previous),
              );
              setError(
                `${t('managed.workspaceLoadFailed')} ${message(failure)}`,
              );
              return;
            }
            if (
              failure instanceof JavaManagedAgentHttpError &&
              failure.status === 404
            ) {
              setUnconfirmedRetention(undefined);
              setItems((current) =>
                current.filter((item) => item.workspaceId !== previous),
              );
              setSelected(
                page.defaultWorkspace?.workspaceId !== previous
                  ? (page.defaultWorkspace?.workspaceId ?? '')
                  : '',
              );
              setCwdRelative(page.defaultWorkspace?.defaultCwdRelative ?? '.');
              if (previous !== page.defaultWorkspace?.workspaceId) {
                setError(
                  page.defaultWorkspace?.workspaceId
                    ? t('managed.workspaceSelectionFallbackNotice', {
                        name: previous,
                      })
                    : t('managed.workspaceSelectionLostNotice', {
                        name: previous,
                      }),
                );
              }
            } else {
              setUnconfirmedRetention(previous);
              setError(
                `${t('managed.workspaceLoadFailed')} ${message(failure)}`,
              );
            }
          }
        } else if (!selectionRemoved.current) {
          setUnconfirmedRetention(undefined);
          setSelected(page.defaultWorkspace?.workspaceId ?? '');
          setCwdRelative(page.defaultWorkspace?.defaultCwdRelative ?? '.');
        }
      } catch (failure) {
        if (abort.signal.aborted) return;
        setSupported(false);
        setCanCreateWorkspace(false);
        setCanSelectDirectory(false);
        setCanImportLocalDirectory(false);
        setCanRestore(false);
        setSupportsApprovalModeSelection(false);
        setError(
          failure instanceof JavaManagedAgentHttpError && failure.status === 404
            ? t('managed.workspaceUnsupported')
            : failure instanceof JavaManagedAgentHttpError &&
                (failure.status === 401 || failure.status === 403)
              ? t('managed.workspacePermission')
              : `${t('managed.workspaceLoadFailed')} ${message(failure)}`,
        );
      } finally {
        if (!abort.signal.aborted) setLoading(false);
      }
    })();
    return () => abort.abort();
  }, [binding, clientId, computeCopy, revision, t, workspaceRevision]);

  useEffect(() => {
    const abort = new AbortController();
    if (!loadSessionOptions) {
      setSessionOptions(undefined);
      setOptionsError(undefined);
      setOptionsUnsupported(false);
      setOptionsLoading(false);
      return () => abort.abort();
    }
    setOptionsLoading(true);
    setOptionsError(undefined);
    setOptionsUnsupported(false);
    void (async () => {
      try {
        if (!binding.getSessionOptions)
          throw new Error(t('managed.approvalOptionsInvalid'));
        const options = await binding.getSessionOptions(agentId, {
          clientId,
          workspaceId: selected || undefined,
          signal: abort.signal,
        });
        if (abort.signal.aborted) return;
        if (
          !isManagedInitialApprovalMode(options.approvalMode) ||
          !Array.isArray(options.availableApprovalModes) ||
          !options.availableApprovalModes.every(isManagedInitialApprovalMode) ||
          (supportsApprovalModeSelection &&
            (options.availableApprovalModes.length === 0 ||
              !options.availableApprovalModes.includes(
                options.approvalMode,
              ))) ||
          (options.models !== undefined &&
            (!Array.isArray(options.models) ||
              options.models.some(
                (item) =>
                  typeof item?.modelId !== 'string' ||
                  !item.modelId.trim() ||
                  typeof item.label !== 'string' ||
                  !item.label.trim() ||
                  (item.contextWindowSize !== undefined &&
                    (typeof item.contextWindowSize !== 'number' ||
                      !Number.isSafeInteger(item.contextWindowSize) ||
                      item.contextWindowSize < 1)),
              ) ||
              new Set(options.models.map((item) => item.modelId)).size !==
                options.models.length))
        ) {
          throw new Error(t('managed.approvalOptionsInvalid'));
        }
        if (agentId === binding.agentId) {
          if (options.modelSelectionSupported && options.models !== undefined) {
            setCatalogModels(options.models);
          } else if (
            options.modelSelectionSupported === false &&
            Array.isArray(options.models)
          ) {
            setCatalogModels([]);
          } else {
            setCatalogModels(null);
          }
        }
        setSessionOptions((current) => ({
          ...options,
          agentId,
          workspaceId: selected,
          approvalMode:
            supportsApprovalModeSelection &&
            current?.agentId === agentId &&
            Array.isArray(options.availableApprovalModes) &&
            options.availableApprovalModes.includes(current.approvalMode)
              ? current.approvalMode
              : options.approvalMode,
        }));
      } catch (failure) {
        if (abort.signal.aborted) return;
        const unsupported =
          !supportsApprovalModeSelection &&
          isUnsupportedModelPreferencesError(failure);
        setSessionOptions(undefined);
        setOptionsUnsupported(unsupported);
        setOptionsError(
          unsupported
            ? undefined
            : `${t(
                supportsApprovalModeSelection
                  ? 'managed.approvalOptionsLoadFailed'
                  : 'managed.model.optionsError',
              )} ${message(failure)}`,
        );
      } finally {
        if (!abort.signal.aborted) setOptionsLoading(false);
      }
    })();
    return () => abort.abort();
  }, [
    binding,
    clientId,
    agentId,
    selected,
    supportsApprovalModeSelection,
    loadSessionOptions,
    optionsRevision,
    t,
  ]);

  useEffect(() => {
    if (
      !loadSessionOptions ||
      agentId === binding.agentId ||
      !binding.getSessionOptions
    )
      return;
    const abort = new AbortController();
    void (async () => {
      try {
        const options = await binding.getSessionOptions!(binding.agentId, {
          clientId,
          signal: abort.signal,
        });
        if (abort.signal.aborted) return;
        if (
          options.models !== undefined &&
          (!Array.isArray(options.models) ||
            options.models.some(
              (item) =>
                typeof item?.modelId !== 'string' ||
                !item.modelId.trim() ||
                typeof item.label !== 'string' ||
                !item.label.trim(),
            ) ||
            new Set(options.models.map((item) => item.modelId)).size !==
              options.models.length)
        )
          return;
        if (options.modelSelectionSupported && options.models !== undefined) {
          setCatalogModels(options.models);
        } else if (
          options.modelSelectionSupported === false &&
          Array.isArray(options.models)
        ) {
          setCatalogModels([]);
        } else {
          setCatalogModels(null);
        }
      } catch {
        /* Non-blocking catalog discovery when viewing another agent preset. */
      }
    })();
    return () => abort.abort();
  }, [binding, clientId, agentId, loadSessionOptions, optionsRevision]);

  const currentOptions =
    sessionOptions?.agentId === agentId &&
    sessionOptions.workspaceId === selected
      ? sessionOptions
      : undefined;
  const reasoningEffortSupported =
    currentOptions?.reasoningEffortSupported === true;
  const selectedCatalogModel =
    modelId && currentOptions?.modelSelectionSupported === true
      ? catalogModels?.find((item) => item.modelId === modelId)
      : undefined;
  const displayedCatalogModel =
    pending !== undefined
      ? pending.modelId
        ? catalogModels?.find((item) => item.modelId === pending.modelId)
        : undefined
      : selectedCatalogModel;
  const effectiveReasoningEffort =
    selectedReasoningEffort === undefined
      ? reasoningEffort
      : carryManagedReasoningEffort(
          selectedCatalogModel,
          selectedReasoningEffort,
          reasoningEffortSupported,
        );
  const currentReasoning = toManagedReasoningControls(
    displayedCatalogModel,
    pending ? pending.reasoningEffort : effectiveReasoningEffort,
    reasoningEffortSupported,
  );
  function selectModelValue(id: string): boolean {
    if (busy || encoding.current || workspaceCreating || pendingRef.current)
      return false;
    const nextPreset = availableModels.find((item) => item.key === id);
    const nextCatalogModel =
      nextPreset?.modelId && currentOptions?.modelSelectionSupported === true
        ? catalogModels?.find((entry) => entry.modelId === nextPreset.modelId)
        : undefined;
    setSelectedModel(id);
    setSelectedReasoningEffort(
      selectedReasoningEffort === undefined
        ? undefined
        : carryManagedReasoningEffort(
            nextCatalogModel,
            selectedReasoningEffort,
            reasoningEffortSupported,
          ),
    );
    return true;
  }
  const supportedSkillsSource = currentOptions?.skillsSupported
    ? creationSkills
    : undefined;
  const skills = useManagedSkills(
    provider,
    clientId,
    undefined,
    supportedSkillsSource,
  );
  const fileReferences = useManagedFileReferences(
    provider,
    clientId,
    currentOptions?.inputAttachments && !worktreeRequested
      ? {
          workspaceId: selected,
          cwdRelative,
          filesSupported: isPersonalWorkerWorkspaceId(selected)
            ? false
            : undefined,
        }
      : undefined,
  );
  const approvalReady =
    !modelLoading &&
    !modelPreferencesRetryRequired &&
    !optionsLoading &&
    (!supportsApprovalModeSelection || Boolean(currentOptions)) &&
    (modelId === undefined ||
      currentOptions?.modelSelectionSupported === true ||
      optionsUnsupported) &&
    (effectiveReasoningEffort === undefined || reasoningEffortSupported);
  const pendingModelOptionsPending = Boolean(
    pending &&
      !pending.sessionId &&
      pending.modelId !== undefined &&
      !optionsUnsupported &&
      currentOptions?.modelSelectionSupported !== true,
  );
  const optionsResolved = Boolean(currentOptions) || optionsUnsupported;
  const pendingReasoningEffortPending = Boolean(
    pending &&
      !pending.sessionId &&
      pending.reasoningEffort !== undefined &&
      optionsResolved &&
      currentOptions?.reasoningEffortSupported !== true,
  );
  useEffect(() => {
    if (
      !pendingReasoningEffortPending ||
      !pending ||
      optionsLoading ||
      optionsError
    )
      return;
    const next = { ...pending };
    delete next.reasoningEffort;
    pendingRef.current = next;
    setPending(next);
    setError(t('managed.pendingEffortUnavailable'));
    void savePending(pendingKey, next);
  }, [
    optionsError,
    optionsLoading,
    pending,
    pendingKey,
    pendingReasoningEffortPending,
    t,
  ]);
  const displayedApprovalMode = pending
    ? pending.approvalMode
    : supportsApprovalModeSelection
      ? currentOptions?.approvalMode
      : undefined;
  const pendingModelKey = pending ? managedModelKey(pending) : undefined;
  const editorCurrentModel = pending
    ? pendingModelKey &&
      availableModels.some((item) => item.key === pendingModelKey)
      ? pendingModelKey
      : (pending.modelId ?? pending.agentId)
    : selectedModel;
  const composerFooterModel = pending
    ? (pending.modelId ?? pending.agentId)
    : selectedModel && (selectedPreset.modelId ?? selectedPreset.agentId);
  const selectionModelHealthById = modelHealthById
    ? new Map([
        ...modelHealthById.entries(),
        ...availableModels.flatMap((item) => {
          if (!item.modelId) return [];
          const health = modelHealthById.get(item.modelId);
          return health ? [[item.key, health] as const] : [];
        }),
      ])
    : undefined;
  const modelPreferencesNotice = modelPreferencesFailed ? (
    <div
      role="alert"
      className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground"
    >
      <span>{t('managed.model.optionsError')}</span>
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={retryModelPreferences}
      >
        {t('managed.model.reload')}
      </Button>
    </div>
  ) : modelPreferencesRetryRequired && !modelLoading ? (
    <p role="alert" className="text-sm text-muted-foreground">
      {t('settings.option.serve.newSessionModel.unavailable')}
    </p>
  ) : null;
  // Background list/options/@-file fetches stay soft: hard-disabling the
  // editor during them would drop keystrokes (createOrRead does not gate on
  // these flags). Only the creation request itself is "processing" work for
  // the host override map — this screen has no turn and no queue.
  const composerPreparing =
    busy || loading || optionsLoading || modelLoading || fileReferences.busy;
  const remoteSelected = isPersonalWorkerWorkspaceId(selected);
  const selectedWorkspaceReady = items.some(
    (item) =>
      item.workspaceId === selected &&
      item.canCreateSession &&
      (!remoteSelected || item.state === 'active'),
  );
  const composerBlocked =
    !interactive ||
    // The prepare window and the creation request itself both set `busy`, and
    // `createOrRead` early-returns on it: without this the composer accepts a
    // prompt it will silently drop (and clear once the session is created).
    busy ||
    workspaceSelectionBlocked ||
    workspaceCreating ||
    Boolean(pending) ||
    !approvalReady ||
    !worktreeReady ||
    worktreePopoverOpen;

  async function loadMore() {
    const abort = lifetime.current;
    if (!abort || abort.signal.aborted || !nextCursor || loading) return;
    setLoading(true);
    try {
      const page = await binding.list({
        clientId,
        cursor: nextCursor,
        limit: 50,
        signal: abort.signal,
      });
      if (abort.signal.aborted) return;
      setSupported(page.supported);
      setCanCreateWorkspace(page.canCreateWorkspace === true);
      setSupportsApprovalModeSelection(
        page.supportsApprovalModeSelection === true,
      );
      setItems((current) => [
        ...new Map(
          [...current, ...page.data].map((item) => [item.workspaceId, item]),
        ).values(),
      ]);
      setNextCursor(page.nextCursor);
    } catch (failure) {
      if (!abort.signal.aborted) setError(message(failure));
    } finally {
      if (!abort.signal.aborted) setLoading(false);
    }
  }

  async function createOrRead(
    text?: string,
    commit?: ComposerSubmitCommit,
    images?: PromptImage[],
    files?: PromptFile[],
    metadata?: ComposerSubmitMetadata,
  ) {
    const abort = commandLifetime.current;
    if (
      creationOnly ||
      !abort ||
      abort.signal.aborted ||
      busy ||
      encoding.current ||
      workspaceCreatingRef.current
    )
      return;
    let attempt = pendingRef.current;
    if (
      attempt?.approvalMode !== undefined &&
      !attempt.sessionId &&
      !supportsApprovalModeSelection
    )
      return;
    if (
      attempt?.modelId !== undefined &&
      !attempt.sessionId &&
      currentOptions?.modelSelectionSupported !== true &&
      !optionsUnsupported
    )
      return;
    if (
      attempt?.reasoningEffort !== undefined &&
      !attempt.sessionId &&
      optionsResolved &&
      currentOptions?.reasoningEffortSupported !== true
    )
      return;
    if (
      attempt?.reasoningEffort !== undefined &&
      !attempt.sessionId &&
      currentOptions?.reasoningEffortSupported !== true
    )
      return;
    if (attempt?.worktree && !attempt.sessionId && !provider.sessionWorktrees)
      return;
    const firstSubmission = !attempt;
    if (!attempt) {
      if (
        loading ||
        workspaceSelectionBlocked ||
        switchTo ||
        (requestedWorkspaceRef.current &&
          handledWorkspaceRequest.current !== requestedWorkspaceRef.current)
      )
        return;
      if (
        text !== undefined &&
        !text.trim() &&
        !images?.length &&
        !files?.length
      )
        return;
      if (!approvalReady || !worktreeReady) return;
      if (!supported || !selectedPreset || !selectedWorkspaceReady) {
        if (text !== undefined) setError(t('managed.workspaceChoose'));
        return;
      }
      let input: ManagedInputBlock[] = [];
      let skills: ManagedSessionSkill[] = [];
      const source = supportedSkillsSource;
      encoding.current = true;
      setBusy(true);
      try {
        if (source) {
          skills = await source.load(abort.signal);
          if (source !== skillsSourceRef.current)
            throw new Error(t('managed.creationSkillsSourceChanged'));
          if (!isManagedSessionSkills(skills))
            throw new Error(t('managed.creationSkillsUnavailable'));
        }
        if (text !== undefined) {
          const prepared = await fileReferences.prepareInput(
            text,
            files,
            metadata,
          );
          input = await encodeManagedInput(
            prepared.text,
            images,
            prepared.files,
          );
          fileReferences.assertCurrent();
        }
      } catch (failure) {
        setError(message(failure));
        return;
      } finally {
        encoding.current = false;
        setBusy(false);
      }
      if (abort.signal.aborted) return;
      if (source && source !== skillsSourceRef.current) {
        setError(t('managed.creationSkillsSourceChanged'));
        return;
      }
      attempt = {
        agentId,
        ...(modelId === undefined ? {} : { modelId }),
        ...(modelId !== undefined && effectiveReasoningEffort !== undefined
          ? { reasoningEffort: effectiveReasoningEffort }
          : {}),
        workspaceId: selected,
        cwdRelative,
        ...(worktreeRequested ? { worktree: {} } : {}),
        input,
        clientId,
        idempotencyKey: managedRequestId(),
        ...(skills.length ? { skills: structuredClone(skills) } : {}),
        ...(extensionPins.length
          ? { extensionPins: structuredClone(extensionPins) }
          : {}),
        ...(supportsApprovalModeSelection && currentOptions
          ? { approvalMode: currentOptions.approvalMode }
          : {}),
        ...(planMode && currentOptions?.planModeSupported
          ? { planMode: true }
          : {}),
      };
      encoding.current = true;
      setBusy(true);
      const persisted = await savePending(pendingKey, attempt);
      encoding.current = false;
      if (abort.signal.aborted) return;
      if (!persisted) {
        setError(t('managed.workspaceStorageUnavailable'));
        setBusy(false);
        return;
      }
      pendingRef.current = attempt;
      setPending(attempt);
      acceptedCommit.current = commit;
    }
    setBusy(true);
    setError(undefined);
    setPathError(undefined);
    // Both the creation request and a read-back-only retry (a pending attempt
    // that already carries a sessionId) are "processing" for this screen: the
    // latch has to wrap the whole block, not just the createSession branch.
    let creating = false;
    try {
      creating = true;
      setCreatingSession(true);
      if (!attempt.sessionId) {
        const request = {
          agentId: attempt.agentId,
          ...(attempt.modelId === undefined
            ? {}
            : { modelId: attempt.modelId }),
          ...(attempt.reasoningEffort === undefined
            ? {}
            : { reasoningEffort: attempt.reasoningEffort }),
          workspaceId: attempt.workspaceId,
          cwdRelative: attempt.cwdRelative,
          ...(attempt.worktree ? { worktree: attempt.worktree } : {}),
          ...(attempt.skills?.length ? { skills: attempt.skills } : {}),
          ...(attempt.extensionPins === undefined
            ? {}
            : { extensionPins: attempt.extensionPins }),
          ...(attempt.approvalMode === undefined
            ? {}
            : { approvalMode: attempt.approvalMode }),
          ...(attempt.planMode === undefined
            ? {}
            : { planMode: attempt.planMode }),
        };
        const command = {
          clientId: attempt.clientId,
          idempotencyKey: attempt.idempotencyKey,
          signal: abort.signal,
        };
        const initial = attempt.input.length > 0;
        if (initial && !binding.createSession)
          throw new Error(
            'The provider no longer supports initial Workspace input',
          );
        const admitted = initial
          ? await binding.createSession!(
              {
                ...request,
                text: managedInputText(attempt.input),
                ...(attempt.input.some(
                  (block) =>
                    block.type === 'input_file' || block.type === 'input_image',
                )
                  ? { input: attempt.input }
                  : {}),
              },
              command,
            )
          : await binding.createEmpty(request, command);
        if (abort.signal.aborted) return;
        attempt = { ...attempt, sessionId: admitted.sessionId };
        await updatePending(attempt);
        if (abort.signal.aborted) return;
      }
      const createdSessionId = attempt.sessionId;
      if (!createdSessionId)
        throw new Error('Create response is missing sessionId');
      const session = await provider.getSession(createdSessionId, {
        clientId: attempt.clientId,
        signal: abort.signal,
      });
      if (abort.signal.aborted) return;
      if (
        session.sessionId !== createdSessionId ||
        (attempt.modelId !== undefined &&
          session.modelSelection?.modelId !== attempt.modelId) ||
        (attempt.reasoningEffort !== undefined &&
          session.modelSelection?.reasoningEffort !==
            attempt.reasoningEffort) ||
        (attempt.approvalMode !== undefined &&
          session.initialApprovalMode !== attempt.approvalMode) ||
        ((effectivePresets.length > 0 || session.agentId !== undefined) &&
          session.agentId !== attempt.agentId) ||
        !session.workspace ||
        session.workspace.workspaceId !== attempt.workspaceId ||
        typeof session.workspace.cwdRelative !== 'string' ||
        !session.workspace.cwdRelative ||
        (attempt.worktree &&
          (!session.worktree ||
            session.worktree.sessionId !== createdSessionId ||
            session.worktree.workspaceId !== attempt.workspaceId ||
            session.worktree.cwdRelative !== session.workspace.cwdRelative))
      ) {
        throw new Error(
          t('managed.workspaceProtocolError', {
            sessionId: createdSessionId,
          }),
        );
      }
      if (attempt.input.length) {
        if (acceptedCommit.current) acceptedCommit.current();
        else editor.current?.clear();
      }
      acceptedCommit.current = undefined;
      await updatePending(undefined);
      if (abort.signal.aborted) return;
      onCreated(createdSessionId, session.workspace.workspaceId);
    } catch (failure) {
      if (abort.signal.aborted) return;
      if (
        attempt.sessionId === undefined &&
        failure instanceof JavaManagedAgentHttpError &&
        failure.status >= 400 &&
        failure.status < 500 &&
        failure.status !== 408 &&
        failure.status !== 429 &&
        firstSubmission
      ) {
        await updatePending(undefined);
        if (abort.signal.aborted) return;
        if (
          failure.code === 'unsupported_approval_mode' ||
          failure.code === 'unsupported_model'
        )
          setOptionsRevision((value) => value + 1);
        if (failure.code === 'invalid_cwd') setPathError(message(failure));
        else setError(message(failure));
      } else {
        await updatePending(attempt);
        if (abort.signal.aborted) return;
        setError(message(failure));
      }
    } finally {
      if (creating) setCreatingSession(false);
      if (!abort.signal.aborted) setBusy(false);
    }
  }

  const selectWorkspace = useCallback(
    (workspaceId: string, target?: ManagedAgentWorkspace) => {
      selectedRef.current = workspaceId;
      setUnconfirmedRetention(undefined);
      setSelected(workspaceId);
      setCwdRelative(
        (target ?? items.find((item) => item.workspaceId === workspaceId))
          ?.defaultCwdRelative ?? '.',
      );
      cwdEdited.current = false;
      onSelectWorkspace?.(workspaceId);
    },
    [items, onSelectWorkspace],
  );

  const choose = useCallback(
    (workspaceId: string, target?: ManagedAgentWorkspace) => {
      if (!workspaceId) return;
      if (workspaceId === selected) return;
      setError(undefined);
      if (
        cwdRelative !==
        (items.find((item) => item.workspaceId === selected)
          ?.defaultCwdRelative ?? '.')
      )
        setSwitchTo(workspaceId);
      else selectWorkspace(workspaceId, target);
    },
    [selected, cwdRelative, items, selectWorkspace],
  );

  useEffect(() => {
    if (!workspaceId) handledWorkspaceRequest.current = undefined;
    if (!workspaceId || workspaceId === handledWorkspaceRequest.current) {
      setSelectingWorkspace(false);
      return;
    }
    if (!interactive || loading || busy || pending || workspaceCreating) return;
    const abort = new AbortController();
    setSelectingWorkspace(true);
    void binding
      .get(workspaceId, { clientId, signal: abort.signal })
      .then((target) => {
        if (abort.signal.aborted) return;
        if (target.workspaceId !== workspaceId || !target.canCreateSession)
          throw new Error(t('managed.workspacePermission'));
        handledWorkspaceRequest.current = workspaceId;
        setUnconfirmedRetention(undefined);
        setItems((current) => [
          ...current.filter((item) => item.workspaceId !== workspaceId),
          target,
        ]);
        choose(workspaceId, target);
      })
      .catch((failure: unknown) => {
        if (abort.signal.aborted) return;
        handledWorkspaceRequest.current = workspaceId;
        setUnconfirmedRetention(undefined);
        cwdEdited.current = false;
        setCwdRelative('.');
        setSelected(workspaceId);
        setItems((current) =>
          current.filter((item) => item.workspaceId !== workspaceId),
        );
        setError(`${t('managed.workspaceLoadFailed')} ${message(failure)}`);
      })
      .finally(() => {
        if (!abort.signal.aborted) setSelectingWorkspace(false);
      });
    return () => abort.abort();
  }, [
    workspaceId,
    interactive,
    loading,
    busy,
    pending,
    workspaceCreating,
    binding,
    clientId,
    choose,
    t,
  ]);

  async function createWorkspace(
    directory?: Omit<PendingWorkspace, 'idempotencyKey'>,
  ) {
    const abort = commandLifetime.current;
    const isPersonalWorkerSubmission = pendingWorkspaceRef.current
      ? Boolean(pendingWorkspaceRef.current.personalWorkerNodeId)
      : !directory && activeExecutionTarget === 'remote-worker';
    if (isPersonalWorkerSubmission) {
      if (
        !creationInteractive ||
        !abort ||
        abort.signal.aborted ||
        !binding.personalWorker ||
        busy ||
        pendingRef.current ||
        personalWorkerBrowsingRef.current ||
        workspaceCreatingRef.current
      )
        return;
      let attempt = pendingWorkspaceRef.current;
      const firstSubmission = !attempt;
      let frozenThisCall = false;
      if (!attempt) {
        if (workerProbeError) return;
        const node = selectedPersonalWorkerNode;
        const cleanPath = personalWorkerPath.trim();
        if (cleanPath.length > 1024) {
          setWorkspaceError(
            computeCopy.workspaceProbeBlocked('path_exceeds_1024_characters'),
          );
          return;
        }
        if (
          !node ||
          !node.online ||
          node.draining ||
          node.status !== 'ACTIVE' ||
          !cleanPath
        )
          return;
        workspaceCreatingRef.current = true;
        setWorkspaceCreating(true);
        setWorkspaceError(undefined);
        try {
          const probed = await binding.personalWorker.probeDirectory(
            node.nodeId,
            cleanPath,
            { clientId, signal: abort.signal },
          );
          if (abort.signal.aborted) return;
          const reason = directoryProbeReason(probed);
          if (reason) {
            setWorkerProbeError(computeCopy.workspaceProbeBlocked(reason));
            return;
          }
          const canonicalTarget = probed.canonicalPath!.trim();
          const displayName = (
            workspaceName.trim() || personalWorkerPathBasename(canonicalTarget)
          ).trim();
          if (!validWorkspaceName(displayName)) {
            setWorkspaceError(t('managed.newWorkspaceNameInvalid'));
            return;
          }
          const nextAttempt: PendingWorkspace = {
            displayName,
            idempotencyKey: managedRequestId(),
            personalWorkerNodeId: node.nodeId,
            personalWorkerPath: canonicalTarget,
            personalWorkerIsolationClass: personalWorkerIsolation,
            personalWorkerNameIsDefault: !workspaceName.trim(),
          };
          try {
            sessionStorage.setItem(
              workspacePendingKey,
              JSON.stringify(nextAttempt),
            );
          } catch {
            setWorkspaceError(t('managed.workspaceStorageUnavailable'));
            return;
          }
          pendingWorkspaceRef.current = nextAttempt;
          setPendingWorkspace(nextAttempt);
          setPersonalWorkerPath(canonicalTarget);
          attempt = nextAttempt;
          frozenThisCall = true;
        } catch (failure) {
          if (!abort.signal.aborted) {
            setWorkerProbeError(formatWorkerGatewayError(failure, computeCopy));
          }
          return;
        } finally {
          if (!frozenThisCall) {
            workspaceCreatingRef.current = false;
            if (!abort.signal.aborted) setWorkspaceCreating(false);
          }
        }
      }
      if (!attempt.personalWorkerNodeId || !attempt.personalWorkerPath) return;
      const requestedIsolation =
        attempt.personalWorkerIsolationClass ?? 'session';
      workspaceCreatingRef.current = true;
      setWorkspaceCreating(true);
      setWorkspaceError(undefined);
      try {
        const registered = await binding.personalWorker.createWorkspace(
          {
            nodeId: attempt.personalWorkerNodeId,
            path: attempt.personalWorkerPath,
            displayName: attempt.displayName,
            isolationClass: requestedIsolation,
          },
          {
            clientId,
            idempotencyKey: attempt.idempotencyKey,
            signal: abort.signal,
          },
        );
        if (abort.signal.aborted) return;
        if (registered.isolationClass !== requestedIsolation) {
          try {
            sessionStorage.removeItem(workspacePendingKey);
          } catch {
            setWorkspaceError(t('managed.workspaceStorageUnavailable'));
            return;
          }
          pendingWorkspaceRef.current = undefined;
          setPendingWorkspace(undefined);
          setWorkspaceError(
            computeCopy.existingWorkspaceDifferentIsolation(
              registered.isolationClass === 'workspace'
                ? computeCopy.workspaceIsolationWorkspace
                : computeCopy.workspaceIsolationSession,
            ),
          );
          return;
        }
        const created = await readPersonalWorkspace(
          binding,
          registered.workspaceId,
          clientId,
          abort.signal,
          computeCopy,
        );
        if (abort.signal.aborted) return;
        catalog.notifyWorkspaceBound(registered);
        setItems((current) => [
          ...new Map(
            [...current, created].map((item) => [item.workspaceId, item]),
          ).values(),
        ]);
        setSelected(created.workspaceId);
        setCwdRelative(created.defaultCwdRelative ?? '.');
        cwdEdited.current = false;
        pendingWorkspaceRef.current = undefined;
        setPendingWorkspace(undefined);
        try {
          sessionStorage.removeItem(workspacePendingKey);
        } catch {
          // A retained receipt only replays the same completed creation.
        }
        setWorkspaceName('');
        setCreationTarget('local');
        setSelectedRemoteNodeId('');
        setPersonalWorkerPath('');
        setPersonalWorkerIsolation('session');
        setWorkspaceDialogOpen(false);
        onSelectWorkspace?.(created.workspaceId);
        onWorkspaceCreated?.(created.workspaceId);
        onWorkspaceCreationOpenChange?.(false);
      } catch (failure) {
        if (abort.signal.aborted) return;
        if (
          firstSubmission &&
          isWorkerGatewayClientError(failure) &&
          failure.status >= 400 &&
          failure.status < 500 &&
          failure.status !== 408 &&
          failure.status !== 429
        ) {
          try {
            sessionStorage.removeItem(workspacePendingKey);
            pendingWorkspaceRef.current = undefined;
            setPendingWorkspace(undefined);
          } catch {
            // Preserve the frozen operation if local persistence cannot change.
          }
        }
        setWorkspaceError(formatWorkerGatewayError(failure, computeCopy));
      } finally {
        workspaceCreatingRef.current = false;
        if (!abort.signal.aborted) setWorkspaceCreating(false);
      }
      return;
    }
    if (
      !creationInteractive ||
      !abort ||
      abort.signal.aborted ||
      !binding.createWorkspace ||
      !((directory ?? pendingWorkspaceRef.current)?.localPath
        ? canImportLocalDirectory
        : (directory ?? pendingWorkspaceRef.current)?.sourceWorkspaceId
          ? canSelectDirectory
          : canCreateWorkspace) ||
      busy ||
      pendingRef.current ||
      workspaceCreatingRef.current
    )
      return;
    let attempt = pendingWorkspaceRef.current;
    const firstSubmission = !attempt;
    if (!attempt) {
      const displayName = (directory?.displayName ?? workspaceName).trim();
      if (!validWorkspaceName(displayName)) {
        setWorkspaceError(t('managed.newWorkspaceNameInvalid'));
        if (directory) throw new Error(t('managed.newWorkspaceNameInvalid'));
        return;
      }
      attempt = {
        ...directory,
        displayName,
        idempotencyKey: managedRequestId(),
      };
      try {
        sessionStorage.setItem(workspacePendingKey, JSON.stringify(attempt));
      } catch {
        setWorkspaceError(t('managed.workspaceStorageUnavailable'));
        if (directory)
          throw new Error(t('managed.workspaceStorageUnavailable'));
        return;
      }
      pendingWorkspaceRef.current = attempt;
      setPendingWorkspace(attempt);
      setWorkspaceName(displayName);
    }
    workspaceCreatingRef.current = true;
    setWorkspaceCreating(true);
    setWorkspaceError(undefined);
    try {
      const created = await binding.createWorkspace(
        {
          displayName: attempt.displayName,
          ...(attempt.localPath ? { localPath: attempt.localPath } : {}),
          ...(attempt.sourceWorkspaceId
            ? {
                sourceWorkspaceId: attempt.sourceWorkspaceId,
                cwdRelative: attempt.cwdRelative,
              }
            : {}),
        },
        {
          clientId,
          idempotencyKey: attempt.idempotencyKey,
          signal: abort.signal,
        },
      );
      if (abort.signal.aborted) return;
      setItems((current) => [
        ...new Map(
          [...current, created].map((item) => [item.workspaceId, item]),
        ).values(),
      ]);
      setSelected(created.workspaceId);
      setCwdRelative(created.defaultCwdRelative ?? '.');
      cwdEdited.current = false;
      pendingWorkspaceRef.current = undefined;
      setPendingWorkspace(undefined);
      try {
        sessionStorage.removeItem(workspacePendingKey);
      } catch {
        // A retained receipt only replays the same completed creation.
      }
      setWorkspaceName('');
      setWorkspaceDialogOpen(false);
      onSelectWorkspace?.(created.workspaceId);
      onWorkspaceCreated?.(created.workspaceId);
      onWorkspaceCreationOpenChange?.(false);
    } catch (failure) {
      if (abort.signal.aborted) return;
      if (
        firstSubmission &&
        failure instanceof JavaManagedAgentHttpError &&
        [
          'invalid_workspace_name',
          'invalid_local_directory',
          'invalid_cwd',
          'invalid_request',
          'invalid_idempotency_key',
          'workspace_creation_unavailable',
          'workspace_storage_removed',
        ].includes(failure.code)
      ) {
        try {
          sessionStorage.removeItem(workspacePendingKey);
          pendingWorkspaceRef.current = undefined;
          setPendingWorkspace(undefined);
        } catch {
          // Preserve the frozen operation if local persistence cannot change.
        }
      }
      if (
        directory &&
        failure instanceof JavaManagedAgentHttpError &&
        failure.code === 'workspace_storage_removed'
      )
        throw failure;
      setWorkspaceError(message(failure));
      if (directory) setWorkspaceDialogOpen(true);
    } finally {
      workspaceCreatingRef.current = false;
      if (!abort.signal.aborted) setWorkspaceCreating(false);
    }
  }

  const directInput = Boolean(binding.createSession);
  const handoffApplied = useRef(false);
  useEffect(() => {
    if (
      !handoff ||
      handoffApplied.current ||
      !directInput ||
      busy ||
      pending ||
      !editor.current
    )
      return;
    if (!editor.current.getText().trim()) editor.current.setText(handoff.text);
    handoffApplied.current = true;
  }, [handoff, directInput, busy, pending]);
  const workspaceCreationSupported = Boolean(
    hostWorkspaceCreationSupported ||
      (binding.personalWorker &&
        (personalWorkersSupported ||
          Boolean(personalWorkerNodesError) ||
          Boolean(pendingWorkspace?.personalWorkerNodeId))),
  );

  async function browseDirectories() {
    if (pendingWorkspaceRef.current) {
      setWorkspaceDialogOpen(true);
      return;
    }
    const workspaceId =
      directorySource ||
      items.find((item) => item.canSelectDirectory)?.workspaceId;
    if ((!workspaceId && !canImportLocalDirectory) || !binding.directories)
      return;
    setWorkspaceError(undefined);
    try {
      const result = await binding.directories(
        canImportLocalDirectory
          ? { localPath: '' }
          : { workspaceId: workspaceId!, cwdRelative: '.' },
        { clientId, signal: commandLifetime.current?.signal },
      );
      if (commandLifetime.current?.signal.aborted) return;
      setDirectoryPicker({
        workspaceId: canImportLocalDirectory ? undefined : workspaceId,
        root: result.root,
      });
      setWorkspaceDialogOpen(false);
    } catch (failure) {
      if (commandLifetime.current?.signal.aborted) return;
      setWorkspaceError(message(failure));
      setWorkspaceDialogOpen(true);
    }
  }

  const suggestDirectories = useCallback(
    async (prefix: string) => {
      const { root, workspaceId } = directoryPicker!;
      const clean = prefix.replace(/\/+$/, '') || '/';
      if (workspaceId && clean !== root && !clean.startsWith(`${root}/`))
        throw new Error(t('managed.workspaceDirectoryScope'));
      const result = await binding.directories!(
        workspaceId
          ? {
              workspaceId,
              cwdRelative: clean.slice(root.length + 1) || '.',
            }
          : { localPath: clean },
        { clientId, signal: commandLifetime.current?.signal },
      );
      return {
        dir: workspaceId ? clean : result.root,
        sep: '/',
        truncated: result.truncated,
        suggestions: result.directories.map((item) => ({
          name: item.name,
          path: `${workspaceId ? root : result.root.replace(/\/$/, '')}/${item.cwdRelative}`,
        })),
      };
    },
    [binding, clientId, directoryPicker, t],
  );

  const worktreeControl = provider.sessionWorktrees &&
    selected &&
    interactive && (
      <ManagedWorktreePopover
        worktree={worktreeRequested}
        currentBranch={currentBranch}
        open={worktreePopoverOpen}
        onOpenChange={(open) => {
          setWorktreePopoverOpen(open);
          if (open) setWorktreeOptionsRevision((value) => value + 1);
        }}
        disabled={busy || workspaceCreating || Boolean(pending) || loading}
        onWorktreeChange={setWorktreeMode}
        onManage={() => setWorktreesOpen(true)}
      />
    );
  const worktreeStatus =
    worktreeRequested &&
    !pending &&
    (worktreeOptions?.source !== worktreeSource ? (
      <p role="status" className="text-sm text-muted-foreground">
        {worktreeText('checking')}
      </p>
    ) : worktreeOptions.error || !worktreeOptions.value?.supported ? (
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <p role="alert">
          {worktreeOptions.error ??
            worktreeReason(worktreeOptions.value?.reason)}
        </p>
        <Button
          type="button"
          variant="outline"
          disabled={busy || workspaceCreating || loading}
          onClick={() => setWorktreeOptionsRevision((value) => value + 1)}
        >
          {t('managed.refresh')}
        </Button>
      </div>
    ) : null);
  const sessionCreator = (
    <div
      className={`${directInput ? shellStyles.appChatEmpty : ''} flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-2`}
    >
      {unconfirmed && (
        <div className="space-y-2 text-sm" data-managed-unconfirmed>
          <p role="alert" className="text-destructive">
            {t('managed.uncertain')}
          </p>
          <div className="flex flex-wrap gap-2">
            {onUnconfirmedRetry && (
              <Button disabled={busy} onClick={onUnconfirmedRetry}>
                {t('managed.retry')}
              </Button>
            )}
            {onUnconfirmedDiscard && (
              <Button
                variant="ghost"
                disabled={busy}
                onClick={async () => {
                  if (!(await onUnconfirmedDiscard())) return;
                  // This surface owns the only editor that can take the draft
                  // back; the page's composer is not mounted here.
                  editor.current?.setText(unconfirmed.text);
                  restoreManagedAttachments(editor.current, unconfirmed.input);
                }}
              >
                {t('managed.discard')}
              </Button>
            )}
          </div>
        </div>
      )}
      {handoff && (
        <div className="space-y-2 rounded-md border p-3 text-sm" role="status">
          <p>{recoveryText('managed.recovery.handoffNotice')}</p>
          {handoff.truncated && (
            <p>{recoveryText('managed.recovery.handoff.truncated')}</p>
          )}
          {onOpenHandoffSource && (
            <Button variant="outline" onClick={onOpenHandoffSource}>
              {recoveryText('managed.recovery.source')}
            </Button>
          )}
        </div>
      )}
      {!directInput && (
        <h2 className="text-base font-medium">
          {t('managed.workspaceCreateTitle')}
        </h2>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {pendingRestoreFailed && (
        <div>
          <p role="alert" className="text-sm text-destructive">
            {t('managed.pendingRestoreFailed')}
          </p>
          <Button
            variant="outline"
            onClick={async () => {
              const abort = commandLifetime.current;
              if (!abort || abort.signal.aborted) return;
              const discarded = await savePending(pendingKey);
              if (abort.signal.aborted) return;
              if (!discarded) {
                setError(t('managed.pendingDiscardFailed'));
                return;
              }
              pendingRef.current = undefined;
              setPending(undefined);
              setPendingRestoreState({ key: pendingKey, status: 'ready' });
              setBusy(false);
              setError(undefined);
            }}
          >
            {t('managed.discard')}
          </Button>
        </div>
      )}
      {directInput && pathError && (
        <p role="alert" className="text-sm text-destructive">
          {pathError}
        </p>
      )}
      {loading && <p role="status">{t('managed.loading')}</p>}
      {pendingModelOptionsPending && !optionsLoading && !optionsError && (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <p role="alert" className="text-destructive">
            {t('settings.option.serve.newSessionModel.unavailable')}
          </p>
          <Button
            variant="outline"
            disabled={!interactive || optionsLoading}
            onClick={() => setOptionsRevision((value) => value + 1)}
          >
            {t('managed.model.reload')}
          </Button>
        </div>
      )}
      {loadSessionOptions &&
        (!pending ||
          Boolean(provider.modelPreferences) ||
          pendingModelOptionsPending) &&
        optionsLoading && (
          <p role="status">
            {t(
              supportsApprovalModeSelection
                ? 'managed.approvalOptionsLoading'
                : 'managed.model.loading',
            )}
          </p>
        )}
      {loadSessionOptions &&
        (!pending ||
          Boolean(provider.modelPreferences) ||
          pendingModelOptionsPending) &&
        optionsError && (
          <div className="flex items-center gap-2 text-sm">
            <p role="alert" className="text-destructive">
              {optionsError}
            </p>
            <Button
              variant="outline"
              disabled={!interactive || optionsLoading}
              onClick={() => setOptionsRevision((value) => value + 1)}
            >
              {t(
                supportsApprovalModeSelection
                  ? 'managed.refresh'
                  : 'managed.model.reload',
              )}
            </Button>
          </div>
        )}
      {!loading && !supported && !error && (
        <p role="status">{t('managed.workspaceUnsupported')}</p>
      )}
      {!loading && supported && !items.length && !error && (
        <p role="status">{t('managed.workspaceEmpty')}</p>
      )}
      {pendingWorkspace && !workspaceDialogOpen && (
        <Button
          variant="outline"
          disabled={!interactive || busy || Boolean(pending)}
          onClick={() => setWorkspaceDialogOpen(true)}
        >
          {t('managed.newWorkspaceResume')}
        </Button>
      )}
      {!directInput && worktreeControl}
      {!directInput && worktreeStatus}
      {extensionCatalog?.supported &&
        extensionCatalog.extensions.length > 0 && (
          <fieldset
            className="my-2 grid gap-2 text-sm"
            disabled={busy || !!pending}
          >
            <legend>{t('managed.extensions.title')}</legend>
            {extensionCatalog.extensions.map((entry) => (
              <div key={entry.pin.extensionId} className="grid gap-1">
                <label className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    disabled={
                      extensionPins.length >= 32 &&
                      !extensionPins.some(
                        (pin) => pin.extensionId === entry.pin.extensionId,
                      )
                    }
                    checked={extensionPins.some(
                      (pin) => pin.extensionId === entry.pin.extensionId,
                    )}
                    onChange={(event) =>
                      setExtensionPins((old) =>
                        event.target.checked
                          ? old.length < 32 &&
                            !old.some(
                              (pin) =>
                                pin.extensionId === entry.pin.extensionId,
                            )
                            ? [...old, entry.pin]
                            : old
                          : old.filter(
                              (pin) =>
                                pin.extensionId !== entry.pin.extensionId,
                            ),
                      )
                    }
                  />
                  {entry.manifest.name} {entry.manifest.version}
                </label>
                {extensionPins.some(
                  (pin) => pin.extensionId === entry.pin.extensionId,
                ) && (
                  <label className="flex items-center gap-2">
                    {t('managed.extensions.settingsRevision')}
                    <Input
                      type="number"
                      min={1}
                      max={Number.MAX_SAFE_INTEGER}
                      aria-label={`${t('managed.extensions.settingsRevision')}: ${entry.manifest.name}`}
                      value={
                        extensionPins.find(
                          (pin) => pin.extensionId === entry.pin.extensionId,
                        )?.settingsRevision ?? ''
                      }
                      onChange={(event) => {
                        const value = event.target.value;
                        if (
                          value &&
                          (!/^[1-9][0-9]*$/.test(value) ||
                            !Number.isSafeInteger(Number(value)))
                        )
                          return;
                        setExtensionPins((old) =>
                          old.map((pin) =>
                            pin.extensionId === entry.pin.extensionId
                              ? {
                                  ...pin,
                                  settingsRevision: value
                                    ? Number(value)
                                    : undefined,
                                }
                              : pin,
                          ),
                        );
                      }}
                    />
                  </label>
                )}
              </div>
            ))}
          </fieldset>
        )}
      {pending && !busy ? (
        <div className="space-y-2 text-sm">
          <p>{t('managed.workspaceUncertain')}</p>
          <p>
            {pending.workspaceId} / {pending.cwdRelative}
          </p>
          <p>{pending.agentId}</p>
          {pending.sessionId && (
            <p>
              {t('managed.workspaceSessionId')}: {pending.sessionId}
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <Button
              disabled={
                busy ||
                pendingModelOptionsPending ||
                pendingReasoningEffortPending ||
                (!pending.sessionId &&
                  (loading ||
                    !supported ||
                    (Boolean(pending.worktree) && !provider.sessionWorktrees) ||
                    (pending.approvalMode !== undefined &&
                      !supportsApprovalModeSelection)))
              }
              onClick={() => void createOrRead()}
            >
              {pending.sessionId
                ? t('managed.workspaceRetryRead')
                : t('managed.retry')}
            </Button>
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => {
                const initial = pending.input;
                void updatePending(undefined);
                setError(undefined);
                acceptedCommit.current = undefined;
                if (initial.length) {
                  editor.current?.setText(managedInputText(initial));
                  restoreManagedAttachments(editor.current, initial);
                }
                onAbandoned?.();
              }}
            >
              {t('managed.workspaceAbandon')}
            </Button>
          </div>
          <p className="text-muted-foreground">
            {t(
              pending.input.length > 0
                ? 'managed.workspaceAbandonInputWarning'
                : 'managed.workspaceAbandonWarning',
            )}
          </p>
        </div>
      ) : !directInput && interactive ? (
        <form
          className="space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            void createOrRead();
          }}
        >
          {displayedApprovalMode && (
            <>
              <label htmlFor="managed-approval-select">
                {t('status.mode')}
              </label>
              <Select
                value={displayedApprovalMode}
                disabled={
                  busy ||
                  workspaceCreating ||
                  optionsLoading ||
                  !currentOptions ||
                  currentOptions.availableApprovalModes.length <= 1
                }
                onValueChange={(value) => {
                  if (
                    isManagedInitialApprovalMode(value) &&
                    currentOptions?.availableApprovalModes.includes(value)
                  )
                    setSessionOptions({
                      ...currentOptions,
                      approvalMode: value,
                    });
                }}
              >
                <SelectTrigger id="managed-approval-select" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {currentOptions?.availableApprovalModes.map((mode) => (
                    <SelectItem key={mode} value={mode}>
                      {t(`mode.label.${mode}`)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </>
          )}
          {(effectivePresets.length > 0 ||
            availableModels.length > 1 ||
            !selectedModel) && (
            <>
              <label className="block text-sm" htmlFor="managed-model-select">
                {t('managed.modelPreset')}
              </label>
              <Select
                value={selectedModel}
                onValueChange={(id) => {
                  selectModelValue(id);
                }}
                disabled={busy}
              >
                <SelectTrigger id="managed-model-select" className="w-full">
                  <SelectValue placeholder={t('model.select')} />
                </SelectTrigger>
                <SelectContent>
                  {availableModels.map((item) => (
                    <SelectItem key={item.key} value={item.key}>
                      {item.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground">
                {t('managed.modelPinned')}
              </p>
            </>
          )}
          {modelPreferencesNotice}
          <label className="block text-sm" htmlFor="managed-workspace-select">
            {t('managed.workspaceLabel')}
          </label>
          <Select
            value={selected}
            onValueChange={(id) => choose(id)}
            disabled={
              !supported || loading || busy || workspaceSelectionBlocked
            }
          >
            <SelectTrigger id="managed-workspace-select" className="w-full">
              <SelectValue placeholder={t('managed.workspaceChoose')} />
            </SelectTrigger>
            <SelectContent>
              {items.map((item) => (
                <SelectItem
                  key={item.workspaceId}
                  value={item.workspaceId}
                  disabled={!item.canCreateSession}
                >
                  {item.displayName}
                  {workerSupport.formatSelectItemSuffix(item.workspaceId)} (
                  {item.workspaceId})
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {registrationAvailable && binding.registration && (
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => setRegistrationOpen(true)}
            >
              {t('managed.remoteWorkspaceAdd')}
            </Button>
          )}
          {workspaceCreationSupported && (
            <Button
              ref={newWorkspaceTriggerRef}
              type="button"
              variant="outline"
              disabled={loading || busy || workspaceCreating}
              onClick={() => setWorkspaceDialogOpen(true)}
            >
              {t('managed.newWorkspaceTitle')}
            </Button>
          )}
          {nextCursor && (
            <Button
              type="button"
              variant="ghost"
              disabled={loading}
              onClick={() => void loadMore()}
            >
              {t('managed.more')}
            </Button>
          )}
          <Button
            type="button"
            variant="ghost"
            onClick={() => setRevision((n) => n + 1)}
          >
            {t('managed.refresh')}
          </Button>
          <label className="block text-sm" htmlFor="managed-workspace-cwd">
            {t('managed.workspaceDirectory')}
          </label>
          <Input
            id="managed-workspace-cwd"
            value={cwdRelative}
            onChange={(event) => {
              cwdEdited.current = true;
              setCwdRelative(event.target.value);
              setPathError(undefined);
            }}
            aria-invalid={Boolean(pathError)}
            aria-describedby={
              pathError ? 'managed-workspace-path-error' : undefined
            }
            disabled={!supported || busy}
          />
          {pathError && (
            <p
              id="managed-workspace-path-error"
              role="alert"
              className="text-sm text-destructive"
            >
              {pathError}
            </p>
          )}
          <p className="text-xs text-muted-foreground">
            {t('managed.workspaceSharedFiles')}
          </p>
          <Button
            type="submit"
            disabled={
              !supported ||
              loading ||
              workspaceSelectionBlocked ||
              Boolean(switchTo) ||
              !approvalReady ||
              !worktreeReady ||
              busy ||
              !selectedPreset ||
              !selectedWorkspaceReady
            }
          >
            {t('managed.workspaceCreate')}
          </Button>
        </form>
      ) : null}
      {directInput && (
        <div className={shellStyles.chatPane} data-managed-standard-chat>
          <div className={shellStyles.content}>
            {(() => {
              const welcomeProps = {
                version: '',
                cwd: cwdRelative,
                currentModel: composerFooterModel,
                currentMode: displayedApprovalMode ?? '',
              };
              return (
                <>
                  {renderWelcomeHeader ? (
                    renderWelcomeHeader(welcomeProps)
                  ) : (
                    <WelcomeHeader {...welcomeProps} />
                  )}
                  {renderWelcomeFooter?.(welcomeProps)}
                </>
              );
            })()}
          </div>
          <div className={shellStyles.footer}>
            {fileReferences.error && <p role="alert">{fileReferences.error}</p>}
            {modelPreferencesNotice}
            <ChatEditor
              ref={editor}
              commands={skills.commands}
              composerScopeKey={
                handoff
                  ? `managed:${provider.storageKey}:new:handoff:${handoff.sourceSessionId}`
                  : `managed:${provider.storageKey}:new`
              }
              disableLegacyHistoryFallback
              shellModeEnabled={false}
              workspaceFeaturesEnabled={false}
              skills={skills.skills}
              onSkillsOpenChange={
                skills.supported ? skills.onOpenChange : undefined
              }
              skillsLoading={skills.loading}
              skillsLoadError={skills.error}
              skillsLoaded={skills.loaded}
              fileReferenceActions={fileReferences.actions}
              fileUploadTarget={fileReferences.uploadTarget}
              managedFileMenu
              persistFileReferences
              existingFolderWorkspaceSupported={
                registrationAvailable && Boolean(binding.registration)
              }
              onOpenExistingWorkspace={() => {
                if (!busy && !encoding.current && !pendingRef.current)
                  setRegistrationOpen(true);
              }}
              attachmentsEnabled={currentOptions?.inputAttachments === true}
              visibleToolbarActions={
                interactive
                  ? [
                      ...(currentOptions?.inputAttachments ||
                      fileReferences.actions ||
                      skills.supported ||
                      currentOptions?.planModeSupported
                        ? ['addMenu' as const]
                        : []),
                      ...(currentOptions?.planModeSupported
                        ? ['plan' as const]
                        : []),
                      ...(displayedApprovalMode
                        ? ['approvalMode' as const]
                        : []),
                      'model',
                      'workspace',
                    ]
                  : []
              }
              showChatWidthToggle={false}
              contextChipPlacement="below"
              mobileControlsRow
              gitContextControl={worktreeControl}
              currentModel={editorCurrentModel}
              modelPlaceholder={modelLoading ? undefined : t('model.notSet')}
              modelControlsDisabled={
                busy || workspaceCreating || Boolean(pending) || modelLoading
              }
              currentMode={displayedApprovalMode ?? ''}
              planMode={
                pending?.planMode ??
                (currentOptions?.planModeSupported === true && planMode)
              }
              onTogglePlan={
                currentOptions?.planModeSupported
                  ? () => {
                      if (
                        !busy &&
                        !encoding.current &&
                        !pendingRef.current &&
                        !workspaceCreating &&
                        !optionsLoading
                      )
                        setPlanMode((value) => !value);
                    }
                  : undefined
              }
              availableModes={
                pending?.approvalMode
                  ? [pending.approvalMode]
                  : currentOptions?.availableApprovalModes
              }
              modeControlsDisabled={
                busy ||
                workspaceCreating ||
                Boolean(pending) ||
                optionsLoading ||
                !currentOptions ||
                (currentOptions.availableApprovalModes.length <= 1 &&
                  !currentOptions.planModeSupported)
              }
              onSelectMode={(value) => {
                if (
                  !busy &&
                  !encoding.current &&
                  !workspaceCreating &&
                  !pendingRef.current &&
                  !optionsLoading &&
                  isManagedInitialApprovalMode(value) &&
                  currentOptions?.availableApprovalModes.includes(value)
                ) {
                  setSessionOptions({
                    ...currentOptions,
                    approvalMode: value,
                  });
                }
              }}
              availableModels={availableModels.map((item) => ({
                ...toManagedAvailableModel(
                  item.modelId ?? item.agentId,
                  item.label,
                  item.modelId &&
                    currentOptions?.modelSelectionSupported === true
                    ? catalogModels?.find(
                        (entry) => entry.modelId === item.modelId,
                      )
                    : undefined,
                  reasoningEffortSupported,
                ),
                id: item.key,
                hostModelId: item.modelId ?? item.agentId,
              }))}
              modelHealthById={selectionModelHealthById}
              onRefreshModelHealth={onRefreshModelHealth}
              reasoning={currentReasoning}
              onSelectReasoningEffort={
                reasoningEffortSupported
                  ? (value) => {
                      if (
                        busy ||
                        encoding.current ||
                        workspaceCreating ||
                        pendingRef.current
                      )
                        return false;
                      const resolved = resolveManagedReasoningSelection(
                        selectedCatalogModel,
                        value,
                        reasoningEffortSupported,
                      );
                      if (!resolved.valid) return false;
                      setSelectedReasoningEffort(resolved.reasoningEffort);
                      return true;
                    }
                  : undefined
              }
              onSelectModel={selectModelValue}
              workspaces={workerSupport.mapManagedWorkspaceOptions(supported)}
              selectedWorkspaceCwd={pending?.workspaceId ?? selected}
              workspaceSelectorAlwaysVisible
              workspaceMenuItems={[
                ...(onSelectDaemonWorkspace
                  ? (daemonWorkspaces ?? []).map<WorkspaceSelectorMenuItem>(
                      (item) => ({
                        key: item.id,
                        disabled: !item.trusted || Boolean(pendingWorkspace),
                        title: item.tooltip ?? item.cwd,
                        searchText: `${item.label}\n${item.tooltip ?? item.cwd}`,
                        onSelect: () => {
                          if (
                            interactive &&
                            !creationOnly &&
                            !loading &&
                            !workspaceSelectionBlocked &&
                            !busy &&
                            !workspaceCreatingRef.current &&
                            !pendingRef.current &&
                            !pendingWorkspaceRef.current &&
                            !encoding.current &&
                            item.trusted
                          )
                            onSelectDaemonWorkspace(item);
                        },
                        label: workerSupport.formatDaemonMenuLabel(
                          item,
                          item.hostOrigin ? (
                            <span className="ms-auto flex items-center gap-1.5 text-muted-foreground">
                              <HostLabel origin={item.hostOrigin} />
                            </span>
                          ) : null,
                        ),
                      }),
                    )
                  : []),
                ...(onSelectDaemonWorkspace && Boolean(daemonWorkspaces?.length)
                  ? [{ kind: 'separator' as const, key: 'daemon-separator' }]
                  : []),
                {
                  key: 'working-directory',
                  disabled: !supported || !selectedWorkspaceReady,
                  onSelect: () => setCwdDraft(cwdRelative),
                  label: t('managed.workspaceWorkingDirectory'),
                },
                ...(canImportLocalDirectory && binding.directories
                  ? [
                      {
                        key: 'choose-directory',
                        disabled: Boolean(pendingWorkspace),
                        onSelect: () => void browseDirectories(),
                        label: t('managed.workspaceChooseDirectory'),
                      },
                    ]
                  : []),
                {
                  key: 'refresh',
                  onSelect: () => setRevision((value) => value + 1),
                  label: t('managed.refresh'),
                },
                ...(nextCursor
                  ? [
                      {
                        key: 'more',
                        onSelect: () => void loadMore(),
                        label: t('managed.more'),
                      },
                    ]
                  : []),
              ]}
              scratchWorkspaceSupported={
                interactive && workspaceCreationSupported
              }
              onCreateScratchWorkspace={() => {
                if (!encoding.current) setWorkspaceDialogOpen(true);
              }}
              workspaceMutationBusy={
                busy || workspaceCreating || Boolean(pending)
              }
              workspaceSelectionDisabled={
                !interactive ||
                creationOnly ||
                loading ||
                workspaceSelectionBlocked ||
                busy ||
                workspaceCreating ||
                Boolean(pending)
              }
              onSelectWorkspace={(id) => {
                if (
                  id &&
                  supported &&
                  !loading &&
                  !busy &&
                  !encoding.current &&
                  !pendingRef.current
                )
                  choose(id);
              }}
              composerInput={
                pending?.input.length
                  ? { text: managedInputText(pending.input) }
                  : undefined
              }
              composerInputVersion={0}
              disabled={composerBlocked}
              submitDisabled={
                remoteSelected &&
                (!supported || loading || !selectedWorkspaceReady)
              }
              dialogOpen={
                !interactive ||
                workspaceDialogOpen ||
                workerSupport.bindDialogOpen ||
                cwdDraft !== undefined ||
                Boolean(directoryPicker) ||
                registrationOpen ||
                worktreesOpen ||
                worktreePopoverOpen
              }
              isPreparing={composerPreparing}
              placeholderText={
                alignManagedChatWithHost
                  ? // The host override map wins per state, otherwise the
                    // ordinary composer's localized default — both halves
                    // read the same classifier App applies.
                    composerPlaceholders?.[
                      getComposerPlaceholderState({
                        isPreparingPrompt: creatingSession,
                        isStreaming: false,
                      })
                    ]?.trim() ||
                    t(
                      getComposerPlaceholderKey({
                        isPreparingPrompt: creatingSession,
                        isStreaming: false,
                      }),
                    )
                  : t('managed.prompt')
              }
              onSubmit={(text, images, files, commit, metadata) => {
                void createOrRead(text, commit, images, files, metadata);
                return false;
              }}
            />
            {(() => {
              const Footer = renderComposerFooter;
              return Footer ? (
                <Footer
                  disabled={composerBlocked}
                  // The creation screen never runs a turn: only the creation
                  // request itself is running work, not the restore window
                  // (`busy`) and not the add-workspace flow.
                  isRunning={creatingSession}
                  currentMode={displayedApprovalMode ?? ''}
                  currentModel={composerFooterModel}
                />
              ) : null;
            })()}
            {worktreeStatus}
          </div>
        </div>
      )}
    </div>
  );
  return (
    <>
      {!creationOnly && sessionCreator}
      {provider.sessionWorktrees && selected && worktreesOpen && (
        <ManagedSessionWorktrees
          provider={provider}
          clientId={clientId}
          workspaceId={selected}
          open
          onOpenChange={setWorktreesOpen}
        />
      )}
      {interactive && !creationOnly && cwdDraft !== undefined && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) setCwdDraft(undefined);
          }}
        >
          <DialogContent>
            <form
              className="space-y-3"
              onSubmit={(event) => {
                event.preventDefault();
                setCwdRelative(cwdDraft);
                cwdEdited.current = true;
                setPathError(undefined);
                setCwdDraft(undefined);
              }}
            >
              <DialogHeader>
                <DialogTitle>
                  {t('managed.workspaceWorkingDirectory')}
                </DialogTitle>
                <DialogDescription>
                  {t('managed.workspaceWorkingDirectoryDescription')}
                </DialogDescription>
              </DialogHeader>
              <label htmlFor="managed-workspace-cwd">
                {t('managed.cwd.path')}
              </label>
              <Input
                id="managed-workspace-cwd"
                value={cwdDraft}
                onChange={(event) => setCwdDraft(event.target.value)}
                required
              />
              <DialogFooter>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setCwdDraft(undefined)}
                >
                  {t('common.cancel')}
                </Button>
                <Button type="submit">{t('common.save')}</Button>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>
      )}
      {creationInteractive && directoryPicker && binding.directories && (
        <ManagedDirectoryImport
          key={JSON.stringify([provider.storageKey, clientId])}
          binding={binding}
          clientId={clientId}
          fallbackFocusRef={newWorkspaceTriggerRef}
          canRestore={Boolean(
            canRestore &&
              !directoryPicker.workspaceId &&
              binding.listRemovedWorkspaces &&
              binding.restoreWorkspace,
          )}
          onRestored={(workspace) => {
            setDirectoryPicker(undefined);
            setWorkspaceName('');
            onWorkspaceRestored?.();
            finishBinding(workspace);
          }}
          executionMode={onOpenLocalWorkspace ? 'managed' : undefined}
          onExecutionModeChange={(mode) => {
            if (mode === 'daemon') openLocalWorkspace();
          }}
          executionModeLocked={
            busy || workspaceCreating || Boolean(pendingWorkspace)
          }
          browseDirectories
          initialPath={`${directoryPicker.root}/`}
          pathHint={t(
            directoryPicker.workspaceId
              ? 'managed.workspaceDirectoryHint'
              : 'managed.localDirectoryHint',
          )}
          pathPlaceholder="/absolute/project/path"
          displayNameEnabled
          persistenceSupported={false}
          remoteWorkerTarget={workerSupport.directoryPickerRemoteWorkerTarget}
          onClose={() => {
            setDirectoryPicker(undefined);
            if (pendingWorkspaceRef.current) setWorkspaceDialogOpen(true);
            else onWorkspaceCreationOpenChange?.(false);
          }}
          onSuggest={suggestDirectories}
          onAdd={async (path, _persist, displayName) => {
            const root = directoryPicker.root;
            const clean = path.replace(/\/+$/, '') || '/';
            if (
              directoryPicker.workspaceId &&
              clean !== root &&
              !clean.startsWith(`${root}/`)
            )
              throw new Error(t('managed.workspaceDirectoryScope'));
            await createWorkspace({
              displayName:
                displayName ||
                workspaceName ||
                clean.split('/').pop() ||
                'Workspace',
              ...(directoryPicker.workspaceId
                ? {
                    sourceWorkspaceId: directoryPicker.workspaceId,
                    cwdRelative: clean.slice(root.length + 1) || '.',
                  }
                : { localPath: clean }),
            });
          }}
        />
      )}
      {interactive && binding.registration && (
        <RemoteWorkspaceRegistration
          key={provider.storageKey}
          provider={provider}
          clientId={clientId}
          open={registrationOpen}
          onOpenChange={setRegistrationOpen}
          onAvailable={setRegistrationAvailable}
          onRegistered={(workspace) => {
            setItems((current) => [
              ...current.filter(
                (item) => item.workspaceId !== workspace.workspaceId,
              ),
              workspace,
            ]);
            setSelected(workspace.workspaceId);
            setCwdRelative(workspace.defaultCwdRelative ?? '.');
            cwdEdited.current = false;
            setError(undefined);
            setPathError(undefined);
            onSelectWorkspace?.(workspace.workspaceId);
            onWorkspaceCreated?.(workspace.workspaceId);
          }}
        />
      )}
      <Dialog
        open={creationInteractive && workspaceDialogOpen}
        onOpenChange={(open) => {
          if (submittingRemoteWorkspace) return;
          setWorkspaceDialogOpen(open);
          if (!open && !workerSupport.bindDialogOpen)
            onWorkspaceCreationOpenChange?.(false);
        }}
      >
        <DialogContent
          className="flex flex-col overflow-hidden p-0 sm:max-w-lg"
          onOpenAutoFocus={() => {
            const active = document.activeElement;
            creationDialogOpenerRef.current =
              active instanceof HTMLElement ? active : null;
          }}
          onCloseAutoFocus={(event) => {
            if (directoryPicker || workerSupport.bindDialogOpen) {
              event.preventDefault();
              return;
            }
            event.preventDefault();
            if (creationDialogOpenerRef.current?.isConnected)
              creationDialogOpenerRef.current.focus();
          }}
        >
          <form
            className="flex min-h-0 min-w-0 flex-col"
            onSubmit={(event) => {
              event.preventDefault();
              void createWorkspace();
            }}
          >
            <DialogHeader className="shrink-0 px-4 pt-4 pe-12 pb-2">
              <DialogTitle>{t('managed.newWorkspaceTitle')}</DialogTitle>
              <DialogDescription>
                {activeExecutionTarget === 'remote-worker'
                  ? computeCopy.workspaceBindDescription
                  : t('managed.newWorkspaceDescription')}
              </DialogDescription>
            </DialogHeader>
            <div className="min-h-0 space-y-3 overflow-y-auto px-4 pt-1 pb-4">
              {workerSupport.targetSectionNode}
              {showWorkspaceFields && (
                <>
                  {activeExecutionTarget !== 'remote-worker' && (
                    <>
                      {onOpenLocalWorkspace && (
                        <WorkspaceExecutionSelect
                          value="managed"
                          onValueChange={(mode) => {
                            if (mode === 'daemon') openLocalWorkspace();
                          }}
                          disabled={
                            busy ||
                            workspaceCreating ||
                            Boolean(pendingWorkspace)
                          }
                        />
                      )}
                      {(canSelectDirectory || canImportLocalDirectory) &&
                        binding.directories &&
                        !pendingWorkspace && (
                          <div className="space-y-2">
                            {!canImportLocalDirectory && (
                              <>
                                <label id="managed-directory-root-label">
                                  {t('managed.workspaceDirectoryRoot')}
                                </label>
                                <Select
                                  value={
                                    directorySource ||
                                    items.find(
                                      (item) => item.canSelectDirectory,
                                    )?.workspaceId ||
                                    ''
                                  }
                                  onValueChange={setDirectorySource}
                                >
                                  <SelectTrigger aria-labelledby="managed-directory-root-label">
                                    <SelectValue />
                                  </SelectTrigger>
                                  <SelectContent>
                                    {items
                                      .filter((item) => item.canSelectDirectory)
                                      .map((item) => (
                                        <SelectItem
                                          key={item.workspaceId}
                                          value={item.workspaceId}
                                        >
                                          {item.displayName}
                                        </SelectItem>
                                      ))}
                                  </SelectContent>
                                </Select>
                              </>
                            )}
                            <Button
                              type="button"
                              variant="outline"
                              disabled={
                                workspaceCreating ||
                                (!canImportLocalDirectory &&
                                  !items.some(
                                    (item) => item.canSelectDirectory,
                                  ))
                              }
                              data-testid="managed-workspace-choose-directory"
                              onClick={() => void browseDirectories()}
                            >
                              {t('managed.workspaceChooseDirectory')}
                            </Button>
                          </div>
                        )}
                    </>
                  )}
                  {(pendingWorkspace?.sourceWorkspaceId ||
                    pendingWorkspace?.localPath ||
                    pendingWorkspace?.personalWorkerPath) && (
                    <p className="text-sm [overflow-wrap:anywhere]">
                      {pendingWorkspace.personalWorkerPath
                        ? computeCopy.workspacePathLabel
                        : t('managed.workspaceDirectory')}
                      :{' '}
                      {pendingWorkspace.personalWorkerPath ??
                        pendingWorkspace.localPath ??
                        pendingWorkspace.cwdRelative}
                    </p>
                  )}
                  <div className="space-y-2">
                    <label htmlFor="managed-new-workspace-name">
                      {t('managed.newWorkspaceName')}
                    </label>
                    <Input
                      id="managed-new-workspace-name"
                      className="scroll-my-4"
                      onFocus={(event) =>
                        event.currentTarget.scrollIntoView?.({
                          block: 'nearest',
                        })
                      }
                      value={pendingWorkspace?.displayName ?? workspaceName}
                      disabled={workspaceCreating || Boolean(pendingWorkspace)}
                      maxLength={128}
                      placeholder={
                        activeExecutionTarget === 'remote-worker' &&
                        personalWorkerPath.trim()
                          ? personalWorkerPathBasename(
                              personalWorkerPath.trim(),
                            )
                          : undefined
                      }
                      autoComplete="off"
                      onChange={(event) => {
                        setWorkspaceName(event.target.value);
                        setWorkspaceError(undefined);
                      }}
                    />
                    {pendingWorkspace && !workspaceCreating && (
                      <p className="text-sm text-muted-foreground">
                        {t('managed.newWorkspaceUncertain')}
                      </p>
                    )}
                    {workspaceCreating && (
                      <p role="status">{t('managed.newWorkspaceCreating')}</p>
                    )}
                    {workspaceError && (
                      <p role="alert" className="text-sm text-destructive">
                        {workspaceError}
                      </p>
                    )}
                  </div>
                  {workerSupport.gatewayHintNode}
                </>
              )}
            </div>
            {showWorkspaceFields && (
              <>
                {activeExecutionTarget === 'remote-worker' &&
                  !remoteTargetCannotCreate &&
                  !pendingWorkspace &&
                  selectedPersonalWorkerNode &&
                  personalWorkerPath.trim() && (
                    <p
                      data-testid="workspace-create-summary"
                      className="max-h-16 shrink-0 overflow-y-auto px-4 pb-2 text-xs text-muted-foreground [overflow-wrap:anywhere]"
                    >
                      {computeCopy.workspaceCreateSummary(
                        selectedPersonalWorkerNode.displayName?.trim() ||
                          selectedPersonalWorkerNode.nodeId,
                        cleanPersonalWorkerPath,
                        personalWorkerIsolation === 'session'
                          ? computeCopy.workspaceIsolationSession
                          : computeCopy.workspaceIsolationWorkspace,
                      )}
                    </p>
                  )}
                <DialogFooter className="mx-0 mb-0 shrink-0 flex-row flex-wrap justify-end">
                  <Button
                    type="button"
                    variant="outline"
                    disabled={submittingRemoteWorkspace}
                    onClick={() => {
                      setWorkspaceDialogOpen(false);
                      onWorkspaceCreationOpenChange?.(false);
                    }}
                  >
                    {t('managed.newWorkspaceClose')}
                  </Button>
                  {pendingWorkspace && !workspaceCreating && (
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => {
                        try {
                          sessionStorage.removeItem(workspacePendingKey);
                          pendingWorkspaceRef.current = undefined;
                          setPendingWorkspace(undefined);
                          setWorkspaceError(undefined);
                        } catch {
                          setWorkspaceError(
                            t('managed.workspaceStorageUnavailable'),
                          );
                        }
                      }}
                    >
                      {t('managed.workspaceAbandon')}
                    </Button>
                  )}
                  <Button
                    type="submit"
                    disabled={
                      loading ||
                      !workspaceCreationSupported ||
                      workspaceCreating ||
                      busy ||
                      Boolean(pending) ||
                      (!pendingWorkspace &&
                        (activeExecutionTarget === 'remote-worker'
                          ? remoteTargetCannotCreate
                          : !canCreateWorkspace ||
                            !validWorkspaceName(workspaceName.trim())))
                    }
                  >
                    {pendingWorkspace
                      ? t('managed.retry')
                      : t('managed.newWorkspaceCreate')}
                  </Button>
                </DialogFooter>
              </>
            )}
          </form>
        </DialogContent>
      </Dialog>
      {workerSupport.bindDialogNode}
      <AlertDialog
        open={interactive && Boolean(switchTo)}
        onOpenChange={(open) => {
          if (!open) {
            setSwitchTo(undefined);
            onSelectWorkspace?.(selectedRef.current);
          }
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t('managed.workspaceSwitchTitle')}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t('managed.workspaceSwitchDescription')}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('managed.workspaceKeep')}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (switchTo) selectWorkspace(switchTo);
                setSwitchTo(undefined);
              }}
            >
              {t('managed.workspaceSwitch')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
