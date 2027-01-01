/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Fragment } from 'react';
import { ChevronRightIcon, ListTreeIcon } from 'lucide-react';
import { describeCompactPrStatus } from '../SessionPrBadge';
import { SessionPrStateIcon } from '../SessionPrStateIcon';
import { selectStackMemberDeliveryPr } from '../sidebar/session-stack';
import { isStackBlockingCard, type SessionCard } from './overview-model';
import { canOpenCardInSidePane } from './overview-side-session-model';
import styles from './OverviewSideSessionPane.module.css';

type Translate = (
  key: string,
  vars?: Record<string, string | number>,
) => string;

export function OverviewSideStackBar({
  card,
  cardsById,
  onNavigate,
  t,
}: {
  card: SessionCard;
  cardsById: ReadonlyMap<string, SessionCard>;
  onNavigate: (card: SessionCard) => void;
  t: Translate;
}) {
  const stack = card.stack;
  if (!stack) return null;
  const position = `${stack.stackPosition}/${stack.stackSize}`;
  const positionLabel = t('sessionsOverview.stackPosition', {
    position: stack.stackPosition,
    count: stack.stackSize,
  });
  const blockedUpstreamCount = card.stackImpact?.blockedUpstreamCount ?? 0;
  const downstreamCount = card.stackImpact?.downstreamCount ?? 0;
  const showDownstream = downstreamCount > 0 && isStackBlockingCard(card);
  return (
    <div
      className={styles.stackBar}
      role="group"
      aria-label={positionLabel}
      data-web-shell-overview-side-stack
      data-web-shell-overview-side-stack-position={position}
    >
      <span className={styles.stackBarTitle}>
        <ListTreeIcon className="size-3 shrink-0" aria-hidden="true" />
        <span>{positionLabel}</span>
      </span>
      <div
        className={styles.stackBarChain}
        data-web-shell-overview-side-stack-chain
      >
        {stack.stackChain.map((sessionId, index) => {
          const member = cardsById.get(sessionId);
          const current = sessionId === card.sessionId;
          const pr = selectStackMemberDeliveryPr(member?.prs);
          const name = pr
            ? `#${pr.number}`
            : member?.label || sessionId.slice(0, 8);
          const prStatus = pr
            ? describeCompactPrStatus(sessionId, pr, t)
            : undefined;
          const memberSummary = prStatus?.summary
            ? `${name} · ${prStatus.summary}`
            : name;
          const prIcon = pr ? (
            <SessionPrStateIcon state={pr.state} isDraft={prStatus?.isDraft} />
          ) : null;
          const blockingDot = prStatus?.blockingSignal ? (
            <span
              className={`${styles.stackBarSignalDot} ${
                prStatus.blockingSignal.tone === 'danger'
                  ? styles.stackBarSignalDanger
                  : styles.stackBarSignalWarning
              }`}
              data-web-shell-overview-side-stack-signal={
                prStatus.blockingSignal.kind
              }
              data-pr-tone={prStatus.blockingSignal.tone}
              aria-hidden="true"
            />
          ) : null;
          const navigable = Boolean(
            member && !current && canOpenCardInSidePane(member),
          );
          return (
            <Fragment key={sessionId}>
              {index > 0 && (
                <ChevronRightIcon
                  className={styles.stackBarSep}
                  aria-hidden="true"
                />
              )}
              {current ? (
                <span
                  className={`${styles.stackBarMember} ${styles.stackBarCurrent}`}
                  aria-current="true"
                  data-web-shell-overview-side-stack-current
                  data-web-shell-overview-side-stack-member={index + 1}
                  title={memberSummary}
                >
                  {prIcon}
                  {name} ({t('sessionsOverview.stackCurrent')}){blockingDot}
                </span>
              ) : navigable && member ? (
                <button
                  type="button"
                  className={`${styles.stackBarMember} ${styles.stackBarButton}`}
                  data-web-shell-overview-side-stack-member={index + 1}
                  aria-label={t('sessionsOverview.stackMember', {
                    name: memberSummary,
                  })}
                  title={memberSummary}
                  onClick={() => onNavigate(member)}
                >
                  {prIcon}
                  {name}
                  {blockingDot}
                </button>
              ) : (
                <span
                  className={styles.stackBarMember}
                  data-web-shell-overview-side-stack-member={index + 1}
                  title={memberSummary}
                >
                  {prIcon}
                  {name}
                  {blockingDot}
                </span>
              )}
            </Fragment>
          );
        })}
      </div>
      {(blockedUpstreamCount > 0 || showDownstream) && (
        <span className={styles.stackBarImpact}>
          {blockedUpstreamCount > 0 && (
            <span
              className={styles.stackBarBadge}
              data-web-shell-overview-side-waiting-upstream={
                blockedUpstreamCount
              }
            >
              {t('sessionsOverview.waitingUpstream')}
            </span>
          )}
          {showDownstream && (
            <span
              className={styles.stackBarBadge}
              data-web-shell-overview-side-downstream-impact={downstreamCount}
            >
              {t('sessionsOverview.downstreamImpactCount', {
                count: downstreamCount,
              })}
            </span>
          )}
        </span>
      )}
    </div>
  );
}
