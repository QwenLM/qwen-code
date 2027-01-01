/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import type {
  DaemonHookEntry,
  DaemonHooksStateUpdateRequest,
  DaemonWorkspaceHooksStatus,
} from '@qwen-code/sdk/daemon';
import {
  useConnection,
  useWorkspace,
  useWorkspaceEventSignals,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import type { HookManageDialogProps } from '../messages/hook-manage-dialog';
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

const LEGACY_TIMEOUT_WARNINGS_KEY = 'qwen-web-shell-legacy-timeout-warnings';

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

/**
 * Settings scope a hook's disable/enable/delete write targets.
 * Matches core HookRegistry scope isolation: workspace `hooks.disabled` only
 * applies to project hooks; user, extension and system hooks write to user scope.
 */
function hookWriteScope(hook: DaemonHookEntry): 'user' | 'workspace' {
  return hook.source === 'project' ? 'workspace' : 'user';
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

export type WorkspaceHooksDialogProps = HookManageDialogProps;

function writable(scope: string): scope is 'user' | 'workspace' {
  return scope === 'user' || scope === 'workspace';
}

function isKeyDisabledReason(reason?: string): boolean {
  return reason === 'disabled_by_key' || reason === 'settingsDisabled';
}

function canToggle(hook: DaemonHookEntry) {
  if (hook.source === 'session' || hook.ambiguous || !hook.hookKey)
    return false;
  if (hook.disabledReason === 'autoMuted') return true;
  if (hook.enabled) return !hook.disabledScopes?.length;
  return (
    isKeyDisabledReason(hook.disabledReason) &&
    !!hook.disabledScopes?.length &&
    hook.disabledScopes.every(writable)
  );
}

function focusedHook(
  hooks: DaemonHookEntry[],
  focus: HookManageDialogProps['focusHook'],
) {
  if (!focus) return undefined;
  // Lifecycle ordinals refer to the execution plan, not the settings list.
  // Only highlight a unique match, never guess among unnamed siblings.
  const matches = hooks.filter((hook) => {
    if (focus.eventName && focus.eventName !== hook.eventName) return false;
    if (
      focus.source &&
      focus.source !== 'unknown' &&
      focus.source !== hook.source
    )
      return false;
    if (focus.hookType && focus.hookType !== hook.config.type) return false;
    const name = hook.config.name
      ?.replace(/\p{Cc}/gu, '')
      .trim()
      .slice(0, 80);
    return (
      !focus.name ||
      (name
        ? name === focus.name
        : focus.name.match(/^(.+) #\d+$/)?.[1] === hook.config.type)
    );
  });
  return matches.length === 1 ? matches[0] : undefined;
}

export function WorkspaceHooksDialog({
  workspaceCwd,
  focusHook,
}: WorkspaceHooksDialogProps) {
  const { t } = useI18n();
  const workspace = useWorkspace();
  const connection = useConnection();
  const signals = useWorkspaceEventSignals();
  const workspaceEntry = workspace.capabilities?.workspaces?.find(
    (entry) => entry.cwd === workspaceCwd,
  );
  const useRuntimeEvents =
    Boolean(signals) &&
    connection.status === 'connected' &&
    connection.sessionId !== undefined &&
    workspaceCwd === connection.workspaceCwd;
  const [status, setStatus] = useState<DaemonWorkspaceHooksStatus>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [decisionBusy, setDecisionBusy] = useState(false);
  const [decisionError, setDecisionError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string>();
  const [reloadIncomplete, setReloadIncomplete] = useState(false);
  const [restartRequired, setRestartRequired] = useState(false);
  const busyRef = useRef(false);
  const activeWorkspaceCwdRef = useRef(workspaceCwd);
  activeWorkspaceCwdRef.current = workspaceCwd;
  const prevWorkspaceCwdRef = useRef(workspaceCwd);
  const focusedCard = useRef<HTMLDivElement>(null);
  const [filter, setFilter] = useState<HooksFilter>('all');
  const timeoutWarningsId = useId();
  const [showLegacyTimeoutWarnings, setShowLegacyTimeoutWarnings] = useState(
    () => {
      try {
        return (
          window.localStorage.getItem(LEGACY_TIMEOUT_WARNINGS_KEY) !== 'false'
        );
      } catch {
        return true;
      }
    },
  );
  const [deleteTarget, setDeleteTarget] = useState<DaemonHookEntry | null>(
    null,
  );
  const requestIdRef = useRef(0);
  const writing = busy || decisionBusy;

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
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (requestId === requestIdRef.current) {
        setLoading(false);
      }
    }
  }, [workspace.client, workspaceCwd]);

  useEffect(() => {
    if (prevWorkspaceCwdRef.current === workspaceCwd) return;
    prevWorkspaceCwdRef.current = workspaceCwd;
    setStatus(undefined);
    setFilter('all');
    setDeleteTarget(null);
    setActionError(undefined);
    setReloadIncomplete(false);
    setRestartRequired(false);
    setDecisionError(false);
    setError(null);
  }, [workspaceCwd]);

  useEffect(() => {
    if (useRuntimeEvents) {
      void load();
      return;
    }
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = async () => {
      await load();
      if (!cancelled) timer = setTimeout(() => void refresh(), 5000);
    };
    void refresh();
    return () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [load, useRuntimeEvents, signals?.settingsVersion]);

  // A selected-runtime subscription remains session-bound. Do not borrow the
  // active session id to subscribe on another workspace's transcript stream;
  // the read-only poll above is the compatible management-view fallback for
  // views whose workspace differs from the provider's active session.
  // Standalone and Live contexts have no product workspace binding.

  const decide = useCallback(
    async (decision: 'approve' | 'reject') => {
      if (busyRef.current) return;
      const targetCwd = workspaceCwd;
      busyRef.current = true;
      setDecisionBusy(true);
      setDecisionError(false);
      try {
        await workspace.client
          .workspaceByCwd(targetCwd)
          .approveWorkspaceHooks(decision, status?.pendingApprovalHash);
      } catch {
        if (activeWorkspaceCwdRef.current === targetCwd) {
          setDecisionError(true);
        }
      } finally {
        try {
          if (activeWorkspaceCwdRef.current === targetCwd) {
            await load();
          }
        } finally {
          busyRef.current = false;
          setDecisionBusy(false);
        }
      }
    },
    [load, status?.pendingApprovalHash, workspace.client, workspaceCwd],
  );

  // User-scope writes go through the primary surface (the qualified surface
  // refuses global settings by design); workspace-scope writes stay on the
  // dialog workspace's qualified surface.
  const environmentWorkspace =
    workspaceEntry?.primary === false ? workspaceCwd : undefined;

  const writeState = useCallback(
    async (req: DaemonHooksStateUpdateRequest) => {
      const client = workspace.client;
      if (req.scope === 'user') {
        const needsEnv =
          Boolean(environmentWorkspace) &&
          (Boolean(req.disable?.length) || Boolean(req.enable?.length));
        return client.updateWorkspaceHooksState(
          needsEnv ? { ...req, environmentWorkspace } : req,
        );
      }
      return client.workspaceByCwd(workspaceCwd).updateWorkspaceHooksState(req);
    },
    [environmentWorkspace, workspace.client, workspaceCwd],
  );

  const runAction = useCallback(
    async (
      action: (
        write: (req: DaemonHooksStateUpdateRequest) => Promise<void>,
        observeReload: (res?: {
          reloaded?: boolean;
          requiresRestart?: boolean;
        }) => void,
      ) => Promise<void>,
    ) => {
      if (busyRef.current) return;
      const targetCwd = workspaceCwd;
      const wasInitialized = status?.initialized === true;
      busyRef.current = true;
      setBusy(true);
      setActionError(undefined);
      setReloadIncomplete(false);
      setRestartRequired(false);
      let saved = false;
      let partialReload = false;
      let needsRestart = false;
      const observeReload = (res?: {
        reloaded?: boolean;
        requiresRestart?: boolean;
      }) => {
        if (res?.requiresRestart) {
          needsRestart = true;
        } else if (wasInitialized && res?.reloaded === false) {
          partialReload = true;
        }
      };
      try {
        await action(async (req) => {
          const res = await writeState(req);
          saved = true;
          observeReload(res);
        }, observeReload);
        if (activeWorkspaceCwdRef.current === targetCwd) {
          if (needsRestart) setRestartRequired(true);
          else if (partialReload) setReloadIncomplete(true);
        }
      } catch {
        if (activeWorkspaceCwdRef.current === targetCwd) {
          setActionError(
            saved
              ? 'workspaceHooks.partialSave'
              : 'workspaceHooks.actionFailed',
          );
        }
      } finally {
        try {
          if (activeWorkspaceCwdRef.current === targetCwd) {
            await load();
          }
        } finally {
          busyRef.current = false;
          setBusy(false);
        }
      }
    },
    [load, status?.initialized, workspaceCwd, writeState],
  );

  const hooks = useMemo(() => status?.hooks ?? [], [status]);
  const writesAvailable = status?.writable === true;
  const workspaceTrusted =
    workspaceEntry !== undefined
      ? workspaceEntry.trusted !== false
      : !hooks.some(
          (hook) =>
            hook.source === 'project' && hook.disabledReason === 'untrusted',
        );
  const scopeWritable = useCallback(
    (scope: 'user' | 'workspace') =>
      writesAvailable && (scope === 'user' || workspaceTrusted),
    [writesAvailable, workspaceTrusted],
  );
  const canToggleHere = useCallback(
    (hook: DaemonHookEntry) =>
      canToggle(hook) &&
      (hook.disabledReason === 'autoMuted' || hook.enabled
        ? scopeWritable(hookWriteScope(hook))
        : (hook.disabledScopes ?? []).every(
            (scope) => writable(scope) && scopeWritable(scope),
          )),
    [scopeWritable],
  );
  const brokenHooks = useMemo(
    () => hooks.filter((hook) => hook.health?.status === 'broken'),
    [hooks],
  );
  // The persistent disable list addresses settings hooks only; ephemeral
  // session entries honor their own switch, so a settings write could never
  // disable them (hooks-core registry exempts agent-scope entries).
  const brokenSettingsHooks = useMemo(
    () => brokenHooks.filter((hook) => hook.enabled && canToggleHere(hook)),
    [brokenHooks, canToggleHere],
  );
  const visibleHooks = useMemo(
    () => hooks.filter((hook) => matchesFilter(hook, filter)),
    [hooks, filter],
  );

  const effectiveScope = status?.allHooksDisabledScope ?? 'user';
  const masterScope =
    effectiveScope === 'systemDefaults'
      ? workspaceTrusted
        ? 'workspace'
        : 'user'
      : effectiveScope;

  const focusIndex = useMemo(() => {
    const target = focusedHook(hooks, focusHook);
    return target ? visibleHooks.indexOf(target) : -1;
  }, [focusHook, hooks, visibleHooks]);

  useEffect(() => {
    focusedCard.current?.scrollIntoView({ block: 'nearest' });
  }, [focusIndex]);

  if (loading && !status) {
    return (
      <div className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
        <Spinner />
        <span>{t('workspaceHooks.loading')}</span>
      </div>
    );
  }

  if (error && !status) {
    return (
      <Alert variant="destructive">
        <AlertDescription>{error}</AlertDescription>
      </Alert>
    );
  }

  const pendingLines = status?.pendingApprovalHooks ?? [];
  const allDisabled = status?.allHooksDisabled === true;

  const disableAllBroken = () =>
    runAction(async (write) => {
      const userKeys = brokenSettingsHooks
        .filter((hook) => hookWriteScope(hook) === 'user' && hook.hookKey)
        .map((hook) => hook.hookKey!);
      const workspaceKeys = brokenSettingsHooks
        .filter((hook) => hookWriteScope(hook) === 'workspace' && hook.hookKey)
        .map((hook) => hook.hookKey!);
      if (userKeys.length > 0) {
        await write({ scope: 'user', disable: userKeys });
      }
      if (workspaceKeys.length > 0) {
        await write({ scope: 'workspace', disable: workspaceKeys });
      }
    });

  const confirmDelete = () => {
    if (busyRef.current) return;
    const target = deleteTarget;
    setDeleteTarget(null);
    if (!target?.hookKey) return;
    void runAction(async (_write, observeReload) => {
      const req = {
        scope: hookWriteScope(target),
        hookKey: target.hookKey!,
        eventName: target.eventName,
        ...(hookWriteScope(target) === 'user' && environmentWorkspace
          ? { environmentWorkspace }
          : {}),
      };
      const client = workspace.client;
      const res =
        req.scope === 'user'
          ? await client.deleteWorkspaceHook(req)
          : await client.workspaceByCwd(workspaceCwd).deleteWorkspaceHook(req);
      observeReload(res);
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
            {masterScope === 'system'
              ? t('workspaceHooks.systemLocked')
              : t('workspaceHooks.masterScope', {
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
          disabled={
            writing ||
            !status ||
            masterScope === 'system' ||
            !scopeWritable(masterScope)
          }
          aria-label={t('workspaceHooks.allDisabled')}
          onCheckedChange={(next) =>
            masterScope !== 'system' &&
            scopeWritable(masterScope) &&
            void runAction((write) =>
              write({ scope: masterScope, disableAllHooks: next }),
            )
          }
        />
      </div>

      {!writesAvailable ? (
        <Alert data-testid="workspace-hooks-readonly-notice">
          <AlertDescription>
            {t('workspaceHooks.writesUnavailable')}
          </AlertDescription>
        </Alert>
      ) : !workspaceTrusted ? (
        <Alert data-testid="workspace-hooks-untrusted-notice">
          <AlertDescription>
            {t('workspaceHooks.untrustedWriteNote')}
          </AlertDescription>
        </Alert>
      ) : null}

      {restartRequired ? (
        <Alert data-testid="workspace-hooks-restart-required">
          <AlertDescription>{t('workspaceHooks.restartNote')}</AlertDescription>
        </Alert>
      ) : reloadIncomplete ? (
        <Alert data-testid="workspace-hooks-reload-incomplete">
          <AlertDescription>
            {t('workspaceHooks.reloadIncomplete')}
          </AlertDescription>
        </Alert>
      ) : null}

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
                disabled={writing}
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
          <AlertDescription>{t(actionError)}</AlertDescription>
        </Alert>
      ) : null}

      {error ? (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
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
              disabled={writing}
              onClick={() => void decide('reject')}
            >
              {t('hooksApproval.reject')}
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={writing}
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
            {t(
              value === 'user' || value === 'project'
                ? `hooks.source.${value}`
                : `workspaceHooks.filter.${value}`,
            )}
          </Button>
        ))}
      </div>

      {hooks.some((hook) => hook.health?.code === 'legacy_ms_timeout') ? (
        <div className="flex items-center gap-2 text-muted-foreground">
          <Switch
            id={timeoutWarningsId}
            checked={showLegacyTimeoutWarnings}
            onCheckedChange={(next) => {
              setShowLegacyTimeoutWarnings(next);
              try {
                window.localStorage.setItem(
                  LEGACY_TIMEOUT_WARNINGS_KEY,
                  String(next),
                );
              } catch {
                // Keep the current dialog preference when storage is blocked.
              }
            }}
          />
          <label htmlFor={timeoutWarningsId}>
            {t('workspaceHooks.showLegacyTimeoutWarnings')}
          </label>
        </div>
      ) : null}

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
              !hook.ambiguous &&
              (hook.source === 'user' || hook.source === 'project') &&
              !!hook.hookKey &&
              scopeWritable(hook.source === 'user' ? 'user' : 'workspace');
            const reason = `workspaceHooks.reason.${hook.disabledReason}`;
            const reasonLabel = t(reason);
            const locked = hook.disabledScopes?.some(
              (scope) => !writable(scope),
            );
            const focused = index === focusIndex;
            return (
              <div
                key={`${hook.source}:${hook.hookKey ?? hook.hookId ?? hook.eventName}:${index}`}
                ref={focused ? focusedCard : undefined}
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
                    {hook.health &&
                    (showLegacyTimeoutWarnings ||
                      hook.health.code !== 'legacy_ms_timeout') ? (
                      <Badge
                        variant={
                          hook.health.status === 'broken'
                            ? 'destructive'
                            : 'outline'
                        }
                        className="text-xs"
                        title={t(healthLabelKey(hook))}
                      >
                        {t(healthLabelKey(hook))}
                      </Badge>
                    ) : null}
                    <Badge
                      variant={hook.enabled ? 'secondary' : 'outline'}
                      className="text-xs"
                      title={
                        hook.disabledReason === 'autoMuted'
                          ? hook.muteMessage
                          : undefined
                      }
                    >
                      {hook.enabled
                        ? t('workspaceHooks.enabled')
                        : isKeyDisabledReason(hook.disabledReason)
                          ? t('workspaceHooks.disabledByKey')
                          : reasonLabel === reason
                            ? t('workspaceHooks.disabled')
                            : reasonLabel}
                    </Badge>
                    {hook.ambiguous
                      ? t('workspaceHooks.ambiguous')
                      : locked
                        ? t('workspaceHooks.systemLocked')
                        : null}
                  </div>
                  <div className="flex items-center gap-2">
                    {hook.source !== 'session' &&
                    (hook.enabled ||
                      isKeyDisabledReason(hook.disabledReason) ||
                      hook.disabledReason === 'autoMuted') ? (
                      <Switch
                        size="sm"
                        checked={hook.enabled}
                        disabled={writing || !canToggleHere(hook)}
                        aria-label={t(
                          hook.enabled
                            ? 'workspaceHooks.disable'
                            : 'workspaceHooks.enable',
                        )}
                        title={t('workspaceHooks.reinjectNote')}
                        onCheckedChange={(next) =>
                          void runAction(async (write) => {
                            if (!next || hook.disabledReason === 'autoMuted')
                              return write({
                                scope: hookWriteScope(hook),
                                disable: [hook.hookKey!],
                              });
                            for (const scope of hook.disabledScopes ?? []) {
                              if (writable(scope))
                                await write({
                                  scope,
                                  enable: [hook.hookKey!],
                                });
                            }
                          })
                        }
                      />
                    ) : null}
                    {deletable ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={writing}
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
                scope: t(
                  deleteTarget?.source === 'user'
                    ? 'hooks.source.user'
                    : 'hooks.source.project',
                ),
              })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={writing}>
              {t('workspaceHooks.deleteCancel')}
            </AlertDialogCancel>
            <AlertDialogAction disabled={writing} onClick={confirmDelete}>
              {t('workspaceHooks.deleteConfirm')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
