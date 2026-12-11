/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  DaemonHookEntry,
  DaemonHooksStateUpdateRequest,
  DaemonWorkspaceHooksStatus,
} from '@qwen-code/sdk/daemon';
import {
  useWorkspace,
  useWorkspaceEventSignals,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import { Alert, AlertDescription } from '../ui/alert';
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
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Spinner } from '../ui/spinner';
import { Switch } from '../ui/switch';

function describeHookConfig(config: DaemonHookEntry['config']): string {
  if ('command' in config && typeof config.command === 'string') {
    return config.commandText ?? config.command;
  }
  if ('url' in config && typeof config.url === 'string') {
    return config.url;
  }
  if ('prompt' in config && typeof config.prompt === 'string') {
    return config.prompt;
  }
  return config.name || config.description || config.type;
}

type HooksFilter = 'all' | 'broken' | 'disabled' | 'user' | 'project';

const FILTERS: readonly HooksFilter[] = [
  'all',
  'broken',
  'disabled',
  'user',
  'project',
];

function matchesFilter(hook: DaemonHookEntry, filter: HooksFilter): boolean {
  switch (filter) {
    case 'broken':
      return hook.health?.status === 'broken';
    case 'disabled':
      return !hook.enabled;
    case 'user':
      return hook.source === 'user';
    case 'project':
      return hook.source === 'project';
    default:
      return true;
  }
}

/** Settings scope a hook's disable/enable/delete write targets. */
function hookWriteScope(hook: DaemonHookEntry): 'user' | 'workspace' {
  return hook.source === 'user' ? 'user' : 'workspace';
}

function healthLabelKey(hook: DaemonHookEntry): string {
  const health = hook.health;
  if (!health) return 'workspaceHooks.healthOk';
  if (health.code) return `workspaceHooks.health.${health.code}`;
  return health.status === 'broken'
    ? 'workspaceHooks.healthBroken'
    : health.status === 'warning'
      ? 'workspaceHooks.healthWarning'
      : 'workspaceHooks.healthOk';
}

export interface WorkspaceHooksDialogProps {
  workspaceCwd: string;
  /** Highlight the card matching this hook when opened from statistics. */
  focusHook?: { name?: string; eventName?: string };
}

export function WorkspaceHooksDialog({
  workspaceCwd,
  focusHook,
}: WorkspaceHooksDialogProps) {
  const { t } = useI18n();
  const workspace = useWorkspace();
  const signals = useWorkspaceEventSignals();
  const [status, setStatus] = useState<DaemonWorkspaceHooksStatus>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [decisionBusy, setDecisionBusy] = useState(false);
  const [decisionError, setDecisionError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState(false);
  const [filter, setFilter] = useState<HooksFilter>('all');
  const [deleteTarget, setDeleteTarget] = useState<DaemonHookEntry | null>(
    null,
  );
  const requestIdRef = useRef(0);

  const load = useCallback(async () => {
    const requestId = ++requestIdRef.current;
    setLoading(true);
    setError(null);
    try {
      const next = await workspace.client
        .workspaceByCwd(workspaceCwd)
        .workspaceHooks();
      if (requestId === requestIdRef.current) {
        setStatus(next);
      }
    } catch (err) {
      if (requestId === requestIdRef.current) {
        setStatus(undefined);
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (requestId === requestIdRef.current) {
        setLoading(false);
      }
    }
  }, [workspace.client, workspaceCwd]);

  useEffect(() => {
    void load();
  }, [load, signals?.settingsVersion]);

  const decide = useCallback(
    async (decision: 'approve' | 'reject') => {
      if (decisionBusy) return;
      setDecisionBusy(true);
      setDecisionError(false);
      try {
        await workspace.client
          .workspaceByCwd(workspaceCwd)
          .approveWorkspaceHooks(decision, status?.pendingApprovalHash);
      } catch {
        setDecisionError(true);
      } finally {
        await load();
        setDecisionBusy(false);
      }
    },
    [
      decisionBusy,
      load,
      status?.pendingApprovalHash,
      workspace.client,
      workspaceCwd,
    ],
  );

  // User-scope writes go through the primary surface (the qualified surface
  // refuses global settings by design); workspace-scope writes stay on the
  // dialog workspace's qualified surface.
  const writeState = useCallback(
    async (req: DaemonHooksStateUpdateRequest) => {
      const client = workspace.client;
      if (req.scope === 'user') {
        await client.updateWorkspaceHooksState(req);
      } else {
        await client
          .workspaceByCwd(workspaceCwd)
          .updateWorkspaceHooksState(req);
      }
    },
    [workspace.client, workspaceCwd],
  );

  const runAction = useCallback(
    async (action: () => Promise<void>) => {
      if (busy) return;
      setBusy(true);
      setActionError(false);
      try {
        await action();
      } catch {
        setActionError(true);
      } finally {
        await load();
        setBusy(false);
      }
    },
    [busy, load],
  );

  const hooks = useMemo(() => status?.hooks ?? [], [status]);
  const brokenHooks = useMemo(
    () => hooks.filter((hook) => hook.health?.status === 'broken'),
    [hooks],
  );
  // The persistent disable list addresses settings hooks only; ephemeral
  // session entries honor their own switch, so a settings write could never
  // disable them (hooks-core registry exempts agent-scope entries).
  const brokenSettingsHooks = useMemo(
    () => brokenHooks.filter((hook) => hook.source !== 'session'),
    [brokenHooks],
  );
  const visibleHooks = useMemo(
    () => hooks.filter((hook) => matchesFilter(hook, filter)),
    [hooks, filter],
  );

  // The master switch writes the scope that supplies the effective value;
  // with no value set it defaults to user (global). A system-scope value is
  // overridden from the workspace scope, the highest-priority writable one.
  const masterScope: 'user' | 'workspace' =
    status?.allHooksDisabledScope === 'user'
      ? 'user'
      : status?.allHooksDisabledScope === 'workspace' ||
          status?.allHooksDisabledScope === 'system'
        ? 'workspace'
        : 'user';

  const focusIndex = useMemo(() => {
    if (!focusHook) return -1;
    return visibleHooks.findIndex((hook) => {
      const config = hook.config as { name?: string };
      const nameMatches =
        focusHook.name === undefined || config.name === focusHook.name;
      const eventMatches =
        focusHook.eventName === undefined ||
        hook.eventName === focusHook.eventName;
      return nameMatches && eventMatches;
    });
  }, [focusHook, visibleHooks]);

  useEffect(() => {
    if (focusIndex < 0) return;
    document
      .querySelector('[data-hook-focus="true"]')
      ?.scrollIntoView({ block: 'nearest' });
  }, [focusIndex]);

  if (loading && !status) {
    return (
      <div className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
        <Spinner />
        <span>{t('workspaceHooks.loading')}</span>
      </div>
    );
  }

  if (error) {
    return (
      <Alert variant="destructive">
        <AlertDescription>{error}</AlertDescription>
      </Alert>
    );
  }

  const pendingLines = status?.pendingApprovalHooks ?? [];
  const allDisabled = status?.allHooksDisabled === true;

  const disableAllBroken = () =>
    runAction(async () => {
      const userKeys = brokenSettingsHooks
        .filter((hook) => hook.source === 'user' && hook.hookKey)
        .map((hook) => hook.hookKey!);
      const workspaceKeys = brokenSettingsHooks
        .filter((hook) => hook.source !== 'user' && hook.hookKey)
        .map((hook) => hook.hookKey!);
      if (userKeys.length > 0) {
        await writeState({ scope: 'user', disable: userKeys });
      }
      if (workspaceKeys.length > 0) {
        await writeState({ scope: 'workspace', disable: workspaceKeys });
      }
    });

  const confirmDelete = () => {
    const target = deleteTarget;
    setDeleteTarget(null);
    if (!target?.hookKey) return;
    void runAction(async () => {
      const req = {
        scope: hookWriteScope(target),
        hookKey: target.hookKey!,
        eventName: target.eventName,
      };
      const client = workspace.client;
      if (req.scope === 'user') {
        await client.deleteWorkspaceHook(req);
      } else {
        await client.workspaceByCwd(workspaceCwd).deleteWorkspaceHook(req);
      }
    });
  };

  return (
    <div className="flex flex-col gap-4 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <span className="truncate font-mono" title={workspaceCwd}>
          {workspaceCwd}
        </span>
        {status?.disabled ? (
          <Badge variant="outline">{t('workspaceHooks.disabled')}</Badge>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border p-3">
        <div className="flex flex-col gap-0.5">
          <label
            htmlFor="workspace-hooks-master-switch"
            className="font-medium text-foreground"
          >
            {t('workspaceHooks.allDisabled')}
          </label>
          <span className="text-xs text-muted-foreground">
            {t('workspaceHooks.masterScope', {
              scope: t(
                masterScope === 'user'
                  ? 'hooks.source.user'
                  : 'hooks.source.project',
              ),
            })}
          </span>
        </div>
        <Switch
          id="workspace-hooks-master-switch"
          checked={allDisabled}
          disabled={busy || !status}
          aria-label={t('workspaceHooks.allDisabled')}
          onCheckedChange={(next) =>
            void runAction(() =>
              writeState({ scope: masterScope, disableAllHooks: next }),
            )
          }
        />
      </div>

      {brokenHooks.length > 0 && !allDisabled ? (
        <Alert
          variant="destructive"
          data-testid="workspace-hooks-broken-banner"
        >
          <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
            <span>
              {t('workspaceHooks.brokenBanner', { count: brokenHooks.length })}
            </span>
            {brokenSettingsHooks.length > 0 ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busy}
                title={t('workspaceHooks.bulkScopeNote')}
                onClick={() => void disableAllBroken()}
              >
                {t('workspaceHooks.disableAllBroken')}
              </Button>
            ) : null}
          </AlertDescription>
          {brokenSettingsHooks.length > 0 ? (
            <AlertDescription className="text-xs">
              {t('workspaceHooks.bulkScopeNote')}
            </AlertDescription>
          ) : null}
        </Alert>
      ) : null}

      {actionError ? (
        <Alert variant="destructive">
          <AlertDescription>
            {t('workspaceHooks.actionFailed')}
          </AlertDescription>
        </Alert>
      ) : null}

      {status?.pendingApproval ? (
        <div
          className="flex flex-col gap-3 rounded-md border border-border bg-muted/30 p-3"
          data-testid="workspace-hooks-pending-approval"
        >
          <div className="font-medium text-foreground">
            {t('hooksApproval.title')}
          </div>
          {pendingLines.length > 0 ? (
            <pre className="overflow-x-auto rounded bg-background p-2 font-mono text-xs">
              {pendingLines.join('\n')}
            </pre>
          ) : null}
          <p className="text-xs text-muted-foreground">
            {t('hooksApproval.scopeNote')}
          </p>
          {decisionError ? (
            <p className="text-xs text-destructive">
              {t('hooksApproval.failed')}
            </p>
          ) : null}
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={decisionBusy}
              onClick={() => void decide('reject')}
            >
              {t('hooksApproval.reject')}
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={decisionBusy}
              onClick={() => void decide('approve')}
            >
              {t('hooksApproval.approve')}
            </Button>
          </div>
        </div>
      ) : null}

      <div className="flex flex-wrap items-center gap-1.5" role="group">
        {FILTERS.map((value) => (
          <Button
            key={value}
            type="button"
            size="sm"
            variant={filter === value ? 'secondary' : 'outline'}
            aria-pressed={filter === value}
            onClick={() => setFilter(value)}
          >
            {t(`workspaceHooks.filter.${value}`)}
          </Button>
        ))}
      </div>

      {hooks.length === 0 ? (
        <p className="py-4 text-center text-muted-foreground">
          {t('workspaceHooks.empty')}
        </p>
      ) : visibleHooks.length === 0 ? (
        <p className="py-4 text-center text-muted-foreground">
          {t('workspaceHooks.emptyFiltered')}
        </p>
      ) : (
        <div className="flex flex-col gap-2">
          {visibleHooks.map((hook, index) => {
            const deletable =
              (hook.source === 'user' || hook.source === 'project') &&
              !!hook.hookKey;
            const focused = index === focusIndex;
            return (
              <div
                key={
                  hook.hookKey ?? `${hook.eventName}-${hook.hookId ?? index}`
                }
                data-hook-focus={focused ? 'true' : undefined}
                className={`flex flex-col gap-1 rounded-md border border-border p-3${
                  focused ? ' ring-2 ring-ring' : ''
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-foreground">
                      {hook.eventName}
                    </span>
                    {hook.matcher ? (
                      <Badge variant="secondary" className="font-mono text-xs">
                        {hook.matcher}
                      </Badge>
                    ) : null}
                    <Badge variant="outline" className="text-xs">
                      {t(`hooks.source.${hook.source}`)}
                    </Badge>
                    {hook.health ? (
                      <Badge
                        variant={
                          hook.health.status === 'broken'
                            ? 'destructive'
                            : 'outline'
                        }
                        className="text-xs"
                        title={hook.health.message}
                      >
                        {t(healthLabelKey(hook))}
                      </Badge>
                    ) : null}
                    <Badge
                      variant={hook.enabled ? 'secondary' : 'outline'}
                      className="text-xs"
                    >
                      {hook.enabled
                        ? t('workspaceHooks.enabled')
                        : hook.disabledReason === 'disabled_by_key'
                          ? t('workspaceHooks.disabledByKey')
                          : (hook.disabledReason ??
                            t('workspaceHooks.disabled'))}
                    </Badge>
                  </div>
                  <div className="flex items-center gap-2">
                    {hook.source !== 'session' ? (
                      <Switch
                        size="sm"
                        checked={hook.enabled}
                        disabled={busy || !hook.hookKey}
                        aria-label={t(
                          hook.enabled
                            ? 'workspaceHooks.disable'
                            : 'workspaceHooks.enable',
                        )}
                        title={t('workspaceHooks.reinjectNote')}
                        onCheckedChange={(next) =>
                          void runAction(() =>
                            writeState({
                              scope: hookWriteScope(hook),
                              ...(next
                                ? { enable: [hook.hookKey!] }
                                : { disable: [hook.hookKey!] }),
                            }),
                          )
                        }
                      />
                    ) : null}
                    {deletable ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={busy}
                        aria-label={t('workspaceHooks.delete')}
                        onClick={() => setDeleteTarget(hook)}
                      >
                        {t('workspaceHooks.delete')}
                      </Button>
                    ) : null}
                  </div>
                </div>
                <div className="truncate font-mono text-xs text-muted-foreground">
                  {describeHookConfig(hook.config)}
                </div>
              </div>
            );
          })}
        </div>
      )}

      <AlertDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null);
        }}
      >
        <AlertDialogContent size="sm">
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t('workspaceHooks.deleteTitle')}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t('workspaceHooks.deleteDescription', {
                file:
                  deleteTarget?.source === 'user'
                    ? '~/.qwen/settings.json'
                    : '.qwen/settings.json',
              })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>
              {t('workspaceHooks.deleteCancel')}
            </AlertDialogCancel>
            <AlertDialogAction disabled={busy} onClick={confirmDelete}>
              {t('workspaceHooks.deleteConfirm')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
