/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import * as path from 'node:path';
import type { Content } from '@google/genai';
import {
  deriveAgentConfig,
  deriveApprovalModeConfig,
  type Config,
} from '../../config/config.js';
import { Storage } from '../../config/storage.js';
import { createRuntimeContentGeneratorView } from '../../models/content-generator-config.js';
import { GitWorktreeService } from '../../services/gitWorktreeService.js';
import { rebuildToolRegistryOnOverride } from '../../tools/agent/agent.js';
import type {
  ToolConfirmationOutcome,
  ToolConfirmationPayload,
} from '../../tools/tools.js';
import { createDebugLogger } from '../../utils/debugLogger.js';
import { getCachedGitBranch } from '../../utils/gitUtils.js';
import { attachJsonlTranscriptWriter } from '../agent-transcript.js';
import type { RuntimeContentGeneratorView } from '../runtime/agent-context.js';
import { AgentCore } from '../runtime/agent-core.js';
import {
  AgentEventEmitter,
  AgentEventType,
  type AgentApprovalRequestEvent,
  type AgentToolCallEvent,
} from '../runtime/agent-events.js';
import { ContextState } from '../runtime/agent-headless.js';
import { AgentInteractive } from '../runtime/agent-interactive.js';
import { AgentStatus } from '../runtime/agent-types.js';
import { runWithSwarmIdentity } from './identity.js';
import {
  listSessionSwarms,
  readSwarmTranscriptHistory,
  SwarmStore,
  type LiveMemberOverlay,
} from './swarm-store.js';
import {
  doesMessageQualifyForMember,
  SwarmWakeEngine,
  type CoordinatorWakeCallback,
} from './swarm-wake-engine.js';
import {
  SWARM_COORDINATOR_NAME,
  SWARM_DEFAULT_POST_RATE_LIMIT_PER_MINUTE,
  SWARM_MAX_LIVE_WORKERS,
  SWARM_MEMBER_NAME_REGEX,
  type SwarmAddParams,
  type SwarmAddResult,
  type SwarmBoardMessage,
  type SwarmEventMap,
  SwarmEventType,
  type SwarmKillParams,
  type SwarmKillResult,
  type SwarmMemberRecord,
  type SwarmMemberRole,
  type SwarmMemberState,
  type SwarmMemberStatusEntry,
  type SwarmModelInfo,
  type SwarmModelsResult,
  type SwarmPlanPatch,
  type SwarmPostMessageParams,
  type SwarmPostMessageResult,
  type SwarmReadBoardParams,
  type SwarmReadBoardResult,
  type SwarmSnapshotQuery,
  type SwarmSnapshotResponse,
  type SwarmStatusResult,
  type SwarmSwitchModelParams,
  type SwarmSwitchModelResult,
  type SwarmTitleParams,
  type SwarmTitleResult,
  type SwarmUpdatePlanResult,
  type SwarmUpdateReason,
  type SwarmWaitParams,
  type SwarmWaitResult,
  type SwarmWorkspaceMode,
} from './types.js';

const debugLogger = createDebugLogger('SWARM_MANAGER');

const WORKER_COLORS = [
  'cyan',
  'green',
  'yellow',
  'magenta',
  'blue',
  'red',
] as const;

const WORKER_SWARM_TOOLS = [
  'swarm',
  'post_message',
  'read_board',
  'swarm_wait',
] as const;

const COORDINATOR_ONLY_SWARM_TOOLS = ['swarm_plan'] as const;

export class SwarmEventEmitter {
  private readonly ee = new EventEmitter();

  on<E extends keyof SwarmEventMap>(
    event: E,
    listener: (payload: SwarmEventMap[E]) => void,
  ): void {
    this.ee.on(event, listener as (...args: unknown[]) => void);
  }

  off<E extends keyof SwarmEventMap>(
    event: E,
    listener: (payload: SwarmEventMap[E]) => void,
  ): void {
    this.ee.off(event, listener as (...args: unknown[]) => void);
  }

  once<E extends keyof SwarmEventMap>(
    event: E,
    listener: (payload: SwarmEventMap[E]) => void,
  ): void {
    this.ee.once(event, listener as (...args: unknown[]) => void);
  }

  emit<E extends keyof SwarmEventMap>(
    event: E,
    payload: SwarmEventMap[E],
  ): void {
    this.ee.emit(event, payload);
  }

  removeAllListeners(): void {
    this.ee.removeAllListeners();
  }
}

export interface SwarmWorkerSpawnRequest {
  member: SwarmMemberRecord;
  briefText?: string;
  systemPrompt: string;
  initialHistory?: Content[];
  initialTask?: string;
  isRevival?: boolean;
}

export interface SwarmWorkerHandle {
  agent: AgentInteractive;
  cleanup: () => void;
}

export type SwarmWorkerFactory = (
  request: SwarmWorkerSpawnRequest,
) => Promise<SwarmWorkerHandle>;

export interface SwarmManagerOptions {
  swarmId?: string;
  title?: string;
  baseDir?: string;
  maxLiveWorkers?: number;
  stallThresholdMs?: number;
  postRateLimitPerMinute?: number;
  onCoordinatorWake?: CoordinatorWakeCallback;
  workerFactory?: SwarmWorkerFactory;
  now?: () => number;
}

interface ActiveWorkerRuntime {
  agent: AgentInteractive;
  cleanup: () => void;
  pendingApprovalCalls: Set<string>;
}

function isReservedMemberName(name: string): boolean {
  return (
    name === 'all' ||
    name === SWARM_COORDINATOR_NAME ||
    name.startsWith(`${SWARM_COORDINATOR_NAME}-`)
  );
}

export function validateSwarmMemberName(name: string): void {
  if (!SWARM_MEMBER_NAME_REGEX.test(name) || isReservedMemberName(name)) {
    throw new Error(
      `Invalid swarm member name "${name}". Must match ${SWARM_MEMBER_NAME_REGEX.source} (1-24 lowercase chars) and cannot be "all", "coordinator", or "coordinator-*".`,
    );
  }
}

function buildWorkerSystemPrompt(
  member: SwarmMemberRecord,
  swarmTitle: string,
): string {
  return [
    `You are "${member.name}", a persistent peer worker in the Swarm "${swarmTitle}".`,
    `Added by: @${member.addedBy}. Role: ${member.role}. Workspace mode: ${member.workspaceMode} (${member.workspacePath}).`,
    ``,
    `Collaboration rules:`,
    `- Communicate on the shared board via post_message and read updates via read_board.`,
    `- Mention specific peers by @name (e.g. @coordinator or @verifier) only when they need to act next.`,
    `- Use swarm_wait when you have nothing left to do; it is non-blocking and wakes you automatically on qualifying @mentions.`,
    `- You may call swarm(action: 'status' | 'models' | 'add' | 'model' | 'kill') only for yourself or helpers you added.`,
    `- Do not touch files outside your assigned ownership boundaries.`,
  ].join('\n');
}

function defaultModelInfoFromConfig(config: Config): SwarmModelsResult {
  const currentModel = config.getModel() || 'default';
  const configured =
    typeof config.getAllConfiguredModels === 'function'
      ? config.getAllConfiguredModels()
      : typeof config.getAvailableModels === 'function'
        ? config.getAvailableModels()
        : [];

  const seen = new Set<string>();
  const models: SwarmModelInfo[] = [];

  for (const item of configured) {
    if (!item?.id || seen.has(item.id)) continue;
    seen.add(item.id);
    models.push({
      id: item.id,
      label: item.label || item.id,
      ...(item.authType ? { provider: String(item.authType) } : {}),
      isCurrent: item.id === currentModel,
    });
  }

  if (currentModel && !seen.has(currentModel)) {
    models.unshift({
      id: currentModel,
      label: currentModel,
      isCurrent: true,
    });
  }

  return { currentModel, models };
}

export class SwarmManager {
  readonly events = new SwarmEventEmitter();

  private readonly config: Config;
  private readonly store: SwarmStore;
  private readonly wakeEngine: SwarmWakeEngine;
  private readonly maxLiveWorkers: number;
  private readonly postRateLimitPerMinute: number;
  private readonly workerFactory?: SwarmWorkerFactory;
  private readonly now: () => number;

  private readonly activeWorkers = new Map<string, ActiveWorkerRuntime>();
  private readonly liveOverlays = new Map<string, LiveMemberOverlay>();
  private readonly recentPostTimestamps: number[] = [];
  private colorIndex = 0;
  private disposed = false;

  private constructor(
    config: Config,
    store: SwarmStore,
    options: SwarmManagerOptions,
  ) {
    this.config = config;
    this.store = store;
    this.maxLiveWorkers = options.maxLiveWorkers ?? SWARM_MAX_LIVE_WORKERS;
    this.postRateLimitPerMinute =
      options.postRateLimitPerMinute ??
      SWARM_DEFAULT_POST_RATE_LIMIT_PER_MINUTE;
    this.workerFactory = options.workerFactory;
    this.now = options.now ?? (() => Date.now());

    this.wakeEngine = new SwarmWakeEngine({
      store: this.store,
      onWakeWorker: (memberName, wakePrompt) =>
        this.wakeOrReviveWorker(memberName, wakePrompt),
      onWakeCoordinator: (event) => {
        this.events.emit(SwarmEventType.SWARM_COORDINATOR_WAKE, event);
        options.onCoordinatorWake?.(event);
      },
      hasAwaitingApproval: () => {
        for (const overlay of this.liveOverlays.values()) {
          if (overlay.awaitingApproval) return true;
        }
        return false;
      },
      getLiveMemberState: (memberName) =>
        this.liveOverlays.get(memberName)?.state,
      stallThresholdMs: options.stallThresholdMs,
      now: this.now,
    });
  }

  static async create(
    config: Config,
    options: SwarmManagerOptions = {},
  ): Promise<SwarmManager> {
    const store = await SwarmStore.create({
      sessionId: config.getSessionId(),
      swarmId: options.swarmId,
      title: options.title,
      workspacePath: config.getTargetDir(),
      coordinatorModel: config.getModel?.(),
      baseDir: options.baseDir,
    });
    const manager = new SwarmManager(config, store, options);
    manager.wakeEngine.startWatchdog();
    return manager;
  }

  /**
   * Reattaches to the most recent persisted swarm for the session. Any
   * previously live non-coordinator workers are marked `stopped` on disk and
   * revived lazily from `transcripts/<name>.jsonl` on the next qualifying
   * `@mention`.
   */
  static async resumeLatest(
    config: Config,
    options: SwarmManagerOptions = {},
  ): Promise<SwarmManager | null> {
    const sessionId = config.getSessionId();
    const list = await listSessionSwarms(sessionId, options.baseDir);
    if (list.length === 0) {
      return null;
    }

    const targetId = options.swarmId ?? list[0]!.swarmId;
    const store = await SwarmStore.open(sessionId, targetId, options.baseDir);

    await store.mutateRoster((roster) => {
      for (const member of Object.values(roster.members)) {
        if (
          member.name !== SWARM_COORDINATOR_NAME &&
          (member.state === 'working' || member.state === 'waiting')
        ) {
          member.state = 'stopped';
          delete member.activity;
          member.awaitingApproval = false;
        }
      }
    });

    const manager = new SwarmManager(config, store, options);
    manager.wakeEngine.startWatchdog();
    return manager;
  }

  getSwarmId(): string {
    return this.store.swarmId;
  }

  getSessionId(): string {
    return this.store.sessionId;
  }

  getStore(): SwarmStore {
    return this.store;
  }

  getWakeEngine(): SwarmWakeEngine {
    return this.wakeEngine;
  }

  getWorkerAgent(memberName: string): AgentInteractive | undefined {
    return this.activeWorkers.get(memberName)?.agent;
  }

  on<E extends keyof SwarmEventMap>(
    event: E,
    listener: (payload: SwarmEventMap[E]) => void,
  ): void {
    this.events.on(event, listener);
  }

  off<E extends keyof SwarmEventMap>(
    event: E,
    listener: (payload: SwarmEventMap[E]) => void,
  ): void {
    this.events.off(event, listener);
  }

  onCoordinatorWake(cb: CoordinatorWakeCallback): () => void {
    return this.wakeEngine.onCoordinatorWake(cb);
  }

  // ─── Swarm Lifecycle Actions ───────────────────────────────

  async add(
    callerName: string,
    params: SwarmAddParams,
  ): Promise<SwarmAddResult> {
    this.assertNotDisposed();
    const baseName = params.name.trim();
    const brief = params.brief.trim();
    if (!brief) {
      throw new Error('Worker brief must be non-empty.');
    }
    if (params.n !== undefined && params.tasks !== undefined) {
      throw new Error('Specify either "n" or "tasks", not both.');
    }
    if (
      params.n !== undefined &&
      (!Number.isInteger(params.n) || params.n < 1)
    ) {
      throw new Error('"n" must be a positive integer.');
    }

    const targets: Array<{ name: string; briefText: string }> = [];
    if (params.tasks && params.tasks.length > 0) {
      validateSwarmMemberName(baseName);
      for (let i = 0; i < params.tasks.length; i++) {
        const targetName = `${baseName}-${i + 1}`;
        validateSwarmMemberName(targetName);
        targets.push({
          name: targetName,
          briefText: `${brief}\n\nAssigned slice:\n${params.tasks[i]}`,
        });
      }
    } else if (params.n !== undefined && params.n > 1) {
      validateSwarmMemberName(baseName);
      for (let i = 1; i <= params.n; i++) {
        const targetName = `${baseName}-${i}`;
        validateSwarmMemberName(targetName);
        targets.push({ name: targetName, briefText: brief });
      }
    } else {
      validateSwarmMemberName(baseName);
      targets.push({ name: baseName, briefText: brief });
    }

    const roster = await this.store.readRoster();
    if (!roster.members[callerName]) {
      throw new Error(`Unknown caller "${callerName}".`);
    }

    const liveWorkersCount = Object.values(roster.members).filter(
      (m) => m.name !== SWARM_COORDINATOR_NAME && m.state !== 'killed',
    ).length;

    if (liveWorkersCount + targets.length > this.maxLiveWorkers) {
      throw new Error(
        `Live worker cap exceeded: ${liveWorkersCount} active + ${targets.length} requested > limit ${this.maxLiveWorkers}. Kill finished workers before adding more.`,
      );
    }

    for (const target of targets) {
      if (roster.members[target.name]) {
        throw new Error(
          `Member "${target.name}" already exists in this swarm. Choose a new name.`,
        );
      }
    }

    const workspaceMode: SwarmWorkspaceMode = params.workspace ?? 'inherit';
    const forkHistory = params.fork
      ? await this.resolveForkHistory(params.fork)
      : undefined;

    // Provision workspaces upfront; roll back all on any error.
    const provisionedWorkspaces: Array<{
      name: string;
      workspacePath: string;
      worktreeBranch?: string;
    }> = [];

    if (workspaceMode === 'share' || workspaceMode === 'branch') {
      const wtService = new GitWorktreeService(this.config.getTargetDir());
      const gitCheck = await wtService.checkGitAvailable();
      if (!gitCheck.available) {
        throw new Error(
          `Cannot use workspace="${workspaceMode}": ${gitCheck.error ?? 'git is not available'}.`,
        );
      }
      if (!(await wtService.isGitRepository())) {
        throw new Error(
          `Cannot use workspace="${workspaceMode}": "${this.config.getTargetDir()}" is not a git repository. Use workspace="inherit" or initialize a git repository first.`,
        );
      }

      try {
        for (const target of targets) {
          const slug = `swarm-${workspaceMode}-${this.store.swarmId.slice(0, 6)}-${target.name}`;
          const created = await wtService.createWorktree(
            this.store.sessionId,
            slug,
          );
          if (!created.success || !created.worktree) {
            throw new Error(
              created.error ??
                `Failed to create git worktree for "${target.name}".`,
            );
          }
          provisionedWorkspaces.push({
            name: target.name,
            workspacePath: created.worktree.path,
            worktreeBranch: created.worktree.branch,
          });
        }
      } catch (err) {
        for (const created of provisionedWorkspaces) {
          await wtService.removeWorktree(created.workspacePath).catch(() => {});
        }
        throw err;
      }
    } else {
      for (const target of targets) {
        provisionedWorkspaces.push({
          name: target.name,
          workspacePath: this.config.getTargetDir(),
        });
      }
    }

    const now = this.now();
    const role: Exclude<SwarmMemberRole, 'coordinator'> =
      params.role ??
      (baseName === 'verifier'
        ? 'verifier'
        : baseName === 'monitor'
          ? 'monitor'
          : 'worker');
    const targetModel = params.model?.trim() || this.config.getModel?.();

    const addedRecords: SwarmMemberRecord[] = targets.map((target, idx) => {
      const ws = provisionedWorkspaces[idx]!;
      const agentId = `swarm-${this.store.swarmId}-${target.name}-${randomUUID().slice(0, 6)}`;
      const color = WORKER_COLORS[this.colorIndex++ % WORKER_COLORS.length]!;
      return {
        name: target.name,
        role,
        addedBy: callerName,
        agentId,
        // No conversationId: `agentId` is a synthetic swarm identifier, not a
        // daemon session, so publishing it would make UIs open a session that
        // does not exist. Members without one fall back to filtering the board.
        transcriptPath: this.store.getTranscriptPath(target.name),
        color,
        ...(targetModel ? { model: targetModel } : {}),
        workspaceMode,
        workspacePath: ws.workspacePath,
        ...(ws.worktreeBranch ? { worktreeBranch: ws.worktreeBranch } : {}),
        state: 'working',
        awaitingApproval: false,
        postsCount: 0,
        lastPostSeq: 0,
        lastReadSeq: 0,
        lastNudgedSeq: 0,
        waitMentionsOnly: true,
        createdAt: now,
      };
    });

    const { roster: updatedRoster } = await this.store.mutateRoster((r) => {
      for (const rec of addedRecords) {
        r.members[rec.name] = rec;
      }
    });

    const briefPosts: SwarmBoardMessage[] = [];
    try {
      for (let i = 0; i < targets.length; i++) {
        const target = targets[i]!;
        const rec = addedRecords[i]!;
        const briefBody = `@${rec.name} ${target.briefText}`;
        const posted = await this.store.appendPost({
          agent: callerName,
          text: briefBody,
          kind: 'brief',
          ts: this.now(),
        });
        briefPosts.push(posted.message);
        this.events.emit(SwarmEventType.SWARM_BOARD_MESSAGE, {
          swarmId: this.store.swarmId,
          sessionId: this.store.sessionId,
          message: posted.message,
        });

        // Mark the initial brief as already nudged since we pass it directly as
        // initialTask to avoid double-delivering it on flush.
        await this.store.markNudged(rec.name, posted.message.seq);
        await this.launchWorker(rec, {
          briefText: briefBody,
          initialHistory: forkHistory,
          initialTask: briefBody,
        });
      }
    } catch (err) {
      // A member left `working` without a live runtime would never qualify
      // for wake flushing, so tear the whole batch down and remove rolled-back
      // entries so same-name retries are not permanently blocked.
      for (const rec of addedRecords) {
        await this.kill(SWARM_COORDINATOR_NAME, { name: rec.name }).catch(
          () => {},
        );
      }
      if (addedRecords.length > 0) {
        await this.store
          .mutateRoster((roster) => {
            for (const rec of addedRecords) {
              delete roster.members[rec.name];
            }
          })
          .catch(() => {});
      }
      throw err;
    }

    const latestRoster = await this.store.readRoster();
    this.emitUpdated(latestRoster.head, latestRoster.revision, 'member');

    return {
      swarmId: updatedRoster.swarmId,
      title: updatedRoster.title,
      createdAt: updatedRoster.createdAt,
      added: addedRecords,
      briefPosts,
      head: latestRoster.head,
    };
  }

  async status(_callerName?: string): Promise<SwarmStatusResult> {
    const roster = await this.store.readRoster();
    const members: SwarmMemberStatusEntry[] = Object.values(roster.members).map(
      (m) => {
        const live = this.liveOverlays.get(m.name);
        const state = live?.state ?? m.state;
        return {
          name: m.name,
          role: m.role,
          addedBy: m.addedBy,
          agentId: m.agentId,
          ...(m.conversationId ? { conversationId: m.conversationId } : {}),
          ...((live?.model ?? m.model)
            ? { model: live?.model ?? m.model }
            : {}),
          workspaceMode: m.workspaceMode,
          workspacePath: m.workspacePath,
          ...(m.worktreeBranch ? { worktreeBranch: m.worktreeBranch } : {}),
          state,
          ...((live?.activity ?? m.activity)
            ? { activity: live?.activity ?? m.activity }
            : {}),
          awaitingApproval:
            live?.awaitingApproval ?? m.awaitingApproval ?? false,
          ...(m.waitingOn ? { waitingOn: m.waitingOn } : {}),
          postsCount: m.postsCount,
          lastPostSeq: m.lastPostSeq,
          lastReadSeq: m.lastReadSeq,
          unread: Math.max(0, roster.head - m.lastReadSeq),
        };
      },
    );

    return {
      swarmId: roster.swarmId,
      sessionId: roster.sessionId,
      title: roster.title,
      createdAt: roster.createdAt,
      head: roster.head,
      revision: roster.revision ?? 0,
      members,
    };
  }

  models(all?: boolean): SwarmModelsResult {
    const result = defaultModelInfoFromConfig(this.config);
    if (all) {
      return result;
    }
    return {
      currentModel: result.currentModel,
      models: result.models.slice(0, 20),
    };
  }

  async switchModel(
    callerName: string,
    params: SwarmSwitchModelParams,
  ): Promise<SwarmSwitchModelResult> {
    this.assertNotDisposed();
    const targetModel = params.model.trim();
    if (!targetModel) {
      throw new Error('Target model name must be non-empty.');
    }

    const roster = await this.store.readRoster();
    const isCoordinator = callerName === SWARM_COORDINATOR_NAME;
    const rawTarget = params.name?.trim() || callerName;

    const candidates = this.resolveSwitchTargets(
      roster.members,
      callerName,
      rawTarget,
      isCoordinator,
    );

    if (candidates.length === 0) {
      throw new Error(
        `No eligible swarm members matched "${rawTarget}" for caller "${callerName}".`,
      );
    }

    const isExplicitSingle =
      rawTarget !== 'all' &&
      candidates.length === 1 &&
      candidates[0]!.name === rawTarget;

    const switched: SwarmSwitchModelResult['switched'] = [];
    const skipped: SwarmSwitchModelResult['skipped'] = [];

    for (const member of candidates) {
      const liveState =
        this.liveOverlays.get(member.name)?.state ?? member.state;

      if (member.name === SWARM_COORDINATOR_NAME) {
        if (!isCoordinator) {
          if (isExplicitSingle) {
            throw new Error('Only the coordinator can switch its own model.');
          }
          skipped.push({
            name: member.name,
            reason: 'Only coordinator can switch coordinator model.',
          });
          continue;
        }
        const prevModel = member.model;
        await this.store.mutateRoster((r) => {
          if (r.members[SWARM_COORDINATOR_NAME]) {
            r.members[SWARM_COORDINATOR_NAME]!.model = targetModel;
          }
        });
        switched.push({
          name: member.name,
          previousModel: prevModel,
          newModel: targetModel,
          state: liveState,
        });
        continue;
      }

      if (
        !isCoordinator &&
        member.name !== callerName &&
        member.addedBy !== callerName
      ) {
        if (isExplicitSingle) {
          throw new Error(
            `Worker "${callerName}" cannot switch model of "${member.name}" (added by "${member.addedBy}").`,
          );
        }
        skipped.push({
          name: member.name,
          reason: `Not managed by "${callerName}".`,
        });
        continue;
      }

      if (liveState === 'killed') {
        const msg = `Member "${member.name}" is killed and cannot switch models.`;
        if (isExplicitSingle) throw new Error(msg);
        skipped.push({ name: member.name, reason: msg });
        continue;
      }

      if (liveState === 'working') {
        const msg = `Member "${member.name}" is currently working; model switching is only allowed while waiting or stopped.`;
        if (isExplicitSingle) throw new Error(msg);
        skipped.push({ name: member.name, reason: msg });
        continue;
      }

      const previousModel = member.model;
      const runtime = this.activeWorkers.get(member.name);
      const hasUnread = roster.head > member.lastReadSeq;
      const notice =
        hasUnread || params.reason
          ? `[Swarm model switched] You are now running on model "${targetModel}"${params.reason ? ` (${params.reason})` : ''}. Continue any pending work or call read_board if needed.`
          : undefined;

      if (runtime) {
        // Always present so switching back to the config model clears a
        // previously set dedicated view instead of leaving it stale.
        const runtimeView = await this.buildModelRuntimeView(targetModel);
        await runtime.agent.switchModel(targetModel, {
          runtimeView,
          ...(notice ? { notice } : {}),
        });
      }

      await this.store.mutateRoster((r) => {
        const rec = r.members[member.name];
        if (rec) {
          rec.model = targetModel;
        }
      });

      const overlay = this.liveOverlays.get(member.name);
      if (overlay) {
        overlay.model = targetModel;
      }

      // If stopped with unread work, revive on the new model.
      if (!runtime && liveState === 'stopped' && hasUnread && notice) {
        await this.wakeOrReviveWorker(member.name, notice);
      }

      switched.push({
        name: member.name,
        previousModel,
        newModel: targetModel,
        state: liveState,
      });
    }

    if (switched.length > 0) {
      const latest = await this.store.readRoster();
      this.emitUpdated(latest.head, latest.revision, 'member');
    }

    return { switched, skipped };
  }

  async kill(
    callerName: string,
    params: SwarmKillParams,
  ): Promise<SwarmKillResult> {
    this.assertNotDisposed();
    const targetName = params.name.trim();

    if (targetName === SWARM_COORDINATOR_NAME) {
      throw new Error('Cannot kill the coordinator.');
    }

    const roster = await this.store.readRoster();
    const member = roster.members[targetName];
    if (!member) {
      throw new Error(`Unknown swarm member "${targetName}".`);
    }

    if (
      callerName !== SWARM_COORDINATOR_NAME &&
      member.addedBy !== callerName
    ) {
      throw new Error(
        `Worker "${callerName}" cannot kill "${targetName}" (added by "${member.addedBy}").`,
      );
    }

    if (member.state === 'killed') {
      return {
        name: targetName,
        killedAt: member.killedAt ?? this.now(),
        worktreeRemoved: false,
      };
    }

    const previousState =
      this.liveOverlays.get(targetName)?.state ?? member.state;

    // Abort and tear down live worker runtime if present.
    const active = this.activeWorkers.get(targetName);
    if (active) {
      this.activeWorkers.delete(targetName);
      active.agent.setOnTurnSettled(null);
      active.agent.abort();
      active.cleanup();
    }
    this.wakeEngine.clearPendingPark(targetName);
    this.liveOverlays.delete(targetName);

    let worktreeRemoved = false;
    let worktreeError: string | undefined;
    if (
      member.workspaceMode !== 'inherit' &&
      member.workspacePath !== this.config.getTargetDir()
    ) {
      const wtService = new GitWorktreeService(this.config.getTargetDir());
      const removed = await wtService.removeWorktree(member.workspacePath);
      worktreeRemoved = removed.success;
      if (!removed.success) {
        worktreeError = removed.error;
      }
    }

    const killedAt = this.now();
    const { roster: updated } = await this.store.mutateRoster((r) => {
      const rec = r.members[targetName];
      if (rec) {
        rec.state = 'killed';
        rec.killedAt = killedAt;
        rec.awaitingApproval = false;
        delete rec.activity;
        delete rec.waitingOn;
      }
    });

    this.events.emit(SwarmEventType.SWARM_MEMBER_STATE_CHANGE, {
      swarmId: this.store.swarmId,
      sessionId: this.store.sessionId,
      memberName: targetName,
      previousState,
      newState: 'killed',
      ts: killedAt,
    });
    this.emitUpdated(updated.head, updated.revision, 'member');

    return {
      name: targetName,
      killedAt,
      worktreeRemoved,
      ...(worktreeError ? { worktreeError } : {}),
    };
  }

  async setTitle(
    callerName: string,
    params: SwarmTitleParams,
  ): Promise<SwarmTitleResult> {
    this.assertNotDisposed();
    if (callerName !== SWARM_COORDINATOR_NAME) {
      throw new Error('Only the coordinator can set the swarm title.');
    }
    const title = params.title.trim();
    if (!title) {
      throw new Error('Swarm title must be non-empty.');
    }
    const { roster } = await this.store.mutateRoster((r) => {
      r.title = title;
    });
    this.emitUpdated(roster.head, roster.revision, 'title');
    return {
      swarmId: roster.swarmId,
      title: roster.title,
      updatedAt: roster.updatedAt,
    };
  }

  // ─── Board & Plan Operations ───────────────────────────────

  async postMessage(
    callerName: string,
    params: SwarmPostMessageParams,
  ): Promise<SwarmPostMessageResult> {
    this.assertNotDisposed();
    const text = params.text.trim();
    if (!text) {
      throw new Error('Message text must be non-empty.');
    }

    this.enforcePostRateLimit();

    const appended = await this.store.appendPost({
      agent: callerName,
      text,
      kind: params.kind ?? 'post',
      requestId: params.requestId,
      waitingOn: params.waitingOn,
      ts: this.now(),
    });

    if (!appended.deduplicated) {
      this.events.emit(SwarmEventType.SWARM_BOARD_MESSAGE, {
        swarmId: this.store.swarmId,
        sessionId: this.store.sessionId,
        message: appended.message,
      });
      this.emitUpdated(appended.head, appended.revision, 'board');
      await this.wakeEngine.flush();
    }

    return {
      seq: appended.message.seq,
      head: appended.head,
      mentions: appended.message.mentions,
      all: appended.message.all,
      refs: appended.message.refs,
      deduplicated: appended.deduplicated,
      ...(appended.warnings.length > 0 ? { warnings: appended.warnings } : {}),
    };
  }

  async readBoard(
    callerName: string,
    params: SwarmReadBoardParams = {},
  ): Promise<SwarmReadBoardResult> {
    const roster = await this.store.readRoster();
    const member = roster.members[callerName];
    if (!member) {
      throw new Error(`Unknown swarm member "${callerName}".`);
    }

    const allMessages = await this.store.readBoardMessages();
    let selected: SwarmBoardMessage[];

    if (params.seqs && params.seqs.length > 0) {
      const wanted = new Set(params.seqs);
      selected = allMessages.filter((m) => wanted.has(m.seq));
    } else if (params.since !== undefined) {
      const limit = params.limit ?? 20;
      selected = allMessages
        .filter((m) => m.seq > params.since!)
        .slice(0, Math.max(1, limit));
    } else {
      const limit = params.limit ?? 20;
      selected = allMessages.slice(-Math.max(1, limit));
    }

    // Advance lastReadSeq only across sequences this call actually returned.
    // The default window is the *latest* N posts, so jumping the cursor to the
    // newest one would silently mark the skipped earlier posts read.
    let newLastRead = member.lastReadSeq;
    const seenSeqs = new Set(selected.map((m) => m.seq));
    while (seenSeqs.has(newLastRead + 1)) {
      newLastRead += 1;
    }

    if (newLastRead > member.lastReadSeq) {
      await this.store.markRead(callerName, newLastRead);
    }

    const head = Math.max(
      roster.head,
      allMessages.length > 0 ? allMessages[allMessages.length - 1]!.seq : 0,
    );

    return {
      head,
      lastReadSeq: newLastRead,
      unread: Math.max(0, head - newLastRead),
      messages: selected,
    };
  }

  /**
   * Strictly non-blocking wait registration. Never awaits inside the tool
   * body: returns qualifying unseen posts immediately if already present,
   * otherwise records park intent for turn-end `CheckStop`.
   */
  async wait(
    callerName: string,
    params: SwarmWaitParams = {},
  ): Promise<SwarmWaitResult> {
    this.assertNotDisposed();
    const roster = await this.store.readRoster();
    const member = roster.members[callerName];
    if (!member) {
      throw new Error(`Unknown swarm member "${callerName}".`);
    }

    const mentionsOnly = params.mentionsOnly ?? true;
    const effectiveSince =
      params.since !== undefined
        ? Math.max(0, params.since)
        : member.lastReadSeq;

    await this.store.recordWaitIntent(
      callerName,
      effectiveSince,
      mentionsOnly,
      params.waitingOn,
    );

    const allMessages = await this.store.readBoardMessages();
    const head = Math.max(
      roster.head,
      allMessages.length > 0 ? allMessages[allMessages.length - 1]!.seq : 0,
    );

    const unseen = allMessages.filter(
      (m) =>
        m.seq > effectiveSince &&
        doesMessageQualifyForMember(
          {
            name: member.name,
            state: member.state,
            waitMentionsOnly: mentionsOnly,
          },
          m,
        ),
    );

    if (unseen.length > 0) {
      const latestSeq = unseen[unseen.length - 1]!.seq;
      await this.store.markRead(callerName, latestSeq);
      this.wakeEngine.clearPendingPark(callerName);
      return {
        parked: false,
        head,
        waitSince: effectiveSince,
        mentionsOnly,
        messages: unseen,
      };
    }

    this.wakeEngine.requestPark(callerName, effectiveSince, mentionsOnly);
    return {
      parked: true,
      head,
      waitSince: effectiveSince,
      mentionsOnly,
      messages: [],
    };
  }

  async updatePlan(
    callerName: string,
    patch: SwarmPlanPatch,
  ): Promise<SwarmUpdatePlanResult> {
    this.assertNotDisposed();
    if (callerName !== SWARM_COORDINATOR_NAME) {
      throw new Error('Only the coordinator can update the swarm plan.');
    }

    const { plan, revision } = await this.store.updatePlan(patch);
    const items = Object.values(plan.workItems);
    const doneWorkItems = items.filter((item) => item.status === 'done').length;

    const roster = await this.store.readRoster();
    this.emitUpdated(roster.head, revision, 'plan');

    return {
      updatedAt: plan.updatedAt,
      totalWorkItems: items.length,
      doneWorkItems,
      threadsCount: plan.threads.length,
      revision,
    };
  }

  /**
   * Strictly read-only snapshot with live in-memory member overlays
   * (`state`, `activity`, `awaitingApproval`, `model`). NEVER mutates
   * `lastReadSeq`, `lastNudgedSeq`, or `waitSince`.
   */
  async getSnapshot(
    query: SwarmSnapshotQuery = {},
  ): Promise<SwarmSnapshotResponse> {
    return this.store.readSnapshot(query, {
      liveState: 'live',
      liveMembers: this.liveOverlays,
    });
  }

  /**
   * Sends a direct local message to a member's `AgentInteractive` conversation
   * (used by CLI `/swarm board` local `@member` chat — separate from public
   * `board.jsonl`). Revives a `stopped` worker if needed.
   */
  async sendDirectMessage(memberName: string, text: string): Promise<void> {
    this.assertNotDisposed();
    const roster = await this.store.readRoster();
    const member = roster.members[memberName];
    if (!member) {
      throw new Error(`Unknown swarm member "${memberName}".`);
    }
    if (member.state === 'killed') {
      throw new Error(`Cannot message killed member "${memberName}".`);
    }
    await this.wakeOrReviveWorker(memberName, text);
  }

  /** Stops all active workers cleanly without deleting persisted history. */
  async stopAll(): Promise<void> {
    const names = Array.from(this.activeWorkers.keys());
    for (const name of names) {
      const active = this.activeWorkers.get(name);
      if (!active) continue;
      this.activeWorkers.delete(name);
      active.agent.setOnTurnSettled(null);
      active.agent.abort();
      active.cleanup();
      this.liveOverlays.set(name, {
        state: 'stopped',
        awaitingApproval: false,
      });
    }

    await this.store.mutateRoster((roster) => {
      for (const member of Object.values(roster.members)) {
        if (
          member.name !== SWARM_COORDINATOR_NAME &&
          member.state !== 'killed'
        ) {
          member.state = 'stopped';
          member.awaitingApproval = false;
          delete member.activity;
        }
      }
    });

    const latest = await this.store.readRoster();
    this.emitUpdated(latest.head, latest.revision, 'lifecycle');
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.wakeEngine.dispose();
    for (const active of this.activeWorkers.values()) {
      active.agent.setOnTurnSettled(null);
      active.agent.abort();
      active.cleanup();
    }
    this.activeWorkers.clear();
    this.liveOverlays.clear();
    this.events.removeAllListeners();
  }

  // ─── Internal Worker Spawning, Revival & Events ────────────

  private async launchWorker(
    member: SwarmMemberRecord,
    options: {
      briefText?: string;
      initialHistory?: Content[];
      initialTask?: string;
      isRevival?: boolean;
    },
  ): Promise<void> {
    const roster = await this.store.readRoster();
    const systemPrompt = buildWorkerSystemPrompt(member, roster.title);

    const handle = this.workerFactory
      ? await this.workerFactory({
          member,
          briefText: options.briefText,
          systemPrompt,
          initialHistory: options.initialHistory,
          initialTask: options.initialTask,
          isRevival: options.isRevival,
        })
      : await this.createDefaultWorkerHandle({
          member,
          briefText: options.briefText,
          systemPrompt,
          initialHistory: options.initialHistory,
          initialTask: options.initialTask,
          isRevival: options.isRevival,
        });

    const pendingApprovalCalls = new Set<string>();
    const runtime: ActiveWorkerRuntime = {
      agent: handle.agent,
      cleanup: handle.cleanup,
      pendingApprovalCalls,
    };
    this.activeWorkers.set(member.name, runtime);
    this.liveOverlays.set(member.name, {
      state: options.initialTask ? 'working' : 'waiting',
      awaitingApproval: false,
      model: member.model,
    });

    this.wireWorkerEvents(member, runtime);

    if (!this.workerFactory) {
      const context = new ContextState();
      await runWithSwarmIdentity(
        {
          swarmId: this.store.swarmId,
          sessionId: this.store.sessionId,
          memberName: member.name,
          role: member.role,
          agentId: member.agentId,
          color: member.color,
        },
        () => handle.agent.start(context),
      );
    }
  }

  private async createDefaultWorkerHandle(
    request: SwarmWorkerSpawnRequest,
  ): Promise<SwarmWorkerHandle> {
    const { member } = request;
    const approvalHandle = deriveApprovalModeConfig(
      this.config,
      this.config.getApprovalMode(),
    );
    const derived = deriveAgentConfig(
      approvalHandle.config,
      member.workspacePath,
      {
        customIgnoreFiles:
          this.config.getFileFilteringOptions().customIgnoreFiles,
        getPlanFilePath: () => {
          const sessionId = Storage.sanitizePlanSessionId(
            this.config.getSessionId(),
          );
          const scopedId = Storage.sanitizePlanSessionId(member.agentId);
          return path.join(
            this.config.getPlansDir(),
            `${sessionId}-${scopedId}.md`,
          );
        },
      },
    );
    const workerConfig = derived.config;

    await rebuildToolRegistryOnOverride(workerConfig, this.config);

    // Copy the 4 core Swarm tools onto the worker's ToolRegistry (never swarm_plan).
    const parentRegistry = this.config.getToolRegistry();
    const workerRegistry = workerConfig.getToolRegistry();
    for (const toolName of WORKER_SWARM_TOOLS) {
      const existing = parentRegistry.getTool(toolName);
      if (existing && !workerRegistry.getTool(toolName)) {
        workerRegistry.registerTool(existing);
      }
    }

    const runtimeView = member.model
      ? await this.buildModelRuntimeView(member.model)
      : undefined;

    const eventEmitter = new AgentEventEmitter();
    const transcriptCleanup = member.transcriptPath
      ? attachJsonlTranscriptWriter(eventEmitter, member.transcriptPath, {
          agentId: member.agentId,
          sessionId: this.store.sessionId,
          cwd: member.workspacePath,
          version: this.config.getCliVersion?.() || 'unknown',
          gitBranch: getCachedGitBranch(member.workspacePath),
          agentName: member.name,
          agentColor: member.color,
          initialUserPrompt: request.briefText ?? request.initialTask,
          // Never re-append bootstrapHistory when reviving an existing
          // transcript file, or subsequent restarts would duplicate history.
          ...(request.isRevival
            ? {}
            : { bootstrapHistory: request.initialHistory }),
        }).cleanup
      : () => {};

    const core = new AgentCore(
      member.name,
      workerConfig,
      { systemPrompt: request.systemPrompt },
      { model: member.model },
      {},
      {
        tools: ['*'],
        disallowedTools: [...COORDINATOR_ONLY_SWARM_TOOLS],
      },
      eventEmitter,
      undefined,
      runtimeView,
      request.briefText,
      member.agentId,
    );

    const swarmIdentity = {
      swarmId: this.store.swarmId,
      sessionId: this.store.sessionId,
      memberName: member.name,
      role: member.role,
      agentId: member.agentId,
      color: member.color,
    };

    const agent = new AgentInteractive(
      {
        agentId: member.agentId,
        agentName: member.name,
        initialTask: request.initialTask,
        completeOnIdle: false,
        chatHistory: request.initialHistory,
        runInContext: (fn) => runWithSwarmIdentity(swarmIdentity, fn),
      },
      core,
    );

    const cleanup = () => {
      transcriptCleanup();
      approvalHandle.cleanup();
      void workerRegistry.stop().catch(() => {});
    };

    return { agent, cleanup };
  }

  private wireWorkerEvents(
    member: SwarmMemberRecord,
    runtime: ActiveWorkerRuntime,
  ): void {
    const { agent, pendingApprovalCalls } = runtime;
    const emitter = agent.getEventEmitter();

    // Turn-end DeferPark / CheckStop hook.
    agent.setOnTurnSettled(async (info) => {
      const verdict = await this.wakeEngine.checkStop(member.name, info);
      if (verdict.action === 'defer_park') {
        return verdict.followUpMessage;
      }
      return null;
    });

    emitter.on(AgentEventType.TOOL_CALL, (event: AgentToolCallEvent) => {
      const overlay = this.liveOverlays.get(member.name) ?? {
        state: 'working' as SwarmMemberState,
      };
      overlay.activity = event.description || `Running ${event.name}`;
      this.liveOverlays.set(member.name, overlay);
      // Ephemeral live activity: emit lightweight invalidation without writing disk.
      void this.emitUpdatedFromCurrentRoster('member');
    });

    emitter.on(AgentEventType.TOOL_RESULT, () => {
      const overlay = this.liveOverlays.get(member.name);
      if (overlay) {
        delete overlay.activity;
      }
    });

    // Per-session tool approval forwarding (never a global singleton).
    emitter.on(
      AgentEventType.TOOL_WAITING_APPROVAL,
      (event: AgentApprovalRequestEvent) => {
        pendingApprovalCalls.add(event.callId);
        const overlay = this.liveOverlays.get(member.name) ?? {
          state: 'working' as SwarmMemberState,
        };
        overlay.awaitingApproval = true;
        overlay.activity = `Awaiting approval: ${event.name}`;
        this.liveOverlays.set(member.name, overlay);

        const wrappedRespond = async (
          outcome: ToolConfirmationOutcome,
          payload?: ToolConfirmationPayload,
        ) => {
          pendingApprovalCalls.delete(event.callId);
          if (pendingApprovalCalls.size === 0) {
            const ov = this.liveOverlays.get(member.name);
            if (ov) {
              ov.awaitingApproval = false;
              delete ov.activity;
            }
            void this.emitUpdatedFromCurrentRoster('approval');
          }
          await event.respond(outcome, payload);
        };

        this.events.emit(SwarmEventType.SWARM_APPROVAL_REQUEST, {
          swarmId: this.store.swarmId,
          sessionId: this.store.sessionId,
          memberName: member.name,
          memberColor: member.color,
          agentId: member.agentId,
          callId: event.callId,
          toolName: event.name,
          toolInput: event.args,
          confirmationDetails: event.confirmationDetails,
          respond: wrappedRespond,
          timestamp: event.timestamp,
        });
        void this.emitUpdatedFromCurrentRoster('approval');
      },
    );

    emitter.on(AgentEventType.TOOL_APPROVAL_RESOLVED, (event) => {
      pendingApprovalCalls.delete(event.callId);
      if (pendingApprovalCalls.size === 0) {
        const ov = this.liveOverlays.get(member.name);
        if (ov && ov.awaitingApproval) {
          ov.awaitingApproval = false;
          delete ov.activity;
          void this.emitUpdatedFromCurrentRoster('approval');
        }
      }
    });

    emitter.on(AgentEventType.STATUS_CHANGE, (event) => {
      if (this.disposed || this.activeWorkers.get(member.name) !== runtime) {
        return;
      }

      let mapped: SwarmMemberState | null = null;
      if (event.newStatus === AgentStatus.RUNNING) {
        mapped = 'working';
      } else if (event.newStatus === AgentStatus.IDLE) {
        mapped = 'waiting';
      } else if (
        event.newStatus === AgentStatus.FAILED ||
        event.newStatus === AgentStatus.CANCELLED ||
        event.newStatus === AgentStatus.COMPLETED
      ) {
        mapped = 'stopped';
      }

      if (!mapped) return;
      void this.transitionWorkerState(member.name, mapped);
      if (mapped === 'stopped') {
        // A terminal agent runs no further round and rejects switchModel; drop
        // it so the next wake or switch revives from the transcript instead.
        this.activeWorkers.delete(member.name);
        agent.setOnTurnSettled(null);
        runtime.cleanup();
      }
    });
  }

  private async transitionWorkerState(
    memberName: string,
    nextState: SwarmMemberState,
  ): Promise<void> {
    if (this.disposed) return;

    const prevOverlay = this.liveOverlays.get(memberName);
    const prevState = prevOverlay?.state;
    if (prevState === nextState) return;

    this.liveOverlays.set(memberName, {
      ...prevOverlay,
      state: nextState,
      ...(nextState !== 'working' ? { activity: undefined } : {}),
    });

    let persistedPrevious: SwarmMemberState = prevState ?? 'working';
    const { roster } = await this.store.mutateRoster((r) => {
      const rec = r.members[memberName];
      if (!rec || rec.state === 'killed') return;
      persistedPrevious = rec.state;
      rec.state = nextState;
      if (nextState !== 'working') {
        delete rec.activity;
      }
    });

    const updatedRec = roster.members[memberName];
    if (!updatedRec || updatedRec.state === 'killed') return;

    this.events.emit(SwarmEventType.SWARM_MEMBER_STATE_CHANGE, {
      swarmId: this.store.swarmId,
      sessionId: this.store.sessionId,
      memberName,
      previousState: persistedPrevious,
      newState: nextState,
      ts: this.now(),
    });
    this.emitUpdated(roster.head, roster.revision, 'member');

    // Close the async race window between turn-end checkStop and IDLE settling:
    // if a qualifying @mention arrived while effectiveState was still 'working',
    // wake the worker now without touching lastBoardActivityAt.
    if (nextState === 'waiting') {
      await this.wakeEngine.flushMemberOnIdle(memberName);
    }
  }

  private async wakeOrReviveWorker(
    memberName: string,
    wakePrompt: string,
  ): Promise<void> {
    if (this.disposed) return;

    const roster = await this.store.readRoster();
    const member = roster.members[memberName];
    if (!member || member.state === 'killed') return;

    const active = this.activeWorkers.get(memberName);
    if (active) {
      await this.transitionWorkerState(memberName, 'working');
      active.agent.enqueueMessage(wakePrompt);
      return;
    }

    // Cold-restart revival from persisted transcript.
    let history: Content[] = [];
    let revivalWarning: string | undefined;
    if (member.transcriptPath) {
      const recovered = await readSwarmTranscriptHistory(member.transcriptPath);
      history = recovered.history;
      if (!recovered.found || recovered.warning) {
        revivalWarning = recovered.warning;
      }
    } else {
      revivalWarning = `Worker @${member.name} has no recorded transcriptPath; reviving without prior conversation history.`;
    }

    if (revivalWarning) {
      debugLogger.warn(revivalWarning);
      const warningPost = await this.store.appendPost({
        agent: SWARM_COORDINATOR_NAME,
        text: `[Revival warning for @${member.name}] ${revivalWarning}`,
        kind: 'system',
        ts: this.now(),
      });
      this.events.emit(SwarmEventType.SWARM_BOARD_MESSAGE, {
        swarmId: this.store.swarmId,
        sessionId: this.store.sessionId,
        message: warningPost.message,
      });
    }

    await this.transitionWorkerState(memberName, 'working');
    await this.launchWorker(member, {
      initialHistory: history.length > 0 ? history : undefined,
      initialTask: wakePrompt,
      isRevival: true,
    });
  }

  private async resolveForkHistory(forkTarget: string): Promise<Content[]> {
    const target = forkTarget.trim();
    if (target === SWARM_COORDINATOR_NAME) {
      const client =
        this.config.getLlmClient?.() ?? this.config.getGeminiClient?.();
      if (client && typeof client.getHistory === 'function') {
        return client.getHistory();
      }
      return [];
    }

    const roster = await this.store.readRoster();
    const member = roster.members[target];
    if (!member) {
      throw new Error(
        `Cannot fork from unknown member "${target}". Pass "coordinator" or an existing roster member.`,
      );
    }

    const active = this.activeWorkers.get(target);
    if (active) {
      return active.agent.getChatHistory();
    }

    if (member.transcriptPath) {
      const recovered = await readSwarmTranscriptHistory(member.transcriptPath);
      return recovered.history;
    }

    return [];
  }

  private resolveSwitchTargets(
    members: Record<string, SwarmMemberRecord>,
    callerName: string,
    rawTarget: string,
    isCoordinator: boolean,
  ): SwarmMemberRecord[] {
    if (rawTarget === 'all') {
      return Object.values(members).filter((m) => {
        if (m.name === SWARM_COORDINATOR_NAME || m.state === 'killed') {
          return false;
        }
        return isCoordinator || m.addedBy === callerName;
      });
    }

    const exact = members[rawTarget];
    if (exact) {
      return [exact];
    }

    // Group prefix `<base>-<k>` matching.
    const prefix = `${rawTarget}-`;
    return Object.values(members).filter(
      (m) =>
        m.name.startsWith(prefix) && /^\d+$/.test(m.name.slice(prefix.length)),
    );
  }

  private async buildModelRuntimeView(
    modelId: string,
  ): Promise<RuntimeContentGeneratorView | undefined> {
    if (!modelId || modelId === this.config.getModel?.()) {
      return undefined;
    }
    const authType = this.config.getContentGeneratorConfig?.()?.authType;
    if (!authType) {
      return undefined;
    }
    try {
      return await createRuntimeContentGeneratorView(
        this.config,
        this.config,
        modelId,
        { authType },
        { requireCachedCredentials: true },
      );
    } catch (err) {
      debugLogger.warn(
        `Could not build dedicated runtime view for model "${modelId}", falling back to config model:`,
        err,
      );
      return undefined;
    }
  }

  private enforcePostRateLimit(): void {
    const now = this.now();
    const windowStart = now - 60_000;
    while (
      this.recentPostTimestamps.length > 0 &&
      this.recentPostTimestamps[0]! < windowStart
    ) {
      this.recentPostTimestamps.shift();
    }
    if (this.recentPostTimestamps.length >= this.postRateLimitPerMinute) {
      throw new Error(
        `Swarm post rate limit exceeded (${this.postRateLimitPerMinute} posts/minute). Slow down or resolve mention loops.`,
      );
    }
    this.recentPostTimestamps.push(now);
  }

  private emitUpdated(
    head: number,
    revision: number,
    reason: SwarmUpdateReason,
  ): void {
    this.events.emit(SwarmEventType.SWARM_UPDATED, {
      swarmId: this.store.swarmId,
      sessionId: this.store.sessionId,
      head,
      revision,
      reason,
      ts: this.now(),
    });
  }

  private async emitUpdatedFromCurrentRoster(
    reason: SwarmUpdateReason,
  ): Promise<void> {
    try {
      const roster = await this.store.readRoster();
      this.emitUpdated(roster.head, roster.revision ?? 0, reason);
    } catch {
      // Best effort during shutdown.
    }
  }

  private assertNotDisposed(): void {
    if (this.disposed) {
      throw new Error('SwarmManager has been disposed.');
    }
  }
}
