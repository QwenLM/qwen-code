import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  AlertCircleIcon,
  ArrowLeftIcon,
  EllipsisVerticalIcon,
  FilePlus2Icon,
  PlayIcon,
  PlusIcon,
  RefreshCwIcon,
  SearchIcon,
  SparklesIcon,
  StarIcon,
} from 'lucide-react';
import {
  useConnection,
  useSkills,
  useWorkspace,
  type DaemonWorkspaceSkillStatus,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { isExplicitNonSkillCommand } from '../../daemon/session/mappers';
import { useI18n } from '../../i18n';
import { extractErrorDetail } from '../../utils/errorDetail';
import {
  continueGuardedNavigation,
  registerUnsavedNavigationGuard,
} from '../../unsaved-navigation-guard';
import type {
  DaemonSkillCreateRequest,
  DaemonSkillMutationResult,
  DaemonSkillScope,
  DaemonSkillSourceMetadata,
  DaemonSkillSourceRefreshResult,
} from '@qwen-code/sdk/daemon';
import {
  filterSkills,
  skillExtensionLabel,
  type SkillLevelFilter,
  type SkillStatusFilter,
} from './skills-manager-logic';
import { Alert, AlertDescription } from '../ui/alert';
import { ManagementNotice } from '../ui/management-notice';
import { Badge } from '../ui/badge';
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from '../ui/breadcrumb';
import { Button } from '../ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '../ui/card';
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from '../ui/empty';
import { Input } from '../ui/input';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu';
import { Spinner } from '../ui/spinner';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../ui/select';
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
import { ToggleGroup, ToggleGroupItem } from '../ui/toggle-group';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '../ui/tooltip';
import type { EmbeddedManagerPage } from '../plugins/manager-page';
import { SkillCreateDialog } from './SkillCreateDialog';
import { SkillFilesEditor } from './SkillFilesEditor';
import { SkillInstallDialog } from './SkillInstallDialog';
import { SkillRefreshDialog } from './SkillRefreshDialog';
import { InlinePanelSuspendedContext } from '../panels/inline-panel-suspended-context';
import styles from './SkillsManagerPage.module.css';

import type { Message } from '../../adapters/types';
import { isSkillToolName } from '../messages/toolFormatting';
import {
  daemonShortcutKey,
  shortcutDigest,
  useShortcutPreferences,
} from '../model-shortcuts';

export interface SkillComposer {
  workspaceCwd?: string;
  activity: readonly Message[];
  referenceBlocked?: boolean;
}

interface SkillsManagerPageProps {
  skillComposer?: SkillComposer;
  onClose: () => void;
  onUseSkill: (name: string) => void;
  embedded?: EmbeddedManagerPage;
  workspaceCwd?: string;
  workspaceControl?: ReactNode;
  suspended?: boolean;
}

type LeaveAction = 'list' | 'close' | 'embedded-back' | 'run';

type PendingLeaveAction =
  | { type: 'internal'; action: LeaveAction }
  | { type: 'external'; proceed: () => void; cancel: () => void };

function skillKeyOf(
  skill: Pick<DaemonWorkspaceSkillStatus, 'level' | 'name'>,
): string {
  return `${skill.level}:${skill.name}`;
}

function skillLevelLabel(
  skill: DaemonWorkspaceSkillStatus,
  t: ReturnType<typeof useI18n>['t'],
): string {
  return t(`skills.level.${skill.level}`);
}

function skillStatusLabel(
  skill: DaemonWorkspaceSkillStatus,
  t: ReturnType<typeof useI18n>['t'],
): string {
  return t(
    skill.status === 'disabled'
      ? 'skills.status.disabled'
      : 'skills.status.enabled',
  );
}

function skillStatusBadgeClass(skill: DaemonWorkspaceSkillStatus): string {
  return skill.status === 'disabled'
    ? ''
    : 'bg-[var(--success-bg)] text-[var(--success-color)]';
}

function toggleErrorMessage(
  error: unknown,
  t: ReturnType<typeof useI18n>['t'],
): string {
  const body =
    error && typeof error === 'object'
      ? (error as { body?: unknown }).body
      : undefined;
  const code =
    body && typeof body === 'object'
      ? (body as { code?: unknown }).code
      : undefined;
  if (code === 'skill_inactive_extension') {
    return t('skills.error.inactiveExtension');
  }
  if (code === 'skill_not_toggleable') return t('skills.notToggleable');
  return error instanceof Error ? error.message : t('skills.toggleFailed');
}

function DetailField({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div className="text-sm font-medium">{label}</div>
      <div className="break-words text-sm text-muted-foreground">{value}</div>
    </div>
  );
}

function ManualReferenceBadge({ compact = false }: { compact?: boolean }) {
  const { t } = useI18n();
  return (
    <TooltipProvider delayDuration={300}>
      <Tooltip>
        <TooltipTrigger asChild>
          <Badge
            variant="secondary"
            className={compact ? 'text-[10px]' : undefined}
          >
            {t('skills.manualReference')}
          </Badge>
        </TooltipTrigger>
        <TooltipContent>{t('skills.manualReferenceHint')}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

export function SkillsManagerPage({
  onClose,
  onUseSkill,
  skillComposer,
  embedded,
  workspaceCwd,
  workspaceControl,
  suspended: suspendedProp = false,
}: SkillsManagerPageProps) {
  const { t } = useI18n();
  const hostSuspended = useContext(InlinePanelSuspendedContext);
  const suspended = suspendedProp || hostSuspended;
  const connection = useConnection();
  const workspace = useWorkspace();
  const {
    status,
    skills,
    loading,
    error,
    reload,
    reloadConfig,
    ensureRuntime,
    setEnabled,
    install,
    installArchive,
    lookupInstallAttempt,
    remove,
    listFiles,
    readFile,
    create,
    writeFile,
    deleteFile,
    refreshFromSource,
  } = useSkills({ autoLoad: true, workspaceCwd });
  const targetWorkspaceCwd = workspaceCwd ?? workspace.workspaceCwd;
  const listedWorkspaces = workspace.capabilities?.workspaces;
  const targetWorkspaceTrusted =
    listedWorkspaces && listedWorkspaces.length > 0
      ? listedWorkspaces.find((entry) => entry.cwd === targetWorkspaceCwd)
          ?.trusted === true
      : true;
  const canToggleSkills =
    workspace.capabilities?.features.includes(
      'workspace_skill_settings_toggle',
    ) === true;
  const canManageSkills =
    workspace.capabilities?.features.includes('workspace_skill_manage') ===
    true;
  const hasSkillFilesSurface =
    workspace.capabilities?.features.includes('workspace_skill_files') === true;
  const canEditSkillFiles = hasSkillFilesSurface && targetWorkspaceTrusted;
  const [query, setQuery] = useState('');
  const [levelFilter, setLevelFilter] = useState<SkillLevelFilter>('all');
  const [statusFilter, setStatusFilter] =
    useState<SkillStatusFilter>('enabled');
  const [selectedSkillKey, setSelectedSkillKey] = useState<string | null>(null);
  const [busySkill, setBusySkill] = useState<string | null>(null);
  const [installOpen, setInstallOpen] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [refreshOpen, setRefreshOpen] = useState(false);
  const [refreshState, setRefreshState] = useState<{
    refreshing: boolean;
    error: string | null;
    result: DaemonSkillSourceRefreshResult | null;
  }>({ refreshing: false, error: null, result: null });
  const refreshOpenRef = useRef(refreshOpen);
  refreshOpenRef.current = refreshOpen;
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [editorDirty, setEditorDirty] = useState(false);
  const [editorBusy, setEditorBusy] = useState(false);
  const [editorRefreshNonce, setEditorRefreshNonce] = useState(0);
  const [editorListRefreshNonce, setEditorListRefreshNonce] = useState(0);
  const [skillSourceInfo, setSkillSourceInfo] = useState<{
    writable: boolean;
    scope?: DaemonSkillScope;
    source?: DaemonSkillSourceMetadata;
  } | null>(null);
  const [pendingLeaveAction, setPendingLeaveAction] =
    useState<PendingLeaveAction | null>(null);
  const pendingLeaveActionRef = useRef<PendingLeaveAction | null>(null);
  const updatePendingLeaveAction = useCallback(
    (next: PendingLeaveAction | null) => {
      pendingLeaveActionRef.current = next;
      setPendingLeaveAction(next);
    },
    [],
  );
  const clearPendingLeaveAction = useCallback(() => {
    const pending = pendingLeaveActionRef.current;
    updatePendingLeaveAction(null);
    if (pending?.type === 'external') pending.cancel();
  }, [updatePendingLeaveAction]);
  const pendingCreatedSkillRef = useRef<{
    name: string;
    level: 'project' | 'user';
  } | null>(null);
  const [listNotice, setListNotice] = useState<string | null>(null);
  const [installWarning, setInstallWarning] = useState<string | null>(null);
  const [notice, setNotice] = useState<{
    skillName: string;
    text: string;
    error: boolean;
  } | null>(null);
  const displayedSkills = skills;
  const selectedSkill = useMemo(
    () =>
      displayedSkills.find((skill) => skillKeyOf(skill) === selectedSkillKey),
    [displayedSkills, selectedSkillKey],
  );
  const hasSelectedSkill = selectedSkill !== undefined;
  const selectedSkillKeyRef = useRef<string | null>(null);
  selectedSkillKeyRef.current = selectedSkill
    ? skillKeyOf(selectedSkill)
    : null;
  const toggleScopeEpoch = useRef(0);
  const archiveScope = useMemo(
    () => ({ active: true }),
    // Each owner needs a distinct token for callbacks captured before a switch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [targetWorkspaceCwd, workspace.client],
  );
  useLayoutEffect(() => {
    archiveScope.active = true;
    setNotice(null);
    setBusySkill(null);
    setListNotice(null);
    setInstallWarning(null);
    setEditorDirty(false);
    setEditorBusy(false);
    setSkillSourceInfo(null);
    setCreateOpen(false);
    setRefreshOpen(false);
    setRefreshState({ refreshing: false, error: null, result: null });
    setInstallOpen(false);
    setDeleteOpen(false);
    clearPendingLeaveAction();
    pendingCreatedSkillRef.current = null;
    return () => {
      archiveScope.active = false;
      toggleScopeEpoch.current += 1;
    };
  }, [archiveScope, clearPendingLeaveAction]);
  const targetsActiveWorkspace =
    connection.workspaceCwd !== undefined
      ? targetWorkspaceCwd === connection.workspaceCwd
      : connection.sessionId === undefined &&
        targetWorkspaceCwd === workspace.workspaceCwd;
  const filteredSkills = useMemo(
    () => filterSkills(displayedSkills, query, levelFilter, statusFilter),
    [displayedSkills, levelFilter, query, statusFilter],
  );
  const nonSkillCommands = useMemo(
    () =>
      new Set(
        connection.commands
          ?.filter(isExplicitNonSkillCommand)
          .map((command) => command.name),
      ),
    [connection.commands],
  );
  const isSkillInScope = (skill: DaemonWorkspaceSkillStatus) =>
    !!targetWorkspaceCwd &&
    (skillComposer
      ? targetWorkspaceCwd === skillComposer.workspaceCwd
      : targetsActiveWorkspace) &&
    (!connection.sessionId ||
      (targetsActiveWorkspace &&
        !nonSkillCommands.has(skill.name) &&
        (connection.skills === undefined ||
          connection.skills.includes(skill.name)))) &&
    skill.status === 'ok' &&
    skill.userInvocable !== false;
  const canReference = (skill: DaemonWorkspaceSkillStatus) =>
    isSkillInScope(skill) && !skillComposer?.referenceBlocked;
  const favoriteKey = daemonShortcutKey('skill', {
    daemonBaseUrl: workspace.baseUrl,
    workspaceCwd: targetWorkspaceCwd,
  });
  const { favorites, toggleFavorite } = useShortcutPreferences(favoriteKey);
  const favoriteId = (skill: DaemonWorkspaceSkillStatus) =>
    shortcutDigest(
      JSON.stringify([skill.level, skill.extensionName, skill.name]),
    );
  const pinned = selectedSkill && favorites.includes(favoriteId(selectedSkill));
  const eligible = filteredSkills.filter(isSkillInScope);
  const favoriteSkills = favorites.length
    ? eligible.filter((skill) => favorites.includes(favoriteId(skill)))
    : [];
  const activity =
    connection.sessionId &&
    targetsActiveWorkspace &&
    skillComposer?.workspaceCwd === targetWorkspaceCwd
      ? skillComposer?.activity
      : undefined;
  const recentNames = useMemo(() => {
    const names = new Set<string>();
    for (const message of activity ?? []) {
      if (message.role !== 'tool_group') continue;
      for (const tool of message.tools) {
        const name = tool.args?.['skill'];
        if (
          tool.status === 'completed' &&
          !tool.wasCancelled &&
          !tool.parentToolCallId &&
          isSkillToolName(tool.toolName) &&
          typeof name === 'string'
        ) {
          names.delete(name);
          names.add(name);
        }
      }
    }
    return [...names].reverse();
  }, [activity]);
  const recentSkills = recentNames
    .flatMap((name) => eligible.find((skill) => skill.name === name) ?? [])
    .slice(0, 4);
  const disabledCount = displayedSkills.filter(
    (skill) => skill.status === 'disabled',
  ).length;
  const message = error?.message ?? status?.errors?.[0]?.error;
  const levelOptions: Array<{
    value: SkillLevelFilter;
    label: string;
  }> = [
    { value: 'all', label: t('skills.filter.all') },
    { value: 'user', label: t('skills.filter.user') },
    { value: 'project', label: t('skills.filter.project') },
    { value: 'extension', label: t('skills.filter.extension') },
    { value: 'bundled', label: t('skills.filter.bundled') },
  ];

  useEffect(() => {
    const pendingCreated = pendingCreatedSkillRef.current;
    if (pendingCreated) {
      if (
        displayedSkills.some(
          (skill) => skillKeyOf(skill) === skillKeyOf(pendingCreated),
        )
      ) {
        pendingCreatedSkillRef.current = null;
        setSelectedSkillKey(skillKeyOf(pendingCreated));
        return;
      }
      if (displayedSkills.some((skill) => skill.name === pendingCreated.name)) {
        pendingCreatedSkillRef.current = null;
        setListNotice(
          t('skills.create.shadowed', { name: pendingCreated.name }),
        );
      }
    }
    setSelectedSkillKey((key) =>
      key && displayedSkills.some((skill) => skillKeyOf(skill) === key)
        ? key
        : null,
    );
  }, [displayedSkills, t]);

  useEffect(() => {
    if (editorDirty) pendingCreatedSkillRef.current = null;
  }, [editorDirty]);

  useEffect(() => {
    setSkillSourceInfo(null);
    setRefreshOpen(false);
    setRefreshState({ refreshing: false, error: null, result: null });
    setDeleteOpen(false);
    setEditorDirty(false);
    setEditorBusy(false);
    clearPendingLeaveAction();
  }, [selectedSkill?.name, selectedSkill?.level, clearPendingLeaveAction]);

  useEffect(() => {
    if (!refreshOpen) return;
    setRefreshState((previous) =>
      previous.refreshing ||
      (previous.error === null && previous.result === null)
        ? previous
        : { ...previous, error: null, result: null },
    );
  }, [refreshOpen, selectedSkill?.name]);

  useEffect(() => {
    void ensureRuntime();
  }, [ensureRuntime]);

  const handleSourceLoaded = useCallback(
    (info: {
      writable: boolean;
      scope?: DaemonSkillScope;
      source?: DaemonSkillSourceMetadata;
    }) => {
      setSkillSourceInfo(info);
    },
    [],
  );

  const handleManifestSaved = useCallback(() => {
    void reloadConfig().catch(() => undefined);
  }, [reloadConfig]);

  useEffect(() => {
    embedded?.onDetailChange(Boolean(selectedSkill));
  }, [embedded, selectedSkill]);

  async function toggleSkill(
    skill: DaemonWorkspaceSkillStatus,
    enabled = skill.status === 'disabled',
  ) {
    const epoch = toggleScopeEpoch.current;
    const isCurrent = () => epoch === toggleScopeEpoch.current;
    setBusySkill(skill.name);
    setNotice(null);
    try {
      const result = await setEnabled(skill.name, enabled, {
        clientId: targetsActiveWorkspace ? connection.clientId : undefined,
      });
      if (!isCurrent()) return;
      const refreshed = await reloadConfig();
      if (!isCurrent()) return;
      const refreshedSkill = refreshed?.skills.find(
        (item) => item.name.toLowerCase() === skill.name.toLowerCase(),
      );
      const expectedStatus = enabled ? 'ok' : 'disabled';
      setNotice({
        skillName: skill.name,
        text: !result.changed
          ? t('skills.settingUnchanged')
          : !refreshedSkill
            ? t('skills.settingUpdated')
            : refreshedSkill.status === expectedStatus &&
                refreshedSkill.status !== skill.status
              ? t(enabled ? 'skills.enabled' : 'skills.disabled')
              : t('skills.settingUpdatedAvailabilityUnchanged'),
        error: false,
      });
    } catch (toggleError) {
      if (!isCurrent()) return;
      setNotice({
        skillName: skill.name,
        text: toggleErrorMessage(toggleError, t),
        error: true,
      });
    } finally {
      if (isCurrent()) setBusySkill(null);
    }
  }

  async function installSkill(
    request: Parameters<typeof install>[0],
  ): Promise<void> {
    setListNotice(null);
    setInstallWarning(null);
    const installScope = archiveScope;
    await install(request);
    if (!installScope.active) return;
    setListNotice(t('skills.install.succeeded', { name: request.name.trim() }));
    await reloadConfig().catch(() => undefined);
  }

  async function createSkill(
    request: DaemonSkillCreateRequest,
  ): Promise<DaemonSkillMutationResult> {
    setListNotice(null);
    setInstallWarning(null);
    const result = await create(request);
    if (!archiveScope.active) return result;
    const createdLevel = result.scope === 'workspace' ? 'project' : 'user';
    pendingCreatedSkillRef.current = {
      name: result.skillName,
      level: createdLevel,
    };
    setListNotice(t('skills.create.succeeded', { name: result.skillName }));
    const refreshed = await reloadConfig().catch(() => undefined);
    if (!archiveScope.active) return result;
    if (refreshed) {
      if (
        refreshed.skills.some(
          (skill) =>
            skill.name === result.skillName && skill.level === createdLevel,
        )
      ) {
        pendingCreatedSkillRef.current = null;
        setSelectedSkillKey(`${createdLevel}:${result.skillName}`);
      } else if (
        refreshed.skills.some((skill) => skill.name === result.skillName)
      ) {
        pendingCreatedSkillRef.current = null;
        setListNotice(t('skills.create.shadowed', { name: result.skillName }));
      }
    } else {
      pendingCreatedSkillRef.current = null;
    }
    return result;
  }

  async function refreshSelectedSkillFromSource(): Promise<DaemonSkillSourceRefreshResult> {
    const skill = selectedSkill;
    const scope = skillSourceInfo?.scope;
    if (!skill || !scope) {
      const message = t('skills.refresh.failed');
      setRefreshState({ refreshing: false, error: message, result: null });
      throw new Error(message);
    }
    const skillKey = `${skill.level}:${skill.name}`;
    setNotice(null);
    setRefreshState({ refreshing: true, error: null, result: null });
    try {
      const result = await refreshFromSource(skill.name, scope);
      if (!archiveScope.active || selectedSkillKeyRef.current !== skillKey) {
        return result;
      }
      setSkillSourceInfo((prev) =>
        prev ? { ...prev, source: result.source } : prev,
      );
      const changeCount =
        result.changes.added.length +
        result.changes.updated.length +
        result.changes.removed.length;
      if (changeCount > 0) {
        setEditorRefreshNonce((value) => value + 1);
      }
      setRefreshState({ refreshing: false, error: null, result });
      if (!refreshOpenRef.current) {
        const summary =
          changeCount === 0
            ? t('skills.refresh.upToDate')
            : t('skills.refresh.summary', {
                added: result.changes.added.length,
                updated: result.changes.updated.length,
                removed: result.changes.removed.length,
                unchanged: result.changes.unchanged,
              });
        setNotice({ skillName: skill.name, text: summary, error: false });
      }
      void reloadConfig().catch(() => undefined);
      return result;
    } catch (refreshError) {
      if (archiveScope.active && selectedSkillKeyRef.current === skillKey) {
        const message =
          extractErrorDetail(refreshError) ?? t('skills.refresh.failed');
        setRefreshState({ refreshing: false, error: message, result: null });
        setEditorListRefreshNonce((value) => value + 1);
        void reloadConfig().catch(() => undefined);
        if (!refreshOpenRef.current) {
          setNotice({ skillName: skill.name, text: message, error: true });
        }
      }
      throw refreshError;
    }
  }

  async function completeArchiveInstall(
    result: DaemonSkillMutationResult,
  ): Promise<void> {
    if (!archiveScope.active) return;
    let warning = result.activationWarning;
    await reloadConfig().catch(() => undefined);
    if (!archiveScope.active) return;
    try {
      await ensureRuntime({ throwOnError: true });
    } catch (error) {
      warning ??= error instanceof Error ? error.message : String(error);
    }
    if (!archiveScope.active) return;
    setListNotice(t('skills.install.succeeded', { name: result.skillName }));
    setInstallWarning(
      warning
        ? t('skills.install.activationWarning', { detail: warning })
        : null,
    );
  }

  async function deleteSkill(): Promise<void> {
    if (!selectedSkill) return;
    const skill = selectedSkill;
    const scope = skill.level === 'project' ? 'workspace' : 'global';
    const skillKey = `${skill.level}:${skill.name}`;
    const deleteScope = archiveScope;
    setBusySkill(skill.name);
    try {
      await remove(skill.name, scope);
      if (!deleteScope.active) return;
      setDeleteOpen(false);
      if (selectedSkillKeyRef.current === skillKey) {
        setSelectedSkillKey(null);
      }
      setListNotice(t('skills.delete.succeeded', { name: skill.name }));
      await reloadConfig().catch(() => undefined);
    } catch (deleteError) {
      if (!deleteScope.active) return;
      setDeleteOpen(false);
      setNotice({
        skillName: skill.name,
        text:
          deleteError instanceof Error
            ? deleteError.message
            : t('skills.delete.failed'),
        error: true,
      });
    } finally {
      if (deleteScope.active) setBusySkill(null);
    }
  }

  function returnToList(): void {
    setSelectedSkillKey(null);
    void reload();
  }

  function requestNavigation(action: LeaveAction): void {
    if (selectedSkill && editorDirty) {
      updatePendingLeaveAction({ type: 'internal', action });
      return;
    }
    executeNavigation(action);
  }

  function executeNavigation(action: LeaveAction): void {
    setEditorDirty(false);
    continueGuardedNavigation(() => {
      if (action === 'list') {
        returnToList();
        embedded?.onDetailChange(false);
      } else if (action === 'close') {
        onClose();
      } else if (action === 'embedded-back') {
        embedded?.onBack?.();
      } else if (action === 'run' && selectedSkill) {
        onUseSkill(selectedSkill.name);
      }
    });
  }

  useLayoutEffect(() => {
    if (!hasSelectedSkill || !editorDirty) return;
    return registerUnsavedNavigationGuard((proceed, cancel) => {
      if (pendingLeaveActionRef.current) {
        cancel('busy');
        return;
      }
      updatePendingLeaveAction({ type: 'external', proceed, cancel });
    });
  }, [hasSelectedSkill, editorDirty, updatePendingLeaveAction]);

  useLayoutEffect(() => {
    if (!suspended) {
      if (refreshState.refreshing) setRefreshOpen(true);
      return;
    }
    setRefreshOpen(false);
    if (busySkill === null) setDeleteOpen(false);
    setCreateOpen(false);
    setInstallOpen(false);
    clearPendingLeaveAction();
  }, [busySkill, clearPendingLeaveAction, refreshState.refreshing, suspended]);

  useEffect(
    () => () => {
      const pending = pendingLeaveActionRef.current;
      pendingLeaveActionRef.current = null;
      if (pending?.type === 'external') pending.cancel();
    },
    [],
  );

  const toggleNotice =
    notice && (!selectedSkill || notice.skillName === selectedSkill.name) ? (
      <ManagementNotice
        tone={notice.error ? 'error' : 'success'}
        noticeKey={notice.text}
        closeLabel={t('common.close')}
        onDismiss={() => setNotice(null)}
      >
        {notice.text}
      </ManagementNotice>
    ) : null;

  const standaloneNavigation = (
    <Breadcrumb className="sticky -top-4 z-10 -mx-5 -mt-4 border-b bg-background px-5 py-3">
      <BreadcrumbList className="text-base">
        <BreadcrumbItem>
          <Button
            variant="ghost"
            size="icon"
            onClick={() => requestNavigation('close')}
            aria-label={t('common.back')}
          >
            <ArrowLeftIcon className="rtl:-scale-x-100" />
          </Button>
        </BreadcrumbItem>
        <BreadcrumbItem>
          {selectedSkill ? (
            <BreadcrumbLink asChild>
              <button type="button" onClick={() => requestNavigation('list')}>
                {t('skills.title')}
              </button>
            </BreadcrumbLink>
          ) : (
            <BreadcrumbPage>{t('skills.title')}</BreadcrumbPage>
          )}
        </BreadcrumbItem>
        {selectedSkill ? <BreadcrumbSeparator /> : null}
        {selectedSkill ? (
          <BreadcrumbItem>
            <BreadcrumbPage>{selectedSkill.name}</BreadcrumbPage>
          </BreadcrumbItem>
        ) : null}
      </BreadcrumbList>
    </Breadcrumb>
  );
  const navigation = embedded ? (
    selectedSkill ? (
      <div className="sticky -top-4 z-10 -mx-5 -mt-4 flex items-center gap-3 border-b bg-background px-5 py-3">
        <Breadcrumb className="min-w-0 flex-1">
          <BreadcrumbList className="h-8 text-sm">
            {embedded.onBack ? (
              <BreadcrumbItem>
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={() => requestNavigation('embedded-back')}
                  aria-label={t('common.back')}
                >
                  <ArrowLeftIcon className="rtl:-scale-x-100" />
                </Button>
              </BreadcrumbItem>
            ) : null}
            <BreadcrumbItem>
              <BreadcrumbLink asChild>
                <button type="button" onClick={() => requestNavigation('list')}>
                  {t('skills.title')}
                </button>
              </BreadcrumbLink>
            </BreadcrumbItem>
            <BreadcrumbSeparator />
            <BreadcrumbItem>
              <BreadcrumbPage>{selectedSkill.name}</BreadcrumbPage>
            </BreadcrumbItem>
          </BreadcrumbList>
        </Breadcrumb>
        {workspaceControl}
      </div>
    ) : null
  ) : (
    standaloneNavigation
  );
  if (selectedSkill) {
    const invocation = `/${selectedSkill.name}${
      selectedSkill.argumentHint ? ` ${selectedSkill.argumentHint}` : ''
    }`;
    return (
      <div className="flex w-full flex-col gap-6 pb-8">
        {navigation}
        <div className="flex w-full flex-col gap-6">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
            <div className="flex min-w-[12rem] flex-1 items-center gap-4">
              <div className="flex size-12 shrink-0 items-center justify-center rounded-xl bg-muted">
                <SparklesIcon />
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <h1 className="break-words text-xl font-semibold text-balance">
                    {selectedSkill.name}
                  </h1>
                  <Badge variant="outline">
                    {skillLevelLabel(selectedSkill, t)}
                  </Badge>
                  <Badge
                    variant="secondary"
                    className={skillStatusBadgeClass(selectedSkill)}
                  >
                    {skillStatusLabel(selectedSkill, t)}
                  </Badge>
                  {!selectedSkill.modelInvocable ? (
                    <ManualReferenceBadge />
                  ) : null}
                </div>
              </div>
            </div>
            <div className="flex max-w-full shrink-0 flex-wrap items-center gap-2">
              {favoriteKey && (pinned || isSkillInScope(selectedSkill)) && (
                <Button
                  variant="outline"
                  size="icon"
                  aria-pressed={!!pinned}
                  aria-label={t(pinned ? 'model.unpin' : 'model.favorites')}
                  title={t(pinned ? 'model.unpin' : 'model.favorites')}
                  onClick={() => toggleFavorite(favoriteId(selectedSkill))}
                >
                  <StarIcon className={pinned ? 'fill-current' : undefined} />
                </Button>
              )}
              {canEditSkillFiles &&
              skillSourceInfo?.writable &&
              skillSourceInfo.source?.type === 'github' ? (
                <Button
                  variant="outline"
                  disabled={busySkill !== null || editorBusy}
                  onClick={() => setRefreshOpen(true)}
                >
                  <RefreshCwIcon data-icon="inline-start" />
                  {t('skills.refresh.action')}
                </Button>
              ) : null}
              <Button
                disabled={
                  !canReference(selectedSkill) ||
                  busySkill !== null ||
                  loading ||
                  editorBusy
                }
                onClick={() => requestNavigation('run')}
              >
                <PlayIcon data-icon="inline-start" />
                {t('skills.run')}
              </Button>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon"
                    disabled={busySkill !== null}
                    aria-label={t('skills.actions')}
                    data-testid="skill-actions"
                  >
                    {busySkill === selectedSkill.name ? (
                      <Spinner />
                    ) : (
                      <EllipsisVerticalIcon />
                    )}
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  align="end"
                  onCloseAutoFocus={(event) => event.preventDefault()}
                >
                  <DropdownMenuGroup>
                    <DropdownMenuItem
                      disabled={busySkill !== null || !canToggleSkills}
                      title={
                        !canToggleSkills
                          ? t('skills.toggleUnsupported')
                          : undefined
                      }
                      onSelect={() => void toggleSkill(selectedSkill)}
                    >
                      {t(
                        selectedSkill.status === 'disabled'
                          ? 'skills.enable'
                          : 'skills.disable',
                      )}
                    </DropdownMenuItem>
                    {selectedSkill.status === 'disabled' &&
                    selectedSkill.lockedScope ? (
                      <DropdownMenuItem
                        disabled={busySkill !== null || !canToggleSkills}
                        onSelect={() => void toggleSkill(selectedSkill, false)}
                      >
                        {t('skills.disableInWorkspace')}
                      </DropdownMenuItem>
                    ) : null}
                    {canManageSkills &&
                    (selectedSkill.level === 'project' ||
                      selectedSkill.level === 'user') ? (
                      <DropdownMenuItem
                        variant="destructive"
                        disabled={busySkill !== null || editorBusy}
                        onSelect={() => setDeleteOpen(true)}
                      >
                        {t('skills.delete.action')}
                      </DropdownMenuItem>
                    ) : null}
                  </DropdownMenuGroup>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          </div>

          {toggleNotice}

          {message || selectedSkill.error ? (
            <Alert variant="destructive">
              <AlertCircleIcon />
              <AlertDescription>
                {selectedSkill.error || message}
              </AlertDescription>
            </Alert>
          ) : null}

          <Card>
            <CardHeader>
              <CardTitle className="text-sm">{t('skills.details')}</CardTitle>
              <CardDescription>
                {selectedSkill.description || t('skills.noDescription')}
              </CardDescription>
            </CardHeader>
            <CardContent className="grid gap-6 sm:grid-cols-2">
              <DetailField label={t('skills.invocation')} value={invocation} />
              <DetailField
                label={t('skills.level')}
                value={skillLevelLabel(selectedSkill, t)}
              />
              <DetailField
                label={t('skills.modelAccess')}
                value={
                  selectedSkill.modelInvocable
                    ? t('skills.modelAccess.enabled')
                    : t('skills.modelAccess.disabled')
                }
              />
              <DetailField
                label={t('skills.model')}
                value={selectedSkill.model || '-'}
              />
              <DetailField
                label={t('skills.extension')}
                value={skillExtensionLabel(selectedSkill)}
              />
              {selectedSkill.hint ? (
                <div className="sm:col-span-2">
                  <DetailField
                    label={t('skills.hint')}
                    value={selectedSkill.hint}
                  />
                </div>
              ) : null}
            </CardContent>
          </Card>

          {hasSkillFilesSurface &&
          (targetWorkspaceTrusted || selectedSkill.level === 'bundled') ? (
            <SkillFilesEditor
              skill={selectedSkill}
              refreshNonce={editorRefreshNonce}
              listRefreshNonce={editorListRefreshNonce}
              listFiles={listFiles}
              readFile={readFile}
              writeFile={writeFile}
              deleteFile={deleteFile}
              onSourceLoaded={handleSourceLoaded}
              onDirtyChange={setEditorDirty}
              onBusyChange={setEditorBusy}
              onManifestSaved={handleManifestSaved}
              suspended={suspended}
            />
          ) : null}

          {skillSourceInfo?.writable &&
          skillSourceInfo.source?.type === 'github' ? (
            <SkillRefreshDialog
              open={refreshOpen}
              onOpenChange={setRefreshOpen}
              source={skillSourceInfo.source}
              hasUnsavedChanges={editorDirty}
              refreshing={refreshState.refreshing}
              error={refreshState.error}
              result={refreshState.result}
              onRefresh={refreshSelectedSkillFromSource}
            />
          ) : null}

          <AlertDialog
            open={pendingLeaveAction !== null}
            onOpenChange={(open) => {
              if (open) return;
              const pending = pendingLeaveActionRef.current;
              updatePendingLeaveAction(null);
              if (pending?.type === 'external') pending.cancel();
            }}
          >
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>
                  {t('skills.files.unsavedTitle')}
                </AlertDialogTitle>
                <AlertDialogDescription>
                  {t('skills.files.unsavedDescription')}
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>
                  {t('skills.files.unsavedStay')}
                </AlertDialogCancel>
                <AlertDialogAction
                  variant="destructive"
                  onClick={() => {
                    const pending = pendingLeaveActionRef.current;
                    updatePendingLeaveAction(null);
                    if (!pending) return;
                    if (pending.type === 'external') {
                      continueGuardedNavigation(pending.proceed);
                    } else {
                      executeNavigation(pending.action);
                    }
                  }}
                >
                  {t('skills.files.unsavedDiscard')}
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>

          <AlertDialog
            open={!suspended && deleteOpen}
            onOpenChange={(open) => {
              if (!open && busySkill !== null) return;
              setDeleteOpen(open);
            }}
          >
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>{t('skills.delete.title')}</AlertDialogTitle>
                <AlertDialogDescription>
                  {t('skills.delete.description', {
                    name: selectedSkill.name,
                  })}
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel disabled={busySkill !== null}>
                  {t('common.cancel')}
                </AlertDialogCancel>
                <AlertDialogAction
                  variant="destructive"
                  disabled={busySkill !== null || editorBusy}
                  onClick={(event) => {
                    event.preventDefault();
                    void deleteSkill();
                  }}
                >
                  {busySkill ? <Spinner data-icon="inline-start" /> : null}
                  {t('skills.delete.action')}
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </div>
      </div>
    );
  }

  return (
    <div className="flex w-full flex-col gap-6 pb-8">
      {navigation}
      <div className="flex w-full flex-col gap-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h1 className="text-xl font-semibold text-balance">
              {t('skills.title')}
            </h1>
            <p className="mt-1 text-sm text-muted-foreground tabular-nums">
              {t('skills.count', {
                count: skills.length,
                enabled: skills.length - disabledCount,
                disabled: disabledCount,
              })}
            </p>
          </div>
          <div className="flex max-w-full flex-wrap gap-2">
            <Button
              variant="outline"
              disabled={loading}
              onClick={() => void reload()}
            >
              {loading ? (
                <Spinner data-icon="inline-start" />
              ) : (
                <RefreshCwIcon data-icon="inline-start" />
              )}
              {t('common.refresh')}
            </Button>
            {canManageSkills && canEditSkillFiles ? (
              <Button variant="outline" onClick={() => setCreateOpen(true)}>
                <FilePlus2Icon data-icon="inline-start" />
                {t('skills.create.action')}
              </Button>
            ) : null}
            {canManageSkills ? (
              <Button onClick={() => setInstallOpen(true)}>
                <PlusIcon data-icon="inline-start" />
                {t('skills.install.action')}
              </Button>
            ) : null}
          </div>
        </div>

        {message ? (
          <Alert variant="destructive">
            <AlertCircleIcon />
            <AlertDescription>{message}</AlertDescription>
          </Alert>
        ) : null}

        {toggleNotice}

        {listNotice ? (
          <ManagementNotice
            tone="success"
            noticeKey={listNotice}
            closeLabel={t('common.close')}
            onDismiss={() => setListNotice(null)}
          >
            {listNotice}
          </ManagementNotice>
        ) : null}
        {installWarning ? (
          <ManagementNotice
            tone="error"
            noticeKey={installWarning}
            closeLabel={t('common.close')}
            onDismiss={() => setInstallWarning(null)}
          >
            {installWarning}
          </ManagementNotice>
        ) : null}

        <div className="relative">
          <SearchIcon className="pointer-events-none absolute top-1/2 start-3 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            name="skill-search"
            aria-label={t('skills.search')}
            autoComplete="off"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t('skills.search')}
            className="ps-9"
          />
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3">
          <ToggleGroup
            type="single"
            value={levelFilter}
            onValueChange={(value) => {
              if (value) setLevelFilter(value as SkillLevelFilter);
            }}
            variant="outline"
            size="sm"
            aria-label={t('skills.filter.label')}
          >
            {levelOptions.map((option) => (
              <ToggleGroupItem key={option.value} value={option.value}>
                {option.label}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
          <Select
            value={statusFilter}
            onValueChange={(value) =>
              setStatusFilter(value as SkillStatusFilter)
            }
          >
            <SelectTrigger
              className="w-32"
              aria-label={t('skills.filter.status.label')}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">
                {t('skills.filter.status.all')}
              </SelectItem>
              <SelectItem value="enabled">
                {t('skills.filter.status.enabled')}
              </SelectItem>
              <SelectItem value="disabled">
                {t('skills.filter.status.disabled')}
              </SelectItem>
            </SelectContent>
          </Select>
        </div>

        {(
          [
            ['model.favorites', favoriteSkills],
            ['model.recent', recentSkills],
          ] as const
        ).map(
          ([label, items]) =>
            items.length > 0 && (
              <section
                key={label}
                aria-label={t(label)}
                className="flex flex-wrap items-center gap-2"
              >
                <h2 className="text-sm font-medium">{t(label)}</h2>
                {items.map((skill) => (
                  <Button
                    key={skillKeyOf(skill)}
                    variant="outline"
                    className="max-w-full"
                    aria-label={`${t('skills.run')}: /${skill.name}`}
                    disabled={
                      !canReference(skill) || busySkill !== null || loading
                    }
                    onClick={() => onUseSkill(skill.name)}
                  >
                    <span className="truncate">/{skill.name}</span>
                  </Button>
                ))}
              </section>
            ),
        )}
        {filteredSkills.length ? (
          <div
            className={styles.skillGrid}
            data-column-count={Math.min(filteredSkills.length, 4)}
          >
            {filteredSkills.map((skill) => (
              <Card
                key={skillKeyOf(skill)}
                size="sm"
                role="button"
                tabIndex={0}
                aria-label={skill.name}
                className="cursor-pointer transition-colors hover:bg-accent/30 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
                onClick={() => {
                  pendingCreatedSkillRef.current = null;
                  setSelectedSkillKey(skillKeyOf(skill));
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    pendingCreatedSkillRef.current = null;
                    setSelectedSkillKey(skillKeyOf(skill));
                  }
                }}
              >
                <CardHeader className="block">
                  <div className="flex items-start gap-3">
                    <div className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-muted">
                      <SparklesIcon className="size-5" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex min-w-0 items-start justify-between gap-2">
                        <CardTitle className="min-w-0 flex-1 truncate">
                          {skill.name}
                        </CardTitle>
                        <div className="flex shrink-0 gap-1">
                          <Badge
                            variant="secondary"
                            className={`${skillStatusBadgeClass(skill)} text-[10px]`}
                          >
                            {skillStatusLabel(skill, t)}
                          </Badge>
                          {!skill.modelInvocable ? (
                            <ManualReferenceBadge compact />
                          ) : null}
                        </div>
                      </div>
                      <CardDescription className="mt-1 min-w-0 text-xs">
                        <TooltipProvider delayDuration={300}>
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <span className="block truncate">
                                {skill.description || t('skills.noDescription')}
                              </span>
                            </TooltipTrigger>
                            <TooltipContent>
                              {skill.description || t('skills.noDescription')}
                            </TooltipContent>
                          </Tooltip>
                        </TooltipProvider>
                      </CardDescription>
                    </div>
                  </div>
                </CardHeader>
              </Card>
            ))}
          </div>
        ) : (
          <Empty className="border">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                {query || levelFilter !== 'all' || statusFilter !== 'all' ? (
                  <SearchIcon />
                ) : (
                  <SparklesIcon />
                )}
              </EmptyMedia>
              <EmptyTitle>
                {query || levelFilter !== 'all' || statusFilter !== 'all'
                  ? t('skills.noMatches')
                  : t('skills.empty')}
              </EmptyTitle>
            </EmptyHeader>
          </Empty>
        )}
      </div>
      <SkillCreateDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        onCreate={createSkill}
      />
      <SkillInstallDialog
        open={installOpen}
        onOpenChange={setInstallOpen}
        onInstall={installSkill}
        archive={
          workspace.capabilities?.features.includes('skill_archive_install')
            ? {
                limits: workspace.capabilities.limits,
                install: async (request, scope) => {
                  setListNotice(null);
                  setInstallWarning(null);
                  return installArchive(request, scope);
                },
                lookup: lookupInstallAttempt,
                committed: completeArchiveInstall,
              }
            : undefined
        }
      />
    </div>
  );
}
