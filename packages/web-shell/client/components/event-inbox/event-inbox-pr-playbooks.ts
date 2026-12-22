/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { OverviewPrSignalKind } from '../overview/overview-model';

type Translate = (
  key: string,
  vars?: Record<string, string | number>,
) => string;

export type InboxPrPlaybookId =
  | 'triple_fix'
  | 'fix_conflicts'
  | 'fix_ci_and_verify'
  | 'address_review';

export interface InboxPrPlaybookPreset {
  id: InboxPrPlaybookId;
  labelKey: string;
  promptKey: string;
}

export interface InboxPrModelOption {
  id: string;
  label: string;
}

export interface TransientModelSwitchOptions {
  persistDefault: false;
}

export type SetSessionModelTransient = (
  modelServiceId: string,
  options: TransientModelSwitchOptions,
) => Promise<unknown>;

export interface DispatchInboxPrPlaybookInput {
  prompt: string;
  modelServiceId?: string;
  currentModelId?: string;
  setSessionModel?: SetSessionModelTransient;
  sendPrompt: (prompt: string) => Promise<unknown>;
}

export type DispatchInboxPrPlaybookResult =
  | {
      ok: true;
      modelSwitched: boolean;
      appliedModelId?: string;
    }
  | {
      ok: false;
      stage: 'model_switch' | 'send_prompt';
      error: string;
    };

export const INBOX_PR_PLAYBOOKS: readonly InboxPrPlaybookPreset[] = [
  {
    id: 'triple_fix',
    labelKey: 'eventInbox.playbook.tripleFix',
    promptKey: 'eventInbox.playbook.tripleFixPrompt',
  },
  {
    id: 'fix_conflicts',
    labelKey: 'eventInbox.playbook.fixConflicts',
    promptKey: 'eventInbox.playbook.fixConflictsPrompt',
  },
  {
    id: 'fix_ci_and_verify',
    labelKey: 'eventInbox.playbook.fixCiAndVerify',
    promptKey: 'eventInbox.playbook.fixCiAndVerifyPrompt',
  },
  {
    id: 'address_review',
    labelKey: 'eventInbox.playbook.addressReview',
    promptKey: 'eventInbox.playbook.addressReviewPrompt',
  },
];

export function getInboxPrPlaybook(
  id: InboxPrPlaybookId,
): InboxPrPlaybookPreset {
  return (
    INBOX_PR_PLAYBOOKS.find((preset) => preset.id === id) ??
    INBOX_PR_PLAYBOOKS[0]!
  );
}

export function recommendInboxPrPlaybook(
  signalKind?: OverviewPrSignalKind,
): InboxPrPlaybookId {
  switch (signalKind) {
    case 'conflict':
      return 'fix_conflicts';
    case 'failingCi':
      return 'fix_ci_and_verify';
    case 'changesRequested':
    case 'unresolvedThreads':
      return 'address_review';
    default:
      return 'triple_fix';
  }
}

export function buildInboxPrPlaybookPrompt(
  playbookId: InboxPrPlaybookId,
  params: { prUrl: string; signalLabel: string },
  t: Translate,
): string {
  const preset = getInboxPrPlaybook(playbookId);
  return t(preset.promptKey, {
    pr: params.prUrl,
    name: params.signalLabel,
  });
}

export function normalizeInboxPrModelOptions(
  models: readonly InboxPrModelOption[] | undefined,
  defaultRepairModelId?: string,
): InboxPrModelOption[] {
  const seen = new Set<string>();
  const result: InboxPrModelOption[] = [];
  for (const model of models ?? []) {
    const id = model.id.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    result.push({ id, label: model.label.trim() || id });
  }
  const extra = defaultRepairModelId?.trim();
  if (extra && !seen.has(extra)) {
    result.unshift({ id: extra, label: extra });
  }
  return result;
}

function formatDispatchError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function dispatchInboxPrPlaybook(
  input: DispatchInboxPrPlaybookInput,
): Promise<DispatchInboxPrPlaybookResult> {
  const prompt = input.prompt.trim();
  if (!prompt) {
    return {
      ok: false,
      stage: 'send_prompt',
      error: 'Empty playbook prompt',
    };
  }

  const targetModel = input.modelServiceId?.trim() || undefined;
  const currentModel = input.currentModelId?.trim() || undefined;
  const needsModelSwitch = Boolean(targetModel && targetModel !== currentModel);

  if (needsModelSwitch && targetModel) {
    if (!input.setSessionModel) {
      return {
        ok: false,
        stage: 'model_switch',
        error: 'Transient model switching is unavailable on this daemon',
      };
    }
    try {
      await input.setSessionModel(targetModel, { persistDefault: false });
    } catch (error) {
      return {
        ok: false,
        stage: 'model_switch',
        error: formatDispatchError(error),
      };
    }
  }

  try {
    await input.sendPrompt(prompt);
  } catch (error) {
    return {
      ok: false,
      stage: 'send_prompt',
      error: formatDispatchError(error),
    };
  }

  return {
    ok: true,
    modelSwitched: needsModelSwitch,
    appliedModelId: needsModelSwitch ? targetModel : currentModel,
  };
}
