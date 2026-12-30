/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  CLIENT_MCP_OVER_WS_CONFIG_FLAG,
  isValidTrustedModelPrompt,
  type BridgePromptRequest,
  type ClientMcpOverWsRuntimeConfig,
} from '@qwen-code/acp-bridge/bridgeTypes';
import type { BridgeEvent } from '@qwen-code/acp-bridge/eventBus';
import { SessionNotFoundError } from '@qwen-code/acp-bridge/bridgeErrors';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import {
  SWARM_COORDINATOR_NAME,
  SWARM_MAX_LIVE_WORKERS,
  SWARM_MCP_SERVER_NAME,
  SWARM_REASONING_EFFORTS,
  type SwarmActivateParams,
  type SwarmAddParams,
  type SwarmBoardMessage,
  type SwarmDirectMessageParams,
  type SwarmDirectMessageRecord,
  type SwarmMemberRecord,
  type SwarmMemberRole,
  type SwarmMemberStatusEntry,
  type SwarmPlanPatch,
  type SwarmPostMessageParams,
  type SwarmReadBoardParams,
  type SwarmSendDirectMessageParams,
  type SwarmSnapshotResponse,
  type SwarmUpdateEvent,
  type SwarmWaitParams,
  type SwarmWorkspaceMode,
  type SwarmWorkItem,
} from './types.js';
import {
  SwarmStore,
  isPrototypeKey,
  validateSwarmMemberName,
  type SwarmReadSnapshotOptions,
} from './swarm-store.js';
import {
  SwarmMcpServer,
  formatWakePartition,
  type SwarmMcpToolBackend,
  type WakePostPartition,
} from './swarm-mcp-server.js';

import {
  defaultWorktreeOps,
  resumeSwarmWorker,
  spawnSwarmWorker,
  workerWorktree,
  type SwarmWorktreeOperations,
} from './swarm-worktree.js';
export type { SwarmWorktreeOperations } from './swarm-worktree.js';

const DEFAULT_STALL_WATCHDOG_MS = 15_000;
const SWARM_ADD_WORKERS_CONCURRENCY = 4;
const MAX_WAKE_FULL_POSTS_ALL_MODE = 20;
const MAX_WAKE_REF_CONTEXT_POSTS = 5;
const MAX_WAKE_DIGEST_POSTS = 10;
const MAX_DEFAULT_LIST_MODELS = 8;

interface ActiveSwarmSession {
  readonly swarmId: string;
  readonly coordinatorSessionId: string;
  readonly store: SwarmStore;
  readonly mcpOwners: Map<string, string>; // sessionId -> ownerId
  readonly eventStops: Map<string, AbortController>; // sessionId -> stop controller
  readonly pendingWakeMembers: Set<string>;
  readonly pendingDirectMessages: Map<string, SwarmDirectMessageRecord[]>;
  stallTimer: ReturnType<typeof setTimeout> | null;
  lastStallWakeHead: number;
  goalBatchEpoch: number;
  inFlightGoalSubmissions: number;
  goalBatchAccepted: boolean;
  goalBatchPriorState: SwarmMemberRecord['state'] | undefined;
  disposed: boolean;
}

function bumpCoordinatorStateEpoch(active: ActiveSwarmSession): void {
  active.goalBatchEpoch += 1;
  active.inFlightGoalSubmissions = 0;
}

export interface SwarmOrchestratorOptions {
  readonly stallWatchdogMs?: number;
  readonly worktreeOps?: SwarmWorktreeOperations;
}

export const SWARM_WORKER_STATIC_PREFIX = [
  '# Swarm Worker Protocol',
  'You are a persistent Swarm worker whose identity is bound by the daemon on the `swarm` MCP server.',
  '- Board discipline: keep `post_message` concise (<= 800 chars; <= 1,500 soft limit) with file paths and `#seq` refs — never paste raw logs or large diffs onto the public board.',
  '- Communication routing: use `send_direct_message(to, text)` for 1-on-1 code-review fixes, debugging back-and-forth, or private clarifications; reserve `post_message` for milestones, cross-module interface changes, verified findings/blockers, and handoffs.',
  '- Mention hygiene: `@member` wakes that peer; use `@all` only for swarm-wide decisions. Report dead ends or blockers immediately with concrete evidence (files, commands, error output).',
  '- Zero-token waiting: when you have handed off or have no remaining local work, call `swarm_wait(since: <highest_seq_read>)` and end your turn cleanly without polling.',
].join('\n');

export function buildCoordinatorActivationPrompt(goal?: string): string {
  const base = [
    '# Swarm Coordinator Activated',
    'You are the Coordinator of a daemon-managed Swarm sharing an ordered public message board (#1..#head) through the `swarm` MCP server.',
    '- Right-size the team: skip Swarm for simple (<3 min) tasks and handle them directly. For coupled coding work, default to a 2-4 member surgical pipeline (focused implementer(s) + an independent, cross-family `@verifier`).',
    '- Spawn & model routing: use `swarm(action: "add", ...)` with `workspace: "branch"` for concurrent writers and `"inherit"` for read-only work. Check `swarm(action: "models")` to pick a distinct model family for `@verifier`; avoid blindly lowering core implementer `reasoning_effort` (rework costs more than upfront reasoning).',
    '- Publish the plan early with `swarm_plan`. Group related tasks into threads, name the owners, and update progress and blocking reasons at milestones. Keep `submissionState` and `verificationState` separate.',
    '- Low-noise communication: keep public `post_message` concise (<= 800 chars, link file paths and `#seq` refs), route 1-on-1 review/fix loops through `send_direct_message`, and call `swarm_wait` (strictly non-blocking) to park cleanly at zero idle token cost.',
    '- Verify deliverables & merged worktrees: verify each deliverable against its assignment (a correct audit that finds a problem is a successful audit: record findings and set status "done" + verificationState "passed"; use "failed" for a deficient deliverable). After merging multiple `branch` worktrees, always verify the merged result together.',
    '- Lifecycle: leave peers parked for follow-up after reporting results. Use `swarm(action: "kill", ...)` only for deliberate retirement after landing any isolated edits, or `resume: true` on `add` to re-attach a stopped worker.',
  ].join('\n');
  return goal?.trim() ? `${base}\n\nSwarm Goal:\n${goal.trim()}` : base;
}

export function buildWorkerBriefPrompt(
  workerName: string,
  briefPost: SwarmBoardMessage,
  worktreePath?: string,
): string {
  const dynamicLines = [
    `Worker identity: @${workerName}`,
    ...(worktreePath ? [`Isolated worktree directory: ${worktreePath}`] : []),
    `Assignment brief (#${briefPost.seq} from @${briefPost.agent}):`,
    briefPost.text,
  ];
  return `${SWARM_WORKER_STATIC_PREFIX}\n\n${dynamicLines.join('\n')}`;
}

export function partitionWakePosts(
  unseen: readonly SwarmBoardMessage[],
  allPosts: readonly SwarmBoardMessage[],
  member: SwarmMemberRecord,
): WakePostPartition {
  if (member.mentionsOnly === false) {
    const fullPosts =
      unseen.length > MAX_WAKE_FULL_POSTS_ALL_MODE
        ? unseen.slice(-MAX_WAKE_FULL_POSTS_ALL_MODE)
        : [...unseen];
    // The wake claim advances `lastDeliveredSeq` past every unseen post, so
    // overflow that is not surfaced here is skipped without a trace.
    const overflow = unseen.slice(0, unseen.length - fullPosts.length);
    return {
      fullPosts,
      digestPosts: overflow.slice(-MAX_WAKE_DIGEST_POSTS),
      omittedDigestCount: Math.max(0, overflow.length - MAX_WAKE_DIGEST_POSTS),
    };
  }

  const directHits = unseen.filter((p) => qualifiesForMember(p, member));
  const directHitSeqs = new Set(directHits.map((p) => p.seq));
  const referencedSeqs = new Set<number>();
  for (const hit of directHits) {
    for (const refSeq of hit.refs) {
      if (!directHitSeqs.has(refSeq)) {
        referencedSeqs.add(refSeq);
      }
    }
  }

  const allRefMatches =
    referencedSeqs.size > 0
      ? allPosts.filter((p) => referencedSeqs.has(p.seq))
      : [];
  const refContext =
    allRefMatches.length > MAX_WAKE_REF_CONTEXT_POSTS
      ? allRefMatches.slice(-MAX_WAKE_REF_CONTEXT_POSTS)
      : allRefMatches;

  const fullBySeq = new Map<number, SwarmBoardMessage>();
  for (const post of refContext) fullBySeq.set(post.seq, post);
  for (const post of directHits) fullBySeq.set(post.seq, post);
  const fullPosts = [...fullBySeq.values()].sort((a, b) => a.seq - b.seq);

  const otherUnseen = unseen.filter(
    (p) => !fullBySeq.has(p.seq) && p.agent !== member.name,
  );
  const omittedDigestCount = Math.max(
    0,
    otherUnseen.length - MAX_WAKE_DIGEST_POSTS,
  );
  const digestPosts =
    otherUnseen.length > MAX_WAKE_DIGEST_POSTS
      ? otherUnseen.slice(-MAX_WAKE_DIGEST_POSTS)
      : otherUnseen;

  return { fullPosts, digestPosts, omittedDigestCount };
}

function buildWakePrompt(
  memberName: string,
  partition: WakePostPartition,
  isStall = false,
): string {
  if (isStall) {
    return [
      `[Swarm Stall Watchdog for @${memberName}]`,
      'All Swarm workers are idle/stopped and unfinished plan work items remain.',
      'Check `swarm(action: "status")` and `read_board`, then either nudge a peer, update `swarm_plan`, or wrap up.',
    ].join('\n');
  }
  return [
    `[Swarm Board Wake for @${memberName}]`,
    'New qualifying message(s) arrived on the Swarm board:',
    '',
    formatWakePartition(partition),
    '',
    'Respond on the board via `post_message` if action is needed, use `send_direct_message` for private 1-on-1 follow-ups, or call `swarm_wait` to park cleanly.',
  ].join('\n');
}

function buildDirectMessagesPrompt(
  messages: readonly SwarmDirectMessageRecord[],
): { displayText: string; modelPrompt: string } {
  const blocks = messages.map(
    (dm) => `[Swarm Direct Message #${dm.seq} from @${dm.from}]\n${dm.text}`,
  );
  const lastSender = messages[messages.length - 1]!.from;
  const replyHint = `(Reply via send_direct_message(to: "${lastSender}") for private follow-up, or post_message for team-wide updates.)`;
  const displayText = blocks.join('\n\n');
  const modelPrompt = `${displayText}\n${replyHint}`;
  return { displayText, modelPrompt };
}

function buildResumePrompt(
  workerName: string,
  partition: WakePostPartition,
  recentDms: readonly SwarmDirectMessageRecord[],
  briefPost?: SwarmBoardMessage,
): { displayText: string; modelPrompt: string } {
  const sections: string[] = [
    `[Swarm Worker Resumed: @${workerName}]`,
    'Your Swarm session has been re-attached and MCP tools are active again.',
  ];
  if (briefPost) {
    sections.push(
      `Resume instructions (#${briefPost.seq} from @${briefPost.agent}):\n${briefPost.text}`,
    );
  }
  if (
    partition.fullPosts.length > 0 ||
    partition.digestPosts.length > 0 ||
    partition.omittedDigestCount > 0
  ) {
    sections.push(`Unread board activity:\n${formatWakePartition(partition)}`);
  } else {
    sections.push('No unread board activity since your last delivered seq.');
  }
  if (recentDms.length > 0) {
    sections.push(
      `Recent direct messages:\n${recentDms
        .map((dm) => `#${dm.seq} from @${dm.from}: ${dm.text}`)
        .join('\n')}`,
    );
  }
  const displayText = sections.join('\n\n');
  const modelPrompt = `${displayText}\n\nContinue your assigned work, use \`send_direct_message\` or \`post_message\` for updates, or call \`swarm_wait\` to park cleanly.`;
  return { displayText, modelPrompt };
}

interface RawCatalogModel {
  modelId: string;
  name?: string;
  provider?: string;
  _meta?: {
    provider?: string;
    authType?: string;
    channelKey?: string;
    baseModelId?: string;
  };
}

function inferModelProvider(model: RawCatalogModel): string | undefined {
  const explicit = model.provider?.trim() || model._meta?.provider?.trim();
  if (explicit) return explicit;
  const authType = model._meta?.authType?.trim();
  if (authType) return authType;
  const slashIdx = model.modelId.indexOf('/');
  if (slashIdx > 0) return model.modelId.slice(0, slashIdx);
  return undefined;
}

function inferModelFamily(model: RawCatalogModel, provider?: string): string {
  const rawBase = (model._meta?.baseModelId ?? model.modelId)
    .toLowerCase()
    .replace(/\([^)]*\)$/, '')
    .trim();
  const slashIdx = rawBase.lastIndexOf('/');
  const leaf = slashIdx >= 0 ? rawBase.slice(slashIdx + 1) : rawBase;
  if (leaf.includes('claude')) return 'anthropic';
  if (/^(gpt|o[1-9]|codex)/.test(leaf) || leaf.includes('gpt-'))
    return 'openai';
  if (leaf.includes('gemini')) return 'google';
  if (leaf.includes('qwen')) return 'qwen';
  if (leaf.includes('deepseek')) return 'deepseek';
  if (leaf.includes('glm')) return 'zhipu';
  if (leaf.includes('kimi') || leaf.includes('moonshot')) return 'moonshot';
  if (leaf.includes('minimax')) return 'minimax';
  if (leaf.includes('llama')) return 'meta';
  return provider?.toLowerCase() || leaf.split(/[-_:]/)[0] || leaf;
}

function selectDefaultCatalogModels(
  currentModelId: string,
  catalog: readonly RawCatalogModel[],
): Array<{
  id: string;
  label?: string;
  provider?: string;
  isCurrent?: boolean;
}> {
  const deduped: Array<{
    raw: RawCatalogModel;
    provider?: string;
    family: string;
  }> = [];
  const seenIds = new Set<string>();
  for (const item of catalog) {
    if (seenIds.has(item.modelId)) continue;
    seenIds.add(item.modelId);
    const provider = inferModelProvider(item);
    deduped.push({
      raw: item,
      provider,
      family: inferModelFamily(item, provider),
    });
  }

  const current = deduped.find((e) => e.raw.modelId === currentModelId);
  const others = deduped.filter((e) => e.raw.modelId !== currentModelId);
  const pickedOthers: typeof deduped = [];
  const pickedIds = new Set<string>();
  const seenFamilies = new Set<string>(current ? [current.family] : []);
  const seenProviders = new Set<string>(
    current?.provider ? [current.provider.toLowerCase()] : [],
  );

  // Pass 1: prioritize distinct model families
  for (const entry of others) {
    if (pickedOthers.length >= MAX_DEFAULT_LIST_MODELS) break;
    if (seenFamilies.has(entry.family)) continue;
    seenFamilies.add(entry.family);
    if (entry.provider) seenProviders.add(entry.provider.toLowerCase());
    pickedIds.add(entry.raw.modelId);
    pickedOthers.push(entry);
  }

  // Pass 2: prioritize distinct providers
  for (const entry of others) {
    if (pickedOthers.length >= MAX_DEFAULT_LIST_MODELS) break;
    if (pickedIds.has(entry.raw.modelId)) continue;
    const providerKey = entry.provider?.toLowerCase();
    if (!providerKey || seenProviders.has(providerKey)) continue;
    seenProviders.add(providerKey);
    pickedIds.add(entry.raw.modelId);
    pickedOthers.push(entry);
  }

  // Pass 3: fill remaining slots in catalog order
  for (const entry of others) {
    if (pickedOthers.length >= MAX_DEFAULT_LIST_MODELS) break;
    if (pickedIds.has(entry.raw.modelId)) continue;
    pickedIds.add(entry.raw.modelId);
    pickedOthers.push(entry);
  }

  const ordered = current ? [current, ...pickedOthers] : pickedOthers;
  return ordered.map(({ raw, provider }) => ({
    id: raw.modelId,
    ...(raw.name !== undefined ? { label: raw.name } : {}),
    ...(provider ? { provider } : {}),
    isCurrent: raw.modelId === currentModelId,
  }));
}

function isVerifiedDone(item: SwarmWorkItem): boolean {
  return (
    item.verificationState === 'passed' ||
    (item.verificationState === undefined &&
      item.status === 'done' &&
      item.submissionState !== 'submitted' &&
      item.submissionState !== 'rejected')
  );
}

function qualifiesForMember(
  post: SwarmBoardMessage,
  member: SwarmMemberRecord,
): boolean {
  if (post.agent === member.name) return false;
  if (post.all) return true;
  if (post.mentions.includes(member.name)) return true;
  return member.mentionsOnly === false;
}

/**
 * Daemon-native multi-session Swarm orchestrator scoped to one WorkspaceRuntime.
 *
 * Manages active Swarms in `packages/serve`, spawns worker ACP sessions via
 * `runtime.bridge`, binds first-party session-scoped `'swarm'` MCP servers via
 * `runtime.clientMcpSenderRegistry`, and handles bidirectional zero-token
 * wake-up without touching `packages/core`, `packages/cli`, or `packages/harness`.
 */
export class SwarmOrchestrator implements SwarmMcpToolBackend {
  private readonly swarmsById = new Map<string, ActiveSwarmSession>();
  private readonly swarmIdByCoordinatorSession = new Map<string, string>();
  private readonly startingSessions = new Set<string>();
  private readonly startingIds = new Set<string>();
  private readonly listeners = new Set<(event: SwarmUpdateEvent) => void>();
  private readonly mcpServer: SwarmMcpServer;
  private readonly stallWatchdogMs: number;
  private readonly worktreeOps: SwarmWorktreeOperations;

  constructor(
    private readonly runtime: WorkspaceRuntime,
    options: SwarmOrchestratorOptions = {},
  ) {
    this.stallWatchdogMs = options.stallWatchdogMs ?? DEFAULT_STALL_WATCHDOG_MS;
    this.worktreeOps = options.worktreeOps ?? defaultWorktreeOps;
    this.mcpServer = new SwarmMcpServer(this);
  }

  subscribe(listener: (event: SwarmUpdateEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitUpdated(
    active: ActiveSwarmSession,
    head: number,
    reason: string,
  ): void {
    const event: SwarmUpdateEvent = {
      type: 'swarm_updated',
      sessionId: active.coordinatorSessionId,
      swarmId: active.swarmId,
      head,
      reason,
    };
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber errors
      }
    }
  }

  private getActiveOrThrow(swarmId: string): ActiveSwarmSession {
    const active = this.swarmsById.get(swarmId);
    if (!active || active.disposed) {
      throw new Error(`Swarm "${swarmId}" is not active.`);
    }
    return active;
  }

  getActiveSwarmForSession(sessionId: string): ActiveSwarmSession | undefined {
    const swarmId = this.swarmIdByCoordinatorSession.get(sessionId);
    const active = swarmId ? this.swarmsById.get(swarmId) : undefined;
    return active?.coordinatorSessionId === sessionId ? active : undefined;
  }

  private async attachSwarmMcp(
    active: ActiveSwarmSession,
    sessionId: string,
    memberName: string,
    role: SwarmMemberRole,
  ): Promise<void> {
    const ownerId = `swarm:${active.swarmId}:${memberName}:${randomUUID().slice(0, 8)}`;
    if (
      this.runtime.clientMcpSenderRegistry.hasFirstPartySession(
        SWARM_MCP_SERVER_NAME,
        sessionId,
      )
    ) {
      throw new Error('Session already belongs to a Swarm.');
    }

    this.runtime.clientMcpSenderRegistry.setSession(
      SWARM_MCP_SERVER_NAME,
      sessionId,
      (payload) => {
        if (active.disposed) throw new Error('Swarm has stopped.');
        return this.mcpServer.handleMessage(payload, {
          swarmId: active.swarmId,
          sessionId,
          memberName,
          role,
        });
      },
      ownerId,
      undefined,
      undefined,
      { firstParty: true },
    );

    const config: ClientMcpOverWsRuntimeConfig = {
      type: 'sdk',
      [CLIENT_MCP_OVER_WS_CONFIG_FLAG]: true,
    };

    try {
      const result = await this.runtime.bridge.addSessionRuntimeMcpServer(
        sessionId,
        SWARM_MCP_SERVER_NAME,
        config,
        ownerId,
        { firstParty: true },
      );
      if ('skipped' in result && result.skipped) {
        throw new Error(
          `Failed to attach Swarm MCP server to session "${sessionId}": ${result.reason}`,
        );
      }
      active.mcpOwners.set(sessionId, ownerId);
    } catch (error) {
      this.runtime.clientMcpSenderRegistry.deleteSession(
        SWARM_MCP_SERVER_NAME,
        sessionId,
        ownerId,
      );
      throw error;
    }
  }

  private async detachSwarmMcp(
    active: ActiveSwarmSession,
    sessionId: string,
  ): Promise<void> {
    const ownerId = active.mcpOwners.get(sessionId);
    if (!ownerId) return;
    active.mcpOwners.delete(sessionId);
    const removed = this.runtime.clientMcpSenderRegistry.deleteSession(
      SWARM_MCP_SERVER_NAME,
      sessionId,
      ownerId,
    );
    if (!removed) return;
    try {
      await this.runtime.bridge.removeSessionRuntimeMcpServer(
        sessionId,
        SWARM_MCP_SERVER_NAME,
        ownerId,
        { firstParty: true },
      );
    } catch (error) {
      if (!(error instanceof SessionNotFoundError)) {
        // Best-effort detach on teardown
      }
    }
  }

  /**
   * Binds a member's bridge event stream. Returns false when no subscription
   * could be established at all: a member nobody watches is never reclaimed,
   * so the caller must undo its registration instead of carrying on.
   */
  private watchMemberSession(
    active: ActiveSwarmSession,
    sessionId: string,
    memberName: string,
    allowRebind = true,
  ): boolean {
    active.eventStops.get(sessionId)?.abort();
    const stopController = new AbortController();
    active.eventStops.set(sessionId, stopController);

    let stream: AsyncIterable<BridgeEvent>;
    try {
      stream = this.runtime.bridge.subscribeEvents(sessionId, {
        signal: stopController.signal,
      });
    } catch {
      return false;
    }

    void (async () => {
      try {
        for await (const event of stream) {
          if (stopController.signal.aborted || active.disposed) break;
          if (event.type === 'client_evicted') {
            // The bus dropped this consumer and closed the stream, so nothing
            // would ever reclaim the member. Rebind once; if that is
            // impossible too, retire it here.
            if (
              !allowRebind ||
              !this.watchMemberSession(active, sessionId, memberName, false)
            ) {
              await this.retireUnwatchedMember(active, sessionId, memberName);
            }
            return;
          }
          if (
            event.type === 'session_closed' ||
            event.type === 'session_died'
          ) {
            if (sessionId === active.coordinatorSessionId) {
              await this.stopSwarm(sessionId);
            } else {
              active.eventStops.delete(sessionId);
              stopController.abort();
              active.pendingWakeMembers.delete(memberName);
              active.pendingDirectMessages.delete(memberName);
              await this.detachSwarmMcp(active, sessionId);
              await this.handleBridgeEvent(active, memberName, event);
            }
            break;
          }
          await this.handleBridgeEvent(active, memberName, event);
        }
      } catch {
        // Stream closed on session shutdown or abort
      }
    })();
    return true;
  }

  /** Last resort for a member whose event stream cannot be observed again. */
  private async retireUnwatchedMember(
    active: ActiveSwarmSession,
    sessionId: string,
    memberName: string,
  ): Promise<void> {
    if (active.disposed) return;
    if (sessionId === active.coordinatorSessionId) {
      await this.stopSwarm(sessionId).catch(() => {});
      return;
    }
    active.eventStops.get(sessionId)?.abort();
    active.eventStops.delete(sessionId);
    active.pendingWakeMembers.delete(memberName);
    active.pendingDirectMessages.delete(memberName);
    await this.detachSwarmMcp(active, sessionId);
    await this.runtime.bridge.cancelSession(sessionId).catch(() => {});
    await this.runtime.bridge.closeSession(sessionId).catch(() => {});
    await active.store.updateRoster((members) => {
      const m = members.find((x) => x.name === memberName);
      if (m && m.state !== 'killed') {
        m.state = 'stopped';
        m.awaitingApproval = false;
        m.updatedAt = Date.now();
      }
    });
    const head = await active.store.getHead();
    this.emitUpdated(active, head, 'member_stopped');
    this.scheduleStallWatchdog(active);
  }

  private async handleBridgeEvent(
    active: ActiveSwarmSession,
    memberName: string,
    event: BridgeEvent,
  ): Promise<void> {
    const kind = (event as { type?: string }).type;
    if (!kind) return;

    if (kind === 'permission_request') {
      await active.store.updateRoster((members) => {
        const m = members.find((x) => x.name === memberName);
        if (m && m.state !== 'killed') {
          m.awaitingApproval = true;
          m.updatedAt = Date.now();
        }
      });
      this.emitUpdated(
        active,
        await active.store.getHead(),
        'approval_requested',
      );
      return;
    }

    if (
      kind === 'permission_resolved' ||
      kind === 'permission_already_resolved'
    ) {
      await active.store.updateRoster((members) => {
        const m = members.find((x) => x.name === memberName);
        if (m && m.state !== 'killed') {
          m.awaitingApproval = false;
          m.updatedAt = Date.now();
        }
      });
      this.emitUpdated(
        active,
        await active.store.getHead(),
        'approval_resolved',
      );
      return;
    }

    if (kind === 'pending_prompt_started') {
      let updated = false;
      await active.store.updateRoster((members) => {
        const m = members.find((x) => x.name === memberName);
        // A queued prompt promoted past a `turn_error` really is running, so
        // `stopped` must be revivable; only `killed` is terminal here.
        if (m && m.state !== 'killed') {
          m.state = 'working';
          m.updatedAt = Date.now();
          if (memberName === SWARM_COORDINATOR_NAME) {
            bumpCoordinatorStateEpoch(active);
          }
          updated = true;
        }
      });
      if (!updated || active.disposed) return;
      if (active.stallTimer) {
        clearTimeout(active.stallTimer);
        active.stallTimer = null;
      }
      this.emitUpdated(active, await active.store.getHead(), 'member_working');
      return;
    }

    if (
      kind === 'turn_complete' ||
      kind === 'turn_error' ||
      kind === 'session_closed' ||
      kind === 'session_died'
    ) {
      const nextState = kind === 'turn_complete' ? 'waiting' : 'stopped';
      await active.store.updateRoster((members) => {
        const m = members.find((x) => x.name === memberName);
        if (m && m.state !== 'killed') {
          m.state = nextState;
          m.awaitingApproval = false;
          m.updatedAt = Date.now();
          if (memberName === SWARM_COORDINATOR_NAME) {
            bumpCoordinatorStateEpoch(active);
          }
        }
      });
      const head = await active.store.getHead();
      this.emitUpdated(active, head, `member_${nextState}`);

      let dmDelivered = false;
      if ((active.pendingDirectMessages.get(memberName)?.length ?? 0) > 0) {
        dmDelivered = await this.deliverPendingDirectMessagesForMember(
          active,
          memberName,
        ).catch(() => false);
      }
      if (!dmDelivered && active.pendingWakeMembers.has(memberName)) {
        active.pendingWakeMembers.delete(memberName);
        // A rejected wake must not end the member's event subscription;
        // deliverPendingWakeForMember already rolled the claim back.
        await this.deliverPendingWakeForMember(active, memberName).catch(
          () => {},
        );
      }
      this.scheduleStallWatchdog(active);
    }
  }

  private async sendSessionPrompt(
    sessionId: string,
    text: string,
    modelPrompt?: string,
    activationSwarmId?: string,
  ): Promise<void> {
    // Oversized model-only instructions would be rejected by the bridge.
    // Preserve the original prompt in that case.
    const separate = isValidTrustedModelPrompt(modelPrompt);
    const req: BridgePromptRequest = {
      sessionId,
      prompt: [{ type: 'text', text: separate ? text : (modelPrompt ?? text) }],
    };
    // Fire prompt asynchronously; completion is observed via subscribeEvents
    const promptId = activationSwarmId
      ? `swarm:activate:${activationSwarmId}:${randomUUID()}`
      : undefined;
    await new Promise<void>((resolve, reject) => {
      this.runtime.bridge
        .sendPrompt(sessionId, req, undefined, {
          promptId,
          modelPrompt: separate ? modelPrompt : undefined,
          onPromptAdmitted: resolve,
        })
        .then(() => resolve(), reject);
    });
  }

  private async deliverPendingWakeForMember(
    active: ActiveSwarmSession,
    memberName: string,
  ): Promise<boolean> {
    if (active.disposed) return false;
    const [roster, posts] = await Promise.all([
      active.store.readRoster(),
      active.store.readBoard(),
    ]);
    const member = roster.find((m) => m.name === memberName);
    if (
      !member ||
      member.state === 'killed' ||
      !member.sessionId ||
      !active.mcpOwners.has(member.sessionId)
    ) {
      return false;
    }
    if (member.state === 'working') {
      active.pendingWakeMembers.add(memberName);
      return false;
    }

    const cursor = Math.max(
      member.lastDeliveredSeq ?? 0,
      member.waitSince ?? 0,
    );
    const unseen = posts.filter((p) => p.seq > cursor);
    const qualifying = unseen.filter((p) => qualifiesForMember(p, member));
    if (qualifying.length === 0) return false;

    const latestSeq = unseen[unseen.length - 1]!.seq;
    let claimed = false;
    await active.store.updateRoster((members) => {
      const m = members.find((x) => x.name === memberName);
      if (
        active.disposed ||
        !m?.sessionId ||
        !active.mcpOwners.has(m.sessionId) ||
        m.state === 'killed'
      )
        return;
      if (m.state === 'working') {
        active.pendingWakeMembers.add(memberName);
        return;
      }
      if (latestSeq > Math.max(m.lastDeliveredSeq ?? 0, m.waitSince ?? 0)) {
        claimed = true;
        m.state = 'working';
        m.lastDeliveredSeq = latestSeq;
        m.updatedAt = Date.now();
        if (memberName === SWARM_COORDINATOR_NAME) {
          bumpCoordinatorStateEpoch(active);
        }
      }
    });
    const head = posts.length > 0 ? posts[posts.length - 1]!.seq : 0;
    if (!claimed || active.disposed || !active.mcpOwners.has(member.sessionId))
      return false;
    const partition = partitionWakePosts(unseen, posts, member);
    this.emitUpdated(active, head, `wake_${memberName}`);
    try {
      await this.sendSessionPrompt(
        member.sessionId,
        formatWakePartition(partition),
        buildWakePrompt(memberName, partition),
      );
    } catch (error) {
      // The prompt never reached the queue, so undo the claim: a member left
      // `working` with an advanced cursor drops this post permanently and
      // keeps the stall watchdog from ever firing.
      active.pendingWakeMembers.add(memberName);
      await active.store.updateRoster((members) => {
        const m = members.find((x) => x.name === memberName);
        if (m?.state !== 'working' || m.lastDeliveredSeq !== latestSeq) return;
        m.state = member.state;
        m.lastDeliveredSeq = member.lastDeliveredSeq;
        m.updatedAt = Date.now();
        if (memberName === SWARM_COORDINATOR_NAME) {
          bumpCoordinatorStateEpoch(active);
        }
      });
      throw error;
    }
    return true;
  }

  /**
   * Hook point for mid-turn live steering (Wave 2: `bridge.enqueueMidTurnMessage`).
   * Returning false falls back to queuing the direct message until `turn_complete`.
   */
  protected async trySteerWorkingMember(
    _active: ActiveSwarmSession,
    _member: SwarmMemberRecord,
    _messages: readonly SwarmDirectMessageRecord[],
  ): Promise<boolean> {
    return false;
  }

  private enqueuePendingDirectMessage(
    active: ActiveSwarmSession,
    memberName: string,
    message: SwarmDirectMessageRecord,
  ): void {
    const queue = active.pendingDirectMessages.get(memberName);
    if (queue) {
      queue.push(message);
    } else {
      active.pendingDirectMessages.set(memberName, [message]);
    }
  }

  private async deliverPendingDirectMessagesForMember(
    active: ActiveSwarmSession,
    memberName: string,
  ): Promise<boolean> {
    if (active.disposed) return false;
    const queued = active.pendingDirectMessages.get(memberName);
    if (!queued || queued.length === 0) return false;

    let sessionId: string | undefined;
    let priorState: SwarmMemberRecord['state'] | undefined;
    let claimed = false;
    await active.store.updateRoster((members) => {
      const m = members.find((x) => x.name === memberName);
      if (
        active.disposed ||
        !m?.sessionId ||
        !active.mcpOwners.has(m.sessionId) ||
        m.state === 'killed' ||
        m.state === 'working'
      ) {
        return;
      }
      claimed = true;
      sessionId = m.sessionId;
      priorState = m.state;
      m.state = 'working';
      m.updatedAt = Date.now();
      if (memberName === SWARM_COORDINATOR_NAME) {
        bumpCoordinatorStateEpoch(active);
      }
    });
    if (
      !claimed ||
      !sessionId ||
      active.disposed ||
      !active.mcpOwners.has(sessionId)
    ) {
      return false;
    }

    const batch = active.pendingDirectMessages.get(memberName);
    if (!batch || batch.length === 0) {
      await active.store.updateRoster((members) => {
        const m = members.find((x) => x.name === memberName);
        if (m?.state === 'working' && priorState !== undefined) {
          m.state = priorState;
          m.updatedAt = Date.now();
          if (memberName === SWARM_COORDINATOR_NAME) {
            bumpCoordinatorStateEpoch(active);
          }
        }
      });
      return false;
    }
    const taken = batch.splice(0, batch.length);
    if (batch.length === 0) {
      active.pendingDirectMessages.delete(memberName);
    }

    const { displayText, modelPrompt } = buildDirectMessagesPrompt(taken);
    try {
      await this.sendSessionPrompt(sessionId, displayText, modelPrompt);
    } catch (error) {
      const existing = active.pendingDirectMessages.get(memberName);
      active.pendingDirectMessages.set(
        memberName,
        existing ? [...taken, ...existing] : [...taken],
      );
      await active.store.updateRoster((members) => {
        const m = members.find((x) => x.name === memberName);
        if (m?.state === 'working' && priorState !== undefined) {
          m.state = priorState;
          m.updatedAt = Date.now();
          if (memberName === SWARM_COORDINATOR_NAME) {
            bumpCoordinatorStateEpoch(active);
          }
        }
      });
      throw error;
    }

    this.emitUpdated(
      active,
      await active.store.getHead(),
      'direct_message_sent',
    );
    return true;
  }

  private scheduleStallWatchdog(active: ActiveSwarmSession): void {
    if (active.stallTimer) {
      clearTimeout(active.stallTimer);
      active.stallTimer = null;
    }
    if (active.disposed || this.stallWatchdogMs <= 0) return;

    active.stallTimer = setTimeout(() => {
      active.stallTimer = null;
      void this.checkStallAndWakeCoordinator(active).catch(() => {});
    }, this.stallWatchdogMs);
    active.stallTimer.unref?.();
  }

  private async checkStallAndWakeCoordinator(
    active: ActiveSwarmSession,
  ): Promise<void> {
    if (active.disposed) return;
    const [roster, plan, head] = await Promise.all([
      active.store.readRoster(),
      active.store.readPlan(),
      active.store.getHead(),
    ]);
    if (active.disposed || head <= active.lastStallWakeHead) return;

    const nonKilled = roster.filter((m) => m.state !== 'killed');
    const anyWorking = nonKilled.some((m) => m.state === 'working');
    const anyApproval = nonKilled.some((m) => m.awaitingApproval === true);
    if (anyWorking || anyApproval) return;

    const hasUnfinished = Object.values(plan?.workItems ?? {}).some(
      (item) => !isVerifiedDone(item) && item.status !== 'stopped',
    );
    if (!hasUnfinished) return;

    const coordinator = roster.find((m) => m.name === SWARM_COORDINATOR_NAME);
    if (!coordinator?.sessionId) return;

    const priorStallWakeHead = active.lastStallWakeHead;
    const priorState = coordinator.state;
    active.lastStallWakeHead = head;
    await active.store.updateRoster((members) => {
      const c = members.find((x) => x.name === SWARM_COORDINATOR_NAME);
      if (c) {
        c.state = 'working';
        c.updatedAt = Date.now();
        bumpCoordinatorStateEpoch(active);
      }
    });
    if (active.disposed) return;
    this.emitUpdated(active, head, 'stall_wake_coordinator');
    try {
      await this.sendSessionPrompt(
        coordinator.sessionId,
        'Swarm · Check pending work',
        buildWakePrompt(
          SWARM_COORDINATOR_NAME,
          { fullPosts: [], digestPosts: [], omittedDigestCount: 0 },
          true,
        ),
      );
    } catch (error) {
      // The wake never reached the queue: hand the head back so a later tick
      // retries, and un-pin the coordinator so `anyWorking` stops masking it.
      active.lastStallWakeHead = priorStallWakeHead;
      await active.store.updateRoster((members) => {
        const c = members.find((x) => x.name === SWARM_COORDINATOR_NAME);
        if (c?.state !== 'working') return;
        c.state = priorState;
        c.updatedAt = Date.now();
        bumpCoordinatorStateEpoch(active);
      });
      throw error;
    }
  }

  async activateSwarm(
    coordinatorSessionId: string,
    params: SwarmActivateParams = {},
  ): Promise<SwarmSnapshotResponse> {
    const existing = this.getActiveSwarmForSession(coordinatorSessionId);
    if (existing?.disposed) throw new Error('Swarm is stopping.');
    if (existing) {
      if (params.swarmId && params.swarmId !== existing.swarmId) {
        throw new Error('Another Swarm is active in this session.');
      }
      if (params.goal?.trim()) {
        let batchEpoch = 0;
        let transitionedToWorking = false;
        await existing.store.updateRoster((members) => {
          if (existing.disposed) throw new Error('Swarm is stopping.');
          const c = members.find((x) => x.name === SWARM_COORDINATOR_NAME);
          if (!c) return;
          if (existing.inFlightGoalSubmissions === 0) {
            existing.goalBatchPriorState = c.state;
            existing.goalBatchAccepted = false;
            existing.goalBatchEpoch += 1;
          }
          batchEpoch = existing.goalBatchEpoch;
          existing.inFlightGoalSubmissions += 1;
          if (c.state !== 'working') transitionedToWorking = true;
          c.state = 'working';
          c.updatedAt = Date.now();
        });
        if (transitionedToWorking && !existing.disposed) {
          this.emitUpdated(
            existing,
            await existing.store.getHead(),
            'member_working',
          );
        }
        try {
          await this.sendSessionPrompt(
            coordinatorSessionId,
            params.goal.trim(),
            buildCoordinatorActivationPrompt(params.goal),
            existing.swarmId,
          );
          if (existing.goalBatchEpoch === batchEpoch) {
            existing.goalBatchAccepted = true;
            existing.inFlightGoalSubmissions = Math.max(
              0,
              existing.inFlightGoalSubmissions - 1,
            );
          }
        } catch (error) {
          // Only roll back when this rejection ends an unaccepted batch and no
          // newer turn or accepted goal has taken ownership of coordinator state.
          let restoredState: SwarmMemberRecord['state'] | undefined;
          await existing.store.updateRoster((members) => {
            if (existing.goalBatchEpoch === batchEpoch) {
              existing.inFlightGoalSubmissions = Math.max(
                0,
                existing.inFlightGoalSubmissions - 1,
              );
            }
            const c = members.find((x) => x.name === SWARM_COORDINATOR_NAME);
            if (
              existing.disposed ||
              !c ||
              c.state !== 'working' ||
              existing.goalBatchEpoch !== batchEpoch ||
              existing.inFlightGoalSubmissions > 0 ||
              existing.goalBatchAccepted ||
              existing.goalBatchPriorState === undefined
            ) {
              return;
            }
            if (existing.goalBatchPriorState !== 'working') {
              c.state = existing.goalBatchPriorState;
              c.updatedAt = Date.now();
              restoredState = c.state;
            }
          });
          if (restoredState && !existing.disposed) {
            this.emitUpdated(
              existing,
              await existing.store.getHead(),
              `member_${restoredState}`,
            );
          }
          throw error;
        }
      }
      return existing.store.buildSnapshot(
        { state: 'live' },
        existing.mcpOwners,
      );
    }

    if (
      this.startingSessions.has(coordinatorSessionId) ||
      this.runtime.clientMcpSenderRegistry.hasFirstPartySession(
        SWARM_MCP_SERVER_NAME,
        coordinatorSessionId,
      )
    ) {
      throw new Error('Session already belongs to a Swarm.');
    }
    this.startingSessions.add(coordinatorSessionId);
    try {
      const swarmId =
        params.swarmId ??
        (params.goal?.trim()
          ? undefined
          : await SwarmStore.getActiveSwarmId(
              this.runtime.sessionRuntimeBaseDir,
              coordinatorSessionId,
            )) ??
        `swarm-${randomUUID().slice(0, 8)}`;
      if (this.swarmsById.has(swarmId) || this.startingIds.has(swarmId)) {
        throw new Error('Swarm ID is already in use.');
      }
      this.startingIds.add(swarmId);
      try {
        return await this.startSwarm(coordinatorSessionId, swarmId, params);
      } finally {
        this.startingIds.delete(swarmId);
      }
    } finally {
      this.startingSessions.delete(coordinatorSessionId);
    }
  }

  private async startSwarm(
    coordinatorSessionId: string,
    swarmId: string,
    params: SwarmActivateParams,
  ): Promise<SwarmSnapshotResponse> {
    let store = await SwarmStore.openLatest(
      this.runtime.sessionRuntimeBaseDir,
      coordinatorSessionId,
      swarmId,
      this.runtime.workspaceCwd,
    );
    if (!store) {
      const created = await SwarmStore.create({
        sessionRuntimeBaseDir: this.runtime.sessionRuntimeBaseDir,
        sessionId: coordinatorSessionId,
        workspaceCwd: this.runtime.workspaceCwd,
        title:
          params.title?.trim() ||
          params.goal?.replace(/\s+/g, ' ').trim().slice(0, 60),
        swarmId,
      });
      store = created.store;
    } else {
      // A resumed worker's session is gone; only a newly added one is wakeable.
      await store.updateRoster((members) => {
        for (const m of members) {
          if (m.name !== SWARM_COORDINATOR_NAME && m.state !== 'killed') {
            m.state = 'stopped';
            m.awaitingApproval = false;
          }
          if (m.name === SWARM_COORDINATOR_NAME) {
            m.sessionId = coordinatorSessionId;
            m.state = 'waiting';
          }
        }
      });
    }

    const active: ActiveSwarmSession = {
      swarmId: store.swarmId,
      coordinatorSessionId,
      store,
      mcpOwners: new Map(),
      eventStops: new Map(),
      pendingWakeMembers: new Set(),
      pendingDirectMessages: new Map(),
      stallTimer: null,
      lastStallWakeHead: -1,
      goalBatchEpoch: 0,
      inFlightGoalSubmissions: 0,
      goalBatchAccepted: false,
      goalBatchPriorState: undefined,
      disposed: false,
    };

    this.runtime.generationGuard?.assertOpen();
    await this.attachSwarmMcp(
      active,
      coordinatorSessionId,
      SWARM_COORDINATOR_NAME,
      'coordinator',
    );
    try {
      this.runtime.generationGuard?.assertOpen();
      await SwarmStore.setActiveSwarmId(
        this.runtime.sessionRuntimeBaseDir,
        coordinatorSessionId,
        swarmId,
      );
      this.runtime.generationGuard?.assertOpen();
    } catch (error) {
      await this.detachSwarmMcp(active, coordinatorSessionId);
      throw error;
    }
    this.swarmsById.set(active.swarmId, active);
    this.swarmIdByCoordinatorSession.set(coordinatorSessionId, active.swarmId);
    if (
      !this.watchMemberSession(
        active,
        coordinatorSessionId,
        SWARM_COORDINATOR_NAME,
      )
    ) {
      // An unwatched coordinator is never reclaimed: undo the activation.
      if (this.getActiveSwarmForSession(coordinatorSessionId) === active) {
        await this.stopSwarm(coordinatorSessionId);
      }
      throw new Error('Could not subscribe to the coordinator session.');
    }

    if (params.goal?.trim()) {
      await store.updateRoster((members) => {
        const c = members.find((x) => x.name === SWARM_COORDINATOR_NAME);
        if (c) {
          c.state = 'working';
          c.updatedAt = Date.now();
        }
      });
      try {
        await this.sendSessionPrompt(
          coordinatorSessionId,
          params.goal.trim(),
          buildCoordinatorActivationPrompt(params.goal),
          active.swarmId,
        );
      } catch (error) {
        if (this.getActiveSwarmForSession(coordinatorSessionId) === active) {
          await this.stopSwarm(coordinatorSessionId);
        }
        throw error;
      }
    }

    const snapshot = await store.buildSnapshot(
      { state: 'live' },
      active.mcpOwners,
    );
    this.emitUpdated(active, snapshot.head, 'activated');
    return snapshot;
  }

  async stopSwarm(coordinatorSessionId: string): Promise<{ stopped: boolean }> {
    const active = this.getActiveSwarmForSession(coordinatorSessionId);
    if (!active || active.disposed) return { stopped: false };

    active.disposed = true;
    active.pendingWakeMembers.clear();
    active.pendingDirectMessages.clear();
    if (active.stallTimer) {
      clearTimeout(active.stallTimer);
      active.stallTimer = null;
    }
    for (const stop of active.eventStops.values()) {
      stop.abort();
    }
    active.eventStops.clear();

    try {
      // Serialize with pending registrations before closing the final roster.
      const roster = await active.store.updateRoster((members) => {
        for (const m of members) {
          if (m.state !== 'killed') {
            m.state = 'stopped';
            m.awaitingApproval = false;
            m.updatedAt = Date.now();
          }
        }
      });
      for (const member of roster) {
        if (member.name === SWARM_COORDINATOR_NAME) {
          await this.detachSwarmMcp(active, coordinatorSessionId);
        } else if (member.state !== 'killed') {
          await this.closeWorker(active, member, false);
        }
      }
    } finally {
      // A failed roster write must not strand live workers or their bindings.
      for (const sessionId of active.mcpOwners.keys()) {
        await this.detachSwarmMcp(active, sessionId);
        if (sessionId !== coordinatorSessionId) {
          await this.runtime.bridge.cancelSession(sessionId).catch(() => {});
          await this.runtime.bridge.closeSession(sessionId).catch(() => {});
        }
      }
      this.swarmsById.delete(active.swarmId);
      this.swarmIdByCoordinatorSession.delete(coordinatorSessionId);
    }
    this.emitUpdated(active, await active.store.getHead(), 'stopped');
    return { stopped: true };
  }

  async getSnapshot(
    sessionId: string,
    options: SwarmReadSnapshotOptions = {},
  ): Promise<SwarmSnapshotResponse> {
    const active = this.getActiveSwarmForSession(sessionId);
    if (
      active &&
      !active.disposed &&
      (!options.swarmId || active.swarmId === options.swarmId)
    ) {
      return active.store.buildSnapshot(
        { ...options, state: 'live' },
        active.mcpOwners,
      );
    }
    return SwarmStore.readPersistedSnapshot(
      this.runtime.sessionRuntimeBaseDir,
      sessionId,
      { ...options, state: 'persisted' },
      this.runtime.workspaceCwd,
    );
  }

  private async resolveSessionCurrentModelId(
    sessionId: string,
  ): Promise<string> {
    const { state } =
      await this.runtime.bridge.getSessionContextStatus(sessionId);
    const models = state?.models as { currentModelId?: unknown } | undefined;
    const currentModelId =
      typeof models?.currentModelId === 'string'
        ? models.currentModelId.trim()
        : '';
    if (!currentModelId) {
      throw new Error(
        'Cannot apply `reasoning_effort` without `model`: unable to resolve the coordinator current model ID.',
      );
    }
    return currentModelId;
  }

  private async resumeStoppedWorker(
    active: ActiveSwarmSession,
    title: string,
    callerName: string,
    params: SwarmAddParams,
  ): Promise<{
    swarmId: string;
    title: string;
    head: number;
    added: Array<{ name: string; sessionId?: string; worktreeBranch?: string }>;
    briefPosts: SwarmBoardMessage[];
    resumed: true;
  }> {
    if ((params.n !== undefined && params.n > 1) || params.tasks?.length) {
      throw new Error(
        '`resume` targets a single stopped worker; do not combine with `n` or `tasks`.',
      );
    }
    validateSwarmMemberName(params.name);
    if (
      params.reasoningEffort !== undefined &&
      !(SWARM_REASONING_EFFORTS as readonly string[]).includes(
        params.reasoningEffort,
      )
    ) {
      throw new Error(
        `Invalid reasoning_effort "${String(params.reasoningEffort)}".`,
      );
    }

    const roster = await active.store.readRoster();
    const member = roster.find((m) => m.name === params.name);
    if (!member) {
      throw new Error(`Unknown swarm member "${params.name}" to resume.`);
    }
    if (member.state === 'killed') {
      throw new Error(
        `Cannot resume permanently killed worker "${params.name}".`,
      );
    }
    if (member.sessionId && active.mcpOwners.has(member.sessionId)) {
      throw new Error(
        `Swarm member "${params.name}" already has an active session.`,
      );
    }
    if (member.state !== 'stopped') {
      throw new Error(
        `Swarm member "${params.name}" is in state "${member.state}"; only stopped workers without an active session can be resumed.`,
      );
    }
    if (!member.sessionId) {
      throw new Error(
        `Swarm member "${params.name}" has no saved sessionId to resume. Call swarm(action: "kill", name: "${params.name}") and add a fresh worker instead.`,
      );
    }
    if (
      callerName !== SWARM_COORDINATOR_NAME &&
      member.addedBy !== callerName
    ) {
      throw new Error(
        `Worker "${callerName}" may only resume helpers it added.`,
      );
    }
    const liveWorkerCount = active.mcpOwners.size - 1;
    if (liveWorkerCount + 1 > SWARM_MAX_LIVE_WORKERS) {
      throw new Error(
        `Resuming "${params.name}" would exceed the active worker limit (${SWARM_MAX_LIVE_WORKERS}; currently ${liveWorkerCount} active).`,
      );
    }

    const resolvedModel =
      params.reasoningEffort !== undefined
        ? params.model?.trim() ||
          member.model?.trim() ||
          (await this.resolveSessionCurrentModelId(active.coordinatorSessionId))
        : params.model?.trim() || undefined;

    let checkout: ReturnType<typeof workerWorktree> | undefined;
    if (member.workspaceMode !== 'inherit') {
      const expected = workerWorktree(
        this.runtime,
        active.swarmId,
        member.name,
      );
      if (
        !member.worktreePath ||
        !member.worktreeBranch ||
        expected.worktreePath !== member.worktreePath ||
        expected.branchName !== member.worktreeBranch
      ) {
        throw new Error(
          `Isolated worktree for stopped branch worker "${member.name}" is no longer available. Call swarm(action: "kill", name: "${member.name}") to retire the slot, then add a new worker.`,
        );
      }
      checkout = expected;
    }

    let attachedSessionId: string;
    try {
      const resumed = await resumeSwarmWorker(this.runtime, {
        sessionId: member.sessionId,
        worktree: checkout,
        model: resolvedModel,
        reasoningEffort: params.reasoningEffort,
      });
      attachedSessionId = resumed.sessionId;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Could not resume stopped worker "${member.name}" (session "${member.sessionId}"): ${reason}. Call swarm(action: "kill", name: "${member.name}") to retire the slot, then add a new worker.`,
      );
    }

    let rosterClaimed = false;
    const briefPosts: SwarmBoardMessage[] = [];
    let head = 0;
    try {
      if (active.disposed) {
        throw new Error('Swarm has stopped.');
      }
      await this.attachSwarmMcp(
        active,
        attachedSessionId,
        member.name,
        member.role,
      );
      await active.store.updateRoster((members) => {
        if (active.disposed) throw new Error('Swarm has stopped.');
        const m = members.find((x) => x.name === member.name);
        if (!m || m.state !== 'stopped') {
          throw new Error(
            `Swarm member "${member.name}" is no longer stopped.`,
          );
        }
        const liveExcludingThis = members.filter(
          (x) =>
            x.name !== SWARM_COORDINATOR_NAME &&
            x.name !== member.name &&
            x.sessionId &&
            active.mcpOwners.has(x.sessionId),
        ).length;
        if (liveExcludingThis >= SWARM_MAX_LIVE_WORKERS) {
          throw new Error('Swarm active worker limit reached.');
        }
        m.sessionId = attachedSessionId;
        m.state = 'working';
        m.awaitingApproval = false;
        if (resolvedModel) m.model = resolvedModel;
        if (params.reasoningEffort !== undefined) {
          m.reasoningEffort = params.reasoningEffort;
        }
        m.updatedAt = Date.now();
        rosterClaimed = true;
      });

      let briefPost: SwarmBoardMessage | undefined;
      if (params.brief?.trim()) {
        const postResult = await active.store.appendPost({
          agent: callerName,
          text: `@${member.name}\n${params.brief.trim()}`,
          kind: 'brief',
        });
        briefPost = postResult.post;
        briefPosts.push(postResult.post);
      }

      const [allPosts, recentDms] = await Promise.all([
        active.store.readBoard(),
        active.store.readDirectMessages(member.name),
      ]);
      head = allPosts.length > 0 ? allPosts[allPosts.length - 1]!.seq : 0;
      const cursor = Math.max(
        member.lastDeliveredSeq ?? 0,
        member.waitSince ?? 0,
      );
      const unseen = allPosts.filter(
        (p) => p.seq > cursor && p.seq !== briefPost?.seq,
      );
      const partition = partitionWakePosts(unseen, allPosts, member);
      const incomingDms = recentDms
        .filter((dm) => dm.to === member.name)
        .slice(-5);

      await active.store.updateRoster((members) => {
        const m = members.find((x) => x.name === member.name);
        if (m) m.lastDeliveredSeq = Math.max(m.lastDeliveredSeq ?? 0, head);
      });

      if (active.disposed) {
        throw new Error('Swarm has stopped.');
      }
      if (!this.watchMemberSession(active, attachedSessionId, member.name)) {
        throw new Error('Could not subscribe to the resumed worker session.');
      }
      const { displayText, modelPrompt } = buildResumePrompt(
        member.name,
        partition,
        incomingDms,
        briefPost,
      );
      await this.sendSessionPrompt(attachedSessionId, displayText, modelPrompt);
    } catch (error) {
      active.eventStops.get(attachedSessionId)?.abort();
      active.eventStops.delete(attachedSessionId);
      await this.detachSwarmMcp(active, attachedSessionId).catch(() => {});
      await this.runtime.bridge
        .cancelSession(attachedSessionId)
        .catch(() => {});
      await this.runtime.bridge.closeSession(attachedSessionId).catch(() => {});
      if (rosterClaimed) {
        await active.store
          .updateRoster((members) => {
            const m = members.find((x) => x.name === member.name);
            if (m && m.state !== 'killed') {
              m.state = 'stopped';
              m.sessionId = member.sessionId;
              m.lastDeliveredSeq = member.lastDeliveredSeq;
              if (member.model !== undefined) m.model = member.model;
              else delete m.model;
              if (member.reasoningEffort !== undefined) {
                m.reasoningEffort = member.reasoningEffort;
              } else {
                delete m.reasoningEffort;
              }
              m.updatedAt = Date.now();
            }
          })
          .catch(() => {});
      }
      throw error;
    }

    this.emitUpdated(active, head, 'worker_resumed');
    return {
      swarmId: active.swarmId,
      title,
      head,
      added: [
        {
          name: member.name,
          sessionId: attachedSessionId,
          ...(checkout ? { worktreeBranch: checkout.branchName } : {}),
        },
      ],
      briefPosts,
      resumed: true,
    };
  }

  async addWorkers(
    swarmId: string,
    callerName: string,
    params: SwarmAddParams,
  ): Promise<{
    swarmId: string;
    title: string;
    head: number;
    added: Array<{ name: string; sessionId?: string; worktreeBranch?: string }>;
    briefPosts: SwarmBoardMessage[];
    failed?: Array<{ name: string; error: string }>;
    resumed?: boolean;
  }> {
    const active = this.getActiveOrThrow(swarmId);
    const meta = await active.store.readMeta();
    if (!meta) throw new Error(`Swarm "${swarmId}" metadata is missing.`);

    if (params.resume === true) {
      return this.resumeStoppedWorker(active, meta.title, callerName, params);
    }

    const brief = typeof params.brief === 'string' ? params.brief : '';
    if (!brief.trim()) {
      throw new Error('`brief` is required for swarm action "add".');
    }
    if (
      params.reasoningEffort !== undefined &&
      !(SWARM_REASONING_EFFORTS as readonly string[]).includes(
        params.reasoningEffort,
      )
    ) {
      throw new Error(
        `Invalid reasoning_effort "${String(params.reasoningEffort)}".`,
      );
    }

    const count = params.tasks?.length || (params.n ?? 1);
    if (
      !Number.isSafeInteger(count) ||
      count < 1 ||
      count > SWARM_MAX_LIVE_WORKERS
    ) {
      throw new Error(`Expected 1 to ${SWARM_MAX_LIVE_WORKERS} workers.`);
    }
    const targets: Array<{ name: string; brief: string }> = [];
    if (params.tasks && params.tasks.length > 0) {
      params.tasks.forEach((slice, idx) => {
        const memberName = `${params.name}-${idx + 1}`;
        validateSwarmMemberName(memberName);
        targets.push({
          name: memberName,
          brief: `${brief}\n\nAssigned slice:\n${slice}`,
        });
      });
    } else if (params.n && params.n > 1) {
      for (let i = 1; i <= params.n; i++) {
        const memberName = `${params.name}-${i}`;
        validateSwarmMemberName(memberName);
        targets.push({ name: memberName, brief });
      }
    } else {
      validateSwarmMemberName(params.name);
      targets.push({ name: params.name, brief });
    }

    const roster = await active.store.readRoster();
    const existingByName = new Map(roster.map((m) => [m.name, m]));
    for (const t of targets) {
      const existing = existingByName.get(t.name);
      if (existing && existing.state !== 'killed') {
        if (existing.state === 'stopped') {
          throw new Error(
            `Swarm member "${t.name}" already exists (state: stopped). Pass resume: true to re-attach, or call swarm(action: "kill", name: "${t.name}") first.`,
          );
        }
        throw new Error(`Swarm member "${t.name}" already exists.`);
      }
    }
    const liveWorkerCount = active.mcpOwners.size - 1;
    if (liveWorkerCount + targets.length > SWARM_MAX_LIVE_WORKERS) {
      throw new Error(
        `Adding ${targets.length} worker(s) would exceed the active worker limit (${SWARM_MAX_LIVE_WORKERS}; currently ${liveWorkerCount} active).`,
      );
    }

    const resolvedModel =
      params.reasoningEffort !== undefined
        ? params.model?.trim() ||
          (await this.resolveSessionCurrentModelId(active.coordinatorSessionId))
        : params.model?.trim() || undefined;

    const workspaceMode: SwarmWorkspaceMode =
      params.workspace === 'share' ? 'branch' : (params.workspace ?? 'inherit');
    const role: Exclude<SwarmMemberRole, 'coordinator'> =
      params.role ?? 'worker';
    const parentSessionId =
      callerName === SWARM_COORDINATOR_NAME
        ? active.coordinatorSessionId
        : roster.find((m) => m.name === callerName)?.sessionId ||
          active.coordinatorSessionId;

    type SlotSuccess = {
      ok: true;
      added: { name: string; sessionId?: string; worktreeBranch?: string };
      briefPost: SwarmBoardMessage;
      head: number;
    };
    type SlotFailure = {
      ok: false;
      name: string;
      error: string;
      rawError: unknown;
    };
    const slotResults: Array<SlotSuccess | SlotFailure> = new Array(
      targets.length,
    );

    const spawnOne = async (
      target: { name: string; brief: string },
      idx: number,
    ): Promise<void> => {
      try {
        if (active.disposed) throw new Error('Swarm has stopped.');
        const isolated = workspaceMode !== 'inherit';
        const checkout = isolated
          ? workerWorktree(this.runtime, swarmId, target.name)
          : undefined;
        const workerSessionId = await spawnSwarmWorker(
          this.runtime,
          this.worktreeOps,
          {
            worktree: checkout,
            model: resolvedModel,
            reasoningEffort: params.reasoningEffort,
            parentSessionId,
            swarmId,
            displayName: `@${target.name}`,
          },
          async (workerSessionId) => {
            if (active.disposed) throw new Error('Swarm has stopped.');
            await this.attachSwarmMcp(
              active,
              workerSessionId,
              target.name,
              role,
            );
            try {
              const now = Date.now();
              const record: SwarmMemberRecord = {
                name: target.name,
                role,
                addedBy: callerName,
                agentId: workerSessionId,
                conversationId: workerSessionId,
                state: 'working',
                ...(resolvedModel ? { model: resolvedModel } : {}),
                ...(params.reasoningEffort !== undefined
                  ? { reasoningEffort: params.reasoningEffort }
                  : {}),
                workspaceMode,
                workspacePath:
                  checkout?.worktreePath ?? this.runtime.workspaceCwd,
                ...(checkout
                  ? {
                      worktreePath: checkout.worktreePath,
                      worktreeBranch: checkout.branchName,
                    }
                  : {}),
                sessionId: workerSessionId,
                createdAt: now,
                updatedAt: now,
                mentionsOnly: true,
                postsCount: 0,
                lastPostSeq: 0,
                lastReadSeq: 0,
                lastDeliveredSeq: 0,
              };
              await active.store.updateRoster((members) => {
                if (active.disposed) throw new Error('Swarm has stopped.');
                const existingIdx = members.findIndex(
                  (m) => m.name === target.name,
                );
                if (existingIdx >= 0) {
                  if (members[existingIdx]!.state !== 'killed') {
                    throw new Error('Swarm member already exists.');
                  }
                }
                if (
                  members.filter(
                    (m) =>
                      m.name !== SWARM_COORDINATOR_NAME &&
                      m.sessionId &&
                      active.mcpOwners.has(m.sessionId),
                  ).length >= SWARM_MAX_LIVE_WORKERS
                ) {
                  throw new Error('Swarm active worker limit reached.');
                }
                if (existingIdx >= 0) {
                  members.splice(existingIdx, 1, record);
                } else {
                  members.push(record);
                }
              });
            } catch (err) {
              await this.detachSwarmMcp(active, workerSessionId);
              throw err;
            }
          },
        );
        let postResult: { post: SwarmBoardMessage; head: number };
        try {
          if (active.disposed) throw new Error('Swarm has stopped.');
          postResult = await active.store.appendPost({
            agent: callerName,
            text: `@${target.name}\n${target.brief}`,
            kind: 'brief',
          });
          await active.store.updateRoster((members) => {
            const m = members.find((x) => x.name === target.name);
            if (m) m.lastDeliveredSeq = postResult.post.seq;
          });
          if (active.disposed) throw new Error('Swarm has stopped.');
          if (!this.watchMemberSession(active, workerSessionId, target.name)) {
            throw new Error('Could not subscribe to the worker session.');
          }
          await this.sendSessionPrompt(
            workerSessionId,
            target.brief,
            buildWorkerBriefPrompt(
              target.name,
              postResult.post,
              checkout?.worktreePath,
            ),
          );
        } catch (error) {
          // The brief never reached the queue (or posting/watching failed),
          // so undo this add: a member left `working` with its binding holds a
          // live-worker slot and never wakes. The brief post (if written) stays
          // on the board; the name becomes reusable.
          const currentRoster = await active.store.readRoster();
          const member = currentRoster.find((m) => m.name === target.name);
          if (member) await this.closeWorker(active, member, false);
          await active.store.updateRoster((members) => {
            const at = members.findIndex((x) => x.name === target.name);
            if (at >= 0) members.splice(at, 1);
          });
          throw error;
        }

        slotResults[idx] = {
          ok: true,
          added: {
            name: target.name,
            sessionId: workerSessionId,
            ...(checkout ? { worktreeBranch: checkout.branchName } : {}),
          },
          briefPost: postResult.post,
          head: postResult.head,
        };
      } catch (err) {
        slotResults[idx] = {
          ok: false,
          name: target.name,
          error: err instanceof Error ? err.message : String(err),
          rawError: err,
        };
      }
    };

    const concurrency = Math.min(SWARM_ADD_WORKERS_CONCURRENCY, targets.length);
    let nextIdx = 0;
    const worker = async (): Promise<void> => {
      while (true) {
        const idx = nextIdx++;
        if (idx >= targets.length) return;
        await spawnOne(targets[idx]!, idx);
      }
    };
    await Promise.all(Array.from({ length: concurrency }, () => worker()));

    const added: Array<{
      name: string;
      sessionId?: string;
      worktreeBranch?: string;
    }> = [];
    const briefPosts: SwarmBoardMessage[] = [];
    const failed: Array<{ name: string; error: string }> = [];
    let firstRawError: unknown;
    let head = await active.store.getHead();

    for (const res of slotResults) {
      if (!res) continue;
      if (res.ok) {
        added.push(res.added);
        briefPosts.push(res.briefPost);
        head = Math.max(head, res.head);
      } else {
        if (firstRawError === undefined) firstRawError = res.rawError;
        failed.push({ name: res.name, error: res.error });
      }
    }

    if (added.length === 0 && failed.length > 0) {
      throw firstRawError instanceof Error
        ? firstRawError
        : new Error(failed[0]!.error);
    }

    this.emitUpdated(active, head, 'workers_added');
    return {
      swarmId: active.swarmId,
      title: meta.title,
      head,
      added,
      briefPosts,
      ...(failed.length > 0 ? { failed } : {}),
    };
  }

  async getStatus(
    swarmId: string,
    _callerName: string,
  ): Promise<{
    swarmId: string;
    title: string;
    head: number;
    members: SwarmMemberStatusEntry[];
  }> {
    const active = this.getActiveOrThrow(swarmId);
    const [meta, roster, posts] = await Promise.all([
      active.store.readMeta(),
      active.store.readRoster(),
      active.store.readBoard(),
    ]);
    if (!meta) throw new Error(`Swarm "${swarmId}" metadata is missing.`);
    const head = posts.length > 0 ? posts[posts.length - 1]!.seq : 0;

    const members: SwarmMemberStatusEntry[] = roster.map((m) => {
      const seen = Math.max(m.lastDeliveredSeq ?? 0, m.waitSince ?? 0);
      const unread = posts.filter(
        (p) => p.seq > seen && qualifiesForMember(p, m),
      ).length;
      return {
        name: m.name,
        role: m.role,
        state: m.state,
        ...(m.addedBy ? { addedBy: m.addedBy } : {}),
        ...(m.model ? { model: m.model } : {}),
        ...(m.reasoningEffort ? { reasoningEffort: m.reasoningEffort } : {}),
        workspaceMode: m.workspaceMode,
        ...(m.worktreePath ? { worktreePath: m.worktreePath } : {}),
        ...(m.worktreeBranch ? { worktreeBranch: m.worktreeBranch } : {}),
        ...(m.sessionId ? { sessionId: m.sessionId } : {}),
        ...(m.awaitingApproval !== undefined
          ? { awaitingApproval: m.awaitingApproval }
          : {}),
        ...(m.activity ? { activity: m.activity } : {}),
        postsCount: m.postsCount,
        unread,
        ...(m.waitSince !== undefined ? { waitSince: m.waitSince } : {}),
        ...(m.mentionsOnly !== undefined
          ? { mentionsOnly: m.mentionsOnly }
          : {}),
        ...(m.waitingOn ? { waitingOn: m.waitingOn } : {}),
      };
    });

    return { swarmId: meta.swarmId, title: meta.title, head, members };
  }

  async listModels(
    swarmId: string,
    all = false,
    sessionId?: string,
  ): Promise<{
    currentModel: string;
    models: Array<{
      id: string;
      label?: string;
      provider?: string;
      isCurrent?: boolean;
    }>;
  }> {
    const active = this.getActiveOrThrow(swarmId);
    const caller = sessionId ?? active.coordinatorSessionId;
    if (!active.mcpOwners.has(caller)) {
      throw new Error('Caller has no active Swarm session.');
    }
    const { state } = await this.runtime.bridge.getSessionContextStatus(caller);
    const { currentModelId, availableModels } = z
      .object({
        currentModelId: z.string(),
        availableModels: z.array(
          z.object({
            modelId: z.string(),
            name: z.string().optional(),
            provider: z.string().optional(),
            _meta: z
              .object({
                provider: z.string().optional(),
                authType: z.string().optional(),
                channelKey: z.string().optional(),
                baseModelId: z.string().optional(),
              })
              .passthrough()
              .optional(),
          }),
        ),
      })
      .parse(state.models);
    if (all) {
      const seen = new Set<string>();
      const models: Array<{
        id: string;
        label?: string;
        provider?: string;
        isCurrent?: boolean;
      }> = [];
      for (const m of availableModels) {
        if (seen.has(m.modelId)) continue;
        seen.add(m.modelId);
        const provider = inferModelProvider(m);
        models.push({
          id: m.modelId,
          ...(m.name !== undefined ? { label: m.name } : {}),
          ...(provider ? { provider } : {}),
          isCurrent: m.modelId === currentModelId,
        });
      }
      return { currentModel: currentModelId, models };
    }
    return {
      currentModel: currentModelId,
      models: selectDefaultCatalogModels(currentModelId, availableModels),
    };
  }

  async switchModel(
    swarmId: string,
    callerName: string,
    params: { name: string; model: string; reason?: string },
  ): Promise<{
    switched: Array<{
      name: string;
      previousModel?: string;
      newModel: string;
      state: string;
    }>;
    skipped: Array<{ name: string; reason: string }>;
  }> {
    const active = this.getActiveOrThrow(swarmId);
    const roster = await active.store.readRoster();

    const matched = roster.filter((m) => {
      if (
        m.name === SWARM_COORDINATOR_NAME ||
        m.state === 'killed' ||
        !m.sessionId ||
        !active.mcpOwners.has(m.sessionId)
      ) {
        return false;
      }
      if (params.name === 'all') return true;
      if (params.name.endsWith('-*')) {
        return m.name.startsWith(params.name.slice(0, -1));
      }
      return m.name === params.name || m.name.startsWith(`${params.name}-`);
    });

    if (matched.length === 0) {
      throw new Error(`No active worker matched "${params.name}".`);
    }

    const switched: Array<{
      name: string;
      previousModel?: string;
      newModel: string;
      state: string;
    }> = [];
    const skipped: Array<{ name: string; reason: string }> = [];

    for (const member of matched) {
      if (
        callerName !== SWARM_COORDINATOR_NAME &&
        member.name !== callerName &&
        member.addedBy !== callerName
      ) {
        skipped.push({
          name: member.name,
          reason:
            'Workers may only switch their own model or helpers they added.',
        });
        continue;
      }
      if (member.state === 'working') {
        skipped.push({
          name: member.name,
          reason:
            'Currently working; switch models only while waiting or stopped.',
        });
        continue;
      }

      if (member.sessionId) {
        await this.runtime.bridge.setSessionModel(member.sessionId, {
          sessionId: member.sessionId,
          modelId: params.model,
        });
      }

      const previousModel = member.model;
      await active.store.updateRoster((members) => {
        const m = members.find((x) => x.name === member.name);
        if (m) {
          m.model = params.model;
          m.updatedAt = Date.now();
        }
      });

      switched.push({
        name: member.name,
        ...(previousModel ? { previousModel } : {}),
        newModel: params.model,
        state: member.state,
      });
    }

    this.emitUpdated(active, await active.store.getHead(), 'model_switched');
    return { switched, skipped };
  }

  private async closeWorker(
    active: ActiveSwarmSession,
    member: SwarmMemberRecord,
    discard: boolean,
  ): Promise<{ worktreeRemoved?: boolean; worktreeError?: string }> {
    // A worker whose session ended (restart, session_died) keeps its checkout.
    const sessionId =
      member.sessionId && active.mcpOwners.has(member.sessionId)
        ? member.sessionId
        : undefined;
    if (sessionId) {
      active.eventStops.get(sessionId)?.abort();
      active.eventStops.delete(sessionId);
      await this.detachSwarmMcp(active, sessionId);
      await this.runtime.bridge.cancelSession(sessionId).catch(() => {});
    }
    try {
      if (sessionId) await this.runtime.bridge.closeSession(sessionId);
      if (!member.worktreePath) return {};
      const checkout = workerWorktree(
        this.runtime,
        active.swarmId,
        member.name,
      );
      if (
        checkout.worktreePath !== member.worktreePath ||
        checkout.branchName !== member.worktreeBranch
      ) {
        throw new Error('Worker checkout does not match its Swarm.');
      }
      await this.worktreeOps.removeWorktree({ ...checkout, discard });
      await active.store.updateRoster((members) => {
        const m = members.find((x) => x.name === member.name);
        if (m) {
          delete m.worktreePath;
          delete m.worktreeBranch;
        }
      });
      return { worktreeRemoved: true };
    } catch (err) {
      return {
        worktreeRemoved: false,
        worktreeError: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async killWorker(
    swarmId: string,
    callerName: string,
    name: string,
  ): Promise<{
    name: string;
    worktreeRemoved?: boolean;
    worktreeError?: string;
  }> {
    const active = this.getActiveOrThrow(swarmId);
    if (name === SWARM_COORDINATOR_NAME) {
      throw new Error('Cannot kill the coordinator.');
    }
    const roster = await active.store.readRoster();
    const member = roster.find((m) => m.name === name);
    if (!member) {
      throw new Error(`Unknown swarm member "${name}".`);
    }
    if (
      callerName !== SWARM_COORDINATOR_NAME &&
      member.addedBy !== callerName
    ) {
      throw new Error(`Worker "${callerName}" may only kill helpers it added.`);
    }

    active.pendingWakeMembers.delete(name);
    active.pendingDirectMessages.delete(name);
    const cleanup = await this.closeWorker(active, member, true);

    await active.store.updateRoster((members) => {
      const m = members.find((x) => x.name === name);
      if (m) {
        m.state = 'killed';
        m.awaitingApproval = false;
        m.killedAt = Date.now();
        m.updatedAt = Date.now();
      }
    });

    this.emitUpdated(active, await active.store.getHead(), 'worker_killed');
    return { name, ...cleanup };
  }

  async setTitle(
    swarmId: string,
    callerName: string,
    title: string,
  ): Promise<{ swarmId: string; title: string }> {
    const active = this.getActiveOrThrow(swarmId);
    if (callerName !== SWARM_COORDINATOR_NAME) {
      throw new Error('Only the coordinator can set the swarm title.');
    }
    const meta = await active.store.readMeta();
    if (!meta) throw new Error(`Swarm "${swarmId}" metadata is missing.`);
    const cleaned = title.replace(/\s+/g, ' ').trim().slice(0, 80);
    await active.store.writeMeta({ ...meta, title: cleaned });
    this.emitUpdated(active, await active.store.getHead(), 'title_updated');
    return { swarmId, title: cleaned };
  }

  async postMessage(
    swarmId: string,
    callerName: string,
    params: SwarmPostMessageParams,
  ): Promise<{
    seq: number;
    head: number;
    mentions: string[];
    all: boolean;
    deduplicated: boolean;
    warnings?: string[];
  }> {
    const active = this.getActiveOrThrow(swarmId);
    const {
      post,
      head,
      deduplicated,
      warnings: appendWarnings,
    } = await active.store.appendPost({
      agent: callerName,
      text: params.text,
      requestId: params.requestId,
      waitingOn: params.waitingOn,
    });

    const roster = await active.store.readRoster();
    const knownNames = new Set(roster.map((m) => m.name));
    const warnings: string[] = [...(appendWarnings ?? [])];
    for (const mentioned of post.mentions) {
      if (!knownNames.has(mentioned)) {
        warnings.push(`Unknown member @${mentioned}`);
      } else {
        const target = roster.find((m) => m.name === mentioned);
        if (target?.state === 'killed') {
          warnings.push(`Member @${mentioned} is permanently killed`);
        }
      }
    }
    // A member with no live binding never receives this post; report it.
    for (const member of roster) {
      if (member.name === callerName || member.state === 'killed') continue;
      if (!qualifiesForMember(post, member)) continue;
      if (!member.sessionId || !active.mcpOwners.has(member.sessionId)) {
        warnings.push(`Member @${member.name} has no live session`);
      }
    }

    if (!deduplicated) {
      this.emitUpdated(active, head, 'post_added');
      // Wake every qualifying peer. The post is already durable, so a rejected
      // wake is reported and left for retry instead of failing the call.
      for (const member of roster) {
        if (member.name === callerName || member.state === 'killed') continue;
        if (!qualifiesForMember(post, member)) continue;
        try {
          await this.deliverPendingWakeForMember(active, member.name);
        } catch (error) {
          warnings.push(
            `Could not wake @${member.name}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }
      this.scheduleStallWatchdog(active);
    }

    return {
      seq: post.seq,
      head,
      mentions: post.mentions,
      all: post.all,
      deduplicated,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  async postMessageForSession(
    sessionId: string,
    params: SwarmPostMessageParams,
  ): Promise<{
    seq: number;
    head: number;
    mentions: string[];
    all: boolean;
    deduplicated: boolean;
    warnings?: string[];
  }> {
    const active = this.getActiveSwarmForSession(sessionId);
    if (!active || active.disposed) {
      throw new Error('No active Swarm for this session.');
    }
    return this.postMessage(active.swarmId, SWARM_COORDINATOR_NAME, params);
  }

  async sendDirectMessageForSession(
    sessionId: string,
    params: SwarmDirectMessageParams,
  ): Promise<{ memberName: string; workerSessionId: string }> {
    const active = this.getActiveSwarmForSession(sessionId);
    if (!active || active.disposed) {
      throw new Error('No active Swarm for this session.');
    }
    const targetName = params.memberName.trim();
    if (!targetName || targetName === SWARM_COORDINATOR_NAME) {
      throw new Error(
        'Direct messages must target a non-coordinator Swarm worker.',
      );
    }
    const text = params.text.trim();
    if (!text) {
      throw new Error('Direct message text must be non-empty.');
    }
    const roster = await active.store.readRoster();
    const member = roster.find((m) => m.name === targetName);
    if (!member) {
      throw new Error(`Unknown swarm member "${targetName}".`);
    }
    if (member.state === 'killed') {
      throw new Error(
        `Cannot send direct message to killed worker "${targetName}".`,
      );
    }
    if (!member.sessionId || !active.mcpOwners.has(member.sessionId)) {
      throw new Error('Worker has no active daemon session.');
    }

    if (active.disposed) throw new Error('Swarm has stopped.');
    await this.sendSessionPrompt(member.sessionId, text);
    await active.store.updateRoster((members) => {
      if (active.disposed) return;
      const m = members.find((x) => x.name === targetName);
      if (m && m.state !== 'killed') {
        m.state = 'working';
        m.updatedAt = Date.now();
      }
    });
    this.emitUpdated(
      active,
      await active.store.getHead(),
      'direct_message_sent',
    );
    return { memberName: targetName, workerSessionId: member.sessionId };
  }

  async sendAgentDirectMessage(
    swarmId: string,
    callerName: string,
    params: SwarmSendDirectMessageParams,
  ): Promise<{
    seq: number;
    to: string;
    delivered: boolean;
    queued: boolean;
    deduplicated: boolean;
    warning?: string;
  }> {
    const active = this.getActiveOrThrow(swarmId);
    const rawTo = typeof params.to === 'string' ? params.to.trim() : '';
    const to = rawTo.startsWith('@') ? rawTo.slice(1).trim() : rawTo;
    if (!to) {
      throw new Error('`to` is required for send_direct_message.');
    }
    if (isPrototypeKey(to)) {
      throw new Error(
        `Invalid swarm member name "${to}". Reserved prototype key.`,
      );
    }
    if (to === callerName) {
      throw new Error('Cannot send a direct message to yourself.');
    }
    const text = typeof params.text === 'string' ? params.text : '';
    if (!text.trim()) {
      throw new Error('`text` must be a non-empty string.');
    }

    const roster = await active.store.readRoster();
    const target = roster.find((m) => m.name === to);
    if (!target) {
      throw new Error(`Unknown swarm member "${to}".`);
    }
    if (target.state === 'killed') {
      throw new Error(`Cannot send direct message to killed member "${to}".`);
    }
    if (!target.sessionId || !active.mcpOwners.has(target.sessionId)) {
      throw new Error(`Member "${to}" has no active daemon session.`);
    }

    const { message, deduplicated } = await active.store.appendDirectMessage({
      from: callerName,
      to,
      text,
      requestId: params.requestId,
    });
    if (deduplicated) {
      return {
        seq: message.seq,
        to,
        delivered: false,
        queued: false,
        deduplicated: true,
      };
    }

    if (target.state === 'working') {
      const steered = await this.trySteerWorkingMember(active, target, [
        message,
      ]);
      if (steered) {
        this.emitUpdated(
          active,
          await active.store.getHead(),
          'direct_message_sent',
        );
        return {
          seq: message.seq,
          to,
          delivered: true,
          queued: false,
          deduplicated: false,
        };
      }
    }

    this.enqueuePendingDirectMessage(active, to, message);
    try {
      const delivered = await this.deliverPendingDirectMessagesForMember(
        active,
        to,
      );
      return {
        seq: message.seq,
        to,
        delivered,
        queued: !delivered,
        deduplicated: false,
      };
    } catch (error) {
      return {
        seq: message.seq,
        to,
        delivered: false,
        queued: true,
        deduplicated: false,
        warning: `Could not deliver direct message to @${to} immediately: ${
          error instanceof Error ? error.message : String(error)
        }`,
      };
    }
  }

  async readBoard(
    swarmId: string,
    callerName: string,
    params: SwarmReadBoardParams,
  ): Promise<{ head: number; messages: SwarmBoardMessage[] }> {
    const active = this.getActiveOrThrow(swarmId);
    const allPosts = await active.store.readBoard();
    const head = allPosts.length > 0 ? allPosts[allPosts.length - 1]!.seq : 0;

    // A `seqs` read or any `from`/`mentions`/`search` filter is a non-contiguous
    // selection: advancing `lastDeliveredSeq` could permanently swallow unseen
    // mentions that were filtered out.
    const sparse = params.seqs !== undefined && params.seqs.length > 0;
    const fromFilter =
      params.from?.trim().replace(/^@/, '').toLowerCase() || undefined;
    const mentionsFilter =
      params.mentions?.trim().replace(/^@/, '').toLowerCase() || undefined;
    const searchFilter = params.search?.trim().toLowerCase() || undefined;
    const filtered =
      sparse || Boolean(params.from || params.mentions || params.search);

    let candidates: SwarmBoardMessage[];
    if (sparse) {
      const wanted = new Set(params.seqs);
      candidates = allPosts.filter((p) => wanted.has(p.seq));
    } else if (params.since !== undefined) {
      candidates = allPosts.filter((p) => p.seq > params.since!);
    } else {
      candidates = allPosts;
    }

    if (fromFilter) {
      candidates = candidates.filter(
        (p) => p.agent.toLowerCase() === fromFilter,
      );
    }
    if (mentionsFilter) {
      candidates = candidates.filter((p) =>
        mentionsFilter === 'all' ? p.all : p.mentions.includes(mentionsFilter),
      );
    }
    if (searchFilter) {
      candidates = candidates.filter((p) =>
        p.text.toLowerCase().includes(searchFilter),
      );
    }

    let messages: SwarmBoardMessage[];
    if (sparse) {
      messages = candidates;
    } else {
      const limit = Math.min(100, Math.max(1, params.limit ?? 20));
      messages =
        params.since !== undefined
          ? candidates.slice(0, limit)
          : candidates.slice(-limit);
    }

    if (messages.length > 0) {
      const firstRead = messages[0]!.seq;
      const maxRead = messages[messages.length - 1]!.seq;
      await active.store.updateRoster((members) => {
        const m = members.find((x) => x.name === callerName);
        if (!m) return;
        // Only an unfiltered read reaching back to the delivery cursor may
        // advance it. A filtered read, a `limit` window, or a `since` filter
        // that starts above the cursor skips posts in between, and those still
        // owe the caller a wake.
        if (!filtered && firstRead <= (m.lastDeliveredSeq ?? 0) + 1) {
          m.lastDeliveredSeq = Math.max(m.lastDeliveredSeq ?? 0, maxRead);
        }
        m.lastReadSeq = Math.max(m.lastReadSeq ?? 0, maxRead);
      });
    }

    return { head, messages };
  }

  async wait(
    swarmId: string,
    callerName: string,
    params: SwarmWaitParams,
  ): Promise<{
    parked: boolean;
    head: number;
    waitSince: number;
    mentionsOnly: boolean;
    messages: SwarmBoardMessage[];
    digestMessages?: SwarmBoardMessage[];
    omittedDigestCount?: number;
  }> {
    const active = this.getActiveOrThrow(swarmId);
    const [roster, posts] = await Promise.all([
      active.store.readRoster(),
      active.store.readBoard(),
    ]);
    const head = posts.length > 0 ? posts[posts.length - 1]!.seq : 0;
    const member = roster.find((m) => m.name === callerName);
    if (!member) {
      throw new Error(`Unknown swarm member "${callerName}".`);
    }

    // Clamped to the head this call read: the park path persists `waitSince`
    // as the wake cursor, so a `since` past the head would deafen the member
    // to every later post, mentions included.
    const waitSince = Math.min(
      params.since ?? member.lastDeliveredSeq ?? head,
      head,
    );
    const mentionsOnly = params.mentionsOnly ?? true;
    const probeMember: SwarmMemberRecord = {
      ...member,
      waitSince,
      mentionsOnly,
    };

    const unseen = posts.filter((p) => p.seq > waitSince);
    const qualifying = unseen.filter((p) => qualifiesForMember(p, probeMember));

    if (qualifying.length > 0) {
      const latestSeq = unseen[unseen.length - 1]!.seq;
      const partition = partitionWakePosts(unseen, posts, probeMember);
      await active.store.updateRoster((members) => {
        const m = members.find((x) => x.name === callerName);
        if (m) {
          m.lastDeliveredSeq = Math.max(m.lastDeliveredSeq ?? 0, latestSeq);
          m.lastReadSeq = Math.max(m.lastReadSeq ?? 0, latestSeq);
          m.waitSince = latestSeq;
          m.mentionsOnly = mentionsOnly;
          if (params.waitingOn) m.waitingOn = [...params.waitingOn];
        }
      });
      return {
        parked: false,
        head,
        waitSince,
        mentionsOnly,
        messages: partition.fullPosts,
        ...(partition.digestPosts.length > 0
          ? { digestMessages: partition.digestPosts }
          : {}),
        ...(partition.omittedDigestCount > 0
          ? { omittedDigestCount: partition.omittedDigestCount }
          : {}),
      };
    }

    await active.store.updateRoster((members) => {
      const m = members.find((x) => x.name === callerName);
      if (m && m.state !== 'killed') {
        m.waitSince = waitSince;
        m.mentionsOnly = mentionsOnly;
        m.waitingOn = params.waitingOn ? [...params.waitingOn] : undefined;
        m.updatedAt = Date.now();
      }
    });
    this.emitUpdated(active, head, `park_${callerName}`);
    this.scheduleStallWatchdog(active);

    return {
      parked: true,
      head,
      waitSince,
      mentionsOnly,
      messages: [],
    };
  }

  async updatePlan(
    swarmId: string,
    callerName: string,
    patch: SwarmPlanPatch,
  ): Promise<{
    revision: number;
    doneWorkItems: number;
    totalWorkItems: number;
    threadsCount: number;
  }> {
    const active = this.getActiveOrThrow(swarmId);
    if (callerName !== SWARM_COORDINATOR_NAME) {
      throw new Error('Only the coordinator can update the swarm plan.');
    }
    const plan = await active.store.updatePlan(patch);
    this.emitUpdated(active, await active.store.getHead(), 'plan_updated');
    const allItems = Object.values(plan.workItems);
    return {
      revision: plan.revision,
      doneWorkItems: allItems.filter(isVerifiedDone).length,
      totalWorkItems: allItems.length,
      threadsCount: plan.threads.length,
    };
  }

  async dispose(): Promise<void> {
    const coordinatorIds = [...this.swarmIdByCoordinatorSession.keys()];
    for (const id of coordinatorIds) {
      await this.stopSwarm(id).catch(() => {});
    }
    this.listeners.clear();
  }
}

const orchestratorsByRuntime = new WeakMap<
  WorkspaceRuntime,
  SwarmOrchestrator
>();

export function getSwarmOrchestrator(
  runtime: WorkspaceRuntime,
): SwarmOrchestrator {
  let orchestrator = orchestratorsByRuntime.get(runtime);
  if (!orchestrator) {
    orchestrator = new SwarmOrchestrator(runtime);
    orchestratorsByRuntime.set(runtime, orchestrator);
    runtime.generationGuard?.onClose?.(() => {
      void orchestrator!.dispose();
    });
  }
  return orchestrator;
}
