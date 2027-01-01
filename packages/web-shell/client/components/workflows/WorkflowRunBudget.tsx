/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import type { DaemonWorkflowActionInput } from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { Input } from '../ui/input';
import { workflowPreviewMessages } from './workflow-preview-messages';

export type RunBudget = NonNullable<DaemonWorkflowActionInput['budget']>;
const keys = ['maxAgents', 'concurrency', 'maxOutputTokens'] as const;
export const emptyRunBudget = {
  maxAgents: '',
  concurrency: '',
  maxOutputTokens: '',
  defaultModel: '',
};

function invalid(value: string) {
  return (
    value !== '' &&
    (!/^\d+$/.test(value) ||
      !Number.isSafeInteger(Number(value)) ||
      Number(value) < 1)
  );
}

export function parseRunBudget(draft: typeof emptyRunBudget) {
  const budget: RunBudget = {};
  for (const key of keys) {
    if (invalid(draft[key])) return null;
    if (draft[key]) budget[key] = Number(draft[key]);
  }
  if (draft.defaultModel) budget.defaultModel = draft.defaultModel;
  return Object.keys(budget).length ? budget : undefined;
}

export function WorkflowRunBudget({
  draft,
  models,
  modelUnavailable,
  onChange,
}: {
  draft: typeof emptyRunBudget;
  models: string[];
  modelUnavailable: boolean;
  onChange: (draft: typeof emptyRunBudget) => void;
}) {
  const { language } = useI18n();
  const copy = workflowPreviewMessages(language);
  return (
    <fieldset className="min-w-0 space-y-2">
      <legend className="font-medium">{copy.limits}</legend>
      <div className="grid grid-cols-3 gap-2">
        {keys.map((key) => (
          <label key={key} className="grid min-w-0 gap-1 text-xs">
            {copy[key]}
            <Input
              inputMode="numeric"
              value={draft[key]}
              aria-invalid={invalid(draft[key])}
              onChange={(e) => onChange({ ...draft, [key]: e.target.value })}
            />
          </label>
        ))}
      </div>
      {keys.some((key) => invalid(draft[key])) && (
        <p role="alert" className="text-destructive">
          {copy.invalidLimit}
        </p>
      )}
      <p className="text-xs text-muted-foreground">{copy.limitNotice}</p>
      {(models.length > 0 || modelUnavailable) && (
        <>
          <label className="grid min-w-0 gap-1">
            {copy.defaultModel}
            <select
              className="h-9 w-full min-w-0 rounded-md border bg-background px-2"
              value={draft.defaultModel}
              aria-invalid={modelUnavailable}
              onChange={(e) =>
                onChange({ ...draft, defaultModel: e.target.value })
              }
            >
              <option value="">{copy.keepModel}</option>
              {modelUnavailable && (
                <option disabled value={draft.defaultModel}>
                  {draft.defaultModel}
                </option>
              )}
              {models.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
          </label>
          {modelUnavailable ? (
            <p role="alert" className="text-destructive">
              {copy.modelUnavailable}
            </p>
          ) : (
            <p className="text-xs text-muted-foreground">{copy.modelNotice}</p>
          )}
        </>
      )}
    </fieldset>
  );
}
