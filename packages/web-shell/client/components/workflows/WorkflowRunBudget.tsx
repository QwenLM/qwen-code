/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { useState } from 'react';
import type { DaemonWorkflowActionInput } from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { Input } from '../ui/input';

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
  const zh = language.startsWith('zh');
  const labels = zh
    ? ['代理总数', '并发数', '输出 token']
    : ['Max agents', 'Concurrency', 'Output tokens'];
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
      <legend className="font-medium">
        {zh
          ? '仅本次运行 · 资源上限与模型'
          : 'This run only · Limits and model'}
      </legend>
      <div className="grid grid-cols-3 gap-2">
        {keys.map((key, i) => (
          <label key={key} className="grid min-w-0 gap-1 text-xs">
            {labels[i]}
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
          {zh
            ? '请填写正安全整数或留空。'
            : 'Enter positive safe integers or leave blank.'}
        </p>
      )}
      <p className="text-xs text-muted-foreground">
        {zh
          ? '留空沿用宿主限制，只能收紧。已报告输出达限后停止新派发，在途代理仍可超支。'
          : 'Blank keeps host limits. Only stricter limits apply. Reported output at the limit blocks new dispatches; in-flight agents can overshoot.'}
      </p>
      {models.length > 0 && (
        <>
          <label className="grid min-w-0 gap-1">
            {zh ? '默认代理模型' : 'Default agent model'}
            <select
              className="h-9 w-full min-w-0 rounded-md border bg-background px-2"
              value={draft.defaultModel}
              onChange={(e) => update('defaultModel', e.target.value)}
            >
              <option value="">
                {zh ? '沿用原设置' : 'Keep existing settings'}
              </option>
              {models.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
          </label>
          <p className="text-xs text-muted-foreground">
            {zh
              ? '仅用于未指定模型或代理类型的调用，不保证降低费用。'
              : 'Only for calls without a model or agent type. Savings are not guaranteed.'}
          </p>
        </>
      )}
    </fieldset>
  );
}
