/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react';
import {
  ChevronLeftIcon,
  ChevronRightIcon,
  PauseIcon,
  PlayIcon,
  SkipBackIcon,
} from 'lucide-react';
import { useI18n } from '../../i18n';
import {
  formatReplayDuration,
  getSwarmMemberColor,
  getSwarmMemberSessionId,
  projectHiveGraph,
  projectMentionsGraph,
  summarizeOneLine,
  type HiveHexCluster,
} from './swarm-helpers';
import type { SwarmHydratedSnapshot, SwarmMemberRecord } from './swarm-types';
import styles from './SwarmPanel.module.css';

type GraphViewMode = 'hive' | 'mentions';
type ReplayPacing = 'even' | 'wall';
type ReplaySpeed = 1 | 2 | 4;

function graphButton(label: string, activate: () => void) {
  return {
    role: 'button',
    tabIndex: 0,
    'aria-label': label,
    onKeyDown(event: KeyboardEvent<SVGElement>) {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      event.stopPropagation();
      activate();
    },
  };
}

export interface SwarmGraphTabProps {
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

function hexPoints(cx: number, cy: number, r: number): string {
  const pts: string[] = [];
  for (let i = 0; i < 6; i++) {
    const angle = (Math.PI / 3) * i - Math.PI / 6;
    pts.push(
      `${(cx + r * Math.cos(angle)).toFixed(1)},${(cy + r * Math.sin(angle)).toFixed(1)}`,
    );
  }
  return pts.join(' ');
}

function hexPerimeter(r: number): number {
  return 6 * r;
}

function shortLabel(text: string, max = 14): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

export function SwarmGraphTab({
  snapshot,
  sessionId,
  workspaceCwd,
  onOpenMemberSession,
  onFilterBoardByMember,
}: SwarmGraphTabProps) {
  const { t } = useI18n();
  const [viewMode, setViewMode] = useState<GraphViewMode>('hive');
  const [graphLive, setGraphLive] = useState(true);
  const [cursorCount, setCursorCount] = useState(snapshot.posts.length);
  const [playing, setPlaying] = useState(false);
  const [pacing, setPacing] = useState<ReplayPacing>('even');
  const [speed, setSpeed] = useState<ReplaySpeed>(1);
  const [expandAll, setExpandAll] = useState(false);
  const [hideInactive, setHideInactive] = useState(false);
  const [focusedHexId, setFocusedHexId] = useState<string | null>(null);

  const totalPosts = snapshot.posts.length;
  // A merged snapshot rebuilds `posts`, so the step timer reads it through a
  // ref: depending on the array re-arms the step on every live refresh.
  const postsRef = useRef(snapshot.posts);
  useEffect(() => {
    postsRef.current = snapshot.posts;
  }, [snapshot.posts]);

  // Keep cursor pinned at head while graph-level Live is active.
  useEffect(() => {
    if (graphLive) {
      setCursorCount(totalPosts);
    } else if (cursorCount > totalPosts) {
      setCursorCount(totalPosts);
    }
  }, [cursorCount, graphLive, totalPosts]);

  // Replay timer advancing strictly through ordered posts #1..#N.
  useEffect(() => {
    if (!playing) return;
    if (cursorCount >= totalPosts) {
      setPlaying(false);
      setGraphLive(true);
      return;
    }

    let delayMs = Math.round(900 / speed);
    if (pacing === 'wall' && cursorCount > 0 && cursorCount < totalPosts) {
      const prevTs = postsRef.current[cursorCount - 1]!.ts;
      const nextTs = postsRef.current[cursorCount]!.ts;
      const delta = Math.max(150, Math.min(4_000, nextTs - prevTs));
      delayMs = Math.max(120, Math.round(delta / speed));
    }

    const timer = window.setTimeout(() => {
      setCursorCount((cur) => {
        const next = Math.min(totalPosts, cur + 1);
        if (next >= totalPosts) {
          setPlaying(false);
          setGraphLive(true);
        }
        return next;
      });
    }, delayMs);

    return () => window.clearTimeout(timer);
  }, [cursorCount, pacing, playing, speed, totalPosts]);

  const effectiveCursor = graphLive ? totalPosts : cursorCount;
  const activePost =
    effectiveCursor > 0 ? snapshot.posts[effectiveCursor - 1] : undefined;

  const durationInfo = useMemo(
    () => formatReplayDuration(snapshot.posts, effectiveCursor),
    [effectiveCursor, snapshot.posts],
  );

  const hive = useMemo(
    () =>
      projectHiveGraph(
        snapshot,
        snapshot.posts,
        effectiveCursor,
        t('swarm.overview.otherThread'),
        t('swarm.members.tierCoordinator'),
        {
          active: t('swarm.members.tierActive'),
          standingBy: t('swarm.members.tierStandingBy'),
        },
      ),
    [effectiveCursor, snapshot, t],
  );

  const mentions = useMemo(
    () =>
      projectMentionsGraph(snapshot.members, snapshot.posts, effectiveCursor, {
        expandAll,
        hideInactive,
      }),
    [
      effectiveCursor,
      expandAll,
      hideInactive,
      snapshot.members,
      snapshot.posts,
    ],
  );

  const stepTo = (nextCursor: number) => {
    const clamped = Math.max(
      totalPosts > 0 ? 1 : 0,
      Math.min(totalPosts, nextCursor),
    );
    setPlaying(false);
    setCursorCount(clamped);
    setGraphLive(clamped >= totalPosts);
  };

  const handleMemberActivate = (
    member?: SwarmMemberRecord,
    fallbackName?: string,
  ) => {
    const name = member?.name ?? fallbackName;
    if (!name) return;
    const target = member && getSwarmMemberSessionId(member, sessionId);
    if (target && workspaceCwd && onOpenMemberSession) {
      onOpenMemberSession({ sessionId: target, workspaceCwd, label: name });
      return;
    }
    onFilterBoardByMember(name);
  };

  const focusedCluster: HiveHexCluster | undefined = useMemo(() => {
    if (!focusedHexId) return undefined;
    if (hive.center.id === focusedHexId) return hive.center;
    return hive.clusters.find((c) => c.id === focusedHexId);
  }, [focusedHexId, hive]);

  // Precompute Hive hex coordinates (center + radial ring)
  const hiveLayout = useMemo(() => {
    const cx = 220;
    const cy = 155;
    const hexRadius = 48;
    const count = hive.clusters.length;
    const ringRadius = Math.max(
      104,
      52 / Math.sin(Math.PI / Math.max(2, count)),
    );
    const padding = ringRadius - 104;
    const viewBox = `${-padding} ${-padding} ${440 + 2 * padding} ${310 + 2 * padding}`;
    const coords = new Map<string, { x: number; y: number }>();
    coords.set(hive.center.id, { x: cx, y: cy });
    hive.clusters.forEach((cluster, index) => {
      const angle = (2 * Math.PI * index) / Math.max(1, count) - Math.PI / 2;
      coords.set(cluster.id, {
        x: cx + ringRadius * Math.cos(angle),
        y: cy + ringRadius * Math.sin(angle),
      });
    });
    return { cx, cy, hexRadius, coords, viewBox };
  }, [hive.center.id, hive.clusters]);

  // Precompute Mentions circular node coordinates
  const mentionsLayout = useMemo(() => {
    const cx = 220;
    const cy = 155;
    const ringRadius = 108;
    const coords = new Map<string, { x: number; y: number }>();
    const count = mentions.nodes.length;
    mentions.nodes.forEach((node, idx) => {
      if (count === 1) {
        coords.set(node.name, { x: cx, y: cy });
      } else {
        const angle = (2 * Math.PI * idx) / count - Math.PI / 2;
        coords.set(node.name, {
          x: cx + ringRadius * Math.cos(angle),
          y: cy + ringRadius * Math.sin(angle),
        });
      }
    });
    return coords;
  }, [mentions.nodes]);

  return (
    <>
      <div className={styles.graphControlsRow}>
        <div className={styles.segmentedGroup} role="group">
          <button
            type="button"
            className={styles.segmentedButton}
            aria-pressed={viewMode === 'hive'}
            data-testid="swarm-graph-mode-hive"
            onClick={() => setViewMode('hive')}
          >
            {t('swarm.graph.viewHive')}
          </button>
          <button
            type="button"
            className={styles.segmentedButton}
            aria-pressed={viewMode === 'mentions'}
            data-testid="swarm-graph-mode-mentions"
            onClick={() => setViewMode('mentions')}
          >
            {t('swarm.graph.viewMentions')}
          </button>
        </div>

        {viewMode === 'mentions' && (
          <div className={styles.badgeRow}>
            <button
              type="button"
              className={styles.toggleButton}
              aria-pressed={expandAll}
              data-testid="swarm-mentions-expand-all"
              onClick={() => setExpandAll((prev) => !prev)}
            >
              {t('swarm.graph.expandAll')}
            </button>
            <button
              type="button"
              className={styles.toggleButton}
              aria-pressed={hideInactive}
              data-testid="swarm-mentions-hide-inactive"
              onClick={() => setHideInactive((prev) => !prev)}
            >
              {t('swarm.graph.hideInactive')}
            </button>
          </div>
        )}
      </div>

      <section className={styles.replayBar} data-testid="swarm-replay-bar">
        <div className={styles.replayRow}>
          <button
            type="button"
            className={styles.iconButton}
            disabled={totalPosts === 0 || effectiveCursor <= 1}
            aria-label={t('swarm.graph.replayFirst')}
            data-testid="swarm-replay-first"
            onClick={() => stepTo(1)}
          >
            <SkipBackIcon aria-hidden="true" />
          </button>

          <button
            type="button"
            className={styles.iconButton}
            disabled={totalPosts === 0 || effectiveCursor <= 1}
            aria-label={t('swarm.graph.replayPrev')}
            data-testid="swarm-replay-prev"
            onClick={() => stepTo(effectiveCursor - 1)}
          >
            <ChevronLeftIcon aria-hidden="true" />
          </button>

          <button
            type="button"
            className={styles.iconButton}
            disabled={totalPosts <= 1}
            aria-label={
              playing
                ? t('swarm.graph.replayPause')
                : t('swarm.graph.replayPlay')
            }
            data-testid="swarm-replay-play"
            onClick={() => {
              if (playing) {
                setPlaying(false);
              } else {
                if (effectiveCursor >= totalPosts) {
                  setCursorCount(1);
                }
                setGraphLive(false);
                setPlaying(true);
              }
            }}
          >
            {playing ? (
              <PauseIcon aria-hidden="true" />
            ) : (
              <PlayIcon aria-hidden="true" />
            )}
          </button>

          <button
            type="button"
            className={styles.iconButton}
            disabled={totalPosts === 0 || effectiveCursor >= totalPosts}
            aria-label={t('swarm.graph.replayNext')}
            data-testid="swarm-replay-next"
            onClick={() => stepTo(effectiveCursor + 1)}
          >
            <ChevronRightIcon aria-hidden="true" />
          </button>

          <input
            type="range"
            className={styles.replaySlider}
            min={totalPosts > 0 ? 1 : 0}
            max={Math.max(1, totalPosts)}
            value={effectiveCursor}
            disabled={totalPosts <= 1}
            aria-label={t('swarm.graph.replayCursorLabel')}
            data-testid="swarm-replay-slider"
            onChange={(e) => stepTo(Number(e.target.value))}
          />

          <button
            type="button"
            className={styles.graphLiveButton}
            aria-pressed={graphLive}
            data-testid="swarm-graph-live-button"
            onClick={() => {
              setPlaying(false);
              setCursorCount(totalPosts);
              setGraphLive(true);
            }}
          >
            <span className={styles.connectionDot} aria-hidden="true" />
            {t('swarm.graph.replayLive')}
          </button>
        </div>

        <div className={styles.sectionHeaderRow}>
          <span
            className={styles.subtleMeta}
            data-testid="swarm-replay-summary"
          >
            {graphLive || !activePost
              ? t('swarm.graph.replaySummary', {
                  count: durationInfo.count,
                  duration: durationInfo.durationLabel,
                })
              : t('swarm.graph.replayCursor', {
                  cursor: effectiveCursor,
                  total: totalPosts,
                  seq: activePost.seq,
                })}
          </span>

          <div className={styles.badgeRow}>
            <button
              type="button"
              className={styles.segmentedButton}
              aria-pressed={pacing === 'even'}
              onClick={() => setPacing((p) => (p === 'even' ? 'wall' : 'even'))}
            >
              {pacing === 'even'
                ? t('swarm.graph.pacingEven')
                : t('swarm.graph.pacingWall')}
            </button>

            {([1, 2, 4] as const).map((mult) => (
              <button
                key={mult}
                type="button"
                className={styles.segmentedButton}
                aria-pressed={speed === mult}
                onClick={() => setSpeed(mult)}
              >
                {mult}x
              </button>
            ))}
          </div>
        </div>

        {!graphLive && activePost && (
          <div
            className={styles.replayPreview}
            data-testid="swarm-replay-preview"
          >
            <strong>
              #{activePost.seq} @{activePost.agent} →{' '}
              {activePost.all
                ? '@all'
                : activePost.mentions.length > 0
                  ? activePost.mentions.map((m) => `@${m}`).join(', ')
                  : t('swarm.board.broadcastTarget')}
            </strong>
            <span className={styles.itemDescription}>
              {summarizeOneLine(activePost.text, 140)}
            </span>
          </div>
        )}
      </section>

      {viewMode === 'hive' ? (
        <>
          <div className={styles.svgFrame} data-testid="swarm-hive-svg-frame">
            <svg
              viewBox={hiveLayout.viewBox}
              className={styles.svgCanvas}
              role="group"
              aria-label={t('swarm.graph.viewHive')}
            >
              <defs>
                <marker
                  id="swarm-wait-arrow"
                  viewBox="0 0 10 10"
                  refX="8"
                  refY="5"
                  markerWidth="6"
                  markerHeight="6"
                  orient="auto-start-reverse"
                >
                  <path
                    d="M 0 1 L 10 5 L 0 9 z"
                    fill="var(--status-attention-fg)"
                  />
                </marker>
                <marker
                  id="swarm-beam-arrow"
                  viewBox="0 0 10 10"
                  refX="8"
                  refY="5"
                  markerWidth="6"
                  markerHeight="6"
                  orient="auto-start-reverse"
                >
                  <path
                    d="M 0 1 L 10 5 L 0 9 z"
                    fill="var(--status-running-fg)"
                  />
                </marker>
              </defs>

              {/* Recent message beams for active replay post */}
              {hive.beams.map((beam) => {
                const from = hiveLayout.coords.get(beam.fromHexId);
                const to = hiveLayout.coords.get(beam.toHexId);
                if (!from || !to) return null;
                return (
                  <line
                    key={`beam-${beam.seq}-${beam.fromHexId}-${beam.toHexId}`}
                    x1={from.x}
                    y1={from.y}
                    x2={to.x}
                    y2={to.y}
                    stroke="var(--status-running-fg)"
                    strokeWidth="2.5"
                    strokeOpacity="0.85"
                    markerEnd="url(#swarm-beam-arrow)"
                    data-testid="swarm-hive-beam"
                  />
                );
              })}

              {/* Waiting-on dashed arrows */}
              {hive.waitingArrows.map((arrow) => {
                const from = hiveLayout.coords.get(arrow.fromHexId);
                const to = hiveLayout.coords.get(arrow.toHexId);
                if (!from || !to) return null;
                return (
                  <line
                    key={`wait-${arrow.fromAgent}-${arrow.toAgent}`}
                    x1={from.x}
                    y1={from.y}
                    x2={to.x}
                    y2={to.y}
                    stroke="var(--status-attention-fg)"
                    strokeWidth="1.8"
                    strokeDasharray="5 4"
                    markerEnd="url(#swarm-wait-arrow)"
                    data-testid="swarm-hive-waiting-arrow"
                  />
                );
              })}

              {/* Center Coordinator hex + surrounding workstream hexes */}
              {[hive.center, ...hive.clusters].map((cluster) => {
                const pos = hiveLayout.coords.get(cluster.id);
                if (!pos) return null;
                const r = cluster.isCenter ? 52 : hiveLayout.hexRadius;
                const perim = hexPerimeter(r);
                const dashDone =
                  perim * Math.max(0, Math.min(1, cluster.ratio));
                const isSelected = focusedHexId === cluster.id;
                const selectCluster = () =>
                  setFocusedHexId((cur) =>
                    cur === cluster.id ? null : cluster.id,
                  );

                return (
                  <g
                    key={cluster.id}
                    style={{ cursor: 'pointer' }}
                    data-testid={`swarm-hive-hex-${cluster.id}`}
                    onClick={selectCluster}
                  >
                    <polygon
                      {...graphButton(cluster.title, selectCluster)}
                      aria-pressed={isSelected}
                      points={hexPoints(pos.x, pos.y, r)}
                      fill={
                        cluster.isCenter
                          ? 'color-mix(in srgb, var(--status-running-fg) 6%, var(--background))'
                          : 'var(--background)'
                      }
                      stroke={
                        isSelected
                          ? 'var(--status-running-fg)'
                          : cluster.isCenter
                            ? 'color-mix(in srgb, var(--status-running-fg) 42%, var(--border))'
                            : 'var(--border)'
                      }
                      strokeWidth={isSelected ? '2.4' : '1.4'}
                      strokeLinejoin="round"
                    />
                    <polygon
                      points={hexPoints(pos.x, pos.y, r - 4.5)}
                      fill="none"
                      stroke="color-mix(in srgb, var(--foreground) 7%, transparent)"
                      strokeWidth="0.9"
                      strokeLinejoin="round"
                    />
                    {dashDone > 0 && (
                      <polygon
                        points={hexPoints(pos.x, pos.y, r)}
                        fill="none"
                        stroke="var(--status-done-fg)"
                        strokeWidth="2.8"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        strokeDasharray={`${dashDone.toFixed(1)} ${perim.toFixed(1)}`}
                      />
                    )}
                    <text
                      x={pos.x}
                      y={pos.y - 12}
                      textAnchor="middle"
                      fill="var(--foreground)"
                      fontSize="10.5"
                      fontWeight="700"
                    >
                      {shortLabel(cluster.title, 13)}
                    </text>
                    <text
                      x={pos.x}
                      y={pos.y + 4}
                      textAnchor="middle"
                      fill="var(--muted-foreground)"
                      fontSize="9.5"
                      data-testid={`swarm-hive-ratio-${cluster.id}`}
                    >
                      {cluster.isCenter
                        ? t('swarm.graph.hiveCenterRatio', {
                            done: cluster.doneCount,
                            total: cluster.totalCount,
                          })
                        : `${cluster.doneCount}/${cluster.totalCount}`}
                    </text>

                    {/* Members placed inside this hex */}
                    {cluster.members.slice(0, 4).map((member, mIdx) => {
                      const totalM = Math.min(4, cluster.members.length);
                      const offset = (mIdx - (totalM - 1) / 2) * 18;
                      const mx = pos.x + offset;
                      const my = pos.y + 22;
                      return (
                        <g
                          key={member.name}
                          {...graphButton(member.name, () =>
                            handleMemberActivate(member),
                          )}
                          data-testid={`swarm-hive-member-${member.name}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            handleMemberActivate(member);
                          }}
                        >
                          <circle
                            cx={mx}
                            cy={my}
                            r="7.5"
                            fill={getSwarmMemberColor(member)}
                            stroke="var(--card)"
                            strokeWidth="1.5"
                          />
                          <text
                            x={mx}
                            y={my + 3}
                            textAnchor="middle"
                            fill="#fff"
                            fontSize="8"
                            fontWeight="700"
                          >
                            {member.name.slice(0, 1).toUpperCase()}
                          </text>
                        </g>
                      );
                    })}
                  </g>
                );
              })}
            </svg>
          </div>

          {focusedCluster && (
            <section
              className={styles.sectionCard}
              data-testid="swarm-hive-focused-cluster"
            >
              <div className={styles.sectionHeaderRow}>
                <span className={styles.sectionTitle}>
                  {t('swarm.graph.focusedCluster', {
                    title: focusedCluster.title,
                  })}
                </span>
                <button
                  type="button"
                  className={styles.inlineActionLink}
                  onClick={() => setFocusedHexId(null)}
                >
                  {t('swarm.graph.clearFocus')}
                </button>
              </div>
              <div className={styles.chipStrip}>
                {focusedCluster.members.map((member) => (
                  <button
                    key={member.name}
                    type="button"
                    className={styles.memberFilterChip}
                    onClick={() => handleMemberActivate(member)}
                  >
                    <span
                      className={styles.avatarDot}
                      style={{ backgroundColor: getSwarmMemberColor(member) }}
                      aria-hidden="true"
                    />
                    @{member.name}
                  </button>
                ))}
              </div>
            </section>
          )}

          <p className={styles.graphLegend} data-testid="swarm-hive-legend">
            {t('swarm.graph.hiveLegend')}
          </p>
        </>
      ) : (
        <>
          {totalPosts === 0 ? (
            <div className={styles.emptyCard}>
              {t('swarm.graph.noPostsForGraph')}
            </div>
          ) : (
            <div
              className={styles.svgFrame}
              data-testid="swarm-mentions-svg-frame"
            >
              <svg
                viewBox="0 0 440 310"
                className={styles.svgCanvas}
                role="group"
                aria-label={t('swarm.graph.viewMentions')}
              >
                <defs>
                  <marker
                    id="swarm-mention-arrow"
                    viewBox="0 0 10 10"
                    refX="9"
                    refY="5"
                    markerWidth="6"
                    markerHeight="6"
                    orient="auto-start-reverse"
                  >
                    <path
                      d="M 0 1 L 10 5 L 0 9 z"
                      fill="var(--status-running-fg)"
                    />
                  </marker>
                  <marker
                    id="swarm-mention-dashed-arrow"
                    viewBox="0 0 10 10"
                    refX="9"
                    refY="5"
                    markerWidth="6"
                    markerHeight="6"
                    orient="auto-start-reverse"
                  >
                    <path
                      d="M 0 1 L 10 5 L 0 9 z"
                      fill="var(--muted-foreground)"
                    />
                  </marker>
                </defs>

                {/* Directed weighted edges */}
                {mentions.edges.map((edge) => {
                  const p1 = mentionsLayout.get(edge.from);
                  const p2 = mentionsLayout.get(edge.to);
                  if (!p1 || !p2) return null;
                  const dx = p2.x - p1.x;
                  const dy = p2.y - p1.y;
                  const dist = Math.hypot(dx, dy) || 1;
                  const pad = 22;
                  const sx = p1.x + (dx / dist) * pad;
                  const sy = p1.y + (dy / dist) * pad;
                  const ex = p2.x - (dx / dist) * pad;
                  const ey = p2.y - (dy / dist) * pad;
                  // Slight perpendicular curve so bidirectional edges (a->b, b->a) separate cleanly
                  const nx = -dy / dist;
                  const ny = dx / dist;
                  const curve = 18;
                  const cx = (sx + ex) / 2 + nx * curve;
                  const cy = (sy + ey) / 2 + ny * curve;
                  const lx = (sx + 2 * cx + ex) / 4;
                  const ly = (sy + 2 * cy + ey) / 4;

                  return (
                    <g
                      key={`${edge.from}->${edge.to}`}
                      data-testid={`swarm-mention-edge-${edge.from}-${edge.to}`}
                      data-dashed={edge.dashedOnly ? 'true' : 'false'}
                      data-weight={String(edge.weight)}
                    >
                      <path
                        d={`M ${sx.toFixed(1)} ${sy.toFixed(1)} Q ${cx.toFixed(1)} ${cy.toFixed(1)} ${ex.toFixed(1)} ${ey.toFixed(1)}`}
                        fill="none"
                        stroke={
                          edge.dashedOnly
                            ? 'var(--muted-foreground)'
                            : 'var(--status-running-fg)'
                        }
                        strokeWidth={
                          edge.dashedOnly
                            ? 1.5
                            : Math.min(4, 1.4 + edge.weight * 0.5)
                        }
                        strokeDasharray={edge.dashedOnly ? '5 4' : undefined}
                        markerEnd={
                          edge.dashedOnly
                            ? 'url(#swarm-mention-dashed-arrow)'
                            : 'url(#swarm-mention-arrow)'
                        }
                      />
                      <circle
                        cx={lx}
                        cy={ly}
                        r="8.5"
                        fill="var(--card)"
                        stroke={
                          edge.dashedOnly
                            ? 'var(--muted-foreground)'
                            : 'var(--status-running-fg)'
                        }
                        strokeWidth="1"
                      />
                      <text
                        x={lx}
                        y={ly + 3}
                        textAnchor="middle"
                        fill="var(--foreground)"
                        fontSize="9"
                        fontWeight="700"
                      >
                        {edge.weight}
                      </text>
                    </g>
                  );
                })}

                {/* Member nodes + optional @all badge */}
                {mentions.nodes.map((node) => {
                  const pos = mentionsLayout.get(node.name);
                  if (!pos) return null;
                  return (
                    <g
                      key={node.name}
                      {...graphButton(node.name, () =>
                        handleMemberActivate(node.member, node.name),
                      )}
                      style={{ cursor: 'pointer' }}
                      opacity={node.inactive ? 0.5 : 1}
                      data-testid={`swarm-mention-node-${node.name}`}
                      onClick={() =>
                        handleMemberActivate(node.member, node.name)
                      }
                    >
                      <circle
                        cx={pos.x}
                        cy={pos.y}
                        r="21.5"
                        fill="none"
                        stroke={node.color}
                        strokeOpacity={node.inactive ? 0.14 : 0.28}
                        strokeWidth="1.5"
                      />
                      <circle
                        cx={pos.x}
                        cy={pos.y}
                        r="17.5"
                        fill={node.color}
                        stroke="var(--background)"
                        strokeWidth="2.2"
                      />
                      <text
                        x={pos.x}
                        y={pos.y + 4}
                        textAnchor="middle"
                        fill="#fff"
                        fontSize="11"
                        fontWeight="700"
                      >
                        {node.name.slice(0, 2).toUpperCase()}
                      </text>
                      <text
                        x={pos.x}
                        y={pos.y + 30}
                        textAnchor="middle"
                        fill="var(--foreground)"
                        fontSize="10"
                        fontWeight="600"
                      >
                        @{shortLabel(node.name, 12)}
                      </text>
                      {node.broadcastAllCount > 0 && (
                        <g data-testid={`swarm-mention-all-badge-${node.name}`}>
                          <rect
                            x={pos.x + 10}
                            y={pos.y - 24}
                            width="36"
                            height="14"
                            rx="7"
                            fill="var(--secondary)"
                            stroke="var(--border)"
                            strokeWidth="1"
                          />
                          <text
                            x={pos.x + 28}
                            y={pos.y - 14}
                            textAnchor="middle"
                            fill="var(--foreground)"
                            fontSize="8.5"
                            fontWeight="700"
                          >
                            @all {node.broadcastAllCount}
                          </text>
                        </g>
                      )}
                    </g>
                  );
                })}
              </svg>
            </div>
          )}

          <p className={styles.graphLegend} data-testid="swarm-mentions-legend">
            {t('swarm.graph.mentionsLegend')}
          </p>
        </>
      )}
    </>
  );
}
