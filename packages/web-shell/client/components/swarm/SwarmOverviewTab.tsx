/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useMemo, useState } from 'react';
import { ChevronDownIcon, ChevronRightIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import {
  getSwarmMemberColor,
  isWorkItemInReview,
  isWorkItemVerificationFailed,
  isWorkItemVerifiedDone,
  projectOverview,
  summarizeOneLine,
} from './swarm-helpers';
import type { SwarmHydratedSnapshot } from './swarm-types';
import styles from './SwarmPanel.module.css';

export interface SwarmOverviewTabProps {
  snapshot: SwarmHydratedSnapshot;
  selectedMember: string | null;
  onSelectMember: (memberName: string | null) => void;
  onJumpToPost: (seq: number) => void;
}

function threadStatusTone(
  status: 'done' | 'moving' | 'blocked' | 'queued',
): 'done' | 'live' | 'attention' | 'idle' {
  switch (status) {
    case 'done':
      return 'done';
    case 'moving':
      return 'live';
    case 'blocked':
      return 'attention';
    case 'queued':
      return 'idle';
  }
}

export function SwarmOverviewTab({
  snapshot,
  selectedMember,
  onSelectMember,
  onJumpToPost,
}: SwarmOverviewTabProps) {
  const { t } = useI18n();
  const [expandedThreads, setExpandedThreads] = useState<
    Record<string, boolean>
  >({});

  const overview = useMemo(
    () =>
      projectOverview(
        snapshot,
        selectedMember,
        t('swarm.overview.otherThread'),
      ),
    [selectedMember, snapshot, t],
  );

  const memberByLower = useMemo(
    () =>
      new Map(snapshot.members.map((m) => [m.name.toLowerCase(), m] as const)),
    [snapshot.members],
  );

  const toggleThread = (threadId: string) => {
    setExpandedThreads((prev) => ({ ...prev, [threadId]: !prev[threadId] }));
  };

  const donePct =
    overview.totalTasks > 0
      ? (overview.verifiedDoneTasks / overview.totalTasks) * 100
      : 0;
  const reviewPct =
    overview.totalTasks > 0
      ? (overview.inReviewTasks / overview.totalTasks) * 100
      : 0;
  const runningPct =
    overview.totalTasks > 0
      ? (overview.runningTasks / overview.totalTasks) * 100
      : 0;

  const completionPct =
    overview.totalTasks > 0
      ? Math.round((overview.verifiedDoneTasks / overview.totalTasks) * 100)
      : 0;

  return (
    <>
      <section className={styles.heroCard} data-testid="swarm-goal-card">
        <div className={styles.sectionHeaderRow}>
          <span className={styles.sectionEyebrow}>
            {t('swarm.overview.goalLabel')}
          </span>
          {overview.totalTasks > 0 && (
            <span className={styles.progressPct}>{completionPct}%</span>
          )}
        </div>
        <h3 className={styles.goalTitle}>{overview.goalTitle}</h3>
        {overview.goalSummary && (
          <p className={styles.goalSummary}>{overview.goalSummary}</p>
        )}

        {overview.totalTasks > 0 && (
          <div
            className={styles.sectionBlock}
            data-testid="swarm-progress-card"
          >
            <div className={styles.progressHeader}>
              <span
                className={styles.sectionTitle}
                data-testid="swarm-progress-label"
              >
                {t('swarm.overview.progressLabel', {
                  done: overview.verifiedDoneTasks,
                  total: overview.totalTasks,
                })}
              </span>
              <span
                className={styles.subtleMeta}
                data-testid="swarm-open-threads"
              >
                {t('swarm.overview.openThreads', {
                  count: overview.openThreadsCount,
                })}
              </span>
            </div>

            <div className={styles.progressTrack} aria-hidden="true">
              {donePct > 0 && (
                <span
                  className={styles.progressFillDone}
                  style={{ width: `${donePct}%` }}
                />
              )}
              {reviewPct > 0 && (
                <span
                  className={styles.progressFillReview}
                  style={{ width: `${reviewPct}%` }}
                />
              )}
              {runningPct > 0 && (
                <span
                  className={styles.progressFillRunning}
                  style={{ width: `${runningPct}%` }}
                />
              )}
            </div>

            {(overview.inReviewTasks > 0 ||
              overview.verificationFailedTasks > 0 ||
              overview.blockedTasks > 0) && (
              <div className={styles.metricsRow}>
                {overview.inReviewTasks > 0 && (
                  <span
                    className={styles.metricChip}
                    data-tone="attention"
                    data-testid="swarm-metric-in-review"
                  >
                    {t('swarm.overview.metricInReview', {
                      count: overview.inReviewTasks,
                    })}
                  </span>
                )}
                {overview.verificationFailedTasks > 0 && (
                  <span
                    className={styles.metricChip}
                    data-tone="error"
                    data-testid="swarm-metric-failed"
                  >
                    {t('swarm.overview.metricFailed', {
                      count: overview.verificationFailedTasks,
                    })}
                  </span>
                )}
                {overview.blockedTasks > 0 && (
                  <span
                    className={styles.metricChip}
                    data-tone="attention"
                    data-testid="swarm-metric-blocked"
                  >
                    {t('swarm.overview.metricBlocked', {
                      count: overview.blockedTasks,
                    })}
                  </span>
                )}
              </div>
            )}
          </div>
        )}
      </section>

      <section className={styles.sectionBlock} data-testid="swarm-running-card">
        <div className={styles.sectionRuleHeader}>
          <span className={styles.sectionEyebrow}>
            {t('swarm.overview.focusTitle', {
              count: overview.runningFocus.length,
            })}
          </span>
          <span className={styles.sectionRuleLine} aria-hidden="true" />
        </div>
        {overview.runningFocus.length === 0 ? (
          <p className={styles.itemDescription}>
            {t('swarm.overview.noRunning')}
          </p>
        ) : (
          <div className={styles.runningList}>
            {overview.runningFocus.map((item) => {
              const blocked = item.workItem?.status === 'blocked';
              const itemTone = item.verificationFailed
                ? 'error'
                : blocked || item.awaitingApproval || item.inReview
                  ? 'attention'
                  : 'live';
              return (
                <article
                  key={item.id}
                  className={styles.runningItem}
                  data-tone={itemTone}
                  data-testid={`swarm-running-${item.id}`}
                >
                  <div className={styles.runningItemTop}>
                    <span className={styles.itemTitle}>{item.title}</span>
                    <div className={styles.badgeRow}>
                      {blocked && (
                        <span
                          className={styles.statePill}
                          data-tone="attention"
                        >
                          {t('swarm.overview.threadStatus.blocked')}
                        </span>
                      )}
                      {item.awaitingApproval && (
                        <span
                          className={styles.statePill}
                          data-tone="attention"
                        >
                          {t('swarm.overview.badgeAwaitingApproval')}
                        </span>
                      )}
                      {item.inReview && (
                        <span
                          className={styles.statePill}
                          data-tone="attention"
                          data-testid={`swarm-running-${item.id}-review`}
                        >
                          {item.workItem?.verificationState === 'pending'
                            ? t('swarm.overview.badgeAwaitingVerification')
                            : t('swarm.overview.badgeInReview')}
                        </span>
                      )}
                      {item.verificationFailed && (
                        <span className={styles.statePill} data-tone="error">
                          {t('swarm.overview.badgeVerificationFailed')}
                        </span>
                      )}
                    </div>
                  </div>
                  {item.activity && (
                    <p className={styles.itemDescription}>{item.activity}</p>
                  )}
                  {item.ownerNames.length > 0 && (
                    <div className={styles.badgeRow}>
                      {item.ownerNames.map((ownerName) => {
                        const member = memberByLower.get(
                          ownerName.toLowerCase(),
                        );
                        const color = member
                          ? getSwarmMemberColor(member)
                          : getSwarmMemberColor({
                              name: ownerName,
                              role: 'worker',
                            });
                        return (
                          <span key={ownerName} className={styles.ownerBadge}>
                            <span
                              className={styles.avatarDot}
                              style={{ backgroundColor: color }}
                              aria-hidden="true"
                            />
                            @{ownerName}
                          </span>
                        );
                      })}
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        )}
      </section>

      {overview.hasPlan ? (
        overview.threads.length > 0 && (
          <section className={styles.sectionBlock}>
            <div className={styles.sectionRuleHeader}>
              <span className={styles.sectionEyebrow}>
                {t('swarm.overview.threadsHeading')}
              </span>
              <span className={styles.sectionRuleLine} aria-hidden="true" />
            </div>
            <div className={styles.threadList}>
              {overview.threads.map((thread) => {
                const isOpen = Boolean(expandedThreads[thread.id]);
                const tDone =
                  thread.totalCount > 0
                    ? (thread.doneCount / thread.totalCount) * 100
                    : 0;
                const tReview =
                  thread.totalCount > 0
                    ? (thread.inReviewCount / thread.totalCount) * 100
                    : 0;
                const tRunning =
                  thread.totalCount > 0
                    ? (thread.runningCount / thread.totalCount) * 100
                    : 0;
                return (
                  <div
                    key={thread.id}
                    className={styles.threadCard}
                    data-testid={`swarm-thread-${thread.id}`}
                  >
                    <button
                      type="button"
                      className={styles.threadToggle}
                      aria-expanded={isOpen}
                      onClick={() => toggleThread(thread.id)}
                    >
                      <div className={styles.threadMain}>
                        <div className={styles.threadTitleRow}>
                          {isOpen ? (
                            <ChevronDownIcon
                              className={styles.threadChevron}
                              aria-hidden="true"
                            />
                          ) : (
                            <ChevronRightIcon
                              className={styles.threadChevron}
                              aria-hidden="true"
                            />
                          )}
                          <span className={styles.threadName}>
                            {thread.title}
                          </span>
                        </div>
                        <div
                          className={styles.progressTrack}
                          aria-hidden="true"
                        >
                          {tDone > 0 && (
                            <span
                              className={styles.progressFillDone}
                              style={{ width: `${tDone}%` }}
                            />
                          )}
                          {tReview > 0 && (
                            <span
                              className={styles.progressFillReview}
                              style={{ width: `${tReview}%` }}
                            />
                          )}
                          {tRunning > 0 && (
                            <span
                              className={styles.progressFillRunning}
                              style={{ width: `${tRunning}%` }}
                            />
                          )}
                        </div>
                      </div>
                      <div className={styles.threadRight}>
                        <span className={styles.threadRatio}>
                          {thread.doneCount}/{thread.totalCount}
                        </span>
                        <span
                          className={styles.statePill}
                          data-tone={threadStatusTone(thread.status)}
                        >
                          {t(`swarm.overview.threadStatus.${thread.status}`)}
                        </span>
                      </div>
                    </button>

                    {isOpen && (
                      <div className={styles.threadItems}>
                        {thread.items.map((item) => {
                          const verified = isWorkItemVerifiedDone(item);
                          const inReview = isWorkItemInReview(item);
                          const failed = isWorkItemVerificationFailed(item);
                          return (
                            <div
                              key={item.id}
                              className={styles.threadWorkItem}
                              data-testid={`swarm-workitem-${item.id}`}
                            >
                              <div className={styles.runningItemTop}>
                                <span className={styles.itemTitle}>
                                  {item.title}
                                </span>
                                <div className={styles.badgeRow}>
                                  {!verified && item.status === 'blocked' && (
                                    <span
                                      className={styles.statePill}
                                      data-tone="attention"
                                    >
                                      {t('swarm.overview.threadStatus.blocked')}
                                    </span>
                                  )}
                                  {verified && (
                                    <span
                                      className={styles.statePill}
                                      data-tone="done"
                                    >
                                      {t('swarm.overview.badgeVerified')}
                                    </span>
                                  )}
                                  {inReview && (
                                    <span
                                      className={styles.statePill}
                                      data-tone="attention"
                                    >
                                      {item.verificationState === 'pending'
                                        ? t(
                                            'swarm.overview.badgeAwaitingVerification',
                                          )
                                        : t('swarm.overview.badgeInReview')}
                                    </span>
                                  )}
                                  {failed && (
                                    <span
                                      className={styles.statePill}
                                      data-tone="error"
                                    >
                                      {t(
                                        'swarm.overview.badgeVerificationFailed',
                                      )}
                                    </span>
                                  )}
                                </div>
                              </div>
                              {!verified &&
                                item.status === 'blocked' &&
                                item.blockedReason && (
                                  <p className={styles.itemDescription}>
                                    {item.blockedReason}
                                  </p>
                                )}
                              {item.owners.length > 0 && (
                                <div className={styles.badgeRow}>
                                  {item.owners.map((owner) => (
                                    <span
                                      key={owner}
                                      className={styles.ownerBadge}
                                    >
                                      @{owner}
                                    </span>
                                  ))}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </section>
        )
      ) : (
        <div
          className={styles.emptyCard}
          role="status"
          data-testid="swarm-no-plan-notice"
        >
          {t('swarm.overview.noPlanNotice')}
        </div>
      )}

      <section className={styles.teamStrip} data-testid="swarm-the-team-strip">
        <div className={styles.sectionRuleHeader}>
          <span className={styles.sectionEyebrow}>
            {t('swarm.overview.theTeamHeading')}
          </span>
          <span className={styles.sectionRuleLine} aria-hidden="true" />
        </div>

        <div className={styles.coordinatorCard}>
          <div className={styles.coordinatorHeader}>
            <span className={styles.sectionTitle}>
              {t('swarm.overview.coordinatorLatest')}
            </span>
            {overview.coordinatorLatestPost && (
              <button
                type="button"
                className={styles.seqRefLink}
                onClick={() =>
                  onJumpToPost(overview.coordinatorLatestPost!.seq)
                }
              >
                #{overview.coordinatorLatestPost.seq}
              </button>
            )}
          </div>
          <p className={styles.itemDescription}>
            {overview.coordinatorLatestPost
              ? summarizeOneLine(overview.coordinatorLatestPost.text, 180)
              : t('swarm.overview.noCoordinatorPost')}
          </p>
        </div>

        <div
          className={styles.chipStrip}
          role="group"
          aria-label={t('swarm.overview.theTeamHeading')}
        >
          <button
            type="button"
            className={styles.memberFilterChip}
            aria-pressed={selectedMember === null}
            data-testid="swarm-team-chip-all"
            onClick={() => onSelectMember(null)}
          >
            {t('swarm.overview.filterAll')}
          </button>
          {overview.teamChips.map((member) => {
            const pressed =
              selectedMember?.toLowerCase() === member.name.toLowerCase();
            return (
              <button
                key={member.name}
                type="button"
                className={styles.memberFilterChip}
                aria-pressed={pressed}
                data-testid={`swarm-team-chip-${member.name}`}
                onClick={() => onSelectMember(pressed ? null : member.name)}
              >
                <span
                  className={styles.avatarDot}
                  style={{ backgroundColor: getSwarmMemberColor(member) }}
                  aria-hidden="true"
                />
                @{member.name}
              </button>
            );
          })}
        </div>
      </section>
    </>
  );
}
