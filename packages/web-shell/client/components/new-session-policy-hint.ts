/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  NewSessionEffortPolicyMode,
  NewSessionReasoningSelection,
  ResolvedWelcomeNewSessionDraft,
} from '../utils/new-session-policy';

export type NewSessionPolicyTranslate = (
  key: string,
  vars?: Record<string, string | number>,
) => string;

export type NewSessionPolicyHintMessageEntry =
  | string
  | ((vars?: Record<string, string | number>) => string);

export const NEW_SESSION_POLICY_HINT_KEYS = [
  'newSessionPolicy.hint.model.workspace',
  'newSessionPolicy.hint.model.user',
  'newSessionPolicy.hint.model.lastUsed',
  'newSessionPolicy.hint.model.inherit',
  'newSessionPolicy.hint.model.unavailableFallback',
  'newSessionPolicy.hint.effort.value',
  'newSessionPolicy.hint.effort.workspace',
  'newSessionPolicy.hint.effort.user',
  'newSessionPolicy.hint.effort.lastUsed',
  'newSessionPolicy.hint.effort.inherit',
  'newSessionPolicy.hint.effort.mode.lowest',
  'newSessionPolicy.hint.effort.mode.balanced',
  'newSessionPolicy.hint.effort.mode.highest',
] as const;

export type NewSessionPolicyHintKey =
  (typeof NEW_SESSION_POLICY_HINT_KEYS)[number];

/** English reference messages and runtime fallback before i18n keys are wired. */
export const NEW_SESSION_POLICY_HINT_MESSAGES_EN: Record<
  NewSessionPolicyHintKey,
  NewSessionPolicyHintMessageEntry
> = {
  'newSessionPolicy.hint.model.workspace': 'Workspace default',
  'newSessionPolicy.hint.model.user': 'User default',
  'newSessionPolicy.hint.model.lastUsed': 'Last used model',
  'newSessionPolicy.hint.model.inherit': 'From active session',
  'newSessionPolicy.hint.model.unavailableFallback':
    'Pinned model unavailable · using default',
  'newSessionPolicy.hint.effort.value': (v) => `Effort: ${v?.['effort'] ?? ''}`,
  'newSessionPolicy.hint.effort.workspace': (v) =>
    `Workspace effort: ${v?.['effort'] ?? ''}`,
  'newSessionPolicy.hint.effort.user': (v) =>
    `User effort: ${v?.['effort'] ?? ''}`,
  'newSessionPolicy.hint.effort.lastUsed': (v) =>
    `Last used effort: ${v?.['effort'] ?? ''}`,
  'newSessionPolicy.hint.effort.inherit': (v) =>
    `Inherited effort: ${v?.['effort'] ?? ''}`,
  'newSessionPolicy.hint.effort.mode.lowest': 'Lowest',
  'newSessionPolicy.hint.effort.mode.balanced': 'Balanced',
  'newSessionPolicy.hint.effort.mode.highest': 'Highest',
};

/** Simplified Chinese reference messages for parent integration into the 5 locale files. */
export const NEW_SESSION_POLICY_HINT_MESSAGES_ZH_CN: Record<
  NewSessionPolicyHintKey,
  NewSessionPolicyHintMessageEntry
> = {
  'newSessionPolicy.hint.model.workspace': '工作区默认',
  'newSessionPolicy.hint.model.user': '用户默认',
  'newSessionPolicy.hint.model.lastUsed': '上次使用模型',
  'newSessionPolicy.hint.model.inherit': '沿用当前会话',
  'newSessionPolicy.hint.model.unavailableFallback':
    '固定模型不可用 · 已回退默认',
  'newSessionPolicy.hint.effort.value': (v) =>
    `思考强度：${v?.['effort'] ?? ''}`,
  'newSessionPolicy.hint.effort.workspace': (v) =>
    `工作区思考强度：${v?.['effort'] ?? ''}`,
  'newSessionPolicy.hint.effort.user': (v) =>
    `用户思考强度：${v?.['effort'] ?? ''}`,
  'newSessionPolicy.hint.effort.lastUsed': (v) =>
    `上次使用思考强度：${v?.['effort'] ?? ''}`,
  'newSessionPolicy.hint.effort.inherit': (v) =>
    `沿用会话思考强度：${v?.['effort'] ?? ''}`,
  'newSessionPolicy.hint.effort.mode.lowest': '最低',
  'newSessionPolicy.hint.effort.mode.balanced': '均衡',
  'newSessionPolicy.hint.effort.mode.highest': '最高',
};

const REASONING_SELECTION_FALLBACK_EN: Record<
  NewSessionReasoningSelection,
  string
> = {
  none: 'Off',
  default: 'On',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra High',
  max: 'Max',
};

export type NewSessionPolicyHintInput = Pick<
  ResolvedWelcomeNewSessionDraft,
  | 'modelSource'
  | 'effortSource'
  | 'effortMode'
  | 'reasoningEffort'
  | 'policyUnavailable'
>;

function translateKey(
  t: NewSessionPolicyTranslate | undefined,
  key: NewSessionPolicyHintKey,
  vars?: Record<string, string | number>,
): string {
  if (t) {
    const translated = t(key, vars);
    if (translated && translated !== key) {
      return translated;
    }
  }
  const fallback = NEW_SESSION_POLICY_HINT_MESSAGES_EN[key];
  return typeof fallback === 'function' ? fallback(vars) : fallback;
}

function translateReasoningSelection(
  t: NewSessionPolicyTranslate | undefined,
  selection: NewSessionReasoningSelection,
): string {
  const key = `reasoning.effort.${selection}`;
  if (t) {
    const translated = t(key);
    if (translated && translated !== key) {
      return translated;
    }
  }
  return REASONING_SELECTION_FALLBACK_EN[selection];
}

function formatEffortValue(
  effortMode: NewSessionEffortPolicyMode,
  reasoningEffort: NewSessionReasoningSelection | undefined,
  t: NewSessionPolicyTranslate | undefined,
): string | undefined {
  if (effortMode === 'lowest') {
    return translateKey(t, 'newSessionPolicy.hint.effort.mode.lowest');
  }
  if (effortMode === 'balanced') {
    return translateKey(t, 'newSessionPolicy.hint.effort.mode.balanced');
  }
  if (effortMode === 'highest') {
    return translateKey(t, 'newSessionPolicy.hint.effort.mode.highest');
  }
  if (reasoningEffort) {
    return translateReasoningSelection(t, reasoningEffort);
  }
  if (
    effortMode === 'none' ||
    effortMode === 'low' ||
    effortMode === 'medium' ||
    effortMode === 'high' ||
    effortMode === 'xhigh' ||
    effortMode === 'max'
  ) {
    return translateReasoningSelection(t, effortMode);
  }
  return undefined;
}

function formatModelHint(
  draft: NewSessionPolicyHintInput,
  t: NewSessionPolicyTranslate | undefined,
): string | undefined {
  switch (draft.modelSource) {
    case 'pinned-workspace':
      return translateKey(t, 'newSessionPolicy.hint.model.workspace');
    case 'pinned-user':
      return translateKey(t, 'newSessionPolicy.hint.model.user');
    case 'last-used':
      return translateKey(t, 'newSessionPolicy.hint.model.lastUsed');
    case 'inherit':
      return translateKey(t, 'newSessionPolicy.hint.model.inherit');
    case 'unavailable-fallback':
      return translateKey(t, 'newSessionPolicy.hint.model.unavailableFallback');
    case 'agent-default':
      return draft.policyUnavailable
        ? translateKey(t, 'newSessionPolicy.hint.model.unavailableFallback')
        : undefined;
  }
}

function formatEffortHint(
  draft: NewSessionPolicyHintInput,
  t: NewSessionPolicyTranslate | undefined,
): string | undefined {
  if (draft.effortSource === 'model-default') {
    return undefined;
  }
  const effort = formatEffortValue(draft.effortMode, draft.reasoningEffort, t);
  if (!effort) {
    return undefined;
  }
  const sharesModelProvenance =
    (draft.modelSource === 'pinned-workspace' &&
      draft.effortSource === 'policy-workspace') ||
    (draft.modelSource === 'pinned-user' &&
      draft.effortSource === 'policy-user') ||
    (draft.modelSource === 'last-used' && draft.effortSource === 'last-used') ||
    (draft.modelSource === 'inherit' && draft.effortSource === 'inherit');

  if (sharesModelProvenance) {
    return translateKey(t, 'newSessionPolicy.hint.effort.value', { effort });
  }

  switch (draft.effortSource) {
    case 'policy-workspace':
      return translateKey(t, 'newSessionPolicy.hint.effort.workspace', {
        effort,
      });
    case 'policy-user':
      return translateKey(t, 'newSessionPolicy.hint.effort.user', { effort });
    case 'last-used':
      return translateKey(t, 'newSessionPolicy.hint.effort.lastUsed', {
        effort,
      });
    case 'inherit':
      return translateKey(t, 'newSessionPolicy.hint.effort.inherit', {
        effort,
      });
  }
}

export function buildNewSessionPolicyHint(
  draft: NewSessionPolicyHintInput | undefined,
  t?: NewSessionPolicyTranslate,
): string | undefined {
  if (!draft) return undefined;
  if (
    draft.modelSource === 'agent-default' &&
    draft.effortSource === 'model-default' &&
    !draft.policyUnavailable
  ) {
    return undefined;
  }

  const parts: string[] = [];
  const modelPart = formatModelHint(draft, t);
  if (modelPart) parts.push(modelPart);
  const effortPart = formatEffortHint(draft, t);
  if (effortPart) parts.push(effortPart);
  return parts.length > 0 ? parts.join(' · ') : undefined;
}
