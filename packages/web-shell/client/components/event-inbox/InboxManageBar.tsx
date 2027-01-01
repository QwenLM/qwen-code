/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import {
  createInboxLearningClient,
  type DaemonClient,
  type DaemonInboxAgentSettingsView,
  type DaemonInboxManageResponse,
} from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { errorStatus } from './inbox-error-status';
import { ReplaySummaryBlock } from './ReplaySummaryBlock';

const row = 'flex min-w-0 flex-wrap items-center gap-1.5';

export function InboxManageBar({
  client,
  view,
  settingsDirty,
  onSettingsUpdated,
  onApplied,
  onConflictRefresh,
  onUnavailable,
}: {
  client: DaemonClient;
  view: DaemonInboxAgentSettingsView;
  settingsDirty?: boolean;
  onSettingsUpdated: (view: DaemonInboxAgentSettingsView) => void;
  onApplied: () => void;
  onConflictRefresh: (signal?: AbortSignal) => Promise<void>;
  onUnavailable: () => void;
}) {
  const { t } = useI18n();
  const label = (key: string) => t(`eventInbox.learning.${key}`);
  const learning = useMemo(() => createInboxLearningClient(client), [client]);
  const [message, setMessage] = useState('');
  const [reply, setReply] = useState<DaemonInboxManageResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{
    kind: 'status' | 'alert';
    text: string;
  } | null>(null);
  const controllerRef = useRef<AbortController | null>(null);
  const conversationIdRef = useRef(`inbox-manage-${Date.now().toString(36)}`);
  const savedMode = view.unavailableModels?.mode ?? view.settings.mode;
  const availableModels = new Set(view.modelServiceIds);
  const policyWriteBlocked =
    savedMode !== 'off' &&
    (Boolean(view.unavailableModels) ||
      (view.settings.modelPools ?? []).some((pool) =>
        pool.members.some(
          (member) => !availableModels.has(member.modelServiceId),
        ),
      ));
  const blockedManageOperation =
    policyWriteBlocked &&
    reply?.kind === 'proposal' &&
    (reply.proposal.operation === 'upsert_policy' ||
      reply.proposal.operation === 'disable_policy' ||
      reply.proposal.operation === 'rollback_policy' ||
      (reply.proposal.operation === 'apply_proposal' &&
        reply.proposal.replayReport !== undefined));

  useEffect(() => () => controllerRef.current?.abort(), []);

  async function submitMessage() {
    const text = message.trim();
    if (!text || busy) return;
    controllerRef.current?.abort();
    const ctrl = new AbortController();
    controllerRef.current = ctrl;
    setBusy(true);
    setNotice(null);
    try {
      const response = await learning.askInboxAgentManager(
        {
          message: text,
          conversationId: conversationIdRef.current,
          ...(view.settings.workspaceIds.length === 1
            ? { workspaceId: view.settings.workspaceIds[0] }
            : {}),
        },
        ctrl.signal,
      );
      if (ctrl.signal.aborted) return;
      setReply(response);
      setMessage('');
    } catch (error) {
      if (ctrl.signal.aborted) return;
      const status = errorStatus(error);
      if (status === 404) {
        onUnavailable();
        return;
      }
      setNotice({
        kind: 'alert',
        text: label(status === 403 ? 'forbidden' : 'failed'),
      });
    } finally {
      if (!ctrl.signal.aborted) setBusy(false);
    }
  }

  async function applyProposal(proposalId: string, settingsRevision: number) {
    if (busy) return;
    controllerRef.current?.abort();
    const ctrl = new AbortController();
    controllerRef.current = ctrl;
    setBusy(true);
    setNotice(null);
    try {
      const result = await learning.applyInboxAgentProposal(
        {
          proposalId,
          settingsRevision,
        },
        ctrl.signal,
      );
      if (ctrl.signal.aborted) return;
      if (result.settingsView) {
        onSettingsUpdated(result.settingsView);
      }
      setReply(null);
      setNotice({ kind: 'status', text: label('manageApplied') });
      onApplied();
    } catch (error) {
      if (ctrl.signal.aborted) return;
      const status = errorStatus(error);
      if (status === 404) {
        onUnavailable();
        return;
      }
      if (status === 409) {
        setReply(null);
        setNotice({ kind: 'alert', text: label('conflict') });
        try {
          await onConflictRefresh(ctrl.signal);
        } catch {
          // Preserve conflict alert.
        }
        return;
      }
      setNotice({
        kind: 'alert',
        text: label(status === 403 ? 'forbidden' : 'failed'),
      });
    } finally {
      if (!ctrl.signal.aborted) setBusy(false);
    }
  }

  return (
    <div
      className="flex min-h-0 min-w-0 max-w-full flex-col gap-2 overflow-y-auto overscroll-contain border-t pt-2 text-xs [overflow-wrap:anywhere]"
      data-testid="inbox-manage-bar"
    >
      {notice && (
        <p
          role={notice.kind === 'alert' ? 'alert' : 'status'}
          className={
            notice.kind === 'alert'
              ? 'shrink-0 rounded-md border border-destructive/40 bg-destructive/10 p-2 text-destructive'
              : 'shrink-0 rounded-md bg-muted p-2'
          }
          data-testid="inbox-manage-notice"
        >
          {notice.text}
        </p>
      )}

      {reply && (
        <div
          className={`flex max-h-72 min-w-0 max-w-full flex-col gap-2 rounded-md border bg-background p-2.5 ${reply.kind === 'proposal' ? 'min-h-40' : ''}`}
          data-testid={
            reply.kind === 'answer'
              ? 'inbox-manage-answer'
              : 'inbox-manage-proposal'
          }
        >
          <div className={`${row} shrink-0`}>
            <strong>
              {label(
                reply.kind === 'answer'
                  ? 'manageAnswerTitle'
                  : 'manageProposalTitle',
              )}
            </strong>
            {reply.kind === 'proposal' && (
              <Badge variant="secondary">
                {label(`op_${reply.proposal.operation}`)}
              </Badge>
            )}
            <Button
              type="button"
              size="xs"
              variant="ghost"
              className="ms-auto"
              disabled={busy}
              onClick={() => setReply(null)}
            >
              {label('manageClose')}
            </Button>
          </div>

          {reply.kind === 'answer' ? (
            <div className="min-h-16 flex-1 space-y-2 overflow-y-auto">
              <p className="whitespace-pre-wrap">{reply.answer}</p>
              <div className={row} data-testid="inbox-manage-citations">
                <span className="text-muted-foreground">
                  {label('manageCitations')}:
                </span>
                {reply.citations.caseIds.map((id) => (
                  <Badge key={`case:${id}`} variant="outline">
                    case:{id}
                  </Badge>
                ))}
                {reply.citations.episodeIds.map((id) => (
                  <Badge key={`ep:${id}`} variant="outline">
                    episode:{id}
                  </Badge>
                ))}
                {reply.citations.policyIds.map((id) => (
                  <Badge key={`pol:${id}`} variant="outline">
                    policy:{id}
                  </Badge>
                ))}
              </div>
            </div>
          ) : (
            <>
              <div
                className="min-h-16 flex-1 space-y-2 overflow-y-auto"
                data-testid="inbox-manage-proposal-body"
              >
                <p className="whitespace-pre-wrap">{reply.proposal.summary}</p>
                {reply.proposal.diffPreview && (
                  <pre className="max-w-full overflow-x-auto whitespace-pre-wrap break-words rounded bg-muted p-2 font-mono text-[11px]">
                    {reply.proposal.diffPreview}
                  </pre>
                )}
                {reply.proposal.replayReport && (
                  <ReplaySummaryBlock
                    summary={reply.proposal.replayReport}
                    detailedReport={reply.proposal.replayReport}
                  />
                )}
                <p className="text-[11px] text-muted-foreground">
                  {label('manageExpires')}:{' '}
                  {new Date(reply.proposal.expiresAt).toLocaleTimeString()}
                </p>
              </div>
              {blockedManageOperation && (
                <p
                  id="inbox-manage-policy-write-blocked"
                  role="status"
                  className="text-[11px] text-muted-foreground"
                  data-testid="inbox-manage-blocked"
                >
                  {label('repairModelsForPolicy')}
                </p>
              )}
              {settingsDirty && (
                <p
                  id="inbox-manage-settings-dirty"
                  role="status"
                  className="text-[11px] text-muted-foreground"
                  data-testid="inbox-manage-dirty-blocked"
                >
                  {label('manageDraftDirty')}
                </p>
              )}
              <div className={`${row} shrink-0 border-t pt-2`}>
                <Button
                  type="button"
                  size="sm"
                  data-testid="inbox-manage-confirm"
                  aria-describedby={
                    blockedManageOperation
                      ? 'inbox-manage-policy-write-blocked'
                      : settingsDirty
                        ? 'inbox-manage-settings-dirty'
                        : undefined
                  }
                  disabled={busy || blockedManageOperation || settingsDirty}
                  onClick={() =>
                    void applyProposal(
                      reply.proposal.id,
                      reply.proposal.settingsRevision,
                    )
                  }
                >
                  {label('manageApply')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-testid="inbox-manage-cancel"
                  disabled={busy}
                  onClick={() => setReply(null)}
                >
                  {label('cancelEdit')}
                </Button>
              </div>
            </>
          )}
        </div>
      )}

      <form
        className="flex min-w-0 max-w-full shrink-0 gap-1.5"
        onSubmit={(event) => {
          event.preventDefault();
          void submitMessage();
        }}
      >
        <Input
          className="h-8 min-w-0 flex-1"
          aria-label={label('manageLabel')}
          placeholder={label('managePlaceholder')}
          value={message}
          disabled={busy}
          onChange={(e) => setMessage(e.target.value)}
        />
        <Button type="submit" size="sm" disabled={busy || !message.trim()}>
          {busy ? t('common.loading') : label('manageSend')}
        </Button>
      </form>
    </div>
  );
}
