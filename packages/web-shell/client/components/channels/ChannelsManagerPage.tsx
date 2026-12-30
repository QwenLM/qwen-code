/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type Ref,
} from 'react';
import {
  ActivityIcon,
  AlertCircleIcon,
  ArrowLeftIcon,
  EllipsisVerticalIcon,
  PencilIcon,
  RadioTowerIcon,
  RefreshCwIcon,
  RotateCwIcon,
  Trash2Icon,
} from 'lucide-react';
import type {
  DaemonChannelEvent,
  DaemonChannelInstanceSnapshot,
  DaemonChannelRuntimeState,
  DaemonChannelTypeDescriptor,
  DaemonChannelUpsertRequest,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import {
  useChannelEvents,
  useChannels,
  useConnection,
  useStatusReport,
  useWorkspace,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { useDaemonAvailability } from '../../daemon/availability-context.js';
import { useI18n } from '../../i18n';
import { getShadowAwareActiveElement, isFocusUnclaimed } from '../../utils/dom';
import { extractErrorDetail } from '../../utils/errorDetail';
import { Alert, AlertDescription, AlertTitle } from '../ui/alert';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '../ui/alert-dialog';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import {
  ambiguousJournalNames,
  ChannelSessionNavigation,
  ChannelSessionButton,
  unlocatableJournalNames,
} from './ChannelSessionNavigation';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '../ui/card';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu';
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '../ui/empty';
import { Spinner } from '../ui/spinner';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../ui/select';
import { workspaceLabel } from '../../utils/workspace';
import { ChannelEditorDialog } from './ChannelEditorDialog';
import { ChannelPairingManager } from './ChannelPairingManager';
import {
  ChannelPlatformPicker,
  ChannelMethodDetails,
} from './ChannelPlatformPicker';
import { ChannelSaveCheck, type SavedChannel } from './ChannelSaveCheck';
import type { WeixinLoginApi } from './WeixinLoginPanel';
import {
  cancelWeixinLoginFlow,
  getWeixinAccountStatus,
  getWeixinLoginFlow,
  revokeWeixinLogin,
  startWeixinLogin,
} from './weixin-auth-api';
import styles from './ChannelsManagerPage.module.css';
import {
  CHANNEL_METHOD_PLATFORMS,
  isChannelPlatformAvailable,
  isSupportedChannelType,
  PLATFORM_MARKS,
} from './channel-platform';

interface ChannelsManagerPageProps {
  channelSetupTypes?: readonly string[];
  onClose?: () => void;
  initialFocusRef?: Ref<HTMLHeadingElement>;
  initialWorkspaceCwd?: string;
  navigationRequest?: number;
  embedded?: boolean;
  workspaceCwd?: string;
  onWorkspaceCwdChange?: (cwd: string) => void;
  onInspectLogs?: (channelName: string, workspaceCwd?: string) => void;
}

type ChannelAction = 'start' | 'stop' | 'restart' | 'startup';

function actionErrorKey(workspaceCwd: string | undefined, name: string) {
  return `${workspaceCwd ?? ''}\0${name}`;
}

const STATUS_KEYS: Record<DaemonChannelRuntimeState['state'], string> = {
  stopped: 'channels.status.stopped',
  starting: 'channels.status.starting',
  connected: 'channels.status.connected',
  partial: 'channels.status.partial',
  error: 'channels.status.error',
};

const ACTIVITY_TYPES = ['inbound', 'outbound', 'poll'] as const;
type ActivityType = (typeof ACTIVITY_TYPES)[number];

const ACTIVITY_OUTCOMES: Record<ActivityType, readonly string[]> = {
  inbound: ['accepted'],
  outbound: ['posted'],
  poll: ['ok', 'failed'],
};

function isActivityType(type: string): type is ActivityType {
  return (ACTIVITY_TYPES as readonly string[]).includes(type);
}

const ISO_EVENT_TIME =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function activityTime(at: string): number | undefined {
  const match = ISO_EVENT_TIME.exec(at);
  if (!match) return undefined;
  const time = Date.parse(at);
  if (!Number.isFinite(time)) return undefined;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const daysInMonth =
    month === 2 ? (leap ? 29 : 28) : [4, 6, 9, 11].includes(month) ? 30 : 31;
  if (
    !Number.isFinite(year) ||
    month < 1 ||
    month > 12 ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    day < 1 ||
    day > daysInMonth
  ) {
    return undefined;
  }
  return time;
}

const STATUS_DESCRIPTION_KEYS: Record<
  DaemonChannelRuntimeState['state'],
  string
> = {
  stopped: 'channels.statusDescription.stopped',
  starting: 'channels.statusDescription.starting',
  connected: 'channels.statusDescription.connected',
  partial: 'channels.statusDescription.partial',
  error: 'channels.statusDescription.error',
};

function badgeVariant(
  state: DaemonChannelRuntimeState['state'],
): 'secondary' | 'outline' | 'destructive' {
  if (state === 'error') return 'destructive';
  if (state === 'connected') return 'secondary';
  return 'outline';
}

function hasPlatformFocus(section: HTMLElement | null): boolean {
  const active = getShadowAwareActiveElement(section);
  return (
    active !== null &&
    active !== document.body &&
    section?.contains(active) === true &&
    !(active instanceof HTMLButtonElement && active.disabled)
  );
}

export function ChannelsManagerPage({
  channelSetupTypes,
  onClose,
  initialFocusRef,
  initialWorkspaceCwd,
  navigationRequest,
  embedded = false,
  workspaceCwd: controlledWorkspaceCwd,
  onWorkspaceCwdChange,
  onInspectLogs,
}: ChannelsManagerPageProps) {
  const { t, language } = useI18n();
  const startupHintId = useId();
  const cardsRef = useRef<HTMLDivElement>(null);
  const filterGroupRef = useRef<HTMLDivElement>(null);
  const focusWasInCardsRef = useRef(false);
  const lastFocusedCardRef = useRef<HTMLElement | null>(null);
  const previousFilterRef = useRef<
    DaemonChannelRuntimeState['state'] | undefined
  >(undefined);
  const [filter, setFilter] = useState<DaemonChannelRuntimeState['state']>();
  const connection = useConnection();
  const workspace = useWorkspace();
  const navigation = useContext(ChannelSessionNavigation);
  // WeChat login is process-global, so it uses the root client rather than the
  // workspace-scoped one the channel management calls go through.
  const weixinLogin = useMemo<WeixinLoginApi>(() => {
    const target = {
      baseUrl: workspace.baseUrl,
      token: workspace.token,
      client: workspace.client,
    };
    return {
      status: () => getWeixinAccountStatus(target),
      start: () => startWeixinLogin(target),
      poll: (id) => getWeixinLoginFlow(target, id),
      cancel: (id) => cancelWeixinLoginFlow(target, id),
      revoke: () => revokeWeixinLogin(target),
    };
  }, [workspace.baseUrl, workspace.token, workspace.client]);
  const supportsManagement =
    workspace.capabilities?.features.includes('channel_management') === true;
  const daemonAvailable = useDaemonAvailability() === 'available';
  const bearerConfigured = Boolean(workspace.token);
  const { report: statusReport, loading: statusLoading } = useStatusReport({
    autoLoad: supportsManagement && !bearerConfigured,
    enabled: supportsManagement && !bearerConfigured,
  });
  const hasOperatorAuthority =
    bearerConfigured ||
    statusReport?.security.oauthEnabled === true ||
    (statusReport?.security.loopbackBind === true &&
      statusReport.security.tokenConfigured === false &&
      statusReport.security.requireAuth === false);
  const registeredWorkspaces = useMemo<DaemonWorkspaceCapability[]>(() => {
    const listed = (workspace.capabilities?.workspaces ?? []).filter(
      (entry) => entry.kind !== 'live',
    );
    const available =
      listed.length > 0
        ? listed
        : workspace.workspaceCwd
          ? [
              {
                id: 'primary',
                cwd: workspace.workspaceCwd,
                primary: true,
                trusted: true,
              },
            ]
          : [];
    if (navigation && !navigation.legacyPrimary) {
      return available.filter((entry) =>
        navigation.workspaces.includes(entry.cwd),
      );
    }
    return available;
  }, [navigation, workspace.capabilities?.workspaces, workspace.workspaceCwd]);
  const defaultWorkspace =
    registeredWorkspaces.find((entry) => entry.primary) ??
    registeredWorkspaces.find((entry) => entry.trusted) ??
    registeredWorkspaces[0];
  const [managementWorkspaceCwd, setManagementWorkspaceCwd] = useState<
    string | undefined
  >(() => controlledWorkspaceCwd ?? initialWorkspaceCwd);
  const effectiveManagementWorkspaceCwd =
    controlledWorkspaceCwd ?? managementWorkspaceCwd;
  const selectedManagementWorkspace =
    registeredWorkspaces.find(
      (entry) => entry.cwd === effectiveManagementWorkspaceCwd,
    ) ??
    (effectiveManagementWorkspaceCwd === undefined
      ? defaultWorkspace
      : undefined);
  const handleSelectWorkspace = useCallback(
    (cwd: string) => {
      setManagementWorkspaceCwd(cwd);
      onWorkspaceCwdChange?.(cwd);
    },
    [onWorkspaceCwdChange],
  );
  const [editor, setEditor] = useState<{
    workspaceCwd: string;
    descriptor: DaemonChannelTypeDescriptor;
    instance?: DaemonChannelInstanceSnapshot;
  }>();
  const [methodPlatformType, setMethodPlatformType] = useState<string>();
  const [platformSearch, setPlatformSearch] = useState({
    workspaceCwd: selectedManagementWorkspace?.cwd,
    query: '',
  });
  const platformQuery =
    platformSearch.workspaceCwd === selectedManagementWorkspace?.cwd
      ? platformSearch.query
      : '';
  useLayoutEffect(() => {
    setPlatformSearch((current) =>
      current.workspaceCwd === selectedManagementWorkspace?.cwd
        ? current
        : { workspaceCwd: selectedManagementWorkspace?.cwd, query: '' },
    );
  }, [selectedManagementWorkspace?.cwd]);
  const methodTrigger = useRef<HTMLButtonElement | null>(null);
  const platformSection = useRef<HTMLElement>(null);
  const platformHeading = useRef<HTMLHeadingElement>(null);
  const configuredHeading = useRef<HTMLHeadingElement>(null);
  const editorReturnTrigger = useRef<HTMLButtonElement | null>(null);
  const editorReturnSource = useRef<'platform' | 'configured'>('platform');
  const pendingEditorFocus = useRef(false);
  const deferredPlatformFocus = useRef(false);
  const sawCatalogLoading = useRef(false);
  const methodChosenRef = useRef(false);
  const getPlatformName = (platform: { type: string; displayName: string }) => {
    const key = `channels.platform.name.${platform.type}`;
    const name = t(key);
    return name === key ? platform.displayName : name;
  };
  const editorRef = useRef(editor);
  useLayoutEffect(() => {
    editorRef.current = editor;
    return () => {
      editorRef.current = undefined;
    };
  }, [editor]);
  const activeWorkspaceCwd =
    editor?.workspaceCwd ?? selectedManagementWorkspace?.cwd;
  const activeWorkspace = registeredWorkspaces.find(
    (entry) => entry.cwd === activeWorkspaceCwd,
  );
  const activeWorkspaceReady =
    supportsManagement &&
    Boolean(activeWorkspaceCwd) &&
    activeWorkspace?.trusted === true;
  const {
    catalog,
    snapshot,
    channels,
    loading,
    error,
    reload,
    createOrUpdate,
    remove,
    setStartup,
    start,
    stop,
    restart,
    pairing,
    qrLogin,
  } = useChannels({
    autoLoad: activeWorkspaceReady,
    enabled: activeWorkspaceReady,
    workspaceCwd: activeWorkspaceCwd,
    // A cleared session can retain its client ID. Only its live workspace
    // bridge can attribute a QR login to this tab.
    clientId:
      connection.sessionId &&
      activeWorkspaceCwd !== undefined &&
      activeWorkspaceCwd === connection.workspaceCwd
        ? connection.clientId
        : undefined,
  });
  const canManage =
    supportsManagement &&
    hasOperatorAuthority &&
    Boolean(activeWorkspaceCwd) &&
    activeWorkspace?.trusted === true;
  const [busyByWorkspace, setBusyByWorkspace] = useState<
    Record<
      string,
      {
        workspaceCwd: string;
        name: string;
        action: ChannelAction;
      }
    >
  >({});
  const busy = activeWorkspaceCwd
    ? (busyByWorkspace[activeWorkspaceCwd] ?? null)
    : null;
  const [actionErrors, setActionErrors] = useState<Record<string, string>>({});
  const [deleteTarget, setDeleteTarget] = useState<{
    workspaceCwd?: string;
    instance: DaemonChannelInstanceSnapshot;
  }>();
  const [deleteError, setDeleteError] = useState<string>();
  const [deleting, setDeleting] = useState(false);

  useEffect(() => {
    setFilter(undefined);
    setMethodPlatformType(undefined);
    setDeleteTarget(undefined);
    setDeleteError(undefined);
    setDeleting(false);
  }, [activeWorkspaceCwd]);

  useEffect(() => {
    if (
      managementWorkspaceCwd &&
      !registeredWorkspaces.some(
        (entry) => entry.cwd === managementWorkspaceCwd,
      )
    ) {
      setManagementWorkspaceCwd(undefined);
    }
    if (
      editor &&
      !registeredWorkspaces.some((entry) => entry.cwd === editor.workspaceCwd)
    ) {
      editorReturnTrigger.current = null;
      deferredPlatformFocus.current =
        editorReturnSource.current === 'platform' &&
        registeredWorkspaces.some((entry) => entry.cwd !== editor.workspaceCwd);
      sawCatalogLoading.current = false;
      pendingEditorFocus.current = true;
      editorRef.current = undefined;
      setEditor(undefined);
    }
  }, [editor, managementWorkspaceCwd, registeredWorkspaces]);

  useEffect(() => {
    if (navigationRequest === undefined) return;
    if (initialWorkspaceCwd !== undefined) {
      setManagementWorkspaceCwd(initialWorkspaceCwd);
    }
    editorReturnTrigger.current = null;
    editorReturnSource.current = 'platform';
    pendingEditorFocus.current = false;
    deferredPlatformFocus.current = false;
    sawCatalogLoading.current = false;
    methodChosenRef.current = false;
    methodTrigger.current = null;
    setMethodPlatformType(undefined);
    editorRef.current = undefined;
    setEditor(undefined);
    setDeleteTarget(undefined);
    setDeleteError(undefined);
  }, [initialWorkspaceCwd, navigationRequest]);

  const manageableTypes = useMemo(
    () => catalog.filter(isChannelPlatformAvailable),
    [catalog],
  );
  const platformGroups = useMemo(() => {
    const groups = new Map<
      string,
      {
        type: string;
        displayName: string;
        methods: DaemonChannelTypeDescriptor[];
      }
    >();
    for (const descriptor of manageableTypes) {
      if (channelSetupTypes && !channelSetupTypes.includes(descriptor.type)) {
        continue;
      }
      const { type, displayName } =
        CHANNEL_METHOD_PLATFORMS[descriptor.type] ?? descriptor;
      const group = groups.get(type);
      if (group) {
        group.methods.push(descriptor);
      } else {
        groups.set(type, {
          type,
          displayName,
          methods: [descriptor],
        });
      }
    }
    return [...groups.values()];
  }, [manageableTypes, channelSetupTypes]);
  useLayoutEffect(() => {
    if (editor || !pendingEditorFocus.current) return;
    const trigger = editorReturnTrigger.current;
    if (trigger?.isConnected && !trigger.disabled) {
      pendingEditorFocus.current = false;
      editorReturnTrigger.current = null;
      deferredPlatformFocus.current = false;
      sawCatalogLoading.current = false;
      trigger.focus();
      return;
    }
    const focusAnchor = platformSection.current ?? configuredHeading.current;
    const active = getShadowAwareActiveElement(focusAnchor);
    const focusRoot = focusAnchor?.getRootNode();
    const userMovedFocus =
      active !== null
        ? active !== document.body && !platformSection.current?.contains(active)
        : focusRoot
          ? !isFocusUnclaimed(focusRoot)
          : false;
    const source = editorReturnSource.current;
    if (source === 'platform' && deferredPlatformFocus.current) {
      if (supportsManagement && daemonAvailable) {
        if (loading) {
          sawCatalogLoading.current = true;
          return;
        }
        if (!sawCatalogLoading.current) return;
        if (platformHeading.current) {
          pendingEditorFocus.current = false;
          deferredPlatformFocus.current = false;
          sawCatalogLoading.current = false;
          if (!userMovedFocus) platformHeading.current.focus();
          return;
        }
      }
    }
    pendingEditorFocus.current = false;
    editorReturnTrigger.current = null;
    deferredPlatformFocus.current = false;
    sawCatalogLoading.current = false;
    const fallback =
      source === 'configured' || !supportsManagement || !daemonAvailable
        ? (configuredHeading.current ?? platformHeading.current)
        : (platformHeading.current ?? configuredHeading.current);
    if (!userMovedFocus) fallback?.focus();
  });
  const platformHadFocus = useRef(false);
  useLayoutEffect(() => {
    if (!platformHadFocus.current) return;
    if (hasPlatformFocus(platformSection.current)) return;
    if (platformSection.current) {
      platformHeading.current?.focus();
      platformHadFocus.current = Boolean(platformHeading.current);
    } else {
      configuredHeading.current?.focus();
      platformHadFocus.current = false;
    }
  });
  const methodChoices =
    canManage && snapshot
      ? platformGroups.find((platform) => platform.type === methodPlatformType)
      : undefined;
  const methodPlatformVariables = methodChoices && {
    platform: getPlatformName(methodChoices),
  };
  useEffect(() => {
    if (!methodChoices) setMethodPlatformType(undefined);
  }, [methodChoices]);
  const instances = useMemo(
    () =>
      Object.values(channels)
        .filter((channel) => isSupportedChannelType(channel.config.type))
        .sort((left, right) => left.name.localeCompare(right.name)),
    [channels],
  );
  const counts = new Map<DaemonChannelRuntimeState['state'], number>();
  for (const { runtime } of instances) {
    counts.set(runtime.state, (counts.get(runtime.state) ?? 0) + 1);
  }
  const activeFilter = filter && counts.has(filter) ? filter : undefined;
  if (filter && !activeFilter) setFilter(undefined);

  useEffect(() => {
    const filterChanged = previousFilterRef.current !== activeFilter;
    previousFilterRef.current = activeFilter;
    if (!focusWasInCardsRef.current) return;
    if (document.activeElement && document.activeElement !== document.body) {
      if (!cardsRef.current?.contains(document.activeElement)) {
        focusWasInCardsRef.current = false;
        lastFocusedCardRef.current = null;
      }
      return;
    }
    const lastFocused = lastFocusedCardRef.current;
    const cardLeft = Boolean(lastFocused && !lastFocused.isConnected);
    const filterDropped = filterChanged && activeFilter === undefined;
    if (cardLeft || filterDropped) {
      filterGroupRef.current
        ?.querySelector<HTMLButtonElement>('button[aria-pressed="true"]')
        ?.focus();
    }
    focusWasInCardsRef.current = false;
    lastFocusedCardRef.current = null;
  }, [activeFilter, instances]);

  const showActivity =
    supportsManagement &&
    activeWorkspace?.trusted === true &&
    instances.length > 0;
  const {
    data: journal,
    activity: restoredActivity,
    error: journalError,
    loading: journalLoading,
  } = useChannelEvents({
    enabled: showActivity,
    workspaceCwd: activeWorkspaceCwd,
    types: [...ACTIVITY_TYPES, 'task'],
    // A bound delivery can occupy three rows. Use the daemon's full shared window.
    limit: 500,
    activityLimit: 200,
  });
  const ambiguousNames = useMemo(
    () => ambiguousJournalNames(channels),
    [channels],
  );
  const unlocatableNames = useMemo(
    () => unlocatableJournalNames(channels),
    [channels],
  );
  const activityJournal = useMemo(() => {
    if (restoredActivity === null) return undefined;
    return journal && restoredActivity
      ? { ...journal, events: restoredActivity }
      : journal;
  }, [journal, restoredActivity]);
  const { activity, recentSessions } = useMemo(() => {
    const activity = new Map<string, Map<ActivityType, number>>();
    const recentSessions = new Map<
      string,
      { time: number; event: DaemonChannelEvent }
    >();
    // Older activity can supply timestamps, not links: a more recent delivery
    // might have fallen outside the shared window.
    const events = journal?.events ?? [];
    for (const event of restoredActivity ?? events) {
      const { channel, type, at, outcome } = event;
      if (!isActivityType(type) || !ACTIVITY_OUTCOMES[type].includes(outcome))
        continue;
      const time = activityTime(at);
      if (time === undefined) continue;
      const latest = activity.get(channel) ?? new Map<ActivityType, number>();
      latest.set(type, Math.max(time, latest.get(type) ?? time));
      activity.set(channel, latest);
    }
    for (const event of events) {
      const { channel, type, at, outcome } = event;
      const time = activityTime(at);
      if (time === undefined) continue;
      if (type === 'task') {
        // Bound deliveries are journaled as tasks, without a public reply.
        if (outcome !== 'delivered') continue;
      } else if (
        !isActivityType(type) ||
        type === 'poll' ||
        !ACTIVITY_OUTCOMES[type].includes(outcome)
      )
        continue;
      const owner = event.sessionWorkspaceCwd;
      if (
        event.sessionId &&
        event.sessionId.trim() === event.sessionId &&
        owner &&
        (!navigation ||
          (activeWorkspaceCwd &&
            navigation.workspaces.includes(owner) &&
            navigation.workspaces.includes(activeWorkspaceCwd))) &&
        time >= (recentSessions.get(channel)?.time ?? -Infinity)
      ) {
        recentSessions.set(channel, { time, event });
      }
    }
    return { activity, recentSessions };
  }, [activeWorkspaceCwd, journal, navigation, restoredActivity]);
  const formatter = useMemo(
    () =>
      new Intl.DateTimeFormat(language, {
        dateStyle: 'short',
        timeStyle: 'short',
      }),
    [language],
  );
  const channelTypeLabel = useCallback(
    (channel: DaemonChannelInstanceSnapshot) => {
      const type = String(channel.config.type);
      if (type === 'generic-webhook') {
        return t('channels.platform.name.generic-webhook');
      }
      return catalog.find((item) => item.type === type)?.displayName ?? type;
    },
    [catalog, t],
  );

  const clearWorkspaceActionErrors = useCallback(
    (workspaceCwd: string | undefined) => {
      const prefix = `${workspaceCwd ?? ''}\0`;
      setActionErrors((current) =>
        Object.keys(current).some((key) => key.startsWith(prefix))
          ? Object.fromEntries(
              Object.entries(current).filter(
                ([key]) => !key.startsWith(prefix),
              ),
            )
          : current,
      );
    },
    [],
  );

  const reloadWithErrorClear = useCallback(async () => {
    const result = await reload();
    if (result) clearWorkspaceActionErrors(activeWorkspaceCwd);
  }, [activeWorkspaceCwd, clearWorkspaceActionErrors, reload]);

  const descriptorFor = useCallback(
    (channel: DaemonChannelInstanceSnapshot) =>
      manageableTypes.find(
        (descriptor) => descriptor.type === channel.config.type,
      ),
    [manageableTypes],
  );

  const [saved, setSaved] = useState<SavedChannel>();
  const savedInstance =
    saved &&
    instances.find(
      (item) => item.name === saved.name && item.config.type === saved.type,
    );
  if (
    saved &&
    (saved.workspaceCwd !== activeWorkspaceCwd ||
      !canManage ||
      !daemonAvailable ||
      (activeFilter && activeFilter !== savedInstance?.runtime.state) ||
      (!loading && !error && !savedInstance))
  ) {
    setSaved(undefined);
  }
  const saveChannel = useCallback(
    async (name: string, request: DaemonChannelUpsertRequest) => {
      const result = await createOrUpdate(name, request);
      if (editor && editorRef.current === editor) {
        const { workspaceCwd, descriptor } = editor;
        handleSelectWorkspace(workspaceCwd);
        setFilter(undefined);
        setSaved({
          workspaceCwd,
          name,
          type: descriptor.type,
          outboundOnly: descriptor.outboundOnly,
          trigger: editorReturnTrigger.current,
          at: Date.now(),
        });
        // The check owns focus restoration after a successful save, even if
        // switching workspaces replaces the original platform button.
        editorReturnTrigger.current = null;
      }
      return result;
    },
    [createOrUpdate, editor, handleSelectWorkspace],
  );

  const deleteChannel = useCallback(async () => {
    if (
      !deleteTarget ||
      deleteTarget.workspaceCwd !== activeWorkspaceCwd ||
      !snapshot ||
      deleting ||
      loading
    ) {
      return;
    }
    setDeleting(true);
    setDeleteError(undefined);
    try {
      await remove(deleteTarget.instance.name, {
        expectedRevision: snapshot.revision,
      });
      setActionErrors((current) => {
        const next = { ...current };
        delete next[
          actionErrorKey(deleteTarget.workspaceCwd, deleteTarget.instance.name)
        ];
        return next;
      });
      setDeleteTarget(undefined);
    } catch (removeError) {
      setDeleteError(extractErrorDetail(removeError));
    } finally {
      setDeleting(false);
    }
  }, [activeWorkspaceCwd, deleteTarget, deleting, loading, remove, snapshot]);

  const runAction = useCallback(
    async (
      channel: DaemonChannelInstanceSnapshot,
      action: ChannelAction,
      operation: () => Promise<unknown>,
    ) => {
      if (!canManage || busy || loading || !activeWorkspaceCwd) return;
      const workspaceCwd = activeWorkspaceCwd;
      const errorKey = actionErrorKey(workspaceCwd, channel.name);
      setBusyByWorkspace((current) => ({
        ...current,
        [workspaceCwd]: { workspaceCwd, name: channel.name, action },
      }));
      setActionErrors((current) => {
        const next = { ...current };
        delete next[errorKey];
        return next;
      });
      try {
        await operation();
      } catch (actionError) {
        setActionErrors((current) => ({
          ...current,
          [errorKey]: extractErrorDetail(actionError),
        }));
      } finally {
        setBusyByWorkspace((current) => {
          const workspaceBusy = current[workspaceCwd];
          if (
            workspaceBusy?.name !== channel.name ||
            workspaceBusy.action !== action
          ) {
            return current;
          }
          const next = { ...current };
          delete next[workspaceCwd];
          return next;
        });
      }
    },
    [loading, activeWorkspaceCwd, busy, canManage],
  );

  const renderPrimaryAction = (channel: DaemonChannelInstanceSnapshot) => {
    const disabled = !canManage || busy !== null || loading;
    if (channel.runtime.state === 'stopped') {
      return (
        <Button
          size="sm"
          disabled={disabled}
          onClick={() =>
            void runAction(channel, 'start', () => start(channel.name))
          }
        >
          {busy !== null &&
          busy.workspaceCwd === activeWorkspaceCwd &&
          busy.name === channel.name &&
          busy.action === 'start' ? (
            <Spinner />
          ) : null}
          {t('channels.action.start')}
        </Button>
      );
    }
    if (channel.runtime.state === 'error') {
      return (
        <Button
          size="sm"
          disabled={disabled}
          onClick={() =>
            void runAction(channel, 'restart', () => restart(channel.name))
          }
        >
          {busy !== null &&
          busy.workspaceCwd === activeWorkspaceCwd &&
          busy.name === channel.name &&
          busy.action === 'restart' ? (
            <Spinner />
          ) : null}
          {t('channels.action.retry')}
        </Button>
      );
    }
    return (
      <Button
        size="sm"
        variant="outline"
        disabled={disabled}
        onClick={() =>
          void runAction(channel, 'stop', () => stop(channel.name))
        }
      >
        {busy !== null &&
        busy.workspaceCwd === activeWorkspaceCwd &&
        busy.name === channel.name &&
        busy.action === 'stop' ? (
          <Spinner />
        ) : null}
        {t('channels.action.stop')}
      </Button>
    );
  };

  if (navigation && !navigation.legacyPrimary && !activeWorkspace?.trusted) {
    return (
      <div
        className={
          embedded ? `${styles.page} ${styles.pageEmbedded}` : styles.page
        }
      >
        <div className={styles.pageBody}>
          <Alert role="alert">
            <AlertCircleIcon />
            <AlertTitle>
              {t('capacityChoice.blocked.runtime_unavailable')}
            </AlertTitle>
            <AlertDescription>
              {navigation.workspaces.length > 0 ? (
                <div className="flex flex-col items-start gap-2">
                  {navigation.workspaces.map((cwd) => (
                    <Button
                      key={cwd}
                      variant="outline"
                      className="max-w-full"
                      onClick={() => handleSelectWorkspace(cwd)}
                    >
                      <span className="truncate" dir="auto">
                        {cwd}
                      </span>
                    </Button>
                  ))}
                </div>
              ) : (
                t('channels.workspace.noneAvailable')
              )}
            </AlertDescription>
          </Alert>
        </div>
      </div>
    );
  }

  return (
    <div
      className={
        embedded ? `${styles.page} ${styles.pageEmbedded}` : styles.page
      }
    >
      {!embedded ? (
        <header className={styles.pageHeader}>
          {onClose && (
            <Button
              variant="ghost"
              size="icon"
              className={styles.backButton}
              onClick={onClose}
              aria-label={t('channels.action.back')}
            >
              <ArrowLeftIcon className="rtl:-scale-x-100" />
            </Button>
          )}
          <h1 ref={initialFocusRef} tabIndex={-1} className={styles.title}>
            {t('sidebar.channelSettings')}
          </h1>
        </header>
      ) : null}

      <div className={styles.pageBody}>
        <div className={styles.toolbar}>
          {registeredWorkspaces.length > 0 ? (
            <div className={styles.workspacePicker}>
              <Select
                value={selectedManagementWorkspace?.cwd ?? ''}
                disabled={
                  !supportsManagement || Boolean(editor) || loading || deleting
                }
                onValueChange={handleSelectWorkspace}
              >
                <SelectTrigger
                  className={styles.workspacePickerTrigger}
                  aria-label={t('channels.workspace.label')}
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {registeredWorkspaces.map((entry) => (
                    <SelectItem
                      key={entry.id}
                      value={entry.cwd}
                      disabled={!entry.trusted}
                    >
                      {workspaceLabel(entry)}
                      {entry.primary
                        ? ` · ${t('channels.workspace.primary')}`
                        : ''}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {snapshot && (
                <Badge
                  variant="secondary"
                  aria-label={t('channels.configuredCount', {
                    count: instances.length,
                  })}
                >
                  {t('channels.configuredCount', { count: instances.length })}
                </Badge>
              )}
            </div>
          ) : null}
          <Button
            variant="outline"
            className={styles.refreshButton}
            disabled={
              !supportsManagement ||
              loading ||
              Boolean(editor) ||
              busy !== null ||
              deleting
            }
            onClick={() => void reloadWithErrorClear()}
          >
            {loading ? <Spinner /> : <RefreshCwIcon />}
            {t('channels.action.refresh')}
          </Button>
        </div>

        {!supportsManagement ? (
          <Alert>
            <AlertCircleIcon />
            <AlertTitle>{t('channels.unsupported.title')}</AlertTitle>
            <AlertDescription>
              {t('channels.unsupported.description')}
            </AlertDescription>
          </Alert>
        ) : null}

        {supportsManagement && !hasOperatorAuthority && !statusLoading ? (
          <Alert>
            <AlertCircleIcon />
            <AlertTitle>{t('channels.readOnly.title')}</AlertTitle>
            <AlertDescription>
              {t('channels.readOnly.description')}
            </AlertDescription>
          </Alert>
        ) : null}

        {loading && instances.length === 0 ? (
          <div
            className={styles.loadingState}
            role="status"
            aria-label={t('channels.loading')}
          >
            <Spinner />
            {t('channels.loading')}
          </div>
        ) : null}

        {error ? (
          <Alert variant="destructive">
            <AlertCircleIcon />
            <AlertTitle>{t('channels.loadError.title')}</AlertTitle>
            <AlertDescription>{extractErrorDetail(error)}</AlertDescription>
            <Button
              className="mt-2 w-fit"
              size="sm"
              variant="outline"
              onClick={() => void reloadWithErrorClear()}
            >
              {t('channels.action.retry')}
            </Button>
          </Alert>
        ) : null}

        {saved ? (
          <ChannelSaveCheck
            key={saved.at}
            saved={saved}
            ambiguous={ambiguousNames.has(saved.name)}
            fallbackFocus={configuredHeading}
            state={error ? undefined : savedInstance?.runtime.state}
            journal={activityJournal}
            activityTime={activityTime}
            journalLoading={journalLoading}
            unavailable={Boolean(journalError || error || !savedInstance)}
            onDismiss={() => {
              setSaved(undefined);
              const trigger = saved.trigger;
              if (trigger?.isConnected && !trigger.disabled) trigger.focus();
              else configuredHeading.current?.focus();
            }}
          />
        ) : null}

        <section
          className={styles.section}
          aria-labelledby="configured-channels"
        >
          <div className={styles.sectionHeader}>
            <h2
              ref={configuredHeading}
              tabIndex={-1}
              id="configured-channels"
              className={styles.sectionTitle}
            >
              {t('channels.configured')}
            </h2>
            <p className={styles.sectionDescription}>
              {t('channels.configured.description')}
            </p>
          </div>
          {!loading && !error && instances.length === 0 ? (
            <Empty className={styles.emptyState}>
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <RadioTowerIcon />
                </EmptyMedia>
                <EmptyTitle>{t('channels.empty.title')}</EmptyTitle>
                <EmptyDescription>
                  {t('channels.empty.description')}
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : null}
          {instances.length > 0 ? (
            <div
              className={styles.channelGrid}
              ref={cardsRef}
              onFocus={(event: FocusEvent<HTMLDivElement>) => {
                focusWasInCardsRef.current = true;
                const target = event.target as HTMLElement;
                lastFocusedCardRef.current =
                  target instanceof HTMLElement &&
                  target.closest('[data-slot="card"]')
                    ? target
                    : null;
              }}
              onBlur={(event: FocusEvent<HTMLDivElement>) => {
                const related = event.relatedTarget as Node | null;
                const target = event.target as HTMLElement;
                if (
                  !related &&
                  target instanceof HTMLButtonElement &&
                  target.disabled
                ) {
                  return;
                }
                if (!event.currentTarget.contains(related)) {
                  focusWasInCardsRef.current = false;
                  lastFocusedCardRef.current = null;
                }
              }}
            >
              <div
                ref={filterGroupRef}
                role="group"
                aria-label={t('channels.health.filter')}
                className="flex flex-wrap gap-1 tabular-nums"
              >
                <Button
                  size="sm"
                  variant={!activeFilter ? 'secondary' : 'ghost'}
                  aria-pressed={!activeFilter}
                  onClick={() => setFilter(undefined)}
                >
                  {t('channels.health.all')} {instances.length}
                </Button>
                {(
                  [
                    'connected',
                    'starting',
                    'partial',
                    'error',
                    'stopped',
                  ] as const
                ).map((state) =>
                  counts.has(state) ? (
                    <Button
                      key={state}
                      size="sm"
                      variant={activeFilter === state ? 'secondary' : 'ghost'}
                      aria-pressed={activeFilter === state}
                      onClick={() => setFilter(state)}
                    >
                      {t(STATUS_KEYS[state])} {counts.get(state)}
                    </Button>
                  ) : null,
                )}
              </div>
              {showActivity && journal?.truncated ? (
                <p className="text-sm text-muted-foreground">
                  {t('channelEvents.truncated')}
                </p>
              ) : null}
              {instances.map((channel, index) => {
                if (activeFilter && channel.runtime.state !== activeFilter)
                  return null;
                const recent = activity.get(channel.name);
                const sessionEvent = unlocatableNames.has(channel.name)
                  ? undefined
                  : recentSessions.get(channel.name)?.event;
                const descriptor = descriptorFor(channel);
                const runtimeError =
                  actionErrors[
                    actionErrorKey(activeWorkspaceCwd, channel.name)
                  ] ?? channel.runtime.lastError;
                const canRestart =
                  channel.runtime.state !== 'stopped' &&
                  channel.runtime.state !== 'error';
                return (
                  <Card
                    key={channel.name}
                    size="sm"
                    className={styles.channelCard}
                  >
                    <CardHeader className={styles.channelHeader}>
                      <div className={styles.channelIdentity}>
                        <span
                          className={styles.platformMark}
                          aria-hidden="true"
                        >
                          {PLATFORM_MARKS[String(channel.config.type)] ??
                            channelTypeLabel(channel)[0]?.toUpperCase() ??
                            '?'}
                        </span>
                        <div className={styles.channelIdentityCopy}>
                          <CardTitle className={styles.channelNameRow}>
                            <span className={styles.channelName}>
                              {channel.name}
                            </span>
                            <Badge
                              variant={badgeVariant(channel.runtime.state)}
                              className={styles.runtimeBadge}
                              data-runtime-state={channel.runtime.state}
                            >
                              {t(
                                descriptor?.outboundOnly &&
                                  channel.runtime.state === 'connected'
                                  ? 'channels.status.readyToSend'
                                  : STATUS_KEYS[channel.runtime.state],
                              )}
                            </Badge>
                          </CardTitle>
                          <CardDescription className={styles.channelMeta}>
                            <span>{channelTypeLabel(channel)}</span>
                            <span aria-hidden="true">·</span>
                            <span>
                              {t(
                                descriptor?.outboundOnly
                                  ? channel.runtime.state === 'connected'
                                    ? 'channels.statusDescription.readyToSend'
                                    : 'channels.statusDescription.notReadyToSend'
                                  : STATUS_DESCRIPTION_KEYS[
                                      channel.runtime.state
                                    ],
                              )}
                            </span>
                          </CardDescription>
                          {showActivity &&
                          journal &&
                          !ambiguousNames.has(channel.name) ? (
                            <div className="mt-1 flex flex-wrap gap-x-3 text-xs text-muted-foreground tabular-nums">
                              {recent
                                ? ACTIVITY_TYPES.map((type) => {
                                    const time = recent.get(type);
                                    return time === undefined ? null : (
                                      <span key={type}>
                                        {t(`channels.health.${type}`)}{' '}
                                        <time
                                          dateTime={new Date(
                                            time,
                                          ).toISOString()}
                                        >
                                          {formatter.format(time)}
                                        </time>
                                      </span>
                                    );
                                  })
                                : t(
                                    journal.truncated
                                      ? 'channels.health.noneTruncated'
                                      : 'channels.health.none',
                                  )}
                            </div>
                          ) : null}
                        </div>
                      </div>
                      <CardAction className={styles.cardActionGroup}>
                        {renderPrimaryAction(channel)}
                        {canManage && activeWorkspaceCwd && descriptor ? (
                          <ChannelPairingManager
                            descriptor={descriptor}
                            workspaceCwd={activeWorkspaceCwd}
                            instance={channel}
                            pairing={pairing}
                          />
                        ) : null}
                        {onInspectLogs ? (
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={!supportsManagement}
                            aria-label={t('channels.action.viewLogsNamed', {
                              name: channel.name,
                            })}
                            onClick={() =>
                              onInspectLogs(channel.name, activeWorkspaceCwd)
                            }
                          >
                            <ActivityIcon />
                            {t('channels.action.viewLogs')}
                          </Button>
                        ) : null}
                        {showActivity && sessionEvent ? (
                          <ChannelSessionButton
                            recent
                            event={sessionEvent}
                            workspaceCwd={activeWorkspaceCwd}
                          />
                        ) : null}
                        {descriptor ? (
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={
                              !canManage ||
                              busy !== null ||
                              !snapshot ||
                              loading
                            }
                            aria-label={t('channels.action.editNamed', {
                              name: channel.name,
                            })}
                            onClick={(event) => {
                              editorReturnTrigger.current = event.currentTarget;
                              editorReturnSource.current = 'configured';
                              setEditor({
                                workspaceCwd: activeWorkspaceCwd!,
                                descriptor,
                                instance: channel,
                              });
                            }}
                          >
                            <PencilIcon />
                            {t('channels.action.edit')}
                          </Button>
                        ) : null}
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button
                              size="icon-sm"
                              variant="ghost"
                              disabled={!snapshot}
                              aria-label={t('channels.action.moreNamed', {
                                name: channel.name,
                              })}
                            >
                              {busy !== null &&
                              busy.workspaceCwd === activeWorkspaceCwd &&
                              busy.name === channel.name &&
                              busy.action === 'restart' ? (
                                <Spinner />
                              ) : (
                                <EllipsisVerticalIcon />
                              )}
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent
                            align="end"
                            className="max-w-72 min-w-56"
                          >
                            <DropdownMenuGroup>
                              {canRestart ? (
                                <DropdownMenuItem
                                  disabled={
                                    !canManage || busy !== null || loading
                                  }
                                  aria-label={t(
                                    'channels.action.restartNamed',
                                    { name: channel.name },
                                  )}
                                  onSelect={() =>
                                    void runAction(channel, 'restart', () =>
                                      restart(channel.name),
                                    )
                                  }
                                >
                                  <RotateCwIcon data-icon="inline-start" />
                                  {t('channels.action.restart')}
                                </DropdownMenuItem>
                              ) : null}
                              <DropdownMenuCheckboxItem
                                checked={channel.startsWithServe}
                                disabled={
                                  !canManage ||
                                  busy !== null ||
                                  !snapshot ||
                                  loading
                                }
                                aria-label={t(
                                  'channels.action.startWithServeNamed',
                                  { name: channel.name },
                                )}
                                aria-describedby={`channel-startup-hint-${startupHintId}-${index}`}
                                onCheckedChange={(enabled) =>
                                  void runAction(channel, 'startup', () =>
                                    setStartup(channel.name, {
                                      expectedRevision:
                                        snapshot?.revision ?? '',
                                      enabled,
                                    }),
                                  )
                                }
                              >
                                <span className="flex min-w-0 flex-col">
                                  <span>{t('channels.startsWithServe')}</span>
                                  <span
                                    id={`channel-startup-hint-${startupHintId}-${index}`}
                                    className="text-xs leading-snug font-normal whitespace-normal text-muted-foreground"
                                  >
                                    {t('channels.startsWithServe.description')}
                                  </span>
                                </span>
                              </DropdownMenuCheckboxItem>
                              <DropdownMenuSeparator />
                              <DropdownMenuItem
                                disabled={
                                  !canManage || busy !== null || loading
                                }
                                variant="destructive"
                                aria-label={t('channels.action.deleteNamed', {
                                  name: channel.name,
                                })}
                                onSelect={() => {
                                  setDeleteError(undefined);
                                  setDeleteTarget({
                                    workspaceCwd: activeWorkspaceCwd,
                                    instance: channel,
                                  });
                                }}
                              >
                                <Trash2Icon data-icon="inline-start" />
                                {t('channels.action.delete')}
                              </DropdownMenuItem>
                            </DropdownMenuGroup>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </CardAction>
                    </CardHeader>
                    {runtimeError ? (
                      <CardContent>
                        <Alert
                          variant="destructive"
                          className={styles.errorAlert}
                        >
                          <AlertCircleIcon />
                          <AlertTitle>{t('channels.runtimeError')}</AlertTitle>
                          <AlertDescription>{runtimeError}</AlertDescription>
                        </Alert>
                      </CardContent>
                    ) : null}
                  </Card>
                );
              })}
            </div>
          ) : null}
        </section>

        {platformGroups.length > 0 ? (
          <section
            ref={platformSection}
            className={`${styles.section} ${styles.platformSection}`}
            aria-labelledby="channel-platforms"
            onFocusCapture={() => {
              platformHadFocus.current = true;
            }}
            onBlurCapture={(event) => {
              if (event.relatedTarget) {
                platformHadFocus.current = false;
                return;
              }
              // A removed or disabled control can blur before the layout effect.
              queueMicrotask(() => {
                platformHadFocus.current = hasPlatformFocus(
                  platformSection.current,
                );
              });
            }}
          >
            <div className={styles.sectionHeader}>
              <h2
                ref={platformHeading}
                tabIndex={-1}
                id="channel-platforms"
                className={styles.sectionTitle}
              >
                {t('channels.availablePlatforms')}
              </h2>
              <p className={styles.sectionDescription}>
                {t('channels.availablePlatforms.description')}
              </p>
            </div>
            <ChannelPlatformPicker
              key={selectedManagementWorkspace?.cwd}
              platforms={platformGroups}
              disabled={!canManage || !snapshot || loading || busy !== null}
              getPlatformName={getPlatformName}
              query={platformQuery}
              onQueryChange={(query) =>
                setPlatformSearch({
                  workspaceCwd: selectedManagementWorkspace?.cwd,
                  query,
                })
              }
              onSelect={(platform, trigger) => {
                methodTrigger.current = trigger;
                if (platform.methods.length > 1) {
                  methodChosenRef.current = false;
                  setMethodPlatformType(platform.type);
                } else {
                  editorReturnTrigger.current = trigger;
                  editorReturnSource.current = 'platform';
                  setEditor({
                    workspaceCwd: activeWorkspaceCwd!,
                    descriptor: platform.methods[0],
                  });
                }
              }}
            />
          </section>
        ) : null}
      </div>

      <Dialog
        open={Boolean(methodChoices)}
        onOpenChange={(open) => {
          if (!open) setMethodPlatformType(undefined);
        }}
      >
        <DialogContent
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (methodChosenRef.current) {
              methodChosenRef.current = false;
              return;
            }
            if (editorRef.current) return;
            const trigger = methodTrigger.current;
            if (trigger?.isConnected && !trigger.disabled) {
              trigger.focus();
            } else {
              (platformHeading.current ?? configuredHeading.current)?.focus();
            }
          }}
        >
          <DialogHeader className="pe-6">
            <DialogTitle>
              {t('channels.method.title', methodPlatformVariables)}
            </DialogTitle>
            <DialogDescription>
              {t('channels.method.description', methodPlatformVariables)}
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-3">
            {methodChoices?.methods.map((descriptor) => (
              <Button
                key={descriptor.type}
                variant="outline"
                disabled={!canManage || !snapshot || loading || busy !== null}
                className="h-auto flex-col items-start gap-1 whitespace-normal py-3 text-start"
                onClick={() => {
                  methodChosenRef.current = true;
                  editorReturnTrigger.current = methodTrigger.current;
                  editorReturnSource.current = 'platform';
                  setEditor({ workspaceCwd: activeWorkspaceCwd!, descriptor });
                  setMethodPlatformType(undefined);
                }}
              >
                <ChannelMethodDetails descriptor={descriptor} />
              </Button>
            ))}
          </div>
        </DialogContent>
      </Dialog>

      {editor ? (
        <ChannelEditorDialog
          open
          descriptor={editor.descriptor}
          instance={editor.instance}
          expectedRevision={snapshot?.revision ?? ''}
          existingNames={instances
            .filter((channel) => channel.name !== editor.instance?.name)
            .map((channel) => channel.name)}
          workspaces={registeredWorkspaces}
          workspaceCwd={editor.workspaceCwd}
          workspaceLoading={loading}
          workspaceBusy={busy !== null}
          onWorkspaceChange={(workspaceCwd) =>
            setEditor((current) =>
              current ? { ...current, workspaceCwd } : current,
            )
          }
          onOpenChange={(open) => {
            if (!open && editorRef.current === editor) {
              pendingEditorFocus.current = Boolean(editorReturnTrigger.current);
              editorRef.current = undefined;
              setEditor(undefined);
            }
          }}
          onSave={saveChannel}
          onReload={reloadWithErrorClear}
          qrLoginActions={qrLogin}
          listPairingRequests={pairing.list}
          approvePairingRequest={pairing.approve}
          listPairingApprovals={pairing.approvals}
          revokePairingApproval={pairing.revoke}
          weixinLogin={weixinLogin}
        />
      ) : null}

      <AlertDialog
        open={Boolean(
          deleteTarget && deleteTarget.workspaceCwd === activeWorkspaceCwd,
        )}
        onOpenChange={(open) => {
          if (!open && !deleting) {
            setDeleteTarget(undefined);
            setDeleteError(undefined);
          }
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t('channels.delete.title', {
                name: deleteTarget?.instance.name ?? '',
              })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t('channels.delete.description')}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {deleteError ? (
            <Alert variant="destructive">
              <AlertCircleIcon />
              <AlertTitle>{t('channels.delete.error')}</AlertTitle>
              <AlertDescription>{deleteError}</AlertDescription>
              <Button
                className="mt-2 w-fit"
                size="sm"
                variant="outline"
                onClick={() => {
                  void reload().then(
                    () => {
                      setDeleteTarget(undefined);
                      setDeleteError(undefined);
                    },
                    (reloadError: unknown) => {
                      setDeleteError(extractErrorDetail(reloadError));
                    },
                  );
                }}
              >
                {t('channels.editor.reloadLatest')}
              </Button>
            </Alert>
          ) : null}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleting || loading}>
              {t('channels.editor.cancel')}
            </AlertDialogCancel>
            <Button
              variant="destructive"
              disabled={deleting || loading}
              onClick={() => void deleteChannel()}
            >
              {deleting ? <Spinner /> : null}
              {t('channels.action.delete')}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
