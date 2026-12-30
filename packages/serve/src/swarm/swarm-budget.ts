/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ServeSessionStatsStatus } from '@qwen-code/acp-protocol/child/families/context-status.js';
import { SWARM_COORDINATOR_NAME } from './types.js';

export const SWARM_BUDGET_SOFT_THRESHOLD = 0.8;
export const SWARM_BUDGET_HARD_THRESHOLD = 1.0;
export const SWARM_PING_PONG_THRESHOLD = 4;
export const SWARM_MCP_TOOL_PREFIX = 'mcp__swarm__';

export interface SwarmTokenPricing {
  readonly uncachedInputPerMillion: number;
  readonly cachedInputPerMillion: number;
  readonly outputPerMillion: number;
}

export const DEFAULT_SWARM_TOKEN_PRICING: SwarmTokenPricing = {
  uncachedInputPerMillion: 3.0,
  cachedInputPerMillion: 0.3,
  outputPerMillion: 15.0,
};

export interface SwarmBudgetConfig {
  readonly maxTokens?: number;
  readonly maxCostUsd?: number;
  readonly tokenPricing?: SwarmTokenPricing;
}

export interface SwarmMemberUsageSnapshot {
  readonly memberName: string;
  readonly role: string;
  readonly sessionId?: string;
  readonly promptTokens: number;
  readonly cachedTokens: number;
  readonly uncachedPromptTokens: number;
  readonly candidateTokens: number;
  readonly thoughtTokens: number;
  readonly totalTokens: number;
  readonly estimatedCostUsd: number;
  readonly promptCount: number;
  readonly totalToolCalls: number;
  readonly swarmToolCalls: number;
  readonly nonSwarmToolCalls: number;
  readonly updatedAt: number;
}

export interface SwarmBudgetEvaluation {
  readonly utilization: number;
  readonly tokenUtilization?: number;
  readonly costUtilization?: number;
  readonly softWarned: boolean;
  readonly softWarningTriggered: boolean;
  readonly softWarningMessage?: string;
  readonly hardTripped: boolean;
  readonly hardTripTriggered: boolean;
  readonly hardBlockMessage?: string;
}

export interface SwarmBudgetSummary {
  readonly totalTokens: number;
  readonly promptTokens: number;
  readonly cachedTokens: number;
  readonly uncachedPromptTokens: number;
  readonly candidateTokens: number;
  readonly thoughtTokens: number;
  readonly estimatedCostUsd: number;
  readonly cacheHitRate: number;
  readonly coordinatorTokens: number;
  readonly coordinatorShare: number;
  readonly totalToolCalls: number;
  readonly swarmToolCalls: number;
  readonly coordinationToolRatio: number;
  readonly budget?: {
    readonly maxTokens?: number;
    readonly maxCostUsd?: number;
    readonly utilization: number;
    readonly tokenUtilization?: number;
    readonly costUtilization?: number;
    readonly softWarned: boolean;
    readonly hardTripped: boolean;
  };
  readonly members: Record<string, SwarmMemberUsageSnapshot>;
}

export interface SwarmPingPongResult {
  readonly triggered: boolean;
  readonly consecutiveRounds: number;
  readonly pair: readonly [string, string];
  readonly warning?: string;
}

interface PairExchangeState {
  count: number;
  lastSender: string;
  nonSwarmA: number;
  nonSwarmB: number;
}

function nonNegativeFinite(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : 0;
}

function validateBudgetLimit(
  value: number | undefined,
  field: string,
): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error(
      `Invalid Swarm budget "${field}": must be a positive number.`,
    );
  }
  return value;
}

function formatUsd(amount: number): string {
  return `$${amount.toFixed(4)}`;
}

function formatPct(ratio: number): string {
  return `${(ratio * 100).toFixed(1)}%`;
}

/**
 * Aggregates per-member `ServeSessionStatsStatus` metrics into team-wide token,
 * cache, cost, coordination, watchdog progress, and ping-pong chatter signals.
 */
export class SwarmBudgetTracker {
  private readonly maxTokens?: number;
  private readonly maxCostUsd?: number;
  private readonly tokenPricing: SwarmTokenPricing;
  private readonly usageByMember = new Map<string, SwarmMemberUsageSnapshot>();
  private readonly retiredBySession = new Map<
    string,
    SwarmMemberUsageSnapshot
  >();
  private readonly lastWatchdogPromptCounts = new Map<string, number>();
  private readonly pairExchanges = new Map<string, PairExchangeState>();
  private softWarned = false;
  private hardTripped = false;

  constructor(config?: SwarmBudgetConfig) {
    this.maxTokens = validateBudgetLimit(config?.maxTokens, 'maxTokens');
    this.maxCostUsd = validateBudgetLimit(config?.maxCostUsd, 'maxCostUsd');
    this.tokenPricing = {
      uncachedInputPerMillion:
        config?.tokenPricing?.uncachedInputPerMillion ??
        DEFAULT_SWARM_TOKEN_PRICING.uncachedInputPerMillion,
      cachedInputPerMillion:
        config?.tokenPricing?.cachedInputPerMillion ??
        DEFAULT_SWARM_TOKEN_PRICING.cachedInputPerMillion,
      outputPerMillion:
        config?.tokenPricing?.outputPerMillion ??
        DEFAULT_SWARM_TOKEN_PRICING.outputPerMillion,
    };
  }

  getConfig(): SwarmBudgetConfig | undefined {
    if (this.maxTokens === undefined && this.maxCostUsd === undefined) {
      return undefined;
    }
    return {
      ...(this.maxTokens !== undefined ? { maxTokens: this.maxTokens } : {}),
      ...(this.maxCostUsd !== undefined ? { maxCostUsd: this.maxCostUsd } : {}),
    };
  }

  hasBudgetLimit(): boolean {
    return this.maxTokens !== undefined || this.maxCostUsd !== undefined;
  }

  recordMemberStats(
    memberName: string,
    role: string,
    stats: ServeSessionStatsStatus,
  ): SwarmBudgetEvaluation {
    let promptTokens = 0;
    let cachedTokens = 0;
    let uncachedPromptTokens = 0;
    let candidateTokens = 0;
    let thoughtTokens = 0;
    let totalTokens = 0;
    let billedCachedTokens = 0;
    let billedOutputTokens = 0;

    for (const metrics of Object.values(stats.models ?? {})) {
      const tokens = metrics?.tokens;
      if (!tokens) continue;
      const prompt = nonNegativeFinite(tokens.prompt);
      const cached = nonNegativeFinite(tokens.cached);
      const candidates = nonNegativeFinite(tokens.candidates);
      const thoughts = nonNegativeFinite(tokens.thoughts);
      const total = nonNegativeFinite(tokens.total);

      promptTokens += prompt;
      cachedTokens += cached;
      uncachedPromptTokens += Math.max(0, prompt - cached);
      billedCachedTokens += Math.min(cached, prompt);
      candidateTokens += candidates;
      thoughtTokens += thoughts;
      billedOutputTokens += Math.max(candidates, thoughts);
      totalTokens +=
        total > 0 ? total : prompt + Math.max(candidates, thoughts);
    }

    const estimatedCostUsd =
      (uncachedPromptTokens * this.tokenPricing.uncachedInputPerMillion +
        billedCachedTokens * this.tokenPricing.cachedInputPerMillion +
        billedOutputTokens * this.tokenPricing.outputPerMillion) /
      1_000_000;

    let swarmToolCalls = 0;
    for (const [toolName, toolStats] of Object.entries(
      stats.tools?.byName ?? {},
    )) {
      if (toolName.startsWith(SWARM_MCP_TOOL_PREFIX)) {
        swarmToolCalls += nonNegativeFinite(toolStats?.count);
      }
    }
    const rawTotalTools = nonNegativeFinite(stats.tools?.totalCalls);
    const totalToolCalls = Math.max(rawTotalTools, swarmToolCalls);
    const nonSwarmToolCalls = Math.max(0, totalToolCalls - swarmToolCalls);

    const previous = this.usageByMember.get(memberName);
    if (
      previous &&
      previous.sessionId &&
      stats.sessionId &&
      previous.sessionId !== stats.sessionId
    ) {
      this.retiredBySession.set(
        `${previous.memberName}\0${previous.sessionId}`,
        previous,
      );
      this.lastWatchdogPromptCounts.delete(memberName);
    }
    if (stats.sessionId) {
      this.retiredBySession.delete(`${memberName}\0${stats.sessionId}`);
    }

    this.usageByMember.set(memberName, {
      memberName,
      role,
      sessionId: stats.sessionId,
      promptTokens,
      cachedTokens,
      uncachedPromptTokens,
      candidateTokens,
      thoughtTokens,
      totalTokens,
      estimatedCostUsd,
      promptCount: nonNegativeFinite(stats.promptCount),
      totalToolCalls,
      swarmToolCalls,
      nonSwarmToolCalls,
      updatedAt: Date.now(),
    });

    return this.evaluateBudget();
  }

  async refreshFromBridge(
    members: ReadonlyArray<{
      readonly name: string;
      readonly role: string;
      readonly sessionId?: string;
    }>,
    getSessionStatsStatus?: (
      sessionId: string,
    ) => Promise<ServeSessionStatsStatus>,
  ): Promise<SwarmBudgetEvaluation> {
    if (typeof getSessionStatsStatus !== 'function') {
      return this.evaluateBudget();
    }

    const targets = members.filter(
      (
        m,
      ): m is {
        readonly name: string;
        readonly role: string;
        readonly sessionId: string;
      } => typeof m.sessionId === 'string' && m.sessionId.length > 0,
    );
    if (targets.length === 0) {
      return this.evaluateBudget();
    }

    const settled = await Promise.allSettled(
      targets.map(async (member) => ({
        member,
        stats: await getSessionStatsStatus(member.sessionId),
      })),
    );

    let softWarningTriggered = false;
    let softWarningMessage: string | undefined;
    let hardTripTriggered = false;
    let hardBlockMessage: string | undefined;
    let latest = this.evaluateBudget();

    for (const outcome of settled) {
      if (outcome.status !== 'fulfilled' || !outcome.value.stats) continue;
      const evalResult = this.recordMemberStats(
        outcome.value.member.name,
        outcome.value.member.role,
        outcome.value.stats,
      );
      latest = evalResult;
      if (evalResult.softWarningTriggered) {
        softWarningTriggered = true;
        softWarningMessage = evalResult.softWarningMessage;
      }
      if (evalResult.hardTripTriggered) {
        hardTripTriggered = true;
        hardBlockMessage = evalResult.hardBlockMessage;
      }
    }

    return {
      ...latest,
      softWarningTriggered,
      ...(softWarningMessage
        ? { softWarningMessage }
        : latest.softWarningMessage
          ? { softWarningMessage: latest.softWarningMessage }
          : {}),
      hardTripTriggered,
      ...(hardBlockMessage
        ? { hardBlockMessage }
        : latest.hardBlockMessage
          ? { hardBlockMessage: latest.hardBlockMessage }
          : {}),
    };
  }

  evaluateBudget(): SwarmBudgetEvaluation {
    if (!this.hasBudgetLimit()) {
      return {
        utilization: 0,
        softWarned: false,
        softWarningTriggered: false,
        hardTripped: false,
        hardTripTriggered: false,
      };
    }

    const totals = this.aggregateTotals();
    const tokenUtilization =
      this.maxTokens !== undefined
        ? totals.totalTokens / this.maxTokens
        : undefined;
    const costUtilization =
      this.maxCostUsd !== undefined
        ? totals.estimatedCostUsd / this.maxCostUsd
        : undefined;
    const utilization = Math.max(tokenUtilization ?? 0, costUtilization ?? 0);

    let softWarningTriggered = false;
    let softWarningMessage: string | undefined;
    if (utilization >= SWARM_BUDGET_SOFT_THRESHOLD && !this.softWarned) {
      this.softWarned = true;
      softWarningTriggered = true;
      softWarningMessage = this.formatBudgetNotice(
        'soft',
        totals.totalTokens,
        totals.estimatedCostUsd,
        utilization,
      );
    }

    let hardTripTriggered = false;
    if (utilization >= SWARM_BUDGET_HARD_THRESHOLD) {
      if (!this.hardTripped) {
        this.hardTripped = true;
        hardTripTriggered = true;
      }
    }

    const hardBlockMessage = this.hardTripped
      ? this.formatBudgetNotice(
          'hard',
          totals.totalTokens,
          totals.estimatedCostUsd,
          utilization,
        )
      : undefined;

    return {
      utilization,
      ...(tokenUtilization !== undefined ? { tokenUtilization } : {}),
      ...(costUtilization !== undefined ? { costUtilization } : {}),
      softWarned: this.softWarned,
      softWarningTriggered,
      ...(softWarningMessage ? { softWarningMessage } : {}),
      hardTripped: this.hardTripped,
      hardTripTriggered,
      ...(hardBlockMessage ? { hardBlockMessage } : {}),
    };
  }

  canAddWorkers(): { allowed: boolean; reason?: string } {
    const evalResult = this.evaluateBudget();
    if (evalResult.hardTripped) {
      return {
        allowed: false,
        reason:
          evalResult.hardBlockMessage ??
          'Budget exceeded: spawning new Swarm workers is blocked.',
      };
    }
    return { allowed: true };
  }

  peekWatchdogPromptDeltas(
    memberNames?: readonly string[],
  ): Record<string, number> {
    const names = memberNames
      ? [...new Set(memberNames)]
      : [...this.usageByMember.keys()];
    const deltas: Record<string, number> = {};
    for (const name of names) {
      const current = this.usageByMember.get(name)?.promptCount ?? 0;
      const previous = this.lastWatchdogPromptCounts.get(name) ?? 0;
      deltas[name] = Math.max(0, current - previous);
    }
    return deltas;
  }

  consumeWatchdogPromptDeltas(
    memberNames?: readonly string[],
  ): Record<string, number> {
    const names = memberNames
      ? [...new Set(memberNames)]
      : [...this.usageByMember.keys()];
    const deltas: Record<string, number> = {};
    for (const name of names) {
      const current = this.usageByMember.get(name)?.promptCount ?? 0;
      const previous = this.lastWatchdogPromptCounts.get(name) ?? 0;
      deltas[name] = Math.max(0, current - previous);
      this.lastWatchdogPromptCounts.set(name, current);
    }
    return deltas;
  }

  recordPeerExchange(from: string, to: string): SwarmPingPongResult {
    const pair: readonly [string, string] = from < to ? [from, to] : [to, from];
    if (!from || !to || from === to) {
      return { triggered: false, consecutiveRounds: 0, pair };
    }

    const [a, b] = pair;
    const key = `${a}\0${b}`;
    const nonSwarmA = this.usageByMember.get(a)?.nonSwarmToolCalls ?? 0;
    const nonSwarmB = this.usageByMember.get(b)?.nonSwarmToolCalls ?? 0;

    const existing = this.pairExchanges.get(key);
    let state: PairExchangeState;
    if (
      !existing ||
      nonSwarmA > existing.nonSwarmA ||
      nonSwarmB > existing.nonSwarmB
    ) {
      state = {
        count: 1,
        lastSender: from,
        nonSwarmA,
        nonSwarmB,
      };
      this.pairExchanges.set(key, state);
    } else if (existing.lastSender !== from) {
      existing.count += 1;
      existing.lastSender = from;
      existing.nonSwarmA = nonSwarmA;
      existing.nonSwarmB = nonSwarmB;
      state = existing;
    } else {
      state = existing;
    }

    const triggered = state.count >= SWARM_PING_PONG_THRESHOLD;
    const warning = triggered
      ? `Ping-pong chatter detected between @${a} and @${b} (${state.count} consecutive Swarm-only rounds with 0 non-Swarm tool progress). Execute concrete work or escalate to @${SWARM_COORDINATOR_NAME}.`
      : undefined;

    return {
      triggered,
      consecutiveRounds: state.count,
      pair,
      ...(warning ? { warning } : {}),
    };
  }

  getSummary(): SwarmBudgetSummary {
    const totals = this.aggregateTotals();
    const cacheHitRate =
      totals.promptTokens > 0
        ? Math.min(1, totals.cachedTokens / totals.promptTokens)
        : 0;
    const coordinatorShare =
      totals.totalTokens > 0
        ? totals.coordinatorTokens / totals.totalTokens
        : 0;
    const coordinationToolRatio =
      totals.totalToolCalls > 0
        ? totals.swarmToolCalls / totals.totalToolCalls
        : 0;

    const members: Record<string, SwarmMemberUsageSnapshot> = {};
    for (const [name, snapshot] of this.usageByMember) {
      members[name] = snapshot;
    }

    const evalResult = this.hasBudgetLimit()
      ? this.evaluateBudget()
      : undefined;

    return {
      totalTokens: totals.totalTokens,
      promptTokens: totals.promptTokens,
      cachedTokens: totals.cachedTokens,
      uncachedPromptTokens: totals.uncachedPromptTokens,
      candidateTokens: totals.candidateTokens,
      thoughtTokens: totals.thoughtTokens,
      estimatedCostUsd: totals.estimatedCostUsd,
      cacheHitRate,
      coordinatorTokens: totals.coordinatorTokens,
      coordinatorShare,
      totalToolCalls: totals.totalToolCalls,
      swarmToolCalls: totals.swarmToolCalls,
      coordinationToolRatio,
      ...(evalResult
        ? {
            budget: {
              ...(this.maxTokens !== undefined
                ? { maxTokens: this.maxTokens }
                : {}),
              ...(this.maxCostUsd !== undefined
                ? { maxCostUsd: this.maxCostUsd }
                : {}),
              utilization: evalResult.utilization,
              ...(evalResult.tokenUtilization !== undefined
                ? { tokenUtilization: evalResult.tokenUtilization }
                : {}),
              ...(evalResult.costUtilization !== undefined
                ? { costUtilization: evalResult.costUtilization }
                : {}),
              softWarned: evalResult.softWarned,
              hardTripped: evalResult.hardTripped,
            },
          }
        : {}),
      members,
    };
  }

  formatKpiLines(): string[] {
    const summary = this.getSummary();
    const lines: string[] = [
      `Team KPIs: totalTokens=${summary.totalTokens} (uncachedPrompt=${summary.uncachedPromptTokens}), estCost=${formatUsd(summary.estimatedCostUsd)}, cacheHitRate=${formatPct(summary.cacheHitRate)}, coordinatorShare=${formatPct(summary.coordinatorShare)}, coordinationToolRatio=${formatPct(summary.coordinationToolRatio)} (${summary.swarmToolCalls}/${summary.totalToolCalls})`,
    ];
    if (summary.budget) {
      const limits: string[] = [];
      if (summary.budget.maxTokens !== undefined) {
        limits.push(`maxTokens=${summary.budget.maxTokens}`);
      }
      if (summary.budget.maxCostUsd !== undefined) {
        limits.push(`maxCostUsd=${formatUsd(summary.budget.maxCostUsd)}`);
      }
      const status = summary.budget.hardTripped
        ? 'HARD_BLOCKED'
        : summary.budget.softWarned
          ? 'SOFT_WARNED'
          : 'OK';
      lines.push(
        `Budget: ${formatPct(summary.budget.utilization)} (${limits.join(', ')}) [${status}]`,
      );
    }
    return lines;
  }

  private aggregateTotals() {
    let promptTokens = 0;
    let cachedTokens = 0;
    let uncachedPromptTokens = 0;
    let candidateTokens = 0;
    let thoughtTokens = 0;
    let totalTokens = 0;
    let estimatedCostUsd = 0;
    let coordinatorTokens = 0;
    let totalToolCalls = 0;
    let swarmToolCalls = 0;

    const allSnapshots = [
      ...this.retiredBySession.values(),
      ...this.usageByMember.values(),
    ];
    for (const snapshot of allSnapshots) {
      promptTokens += snapshot.promptTokens;
      cachedTokens += snapshot.cachedTokens;
      uncachedPromptTokens += snapshot.uncachedPromptTokens;
      candidateTokens += snapshot.candidateTokens;
      thoughtTokens += snapshot.thoughtTokens;
      totalTokens += snapshot.totalTokens;
      estimatedCostUsd += snapshot.estimatedCostUsd;
      if (
        snapshot.role === 'coordinator' ||
        snapshot.memberName === SWARM_COORDINATOR_NAME
      ) {
        coordinatorTokens += snapshot.totalTokens;
      }
      totalToolCalls += snapshot.totalToolCalls;
      swarmToolCalls += snapshot.swarmToolCalls;
    }

    return {
      promptTokens,
      cachedTokens,
      uncachedPromptTokens,
      candidateTokens,
      thoughtTokens,
      totalTokens,
      estimatedCostUsd,
      coordinatorTokens,
      totalToolCalls,
      swarmToolCalls,
    };
  }

  private formatBudgetNotice(
    level: 'soft' | 'hard',
    totalTokens: number,
    estimatedCostUsd: number,
    utilization: number,
  ): string {
    const details: string[] = [];
    if (this.maxTokens !== undefined) {
      details.push(`tokens ${totalTokens}/${this.maxTokens}`);
    }
    if (this.maxCostUsd !== undefined) {
      details.push(
        `cost ${formatUsd(estimatedCostUsd)}/${formatUsd(this.maxCostUsd)}`,
      );
    }
    const pct = formatPct(utilization);
    if (level === 'soft') {
      return `Swarm budget soft warning (${pct} used: ${details.join(', ')}). Converge remaining work and avoid spawning unnecessary workers.`;
    }
    return `Budget exceeded (${pct} used: ${details.join(', ')}). Spawning new Swarm workers is blocked; wrap up existing work.`;
  }
}
