/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as React from 'react';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
} from 'react';
import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Plus,
  RefreshCw,
  RotateCw,
  Trash2,
} from 'lucide-react';
import {
  SCHEDULED_TASK_WEBHOOK_MAX_CONDITIONS,
  SCHEDULED_TASK_WEBHOOK_MAX_DELIVERIES,
  SCHEDULED_TASK_WEBHOOK_OPERATORS,
  buildScheduledTaskWebhookPath,
  type DaemonScheduledTaskWebhookAuthMode,
  type DaemonScheduledTaskWebhookConfig,
  type DaemonScheduledTaskWebhookDelivery,
  type DaemonScheduledTaskWebhookDeliveryStatus,
  type DaemonScheduledTaskWebhookFilter,
  type DaemonScheduledTaskWebhookFilterMode,
  type DaemonScheduledTaskWebhookPayloadCondition,
  type DaemonScheduledTaskWebhookPayloadOperator,
} from '@qwen-code/sdk/daemon';
import type {
  DaemonScheduledTask,
  DaemonWorkspaceActions,
} from '../../daemon/workspace/types.js';
import { useI18n } from '../../i18n.js';
import { Badge } from '../ui/badge.js';
import { Button } from '../ui/button.js';
import { Input } from '../ui/input.js';
import { Switch } from '../ui/switch.js';
import { DialogShell } from './DialogShell.js';

interface ConditionDraft {
  id: string;
  path: string;
  operator: DaemonScheduledTaskWebhookPayloadOperator;
  value: string;
}

export interface ScheduledTaskWebhookDialogProps {
  task: DaemonScheduledTask;
  baseUrl: string;
  actions: Pick<
    DaemonWorkspaceActions,
    | 'getScheduledTaskWebhook'
    | 'upsertScheduledTaskWebhook'
    | 'rotateScheduledTaskWebhookSecret'
    | 'deleteScheduledTaskWebhook'
    | 'listScheduledTaskWebhookDeliveries'
  >;
  onClose: () => void;
  onChanged: () => void;
  onOpenSession?: (sessionId: string) => void;
  modalRestoreFocusRef?: React.RefObject<HTMLElement | null>;
}

interface WebhookCopyButtonProps
  extends Omit<ComponentPropsWithoutRef<typeof Button>, 'onClick'> {
  value: string;
  idleLabel: string;
  copiedLabel: string;
  failedLabel: string;
}

export const WebhookCopyButton = React.forwardRef<
  HTMLButtonElement,
  WebhookCopyButtonProps
>(function WebhookCopyButton(
  { value, idleLabel, copiedLabel, failedLabel, ...rest },
  ref,
) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    },
    [],
  );

  const handleCopy = useCallback(async () => {
    let ok = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(value);
        ok = true;
      }
    } catch {
      ok = false;
    }
    setState(ok ? 'copied' : 'failed');
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => setState('idle'), 2000);
  }, [value]);

  const label =
    state === 'copied'
      ? copiedLabel
      : state === 'failed'
        ? failedLabel
        : idleLabel;

  return (
    <Button
      ref={ref}
      type="button"
      variant="outline"
      size="sm"
      onClick={() => void handleCopy()}
      {...rest}
    >
      {state === 'copied' ? (
        <Check className="h-3.5 w-3.5" aria-hidden="true" />
      ) : (
        <Copy className="h-3.5 w-3.5" aria-hidden="true" />
      )}
      <span>{label}</span>
    </Button>
  );
});

function resolveTriggerUrl(
  baseUrl: string,
  task: DaemonScheduledTask,
  config: DaemonScheduledTaskWebhookConfig | null,
): string {
  const triggerPath =
    config?.triggerPath ??
    buildScheduledTaskWebhookPath(task.id, '/trigger', {
      workspaceId: task.workspaceId,
    });
  const normalizedBase = baseUrl.trim().replace(/\/+$/, '');
  if (normalizedBase.length > 0) {
    return `${normalizedBase}${triggerPath}`;
  }
  const origin =
    typeof window !== 'undefined' && window.location?.origin
      ? window.location.origin
      : '';
  return `${origin}${triggerPath}`;
}

function buildCurlExample(
  url: string,
  authMode: DaemonScheduledTaskWebhookAuthMode,
  secret: string,
): string {
  if (authMode === 'hmac_sha256') {
    return [
      `PAYLOAD='{"event":"manual_test","action":"opened"}'`,
      `SIG=$(printf '%s' "$PAYLOAD" | openssl dgst -sha256 -hmac '${secret}' | awk '{print $2}')`,
      `curl -X POST '${url}' \\`,
      `  -H 'Content-Type: application/json' \\`,
      `  -H 'X-Qwen-Event: manual_test' \\`,
      `  -H "X-Qwen-Signature-256: sha256=$SIG" \\`,
      `  -d "$PAYLOAD"`,
    ].join('\n');
  }
  return [
    `curl -X POST '${url}' \\`,
    `  -H 'Content-Type: application/json' \\`,
    `  -H 'Authorization: Bearer ${secret}' \\`,
    `  -H 'X-Qwen-Event: manual_test' \\`,
    `  -d '{"event":"manual_test","action":"opened"}'`,
  ].join('\n');
}

function deliveryStatusVariant(
  status: DaemonScheduledTaskWebhookDeliveryStatus,
): 'default' | 'secondary' | 'destructive' | 'outline' {
  switch (status) {
    case 'triggered':
      return 'default';
    case 'failed':
      return 'destructive';
    case 'rate_limited':
    case 'concurrency_limited':
    case 'disabled':
      return 'outline';
    case 'filtered':
    default:
      return 'secondary';
  }
}

function createDraftConditions(
  filter?: DaemonScheduledTaskWebhookFilter,
): ConditionDraft[] {
  if (!filter?.conditions?.length) return [];
  return filter.conditions.map((cond, index) => ({
    id: `cond-${index}-${cond.path}`,
    path: cond.path,
    operator: cond.operator,
    value: cond.value ?? '',
  }));
}

export function ScheduledTaskWebhookDialog({
  task,
  baseUrl,
  actions,
  onClose,
  onChanged,
  onOpenSession,
  modalRestoreFocusRef,
}: ScheduledTaskWebhookDialogProps) {
  const { t } = useI18n();
  const [tab, setTab] = useState<'config' | 'deliveries'>('config');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [configLoadFailed, setConfigLoadFailed] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [deliveriesError, setDeliveriesError] = useState<string | null>(null);
  const [config, setConfig] = useState<DaemonScheduledTaskWebhookConfig | null>(
    null,
  );
  const [revealedSecret, setRevealedSecret] = useState<string | null>(null);

  const [enabled, setEnabled] = useState(true);
  const [authMode, setAuthMode] =
    useState<DaemonScheduledTaskWebhookAuthMode>('bearer');
  const [eventTypesText, setEventTypesText] = useState('');
  const [eventTypesEdited, setEventTypesEdited] = useState(false);
  const [filterMode, setFilterMode] =
    useState<DaemonScheduledTaskWebhookFilterMode>('all');
  const [conditions, setConditions] = useState<ConditionDraft[]>([]);

  const [saving, setSaving] = useState(false);
  const [confirmRotate, setConfirmRotate] = useState(false);
  const [rotating, setRotating] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [removing, setRemoving] = useState(false);

  const [deliveries, setDeliveries] = useState<
    DaemonScheduledTaskWebhookDelivery[]
  >([]);
  const [deliveriesTotal, setDeliveriesTotal] = useState(0);
  const [loadingDeliveries, setLoadingDeliveries] = useState(false);
  const [expandedDeliveryIds, setExpandedDeliveryIds] = useState<Set<string>>(
    () => new Set(),
  );

  const conditionCounterRef = useRef(0);
  const actionsRef = useRef(actions);
  actionsRef.current = actions;
  const tRef = useRef(t);
  tRef.current = t;
  const busyRef = useRef(false);
  const deliveriesSeqRef = useRef(0);
  const busy = saving || rotating || removing;
  const draftRef = useRef({
    enabled,
    authMode,
    eventTypesText,
    eventTypesEdited,
    filterMode,
    conditions,
  });
  draftRef.current = {
    enabled,
    authMode,
    eventTypesText,
    eventTypesEdited,
    filterMode,
    conditions,
  };
  const expectedOwner = task.sessionId ?? null;

  const hydrateDraft = useCallback(
    (next: DaemonScheduledTaskWebhookConfig | null) => {
      setConfig(next);
      if (next) {
        setEnabled(next.enabled);
        setAuthMode(next.authMode);
        setEventTypesText((next.filter?.eventTypes ?? []).join(', '));
        setEventTypesEdited(false);
        setFilterMode(next.filter?.mode ?? 'all');
        setConditions(createDraftConditions(next.filter));
      } else {
        setEnabled(true);
        setAuthMode('bearer');
        setEventTypesText('');
        setEventTypesEdited(false);
        setFilterMode('all');
        setConditions([]);
      }
    },
    [],
  );

  const loadDeliveries = useCallback(async () => {
    const fn = actionsRef.current.listScheduledTaskWebhookDeliveries;
    if (!fn) return;
    const seq = ++deliveriesSeqRef.current;
    setLoadingDeliveries(true);
    setDeliveriesError(null);
    try {
      const res = await fn(task.id, {
        workspaceId: task.workspaceId,
        expectedSessionId: expectedOwner,
        limit: SCHEDULED_TASK_WEBHOOK_MAX_DELIVERIES,
      });
      if (seq !== deliveriesSeqRef.current) return;
      setDeliveries(res.deliveries);
      setDeliveriesTotal(res.total);
    } catch (err) {
      if (seq !== deliveriesSeqRef.current) return;
      setDeliveriesError(
        err instanceof Error
          ? err.message
          : tRef.current('scheduledTasks.webhook.error.deliveriesFailed'),
      );
    } finally {
      if (seq === deliveriesSeqRef.current) setLoadingDeliveries(false);
    }
  }, [expectedOwner, task.id, task.workspaceId]);

  useEffect(() => {
    let active = true;
    const seq = ++deliveriesSeqRef.current;
    setTab('config');
    setRevealedSecret(null);
    setConfirmRotate(false);
    setConfirmRemove(false);
    setExpandedDeliveryIds(new Set());
    hydrateDraft(null);
    setDeliveries([]);
    setDeliveriesTotal(0);
    setDeliveriesError(null);
    setConfigLoadFailed(false);
    const load = async () => {
      setLoading(true);
      setError(null);
      try {
        const getFn = actionsRef.current.getScheduledTaskWebhook;
        try {
          const loaded = getFn
            ? await getFn(task.id, task.workspaceId, expectedOwner)
            : null;
          if (!active) return;
          hydrateDraft(loaded);
        } catch (err) {
          if (!active) return;
          setConfigLoadFailed(true);
          setError(
            err instanceof Error
              ? err.message
              : tRef.current('scheduledTasks.webhook.error.loadFailed'),
          );
        }
      } finally {
        if (active) setLoading(false);
      }
      const listFn = actionsRef.current.listScheduledTaskWebhookDeliveries;
      if (listFn) {
        try {
          const deliveryRes = await listFn(task.id, {
            workspaceId: task.workspaceId,
            expectedSessionId: expectedOwner,
            limit: SCHEDULED_TASK_WEBHOOK_MAX_DELIVERIES,
          });
          if (!active || seq !== deliveriesSeqRef.current) return;
          setDeliveries(deliveryRes.deliveries);
          setDeliveriesTotal(deliveryRes.total);
        } catch (err) {
          if (!active || seq !== deliveriesSeqRef.current) return;
          setDeliveriesError(
            err instanceof Error
              ? err.message
              : tRef.current('scheduledTasks.webhook.error.deliveriesFailed'),
          );
        }
      }
    };
    void load();
    return () => {
      active = false;
    };
  }, [expectedOwner, hydrateDraft, loadAttempt, task.id, task.workspaceId]);

  const triggerUrl = useMemo(
    () => resolveTriggerUrl(baseUrl, task, config),
    [baseUrl, config, task],
  );

  const effectiveAuthMode = config?.authMode ?? authMode;
  const curlExample = useMemo(
    () =>
      revealedSecret
        ? buildCurlExample(triggerUrl, effectiveAuthMode, revealedSecret)
        : null,
    [effectiveAuthMode, revealedSecret, triggerUrl],
  );

  const handleAddCondition = useCallback(() => {
    if (conditions.length >= SCHEDULED_TASK_WEBHOOK_MAX_CONDITIONS) return;
    conditionCounterRef.current += 1;
    setConditions((prev) => [
      ...prev,
      {
        id: `draft-${conditionCounterRef.current}`,
        path: '',
        operator: 'equals',
        value: '',
      },
    ]);
  }, [conditions.length]);

  const handleSave = useCallback(async () => {
    if (
      busyRef.current ||
      !actions.upsertScheduledTaskWebhook ||
      configLoadFailed ||
      !task.sessionId ||
      !task.recurring
    ) {
      return;
    }
    setError(null);

    const parsedEvents = eventTypesEdited
      ? Array.from(
          new Set(
            eventTypesText
              .split(',')
              .map((item) => item.trim())
              .filter((item) => item.length > 0),
          ),
        )
      : [...(config?.filter?.eventTypes ?? [])];
    const parsedConditions: DaemonScheduledTaskWebhookPayloadCondition[] = [];
    for (const draft of conditions) {
      const trimmedPath = draft.path.trim();
      if (trimmedPath.length === 0) {
        setError(t('scheduledTasks.webhook.error.emptyPath'));
        return;
      }
      if (draft.operator === 'exists' || draft.operator === 'not_exists') {
        parsedConditions.push({
          path: trimmedPath,
          operator: draft.operator,
        });
      } else {
        parsedConditions.push({
          path: trimmedPath,
          operator: draft.operator,
          value: draft.value,
        });
      }
    }

    const filter: DaemonScheduledTaskWebhookFilter | null =
      parsedEvents.length > 0 || parsedConditions.length > 0
        ? {
            ...(parsedEvents.length > 0 ? { eventTypes: parsedEvents } : {}),
            ...(parsedConditions.length > 0
              ? { mode: filterMode, conditions: parsedConditions }
              : {}),
          }
        : null;

    const submittedConditions = conditions.map((item) => ({ ...item }));
    busyRef.current = true;
    setSaving(true);
    try {
      const saved = await actions.upsertScheduledTaskWebhook(
        task.id,
        { enabled, authMode, filter },
        task.workspaceId,
        expectedOwner,
      );
      const latest = draftRef.current;
      setConfig(saved);
      if (latest.enabled === enabled) setEnabled(saved.enabled);
      if (latest.authMode === authMode) setAuthMode(saved.authMode);
      if (
        latest.eventTypesText === eventTypesText &&
        latest.eventTypesEdited === eventTypesEdited
      ) {
        setEventTypesText((saved.filter?.eventTypes ?? []).join(', '));
        setEventTypesEdited(false);
      }
      if (latest.filterMode === filterMode) {
        setFilterMode(saved.filter?.mode ?? 'all');
      }
      if (
        JSON.stringify(latest.conditions) ===
        JSON.stringify(submittedConditions)
      ) {
        setConditions(createDraftConditions(saved.filter));
      }
      if (saved.secret) {
        setRevealedSecret(saved.secret);
      }
      onChanged();
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : t('scheduledTasks.webhook.error.saveFailed'),
      );
    } finally {
      busyRef.current = false;
      setSaving(false);
    }
  }, [
    actions,
    authMode,
    conditions,
    config,
    configLoadFailed,
    enabled,
    eventTypesEdited,
    eventTypesText,
    expectedOwner,
    filterMode,
    onChanged,
    t,
    task.id,
    task.recurring,
    task.sessionId,
    task.workspaceId,
  ]);

  const handleRotateSecret = useCallback(async () => {
    if (busyRef.current || !actions.rotateScheduledTaskWebhookSecret) return;
    busyRef.current = true;
    setRotating(true);
    setError(null);
    try {
      const rotated = await actions.rotateScheduledTaskWebhookSecret(
        task.id,
        task.workspaceId,
        expectedOwner,
      );
      setConfig(rotated);
      setRevealedSecret(rotated.secret ?? null);
      setConfirmRotate(false);
      onChanged();
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : t('scheduledTasks.webhook.error.rotateFailed'),
      );
    } finally {
      busyRef.current = false;
      setRotating(false);
    }
  }, [actions, expectedOwner, onChanged, t, task.id, task.workspaceId]);

  const handleRemove = useCallback(async () => {
    if (busyRef.current || !actions.deleteScheduledTaskWebhook) return;
    busyRef.current = true;
    setRemoving(true);
    setError(null);
    try {
      const deleted = await actions.deleteScheduledTaskWebhook(
        task.id,
        task.workspaceId,
        expectedOwner,
      );
      if (!deleted) {
        throw new Error(t('scheduledTasks.webhook.error.deleteFailed'));
      }
      setRevealedSecret(null);
      setConfirmRemove(false);
      onChanged();
      onClose();
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : t('scheduledTasks.webhook.error.deleteFailed'),
      );
    } finally {
      busyRef.current = false;
      setRemoving(false);
    }
  }, [
    actions,
    expectedOwner,
    onChanged,
    onClose,
    t,
    task.id,
    task.workspaceId,
  ]);

  const toggleDeliveryExpanded = useCallback((id: string) => {
    setExpandedDeliveryIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const taskLabel = task.name || task.prompt.slice(0, 60);

  return (
    <DialogShell
      onClose={onClose}
      dismissible={!busy}
      aria-busy={busy}
      modalRestoreFocusRef={modalRestoreFocusRef}
      title={`${t('scheduledTasks.webhook.dialogTitle')} · ${taskLabel}`}
      subtitle={t('scheduledTasks.webhook.dialogSubtitle')}
      size="lg"
    >
      <div className="flex flex-col gap-3">
        <div
          className="flex items-center gap-2 border-b border-border pb-2"
          role="tablist"
        >
          <Button
            type="button"
            role="tab"
            aria-selected={tab === 'config'}
            variant={tab === 'config' ? 'default' : 'ghost'}
            size="sm"
            onClick={() => setTab('config')}
          >
            {t('scheduledTasks.webhook.tabConfig')}
          </Button>
          <Button
            type="button"
            role="tab"
            aria-selected={tab === 'deliveries'}
            disabled={busy}
            variant={tab === 'deliveries' ? 'default' : 'ghost'}
            size="sm"
            onClick={() => {
              setTab('deliveries');
              void loadDeliveries();
            }}
          >
            {deliveriesTotal > 0
              ? t('scheduledTasks.webhook.tabDeliveriesCount', {
                  count: deliveriesTotal,
                })
              : t('scheduledTasks.webhook.tabDeliveries')}
          </Button>
        </div>

        {error && (
          <div
            role="alert"
            className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span>{error}</span>
              {configLoadFailed && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setLoadAttempt((attempt) => attempt + 1)}
                  disabled={loading}
                >
                  {t('scheduledTasks.webhook.retryLoad')}
                </Button>
              )}
            </div>
          </div>
        )}

        {loading ? (
          <div className="py-6 text-center text-sm text-muted-foreground">
            {t('scheduledTasks.webhook.loading')}
          </div>
        ) : tab === 'config' ? (
          <div className="flex flex-col gap-4">
            {!task.sessionId && (
              <div className="rounded-md border border-border bg-muted/50 px-3 py-2 text-xs text-muted-foreground">
                {t('scheduledTasks.webhook.unboundWarning')}
              </div>
            )}
            {!task.recurring && (
              <div className="rounded-md border border-border bg-muted/50 px-3 py-2 text-xs text-muted-foreground">
                {t('scheduledTasks.webhook.oneShotWarning')}
              </div>
            )}

            <div className="flex items-center justify-between gap-3 rounded-md border border-border px-3 py-2.5">
              <div className="min-w-0">
                <div className="text-sm font-medium text-foreground">
                  {t('scheduledTasks.webhook.enableLabel')}
                </div>
                <div className="text-xs text-muted-foreground">
                  {t('scheduledTasks.webhook.enableHint')}
                </div>
              </div>
              <Switch
                checked={enabled}
                onCheckedChange={setEnabled}
                aria-label={t('scheduledTasks.webhook.enableLabel')}
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <label className="text-xs font-medium text-foreground">
                {t('scheduledTasks.webhook.endpointLabel')}
              </label>
              <div className="flex items-center gap-2">
                <Input
                  readOnly
                  value={triggerUrl}
                  aria-label={t('scheduledTasks.webhook.endpointLabel')}
                  className="font-mono text-xs"
                />
                <WebhookCopyButton
                  value={triggerUrl}
                  idleLabel={t('scheduledTasks.webhook.copyUrl')}
                  copiedLabel={t('scheduledTasks.webhook.copied')}
                  failedLabel={t('scheduledTasks.webhook.copyFailed')}
                />
              </div>
            </div>

            <div className="flex flex-col gap-1.5">
              <label
                htmlFor="scheduled-task-webhook-auth-mode"
                className="text-xs font-medium text-foreground"
              >
                {t('scheduledTasks.webhook.authModeLabel')}
              </label>
              <select
                id="scheduled-task-webhook-auth-mode"
                value={authMode}
                onChange={(e) =>
                  setAuthMode(
                    e.target.value as DaemonScheduledTaskWebhookAuthMode,
                  )
                }
                className="h-9 w-full rounded-md border border-input bg-background px-2.5 text-xs text-foreground"
              >
                <option value="bearer">
                  {t('scheduledTasks.webhook.authMode.bearer')}
                </option>
                <option value="hmac_sha256">
                  {t('scheduledTasks.webhook.authMode.hmac_sha256')}
                </option>
              </select>
            </div>

            <div className="flex flex-col gap-2 rounded-md border border-border p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-foreground">
                  {t('scheduledTasks.webhook.secretLabel')}
                </span>
                {config && !confirmRotate && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => setConfirmRotate(true)}
                    disabled={busy}
                  >
                    <RotateCw className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{t('scheduledTasks.webhook.rotateSecret')}</span>
                  </Button>
                )}
              </div>

              {revealedSecret ? (
                <div className="flex flex-col gap-2 rounded-md border border-primary/40 bg-primary/5 p-2.5">
                  <div className="text-xs font-medium text-foreground">
                    {t('scheduledTasks.webhook.secretOnceBanner')}
                  </div>
                  <code className="block break-all rounded bg-background px-2 py-1.5 font-mono text-xs text-foreground">
                    {revealedSecret}
                  </code>
                  <div className="flex flex-wrap gap-2">
                    <WebhookCopyButton
                      value={revealedSecret}
                      idleLabel={t('scheduledTasks.webhook.copySecret')}
                      copiedLabel={t('scheduledTasks.webhook.copied')}
                      failedLabel={t('scheduledTasks.webhook.copyFailed')}
                    />
                    {curlExample && (
                      <WebhookCopyButton
                        value={curlExample}
                        idleLabel={t('scheduledTasks.webhook.copyCurl')}
                        copiedLabel={t('scheduledTasks.webhook.copied')}
                        failedLabel={t('scheduledTasks.webhook.copyFailed')}
                      />
                    )}
                  </div>
                </div>
              ) : config ? (
                <div className="font-mono text-xs text-muted-foreground">
                  {config.secretPreview}
                </div>
              ) : (
                <div className="text-xs text-muted-foreground">
                  {t('scheduledTasks.webhook.secretNotCreated')}
                </div>
              )}

              {confirmRotate && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/5 px-2.5 py-2 text-xs">
                  <span className="text-foreground">
                    {t('scheduledTasks.webhook.rotateConfirm')}
                  </span>
                  <div className="flex items-center gap-2">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => setConfirmRotate(false)}
                      disabled={busy}
                    >
                      {t('scheduledTasks.cancel')}
                    </Button>
                    <Button
                      type="button"
                      variant="destructive"
                      size="sm"
                      onClick={() => void handleRotateSecret()}
                      disabled={busy}
                    >
                      {rotating
                        ? t('scheduledTasks.webhook.rotating')
                        : t('scheduledTasks.webhook.confirmRotate')}
                    </Button>
                  </div>
                </div>
              )}
            </div>

            <div className="flex flex-col gap-2.5 rounded-md border border-border p-3">
              <div className="text-xs font-semibold text-foreground">
                {t('scheduledTasks.webhook.filterSection')}
              </div>

              <div className="flex flex-col gap-1">
                <label
                  htmlFor="scheduled-task-webhook-events"
                  className="text-xs text-foreground"
                >
                  {t('scheduledTasks.webhook.eventTypesLabel')}
                </label>
                <Input
                  id="scheduled-task-webhook-events"
                  value={eventTypesText}
                  onChange={(e) => {
                    setEventTypesText(e.target.value);
                    setEventTypesEdited(true);
                  }}
                  placeholder={t(
                    'scheduledTasks.webhook.eventTypesPlaceholder',
                  )}
                  className="text-xs"
                />
                <div className="text-[11px] text-muted-foreground">
                  {t('scheduledTasks.webhook.eventTypesHint')}
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2">
                <label
                  htmlFor="scheduled-task-webhook-filter-mode"
                  className="text-xs text-foreground"
                >
                  {t('scheduledTasks.webhook.filterModeLabel')}
                </label>
                <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
                  <select
                    id="scheduled-task-webhook-filter-mode"
                    value={filterMode}
                    onChange={(e) =>
                      setFilterMode(
                        e.target.value as DaemonScheduledTaskWebhookFilterMode,
                      )
                    }
                    className="h-8 rounded-md border border-input bg-background px-2 text-xs text-foreground"
                  >
                    <option value="all">
                      {t('scheduledTasks.webhook.filterMode.all')}
                    </option>
                    <option value="any">
                      {t('scheduledTasks.webhook.filterMode.any')}
                    </option>
                  </select>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={handleAddCondition}
                    disabled={
                      conditions.length >= SCHEDULED_TASK_WEBHOOK_MAX_CONDITIONS
                    }
                  >
                    <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{t('scheduledTasks.webhook.addCondition')}</span>
                  </Button>
                </div>
              </div>

              {conditions.length > 0 && (
                <div className="flex flex-col gap-2">
                  {conditions.map((cond) => {
                    const needsValue =
                      cond.operator !== 'exists' &&
                      cond.operator !== 'not_exists';
                    return (
                      <div
                        key={cond.id}
                        className="flex flex-wrap items-center gap-1.5"
                      >
                        <Input
                          value={cond.path}
                          onChange={(e) =>
                            setConditions((prev) =>
                              prev.map((item) =>
                                item.id === cond.id
                                  ? { ...item, path: e.target.value }
                                  : item,
                              ),
                            )
                          }
                          placeholder={t(
                            'scheduledTasks.webhook.conditionPathPlaceholder',
                          )}
                          className="min-w-[140px] flex-1 font-mono text-xs"
                        />
                        <select
                          value={cond.operator}
                          onChange={(e) =>
                            setConditions((prev) =>
                              prev.map((item) =>
                                item.id === cond.id
                                  ? {
                                      ...item,
                                      operator: e.target
                                        .value as DaemonScheduledTaskWebhookPayloadOperator,
                                    }
                                  : item,
                              ),
                            )
                          }
                          aria-label="Condition operator"
                          className="h-9 rounded-md border border-input bg-background px-2 text-xs text-foreground"
                        >
                          {SCHEDULED_TASK_WEBHOOK_OPERATORS.map((op) => (
                            <option key={op} value={op}>
                              {t(`scheduledTasks.webhook.op.${op}`)}
                            </option>
                          ))}
                        </select>
                        {needsValue && (
                          <Input
                            value={cond.value}
                            onChange={(e) =>
                              setConditions((prev) =>
                                prev.map((item) =>
                                  item.id === cond.id
                                    ? { ...item, value: e.target.value }
                                    : item,
                                ),
                              )
                            }
                            placeholder={
                              cond.operator === 'in'
                                ? t(
                                    'scheduledTasks.webhook.conditionInPlaceholder',
                                  )
                                : t(
                                    'scheduledTasks.webhook.conditionValuePlaceholder',
                                  )
                            }
                            className="min-w-[130px] flex-1 text-xs"
                          />
                        )}
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          aria-label={t(
                            'scheduledTasks.webhook.removeCondition',
                          )}
                          onClick={() =>
                            setConditions((prev) =>
                              prev.filter((item) => item.id !== cond.id),
                            )
                          }
                        >
                          <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                        </Button>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {confirmRemove && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs">
                <span>{t('scheduledTasks.webhook.removeConfirm')}</span>
                <div className="flex items-center gap-2">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => setConfirmRemove(false)}
                    disabled={busy}
                  >
                    {t('scheduledTasks.cancel')}
                  </Button>
                  <Button
                    type="button"
                    variant="destructive"
                    size="sm"
                    onClick={() => void handleRemove()}
                    disabled={busy}
                  >
                    {removing
                      ? t('scheduledTasks.webhook.removing')
                      : t('scheduledTasks.webhook.confirmRemove')}
                  </Button>
                </div>
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
              <div>
                {config && !confirmRemove && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="text-destructive hover:text-destructive"
                    onClick={() => setConfirmRemove(true)}
                    disabled={busy}
                  >
                    {t('scheduledTasks.webhook.remove')}
                  </Button>
                )}
              </div>
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={onClose}
                  disabled={busy}
                >
                  {t('scheduledTasks.cancel')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  onClick={() => void handleSave()}
                  disabled={
                    busy ||
                    configLoadFailed ||
                    !task.sessionId ||
                    !task.recurring
                  }
                >
                  {saving
                    ? t('scheduledTasks.webhook.saving')
                    : t('scheduledTasks.webhook.save')}
                </Button>
              </div>
            </div>
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs text-muted-foreground">
                {t('scheduledTasks.webhook.deliveriesHint')}
              </span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void loadDeliveries()}
                disabled={loadingDeliveries}
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{t('scheduledTasks.webhook.deliveriesRefresh')}</span>
              </Button>
            </div>

            {deliveriesError && (
              <div
                role="alert"
                className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
              >
                {deliveriesError}
              </div>
            )}

            {loadingDeliveries ? (
              <div className="py-6 text-center text-sm text-muted-foreground">
                {t('scheduledTasks.webhook.deliveriesLoading')}
              </div>
            ) : deliveries.length === 0 ? (
              <div className="rounded-md border border-dashed border-border py-8 text-center text-xs text-muted-foreground">
                {t('scheduledTasks.webhook.deliveriesEmpty')}
              </div>
            ) : (
              <div className="flex max-h-[380px] flex-col gap-2 overflow-y-auto pr-1">
                {deliveries.map((delivery) => {
                  const expanded = expandedDeliveryIds.has(delivery.id);
                  return (
                    <div
                      key={delivery.id}
                      className="rounded-md border border-border p-2.5 text-xs"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge
                            variant={deliveryStatusVariant(delivery.status)}
                          >
                            {t(
                              `scheduledTasks.webhook.status.${delivery.status}`,
                            )}
                          </Badge>
                          <span className="font-mono text-foreground">
                            {delivery.eventType ??
                              t('scheduledTasks.webhook.eventUnspecified')}
                          </span>
                        </div>
                        <span className="text-[11px] text-muted-foreground">
                          {new Date(delivery.receivedAt).toLocaleString()}
                        </span>
                      </div>
                      {delivery.reason && (
                        <div className="mt-1 text-[11px] text-muted-foreground">
                          {delivery.reason}
                        </div>
                      )}
                      <div className="mt-2 flex flex-wrap items-center gap-2">
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="h-7 px-2 text-xs"
                          onClick={() => toggleDeliveryExpanded(delivery.id)}
                        >
                          {expanded ? (
                            <ChevronDown
                              className="h-3.5 w-3.5"
                              aria-hidden="true"
                            />
                          ) : (
                            <ChevronRight
                              className="h-3.5 w-3.5"
                              aria-hidden="true"
                            />
                          )}
                          <span>
                            {expanded
                              ? t('scheduledTasks.webhook.hidePayload')
                              : t('scheduledTasks.webhook.showPayload')}
                          </span>
                        </Button>
                        {delivery.runSessionId && onOpenSession && (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="h-7 px-2 text-xs"
                            onClick={() => {
                              onOpenSession(delivery.runSessionId!);
                              onClose();
                            }}
                          >
                            {t('scheduledTasks.webhook.openSession')}
                          </Button>
                        )}
                      </div>
                      {expanded && (
                        <div className="mt-2 flex flex-col gap-1.5 rounded bg-muted/40 p-2">
                          {delivery.headers &&
                            Object.keys(delivery.headers).length > 0 && (
                              <div className="flex flex-wrap gap-1.5 font-mono text-[11px] text-muted-foreground">
                                {Object.entries(delivery.headers).map(
                                  ([key, val]) => (
                                    <span key={key}>
                                      {key}: {val}
                                    </span>
                                  ),
                                )}
                              </div>
                            )}
                          <pre className="max-h-36 overflow-auto whitespace-pre-wrap break-all font-mono text-[11px] text-foreground">
                            {delivery.payloadPreview || '{}'}
                          </pre>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>
    </DialogShell>
  );
}
