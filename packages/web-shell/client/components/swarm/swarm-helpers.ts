/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ACPToolCall, Message } from '../../adapters/types';
import { extractText } from '../messages/toolFormatting';
import type {
  SwarmBoardMessage,
  SwarmHydratedSnapshot,
  SwarmMemberRecord,
  SwarmOpenFailEntry,
  SwarmPlanFile,
  SwarmSnapshotResponse,
  SwarmWorkItem,
} from './swarm-types';

export interface OpenedSwarmToolInfo {
  swarmId: string;
  title: string;
  createdAt?: number;
  toolCallId: string;
}

const MEMBER_PALETTE = [
  '#3b82f6',
  '#10b981',
  '#f59e0b',
  '#8b5cf6',
  '#ec4899',
  '#06b6d4',
  '#f97316',
  '#14b8a6',
] as const;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function positiveFiniteInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
    ? value
    : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Deterministic color for a Swarm member avatar/node.
 */
export function getSwarmMemberColor(
  member: Pick<SwarmMemberRecord, 'name' | 'color' | 'role'>,
): string {
  if (member.color && member.color.trim()) return member.color;
  if (member.role === 'coordinator' || member.name === 'coordinator') {
    return '#6366f1';
  }
  let hash = 0;
  for (let i = 0; i < member.name.length; i++) {
    hash = (hash * 31 + member.name.charCodeAt(i)) >>> 0;
  }
  return MEMBER_PALETTE[hash % MEMBER_PALETTE.length]!;
}

/**
 * Extract Swarm open metadata from a completed `swarm` tool call
 * (`add` / `status` / `title`), supporting structured `rawOutput` metadata
 * and graceful fallback parsing. Never auto-opens; UI renders an explicit button.
 */
export function extractSwarmToolInfo(
  tool: ACPToolCall,
): OpenedSwarmToolInfo | undefined {
  if (tool.status !== 'completed' || tool.wasCancelled) {
    return undefined;
  }

  const rawOutput = asRecord(tool.rawOutput);
  const rawType = nonEmptyString(rawOutput?.['type'])?.toLowerCase();
  const isSwarmRaw =
    rawType === 'swarm_result' ||
    rawType === 'swarm' ||
    rawType === 'swarm_status' ||
    rawType === 'swarm_add';

  if (rawOutput && isSwarmRaw) {
    const action = nonEmptyString(rawOutput['action'])?.toLowerCase();
    if (action && action !== 'add' && action !== 'status') {
      return undefined;
    }
    const swarmObj = asRecord(rawOutput['swarm']);
    const swarmId =
      nonEmptyString(rawOutput['swarmId']) ??
      nonEmptyString(swarmObj?.['swarmId']) ??
      nonEmptyString(rawOutput['id']);
    if (!swarmId) return undefined;
    const title =
      nonEmptyString(rawOutput['title']) ??
      nonEmptyString(swarmObj?.['title']) ??
      nonEmptyString(rawOutput['swarmTitle']) ??
      swarmId;
    const createdAt =
      positiveFiniteInt(rawOutput['createdAt']) ??
      positiveFiniteInt(swarmObj?.['createdAt']);
    return {
      swarmId,
      title,
      ...(createdAt !== undefined ? { createdAt } : {}),
      toolCallId: tool.callId,
    };
  }

  const normalizedToolName = tool.toolName.toLowerCase();
  if (
    normalizedToolName !== 'swarm' &&
    normalizedToolName !== 'swarm__swarm' &&
    normalizedToolName !== 'mcp__swarm__swarm'
  ) {
    return undefined;
  }

  const argAction = nonEmptyString(tool.args?.['action'])?.toLowerCase();
  if (argAction && argAction !== 'add' && argAction !== 'status') {
    return undefined;
  }

  const fallbackSwarmId =
    nonEmptyString(rawOutput?.['swarmId']) ??
    nonEmptyString(tool.args?.['swarmId']);
  if (fallbackSwarmId) {
    const title =
      nonEmptyString(rawOutput?.['title']) ??
      nonEmptyString(tool.args?.['title']) ??
      fallbackSwarmId;
    const createdAt = positiveFiniteInt(rawOutput?.['createdAt']);
    return {
      swarmId: fallbackSwarmId,
      title,
      ...(createdAt !== undefined ? { createdAt } : {}),
      toolCallId: tool.callId,
    };
  }

  const text = extractText(tool);
  if (text) {
    const idMatch = /swarmId["':\s]+([a-zA-Z0-9_-]+)/i.exec(text);
    const parsedId = idMatch?.[1]?.trim();
    if (parsedId) {
      const titleMatch = /title["':\s]+([^\n"']+)/i.exec(text);
      return {
        swarmId: parsedId,
        title: titleMatch?.[1]?.trim() || parsedId,
        toolCallId: tool.callId,
      };
    }
  }

  return undefined;
}

/**
 * Deterministic session-scoped tab ID strictly deduplicated by (sessionId, swarmId).
 * Repeated tool calls for the same swarm always resolve to the same tab ID, while
 * a different swarmId gets its own distinct tab and never reuses stale state.
 */
export function buildSwarmTabId(sessionId: string, swarmId: string): string {
  return `swarm:${sessionId}:${swarmId}`;
}

export function buildSwarmActivitySignature(
  messages: readonly Message[],
): string {
  const parts: string[] = [];
  for (const message of messages) {
    if (message.role !== 'tool_group') continue;
    for (const tool of message.tools) {
      const name = tool.toolName.toLowerCase();
      if (
        tool.status === 'completed' &&
        (name === 'swarm' ||
          name === 'swarm_plan' ||
          name === 'swarm_workflow' ||
          name === 'post_message' ||
          name === 'read_board' ||
          name === 'swarm_wait')
      ) {
        parts.push(`${tool.callId}:${tool.status}`);
      }
    }
  }
  return parts.join(',');
}

/**
 * Merge a full or incremental SwarmSnapshotResponse into the previous hydrated snapshot.
 */
export function mergeSwarmSnapshot(
  previous: SwarmHydratedSnapshot | null,
  response: SwarmSnapshotResponse,
): SwarmHydratedSnapshot | null {
  if (response.state === 'not_found') {
    return null;
  }
  if (response.unchanged) {
    if (!previous) return null;
    if (previous.etag === response.etag && previous.state === response.state)
      return previous;
    return {
      ...previous,
      state: response.state,
      etag: response.etag,
      head: response.head,
      revision: response.revision,
    };
  }

  const sameSwarmIncremental = Boolean(
    response.incremental &&
      previous &&
      previous.swarm.swarmId === response.swarm.swarmId &&
      previous.rosterKey === response.rosterKey,
  );
  const postsBySeq = new Map<number, SwarmBoardMessage>();
  if (sameSwarmIncremental && previous) {
    for (const post of previous.posts) {
      postsBySeq.set(post.seq, post);
    }
  }
  for (const post of response.posts) {
    postsBySeq.set(post.seq, post);
  }
  const mergedPosts = [...postsBySeq.values()].sort((a, b) => a.seq - b.seq);
  const nextUsage =
    response.usage !== undefined
      ? response.usage
      : sameSwarmIncremental
        ? previous?.usage
        : undefined;
  const nextDream =
    response.dream !== undefined
      ? response.dream
      : sameSwarmIncremental
        ? previous?.dream
        : undefined;

  return {
    state: response.state,
    etag: response.etag,
    revision: response.revision,
    rosterKey: response.rosterKey,
    swarm: response.swarm,
    members: response.members,
    plan: response.plan,
    ...(nextUsage !== undefined ? { usage: nextUsage } : {}),
    ...(nextDream !== undefined ? { dream: nextDream } : {}),
    head: response.head,
    posts: mergedPosts,
  };
}

/**
 * Returns the set of `seq` numbers for FAIL posts resolved by a later post's
 * `resolvesFailSeqs`. Shared between Overview (Open FAILs) and Board badges.
 */
export function getResolvedFailSeqSet(
  posts: readonly SwarmBoardMessage[],
): ReadonlySet<number> {
  const resolved = new Set<number>();
  for (const post of posts) {
    for (const seq of post.resolvesFailSeqs ?? []) {
      if (seq < post.seq) {
        resolved.add(seq);
      }
    }
  }
  return resolved;
}

/**
 * Returns unresolved `messageType === 'fail'` board posts in board order,
 * matching `packages/serve/src/swarm/swarm-evidence.ts` semantics.
 */
export function computeOpenFails(
  posts: readonly SwarmBoardMessage[],
): SwarmOpenFailEntry[] {
  const resolved = getResolvedFailSeqSet(posts);
  const open: SwarmOpenFailEntry[] = [];
  for (const post of posts) {
    if (post.messageType !== 'fail') continue;
    if (resolved.has(post.seq)) continue;
    open.push({
      seq: post.seq,
      agent: post.agent,
      ...(post.scope ? { scope: post.scope } : {}),
      ...(post.basis ? { basis: post.basis } : {}),
      text: post.text,
    });
  }
  return open;
}

/**
 * Formats a token count compactly (e.g. `850`, `12.4k`, `1.2M`).
 */
export function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0';
  const rounded = Math.round(tokens);
  if (rounded < 1_000) return String(rounded);
  if (rounded < 999_500) {
    const k = rounded / 1_000;
    const formatted =
      k >= 100 ? String(Math.round(k)) : k.toFixed(1).replace(/\.0$/, '');
    return `${formatted}k`;
  }
  const m = rounded / 1_000_000;
  const formatted =
    m >= 100 ? String(Math.round(m)) : m.toFixed(1).replace(/\.0$/, '');
  return `${formatted}M`;
}

/**
 * Strict completion rule: worker submission is NEVER treated as verified done.
 * Only items with `verificationState === 'passed'`, OR items with `status === 'done'`
 * that carry neither an unverified/pending/in_progress/failed verification state nor
 * a raw `submitted`/`rejected` submission state, count as verified Done.
 */
export function isWorkItemVerifiedDone(item: SwarmWorkItem): boolean {
  if (item.verificationState === 'passed') {
    return true;
  }
  if (
    item.verificationState === 'failed' ||
    item.verificationState === 'pending' ||
    item.verificationState === 'in_progress' ||
    item.verificationState === 'unverified'
  ) {
    return false;
  }
  if (
    item.submissionState === 'submitted' ||
    item.submissionState === 'rejected'
  ) {
    return false;
  }
  return item.status === 'done';
}

export function isWorkItemInReview(item: SwarmWorkItem): boolean {
  if (item.status === 'blocked') return false;
  if (item.verificationState === 'passed') return false;
  if (item.verificationState === 'failed') return false;
  return (
    (item.status === 'done' && item.verificationState === 'unverified') ||
    item.submissionState === 'submitted' ||
    item.verificationState === 'pending' ||
    item.verificationState === 'in_progress'
  );
}

export function isWorkItemVerificationFailed(item: SwarmWorkItem): boolean {
  return (
    item.verificationState === 'failed' || item.submissionState === 'rejected'
  );
}

export interface OverviewThreadProjection {
  id: string;
  title: string;
  description?: string;
  isOther: boolean;
  items: SwarmWorkItem[];
  doneCount: number;
  inReviewCount: number;
  runningCount: number;
  blockedCount: number;
  totalCount: number;
  status: 'done' | 'moving' | 'blocked' | 'queued';
}

export interface OverviewRunningFocusItem {
  id: string;
  title: string;
  owners: SwarmMemberRecord[];
  ownerNames: string[];
  activity?: string;
  inReview: boolean;
  verificationFailed: boolean;
  awaitingApproval: boolean;
  workItem?: SwarmWorkItem;
}

export interface OverviewProjection {
  goalTitle: string;
  goalSummary?: string;
  hasPlan: boolean;
  totalTasks: number;
  verifiedDoneTasks: number;
  inReviewTasks: number;
  verificationFailedTasks: number;
  runningTasks: number;
  blockedTasks: number;
  openThreadsCount: number;
  totalThreadsCount: number;
  runningFocus: OverviewRunningFocusItem[];
  threads: OverviewThreadProjection[];
  coordinatorLatestPost?: SwarmBoardMessage;
  teamChips: SwarmMemberRecord[];
}

export function getSwarmMemberSessionId(
  member: SwarmMemberRecord,
  coordinatorSessionId: string,
): string | undefined {
  const { conversationId } = member;
  if (
    member.role === 'coordinator' ||
    !conversationId ||
    conversationId === coordinatorSessionId ||
    conversationId.startsWith('swarm-') ||
    (conversationId === member.agentId && conversationId !== member.sessionId)
  ) {
    return undefined;
  }
  return conversationId;
}

export function isEffectiveSwarmMember(member: SwarmMemberRecord): boolean {
  return member.role !== 'monitor' && member.state !== 'killed';
}

export function isMemberActive(
  member: SwarmMemberRecord,
  workItems: readonly SwarmWorkItem[],
): boolean {
  if (member.role === 'coordinator' || member.role === 'monitor') return false;
  if (member.state === 'killed') return false;
  if (member.state === 'working' || member.awaitingApproval) return true;
  if (member.waitingOn && member.waitingOn.length > 0) return true;
  const lower = member.name.toLowerCase();
  return workItems.some(
    (item) =>
      (item.status === 'running' || item.status === 'blocked') &&
      item.owners.some((o) => o.toLowerCase() === lower),
  );
}

export function dedupeWorkItems(plan: SwarmPlanFile | null): SwarmWorkItem[] {
  if (!plan) return [];
  const seen = new Map<string, SwarmWorkItem>();
  for (const [key, item] of Object.entries(plan.workItems)) {
    const id = item.id || key;
    if (!seen.has(id)) {
      seen.set(id, { ...item, id });
    }
  }
  return [...seen.values()];
}

export function projectOverview(
  snapshot: SwarmHydratedSnapshot,
  selectedMemberName: string | null,
  otherThreadLabel: string,
): OverviewProjection {
  const memberByLower = new Map<string, SwarmMemberRecord>();
  for (const member of snapshot.members) {
    memberByLower.set(member.name.toLowerCase(), member);
  }

  const allWorkItems = dedupeWorkItems(snapshot.plan);
  const filterLower = selectedMemberName?.toLowerCase() ?? null;
  const matchesMemberFilter = (owners: readonly string[]) =>
    !filterLower || owners.some((owner) => owner.toLowerCase() === filterLower);

  const visibleWorkItems = filterLower
    ? allWorkItems.filter((item) => matchesMemberFilter(item.owners))
    : allWorkItems;

  const workItemById = new Map(visibleWorkItems.map((item) => [item.id, item]));

  let verifiedDoneTasks = 0;
  let inReviewTasks = 0;
  let verificationFailedTasks = 0;
  let runningTasks = 0;
  let blockedTasks = 0;

  for (const item of visibleWorkItems) {
    if (isWorkItemVerifiedDone(item)) {
      verifiedDoneTasks++;
    } else if (isWorkItemVerificationFailed(item)) {
      verificationFailedTasks++;
    } else if (isWorkItemInReview(item)) {
      inReviewTasks++;
    } else if (item.status === 'blocked') {
      blockedTasks++;
    } else if (item.status === 'running') {
      runningTasks++;
    }
  }

  const threads: OverviewThreadProjection[] = [];
  const assignedItemIds = new Set<string>();

  if (snapshot.plan) {
    for (const thread of snapshot.plan.threads) {
      const seenInThread = new Set<string>();
      const threadItems: SwarmWorkItem[] = [];
      for (const itemId of thread.workItemIds) {
        if (seenInThread.has(itemId)) continue;
        seenInThread.add(itemId);
        assignedItemIds.add(itemId);
        const item = workItemById.get(itemId);
        if (item) {
          threadItems.push(item);
        }
      }
      if (filterLower && threadItems.length === 0) continue;
      threads.push(
        buildThreadProjection(
          thread.id,
          thread.title,
          thread.description,
          false,
          threadItems,
        ),
      );
    }

    const ungrouped = visibleWorkItems.filter(
      (item) => !assignedItemIds.has(item.id),
    );
    if (ungrouped.length > 0) {
      threads.push(
        buildThreadProjection(
          '__other__',
          otherThreadLabel,
          undefined,
          true,
          ungrouped,
        ),
      );
    }
  }

  const openThreadsCount = threads.filter((th) => th.status !== 'done').length;

  const runningFocus: OverviewRunningFocusItem[] = [];
  if (snapshot.plan && visibleWorkItems.length > 0) {
    for (const item of visibleWorkItems) {
      const inReview = isWorkItemInReview(item);
      const verificationFailed = isWorkItemVerificationFailed(item);
      const activeByStatus =
        item.status === 'running' ||
        item.status === 'blocked' ||
        inReview ||
        verificationFailed;
      if (!activeByStatus || isWorkItemVerifiedDone(item)) continue;
      const owners = item.owners
        .map((name) => memberByLower.get(name.toLowerCase()))
        .filter((m): m is SwarmMemberRecord => m !== undefined);
      const primaryActivity =
        item.status === 'blocked'
          ? item.blockedReason || item.description
          : (owners.find((m) => m.activity)?.activity ?? item.description);
      runningFocus.push({
        id: item.id,
        title: item.title,
        owners,
        ownerNames: item.owners,
        activity: primaryActivity,
        inReview,
        verificationFailed,
        awaitingApproval: owners.some((m) => Boolean(m.awaitingApproval)),
        workItem: item,
      });
    }
  } else {
    // Graceful fallback when plan is null: derive running focus from active workers + brief posts
    const briefByAgent = new Map<string, SwarmBoardMessage>();
    for (const post of snapshot.posts) {
      if (post.kind === 'brief') {
        for (const target of post.mentions) {
          if (!briefByAgent.has(target.toLowerCase())) {
            briefByAgent.set(target.toLowerCase(), post);
          }
        }
      }
    }
    for (const member of snapshot.members) {
      if (member.role === 'coordinator' || member.role === 'monitor') continue;
      if (member.state === 'killed') continue;
      if (filterLower && member.name.toLowerCase() !== filterLower) continue;
      if (member.state !== 'working' && !member.awaitingApproval) continue;
      const brief = briefByAgent.get(member.name.toLowerCase());
      runningFocus.push({
        id: `member:${member.name}`,
        title: brief ? summarizeOneLine(brief.text, 80) : `@${member.name}`,
        owners: [member],
        ownerNames: [member.name],
        activity: member.activity,
        inReview: false,
        verificationFailed: false,
        awaitingApproval: Boolean(member.awaitingApproval),
      });
    }
  }

  let coordinatorLatestPost: SwarmBoardMessage | undefined;
  for (let i = snapshot.posts.length - 1; i >= 0; i--) {
    const post = snapshot.posts[i]!;
    const author = memberByLower.get(post.agent.toLowerCase());
    if (
      post.agent.toLowerCase() === 'coordinator' ||
      author?.role === 'coordinator'
    ) {
      coordinatorLatestPost = post;
      break;
    }
  }

  const teamChips = snapshot.members
    .filter(isEffectiveSwarmMember)
    .sort((a, b) => {
      if (a.role === 'coordinator') return -1;
      if (b.role === 'coordinator') return 1;
      return a.createdAt - b.createdAt;
    });

  return {
    goalTitle: snapshot.plan?.goal || snapshot.swarm.title,
    goalSummary: snapshot.plan?.goalSummary,
    hasPlan: allWorkItems.length > 0 || threads.length > 0,
    totalTasks: visibleWorkItems.length,
    verifiedDoneTasks,
    inReviewTasks,
    verificationFailedTasks,
    runningTasks,
    blockedTasks,
    openThreadsCount,
    totalThreadsCount: threads.length,
    runningFocus,
    threads,
    coordinatorLatestPost,
    teamChips,
  };
}

function buildThreadProjection(
  id: string,
  title: string,
  description: string | undefined,
  isOther: boolean,
  items: SwarmWorkItem[],
): OverviewThreadProjection {
  let doneCount = 0;
  let inReviewCount = 0;
  let runningCount = 0;
  let blockedCount = 0;
  for (const item of items) {
    if (isWorkItemVerifiedDone(item)) {
      doneCount++;
    } else if (isWorkItemInReview(item)) {
      inReviewCount++;
    } else if (
      item.status === 'blocked' ||
      isWorkItemVerificationFailed(item)
    ) {
      blockedCount++;
    } else if (item.status === 'running') {
      runningCount++;
    }
  }
  const totalCount = items.length;
  const status: OverviewThreadProjection['status'] =
    totalCount > 0 && doneCount === totalCount
      ? 'done'
      : blockedCount > 0 && runningCount === 0 && inReviewCount === 0
        ? 'blocked'
        : runningCount > 0 || inReviewCount > 0 || doneCount > 0
          ? 'moving'
          : 'queued';

  return {
    id,
    title,
    description,
    isOther,
    items,
    doneCount,
    inReviewCount,
    runningCount,
    blockedCount,
    totalCount,
    status,
  };
}

export function summarizeOneLine(text: string, maxLen: number): string {
  const firstLine =
    text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? text.trim();
  if (firstLine.length <= maxLen) return firstLine;
  return `${firstLine.slice(0, Math.max(1, maxLen - 1))}…`;
}

export interface MemberRowProjection {
  member: SwarmMemberRecord;
  currentTasks: SwarmWorkItem[];
  latestPost?: SwarmBoardMessage;
  tier: 'coordinator' | 'active' | 'standingBy' | 'retired';
}

export interface MembersProjection {
  coordinator: MemberRowProjection[];
  active: MemberRowProjection[];
  standingBy: MemberRowProjection[];
  retired: MemberRowProjection[];
}

export function projectMembers(
  snapshot: SwarmHydratedSnapshot,
  searchQuery: string,
): MembersProjection {
  const allWorkItems = dedupeWorkItems(snapshot.plan);
  const latestPostByAgent = new Map<string, SwarmBoardMessage>();
  for (const post of snapshot.posts) {
    latestPostByAgent.set(post.agent.toLowerCase(), post);
  }

  const allCoordinator: MemberRowProjection[] = [];
  const allActive: MemberRowProjection[] = [];
  const allStandingBy: MemberRowProjection[] = [];
  const allRetired: MemberRowProjection[] = [];

  for (const member of snapshot.members) {
    if (member.role === 'monitor') continue;
    const lower = member.name.toLowerCase();
    const currentTasks = allWorkItems.filter((item) =>
      item.owners.some((owner) => owner.toLowerCase() === lower),
    );
    const latestPost = latestPostByAgent.get(lower);

    if (member.role === 'coordinator' || lower === 'coordinator') {
      allCoordinator.push({
        member,
        currentTasks,
        latestPost,
        tier: 'coordinator',
      });
    } else if (member.state === 'killed') {
      allRetired.push({
        member,
        currentTasks,
        latestPost,
        tier: 'retired',
      });
    } else if (isMemberActive(member, allWorkItems)) {
      allActive.push({
        member,
        currentTasks,
        latestPost,
        tier: 'active',
      });
    } else {
      allStandingBy.push({
        member,
        currentTasks,
        latestPost,
        tier: 'standingBy',
      });
    }
  }

  const q = searchQuery.trim().toLowerCase();
  const matchesRow = (row: MemberRowProjection): boolean => {
    if (!q) return true;
    const m = row.member;
    if (m.name.toLowerCase().includes(q)) return true;
    if (m.state.toLowerCase().includes(q)) return true;
    if (m.role.toLowerCase().includes(q)) return true;
    if (m.workspaceMode.toLowerCase().includes(q)) return true;
    if (m.model?.toLowerCase().includes(q)) return true;
    if (m.reasoningEffort?.toLowerCase().includes(q)) return true;
    if (m.forkedFrom?.toLowerCase().includes(q)) return true;
    if (m.activity?.toLowerCase().includes(q)) return true;
    if (m.awaitingApproval && 'awaiting approval'.includes(q)) return true;
    if (
      row.currentTasks.some(
        (t) =>
          t.title.toLowerCase().includes(q) ||
          (t.description?.toLowerCase().includes(q) ?? false),
      )
    ) {
      return true;
    }
    return false;
  };

  return {
    coordinator: allCoordinator.filter(matchesRow),
    active: allActive.filter(matchesRow),
    standingBy: allStandingBy.filter(matchesRow),
    retired: allRetired.filter(matchesRow),
  };
}

export interface MentionsGraphNode {
  name: string;
  member?: SwarmMemberRecord;
  color: string;
  inactive: boolean;
  broadcastAllCount: number;
  postsCount: number;
}

export interface MentionsGraphEdge {
  from: string;
  to: string;
  directCount: number;
  broadcastCount: number;
  /** True when only `@all` expansion created this edge (rendered dashed). */
  dashedOnly: boolean;
  weight: number;
}

export interface MentionsGraphProjection {
  nodes: MentionsGraphNode[];
  edges: MentionsGraphEdge[];
  activePost?: SwarmBoardMessage;
}

/**
 * Aggregate directed weighted `(from -> to)` @mention edges strictly over
 * posts `#1..#k` (slice `[0, cursorCount)`). Deduplicates per post and drops self-loops.
 */
export function projectMentionsGraph(
  members: readonly SwarmMemberRecord[],
  posts: readonly SwarmBoardMessage[],
  cursorCount: number,
  options: { expandAll: boolean; hideInactive: boolean },
): MentionsGraphProjection {
  const prefix = posts.slice(
    0,
    Math.max(0, Math.min(cursorCount, posts.length)),
  );
  const memberMap = new Map<string, SwarmMemberRecord>();
  for (const member of members) {
    if (member.role === 'monitor') continue;
    memberMap.set(member.name.toLowerCase(), member);
  }

  const visibleNames = new Set<string>();
  for (const member of memberMap.values()) {
    if (options.hideInactive && member.state === 'killed') continue;
    visibleNames.add(member.name);
  }

  const broadcastCountByAgent = new Map<string, number>();
  const postCountByAgent = new Map<string, number>();
  const directEdgeCounts = new Map<string, number>();
  const broadcastEdgeCounts = new Map<string, number>();

  const canonicalName = (raw: string): string | undefined => {
    const member = memberMap.get(raw.toLowerCase());
    if (member) {
      return visibleNames.has(member.name) ? member.name : undefined;
    }
    return undefined;
  };

  for (const post of prefix) {
    const from = canonicalName(post.agent);
    if (!from) continue;
    postCountByAgent.set(from, (postCountByAgent.get(from) ?? 0) + 1);

    // Deduplicate direct targets within a single post and strip self-loops
    const uniqueDirectTargets = new Set<string>();
    for (const rawTarget of post.mentions) {
      if (rawTarget.toLowerCase() === 'all') continue;
      const to = canonicalName(rawTarget);
      if (!to || to === from) continue;
      uniqueDirectTargets.add(to);
    }
    for (const to of uniqueDirectTargets) {
      const key = `${from}\0${to}`;
      directEdgeCounts.set(key, (directEdgeCounts.get(key) ?? 0) + 1);
    }

    if (post.all) {
      broadcastCountByAgent.set(
        from,
        (broadcastCountByAgent.get(from) ?? 0) + 1,
      );
      if (options.expandAll) {
        for (const peer of visibleNames) {
          if (peer === from) continue;
          const key = `${from}\0${peer}`;
          broadcastEdgeCounts.set(key, (broadcastEdgeCounts.get(key) ?? 0) + 1);
        }
      }
    }
  }

  const nodes: MentionsGraphNode[] = [...visibleNames]
    .sort((a, b) => {
      const ma = memberMap.get(a.toLowerCase());
      const mb = memberMap.get(b.toLowerCase());
      if (ma?.role === 'coordinator') return -1;
      if (mb?.role === 'coordinator') return 1;
      return (ma?.createdAt ?? 0) - (mb?.createdAt ?? 0);
    })
    .map((name) => {
      const member = memberMap.get(name.toLowerCase());
      return {
        name,
        member,
        color: member
          ? getSwarmMemberColor(member)
          : getSwarmMemberColor({ name, role: 'worker' }),
        inactive: member?.state === 'killed',
        broadcastAllCount: broadcastCountByAgent.get(name) ?? 0,
        postsCount: postCountByAgent.get(name) ?? 0,
      };
    });

  const allEdgeKeys = new Set<string>([
    ...directEdgeCounts.keys(),
    ...broadcastEdgeCounts.keys(),
  ]);
  const edges: MentionsGraphEdge[] = [];
  for (const key of allEdgeKeys) {
    const [from, to] = key.split('\0') as [string, string];
    const directCount = directEdgeCounts.get(key) ?? 0;
    const broadcastCount = broadcastEdgeCounts.get(key) ?? 0;
    const dashedOnly = directCount === 0 && broadcastCount > 0;
    const weight = directCount > 0 ? directCount : broadcastCount;
    if (weight > 0) {
      edges.push({
        from,
        to,
        directCount,
        broadcastCount,
        dashedOnly,
        weight,
      });
    }
  }

  return {
    nodes,
    edges,
    activePost: prefix[prefix.length - 1],
  };
}

export interface HiveHexCluster {
  id: string;
  title: string;
  isCenter: boolean;
  isOther: boolean;
  doneCount: number;
  totalCount: number;
  ratio: number;
  members: SwarmMemberRecord[];
  items: SwarmWorkItem[];
}

export interface HiveBeam {
  fromHexId: string;
  toHexId: string;
  fromAgent: string;
  toAgent: string;
  seq: number;
}

export interface HiveWaitingArrow {
  fromHexId: string;
  toHexId: string;
  fromAgent: string;
  toAgent: string;
}

export interface HiveGraphProjection {
  center: HiveHexCluster;
  clusters: HiveHexCluster[];
  beams: HiveBeam[];
  waitingArrows: HiveWaitingArrow[];
  activePost?: SwarmBoardMessage;
}

/**
 * Project the Hive SVG hex layout:
 * - Center hex: Coordinator + overall verified done/total task ratio.
 * - Surrounding hexes: per-thread workstreams + fallback `Other` hex for
 *   non-coordinator members not placed into any thread workstream (or member-state
 *   clusters when `plan` is null).
 * - Recent message beams from the active replay post `#k`.
 * - `Waiting on` dashed arrows from `member.waitingOn`.
 */
export function projectHiveGraph(
  snapshot: SwarmHydratedSnapshot,
  posts: readonly SwarmBoardMessage[],
  cursorCount: number,
  otherClusterLabel: string,
  centerLabel: string,
  stateLabels: { active: string; standingBy: string },
): HiveGraphProjection {
  const prefix = posts.slice(
    0,
    Math.max(0, Math.min(cursorCount, posts.length)),
  );
  const activePost = prefix[prefix.length - 1];
  const allWorkItems = dedupeWorkItems(snapshot.plan);
  const workItemById = new Map(allWorkItems.map((item) => [item.id, item]));

  const visibleMembers = snapshot.members.filter(
    (m) => m.role !== 'monitor' && m.state !== 'killed',
  );
  const memberByLower = new Map(
    visibleMembers.map((m) => [m.name.toLowerCase(), m]),
  );

  const coordinators = visibleMembers.filter((m) => m.role === 'coordinator');
  const workers = visibleMembers.filter((m) => m.role !== 'coordinator');

  const verifiedDone = allWorkItems.filter(isWorkItemVerifiedDone).length;
  const totalTasks = allWorkItems.length;

  const center: HiveHexCluster = {
    id: '__coordinator__',
    title: centerLabel,
    isCenter: true,
    isOther: false,
    doneCount: verifiedDone,
    totalCount: totalTasks,
    ratio: totalTasks > 0 ? verifiedDone / totalTasks : 0,
    members: coordinators,
    items: allWorkItems,
  };

  const clusters: HiveHexCluster[] = [];
  const memberHexId = new Map<string, string>();
  for (const c of coordinators) {
    memberHexId.set(c.name.toLowerCase(), center.id);
  }

  if (snapshot.plan && snapshot.plan.threads.length > 0) {
    const placedWorkers = new Set<string>();
    for (const thread of snapshot.plan.threads) {
      const seenItems = new Set<string>();
      const items: SwarmWorkItem[] = [];
      for (const itemId of thread.workItemIds) {
        if (seenItems.has(itemId)) continue;
        seenItems.add(itemId);
        const item = workItemById.get(itemId);
        if (item) items.push(item);
      }
      const threadMembers: SwarmMemberRecord[] = [];
      const seenMembers = new Set<string>();
      for (const item of items) {
        for (const owner of item.owners) {
          const lower = owner.toLowerCase();
          if (seenMembers.has(lower)) continue;
          const m = memberByLower.get(lower);
          if (m && m.role !== 'coordinator') {
            seenMembers.add(lower);
            threadMembers.push(m);
            placedWorkers.add(lower);
            if (!memberHexId.has(lower)) {
              memberHexId.set(lower, thread.id);
            }
          }
        }
      }
      const doneCount = items.filter(isWorkItemVerifiedDone).length;
      clusters.push({
        id: thread.id,
        title: thread.title,
        isCenter: false,
        isOther: false,
        doneCount,
        totalCount: items.length,
        ratio: items.length > 0 ? doneCount / items.length : 0,
        members: threadMembers,
        items,
      });
    }

    // Hive fallback `Other` hex holds workers not placed in any thread hex
    const unplacedWorkers = workers.filter(
      (w) => !placedWorkers.has(w.name.toLowerCase()),
    );
    if (unplacedWorkers.length > 0) {
      const unplacedLower = new Set(
        unplacedWorkers.map((w) => w.name.toLowerCase()),
      );
      const otherItems = allWorkItems.filter((item) =>
        item.owners.some((o) => unplacedLower.has(o.toLowerCase())),
      );
      const otherDone = otherItems.filter(isWorkItemVerifiedDone).length;
      const doneMembers = unplacedWorkers.filter(
        (w) => w.state === 'waiting' || w.state === 'stopped',
      ).length;
      clusters.push({
        id: '__other__',
        title: otherClusterLabel,
        isCenter: false,
        isOther: true,
        doneCount: otherItems.length > 0 ? otherDone : doneMembers,
        totalCount:
          otherItems.length > 0 ? otherItems.length : unplacedWorkers.length,
        ratio:
          otherItems.length > 0
            ? otherDone / otherItems.length
            : unplacedWorkers.length > 0
              ? doneMembers / unplacedWorkers.length
              : 0,
        members: unplacedWorkers,
        items: otherItems,
      });
      for (const w of unplacedWorkers) {
        memberHexId.set(w.name.toLowerCase(), '__other__');
      }
    }
  } else {
    // Graceful fallback when no threads/plan exist: group workers by live state
    const activeWorkers = workers.filter((w) =>
      isMemberActive(w, allWorkItems),
    );
    const standingWorkers = workers.filter(
      (w) => !isMemberActive(w, allWorkItems),
    );
    if (activeWorkers.length > 0) {
      clusters.push({
        id: '__state_active__',
        title: stateLabels.active,
        isCenter: false,
        isOther: false,
        doneCount: 0,
        totalCount: activeWorkers.length,
        ratio: 0,
        members: activeWorkers,
        items: [],
      });
      for (const w of activeWorkers) {
        memberHexId.set(w.name.toLowerCase(), '__state_active__');
      }
    }
    if (standingWorkers.length > 0) {
      clusters.push({
        id: '__state_standing__',
        title: stateLabels.standingBy,
        isCenter: false,
        isOther: true,
        doneCount: standingWorkers.length,
        totalCount: standingWorkers.length,
        ratio: 1,
        members: standingWorkers,
        items: [],
      });
      for (const w of standingWorkers) {
        memberHexId.set(w.name.toLowerCase(), '__state_standing__');
      }
    }
  }

  // Recent message beams for the current replay post `#k`
  const beams: HiveBeam[] = [];
  if (activePost) {
    const fromHex = memberHexId.get(activePost.agent.toLowerCase());
    if (fromHex) {
      const targets = activePost.all
        ? visibleMembers
            .map((m) => m.name)
            .filter((n) => n.toLowerCase() !== activePost.agent.toLowerCase())
        : activePost.mentions;
      const seenHexPairs = new Set<string>();
      for (const target of targets) {
        const toHex = memberHexId.get(target.toLowerCase());
        if (!toHex || toHex === fromHex) continue;
        const pairKey = `${fromHex}\0${toHex}`;
        if (seenHexPairs.has(pairKey)) continue;
        seenHexPairs.add(pairKey);
        beams.push({
          fromHexId: fromHex,
          toHexId: toHex,
          fromAgent: activePost.agent,
          toAgent: target,
          seq: activePost.seq,
        });
      }
    }
  }

  // `Waiting on` dashed arrows from live member waitingOn hints
  const waitingArrows: HiveWaitingArrow[] = [];
  const seenWaiting = new Set<string>();
  for (const member of visibleMembers) {
    if (!member.waitingOn || member.waitingOn.length === 0) continue;
    const fromHex = memberHexId.get(member.name.toLowerCase());
    if (!fromHex) continue;
    for (const target of member.waitingOn) {
      const toHex = memberHexId.get(target.toLowerCase());
      if (!toHex || toHex === fromHex) continue;
      const key = `${fromHex}\0${toHex}\0${member.name}\0${target}`;
      if (seenWaiting.has(key)) continue;
      seenWaiting.add(key);
      waitingArrows.push({
        fromHexId: fromHex,
        toHexId: toHex,
        fromAgent: member.name,
        toAgent: target,
      });
    }
  }

  return {
    center,
    clusters,
    beams,
    waitingArrows,
    activePost,
  };
}

export function formatReplayDuration(
  posts: readonly SwarmBoardMessage[],
  cursorCount: number,
): { count: number; durationLabel: string } {
  const count = Math.max(0, Math.min(cursorCount, posts.length));
  if (count <= 1) {
    return { count, durationLabel: '0s' };
  }
  const start = posts[0]!.ts;
  const end = posts[count - 1]!.ts;
  const elapsedSec = Math.max(0, Math.round((end - start) / 1000));
  const mins = Math.floor(elapsedSec / 60);
  const secs = elapsedSec % 60;
  if (mins === 0) {
    return { count, durationLabel: `${secs}s` };
  }
  return { count, durationLabel: `${mins}m ${secs}s` };
}
