/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Fragment } from 'react';
import { ChevronRightIcon, ListTreeIcon } from 'lucide-react';
import {
  getStackMemberLabel,
  isStackBlockingCard,
  type SessionCard,
} from './overview-model';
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
          const name = getStackMemberLabel(member, sessionId);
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
                  title={name}
                >
                  {name} ({t('sessionsOverview.stackCurrent')})
                </span>
              ) : navigable && member ? (
                <button
                  type="button"
                  className={`${styles.stackBarMember} ${styles.stackBarButton}`}
                  data-web-shell-overview-side-stack-member={index + 1}
                  aria-label={t('sessionsOverview.stackMember', { name })}
                  title={name}
                  onClick={() => onNavigate(member)}
                >
                  {name}
                </button>
              ) : (
                <span
                  className={styles.stackBarMember}
                  data-web-shell-overview-side-stack-member={index + 1}
                  title={name}
                >
                  {name}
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
