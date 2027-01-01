/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

const sources = [
  'stage1Model',
  'stage2Model',
  'mainModel',
  'fastModel',
  'unknown',
] as const;
const codes = [
  'blank_model_override',
  'invalid_model_override',
  'incompatible_model_override',
  'unregistered_model_override',
  'timeout_below_floor',
  'timeout_too_high',
  'stage2_timeout_shorter_than_stage1',
  'stage2_thinking_enabled_tight_timeout',
  'stage1_same_as_main_no_fallback',
  'classify_all_shell_allow_conflict',
  'conflicting_hints',
  'deprecated_deny_hints',
  'hint_length_exceeded',
  'hint_count_exceeded',
  'mcp_arguments_not_forwarded',
  'cross_provider_data_flow',
] as const;

interface Stage {
  model: string | null;
  source: (typeof sources)[number];
}

export interface DaemonAutoDiagnostics {
  stage1: Stage;
  stage2: Stage;
  mainFallback: Stage | null;
  health:
    | { state: 'closed' | 'failure' | 'probing' | 'unavailable' }
    | { state: 'cooldown' | 'eligible'; retryAt: number };
  findings: Array<{
    code: (typeof codes)[number];
    severity: 'info' | 'warning' | 'error';
    stage: 'stage1' | 'stage2' | null;
  }>;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stageOf(value: unknown): Stage | undefined {
  if (!record(value)) return;
  const { model, source } = value;
  const name = sources.find((s) => s === source);
  if (
    !name ||
    (model !== null &&
      (typeof model !== 'string' ||
        !/^[a-z0-9][a-z0-9._-]{0,95}(?:\/[a-z0-9][a-z0-9._-]{0,95})?(?::[a-z0-9][a-z0-9._-]{0,95})?$/i.test(
          model,
        ) ||
        /(?:^|[/:])(?:sk-|ak-|AIza|AKIA|gh[pousr]_|github_pat_|https?\b)|secret|token|api[-_]?key|password/i.test(
          model,
        )))
  )
    return;
  return { model, source: name };
}

export function parseAutoDiagnostics(
  value: unknown,
  sessionId: string,
): DaemonAutoDiagnostics | undefined {
  if (!record(value) || value['sessionId'] !== sessionId) return;
  const data = value['autoDiagnostics'];
  if (!record(data) || !record(data['health'])) return;
  const stage1 = stageOf(data['stage1']);
  const stage2 = stageOf(data['stage2']);
  const mainFallback =
    data['mainFallback'] === null ? null : stageOf(data['mainFallback']);
  if (!stage1 || !stage2 || mainFallback === undefined) return;
  const { state, retryAt } = data['health'];
  let health: DaemonAutoDiagnostics['health'];
  if (state === 'cooldown' || state === 'eligible') {
    if (
      typeof retryAt !== 'number' ||
      !Number.isSafeInteger(retryAt) ||
      retryAt <= 0 ||
      retryAt > 8640000000000000
    )
      return;
    health = { state, retryAt };
  } else if (
    state === 'closed' ||
    state === 'failure' ||
    state === 'probing' ||
    state === 'unavailable'
  ) {
    health = { state };
  } else return;
  const items = data['findings'];
  if (!Array.isArray(items) || items.length > 32) return;
  const findings: DaemonAutoDiagnostics['findings'] = [];
  for (const item of items) {
    if (!record(item)) return;
    const { stage, severity } = item;
    const code = codes.find((c) => c === item['code']);
    if (
      !code ||
      (stage !== null && stage !== 'stage1' && stage !== 'stage2') ||
      (severity !== 'error' && severity !== 'warning' && severity !== 'info')
    )
      return;
    findings.push({ stage, severity, code });
  }
  return { stage1, stage2, mainFallback, health, findings };
}
