/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Auto mode's classifier, process-wide.
 *
 * The product owns one instance (commercial entries subclass it); every session
 * borrows it and owns its request judges. What differs per session — transcript,
 * user rules and judges — arrives with each `classify` call; what
 * differs per agent inside a session — the denial streak — lives on that
 * agent's view. Everything else the classifier caches (refusal list,
 * dangerous-rule stash, exit flag) is keyed by session id, so two sessions in
 * one process neither judge with the other's rules nor trip the other's
 * breaker.
 */

import {
  buildClassifierSystemPrompt,
  createClassifierSnapshot,
  type AutoModeClassifierResult,
  type AutoModeClassifierTelemetry,
  type AutoModeUserConfig,
  type ClassifierMessage,
  type ClassifierRuntime,
  type ClassifierToolLookup,
} from './classifier.js';
import { ClassifierConversation } from './classifier-conversation.js';
import { AutoClassifierView } from './auto-classifier-view.js';
export { AutoClassifierView } from './auto-classifier-view.js';
import {
  createAutoModeDenialLog,
  type AutoModeDenial,
  type AutoModeDenialLog,
} from './denials.js';
import {
  createDangerousRuleStash,
  restoreDangerousAllowRules,
  stripDangerousAllowRules,
  type DangerousRuleStash,
} from './dangerous-rules.js';
import {
  ClassifierAbortedError,
  type ClassifierObservation,
  type HybridSelectionReason,
} from './classifier-observation.js';
import type { JevAutoModeClassifierResult } from './jev-classifier.js';
import { SHELL_TOOL_NAME } from '../../../tools/tool-names.js';

import {
  readAutoJudgmentSettings,
  type AutoJudgmentSettings,
} from './jev-settings.js';
import type { Judge } from '../../../judgment/types.js';
import { TypeSafeJudge } from '../../../judgment/typesafe.js';
import { customProviderRequest } from '../../../provider/custom/request.js';
import { createClassifierInvoke } from './classifier-llm.js';
import {
  LlmAutoJudge,
  JevAutoJudge,
  type AutoSessionJudges,
} from './auto-judge.js';
import type { Config } from '../../../config/config.js';
import type { PermissionRules } from '../../manager/decision/index.js';
import type { Message } from '../../../protocol/transcript/message.js';

function jevFallbackOutcome(
  verdict: JevAutoModeClassifierResult,
): NonNullable<AutoModeClassifierTelemetry['fallbackReason']> {
  if (verdict.outcome === 'block') return 'jev_block';
  if (verdict.outcome === 'parse_error') return 'invalid';
  if (
    verdict.outcome === 'timeout' ||
    verdict.outcome === 'input_too_long' ||
    verdict.outcome === 'budget_overflow' ||
    verdict.outcome === 'unsupported_context' ||
    verdict.outcome === 'config_unavailable'
  )
    return verdict.outcome;
  if (verdict.errorKind === 'auth') return 'auth_error';
  if (verdict.errorKind === 'http') return 'http_error';
  if (verdict.errorKind === 'network') return 'network_error';
  if (verdict.errorKind === 'judge_init') return 'init_error';
  return 'jev-unavailable';
}

/** 主会话的 auto 视图 key；子 agent 用 agentId。 */
export const SESSION_AUTO_KEY = '';

/** 会话交给分类器的一切：调用入口、输入、规则来源与用户指令。 */
export interface AutoClassifierSession {
  readonly getSessionId: () => string;
  readonly judges?: AutoSessionJudges;
  readonly getMessages: () => readonly Message[];
  readonly getToolLookup: () => ClassifierToolLookup;
  readonly getUserConfig?: () => AutoModeUserConfig | undefined;
  readonly getUserInstructions?: () => string | undefined;
}

/** 主会话对话和工具表，由宿主提供实时读取。 */
export interface SessionClassifierInputs {
  getMessages(): readonly Message[];
  getToolLookup(): ClassifierToolLookup;
}

export class AutoClassifier {
  // ── Per-session state ───────────────────────────────────────────────────
  private readonly views = new Map<string, AutoClassifierView>();
  private readonly denialLogs = new Map<string, AutoModeDenialLog>();
  private readonly dangerousRules = new Map<string, DangerousRuleStash>();
  private readonly exitAttachments = new Set<string>();

  // ── Shared settings and shadow bookkeeping ─────────────────────────────
  private jevSettings?: AutoJudgmentSettings;

  // ── Product hooks ───────────────────────────────────────────────────────

  /** 用户级 auto 判定设置；商业版提供默认 JEV 后端。 */
  protected readJevSettings(): AutoJudgmentSettings {
    return readAutoJudgmentSettings();
  }

  /** 商业版按发布开关启用 JEV；开源版始终使用配置文件。 */
  protected isJevEnabled(): boolean {
    return true;
  }

  protected readHybridGate(): {
    enabled: boolean;
    reason: HybridSelectionReason;
    model?: string;
  } {
    return {
      enabled: this.getJevSettings().classifier === 'jev',
      reason: 'user_config',
    };
  }

  createSessionJudges(config: Config): AutoSessionJudges {
    return {
      llm: new LlmAutoJudge(createClassifierInvoke(config)),
      jev: new JevAutoJudge({
        createJudge: async () => {
          const settings = this.getJevSettings().judgment;
          if (settings?.backend === 'typesafe') {
            return new TypeSafeJudge(settings, customProviderRequest);
          }
          return undefined;
        },
        getSessionId: () => config.getSessionId(),
        getWorkspace: () => config.getTargetDir(),
        getQuestionMode: () => this.getJevSettings().jevQuestionMode,
      }),
    };
  }

  /** Shadow 对比的上报与开关；由产品覆写。 */

  // ── Views ───────────────────────────────────────────────────────────────

  getView(sessionId: string, agentId: string): AutoClassifierView {
    const key = `${sessionId}\u0000${agentId}`;
    let view = this.views.get(key);
    if (!view) {
      view = new AutoClassifierView(this);
      this.views.set(key, view);
    }
    return view;
  }

  releaseView(sessionId: string, agentId: string): void {
    this.views.delete(`${sessionId}\u0000${agentId}`);
  }

  disposeSession(sessionId: string): void {
    const prefix = `${sessionId}\u0000`;
    for (const key of [...this.views.keys()]) {
      if (key.startsWith(prefix)) this.views.delete(key);
    }
    this.denialLogs.delete(sessionId);
    this.dangerousRules.delete(sessionId);
    this.exitAttachments.delete(sessionId);
  }

  // ── Settings and availability ──────────────────────────────────────────

  getJevSettings(): AutoJudgmentSettings {
    return (this.jevSettings ??= this.readJevSettings());
  }

  isJevModeEnabled(): boolean {
    return this.isJevEnabled();
  }

  async getJudge(session: AutoClassifierSession): Promise<Judge | undefined> {
    return session.judges?.jev?.getJudge();
  }

  isAvailable(session: AutoClassifierSession | undefined): boolean {
    if (!session) return false;
    if (session.judges?.llm) return true;
    const settings = this.getJevSettings();
    return (
      settings.classifier === 'jev' &&
      settings.judgment !== undefined &&
      Boolean(session.judges?.jev) &&
      this.isJevEnabled()
    );
  }

  /** The classifier's system prompt, with the user's rules folded in. */
  buildSystemPrompt(userConfig?: AutoModeUserConfig): string {
    return buildClassifierSystemPrompt(userConfig);
  }

  // ── Classification ──────────────────────────────────────────────────────

  async classify(
    session: AutoClassifierSession,
    messages: ClassifierMessage[],
    toolName: string,
    input: unknown,
    toolLookup: ClassifierToolLookup,
    signal: AbortSignal,
    conversation = new ClassifierConversation(),
  ): Promise<AutoModeClassifierResult & AutoModeClassifierTelemetry> {
    const started = performance.now();
    signal.throwIfAborted();
    const snapshot = createClassifierSnapshot(
      this.runtime(session),
      messages,
      toolName,
      input,
      toolLookup,
    );
    const { llm, jev } = session.judges ?? {};
    const settings = this.getJevSettings();
    const gate =
      settings.classifier === 'llm'
        ? { enabled: false, reason: 'explicit_llm' as const }
        : this.readHybridGate();
    const observation: ClassifierObservation = {
      v: 1,
      arm: 'llm',
      selection_reason: gate.reason,
      outcome: 'unavailable',
      duration_ms: 0,
      stages: [],
    };
    let route: AutoModeClassifierTelemetry['route'] | undefined;
    let fallbackReason:
      | AutoModeClassifierTelemetry['fallbackReason']
      | undefined;
    const ensureActive = (
      aborted = false,
      cause: unknown = signal.aborted ? signal.reason : undefined,
    ) => {
      if (signal.aborted || aborted) {
        observation.outcome = 'aborted';
        observation.duration_ms = Math.max(0, performance.now() - started);
        throw new ClassifierAbortedError(observation, {
          route,
          fallbackReason,
          cause,
        });
      }
    };
    const finish = (
      result: AutoModeClassifierResult &
        Omit<AutoModeClassifierTelemetry, 'outcome'>,
    ) => {
      ensureActive(result.aborted);
      observation.outcome = result.aborted
        ? 'aborted'
        : result.transcriptTooLong
          ? 'input_too_long'
          : result.parsingError
            ? 'invalid'
            : result.unavailable
              ? 'unavailable'
              : result.shouldBlock
                ? 'block'
                : 'allow';
      observation.duration_ms = Math.max(0, performance.now() - started);
      return {
        ...result,
        durationMs: observation.duration_ms,
        outcome: observation.outcome,
        observation,
      };
    };
    const invokeLlm = async (startStage: 'fast' | 'thinking') => {
      ensureActive();
      const result = llm
        ? await llm.judge(snapshot, signal, false, conversation, startStage)
        : {
            shouldBlock: true,
            unavailable: true,
            reason: 'Classifier invoke function not configured',
            model: 'none',
          };
      observation.stages.push(...(result.modelStages ?? []));
      ensureActive(result.aborted);
      return result;
    };

    try {
      if (toolName === SHELL_TOOL_NAME) {
        if (!gate.enabled) {
          route = 'llm';
          return finish({ ...(await invokeLlm('fast')), route });
        }
        observation.arm = 'jev_hybrid';
        route = 'jev_hybrid';
        ensureActive();
        const verdict: JevAutoModeClassifierResult =
          settings.judgment && jev
            ? await jev.judgeHybrid(
                snapshot,
                signal,
                gate.model ?? settings.hybridModel ?? settings.judgment.model,
                settings.jevBudget,
              )
            : {
                shouldBlock: true,
                unavailable: true,
                outcome: 'config_unavailable',
                reason: 'Jev configuration unavailable',
                model: 'jev',
              };
        observation.context = verdict.context;
        observation.stages.push(
          ...(verdict.modelStages ??
            (verdict.aborted || signal.aborted
              ? []
              : [
                  {
                    stage: 'jev' as const,
                    outcome: 'config_unavailable' as const,
                    request_count: 0,
                    request_ids: [],
                    duration_ms: 0,
                    usage_by_model: [],
                    usage_state: 'not_called' as const,
                  },
                ])),
        );
        ensureActive(verdict.aborted);
        if (verdict.outcome === 'allow' && !verdict.unavailable) {
          return finish({ ...verdict, route: 'jev_hybrid' });
        }
        fallbackReason = jevFallbackOutcome(verdict);
        route = 'jev_hybrid_llm';
        const thinking = await invokeLlm('thinking');
        const result =
          verdict.outcome === 'block' &&
          !verdict.unavailable &&
          thinking.unavailable &&
          !thinking.transcriptTooLong
            ? {
                ...verdict,
                reason: 'Thinking unavailable — retaining Jev block',
              }
            : thinking;
        return finish({ ...result, route: 'jev_hybrid_llm', fallbackReason });
      }

      if (
        settings.classifier === 'jev' &&
        this.isJevEnabled() &&
        settings.judgment &&
        jev
      ) {
        observation.arm = 'jev_legacy';
        route = 'jev';
        ensureActive();
        const verdict = await jev.judge(snapshot, signal);
        observation.stages.push(...(verdict.modelStages ?? []));
        ensureActive(verdict.aborted);
        if (!verdict.unavailable || verdict.aborted || !llm) {
          return finish({ ...verdict, route: 'jev' });
        }
        route = 'jev_fallback_llm';
        fallbackReason = verdict.transcriptTooLong
          ? 'jev-input-too-long'
          : 'jev-unavailable';
        return finish({
          ...(await invokeLlm('fast')),
          route,
          fallbackReason,
        });
      }
      route = 'llm';
      return finish({ ...(await invokeLlm('fast')), route });
    } catch (error) {
      if (error instanceof ClassifierAbortedError) throw error;
      ensureActive(
        error instanceof Error && error.name === 'AbortError',
        error,
      );
      throw error;
    }
  }

  private runtime(session: AutoClassifierSession): ClassifierRuntime {
    return {
      invokeFn: null,
      userConfig: session.getUserConfig?.(),
      userInstructions: session.getUserInstructions?.(),
    };
  }

  async dispose(): Promise<void> {}

  // ── Mode transition ─────────────────────────────────────────────────────

  setNeedsExitAttachment(sessionId: string, needed: boolean): void {
    if (needed) this.exitAttachments.add(sessionId);
    else this.exitAttachments.delete(sessionId);
  }

  /** One-shot: a second call returns false unless the session leaves Auto again. */
  consumeNeedsExitAttachment(sessionId: string): boolean {
    return this.exitAttachments.delete(sessionId);
  }

  // ── Denial counters and refusals ────────────────────────────────────────

  resetDenialTrackers(sessionId: string): void {
    const prefix = `${sessionId}\u0000`;
    for (const [key, view] of this.views) {
      if (key.startsWith(prefix)) view.resetTracker();
    }
  }

  recordDenial(sessionId: string, denial: AutoModeDenial): void {
    let log = this.denialLogs.get(sessionId);
    if (!log) {
      log = createAutoModeDenialLog();
      this.denialLogs.set(sessionId, log);
    }
    log.record(denial);
  }

  getDenials(sessionId: string): readonly AutoModeDenial[] {
    return this.denialLogs.get(sessionId)?.getAll() ?? [];
  }

  clearDenials(sessionId: string): void {
    this.denialLogs.get(sessionId)?.clear();
  }

  // ── Dangerous allow rules ───────────────────────────────────────────────

  stripDangerousAllowRules(
    sessionId: string,
    rules: PermissionRules,
  ): PermissionRules {
    return stripDangerousAllowRules(this.dangerousRuleStash(sessionId), rules);
  }

  restoreDangerousAllowRules(
    sessionId: string,
    rules: PermissionRules,
  ): PermissionRules {
    return restoreDangerousAllowRules(
      this.dangerousRuleStash(sessionId),
      rules,
    );
  }

  private dangerousRuleStash(sessionId: string): DangerousRuleStash {
    let stash = this.dangerousRules.get(sessionId);
    if (!stash) {
      stash = createDangerousRuleStash();
      this.dangerousRules.set(sessionId, stash);
    }
    return stash;
  }
}
