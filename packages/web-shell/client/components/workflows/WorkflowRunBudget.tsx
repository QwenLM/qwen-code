/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { useState } from 'react';
import type { DaemonWorkflowActionInput } from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { Input } from '../ui/input';
import { workflowPreviewMessages } from './workflow-preview-messages';

export type RunBudget = NonNullable<DaemonWorkflowActionInput['budget']>;
const keys = ['maxAgents', 'concurrency', 'maxOutputTokens'] as const;

export function WorkflowRunBudget({
  models,
  onChange,
}: {
  models: string[];
  onChange: (budget: RunBudget | undefined | null) => void;
}) {
  const { language } = useI18n();
  const copy = workflowPreviewMessages(language);
  const [draft, setDraft] = useState({
    maxAgents: '',
    concurrency: '',
    maxOutputTokens: '',
    defaultModel: '',
  });
  const invalid = (value: string) =>
    value !== '' &&
    (!/^\d+$/.test(value) ||
      !Number.isSafeInteger(Number(value)) ||
      Number(value) < 1);
  function update(key: keyof RunBudget, value: string) {
    const next = { ...draft, [key]: value };
    setDraft(next);
    const budget: RunBudget = {};
    for (const k of keys) {
      if (invalid(next[k])) return onChange(null);
      if (next[k]) budget[k] = Number(next[k]);
    }
    if (next.defaultModel) budget.defaultModel = next.defaultModel;
    onChange(Object.keys(budget).length ? budget : undefined);
  }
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
              onChange={(e) => update(key, e.target.value)}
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
      {models.length > 0 && (
        <>
          <label className="grid min-w-0 gap-1">
            {copy.defaultModel}
            <select
              className="h-9 w-full min-w-0 rounded-md border bg-background px-2"
              value={draft.defaultModel}
              onChange={(e) => update('defaultModel', e.target.value)}
            >
              <option value="">{copy.keepModel}</option>
              {models.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
          </label>
          <p className="text-xs text-muted-foreground">{copy.modelNotice}</p>
        </>
      )}
    </fieldset>
  );
}
