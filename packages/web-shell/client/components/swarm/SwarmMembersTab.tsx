/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useMemo, useState } from 'react';
import {
  ArrowRightIcon,
  ArrowUpRightIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  SearchIcon,
} from 'lucide-react';
import { useI18n } from '../../i18n';
import {
  formatCompactTokens,
  getSwarmMemberColor,
  getSwarmMemberSessionId,
  projectMembers,
  type MemberRowProjection,
} from './swarm-helpers';
import type { SwarmHydratedSnapshot, SwarmMemberRecord } from './swarm-types';
import styles from './SwarmPanel.module.css';

export interface SwarmMembersTabProps {
  snapshot: SwarmHydratedSnapshot;
  sessionId: string;
  workspaceCwd?: string;
  onOpenMemberSession?: (target: {
    sessionId: string;
    workspaceCwd: string;
    label: string;
  }) => void;
  onFilterBoardByMember: (memberName: string) => void;
}

function memberStateTone(
  member: SwarmMemberRecord,
): 'live' | 'attention' | 'idle' {
  if (member.awaitingApproval) return 'attention';
  if (member.state === 'working') return 'live';
  return 'idle';
}

export function SwarmMembersTab({
  snapshot,
  sessionId,
  workspaceCwd,
  onOpenMemberSession,
  onFilterBoardByMember,
}: SwarmMembersTabProps) {
  const { t } = useI18n();
  const [search, setSearch] = useState('');
  const [retiredExpanded, setRetiredExpanded] = useState(false);

  const projected = useMemo(
    () => projectMembers(snapshot, search),
    [search, snapshot],
  );

  const renderRow = (row: MemberRowProjection) => {
    const { member, currentTasks, latestPost } = row;
    const color = getSwarmMemberColor(member);
    const target = getSwarmMemberSessionId(member, sessionId);
    const openConversation =
      target && workspaceCwd && onOpenMemberSession
        ? () =>
            onOpenMemberSession({
              sessionId: target,
              workspaceCwd,
              label: member.name,
            })
        : undefined;
    const primaryTask = currentTasks[0];
    const memberTokens = snapshot.usage?.memberTokensByName?.[member.name] ?? 0;
    const resetCount = member.resetCount ?? 0;

    return (
      <button
        key={member.agentId || member.name}
        type="button"
        className={styles.memberRowButton}
        data-testid={`swarm-member-${member.name}`}
        onClick={openConversation ?? (() => onFilterBoardByMember(member.name))}
      >
        <div className={styles.memberRowTop}>
          <div className={styles.memberRowIdentity}>
            <span
              className={styles.avatarCircle}
              style={{ backgroundColor: color }}
              data-pulse={
                member.awaitingApproval
                  ? 'attention'
                  : member.state === 'working'
                    ? 'working'
                    : undefined
              }
              aria-hidden="true"
            >
              {member.name.slice(0, 1).toUpperCase()}
            </span>
            <span className={styles.itemTitle}>@{member.name}</span>
          </div>

          <div className={styles.badgeRow}>
            {member.awaitingApproval && (
              <span
                className={styles.statePill}
                data-tone="attention"
                data-testid={`swarm-member-${member.name}-approval`}
              >
                {t('swarm.overview.badgeAwaitingApproval')}
              </span>
            )}
            <span
              className={styles.statePill}
              data-tone={memberStateTone(member)}
              data-testid={`swarm-member-${member.name}-state`}
            >
              {t(`swarm.members.state.${member.state}`)}
            </span>
          </div>
        </div>

        {(member.activity || primaryTask) && (
          <p className={styles.itemDescription}>
            {member.activity ?? primaryTask?.title}
          </p>
        )}

        {member.waitingOn && member.waitingOn.length > 0 && (
          <div className={styles.badgeRow}>
            <span className={styles.statePill} data-tone="attention">
              {t('swarm.members.waitingOn', {
                targets: member.waitingOn.map((n) => `@${n}`).join(', '),
              })}
            </span>
          </div>
        )}

        {(member.forkedFrom || resetCount > 0) && (
          <div className={styles.badgeRow}>
            {member.forkedFrom && (
              <span
                className={styles.memberMetaPill}
                data-testid={`swarm-member-${member.name}-forked`}
              >
                {t('swarm.members.forkedFrom', { source: member.forkedFrom })}
              </span>
            )}
            {resetCount > 0 && (
              <span
                className={styles.memberMetaPill}
                data-tone="attention"
                data-testid={`swarm-member-${member.name}-resets`}
              >
                {t('swarm.members.resetCount', { count: resetCount })}
              </span>
            )}
          </div>
        )}

        <div className={styles.memberMetaRow}>
          <div className={styles.memberMetaLeft}>
            {member.model && <span>{member.model}</span>}
            {member.reasoningEffort && (
              <span
                className={styles.memberMetaPill}
                data-tone="accent"
                data-testid={`swarm-member-${member.name}-effort`}
              >
                {t('swarm.members.effort', {
                  effort: t(`reasoning.effort.${member.reasoningEffort}`),
                })}
              </span>
            )}
            <span className={styles.workspaceTag}>
              {t(
                `swarm.members.workspace.${member.workspaceMode === 'share' ? 'branch' : member.workspaceMode}`,
              )}
            </span>
            <span>
              {latestPost
                ? t('swarm.members.latestSeq', { seq: latestPost.seq })
                : member.lastPostSeq > 0
                  ? t('swarm.members.latestSeq', { seq: member.lastPostSeq })
                  : t('swarm.members.noPosts')}
            </span>
            {memberTokens > 0 && (
              <span
                className={styles.memberMetaPill}
                data-testid={`swarm-member-${member.name}-tokens`}
              >
                {t('swarm.members.outputTokens', {
                  tokens: formatCompactTokens(memberTokens),
                })}
              </span>
            )}
          </div>
          <span className={styles.memberActionHint}>
            {openConversation
              ? t('swarm.members.openConversation')
              : t('swarm.members.filterBoard')}
            {openConversation ? (
              <ArrowUpRightIcon size={11} aria-hidden="true" />
            ) : (
              <ArrowRightIcon size={11} aria-hidden="true" />
            )}
          </span>
        </div>
      </button>
    );
  };

  const hasAnyVisible =
    projected.coordinator.length > 0 ||
    projected.active.length > 0 ||
    projected.standingBy.length > 0 ||
    projected.retired.length > 0;

  return (
    <>
      <div className={styles.toolbar}>
        <div className={styles.searchField}>
          <SearchIcon className={styles.searchFieldIcon} aria-hidden="true" />
          <input
            type="search"
            className={styles.searchInput}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={t('swarm.members.searchPlaceholder')}
            aria-label={t('swarm.members.searchPlaceholder')}
            data-testid="swarm-members-search"
          />
        </div>
      </div>

      {!hasAnyVisible ? (
        <div className={styles.emptyCard}>{t('swarm.members.empty')}</div>
      ) : (
        <>
          {projected.coordinator.length > 0 && (
            <section
              className={styles.tierSection}
              data-testid="swarm-tier-coordinator"
            >
              <div className={styles.tierHeadingRow}>
                <span className={styles.sectionEyebrow}>
                  {t('swarm.members.tierCoordinator')}
                </span>
                <span className={styles.sectionRuleLine} aria-hidden="true" />
                <span className={styles.subtleMeta}>
                  {projected.coordinator.length}
                </span>
              </div>
              <div className={styles.memberList}>
                {projected.coordinator.map(renderRow)}
              </div>
            </section>
          )}

          {projected.active.length > 0 && (
            <section
              className={styles.tierSection}
              data-testid="swarm-tier-active"
            >
              <div className={styles.tierHeadingRow}>
                <span className={styles.sectionEyebrow}>
                  {t('swarm.members.tierActive')}
                </span>
                <span className={styles.sectionRuleLine} aria-hidden="true" />
                <span
                  className={styles.subtleMeta}
                  data-testid="swarm-tier-active-count"
                >
                  {projected.active.length}
                </span>
              </div>
              <div className={styles.memberList}>
                {projected.active.map(renderRow)}
              </div>
            </section>
          )}

          {projected.standingBy.length > 0 && (
            <section
              className={styles.tierSection}
              data-testid="swarm-tier-standing-by"
            >
              <div className={styles.tierHeadingRow}>
                <span className={styles.sectionEyebrow}>
                  {t('swarm.members.tierStandingBy')}
                </span>
                <span className={styles.sectionRuleLine} aria-hidden="true" />
                <span
                  className={styles.subtleMeta}
                  data-testid="swarm-tier-standing-by-count"
                >
                  {projected.standingBy.length}
                </span>
              </div>
              <div className={styles.memberList}>
                {projected.standingBy.map(renderRow)}
              </div>
            </section>
          )}

          {projected.retired.length > 0 && (
            <section
              className={styles.tierSection}
              data-testid="swarm-tier-retired"
            >
              <div className={styles.tierHeadingRow}>
                <button
                  type="button"
                  className={styles.tierToggleButton}
                  aria-expanded={retiredExpanded || search.trim().length > 0}
                  data-testid="swarm-tier-retired-toggle"
                  onClick={() => setRetiredExpanded((prev) => !prev)}
                >
                  {retiredExpanded || search.trim().length > 0 ? (
                    <ChevronDownIcon size={13} aria-hidden="true" />
                  ) : (
                    <ChevronRightIcon size={13} aria-hidden="true" />
                  )}
                  <span>{t('swarm.members.tierRetired')}</span>
                </button>
                <span className={styles.sectionRuleLine} aria-hidden="true" />
                <span className={styles.subtleMeta}>
                  {projected.retired.length}
                </span>
              </div>
              {(retiredExpanded || search.trim().length > 0) &&
                projected.retired.length > 0 && (
                  <div className={styles.memberList}>
                    {projected.retired.map(renderRow)}
                  </div>
                )}
            </section>
          )}
        </>
      )}
    </>
  );
}
