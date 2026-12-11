/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import type { PermissionDecision } from './manager/decision/index.js';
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

describe('permissionDecisionToReportParams', () => {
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
