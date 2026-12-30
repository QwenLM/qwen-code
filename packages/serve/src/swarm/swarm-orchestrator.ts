/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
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
  type SwarmActivateParams,
  type SwarmAddParams,
  type SwarmBoardMessage,
  type SwarmDirectMessageParams,
  type SwarmMemberRecord,
  type SwarmMemberRole,
  type SwarmMemberStatusEntry,
  type SwarmPlanPatch,
  type SwarmPostMessageParams,
  type SwarmReadBoardParams,
  type SwarmSnapshotResponse,
  type SwarmUpdateEvent,
  type SwarmUsageLedger,
  type SwarmWaitParams,
  type SwarmWorkflowBatchParams,
  type SwarmWorkflowBatchResult,
  type SwarmWorkspaceMode,
  type SwarmWorkItem,
} from './types.js';
import {
  SwarmStore,
  validateSwarmMemberName,
  type SwarmReadSnapshotOptions,
} from './swarm-store.js';
import {
  SwarmMcpServer,
  formatBoardMessages,
  type SwarmMcpToolBackend,
} from './swarm-mcp-server.js';
import {
  executeSwarmWorkflowBatch,
  extractSwarmWorkflowFailure,
  generateSwarmWorkflowRunId,
  validateBudgetTokens,
  validateWorkflowItems,
  validateWorkflowScript,
  type SwarmWorkflowDispatchFactory,
} from './swarm-workflow-bridge.js';

import {
  defaultWorktreeOps,
  spawnSwarmWorker,
  workerWorktree,
  type SwarmWorktreeOperations,
} from './swarm-worktree.js';
export type { SwarmWorktreeOperations } from './swarm-worktree.js';

const DEFAULT_STALL_WATCHDOG_MS = 15_000;

interface ActiveSwarmSession {
  readonly swarmId: string;
  readonly coordinatorSessionId: string;
  readonly store: SwarmStore;
  readonly mcpOwners: Map<string, string>; // sessionId -> ownerId
  readonly eventStops: Map<string, AbortController>; // sessionId -> stop controller
  readonly pendingWakeMembers: Set<string>;
  readonly workflowAborts: Set<AbortController>;
  readonly inFlightWorkflowTokens: Map<string, number>;
  persistedTeamOutputTokens: number;
  stallTimer: ReturnType<typeof setTimeout> | null;
  lastStallWakeHead: number;
  goalBatchEpoch: number;
  inFlightGoalSubmissions: number;
  goalBatchAccepted: boolean;
  goalBatchPriorState: SwarmMemberRecord['state'] | undefined;
  disposed: boolean;
}

function getLiveTeamOutputTokens(active: ActiveSwarmSession): number {
  let inFlight = 0;
  for (const tokens of active.inFlightWorkflowTokens.values()) {
    inFlight += tokens;
  }
  return active.persistedTeamOutputTokens + inFlight;
}

function bumpCoordinatorStateEpoch(active: ActiveSwarmSession): void {
  active.goalBatchEpoch += 1;
  active.inFlightGoalSubmissions = 0;
}

export interface SwarmOrchestratorOptions {
  readonly stallWatchdogMs?: number;
  readonly worktreeOps?: SwarmWorktreeOperations;
  readonly workflowDispatchFactory?: SwarmWorkflowDispatchFactory;
}

function buildCoordinatorActivationPrompt(goal?: string): string {
  const base = [
    '# Swarm Coordinator Activated',
    'You are the Coordinator of a daemon-managed Swarm sharing an ordered public message board (#1..#head) through the `swarm` MCP server.',
    '- Split independent work across persistent peers with `swarm(action: "add", ...)`. Give each a distinct assignment. Use `workspace: "branch"` for concurrent writers and `"inherit"` for read-only work.',
    '- For enumerable N-item fan-out (file audits, batch fixes, sweeps), delegate via `swarm_workflow` with an explicit `items` manifest instead of spawning persistent peers; input-ID coverage is verified before results are accepted, and spend counts toward the Swarm budget.',
    '- Publish the plan early with `swarm_plan`. Group related tasks into threads, name the owners, and update progress and blocking reasons at milestones. Keep `submissionState` and `verificationState` separate.',
    '- Use `post_message` with `@member` to coordinate peers and `swarm_wait` (strictly non-blocking) to park cleanly at zero idle token cost.',
    '- Verify each deliverable against its assignment. A correct audit that finds a problem is a successful audit: record the finding in the description and board, then set status "done" and verificationState "passed" after checking the evidence. Use "failed" for a deficient deliverable.',
    '- Leave peers parked for follow-up after reporting results. Use `swarm(action: "kill", ...)` only for deliberate retirement after landing any isolated edits.',
  ].join('\n');
  return goal?.trim() ? `${base}\n\nSwarm Goal:\n${goal.trim()}` : base;
}

function buildWorkerBriefPrompt(
  workerName: string,
  briefPost: SwarmBoardMessage,
  worktreePath?: string,
): string {
  const wsNote = worktreePath
    ? `\nIsolated worktree directory: ${worktreePath}`
    : '';
  return [
    `You are Swarm member @${workerName}. Your identity is bound by the daemon on the \`swarm\` MCP server.`,
    wsNote,
    `Assignment brief (#${briefPost.seq} from @${briefPost.agent}):`,
    briefPost.text,
    '',
    'Post progress and results with `post_message` (mention `@coordinator` or the relevant peer when handing off) and call `swarm_wait` (non-blocking) when waiting on others.',
  ]
    .filter(Boolean)
    .join('\n');
}

function buildWakePrompt(
  memberName: string,
  messages: readonly SwarmBoardMessage[],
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
    formatBoardMessages(messages),
    '',
    'Respond on the board via `post_message` if action is needed, or call `swarm_wait` to park cleanly.',
  ].join('\n');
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
  private readonly workflowDispatchFactory?: SwarmWorkflowDispatchFactory;

  constructor(
    private readonly runtime: WorkspaceRuntime,
    options: SwarmOrchestratorOptions = {},
  ) {
    this.stallWatchdogMs = options.stallWatchdogMs ?? DEFAULT_STALL_WATCHDOG_MS;
    this.worktreeOps = options.worktreeOps ?? defaultWorktreeOps;
    this.workflowDispatchFactory = options.workflowDispatchFactory;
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
    const posts = await active.store.readBoard();
    this.emitUpdated(
      active,
      posts.length > 0 ? posts[posts.length - 1]!.seq : 0,
      'member_stopped',
    );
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
      const posts = await active.store.readBoard();
      this.emitUpdated(
        active,
        posts.length > 0 ? posts[posts.length - 1]!.seq : 0,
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
      const posts = await active.store.readBoard();
      this.emitUpdated(
        active,
        posts.length > 0 ? posts[posts.length - 1]!.seq : 0,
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
      const posts = await active.store.readBoard();
      this.emitUpdated(
        active,
        posts.length > 0 ? posts[posts.length - 1]!.seq : 0,
        'member_working',
      );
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
      const posts = await active.store.readBoard();
      const head = posts.length > 0 ? posts[posts.length - 1]!.seq : 0;
      await this.refreshMemberUsage(active, memberName).catch(() => {});
      this.emitUpdated(active, head, `member_${nextState}`);

      if (active.pendingWakeMembers.has(memberName)) {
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
    this.emitUpdated(active, head, `wake_${memberName}`);
    try {
      await this.sendSessionPrompt(
        member.sessionId,
        formatBoardMessages(unseen),
        buildWakePrompt(memberName, unseen),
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
    const [roster, plan, posts] = await Promise.all([
      active.store.readRoster(),
      active.store.readPlan(),
      active.store.readBoard(),
    ]);
    const head = posts.length > 0 ? posts[posts.length - 1]!.seq : 0;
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
        buildWakePrompt(SWARM_COORDINATOR_NAME, [], true),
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
    const validatedBudgetTokens = validateBudgetTokens(params.budgetTokens);
    const existing = this.getActiveSwarmForSession(coordinatorSessionId);
    if (existing?.disposed) throw new Error('Swarm is stopping.');
    if (existing) {
      if (params.swarmId && params.swarmId !== existing.swarmId) {
        throw new Error('Another Swarm is active in this session.');
      }
      if (validatedBudgetTokens !== undefined) {
        const updated = await existing.store.updateUsage((ledger) => {
          ledger.budgetTokens = validatedBudgetTokens;
        });
        existing.persistedTeamOutputTokens = updated.totalOutputTokens;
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
          const posts = await existing.store.readBoard();
          this.emitUpdated(
            existing,
            posts.length > 0 ? posts[posts.length - 1]!.seq : 0,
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
            const posts = await existing.store.readBoard();
            this.emitUpdated(
              existing,
              posts.length > 0 ? posts[posts.length - 1]!.seq : 0,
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

    const initialUsage =
      params.budgetTokens !== undefined
        ? await store.updateUsage((ledger) => {
            ledger.budgetTokens = params.budgetTokens ?? null;
          })
        : await store.readUsage();

    const active: ActiveSwarmSession = {
      swarmId: store.swarmId,
      coordinatorSessionId,
      store,
      mcpOwners: new Map(),
      eventStops: new Map(),
      pendingWakeMembers: new Set(),
      workflowAborts: new Set(),
      inFlightWorkflowTokens: new Map(),
      persistedTeamOutputTokens: initialUsage.totalOutputTokens,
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
    for (const ctrl of active.workflowAborts) {
      ctrl.abort(new Error('Swarm stopped.'));
    }
    active.workflowAborts.clear();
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
    const posts = await active.store.readBoard();
    this.emitUpdated(
      active,
      posts.length > 0 ? posts[posts.length - 1]!.seq : 0,
      'stopped',
    );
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
  }> {
    const active = this.getActiveOrThrow(swarmId);
    const meta = await active.store.readMeta();
    if (!meta) throw new Error(`Swarm "${swarmId}" metadata is missing.`);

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
          brief: `${params.brief}\n\nAssigned slice:\n${slice}`,
        });
      });
    } else if (params.n && params.n > 1) {
      for (let i = 1; i <= params.n; i++) {
        const memberName = `${params.name}-${i}`;
        validateSwarmMemberName(memberName);
        targets.push({ name: memberName, brief: params.brief });
      }
    } else {
      validateSwarmMemberName(params.name);
      targets.push({ name: params.name, brief: params.brief });
    }

    const roster = await active.store.readRoster();
    const existingNames = new Set(roster.map((m) => m.name));
    for (const t of targets) {
      if (existingNames.has(t.name)) {
        throw new Error(`Swarm member "${t.name}" already exists.`);
      }
    }
    const liveWorkerCount = active.mcpOwners.size - 1;
    if (liveWorkerCount + targets.length > SWARM_MAX_LIVE_WORKERS) {
      throw new Error(
        `Adding ${targets.length} worker(s) would exceed the active worker limit (${SWARM_MAX_LIVE_WORKERS}; currently ${liveWorkerCount} active).`,
      );
    }

    const workspaceMode: SwarmWorkspaceMode =
      params.workspace === 'share' ? 'branch' : (params.workspace ?? 'inherit');
    const role: Exclude<SwarmMemberRole, 'coordinator'> =
      params.role ?? 'worker';
    const parentSessionId =
      callerName === SWARM_COORDINATOR_NAME
        ? active.coordinatorSessionId
        : roster.find((m) => m.name === callerName)?.sessionId ||
          active.coordinatorSessionId;

    const added: Array<{
      name: string;
      sessionId?: string;
      worktreeBranch?: string;
    }> = [];
    const briefPosts: SwarmBoardMessage[] = [];
    let head = 0;

    for (const target of targets) {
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
          model: params.model,
          parentSessionId,
          swarmId,
          displayName: `@${target.name}`,
        },
        async (workerSessionId) => {
          if (active.disposed) throw new Error('Swarm has stopped.');
          await this.attachSwarmMcp(active, workerSessionId, target.name, role);
          try {
            const now = Date.now();
            const record: SwarmMemberRecord = {
              name: target.name,
              role,
              addedBy: callerName,
              agentId: workerSessionId,
              conversationId: workerSessionId,
              state: 'working',
              ...(params.model ? { model: params.model } : {}),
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
              lastNudgedSeq: 0,
              lastDeliveredSeq: 0,
            };
            await active.store.updateRoster((members) => {
              if (active.disposed) throw new Error('Swarm has stopped.');
              if (members.some((m) => m.name === target.name)) {
                throw new Error('Swarm member already exists.');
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
              members.push(record);
            });
          } catch (err) {
            await this.detachSwarmMcp(active, workerSessionId);
            throw err;
          }
        },
      );
      if (active.disposed) throw new Error('Swarm has stopped.');

      const postResult = await active.store.appendPost({
        agent: callerName,
        text: `@${target.name}\n${target.brief}`,
        kind: 'brief',
      });
      head = postResult.head;
      briefPosts.push(postResult.post);

      await active.store.updateRoster((members) => {
        const m = members.find((x) => x.name === target.name);
        if (m) m.lastDeliveredSeq = postResult.post.seq;
      });

      if (active.disposed) throw new Error('Swarm has stopped.');
      try {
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
        // The brief never reached the queue (or nothing can watch the worker),
        // so undo this add: a member left `working` with its binding holds a
        // live-worker slot and never wakes. The brief post stays on the board;
        // the name becomes reusable.
        const roster = await active.store.readRoster();
        const member = roster.find((m) => m.name === target.name);
        if (member) await this.closeWorker(active, member, false);
        await active.store.updateRoster((members) => {
          const at = members.findIndex((x) => x.name === target.name);
          if (at >= 0) members.splice(at, 1);
        });
        throw error;
      }

      added.push({
        name: target.name,
        sessionId: workerSessionId,
        ...(checkout ? { worktreeBranch: checkout.branchName } : {}),
      });
    }

    this.emitUpdated(active, head, 'workers_added');
    return {
      swarmId: active.swarmId,
      title: meta.title,
      head,
      added,
      briefPosts,
    };
  }

  private async refreshMemberUsage(
    active: ActiveSwarmSession,
    memberName: string,
  ): Promise<void> {
    const getStats = this.runtime.bridge.getSessionStatsStatus;
    if (typeof getStats !== 'function') return;
    const roster = await active.store.readRoster();
    const member = roster.find((m) => m.name === memberName);
    if (!member?.sessionId) return;
    let outputTokens = 0;
    try {
      const stats = await getStats.call(this.runtime.bridge, member.sessionId);
      for (const metrics of Object.values(stats.models ?? {})) {
        const candidates = metrics?.tokens?.candidates;
        if (
          typeof candidates === 'number' &&
          Number.isFinite(candidates) &&
          candidates > 0
        ) {
          outputTokens += candidates;
        }
      }
    } catch {
      return;
    }
    const updated = await active.store.updateUsage((ledger) => {
      const prev = ledger.memberTokensByName[memberName] ?? 0;
      ledger.memberTokensByName[memberName] = Math.max(prev, outputTokens);
    });
    active.persistedTeamOutputTokens = updated.totalOutputTokens;
  }

  private async refreshAllLiveMemberUsage(
    active: ActiveSwarmSession,
  ): Promise<void> {
    if (typeof this.runtime.bridge.getSessionStatsStatus !== 'function') return;
    const roster = await active.store.readRoster();
    for (const member of roster) {
      if (member.sessionId && active.mcpOwners.has(member.sessionId)) {
        await this.refreshMemberUsage(active, member.name).catch(() => {});
      }
    }
  }

  async runWorkflowBatch(
    swarmId: string,
    callerName: string,
    params: SwarmWorkflowBatchParams,
  ): Promise<SwarmWorkflowBatchResult> {
    const active = this.getActiveOrThrow(swarmId);
    if (callerName !== SWARM_COORDINATOR_NAME) {
      throw new Error('Only the coordinator can run Swarm workflow batches.');
    }
    if (active.disposed) {
      throw new Error('Swarm has stopped.');
    }

    // Fail fast on manifest / script validation before creating a ledger entry.
    const normalizedItems = validateWorkflowItems(params.items);
    const script = validateWorkflowScript(params.script);

    await this.refreshAllLiveMemberUsage(active);
    const usageBefore = await active.store.readUsage();
    active.persistedTeamOutputTokens = usageBefore.totalOutputTokens;

    const runId = generateSwarmWorkflowRunId();
    const startedAt = Date.now();
    await active.store.updateUsage((ledger) => {
      ledger.workflowRuns.push({
        runId,
        ...(params.title ? { title: params.title } : {}),
        itemCount: normalizedItems.length,
        dispatchedCount: 0,
        outputTokens: 0,
        status: 'running',
        startedAt,
      });
    });

    const postsBefore = await active.store.readBoard();
    const headBefore =
      postsBefore.length > 0 ? postsBefore[postsBefore.length - 1]!.seq : 0;
    this.emitUpdated(active, headBefore, 'workflow_started');

    const runAbort = new AbortController();
    active.workflowAborts.add(runAbort);
    active.inFlightWorkflowTokens.set(runId, 0);
    if (active.disposed) {
      runAbort.abort(new Error('Swarm stopped.'));
    }

    let finalOutputTokens = 0;
    let finalDispatchedCount = 0;
    let finalStatus: 'completed' | 'failed' | 'cancelled' | 'budget_exceeded' =
      'failed';
    let finalError: string | undefined;

    try {
      const execution = await executeSwarmWorkflowBatch(
        { ...params, items: normalizedItems, script },
        {
          runtime: this.runtime,
          swarmId: active.swarmId,
          coordinatorSessionId: active.coordinatorSessionId,
          journalDir: path.join(active.store.dir, 'workflows'),
          runId,
          signal: runAbort.signal,
          teamBudgetTokens: usageBefore.budgetTokens,
          getTeamSpentTokens: () => getLiveTeamOutputTokens(active),
          onTokensSpent: (delta) => {
            active.inFlightWorkflowTokens.set(
              runId,
              (active.inFlightWorkflowTokens.get(runId) ?? 0) + delta,
            );
          },
          ...(this.workflowDispatchFactory
            ? { dispatchFactory: this.workflowDispatchFactory }
            : {}),
        },
      );
      finalOutputTokens = execution.outputTokens;
      finalDispatchedCount = execution.dispatchedCount;
      finalStatus = 'completed';
      return execution.result;
    } catch (error) {
      const failure = extractSwarmWorkflowFailure(error);
      if (failure) {
        finalOutputTokens = failure.outputTokens;
        finalDispatchedCount = failure.dispatchedCount;
        finalStatus = failure.status;
        finalError = failure.error.message;
      } else {
        finalOutputTokens = active.inFlightWorkflowTokens.get(runId) ?? 0;
        finalStatus = runAbort.signal.aborted ? 'cancelled' : 'failed';
        finalError = error instanceof Error ? error.message : String(error);
      }
      throw error;
    } finally {
      active.workflowAborts.delete(runAbort);
      try {
        const settled = await active.store.updateUsage((ledger) => {
          active.inFlightWorkflowTokens.delete(runId);
          ledger.workflowOutputTokens += finalOutputTokens;
          const entry = ledger.workflowRuns.find((r) => r.runId === runId);
          if (entry) {
            entry.dispatchedCount = finalDispatchedCount;
            entry.outputTokens = finalOutputTokens;
            entry.status = finalStatus;
            entry.completedAt = Date.now();
            if (finalError) entry.error = finalError;
          }
        });
        active.persistedTeamOutputTokens = settled.totalOutputTokens;
      } finally {
        active.inFlightWorkflowTokens.delete(runId);
      }
      const postsAfter = await active.store.readBoard();
      const headAfter =
        postsAfter.length > 0 ? postsAfter[postsAfter.length - 1]!.seq : 0;
      this.emitUpdated(active, headAfter, `workflow_${finalStatus}`);
    }
  }

  async getStatus(
    swarmId: string,
    _callerName: string,
  ): Promise<{
    swarmId: string;
    title: string;
    head: number;
    members: SwarmMemberStatusEntry[];
    usage: SwarmUsageLedger;
  }> {
    const active = this.getActiveOrThrow(swarmId);
    const [meta, roster, posts, usage] = await Promise.all([
      active.store.readMeta(),
      active.store.readRoster(),
      active.store.readBoard(),
      active.store.readUsage(),
    ]);
    if (!meta) throw new Error(`Swarm "${swarmId}" metadata is missing.`);
    const head = posts.length > 0 ? posts[posts.length - 1]!.seq : 0;
    let inFlight = 0;
    for (const tokens of active.inFlightWorkflowTokens.values()) {
      inFlight += tokens;
    }
    const liveUsage: SwarmUsageLedger =
      inFlight > 0
        ? {
            ...usage,
            workflowOutputTokens: usage.workflowOutputTokens + inFlight,
            totalOutputTokens: usage.totalOutputTokens + inFlight,
          }
        : usage;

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

    return {
      swarmId: meta.swarmId,
      title: meta.title,
      head,
      members,
      usage: liveUsage,
    };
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
          z.object({ modelId: z.string(), name: z.string().optional() }),
        ),
      })
      .parse(state.models);
    return {
      currentModel: currentModelId,
      models: availableModels
        .filter((m) => all || m.modelId === currentModelId)
        .map((m) => ({
          id: m.modelId,
          label: m.name,
          isCurrent: m.modelId === currentModelId,
        })),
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

    const posts = await active.store.readBoard();
    this.emitUpdated(
      active,
      posts.length > 0 ? posts[posts.length - 1]!.seq : 0,
      'model_switched',
    );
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

    const posts = await active.store.readBoard();
    this.emitUpdated(
      active,
      posts.length > 0 ? posts[posts.length - 1]!.seq : 0,
      'worker_killed',
    );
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
    const posts = await active.store.readBoard();
    this.emitUpdated(
      active,
      posts.length > 0 ? posts[posts.length - 1]!.seq : 0,
      'title_updated',
    );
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
    const { post, head, deduplicated } = await active.store.appendPost({
      agent: callerName,
      text: params.text,
      requestId: params.requestId,
      waitingOn: params.waitingOn,
    });

    const roster = await active.store.readRoster();
    const knownNames = new Set(roster.map((m) => m.name));
    const warnings: string[] = [];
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
    const posts = await active.store.readBoard();
    this.emitUpdated(
      active,
      posts.length > 0 ? posts[posts.length - 1]!.seq : 0,
      'direct_message_sent',
    );
    return { memberName: targetName, workerSessionId: member.sessionId };
  }

  async readBoard(
    swarmId: string,
    callerName: string,
    params: SwarmReadBoardParams,
  ): Promise<{ head: number; messages: SwarmBoardMessage[] }> {
    const active = this.getActiveOrThrow(swarmId);
    const allPosts = await active.store.readBoard();
    const head = allPosts.length > 0 ? allPosts[allPosts.length - 1]!.seq : 0;

    let messages: SwarmBoardMessage[];
    // A `seqs` read is a sparse selection: its highest seq says nothing about
    // the posts below, so advancing the delivery cursor would drop them.
    const sparse = params.seqs !== undefined && params.seqs.length > 0;
    if (sparse) {
      const wanted = new Set(params.seqs);
      messages = allPosts.filter((p) => wanted.has(p.seq));
    } else {
      const limit = Math.min(100, Math.max(1, params.limit ?? 20));
      if (params.since !== undefined) {
        messages = allPosts
          .filter((p) => p.seq > params.since!)
          .slice(0, limit);
      } else {
        messages = allPosts.slice(-limit);
      }
    }

    if (messages.length > 0) {
      const firstRead = messages[0]!.seq;
      const maxRead = messages[messages.length - 1]!.seq;
      await active.store.updateRoster((members) => {
        const m = members.find((x) => x.name === callerName);
        if (!m) return;
        // Only a read reaching back to the delivery cursor may advance it. A
        // `limit` window or a `since` filter that starts above the cursor
        // skips the posts in between, and those still owe the caller a wake.
        if (!sparse && firstRead <= (m.lastDeliveredSeq ?? 0) + 1) {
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
        messages: unseen,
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
    const posts = await active.store.readBoard();
    this.emitUpdated(
      active,
      posts.length > 0 ? posts[posts.length - 1]!.seq : 0,
      'plan_updated',
    );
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
