/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useContext, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  useActions,
  useConnection,
  useWorkspace,
} from '@qwen-code/web-shell/daemon-react-sdk';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { McpAppGeneratedUiOwnerContext } from '../../mcpAppHostContext';
import {
  getSessionIdentity,
  isCurrentSession,
  type SessionCard,
} from '../overview/overview-model';
import { Checkbox } from '../ui/checkbox';
import {
  evaluateEventInboxSessionActions,
  inboxBatches,
  mutateInboxSessions,
  type EventInboxSessionMutation as Action,
} from './event-inbox-actions';
import type { EventInboxItem } from './event-inbox-types';
import type { EventInboxPanelProps } from './EventInboxPanel';
import { InboxBatchMenu, InboxBatchDialog, type InboxPlan } from './InboxBatch';

interface Props
  extends Pick<
    EventInboxPanelProps,
    'onOpenSession' | 'onCurrentSessionRemoved' | 'onSessionsDeleted'
  > {
  cards: SessionCard[];
  sessions: Map<string, DaemonSessionSummary>;
  visible: readonly EventInboxItem[];
  primary?: string;
  ready: (card: SessionCard) => boolean;
  duplicate: Set<string>;
  refresh: (cwd: string) => void;
  closeTarget: (keys: Set<string>) => void;
  acknowledge: (items: readonly EventInboxItem[]) => void;
  setError: (message: string | null) => void;
}

export function useInboxBatch(props: Props) {
  const { t } = useI18n();
  const { client } = useWorkspace();
  const connection = useConnection();
  const actions = useActions();
  const ui = useContext(McpAppGeneratedUiOwnerContext);
  const [busy, setBusy] = useState(false);
  const [plan, setPlan] = useState<InboxPlan>();
  const [checked, setChecked] = useState<Set<string>>();
  useLayoutEffect(() => {
    setPlan(undefined);
    setChecked(undefined);
  }, [client, props.primary]);
  const visible = useMemo(() => {
    const ids = new Map<string, string[]>();
    for (const item of props.visible) {
      if (!ids.has(item.entityKey)) ids.set(item.entityKey, []);
      ids.get(item.entityKey)!.push(item.id);
    }
    return ids;
  }, [props.visible]);
  const byKey = useMemo(
    () => new Map(props.cards.map((card) => [getSessionIdentity(card), card])),
    [props.cards],
  );
  const caps = (snapshot?: SessionCard) => {
    const key = snapshot && getSessionIdentity(snapshot);
    const card = key ? byKey.get(key) : undefined;
    if (!card) return undefined;
    return evaluateEventInboxSessionActions({
      card,
      session: props.sessions.get(getSessionIdentity(card)),
      trusted: props.ready(card),
      duplicate: props.duplicate.has(card.sessionId),
      features: connection.capabilities?.features ?? [],
    });
  };
  const selected = props.visible.filter((item) => checked?.has(item.id));
  useLayoutEffect(() => {
    if (checked && selected.length !== checked.size)
      setChecked(new Set(selected.map((item) => item.id)));
  }, [checked, selected]);
  const targets = (
    items: readonly EventInboxItem[],
    action: Action,
    merged = false,
  ) => {
    const unique = new Map<string, SessionCard>();
    for (const item of items) {
      const card = item.card && byKey.get(getSessionIdentity(item.card));
      if (
        card &&
        caps(card)?.[action] &&
        (!merged || card.hasPrMergedPendingCleanup)
      )
        unique.set(getSessionIdentity(card), card);
    }
    return [...unique.values()];
  };
  function request(item: EventInboxItem, action: Action) {
    if (busy || plan) return;
    const cards = targets([item], action);
    if (cards.length)
      setPlan({
        action,
        cards,
        merged: action === 'archive' && item.kind === 'pr_merged_cleanup',
      });
  }
  const latest = useRef({
    props,
    byKey,
    caps,
    connection,
    actions,
    client,
    visible,
  });
  const running = useRef(false);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    latest.current = {
      props,
      byKey,
      caps,
      connection,
      actions,
      client,
      visible,
    };
    return () => {
      mounted.current = false;
    };
  });
  async function execute(job: InboxPlan) {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    latest.current.props.setError(null);
    const { action, cards } = job;
    const failed = new Map(job.remaining?.failed);
    for (const card of cards) failed.delete(getSessionIdentity(card));
    const unavailable = t('sessionsOverview.actionUnavailable');
    const owners = new Set<string>();
    const deletedIds: string[] = [];
    const removedIdentities = new Set<string>();
    const removing = action === 'archive' || action === 'delete';
    const resolve = (snapshot: SessionCard) => {
      const now = latest.current;
      const key = getSessionIdentity(snapshot);
      const card = now.byKey.get(key);
      if (
        !mounted.current ||
        now.client !== client ||
        now.props.primary !== props.primary ||
        !card ||
        !now.caps(card)?.[action] ||
        (job.merged && !card.hasPrMergedPendingCleanup) ||
        (job.events && !now.visible.get(key)?.some((id) => job.events?.has(id)))
      ) {
        failed.set(key, unavailable);
        return [];
      }
      return [card];
    };
    try {
      const eligible = cards.flatMap(resolve);
      const startingConnection = latest.current.connection;
      const removingCurrent = removing
        ? eligible.find((card) =>
            isCurrentSession(
              card,
              startingConnection.sessionId,
              startingConnection.workspaceCwd || props.primary,
              startingConnection.sessionContext?.kind,
            ),
          )
        : undefined;
      if (removing || action === 'release')
        latest.current.props.closeTarget(
          new Set(eligible.map(getSessionIdentity)),
        );
      for (const batch of inboxBatches(eligible, action)) {
        let group = batch.flatMap(resolve);
        const first = group[0];
        if (!first) continue;
        owners.add(first.workspaceCwd);
        const current = latest.current;
        try {
          if (action === 'restore') {
            const restored = await current.actions.restoreWorktreeSession(
              first.sessionId,
              { workspaceCwd: first.workspaceCwd },
            );
            let handedOff = false;
            try {
              if (mounted.current && latest.current.client === client) {
                await latest.current.props.onOpenSession(
                  first.sessionId,
                  first.workspaceCwd,
                  undefined,
                  restored,
                  {
                    onRestoreAccepted: () => {
                      handedOff = true;
                    },
                  },
                );
              }
            } finally {
              if (!handedOff) {
                await restored.detach().catch((error: unknown) => {
                  console.warn(
                    '[web-shell] inbox restore detach failed:',
                    error,
                  );
                });
              }
            }
          } else if (action === 'cancel') {
            if (first.isCurrent && current.actions.cancel)
              await current.actions.cancel();
            else
              await client.cancel(
                first.sessionId,
                first.isCurrent ? current.connection.clientId : undefined,
                { cancelReason: 'user' },
              );
          } else if (action === 'release') {
            if (current.actions.releaseSession)
              await current.actions.releaseSession(first.sessionId);
            else await client.closeSession(first.sessionId);
          } else {
            const attached = group.find(
              (card) => card.sourceType === 'standalone' && card.isCurrent,
            );
            if (attached && current.connection.clientId) {
              await client.detachSession(
                attached.sessionId,
                current.connection.clientId,
              );
              group = group.flatMap(resolve);
              if (!group.length) continue;
            }
            const errors = await mutateInboxSessions(
              client,
              props.primary,
              group,
              action,
              unavailable,
              ui?.captureSessionDeletion.bind(ui),
              (ids) => {
                const doneSet = new Set(ids);
                for (const card of group) {
                  if (doneSet.has(card.sessionId)) {
                    removedIdentities.add(getSessionIdentity(card));
                  }
                }
                if (action === 'delete') {
                  deletedIds.push(...ids);
                }
              },
            );
            for (const [key, message] of errors) failed.set(key, message);
          }
        } catch (error) {
          for (const card of group)
            failed.set(
              getSessionIdentity(card),
              error instanceof Error ? error.message : String(error),
            );
        }
      }
      if (deletedIds.length > 0) {
        latest.current.props.onSessionsDeleted?.(
          Array.from(new Set(deletedIds)),
        );
      }
      if (!mounted.current || latest.current.client !== client) return;
      const removed =
        removingCurrent &&
        removedIdentities.has(getSessionIdentity(removingCurrent))
          ? removingCurrent
          : undefined;
      if (removed) {
        try {
          if (
            (await latest.current.props.onCurrentSessionRemoved?.({
              sessionId: removed.sessionId,
              workspaceCwd: removed.workspaceCwd,
            })) === false
          )
            latest.current.props.setError(t('sidebar.newSessionFailed'));
        } catch {
          latest.current.props.setError(t('sidebar.newSessionFailed'));
        }
      }
    } finally {
      running.current = false;
      if (mounted.current) setBusy(false);
      if (
        mounted.current &&
        latest.current.client === client &&
        latest.current.props.primary === props.primary
      ) {
        const original = job.remaining ?? job;
        setPlan(
          failed.size
            ? {
                ...original,
                cards: original.cards.filter((card) =>
                  failed.has(getSessionIdentity(card)),
                ),
                failed,
              }
            : undefined,
        );
        if (job.events)
          setChecked((prevChecked) =>
            prevChecked
              ? new Set(
                  latest.current.props.visible
                    .filter(
                      (item) =>
                        prevChecked.has(item.id) && failed.has(item.entityKey),
                    )
                    .map((item) => item.id),
                )
              : prevChecked,
          );
        for (const owner of owners) latest.current.props.refresh(owner);
      }
    }
  }
  return {
    busy,
    caps,
    selecting: !!checked,
    request,
    menu: (props.visible.length > 0 || checked) && (
      <InboxBatchMenu
        busy={busy}
        selecting={!!checked}
        toggle={() => setChecked(checked ? undefined : new Set())}
        items={checked ? selected : props.visible}
        targets={targets}
        onPlan={setPlan}
        onAck={(items) => {
          props.acknowledge(items);
          setChecked(undefined);
        }}
      />
    ),
    checkbox: (item: EventInboxItem) =>
      checked &&
      visible.get(item.entityKey)?.includes(item.id) && (
        <Checkbox
          data-testid="event-inbox-check"
          disabled={busy}
          aria-label={t('sessionsOverview.subSessions.selectRow', {
            name: item.card?.label ?? item.entityKey,
          })}
          checked={checked.has(item.id)}
          onClick={(event) => event.stopPropagation()}
          onCheckedChange={(value) => {
            const next = new Set(checked);
            if (value) next.add(item.id);
            else next.delete(item.id);
            setChecked(next);
          }}
        />
      ),
    dialog: plan && (
      <InboxBatchDialog
        plan={plan}
        busy={busy}
        close={() => setPlan(plan.remaining)}
        confirm={(job) => void execute(job)}
        retry={setPlan}
      />
    ),
  };
}
