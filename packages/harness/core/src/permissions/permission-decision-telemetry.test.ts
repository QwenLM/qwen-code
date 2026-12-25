/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import type { PermissionDecision } from './manager/decision/index.js';
import type { AutoModeClassifierTelemetry } from './permission-modes/auto/classifier.js';
import type { ClassifierObservation } from './permission-modes/auto/classifier-observation.js';
import type { PermissionStageReport } from './permission-event.js';
import {
  permissionDecisionToReportParams,
  hookDenialToReportParams,
} from './permission-decision-telemetry.js';

const identity = {
  taskId: 's1',
  promptId: 'p1',
  toolCallId: 'c1',
  toolName: 'Bash',
  toolOrigin: 'builtin',
  checkSeq: 1,
};

function decision(
  partial: Partial<PermissionDecision<unknown>>,
): PermissionDecision<unknown> {
  return {
    kind: 'allow',
    decidedBy: 'toolCheck',
    toolName: 'Bash',
    input: {},
    toolCheck: { kind: 'allow' },
    history: [],
    stages: [{ stage: 'toolCheck', verdict: 'allow' }],
    toolUseId: 'c1',
    ...partial,
  } as PermissionDecision<unknown>;
}

function observation(): ClassifierObservation {
  return {
    v: 1,
    arm: 'jev_hybrid',
    selection_reason: 'gate_on',
    outcome: 'allow',
    duration_ms: 13,
    context: {
      policy: 'flat60k_w8_v1',
      native_bytes: 120,
      flat_bytes: 100,
      sent_bytes: 60,
      omitted_events: 3,
      budget_status: 'reduced',
    },
    stages: [
      {
        stage: 'jev',
        request_ids: ['jev-request'],
        outcome: 'block',
        request_count: 1,
        duration_ms: 3,
        usage_by_model: [
          {
            selected_model: 'shared-model',
            usage: { inputTokens: 7, outputTokens: 1 },
          },
        ],
        usage_state: 'reported',
      },
      {
        stage: 'thinking',
        request_ids: ['llm-first', 'llm-retry'],
        outcome: 'allow',
        request_count: 2,
        duration_ms: 10,
        usage_by_model: [
          {
            selected_model: 'shared-model',
            reported_model: 'actual-model',
            usage: {
              inputTokens: 11,
              outputTokens: 2,
              cacheReadInputTokens: 4,
              cacheCreationInputTokens: 3,
              reasoningTokens: 1,
            },
          },
        ],
        usage_state: 'partial',
      },
    ],
  };
}

describe('permissionDecisionToReportParams', () => {
  it.each(['full', 'reduced', 'skipped'] as const)(
    'keeps %s budget details only on JEV',
    (budget_status) => {
      const summary = observation();
      summary.context = {
        ...summary.context!,
        budget_status,
        omitted_events: 0,
      };
      summary.stages[0].outcome = 'aborted';
      const p = permissionDecisionToReportParams(
        decision({
          toolCheck: {
            kind: 'deny',
            extra: {
              autoClassifier: {
                route: 'jev_hybrid',
                outcome: 'aborted',
                observation: summary,
              },
            },
          },
        }),
        identity,
        20,
      );
      const [check] = p.permission_stages_json as PermissionStageReport[];
      expect(check.classifier_stages?.[0]).toMatchObject({
        budget_status,
        omitted_events: 0,
        outcome: 'aborted',
        selection_reason: 'gate_on',
      });
      for (const key of [
        'budget_status',
        'omitted_events',
        'selection_reason',
      ]) {
        expect(check.classifier_stages?.[1]).not.toHaveProperty(key);
      }
    },
  );

  it.each([
    'gate_off',
    'gate_missing',
    'gate_invalid',
    'gate_error',
    'explicit_llm',
  ] as const)(
    'keeps %s selection on the first pure LLM stage only',
    (selection_reason) => {
      const summary = observation();
      summary.selection_reason = selection_reason;
      summary.stages = [
        { ...summary.stages[1], stage: 'fast', outcome: 'invalid' },
        summary.stages[1],
      ];
      const p = permissionDecisionToReportParams(
        decision({
          toolCheck: {
            kind: 'allow',
            extra: {
              autoClassifier: {
                route: 'llm',
                outcome: 'allow',
                observation: summary,
              },
            },
          },
        }),
        identity,
        20,
      );
      const [check] = p.permission_stages_json as PermissionStageReport[];
      expect(check.classifier_stages?.[0]).toMatchObject({
        stage: 'fast',
        outcome: 'invalid',
        selection_reason,
      });
      expect(check.classifier_stages?.[1]).not.toHaveProperty(
        'selection_reason',
      );
      for (const stage of check.classifier_stages!) {
        expect(stage).not.toHaveProperty('budget_status');
        expect(stage).not.toHaveProperty('omitted_events');
      }
    },
  );

  it('does not invent stages when cancellation preceded classification', () => {
    const summary = {
      ...observation(),
      outcome: 'aborted' as const,
      stages: [],
    };
    const p = permissionDecisionToReportParams(
      decision({
        toolCheck: {
          kind: 'deny',
          extra: {
            autoClassifier: {
              route: 'llm',
              outcome: 'aborted',
              observation: summary,
            },
          },
        },
      }),
      identity,
      1,
    );
    const [check] = p.permission_stages_json as PermissionStageReport[];
    expect(check).not.toHaveProperty('classifier_stages');
    expect(p.auto_classifier_outcome).toBe('aborted');
  });

  it('keeps compact classifier details inside classifier stages', () => {
    const summary = observation();
    const p = permissionDecisionToReportParams(
      decision({
        toolCheck: {
          kind: 'allow',
          extra: {
            autoClassifier: {
              route: 'jev_hybrid_llm',
              fallbackReason: 'jev_block',
              outcome: 'allow',
              observation: summary,
            },
          },
        },
      }),
      identity,
      20,
    );
    expect(p).toMatchObject({
      auto_classifier_route: 'jev_hybrid_llm',
      auto_classifier_outcome: 'allow',
      auto_classifier_fallback_reason: 'jev_block',
    });
    expect(p.permission_stages_json).toEqual([
      {
        stage: 'toolcheck',
        verdict: 'allow',
        auto_classifier_route: 'jev_hybrid_llm',
        auto_classifier_fallback_reason: 'jev_block',
        classifier_stages: [
          {
            stage: 'jev',
            duration_ms: 3,
            request_ids: ['jev-request'],
            outcome: 'block',
            selection_reason: 'gate_on',
            budget_status: 'reduced',
            omitted_events: 3,
          },
          {
            stage: 'thinking',
            duration_ms: 10,
            request_ids: ['llm-first', 'llm-retry'],
            outcome: 'allow',
          },
        ],
      },
    ]);
    expect(p.permission_stage_count).toBe(1);
    const { permission_stages_json: _trace, ...headline } = p;
    expect(headline).not.toHaveProperty('classifier_stages');
    const [check] = p.permission_stages_json as PermissionStageReport[];
    for (const key of [
      'selection_reason',
      'context',
      'budget_status',
      'omitted_events',
    ]) {
      expect(headline).not.toHaveProperty(key);
      expect(check).not.toHaveProperty(key);
    }
    expect(JSON.stringify(p)).not.toMatch(
      /inputTokens|usage_by_model|usage_state|native_bytes|flat_bytes|sent_bytes|policy/,
    );
  });

  it.each([
    'jev',
    'jev_fallback_llm',
    'llm',
    'jev_hybrid',
    'jev_hybrid_llm',
  ] as const)('supports route %s and the fixed classifier outcome', (route) => {
    const p = permissionDecisionToReportParams(
      decision({
        kind: 'deny',
        toolCheck: {
          kind: 'deny',
          extra: { autoClassifier: { route, outcome: 'block' } },
        },
        stages: [{ stage: 'toolCheck', verdict: 'deny' }],
      }),
      identity,
      1,
    );
    expect(p.auto_classifier_route).toBe(route);
    expect(p.auto_classifier_outcome).toBe('block');
    expect(p.permission_stages_json).toEqual([
      {
        stage: 'toolcheck',
        verdict: 'deny',
        auto_classifier_route: route,
      },
    ]);
  });

  it.each([
    'jev_block',
    'timeout',
    'network_error',
    'http_error',
    'auth_error',
    'invalid',
    'input_too_long',
    'init_error',
    'budget_overflow',
    'unsupported_context',
    'config_unavailable',
  ] satisfies Array<
    NonNullable<AutoModeClassifierTelemetry['fallbackReason']>
  >)('reports hybrid fallback reason %s', (fallbackReason) => {
    const p = permissionDecisionToReportParams(
      decision({
        toolCheck: {
          kind: 'allow',
          extra: {
            autoClassifier: {
              route: 'jev_hybrid_llm',
              outcome: 'allow',
              fallbackReason,
            },
          },
        },
      }),
      identity,
      1,
    );
    expect(p.auto_classifier_fallback_reason).toBe(fallbackReason);
    expect(p.permission_stages_json).toMatchObject([
      { auto_classifier_fallback_reason: fallbackReason },
    ]);
  });

  it.each(['jev', 'llm', 'jev_hybrid'] as const)(
    'omits a stale fallback reason on route %s',
    (route) => {
      const p = permissionDecisionToReportParams(
        decision({
          toolCheck: {
            kind: 'allow',
            extra: {
              autoClassifier: {
                route,
                outcome: 'allow',
                fallbackReason: 'jev_block',
              },
            },
          },
        }),
        identity,
        1,
      );
      expect(p).not.toHaveProperty('auto_classifier_fallback_reason');
      expect(
        (p.permission_stages_json as PermissionStageReport[])[0],
      ).not.toHaveProperty('auto_classifier_fallback_reason');
    },
  );

  it('retains each historical summary when the latest recheck bypasses the classifier', () => {
    const initial = observation();
    const recheck: ClassifierObservation = {
      ...observation(),
      selection_reason: 'explicit_llm',
      outcome: 'unavailable',
      stages: [
        {
          ...observation().stages[1],
          request_ids: ['recheck-request'],
          outcome: 'unavailable',
          request_count: 1,
          usage_state: 'reported',
        },
      ],
    };
    const p = permissionDecisionToReportParams(
      decision({
        decidedBy: 'ask',
        toolCheck: {
          kind: 'ask',
          reason: {},
          extra: {
            autoClassifier: {
              route: 'jev_hybrid_llm',
              fallbackReason: 'jev_block',
              outcome: 'allow',
              observation: initial,
            },
          },
        },
        history: [
          {
            kind: 'ask',
            reason: {},
            extra: {
              autoClassifier: {
                route: 'jev_hybrid',
                outcome: 'unavailable',
                observation: recheck,
              },
            },
          },
          { kind: 'allow', extra: { explicitAllow: true } },
        ],
        stages: [
          { stage: 'toolCheck', verdict: 'ask' },
          { stage: 'recheck', verdict: 'ask' },
          { stage: 'recheck', verdict: 'allow' },
          { stage: 'ask', verdict: 'allow' },
        ],
      }),
      identity,
      30,
    );
    expect(p).not.toHaveProperty('auto_classifier_route');
    expect(p).not.toHaveProperty('auto_classifier_outcome');
    expect(p).not.toHaveProperty('auto_classifier_fallback_reason');
    const stages = p.permission_stages_json as PermissionStageReport[];
    expect(stages[0].classifier_stages?.map((s) => s.request_ids)).toEqual([
      ['jev-request'],
      ['llm-first', 'llm-retry'],
    ]);
    expect(stages[1].classifier_stages).toEqual([
      {
        stage: 'thinking',
        duration_ms: 10,
        request_ids: ['recheck-request'],
        outcome: 'unavailable',
        selection_reason: 'explicit_llm',
      },
    ]);
    expect(stages[2]).toEqual({ stage: 'toolcheck', verdict: 'allow' });
    expect(stages[3]).toEqual({ stage: 'ask_handler', verdict: 'allow' });
    expect(p.permission_stage_count).toBe(4);
  });

  it('never serializes PRIVATE model text, command, keys or raw extras', () => {
    const summary = observation();
    Object.assign(summary, { raw: 'PRIVATE_SUMMARY' });
    Object.assign(summary.context!, { raw: 'PRIVATE_CONTEXT' });
    Object.assign(summary.stages[0], { reason: 'PRIVATE_STAGE_REASON' });
    Object.assign(summary.stages[0].usage_by_model[0], {
      key: 'PRIVATE_MODEL_KEY',
    });
    Object.assign(summary.stages[0].usage_by_model[0].usage, {
      raw: 'PRIVATE_USAGE',
    });
    const p = permissionDecisionToReportParams(
      decision({
        input: { command: 'PRIVATE_COMMAND', key: 'PRIVATE_KEY' },
        toolCheck: {
          kind: 'ask',
          reason: { message: 'PRIVATE_MODEL_REASON' },
          extra: {
            promptInput: { text: 'PRIVATE_USER_BODY' },
            denialReason: { message: 'PRIVATE_DENIAL' },
            raw: 'PRIVATE_EXTRA',
            autoClassifier: {
              route: 'jev_hybrid_llm',
              outcome: 'allow',
              fallbackReason: 'jev_block',
              observation: summary,
              reason: 'PRIVATE_CLASSIFIER_REASON',
              thinking: 'PRIVATE_THINKING',
              key: 'PRIVATE_CREDENTIAL',
            },
          },
        },
      }),
      identity,
      1,
    );
    expect(JSON.stringify(p)).not.toContain('PRIVATE');
  });

  it('distinguishes an unsent JEV from a thinking call with unknown cost', () => {
    const summary = observation();
    summary.context = { ...summary.context!, budget_status: 'skipped' };
    summary.stages = [
      {
        ...summary.stages[0],
        outcome: 'budget_overflow',
        request_count: 0,
        request_ids: [],
        usage_state: 'not_called',
        usage_by_model: [],
      },
      {
        ...summary.stages[1],
        usage_state: 'missing',
        usage_by_model: [{ selected_model: 'llm', usage: {} }],
      },
    ];
    const p = permissionDecisionToReportParams(
      decision({
        toolCheck: {
          kind: 'allow',
          extra: {
            autoClassifier: {
              route: 'jev_hybrid_llm',
              fallbackReason: 'budget_overflow',
              outcome: 'allow',
              observation: summary,
            },
          },
        },
      }),
      identity,
      20,
    );
    const [check] = p.permission_stages_json as PermissionStageReport[];
    expect(check.classifier_stages).toEqual([
      {
        stage: 'jev',
        duration_ms: 3,
        request_ids: [],
        outcome: 'budget_overflow',
        selection_reason: 'gate_on',
        budget_status: 'skipped',
        omitted_events: 3,
      },
      {
        stage: 'thinking',
        duration_ms: 10,
        request_ids: ['llm-first', 'llm-retry'],
        outcome: 'allow',
      },
    ]);
    expect(JSON.stringify(check)).not.toContain('inputTokens');
  });
  it('keeps local review reasons per check without inventing a classifier route', () => {
    const p = permissionDecisionToReportParams(
      decision({
        toolCheck: {
          kind: 'ask',
          reason: {},
          extra: {
            autoReview: {
              version: 'risk_blacklist_v1',
              reason: 'preset',
              ruleId: 'preset.chmod',
              risk: 'false',
            },
          },
        },
        history: [
          {
            kind: 'allow',
            extra: {
              autoReview: {
                version: 'risk_blacklist_v1',
                reason: 'explicit_allow',
                risk: 'false',
              },
            },
          },
        ],
        stages: [
          { stage: 'toolCheck', verdict: 'ask' },
          { stage: 'recheck', verdict: 'allow' },
        ],
      }),
      identity,
      10,
    );
    expect(p).toMatchObject({
      auto_review_policy_version: 'risk_blacklist_v1',
      auto_review_gate_reason: 'explicit_allow',
      auto_review_risk: 'false',
    });
    expect(p).not.toHaveProperty('auto_review_rule_id');
    expect(p).not.toHaveProperty('auto_classifier_route');
    expect(p.permission_stages_json).toMatchObject([
      {
        auto_review_gate_reason: 'preset',
        auto_review_rule_id: 'preset.chmod',
      },
      { auto_review_gate_reason: 'explicit_allow' },
    ]);
  });
  it.each([true, false])(
    'preserves per-check routes and uses the latest recheck for headline (classified=%s)',
    (classified) => {
      const initial = {
        kind: 'ask' as const,
        reason: {},
        extra: {
          autoClassifier: {
            route: 'jev_fallback_llm',
            fallbackReason: 'jev-input-too-long',
          },
        },
      };
      const p = permissionDecisionToReportParams(
        decision({
          decidedBy: 'ask',
          toolCheck: initial,
          history: [
            {
              kind: 'ask',
              reason: {},
              extra: { autoClassifier: { route: 'jev' } },
            },
            {
              kind: 'allow',
              ...(classified
                ? { extra: { autoClassifier: { route: 'llm' } } }
                : {}),
            },
          ],
          stages: [
            { stage: 'toolCheck', verdict: 'ask' },
            { stage: 'recheck', verdict: 'ask' },
            { stage: 'recheck', verdict: 'allow' },
            { stage: 'ask', verdict: 'allow' },
          ],
        }),
        identity,
        10,
      );
      expect(p.auto_classifier_route).toBe(classified ? 'llm' : undefined);
      expect(p).not.toHaveProperty('auto_classifier_fallback_reason');
      expect(p.permission_stages_json).toEqual([
        {
          stage: 'toolcheck',
          verdict: 'ask',
          auto_classifier_route: 'jev_fallback_llm',
          auto_classifier_fallback_reason: 'jev-input-too-long',
        },
        { stage: 'toolcheck', verdict: 'ask', auto_classifier_route: 'jev' },
        {
          stage: 'toolcheck',
          verdict: 'allow',
          ...(classified ? { auto_classifier_route: 'llm' } : {}),
        },
        { stage: 'ask_handler', verdict: 'allow' },
      ]);
    },
  );

  it('projects an allow settled at the tool check', () => {
    const p = permissionDecisionToReportParams(decision({}), identity, 5);
    expect(p.permission_final_verdict).toBe('allow');
    expect(p.permission_decided_by).toBe('toolcheck');
    expect(p.permission_stage_count).toBe(1);
    expect(p.permission_stages_json).toEqual([
      { stage: 'toolcheck', verdict: 'allow' },
    ]);
    expect(p.permission_total_latency_ms).toBe(5);
    expect(p.tool_name).toBe('Bash');
    expect(p.tool_origin).toBe('builtin');
    expect(p.permission_check_source).toBe('initial');
  });

  it('maps an ask settlement to ask_handler', () => {
    const p = permissionDecisionToReportParams(
      decision({
        kind: 'deny',
        decidedBy: 'ask',
        stages: [
          { stage: 'toolCheck', verdict: 'ask' },
          { stage: 'ask', verdict: 'deny' },
        ],
      }),
      identity,
      10,
    );
    expect(p.permission_decided_by).toBe('ask_handler');
    expect(p.permission_final_verdict).toBe('deny');
    expect(p.permission_stage_count).toBe(2);
    expect(p.permission_stages_json).toEqual([
      { stage: 'toolcheck', verdict: 'ask' },
      { stage: 'ask_handler', verdict: 'deny' },
    ]);
  });

  it('maps recheck stages to toolcheck', () => {
    const p = permissionDecisionToReportParams(
      decision({
        kind: 'allow',
        decidedBy: 'ask',
        stages: [
          { stage: 'toolCheck', verdict: 'ask' },
          { stage: 'recheck', verdict: 'allow' },
          { stage: 'ask', verdict: 'allow' },
        ],
      }),
      identity,
      0,
    );
    expect(
      (p.permission_stages_json as Array<{ stage: string }>).map(
        (s) => s.stage,
      ),
    ).toEqual(['toolcheck', 'toolcheck', 'ask_handler']);
  });

  it('carries the ask-authorization columns as undefined (presenter fills them)', () => {
    const p = permissionDecisionToReportParams(decision({}), identity, 1);
    expect(p.ask_winner_party).toBeUndefined();
    expect(p.ask_wait_latency_ms).toBeUndefined();
  });

  it('reports ask_recheck_count from history length on an ask settlement', () => {
    const p = permissionDecisionToReportParams(
      decision({
        kind: 'allow',
        decidedBy: 'ask',
        history: [{ kind: 'allow' }, { kind: 'allow' }],
        stages: [
          { stage: 'toolCheck', verdict: 'ask' },
          { stage: 'recheck', verdict: 'ask' },
          { stage: 'recheck', verdict: 'allow' },
          { stage: 'ask', verdict: 'allow' },
        ],
      }),
      identity,
      1,
    );
    expect(p.ask_recheck_count).toBe(2);
  });

  it('omits ask_recheck_count when settled at the tool check', () => {
    const p = permissionDecisionToReportParams(decision({}), identity, 1);
    expect(p.ask_recheck_count).toBeUndefined();
  });

  it('folds presenter ask metrics into the ask_* columns on an ask settlement', () => {
    const p = permissionDecisionToReportParams(
      decision({
        kind: 'allow',
        decidedBy: 'ask',
        stages: [
          { stage: 'toolCheck', verdict: 'ask' },
          { stage: 'ask', verdict: 'allow' },
        ],
      }),
      identity,
      8402,
      {
        handlerKind: 'interactive',
        winnerParty: 'prompt',
        decisionOption: 'allow',
        waitLatencyMs: 8402,
        idleLatencyMs: 120,
      },
    );
    expect(p.ask_handler_kind).toBe('interactive');
    expect(p.ask_winner_party).toBe('prompt');
    expect(p.ask_decision_option).toBe('allow');
    expect(p.ask_wait_latency_ms).toBe(8402);
    expect(p.ask_idle_latency_ms).toBe(120);
  });

  it('ignores ask metrics when settled at the tool check', () => {
    const p = permissionDecisionToReportParams(decision({}), identity, 1, {
      winnerParty: 'prompt',
      idleLatencyMs: 5,
    });
    expect(p.ask_winner_party).toBeUndefined();
    expect(p.ask_idle_latency_ms).toBeUndefined();
  });

  it('projects the hook phase from ask metrics', () => {
    const p = permissionDecisionToReportParams(
      decision({
        kind: 'allow',
        decidedBy: 'ask',
        stages: [
          { stage: 'toolCheck', verdict: 'ask' },
          { stage: 'ask', verdict: 'allow' },
        ],
      }),
      identity,
      3,
      {
        handlerKind: 'coordinator',
        winnerParty: 'hook',
        decisionOption: 'allow',
        hookPhase: 'serial',
      },
    );
    expect(p.ask_hook_phase).toBe('serial');
    expect(p.ask_winner_party).toBe('hook');
  });

  it('falls back to the no-handler row when an ask settled unrecorded', () => {
    const p = permissionDecisionToReportParams(
      decision({
        kind: 'deny',
        decidedBy: 'ask',
        stages: [
          { stage: 'toolCheck', verdict: 'ask' },
          { stage: 'ask', verdict: 'deny' },
        ],
      }),
      identity,
      4,
    );
    expect(p.ask_handler_kind).toBe('none_headless');
    expect(p.ask_prompt_channel).toBe('none');
    expect(p.ask_winner_party).toBe('none');
    expect(p.ask_decision_option).toBe('deny');
    expect(p.permission_decision_point).toBe('ask_handler.no_handler.deny');
    expect(p.ask_recheck_count).toBe(0);
  });

  it.each(['settlement', 'classifier'] as const)(
    'does not attribute an unrecorded %s cancellation to a headless denial',
    (source) => {
      const p = permissionDecisionToReportParams(
        decision({
          kind: 'deny',
          decidedBy: 'ask',
          ...(source === 'settlement' ? { settlement: 'aborted' as const } : {}),
          history: [
            {
              kind: 'deny',
              ...(source === 'classifier'
                ? { extra: { autoClassifier: { outcome: 'aborted' as const } } }
                : {}),
            },
          ],
          stages: [
            { stage: 'toolCheck', verdict: 'ask' },
            { stage: 'recheck', verdict: 'deny' },
            { stage: 'ask', verdict: 'deny' },
          ],
        }),
        identity,
        4,
      );
      expect(p.permission_final_verdict).toBe('deny');
      expect(p.ask_recheck_count).toBe(1);
      expect(p.auto_classifier_outcome).toBe(
        source === 'classifier' ? 'aborted' : undefined,
      );
      expect(p.ask_handler_kind).toBeUndefined();
      expect(p.ask_prompt_channel).toBeUndefined();
      expect(p.ask_winner_party).toBeUndefined();
      expect(p.ask_decision_option).toBeUndefined();
      expect(p.permission_decision_point).toBeUndefined();
    },
  );

  it('omits the no-handler point on an unrecorded allow', () => {
    const p = permissionDecisionToReportParams(
      decision({
        kind: 'allow',
        decidedBy: 'ask',
        stages: [
          { stage: 'toolCheck', verdict: 'ask' },
          { stage: 'ask', verdict: 'allow' },
        ],
      }),
      identity,
      4,
    );
    expect(p.ask_handler_kind).toBe('none_headless');
    expect(p.ask_decision_option).toBe('allow');
    expect(p.permission_decision_point).toBeUndefined();
  });

  it('does not apply the no-handler fallback when metrics arrived', () => {
    const p = permissionDecisionToReportParams(
      decision({
        kind: 'deny',
        decidedBy: 'ask',
        stages: [
          { stage: 'toolCheck', verdict: 'ask' },
          { stage: 'ask', verdict: 'deny' },
        ],
      }),
      identity,
      4,
      { handlerKind: 'interactive', winnerParty: 'prompt' },
    );
    expect(p.ask_handler_kind).toBe('interactive');
    expect(p.ask_prompt_channel).toBeUndefined();
    expect(p.permission_decision_point).toBeUndefined();
  });

  it('does not apply the no-handler fallback to a toolcheck settlement', () => {
    const p = permissionDecisionToReportParams(decision({}), identity, 1);
    expect(p.ask_handler_kind).toBeUndefined();
    expect(p.ask_prompt_channel).toBeUndefined();
    expect(p.permission_decision_point).toBeUndefined();
  });
});

describe('hookDenialToReportParams', () => {
  it('reports a hook-decided denial with a single hook stage', () => {
    const p = hookDenialToReportParams(identity, 3, 'hook.pre_tool_use.deny');
    expect(p.permission_final_verdict).toBe('deny');
    expect(p.permission_decided_by).toBe('hook');
    expect(p.permission_decision_point).toBe('hook.pre_tool_use.deny');
    expect(p.permission_stage_count).toBe(1);
    expect(p.permission_stages_json).toEqual([
      { stage: 'hook', verdict: 'deny' },
    ]);
    expect(p.tool_name).toBe('Bash');
    expect(p.task_id).toBe('s1');
    expect(p.permission_total_latency_ms).toBe(3);
  });
});
