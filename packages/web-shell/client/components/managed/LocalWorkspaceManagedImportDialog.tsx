/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CloudUploadIcon,
  ExternalLinkIcon,
  FolderGit2Icon,
  RefreshCwIcon,
  ShieldAlertIcon,
} from 'lucide-react';
import { useI18n } from '../../i18n';
import type { DaemonWorkspaceCapability } from '@qwen-code/sdk/daemon';
import { Alert, AlertDescription } from '../ui/alert';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../ui/tabs';
import type { ManagedAgentWorkspace } from './managed-agent-provider';
import {
  normalizeLocalWorkspacePath,
  stableDisplayNameForLocalPath,
} from './local-workspace-managed-import-state';
import {
  useLocalWorkspaceManagedImport,
  type LocalWorkspaceManagedImportController,
  type ManagedWorkspaceImportSidebarActions,
} from './useLocalWorkspaceManagedImport';
import type { ManagedAgentProvider } from './managed-agent-provider';
import { ManagedWorkspaceRestore } from './ManagedWorkspaceRestore';
import {
  hasWorkerWorkspaceContext,
  usePersonalWorkerCatalog,
} from './compute-nodes/PersonalWorkerCatalogProvider';
import { formatPersonalWorkerBadgeText } from './compute-nodes/personal-worker-workspace-meta';
import { useWorkerWorkspaceMessages } from './compute-nodes/worker-workspace-messages';
import type { ToastTone } from '../ToastHost';

interface LocalSkillAssetView {
  name: string;
  dirName: string;
  description: string;
  digest: string;
  risk: 'instruction';
  compatible: boolean;
  error?: string;
  syncStatus: 'not_synced' | 'synced' | 'outdated' | 'conflict';
}

interface LocalMcpAssetView {
  name: string;
  serverId: string;
  transport: string;
  summary: string;
  envKeys: string[];
  headerKeys: string[];
  digest: string;
  risk: 'executable';
  requiresConfirmation: true;
  compatible: boolean;
  error?: string;
  syncStatus: 'not_synced' | 'synced' | 'outdated' | 'conflict';
  syncedRevision?: number;
}

interface LocalHookAssetView {
  hookId: string;
  eventName: string;
  matcher?: string;
  hookType: string;
  name?: string;
  summary: string;
  envKeys: string[];
  headerKeys: string[];
  digest: string;
  risk: 'executable';
  requiresConfirmation: true;
  compatible: boolean;
  error?: string;
  syncStatus: 'not_synced' | 'synced' | 'outdated' | 'conflict';
  syncedCatalogRevision?: number;
}

interface LocalAssetsSnapshotResponse {
  v: 1;
  workspaceId: string;
  skillTarget: 'worker-home' | 'workspace';
  skills: LocalSkillAssetView[];
  mcpServers: LocalMcpAssetView[];
  hooks: LocalHookAssetView[];
  workerRestartNote: string;
}

interface LocalAssetsSyncResponse {
  skills: { synced: string[]; unchanged: string[]; conflicts: string[] };
  mcpServers: {
    synced: Array<{ name: string; serverId: string; revision: number }>;
    unchanged: string[];
  };
  hooks: { synced: string[]; unchanged: string[]; catalogRevision?: number };
  workerRestartNote?: string;
}

export interface LocalWorkspaceManagedImportDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  controller: LocalWorkspaceManagedImportController;
  managedWorkspaces: readonly ManagedAgentWorkspace[];
  selectedManagedWorkspaceId?: string | null;
  daemonBaseUrl?: string;
  daemonToken?: string;
}

function buildDaemonOrigin(baseUrl: string | undefined): string {
  if (baseUrl?.trim()) return baseUrl.replace(/\/+$/u, '');
  if (typeof window !== 'undefined') return window.location.origin;
  return '';
}

function syncStatusBadgeVariant(
  compatible: boolean,
  status: 'not_synced' | 'synced' | 'outdated' | 'conflict',
): 'default' | 'secondary' | 'destructive' | 'outline' {
  if (!compatible || status === 'conflict') return 'destructive';
  if (status === 'synced') return 'default';
  if (status === 'outdated') return 'secondary';
  return 'outline';
}

export function LocalWorkspaceManagedImportDialog({
  open,
  onOpenChange,
  controller,
  managedWorkspaces,
  selectedManagedWorkspaceId,
  daemonBaseUrl,
  daemonToken,
}: LocalWorkspaceManagedImportDialogProps) {
  const { t } = useI18n();
  const [activeTab, setActiveTab] = useState<'workspaces' | 'assets'>(
    'workspaces',
  );
  const [selectedPaths, setSelectedPaths] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [batchImporting, setBatchImporting] = useState(false);

  const personalWorkerCatalog = usePersonalWorkerCatalog();
  const hasWorkerContext = hasWorkerWorkspaceContext(
    personalWorkerCatalog,
    managedWorkspaces,
  );
  const workerCopy = useWorkerWorkspaceMessages();

  const [targetWorkspaceId, setTargetWorkspaceId] = useState<string>(
    selectedManagedWorkspaceId ||
      managedWorkspaces[0]?.workspaceId ||
      'default',
  );
  const [skillTarget, setSkillTarget] = useState<'worker-home' | 'workspace'>(
    'worker-home',
  );
  const [targetLocalCwd, setTargetLocalCwd] = useState<string>(
    controller.importableWorkspaces[0]?.cwd ?? '',
  );

  const [assetsLoading, setAssetsLoading] = useState(false);
  const [assetsUnavailable, setAssetsUnavailable] = useState(false);
  const [assetsError, setAssetsError] = useState<string>();
  const [assetsSnapshot, setAssetsSnapshot] =
    useState<LocalAssetsSnapshotResponse>();
  const [selectedSkills, setSelectedSkills] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [selectedMcps, setSelectedMcps] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [selectedHooks, setSelectedHooks] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [confirmExecutable, setConfirmExecutable] = useState(false);
  const [syncingAssets, setSyncingAssets] = useState(false);
  const [syncNotice, setSyncNotice] = useState<string>();

  const prevOpenRef = useRef(false);
  useEffect(() => {
    const justOpened = open && !prevOpenRef.current;
    prevOpenRef.current = open;
    if (!open) return;
    if (justOpened) {
      if (
        selectedManagedWorkspaceId &&
        managedWorkspaces.some(
          (ws) => ws.workspaceId === selectedManagedWorkspaceId,
        )
      ) {
        setTargetWorkspaceId(selectedManagedWorkspaceId);
      } else {
        setTargetWorkspaceId(managedWorkspaces[0]?.workspaceId ?? 'default');
      }
    } else if (
      managedWorkspaces.length > 0 &&
      !managedWorkspaces.some((ws) => ws.workspaceId === targetWorkspaceId)
    ) {
      setTargetWorkspaceId(managedWorkspaces[0]!.workspaceId);
    }
    if (
      controller.importableWorkspaces.length > 0 &&
      !controller.importableWorkspaces.some((ws) => ws.cwd === targetLocalCwd)
    ) {
      setTargetLocalCwd(controller.importableWorkspaces[0]!.cwd);
    }
  }, [
    open,
    selectedManagedWorkspaceId,
    managedWorkspaces,
    targetWorkspaceId,
    targetLocalCwd,
    controller.importableWorkspaces,
  ]);

  const unimportedWorkspaces = useMemo(
    () =>
      controller.importableWorkspaces.filter(
        (ws) => controller.getActionState(ws.cwd) === 'import',
      ),
    [controller],
  );

  const loadSeqRef = useRef(0);
  const loadAbortRef = useRef<AbortController | undefined>(undefined);

  const loadAssets = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    loadAbortRef.current?.abort();
    const abort = new AbortController();
    loadAbortRef.current = abort;
    setAssetsLoading(true);
    setAssetsError(undefined);
    setAssetsUnavailable(false);
    setSyncNotice(undefined);
    try {
      const params = new URLSearchParams({
        workspaceId: targetWorkspaceId || 'default',
        skillTarget,
      });
      if (skillTarget === 'workspace' && targetLocalCwd) {
        params.set('targetWorkspaceCwd', targetLocalCwd);
      }
      const origin = buildDaemonOrigin(daemonBaseUrl);
      const response = await fetch(
        `${origin}/managed/local-assets?${params.toString()}`,
        {
          headers: daemonToken
            ? { Authorization: `Bearer ${daemonToken}` }
            : {},
          cache: 'no-store',
          signal: abort.signal,
        },
      );
      if (seq !== loadSeqRef.current || abort.signal.aborted) return;
      if (response.status === 404 || response.status === 501) {
        setAssetsUnavailable(true);
        setAssetsSnapshot(undefined);
        return;
      }
      if (!response.ok) {
        const body = (await response.json().catch(() => ({}))) as {
          message?: string;
          error?: string;
        };
        throw new Error(
          body.message || body.error || `HTTP ${response.status}`,
        );
      }
      const snapshot = (await response.json()) as LocalAssetsSnapshotResponse;
      if (seq !== loadSeqRef.current || abort.signal.aborted) return;
      setAssetsSnapshot(snapshot);
      setSelectedSkills(new Set());
      setSelectedMcps(new Set());
      setSelectedHooks(new Set());
      setConfirmExecutable(false);
    } catch (failure) {
      if (seq !== loadSeqRef.current || abort.signal.aborted) return;
      setAssetsError(
        failure instanceof Error ? failure.message : String(failure),
      );
    } finally {
      if (seq === loadSeqRef.current) {
        setAssetsLoading(false);
      }
    }
  }, [
    daemonBaseUrl,
    daemonToken,
    targetWorkspaceId,
    skillTarget,
    targetLocalCwd,
  ]);

  useEffect(() => {
    if (open && activeTab === 'assets') {
      void loadAssets();
    }
    return () => {
      loadAbortRef.current?.abort();
    };
  }, [open, activeTab, loadAssets]);

  const toggleWorkspacePath = (cwd: string) => {
    const normalized = normalizeLocalWorkspacePath(cwd);
    setSelectedPaths((prev) => {
      const next = new Set(prev);
      if (next.has(normalized)) next.delete(normalized);
      else next.add(normalized);
      return next;
    });
  };

  const handleBatchImport = async () => {
    const targets: DaemonWorkspaceCapability[] =
      controller.importableWorkspaces.filter((ws) =>
        selectedPaths.has(normalizeLocalWorkspacePath(ws.cwd)),
      );
    if (targets.length === 0) return;
    setBatchImporting(true);
    try {
      await controller.importWorkspaces(targets);
      setSelectedPaths(new Set());
    } finally {
      setBatchImporting(false);
    }
  };

  const toggleKey = (
    setter: React.Dispatch<React.SetStateAction<ReadonlySet<string>>>,
    key: string,
  ) => {
    setter((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const selectedAssetCount =
    selectedSkills.size + selectedMcps.size + selectedHooks.size;
  const hasExecutableSelection =
    selectedMcps.size > 0 || selectedHooks.size > 0;
  const canSyncAssets =
    !syncingAssets &&
    !assetsLoading &&
    selectedAssetCount > 0 &&
    (!hasExecutableSelection || confirmExecutable);

  const handleSyncAssets = async () => {
    if (!assetsSnapshot || !canSyncAssets) return;
    setSyncingAssets(true);
    setAssetsError(undefined);
    setSyncNotice(undefined);
    try {
      const skillsPayload = assetsSnapshot.skills
        .filter((item) => selectedSkills.has(item.name))
        .map((item) => ({ name: item.name, digest: item.digest }));
      const mcpPayload = assetsSnapshot.mcpServers
        .filter((item) => selectedMcps.has(item.name))
        .map((item) => ({ name: item.name, digest: item.digest }));
      const hooksPayload = assetsSnapshot.hooks
        .filter((item) => selectedHooks.has(item.hookId))
        .map((item) => ({ hookId: item.hookId, digest: item.digest }));

      const origin = buildDaemonOrigin(daemonBaseUrl);
      const response = await fetch(`${origin}/managed/local-assets/sync`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(daemonToken ? { Authorization: `Bearer ${daemonToken}` } : {}),
        },
        body: JSON.stringify({
          workspaceId: assetsSnapshot.workspaceId,
          skillTarget,
          ...(skillTarget === 'workspace' && targetLocalCwd
            ? { targetWorkspaceCwd: targetLocalCwd }
            : {}),
          confirmExecutable: hasExecutableSelection ? confirmExecutable : false,
          skills: skillsPayload,
          mcpServers: mcpPayload,
          hooks: hooksPayload,
        }),
      });
      if (!response.ok) {
        const body = (await response.json().catch(() => ({}))) as {
          message?: string;
          error?: string;
        };
        throw new Error(
          body.message || body.error || `HTTP ${response.status}`,
        );
      }
      const result = (await response.json()) as LocalAssetsSyncResponse;
      const syncedCount =
        result.skills.synced.length +
        result.mcpServers.synced.length +
        result.hooks.synced.length;
      const unchangedCount =
        result.skills.unchanged.length +
        result.mcpServers.unchanged.length +
        result.hooks.unchanged.length;
      const conflictCount = result.skills.conflicts.length;
      await loadAssets();
      setSyncNotice(
        t('managedImport.assets.syncSuccess', {
          synced: syncedCount,
          unchanged: unchangedCount,
          conflicts: conflictCount,
        }),
      );
    } catch (failure) {
      setAssetsError(
        failure instanceof Error ? failure.message : String(failure),
      );
    } finally {
      setSyncingAssets(false);
    }
  };

  const statusLabel = (
    compatible: boolean,
    status: 'not_synced' | 'synced' | 'outdated' | 'conflict',
  ): string => {
    if (!compatible) return t('managedImport.assets.status.incompatible');
    if (status === 'synced') return t('managedImport.assets.status.synced');
    if (status === 'outdated') return t('managedImport.assets.status.outdated');
    if (status === 'conflict') return t('managedImport.assets.status.conflict');
    return t('managedImport.assets.status.notSynced');
  };

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent
          className="sm:max-w-2xl flex flex-col gap-4 overflow-hidden"
          data-testid="managed-local-import-dialog"
        >
          <DialogHeader>
            <DialogTitle>{t('managedImport.dialog.title')}</DialogTitle>
            <DialogDescription>
              {t('managedImport.dialog.description')}
            </DialogDescription>
          </DialogHeader>

          <Tabs
            value={activeTab}
            onValueChange={(value) =>
              setActiveTab(value === 'assets' ? 'assets' : 'workspaces')
            }
            className="flex min-h-0 flex-1 flex-col gap-3"
          >
            <TabsList className="w-fit">
              <TabsTrigger
                value="workspaces"
                data-testid="managed-import-tab-workspaces"
              >
                {t('managedImport.tab.workspaces')}
              </TabsTrigger>
              <TabsTrigger
                value="assets"
                data-testid="managed-import-tab-assets"
              >
                {t('managedImport.tab.assets')}
              </TabsTrigger>
            </TabsList>

            <TabsContent
              value="workspaces"
              className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden"
            >
              {controller.importableWorkspaces.length === 0 ? (
                <p className="text-sm text-muted-foreground py-6 text-center">
                  {t('managedImport.workspaces.empty')}
                </p>
              ) : (
                <>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={
                          batchImporting || unimportedWorkspaces.length === 0
                        }
                        onClick={() =>
                          setSelectedPaths(
                            new Set(
                              unimportedWorkspaces.map((ws) =>
                                normalizeLocalWorkspacePath(ws.cwd),
                              ),
                            ),
                          )
                        }
                      >
                        {t('managedImport.workspaces.selectAll')}
                      </Button>
                      {selectedPaths.size > 0 && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          disabled={batchImporting}
                          onClick={() => setSelectedPaths(new Set())}
                        >
                          {t('managedImport.workspaces.clearSelection')}
                        </Button>
                      )}
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      disabled={batchImporting || selectedPaths.size === 0}
                      onClick={() => void handleBatchImport()}
                      data-testid="managed-import-batch-submit"
                    >
                      <CloudUploadIcon className="mr-1.5 h-4 w-4" />
                      {batchImporting
                        ? t('managedImport.workspaces.importingSelected')
                        : t('managedImport.workspaces.importSelected', {
                            count: selectedPaths.size,
                          })}
                    </Button>
                  </div>

                  <div className="flex-1 overflow-y-auto divide-y divide-border rounded-md border border-border">
                    {controller.importableWorkspaces.map((ws) => {
                      const normalized = normalizeLocalWorkspacePath(ws.cwd);
                      const state = controller.getActionState(ws.cwd);
                      const error = controller.getError(ws.cwd);
                      const name =
                        ws.displayName?.trim() ||
                        stableDisplayNameForLocalPath(ws.cwd);
                      const isImported = state === 'open';
                      const isImporting = state === 'importing';
                      return (
                        <div
                          key={ws.id || normalized}
                          className="flex items-center justify-between gap-3 px-3 py-2.5"
                          data-testid="managed-import-workspace-row"
                          data-workspace-cwd={ws.cwd}
                        >
                          <div className="flex min-w-0 items-start gap-2.5">
                            <input
                              type="checkbox"
                              className="mt-1 h-4 w-4 shrink-0 accent-primary"
                              checked={selectedPaths.has(normalized)}
                              disabled={
                                isImported || isImporting || batchImporting
                              }
                              aria-label={name}
                              onChange={() => toggleWorkspacePath(ws.cwd)}
                            />
                            <div className="min-w-0">
                              <div className="flex items-center gap-1.5">
                                <FolderGit2Icon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                                <span className="truncate text-sm font-medium text-foreground">
                                  {name}
                                </span>
                              </div>
                              <p className="truncate text-xs text-muted-foreground">
                                {ws.cwd}
                              </p>
                              {error && (
                                <p className="mt-0.5 text-xs text-destructive">
                                  {error}
                                </p>
                              )}
                            </div>
                          </div>

                          <div className="flex shrink-0 items-center gap-2">
                            <Badge
                              variant={
                                isImported
                                  ? 'default'
                                  : error
                                    ? 'destructive'
                                    : 'outline'
                              }
                            >
                              {isImported
                                ? t('managedImport.workspaces.status.imported')
                                : isImporting
                                  ? t(
                                      'managedImport.workspaces.status.importing',
                                    )
                                  : error
                                    ? t(
                                        'managedImport.workspaces.status.failed',
                                      )
                                    : t(
                                        'managedImport.workspaces.status.notImported',
                                      )}
                            </Badge>
                            <Button
                              type="button"
                              size="sm"
                              variant={isImported ? 'secondary' : 'outline'}
                              disabled={isImporting || batchImporting}
                              onClick={() => {
                                void controller
                                  .openOrImportWorkspace(ws, { navigate: true })
                                  .then((res) => {
                                    if (res.status !== 'failed') {
                                      onOpenChange(false);
                                    }
                                  });
                              }}
                            >
                              {isImported ? (
                                <>
                                  <ExternalLinkIcon className="mr-1 h-3.5 w-3.5" />
                                  {t('managedImport.workspaces.action.open')}
                                </>
                              ) : (
                                t('managedImport.workspaces.action.import')
                              )}
                            </Button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </>
              )}
            </TabsContent>

            <TabsContent
              value="assets"
              className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden"
            >
              <Alert>
                <AlertDescription className="text-xs">
                  {t('managedImport.assets.isolationNote')}
                </AlertDescription>
              </Alert>

              <div className="flex flex-wrap items-end gap-3">
                <label className="flex min-w-[180px] flex-1 flex-col gap-1 text-xs text-muted-foreground">
                  <span>{t('managedImport.assets.targetWorkspace')}</span>
                  <select
                    className="h-8 rounded-md border border-border bg-background px-2 text-xs text-foreground"
                    value={targetWorkspaceId}
                    onChange={(e) => setTargetWorkspaceId(e.target.value)}
                  >
                    {managedWorkspaces.length === 0 ? (
                      <option value="default">default</option>
                    ) : (
                      managedWorkspaces.map((ws) => {
                        const workerMeta =
                          personalWorkerCatalog.getWorkspaceMeta(
                            ws.workspaceId,
                          );
                        const suffix = workerMeta
                          ? ` · ${formatPersonalWorkerBadgeText(workerMeta, workerCopy)}`
                          : hasWorkerContext
                            ? ` · ${workerCopy.localBadge}`
                            : '';
                        return (
                          <option key={ws.workspaceId} value={ws.workspaceId}>
                            {ws.displayName}
                            {suffix} ({ws.workspaceId})
                          </option>
                        );
                      })
                    )}
                  </select>
                </label>

                <label className="flex min-w-[200px] flex-1 flex-col gap-1 text-xs text-muted-foreground">
                  <span>{t('managedImport.assets.skillDestination')}</span>
                  <select
                    className="h-8 rounded-md border border-border bg-background px-2 text-xs text-foreground"
                    value={skillTarget}
                    onChange={(e) =>
                      setSkillTarget(
                        e.target.value === 'workspace'
                          ? 'workspace'
                          : 'worker-home',
                      )
                    }
                  >
                    <option value="worker-home">
                      {t('managedImport.assets.skillTarget.workerHome')}
                    </option>
                    {controller.importableWorkspaces.length > 0 && (
                      <option value="workspace">
                        {t('managedImport.assets.skillTarget.workspace')}
                      </option>
                    )}
                  </select>
                </label>

                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={assetsLoading}
                  onClick={() => void loadAssets()}
                >
                  <RefreshCwIcon className="mr-1 h-3.5 w-3.5" />
                  {t('managedImport.assets.refresh')}
                </Button>
              </div>

              {skillTarget === 'workspace' &&
                controller.importableWorkspaces.length > 0 && (
                  <select
                    className="h-8 rounded-md border border-border bg-background px-2 text-xs text-foreground"
                    value={targetLocalCwd}
                    onChange={(e) => setTargetLocalCwd(e.target.value)}
                  >
                    {controller.importableWorkspaces.map((ws) => (
                      <option key={ws.cwd} value={ws.cwd}>
                        {ws.displayName ||
                          stableDisplayNameForLocalPath(ws.cwd)}{' '}
                        — {ws.cwd}
                      </option>
                    ))}
                  </select>
                )}

              {assetsError && (
                <Alert variant="destructive">
                  <AlertDescription className="text-xs">
                    {assetsError}
                  </AlertDescription>
                </Alert>
              )}
              {syncNotice && (
                <Alert>
                  <AlertDescription className="text-xs">
                    {syncNotice} {t('managedImport.assets.restartNotice')}
                  </AlertDescription>
                </Alert>
              )}

              <div className="flex-1 overflow-y-auto space-y-3 pr-1">
                {assetsLoading ? (
                  <p className="py-6 text-center text-sm text-muted-foreground">
                    {t('managedImport.assets.loading')}
                  </p>
                ) : assetsUnavailable ? (
                  <p className="py-6 text-center text-sm text-muted-foreground">
                    {t('managedImport.assets.unavailable')}
                  </p>
                ) : assetsSnapshot ? (
                  <>
                    <section className="rounded-md border border-border p-3 space-y-2">
                      <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                        {t('managedImport.assets.section.skills')} (
                        {assetsSnapshot.skills.length})
                      </h4>
                      {assetsSnapshot.skills.length === 0 ? (
                        <p className="text-xs text-muted-foreground">
                          {t('managedImport.assets.emptySection')}
                        </p>
                      ) : (
                        <div className="space-y-1.5">
                          {assetsSnapshot.skills.map((skill) => (
                            <label
                              key={skill.name}
                              className="flex items-start justify-between gap-2 rounded px-2 py-1.5 hover:bg-muted/40"
                            >
                              <div className="flex min-w-0 items-start gap-2">
                                <input
                                  type="checkbox"
                                  className="mt-0.5 h-4 w-4 shrink-0 accent-primary"
                                  disabled={!skill.compatible}
                                  checked={selectedSkills.has(skill.name)}
                                  onChange={() =>
                                    toggleKey(setSelectedSkills, skill.name)
                                  }
                                />
                                <div className="min-w-0">
                                  <div className="text-xs font-medium text-foreground">
                                    {skill.name}
                                  </div>
                                  <div className="truncate text-xs text-muted-foreground">
                                    {skill.error || skill.description}
                                  </div>
                                </div>
                              </div>
                              <Badge
                                variant={syncStatusBadgeVariant(
                                  skill.compatible,
                                  skill.syncStatus,
                                )}
                              >
                                {statusLabel(
                                  skill.compatible,
                                  skill.syncStatus,
                                )}
                              </Badge>
                            </label>
                          ))}
                        </div>
                      )}
                    </section>

                    <section className="rounded-md border border-border p-3 space-y-2">
                      <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                        {t('managedImport.assets.section.mcp')} (
                        {assetsSnapshot.mcpServers.length})
                      </h4>
                      {assetsSnapshot.mcpServers.length === 0 ? (
                        <p className="text-xs text-muted-foreground">
                          {t('managedImport.assets.emptySection')}
                        </p>
                      ) : (
                        <div className="space-y-1.5">
                          {assetsSnapshot.mcpServers.map((mcp) => (
                            <label
                              key={mcp.name}
                              className="flex items-start justify-between gap-2 rounded px-2 py-1.5 hover:bg-muted/40"
                            >
                              <div className="flex min-w-0 items-start gap-2">
                                <input
                                  type="checkbox"
                                  className="mt-0.5 h-4 w-4 shrink-0 accent-primary"
                                  disabled={!mcp.compatible}
                                  checked={selectedMcps.has(mcp.name)}
                                  onChange={() =>
                                    toggleKey(setSelectedMcps, mcp.name)
                                  }
                                />
                                <div className="min-w-0">
                                  <div className="text-xs font-medium text-foreground">
                                    {mcp.name}{' '}
                                    <span className="font-normal text-muted-foreground">
                                      [{mcp.transport}]
                                    </span>
                                  </div>
                                  <div className="truncate text-xs text-muted-foreground">
                                    {mcp.error || mcp.summary}
                                  </div>
                                </div>
                              </div>
                              <Badge
                                variant={syncStatusBadgeVariant(
                                  mcp.compatible,
                                  mcp.syncStatus,
                                )}
                              >
                                {statusLabel(mcp.compatible, mcp.syncStatus)}
                              </Badge>
                            </label>
                          ))}
                        </div>
                      )}
                    </section>

                    <section className="rounded-md border border-border p-3 space-y-2">
                      <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                        {t('managedImport.assets.section.hooks')} (
                        {assetsSnapshot.hooks.length})
                      </h4>
                      {assetsSnapshot.hooks.length === 0 ? (
                        <p className="text-xs text-muted-foreground">
                          {t('managedImport.assets.emptySection')}
                        </p>
                      ) : (
                        <div className="space-y-1.5">
                          {assetsSnapshot.hooks.map((hook) => (
                            <label
                              key={hook.hookId}
                              className="flex items-start justify-between gap-2 rounded px-2 py-1.5 hover:bg-muted/40"
                            >
                              <div className="flex min-w-0 items-start gap-2">
                                <input
                                  type="checkbox"
                                  className="mt-0.5 h-4 w-4 shrink-0 accent-primary"
                                  disabled={!hook.compatible}
                                  checked={selectedHooks.has(hook.hookId)}
                                  onChange={() =>
                                    toggleKey(setSelectedHooks, hook.hookId)
                                  }
                                />
                                <div className="min-w-0">
                                  <div className="text-xs font-medium text-foreground">
                                    {hook.name || hook.hookId}{' '}
                                    <span className="font-normal text-muted-foreground">
                                      [{hook.eventName} · {hook.hookType}]
                                    </span>
                                  </div>
                                  <div className="truncate text-xs text-muted-foreground">
                                    {hook.error || hook.summary}
                                  </div>
                                </div>
                              </div>
                              <Badge
                                variant={syncStatusBadgeVariant(
                                  hook.compatible,
                                  hook.syncStatus,
                                )}
                              >
                                {statusLabel(hook.compatible, hook.syncStatus)}
                              </Badge>
                            </label>
                          ))}
                        </div>
                      )}
                    </section>
                  </>
                ) : null}
              </div>

              {hasExecutableSelection && (
                <label
                  className="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-foreground"
                  data-testid="managed-assets-confirm-executable"
                >
                  <input
                    type="checkbox"
                    className="mt-0.5 h-4 w-4 shrink-0 accent-primary"
                    checked={confirmExecutable}
                    onChange={(e) => setConfirmExecutable(e.target.checked)}
                  />
                  <span className="flex items-start gap-1.5">
                    <ShieldAlertIcon className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600" />
                    <span>
                      {t('managedImport.assets.confirmExecutableLabel')}
                    </span>
                  </span>
                </label>
              )}

              <div className="flex items-center justify-end gap-2">
                <Button
                  type="button"
                  size="sm"
                  disabled={!canSyncAssets}
                  onClick={() => void handleSyncAssets()}
                  data-testid="managed-assets-sync-submit"
                >
                  {syncingAssets
                    ? t('managedImport.assets.syncing')
                    : t('managedImport.assets.syncButton', {
                        count: selectedAssetCount,
                      })}
                </Button>
              </div>
            </TabsContent>
          </Tabs>

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => onOpenChange(false)}
            >
              {t('managedImport.assets.close')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {controller.restorePrompt && (
        <ManagedWorkspaceRestore
          key={
            controller.restorePrompt.match
              ? `match:${controller.restorePrompt.match.localPath}`
              : `removed:${controller.restorePrompt.preferredWorkspaceId ?? 'any'}`
          }
          binding={controller.restorePrompt.binding}
          clientId={controller.clientId}
          match={controller.restorePrompt.match}
          storageRemoved={controller.restorePrompt.storageRemoved}
          preferredWorkspaceId={controller.restorePrompt.preferredWorkspaceId}
          onRestored={controller.restorePrompt.onRestored}
          onClose={controller.restorePrompt.onClose}
        />
      )}
    </>
  );
}

export function useAppManagedWorkspaceImport({
  managedAgentProvider,
  managedWorkspaceCatalog,
  managedProviderKey,
  managedWorkspaceId,
  localWorkspaces,
  onSelectManagedWorkspace,
  pushToast,
  t,
  daemonBaseUrl,
  daemonToken,
}: {
  managedAgentProvider?: ManagedAgentProvider;
  managedWorkspaceCatalog?: {
    providerKey: string;
    workspaces: ManagedAgentWorkspace[];
  };
  managedProviderKey?: string;
  managedWorkspaceId?: string | null;
  localWorkspaces: readonly DaemonWorkspaceCapability[];
  onSelectManagedWorkspace: (workspaceId: string) => void;
  pushToast: (tone: ToastTone, message: string) => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
  daemonBaseUrl?: string;
  daemonToken?: string;
}) {
  const [open, setOpen] = useState(false);
  const catalogLoaded =
    Boolean(managedProviderKey) &&
    managedWorkspaceCatalog?.providerKey === managedProviderKey;
  const managedWorkspaces = catalogLoaded
    ? (managedWorkspaceCatalog?.workspaces ?? [])
    : [];
  const controller = useLocalWorkspaceManagedImport({
    managedAgentProvider,
    managedWorkspaces,
    managedCatalogLoaded: catalogLoaded,
    localWorkspaces,
    onSelectManagedWorkspace,
    onToast: (message, variant) =>
      pushToast(
        variant === 'error'
          ? 'error'
          : variant === 'success'
            ? 'success'
            : 'info',
        message,
      ),
    translate: t,
  });

  const sidebarActions: ManagedWorkspaceImportSidebarActions | undefined =
    useMemo(
      () =>
        controller.enabled
          ? {
              getMenuAction: (ws) => {
                const state = controller.getActionState(ws.cwd);
                return state
                  ? {
                      openInManaged: () =>
                        void controller.openOrImportWorkspace(ws),
                      openInManagedState: state,
                    }
                  : undefined;
              },
              onOpenDialog: () => setOpen(true),
            }
          : undefined,
      [controller],
    );

  const dialog = controller.enabled ? (
    <LocalWorkspaceManagedImportDialog
      open={open}
      onOpenChange={setOpen}
      controller={controller}
      managedWorkspaces={managedWorkspaces}
      selectedManagedWorkspaceId={managedWorkspaceId}
      daemonBaseUrl={daemonBaseUrl}
      daemonToken={daemonToken}
    />
  ) : null;

  return { sidebarActions, dialog };
}
