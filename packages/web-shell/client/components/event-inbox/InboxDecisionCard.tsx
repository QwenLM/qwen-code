/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState } from 'react';
import type {
  DaemonInboxCaseChoice,
  DaemonInboxCaseDetail,
  DaemonInboxDecision,
} from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import styles from './InboxDecisionCard.module.css';

type Props = {
  detail: DaemonInboxCaseDetail;
  busy: boolean;
  onDecide: (
    choice: DaemonInboxCaseChoice['choice'],
    sessionId?: string,
  ) => void;
  settingsRevision?: number;
  unconfirmed?: boolean;
};

function canApprove(proposal: DaemonInboxDecision) {
  switch (proposal.action) {
    case 'dispatch_playbook':
      return (
        !!proposal.targetSessionId?.trim() && !!proposal.playbookId?.trim()
      );
    case 'archive_session':
    case 'resume_session':
      return !!proposal.targetSessionId?.trim();
    case 'create_session':
      return !proposal.targetSessionId;
    case 'complete_case':
    case 'dismiss_event':
      return true;
    default:
      return false;
  }
}

function Redirect({
  busy,
  locked,
  onDecide,
}: Pick<Props, 'busy' | 'onDecide'> & { locked?: boolean }) {
  const { t } = useI18n();
  const [session, setSession] = useState('');
  return (
    <div className="flex flex-wrap gap-1">
      <Input
        className="h-8 min-w-0 flex-1 basis-36"
        value={session}
        disabled={busy || locked}
        aria-label={t('eventInbox.scheduler.session')}
        placeholder={t('eventInbox.scheduler.session')}
        onChange={(e) => setSession(e.target.value)}
      />
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={busy || locked || !session.trim()}
        onClick={() => onDecide('redirect', session.trim())}
      >
        {t('eventInbox.scheduler.redirect')}
      </Button>
    </div>
  );
}

export function InboxDecisionCard({
  detail,
  busy,
  onDecide,
  settingsRevision,
  unconfirmed,
}: Props) {
  const { t } = useI18n();
  const label = (key: string) => t(`eventInbox.decision.${key}`);
  const scheduler = (key: string) => t(`eventInbox.scheduler.${key}`);
  const item = detail.case;
  const proposal = item.decision;
  const awaiting = item.state === 'awaiting_user';
  const last = detail.history.at(-1);
  const diagnosisReady =
    awaiting && !proposal && last?.reason === 'readonly_diagnosis_ready';
  const readOnlyDispatch =
    proposal?.action === 'dispatch_playbook' &&
    proposal.playbookId === 'diagnose_pr_readonly';
  const rejected =
    last?.reason === 'reject' && last.decisionId === proposal?.id;
  const actionable =
    awaiting &&
    proposal &&
    (rejected || proposal.caseRevision === item.revision);
  const choices = rejected
    ? (['cancel'] as const)
    : (['accept', 'reject', 'defer', 'cancel'] as const);
  const approvable =
    !rejected &&
    !unconfirmed &&
    proposal &&
    canApprove(proposal) &&
    settingsRevision !== undefined &&
    proposal.settingsRevision === settingsRevision;
  return (
    <article
      className={`${styles.card} space-y-2 rounded-md border p-3 text-sm`}
      aria-busy={busy}
    >
      <strong>
        {item.title} · {scheduler(item.state)}
      </strong>
      {diagnosisReady && (
        <p className="font-medium">{label('diagnosisReady')}</p>
      )}
      <p className={diagnosisReady ? 'whitespace-pre-wrap' : undefined}>
        {item.summary}
      </p>
      {readOnlyDispatch && (
        <p className="font-medium">{label('readOnlyDispatch')}</p>
      )}
      <dl className={styles.facts}>
        <dt>{label('workspace')}</dt>
        <dd>
          <bdi>{item.workspaceId}</bdi>
        </dd>
        {item.sessionId && (
          <>
            <dt>{label('related')}</dt>
            <dd>
              <bdi>{item.sessionId}</bdi>
            </dd>
          </>
        )}
        {proposal && (
          <>
            <dt>{label('action')}</dt>
            <dd className="font-medium">
              {[
                'defer',
                'escalate_human',
                'archive_session',
                'dispatch_playbook',
              ].includes(proposal.action)
                ? t(`eventInbox.agent.kind.${proposal.action}`)
                : label(proposal.action)}
            </dd>
            {proposal.targetSessionId && (
              <>
                <dt>{scheduler('session')}</dt>
                <dd>
                  <bdi>{proposal.targetSessionId}</bdi>
                </dd>
              </>
            )}
            {proposal.playbookId && (
              <>
                <dt>{label('playbook')}</dt>
                <dd>
                  <bdi>{proposal.playbookId}</bdi>
                </dd>
              </>
            )}
            <dt>{label('reason')}</dt>
            <dd>{proposal.reason || '—'}</dd>
            <dt>{label('outcome')}</dt>
            <dd>{proposal.expectedOutcome || '—'}</dd>
          </>
        )}
        {item.policyIds.length > 0 && (
          <>
            <dt>{label('policies')}</dt>
            <dd>{item.policyIds.join(', ')}</dd>
          </>
        )}
        <dt>{scheduler('evidence')}</dt>
        <dd>
          {item.eventRefs.map(({ id, version }, i) => (
            <div key={i} dir="ltr">
              {id} @ {version}
            </div>
          ))}
        </dd>
      </dl>
      {awaiting && !actionable && !diagnosisReady && (
        <p>{label('unavailable')}</p>
      )}
      {actionable && (
        <>
          <p className="text-xs text-muted-foreground">
            {approvable && label('approval')}{' '}
            {label(rejected ? 'rejected' : 'alternatives')}
          </p>
          <div className="flex flex-wrap gap-1">
            {choices.map((choice) =>
              choice === 'accept' && !approvable ? null : (
                <Button
                  type="button"
                  key={choice}
                  size="sm"
                  variant={choice === 'accept' ? 'default' : 'outline'}
                  disabled={busy}
                  onClick={() => onDecide(choice)}
                >
                  {scheduler(choice)}
                </Button>
              ),
            )}
          </div>
          <Redirect
            key={JSON.stringify([
              item.workspaceId,
              item.id,
              item.revision,
              proposal.id,
            ])}
            busy={busy}
            locked={Boolean(unconfirmed)}
            onDecide={onDecide}
          />
        </>
      )}
    </article>
  );
}
