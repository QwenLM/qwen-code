/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  DaemonSessionPrInfo,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import {
  useSession,
  useSettings,
  useWorkspace,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { buildPrConflictResolutionPrompt } from '@qwen-code/qwen-code-core/utils/pr-conflict-prompt.js';
import { useI18n } from '../../i18n';
import type { WebShellLanguage } from '../../i18n-language';
import {
  findWatchForPr,
  normalizePrUrlKey,
  parseAutofixPrInput,
} from '../../utils/autofixPrWatches';
import {
  isAutofixWatchStateReady,
  useAutofixPrOptional,
} from '../autofixPr/AutofixPrContext';
import {
  buildConflictPromptDetails,
  DEFAULT_CONFLICT_PREFLIGHT_TIMEOUT_MS,
  probePrConflictPreflight,
  type PrConflictPreflightData,
  type PrConflictPreflightRequest,
} from '../status-actions/pr-conflict-preflight';
import { resolvePrPromptLanguage } from '../status-actions/pr-prompt-language';
import { createWorkspaceConflictPreflightFetcher } from '../status-actions/pr-suggestion-runtime';
import { SessionPrHeaderStatusView } from '../SessionPrHeaderStatus';
import {
  openableSessionPrs,
  orderSessionPrsForDisplay,
} from '../SessionPrBadge';
import type { SessionCard } from '../overview/overview-model';
import { createSessionPrWorkspaceBindings } from '../sidebar/session-pr-actions';
import { statusLifetime } from '../status-actions/actions';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '../ui/alert-dialog';
import { Button } from '../ui/button';
import { formatPrSignalLabel } from './event-inbox-presentation';
import {
  buildInboxPrPlaybookPrompt,
  dispatchInboxPrPlaybook,
  INBOX_PR_PLAYBOOKS,
  normalizeInboxPrModelOptions,
  recommendInboxPrPlaybook,
  type InboxPrPlaybookId,
  type SetSessionModelTransient,
} from './event-inbox-pr-playbooks';
import type { EventInboxItem } from './event-inbox-types';

const noop = () => {};

export interface InboxPrProps {
  prOwner?: DaemonSessionSummary;
  onPrChange: (cwd: string) => void;
}

export function inboxPrTarget(card: SessionCard, owner?: DaemonSessionSummary) {
  const summary = card.prSummary;
  const prs = openableSessionPrs(card.prs ?? []);
  const pr = summary
    ? prs.find((p) => p.url === summary.prUrl && p.number === summary.prNumber)
    : orderSessionPrsForDisplay(prs)[0];
  if (!pr) return;
  const parsed = parseAutofixPrInput(pr.url);
  const matches = owner?.prs?.filter((p) => p.number === pr.number);
  // Daemon routes take only a number within a session, not a repository.
  const owned = Boolean(
    owner &&
      owner.sessionId === card.sessionId &&
      owner.workspaceCwd === card.workspaceCwd &&
      card.workspaceCwd &&
      card.sourceType !== 'standalone' &&
      !owner.isArchived &&
      !owner.prsUnreadable &&
      !owner.worktree?.worktreeRemoved &&
      matches?.length === 1 &&
      matches[0]?.url === pr.url &&
      matches[0].state === pr.state &&
      matches[0].role === pr.role &&
      matches[0].source === pr.source &&
      matches[0].activity?.observedAt === pr.activity?.observedAt &&
      matches[0].activity?.headSha === pr.activity?.headSha &&
      parsed?.kind === 'url' &&
      parsed.number === pr.number &&
      parsed.url === pr.url,
  );
  return { pr, owned };
}

export function inboxPrFresh(
  pr: DaemonSessionPrInfo,
  now: number,
  threads: boolean,
) {
  const observed = Date.parse(pr.activity?.observedAt ?? '');
  const comments = Date.parse(pr.activity?.commentsObservedAt ?? '');
  return (
    pr.state === 'open' &&
    !!pr.activity?.headSha?.trim() &&
    observed <= now &&
    now < observed + statusLifetime &&
    (!threads || (comments >= observed && comments <= now))
  );
}

export function EventInboxPrActions({
  card,
  item,
  narrow,
  prOwner,
  onPrChange,
  onHandled,
}: InboxPrProps & {
  card: SessionCard;
  item: EventInboxItem;
  narrow: boolean;
  onHandled?: (item: EventInboxItem, meta?: { headSha?: string }) => void;
}) {
  const { t, language } = useI18n();
  const { connection, actions, promptStatus } = useSession();
  const workspace = useWorkspace();
  const watch = useAutofixPrOptional();
  const summary = card.prSummary;
  const recommendedPlaybook = recommendInboxPrPlaybook(summary?.kind);
  const target = inboxPrTarget(card, prOwner);
  const pr = target?.pr;
  const settingsState = useSettings({
    workspaceCwd: card.workspaceCwd || undefined,
    autoLoad: Boolean(pr && card.workspaceCwd),
    enabled: Boolean(pr && card.workspaceCwd),
  });
  const promptLanguage = resolvePrPromptLanguage({
    uiLanguage: language,
    settings: settingsState.status,
  });
  const [pending, setPending] = useState(false);
  const sending = useRef(false);
  const [error, setError] = useState<string>();
  const [playbookId, setPlaybookId] =
    useState<InboxPrPlaybookId>(recommendedPlaybook);
  const [selectedModel, setSelectedModel] = useState('');
  const [, setNow] = useState(0);
  const observedAt = pr?.activity?.observedAt;
  const prUrl = pr?.url;
  const headSha = pr?.activity?.headSha;
  const watchEntry =
    pr && watch ? findWatchForPr(watch.watchIndex, pr.url) : undefined;
  const headRefName = pr?.headRefName ?? watchEntry?.watch.headRefName;
  const baseRefName = pr?.baseRefName;
  const targetKey = JSON.stringify([
    card.sessionId,
    card.workspaceCwd,
    prUrl ?? '',
    headSha ?? '',
    pr?.state ?? '',
    pr?.activity?.mergeable ?? '',
    summary?.kind ?? '',
    baseRefName ?? '',
    headRefName ?? '',
  ]);
  const activeTargetRef = useRef(targetKey);
  activeTargetRef.current = targetKey;
  const mountedRef = useRef(true);
  const freshRef = useRef<() => boolean>(() => false);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  useEffect(() => {
    setPlaybookId(recommendedPlaybook);
    setPending(false);
    setError(undefined);
  }, [card.sessionId, prUrl, headSha, recommendedPlaybook]);
  useEffect(() => {
    setPending(false);
    setError(undefined);
  }, [targetKey]);
  const directProbeRef = useRef<AbortController | undefined>(undefined);
  useEffect(
    () => () => {
      directProbeRef.current?.abort();
      directProbeRef.current = undefined;
    },
    [targetKey],
  );
  useEffect(() => {
    setSelectedModel('');
  }, [card.sessionId, prUrl, headSha]);
  useEffect(() => {
    const delay = Date.parse(observedAt ?? '') + statusLifetime - Date.now();
    if (!(delay > 0 && delay <= statusLifetime)) return;
    const timer = window.setTimeout(() => setNow(Date.now()), delay + 1);
    return () => window.clearTimeout(timer);
  }, [observedAt]);
  const caps = connection.capabilities ?? workspace.capabilities;
  const workspaces = caps?.workspaces ?? workspace.capabilities?.workspaces;
  const primaryWorkspaceCwd =
    workspaces?.find((w) => w.primary)?.cwd ??
    workspace.capabilities?.workspaceCwd ??
    caps?.workspaceCwd;
  const canBind = Boolean(
    target?.owned &&
      connection.status === 'connected' &&
      connection.sessionId === card.sessionId &&
      connection.sessionContext?.kind !== 'standalone' &&
      !connection.sessionArchived,
  );
  const bindings = useMemo(
    () =>
      canBind && target?.owned
        ? createSessionPrWorkspaceBindings({
            sessionId: card.sessionId,
            sessionWorkspaceCwd: card.workspaceCwd,
            workspaces,
            primaryWorkspaceCwd,
            features: caps?.features,
            client: workspace.client,
            refreshWorkspace: onPrChange,
          })
        : undefined,
    [
      canBind,
      target?.owned,
      card.sessionId,
      card.workspaceCwd,
      workspaces,
      primaryWorkspaceCwd,
      caps?.features,
      workspace.client,
      onPrChange,
    ],
  );
  const session = useMemo(
    () =>
      pr
        ? {
            ...prOwner,
            sessionId: card.sessionId,
            workspaceCwd: card.workspaceCwd,
            prs: [pr],
          }
        : undefined,
    [prOwner, card.sessionId, card.workspaceCwd, pr],
  );
  const available = Boolean(
    target?.owned &&
      bindings &&
      bindings.scope.kind !== 'unknown' &&
      bindings.scope.kind !== 'untrusted' &&
      connection.status === 'connected' &&
      connection.sessionId === card.sessionId &&
      (connection.workspaceCwd ??
        (bindings.scope.kind === 'primary'
          ? bindings.scope.cwd
          : undefined)) === card.workspaceCwd &&
      connection.sessionContext?.kind !== 'standalone' &&
      !connection.sessionArchived,
  );
  const refresh = bindings?.onRefreshPr;
  const refreshPr = useMemo(
    () =>
      available && refresh && pr
        ? async () => {
            const updated = await refresh(pr);
            if (updated.url !== pr.url || updated.number !== pr.number)
              throw new Error(t('sidebar.sessionPrRefreshFailed'));
            return updated;
          }
        : undefined,
    [available, refresh, pr, t],
  );
  const modelOptions = useMemo(
    () =>
      normalizeInboxPrModelOptions(
        connection.models?.map((m) => ({
          id: m.id,
          label: m.label || m.id,
        })),
      ),
    [connection.models],
  );
  const setSessionModel = useMemo<SetSessionModelTransient | undefined>(() => {
    if (!available || typeof workspace.client?.setSessionModel !== 'function') {
      return undefined;
    }
    return (modelServiceId, options) =>
      workspace.client.setSessionModel(
        card.sessionId,
        modelServiceId,
        connection.clientId,
        options,
      );
  }, [available, workspace.client, card.sessionId, connection.clientId]);
  const preflightKey = pr
    ? JSON.stringify([
        card.workspaceCwd,
        card.sessionId,
        pr.url,
        pr.activity?.headSha ?? '',
        baseRefName ?? '',
      ])
    : '';
  const preflightRequest = pr
    ? {
        workspaceCwd: card.workspaceCwd,
        sessionId: card.sessionId,
        prNumber: pr.number,
        prUrl: pr.url,
        ...(baseRefName ? { baseRef: baseRefName } : {}),
        ...(headRefName ? { headRefName } : {}),
        ...(pr.activity?.headSha ? { headSha: pr.activity.headSha } : {}),
      }
    : undefined;
  const preflightKeyRef = useRef('');
  preflightKeyRef.current = preflightKey;
  const preflightRequestRef = useRef<PrConflictPreflightRequest | undefined>(
    undefined,
  );
  preflightRequestRef.current = preflightRequest;
  const preflightClientRef = useRef(workspace.client);
  preflightClientRef.current = workspace.client;
  const conflictPreflightFetcher = useMemo(
    () => createWorkspaceConflictPreflightFetcher(preflightClientRef),
    [],
  );
  const conflictProbeActive = Boolean(
    preflightKey &&
      (summary?.kind === 'conflict' || playbookId === 'fix_conflicts'),
  );
  const [conflictPreflight, setConflictPreflight] = useState<
    { key: string; data: PrConflictPreflightData } | undefined
  >();
  const [preflightRetryVersion, setPreflightRetryVersion] = useState(0);
  const preflightProbeRef = useRef<
    | {
        key: string;
        promise: Promise<PrConflictPreflightData | null> | null;
      }
    | undefined
  >(undefined);
  useEffect(() => {
    if (!conflictProbeActive || !preflightKey) return;
    if (conflictPreflight?.key === preflightKey) return;
    if (preflightProbeRef.current?.key === preflightKey) return;
    const request = preflightRequestRef.current;
    if (!request) return;
    const controller = new AbortController();
    const key = preflightKey;
    const probeToken: {
      key: string;
      promise: Promise<PrConflictPreflightData | null> | null;
    } = { key, promise: null };
    const promise = probePrConflictPreflight(conflictPreflightFetcher, {
      ...request,
      signal: controller.signal,
    }).then((data) => {
      if (preflightProbeRef.current === probeToken) {
        preflightProbeRef.current = undefined;
      }
      if (!controller.signal.aborted && data) {
        setConflictPreflight((previous) =>
          previous?.key === key ? previous : { key, data },
        );
      }
      return data;
    });
    probeToken.promise = promise;
    preflightProbeRef.current = probeToken;
    return () => {
      controller.abort();
      if (preflightProbeRef.current === probeToken) {
        preflightProbeRef.current = undefined;
      }
    };
  }, [
    conflictProbeActive,
    conflictPreflight?.key,
    conflictPreflightFetcher,
    preflightKey,
    preflightRetryVersion,
  ]);
  useEffect(() => {
    if (!conflictProbeActive || !preflightKey) return;
    if (conflictPreflight?.key === preflightKey) return;
    if (preflightProbeRef.current?.key === preflightKey) return;
    setPreflightRetryVersion((version) => version + 1);
  }, [observedAt, conflictProbeActive, preflightKey, conflictPreflight?.key]);
  if (!target || !pr || !session) return null;
  const fresh = () =>
    inboxPrFresh(pr, Date.now(), summary?.kind === 'unresolvedThreads');
  freshRef.current = fresh;
  const abortStaleSend = (expectedKey: string): boolean => {
    if (!mountedRef.current) return true;
    if (activeTargetRef.current !== expectedKey) return true;
    if (!freshRef.current()) {
      setError(
        t('eventInbox.side.actionFailed', {
          error: t('eventInbox.agent.status.skipped_stale'),
        }),
      );
      return true;
    }
    return false;
  };
  const writable =
    available &&
    fresh() &&
    !pending &&
    promptStatus === 'idle' &&
    !connection.backgroundTurn &&
    card.status === 'idle' &&
    !card.hasActivePrompt &&
    !card.hasRunningBackgroundTasks &&
    !card.pendingPromptCount &&
    pr.role !== 'review' &&
    pr.role !== 'verify' &&
    pr.source !== 'review';
  const key = normalizePrUrlKey(pr.url);
  const unwatched =
    !watch ||
    (key &&
      isAutofixWatchStateReady(watch, card.workspaceCwd) &&
      !findWatchForPr(watch.watchIndex, pr.url) &&
      !watch.fleet?.pendingPrKeys.has(key) &&
      !watch.fleet?.admittedPrKeys.has(key) &&
      !watch.fleet?.queuedPrKeys.has(key));
  const canFixAttention =
    writable &&
    unwatched &&
    item.kind === 'pr_attention' &&
    Boolean(summary?.needsAction);
  const signalLabel = summary
    ? formatPrSignalLabel(summary.kind, t, summary.count)
    : '';
  const resolvePreflightForPrompt = async (
    expectedTargetKey: string,
  ): Promise<PrConflictPreflightData | null> => {
    if (!conflictProbeActive || !preflightKeyRef.current) return null;
    const currentKey = preflightKeyRef.current;
    if (conflictPreflight?.key === currentKey) return conflictPreflight.data;
    const pending = preflightProbeRef.current;
    if (pending?.key === currentKey && pending.promise) {
      const data = await pending.promise;
      if (preflightKeyRef.current !== currentKey) return null;
      if (data) return data;
    }
    if (
      preflightKeyRef.current !== currentKey ||
      !mountedRef.current ||
      activeTargetRef.current !== expectedTargetKey
    ) {
      return null;
    }
    const request = preflightRequestRef.current;
    if (!request) return null;
    const probeKey = currentKey;
    const controller = new AbortController();
    directProbeRef.current?.abort();
    directProbeRef.current = controller;
    let data: PrConflictPreflightData | null;
    try {
      data = await probePrConflictPreflight(conflictPreflightFetcher, {
        ...request,
        signal: controller.signal,
      });
    } finally {
      if (directProbeRef.current === controller) {
        directProbeRef.current = undefined;
      }
    }
    if (preflightKeyRef.current !== probeKey) return null;
    if (
      data &&
      mountedRef.current &&
      activeTargetRef.current === expectedTargetKey
    ) {
      setConflictPreflight((previous) =>
        previous?.key === probeKey ? previous : { key: probeKey, data },
      );
    }
    return data;
  };
  const resolvePromptLanguageForSend = async (): Promise<WebShellLanguage> => {
    if (settingsState.status !== undefined) return promptLanguage;
    if (typeof settingsState.reloadWithOutcome === 'function') {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const outcome = await Promise.race([
          settingsState.reloadWithOutcome().catch(() => undefined),
          new Promise<undefined>((resolve) => {
            timer = setTimeout(
              () => resolve(undefined),
              DEFAULT_CONFLICT_PREFLIGHT_TIMEOUT_MS,
            );
          }),
        ]);
        if (outcome?.data) {
          return resolvePrPromptLanguage({
            uiLanguage: language,
            settings: outcome.data,
          });
        }
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    }
    return promptLanguage;
  };
  const buildConflictPrompt = (
    preflight?: PrConflictPreflightData | null,
    languageOverride: WebShellLanguage = promptLanguage,
  ) => {
    const details = buildConflictPromptDetails(
      { headRefName, baseRefName },
      preflight,
    );
    return buildPrConflictResolutionPrompt(
      { number: pr.number, url: pr.url, ...details },
      languageOverride,
    );
  };
  const activeConflictPreflight =
    conflictPreflight?.key === preflightKey ? conflictPreflight.data : null;
  const conflictPrompt = buildConflictPrompt(activeConflictPreflight);
  const prompt = canFixAttention
    ? summary?.kind === 'conflict'
      ? conflictPrompt
      : t('eventInbox.fixPrompt', { pr: pr.url, name: signalLabel })
    : undefined;
  const playbookPrompt = canFixAttention
    ? playbookId === 'fix_conflicts'
      ? conflictPrompt
      : buildInboxPrPlaybookPrompt(
          playbookId,
          { prUrl: pr.url, signalLabel },
          t,
        )
    : undefined;
  const sendPrompt = (text: string) =>
    actions.sendPrompt(text, {
      onAdmitted: () => onHandled?.(item, { headSha }),
    });
  const send = async () => {
    if (!prompt || sending.current || !fresh()) return;
    const expectedKey = activeTargetRef.current;
    sending.current = true;
    setPending(true);
    setError(undefined);
    try {
      let promptText = prompt;
      if (summary?.kind === 'conflict') {
        const [preflight, effectiveLanguage] = await Promise.all([
          resolvePreflightForPrompt(expectedKey),
          resolvePromptLanguageForSend(),
        ]);
        if (abortStaleSend(expectedKey)) return;
        promptText = buildConflictPrompt(preflight, effectiveLanguage);
      }
      await sendPrompt(promptText);
    } catch (e) {
      if (mountedRef.current && activeTargetRef.current === expectedKey) {
        setError(
          t('eventInbox.side.actionFailed', {
            error: e instanceof Error ? e.message : String(e),
          }),
        );
      }
    } finally {
      sending.current = false;
      if (mountedRef.current && activeTargetRef.current === expectedKey) {
        setPending(false);
      }
    }
  };
  const sendPlaybook = async () => {
    if (!playbookPrompt || sending.current || !fresh()) return;
    const expectedKey = activeTargetRef.current;
    sending.current = true;
    setPending(true);
    setError(undefined);
    try {
      let promptText = playbookPrompt;
      if (playbookId === 'fix_conflicts') {
        const [preflight, effectiveLanguage] = await Promise.all([
          resolvePreflightForPrompt(expectedKey),
          resolvePromptLanguageForSend(),
        ]);
        if (abortStaleSend(expectedKey)) return;
        promptText = buildConflictPrompt(preflight, effectiveLanguage);
      }
      if (abortStaleSend(expectedKey)) return;
      const result = await dispatchInboxPrPlaybook({
        prompt: promptText,
        modelServiceId: selectedModel || undefined,
        currentModelId: connection.currentModel,
        setSessionModel,
        sendPrompt,
      });
      if (
        !result.ok &&
        mountedRef.current &&
        activeTargetRef.current === expectedKey
      ) {
        setError(t('eventInbox.side.actionFailed', { error: result.error }));
      }
    } finally {
      sending.current = false;
      if (mountedRef.current && activeTargetRef.current === expectedKey) {
        setPending(false);
      }
    }
  };
  return (
    <>
      <SessionPrHeaderStatusView
        key={`${pr.url}:${pr.activity?.headSha}`}
        session={session}
        label={card.label}
        compact={narrow}
        readOnly={!writable}
        onOpen={noop}
        onRefreshPr={refreshPr}
        prActions={writable && bindings ? bindings.prActions : undefined}
      />
      {prompt && (
        <AlertDialog key={`fix:${pr.url}:${pr.activity?.headSha}`}>
          <AlertDialogTrigger asChild>
            <Button
              type="button"
              size="xs"
              variant="outline"
              data-testid="event-inbox-pr-fix"
            >
              {t('eventInbox.fix')}
            </Button>
          </AlertDialogTrigger>
          <AlertDialogContent className="bg-background shadow-lg">
            <AlertDialogTitle>
              {card.label} · #{pr.number}
            </AlertDialogTitle>
            <AlertDialogDescription className="[overflow-wrap:anywhere]">
              {prompt}
            </AlertDialogDescription>
            <AlertDialogFooter>
              <AlertDialogCancel>{t('common.cancel')}</AlertDialogCancel>
              <AlertDialogAction
                data-testid="event-inbox-pr-send"
                onClick={() => void send()}
              >
                {t('editor.send')}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
      {playbookPrompt && (
        <AlertDialog key={`playbook:${pr.url}:${pr.activity?.headSha}`}>
          <AlertDialogTrigger asChild>
            <Button
              type="button"
              size="xs"
              variant="secondary"
              data-testid="event-inbox-pr-triple-fix"
            >
              {t('eventInbox.playbook.trigger')}
            </Button>
          </AlertDialogTrigger>
          <AlertDialogContent className="bg-background shadow-lg">
            <AlertDialogTitle>
              {card.label} · #{pr.number}
            </AlertDialogTitle>
            <div className="flex min-w-0 flex-col gap-2 text-xs">
              <label className="flex min-w-0 flex-col gap-1">
                <span className="font-medium text-foreground">
                  {t('eventInbox.playbook.selectLabel')}
                </span>
                <select
                  value={playbookId}
                  onChange={(event) =>
                    setPlaybookId(event.target.value as InboxPrPlaybookId)
                  }
                  className="min-w-0 rounded-md border border-border bg-background px-2 py-1 text-xs text-foreground"
                  data-testid="event-inbox-pr-playbook-select"
                >
                  {INBOX_PR_PLAYBOOKS.map((preset) => (
                    <option key={preset.id} value={preset.id}>
                      {t(preset.labelKey)}
                    </option>
                  ))}
                </select>
              </label>
              {modelOptions.length > 0 ? (
                <label className="flex min-w-0 flex-col gap-1">
                  <span className="font-medium text-foreground">
                    {t('eventInbox.playbook.modelLabel')}
                  </span>
                  <select
                    value={selectedModel}
                    onChange={(event) => setSelectedModel(event.target.value)}
                    className="min-w-0 rounded-md border border-border bg-background px-2 py-1 text-xs text-foreground"
                    data-testid="event-inbox-pr-model-select"
                  >
                    <option value="">
                      {t('eventInbox.playbook.keepSessionModel')}
                    </option>
                    {modelOptions.map((option) => (
                      <option key={option.id} value={option.id}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                  <span className="text-muted-foreground">
                    {t('eventInbox.playbook.transientHint')}
                  </span>
                </label>
              ) : null}
            </div>
            <AlertDialogDescription className="[overflow-wrap:anywhere]">
              {playbookPrompt}
            </AlertDialogDescription>
            <AlertDialogFooter>
              <AlertDialogCancel>
                {t('sidebar.sessionPrActionCancel')}
              </AlertDialogCancel>
              <AlertDialogAction
                data-testid="event-inbox-pr-playbook-send"
                onClick={() => void sendPlaybook()}
              >
                {t('editor.send')}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
      {error && <span role="alert">{error}</span>}
    </>
  );
}
