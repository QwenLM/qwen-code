/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import {
  createContext,
  useCallback,
  useContext,
  useState,
  useMemo,
  useEffect,
} from 'react';

import type {
  GenerationMetrics,
  SessionMetrics,
  ModelMetrics,
  ModelMetricsCore,
  ToolCallStats,
  SkillCallStats,
  SkillMetrics,
} from '@qwen-code/qwen-code-core';
import { uiTelemetryService } from '@qwen-code/qwen-code-core/telemetry/uiTelemetry.js';

const EMPTY_SKILL_METRICS: SkillMetrics = {
  totalCalls: 0,
  totalSuccess: 0,
  totalFail: 0,
  byName: {},
};

export enum ToolCallDecision {
  ACCEPT = 'accept',
  REJECT = 'reject',
  MODIFY = 'modify',
  AUTO_ACCEPT = 'auto_accept',
}

function areModelMetricsCoreEqual(
  a: ModelMetricsCore,
  b: ModelMetricsCore,
): boolean {
  if (
    a.api.totalRequests !== b.api.totalRequests ||
    a.api.totalErrors !== b.api.totalErrors ||
    a.api.totalLatencyMs !== b.api.totalLatencyMs
  ) {
    return false;
  }
  if (
    a.tokens.prompt !== b.tokens.prompt ||
    a.tokens.candidates !== b.tokens.candidates ||
    a.tokens.total !== b.tokens.total ||
    a.tokens.cached !== b.tokens.cached ||
    a.tokens.thoughts !== b.tokens.thoughts
  ) {
    return false;
  }
  return true;
}

function areModelMetricsEqual(a: ModelMetrics, b: ModelMetrics): boolean {
  if (!areModelMetricsCoreEqual(a, b)) return false;

  const aKeys = Object.keys(a.bySource);
  const bKeys = Object.keys(b.bySource);
  if (aKeys.length !== bKeys.length) return false;

  for (const key of aKeys) {
    const aSource = a.bySource[key];
    const bSource = b.bySource[key];
    if (!bSource || !areModelMetricsCoreEqual(aSource, bSource)) {
      return false;
    }
  }
  return true;
}

function areToolCallStatsEqual(a: ToolCallStats, b: ToolCallStats): boolean {
  if (
    a.count !== b.count ||
    a.success !== b.success ||
    a.fail !== b.fail ||
    a.durationMs !== b.durationMs
  ) {
    return false;
  }
  if (
    a.decisions[ToolCallDecision.ACCEPT] !==
      b.decisions[ToolCallDecision.ACCEPT] ||
    a.decisions[ToolCallDecision.REJECT] !==
      b.decisions[ToolCallDecision.REJECT] ||
    a.decisions[ToolCallDecision.MODIFY] !==
      b.decisions[ToolCallDecision.MODIFY] ||
    a.decisions[ToolCallDecision.AUTO_ACCEPT] !==
      b.decisions[ToolCallDecision.AUTO_ACCEPT]
  ) {
    return false;
  }
  return true;
}

function areSkillCallStatsEqual(a: SkillCallStats, b: SkillCallStats): boolean {
  return a.count === b.count && a.success === b.success && a.fail === b.fail;
}

function areSkillMetricsEqual(a: SkillMetrics, b: SkillMetrics): boolean {
  if (
    a.totalCalls !== b.totalCalls ||
    a.totalSuccess !== b.totalSuccess ||
    a.totalFail !== b.totalFail
  ) {
    return false;
  }

  const aKeys = Object.keys(a.byName);
  const bKeys = Object.keys(b.byName);
  if (aKeys.length !== bKeys.length) return false;

  for (const key of aKeys) {
    const skillA = a.byName[key];
    const skillB = b.byName[key];
    if (!skillB || !areSkillCallStatsEqual(skillA, skillB)) {
      return false;
    }
  }

  return true;
}

function areGenerationMetricsEqual(
  a: GenerationMetrics | undefined,
  b: GenerationMetrics | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (
    a.timedRequests !== b.timedRequests ||
    a.totalTtftMs !== b.totalTtftMs ||
    a.totalGenerationDurationMs !== b.totalGenerationDurationMs ||
    a.totalThroughputOutputTokens !== b.totalThroughputOutputTokens ||
    a.totalTimedGenerationDurationMs !== b.totalTimedGenerationDurationMs ||
    a.totalOutputSpeedTokens !== b.totalOutputSpeedTokens ||
    a.totalOutputSpeedDurationMs !== b.totalOutputSpeedDurationMs
  ) {
    return false;
  }

  if (a.last === b.last) return true;
  if (!a.last || !b.last) return false;
  return (
    a.last.model === b.last.model &&
    a.last.ttftMs === b.last.ttftMs &&
    a.last.generationDurationMs === b.last.generationDurationMs &&
    a.last.outputTokens === b.last.outputTokens
  );
}

function areMetricsEqual(a: SessionMetrics, b: SessionMetrics): boolean {
  if (a === b) return true;
  if (!a || !b) return false;

  if (!areGenerationMetricsEqual(a.generation, b.generation)) {
    return false;
  }

  // Compare files
  if (
    a.files.totalLinesAdded !== b.files.totalLinesAdded ||
    a.files.totalLinesRemoved !== b.files.totalLinesRemoved
  ) {
    return false;
  }

  // Compare tools
  const toolsA = a.tools;
  const toolsB = b.tools;
  if (
    toolsA.totalCalls !== toolsB.totalCalls ||
    toolsA.totalSuccess !== toolsB.totalSuccess ||
    toolsA.totalFail !== toolsB.totalFail ||
    toolsA.totalDurationMs !== toolsB.totalDurationMs
  ) {
    return false;
  }

  // Compare tool decisions
  if (
    toolsA.totalDecisions[ToolCallDecision.ACCEPT] !==
      toolsB.totalDecisions[ToolCallDecision.ACCEPT] ||
    toolsA.totalDecisions[ToolCallDecision.REJECT] !==
      toolsB.totalDecisions[ToolCallDecision.REJECT] ||
    toolsA.totalDecisions[ToolCallDecision.MODIFY] !==
      toolsB.totalDecisions[ToolCallDecision.MODIFY] ||
    toolsA.totalDecisions[ToolCallDecision.AUTO_ACCEPT] !==
      toolsB.totalDecisions[ToolCallDecision.AUTO_ACCEPT]
  ) {
    return false;
  }

  // Compare tools.byName
  const toolsByNameAKeys = Object.keys(toolsA.byName);
  const toolsByNameBKeys = Object.keys(toolsB.byName);
  if (toolsByNameAKeys.length !== toolsByNameBKeys.length) return false;

  for (const key of toolsByNameAKeys) {
    const toolA = toolsA.byName[key];
    const toolB = toolsB.byName[key];
    if (!toolB || !areToolCallStatsEqual(toolA, toolB)) {
      return false;
    }
  }

  if (
    !areSkillMetricsEqual(
      a.skills ?? EMPTY_SKILL_METRICS,
      b.skills ?? EMPTY_SKILL_METRICS,
    )
  ) {
    return false;
  }

  const billableA = a.billableOutputTokens ?? {};
  const billableB = b.billableOutputTokens ?? {};
  if (Object.keys(billableA).length !== Object.keys(billableB).length) {
    return false;
  }
  for (const [model, costA] of Object.entries(billableA)) {
    const costB = billableB[model];
    if (
      !costB ||
      costA.total !== costB.total ||
      Object.keys(costA.bySource).length !==
        Object.keys(costB.bySource).length ||
      Object.entries(costA.bySource).some(
        ([source, count]) => costB.bySource[source] !== count,
      )
    ) {
      return false;
    }
  }

  // Compare models
  const modelsAKeys = Object.keys(a.models);
  const modelsBKeys = Object.keys(b.models);
  if (modelsAKeys.length !== modelsBKeys.length) return false;

  for (const key of modelsAKeys) {
    if (!b.models[key] || !areModelMetricsEqual(a.models[key], b.models[key])) {
      return false;
    }
  }

  return true;
}

export type { SessionMetrics, ModelMetrics, ModelMetricsCore };

export interface SessionStatsState {
  sessionId: string;
  sessionStartTime: Date;
  metrics: SessionMetrics;
  lastPromptTokenCount: number;
  // Monotonic prompt-id mint counter. Advances for every top-level turn that
  // mints a fresh id (user, cron, teammate, notification, goal, retry) so each
  // minted id is unique; the model-availability ledger keys on it. Distinct
  // from userPromptCount, the user-visible statistic (R8-F3 decouple).
  promptCount: number;
  // User-visible "Prompts" statistic (/stats, feedback threshold, tip cadence).
  // Advances for the historical prompt set (user query, cron, teammate), not
  // for background notification/goal/retry mints that still advance promptCount.
  userPromptCount: number;
}

export interface ComputedSessionStats {
  totalApiTime: number;
  totalToolTime: number;
  agentActiveTime: number;
  apiTimePercent: number;
  toolTimePercent: number;
  cacheEfficiency: number;
  totalDecisions: number;
  successRate: number;
  agreementRate: number;
  totalCachedTokens: number;
  totalPromptTokens: number;
  totalLinesAdded: number;
  totalLinesRemoved: number;
}

// Defines the final "value" of our context, including the state
// and the functions to update it.
interface SessionStatsContextValue {
  stats: SessionStatsState;
  startNewSession: (sessionId: string) => void;
  startNewPrompt: () => void;
  recordUserPrompt: () => void;
  getPromptCount: () => number;
  seedPromptCount: (count: number, userPromptCountSeed?: number) => void;
}

function cloneSessionMetrics(metrics: SessionMetrics): SessionMetrics {
  return {
    models: Object.fromEntries(
      Object.entries(metrics.models).map(([name, model]) => [
        name,
        {
          api: { ...model.api },
          tokens: { ...model.tokens },
          bySource: Object.fromEntries(
            Object.entries(model.bySource).map(([source, sourceMetrics]) => [
              source,
              {
                api: { ...sourceMetrics.api },
                tokens: { ...sourceMetrics.tokens },
              },
            ]),
          ),
        },
      ]),
    ),
    ...(metrics.billableOutputTokens
      ? {
          billableOutputTokens: Object.fromEntries(
            Object.entries(metrics.billableOutputTokens).map(
              ([model, cost]) => [
                model,
                { total: cost.total, bySource: { ...cost.bySource } },
              ],
            ),
          ),
        }
      : {}),
    ...(metrics.generation
      ? {
          generation: {
            timedRequests: metrics.generation.timedRequests,
            totalTtftMs: metrics.generation.totalTtftMs,
            totalGenerationDurationMs:
              metrics.generation.totalGenerationDurationMs,
            totalThroughputOutputTokens:
              metrics.generation.totalThroughputOutputTokens,
            totalTimedGenerationDurationMs:
              metrics.generation.totalTimedGenerationDurationMs,
            totalOutputSpeedTokens: metrics.generation.totalOutputSpeedTokens,
            totalOutputSpeedDurationMs:
              metrics.generation.totalOutputSpeedDurationMs,
            ...(metrics.generation.last
              ? { last: { ...metrics.generation.last } }
              : {}),
          },
        }
      : {}),
    tools: {
      totalCalls: metrics.tools.totalCalls,
      totalSuccess: metrics.tools.totalSuccess,
      totalFail: metrics.tools.totalFail,
      totalDurationMs: metrics.tools.totalDurationMs,
      totalDecisions: { ...metrics.tools.totalDecisions },
      byName: Object.fromEntries(
        Object.entries(metrics.tools.byName).map(([name, stats]) => [
          name,
          {
            count: stats.count,
            success: stats.success,
            fail: stats.fail,
            durationMs: stats.durationMs,
            decisions: { ...stats.decisions },
          },
        ]),
      ),
    },
    files: {
      totalLinesAdded: metrics.files.totalLinesAdded,
      totalLinesRemoved: metrics.files.totalLinesRemoved,
    },
    ...(metrics.skills
      ? {
          skills: {
            totalCalls: metrics.skills.totalCalls,
            totalSuccess: metrics.skills.totalSuccess,
            totalFail: metrics.skills.totalFail,
            byName: Object.fromEntries(
              Object.entries(metrics.skills.byName).map(([name, stats]) => [
                name,
                {
                  count: stats.count,
                  success: stats.success,
                  fail: stats.fail,
                },
              ]),
            ),
          },
        }
      : {}),
  };
}

function getMetricsForDisplay(sessionId: string): SessionMetrics {
  return cloneSessionMetrics(
    sessionId
      ? uiTelemetryService.getMetricsForSession(sessionId)
      : uiTelemetryService.getMetrics(),
  );
}

// --- Context Definition ---

const SessionStatsContext = createContext<SessionStatsContextValue | undefined>(
  undefined,
);

const createDefaultStats = (sessionId: string = ''): SessionStatsState => ({
  sessionId,
  sessionStartTime: uiTelemetryService.getSessionStartTime(),
  metrics: getMetricsForDisplay(sessionId),
  lastPromptTokenCount: 0,
  promptCount: 0,
  userPromptCount: 0,
});

// --- Provider Component ---

export const SessionStatsProvider: React.FC<{
  sessionId?: string;
  children: React.ReactNode;
}> = ({ sessionId, children }) => {
  const [stats, setStats] = useState<SessionStatsState>(() =>
    createDefaultStats(sessionId ?? ''),
  );

  useEffect(() => {
    const handleUpdate = (update: {
      metrics: SessionMetrics;
      lastPromptTokenCount: number;
      clockSessionId?: string;
    }) => {
      const { metrics, lastPromptTokenCount, clockSessionId } = update;
      const isClockUpdate = Object.hasOwn(update, 'clockSessionId');
      const eventClock = isClockUpdate
        ? uiTelemetryService.getSessionStartTime()
        : undefined;
      setStats((prevState) => {
        if (clockSessionId && prevState.sessionId !== clockSessionId) {
          return prevState;
        }
        const nextMetrics = prevState.sessionId
          ? getMetricsForDisplay(prevState.sessionId)
          : cloneSessionMetrics(metrics);
        const sessionStartTime = eventClock ?? prevState.sessionStartTime;
        if (
          prevState.sessionStartTime.getTime() === sessionStartTime.getTime() &&
          prevState.lastPromptTokenCount === lastPromptTokenCount &&
          areMetricsEqual(prevState.metrics, nextMetrics)
        ) {
          return prevState;
        }
        return {
          ...prevState,
          sessionStartTime,
          metrics: nextMetrics,
          lastPromptTokenCount,
        };
      });
    };

    uiTelemetryService.on('update', handleUpdate);
    // Set initial state
    handleUpdate({
      metrics: uiTelemetryService.getMetrics(),
      lastPromptTokenCount: uiTelemetryService.getLastPromptTokenCount(),
      clockSessionId: undefined,
    });

    return () => {
      uiTelemetryService.off('update', handleUpdate);
    };
  }, []);

  const startNewSession = useCallback((sessionId: string) => {
    setStats(() => ({
      ...createDefaultStats(sessionId),
      lastPromptTokenCount: uiTelemetryService.getLastPromptTokenCount(),
    }));
  }, []);

  const startNewPrompt = useCallback(() => {
    setStats((prevState) => ({
      ...prevState,
      promptCount: prevState.promptCount + 1,
    }));
  }, []);

  const recordUserPrompt = useCallback(() => {
    setStats((prevState) => ({
      ...prevState,
      userPromptCount: prevState.userPromptCount + 1,
    }));
  }, []);

  const getPromptCount = useCallback(
    () => stats.promptCount,
    [stats.promptCount],
  );

  const seedPromptCount = useCallback(
    (count: number, userPromptCountSeed?: number) => {
      setStats((prevState) => ({
        ...prevState,
        promptCount: Math.max(prevState.promptCount, count),
        // The visible Prompts statistic resumes from the user-turn count, not
        // the mint counter seed (which background mints can push higher).
        userPromptCount: Math.max(
          prevState.userPromptCount,
          userPromptCountSeed ?? count,
        ),
      }));
    },
    [],
  );

  const value = useMemo(
    () => ({
      stats,
      startNewSession,
      startNewPrompt,
      recordUserPrompt,
      getPromptCount,
      seedPromptCount,
    }),
    [
      stats,
      startNewSession,
      startNewPrompt,
      recordUserPrompt,
      getPromptCount,
      seedPromptCount,
    ],
  );

  return (
    <SessionStatsContext.Provider value={value}>
      {children}
    </SessionStatsContext.Provider>
  );
};

// --- Consumer Hook ---

export const useSessionStats = () => {
  const context = useContext(SessionStatsContext);
  if (context === undefined) {
    throw new Error(
      'useSessionStats must be used within a SessionStatsProvider',
    );
  }
  return context;
};
