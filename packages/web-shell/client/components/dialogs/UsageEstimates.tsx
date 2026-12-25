/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useState } from 'react';
import type { DaemonUsageDashboard } from '@qwen-code/web-shell/daemon-react-sdk';
import type { GeneratedUiPage } from '../../generated-ui/use-generated-ui-analysis';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { ErrorBoundary } from '../ErrorBoundary';
import { UsageAnalysis } from './UsageAnalysis';
import { usageAnalysisMessages } from './usage-analysis-messages';

const modes = ['forecast', 'cost', 'cache', 'custom'] as const;
type Mode = (typeof modes)[number];

export function UsageEstimates({
  id,
  dashboard,
  host,
  refreshing,
  range,
  selectedDate,
}: {
  id: string;
  dashboard?: DaemonUsageDashboard;
  host?: Omit<GeneratedUiPage, 'usage'>;
  refreshing: boolean;
  range: GeneratedUiPage['usage']['range'];
  selectedDate?: string;
}) {
  const { language } = useI18n();
  const labels = usageAnalysisMessages[language];
  const [mode, setMode] = useState<Mode>('forecast');
  const [values, setValues] = useState({
    days: '30',
    growth: '0',
    input: '',
    cached: '',
    output: '',
    target: '80',
  });
  useEffect(() => {
    if (mode !== 'custom') return;
    const hide = () => {
      if (document.hidden) setMode('forecast');
    };
    document.addEventListener('visibilitychange', hide);
    return () => document.removeEventListener('visibilitychange', hide);
  }, [mode]);
  useEffect(() => {
    if (!host)
      setMode((current) => (current === 'custom' ? 'forecast' : current));
  }, [host]);
  const activeMode: Mode = mode === 'custom' && !host ? 'forecast' : mode;
  const custom = activeMode === 'custom' && host && (
    <ErrorBoundary
      key={JSON.stringify([
        host.baseUrl,
        host.workspace.id,
        host.workspace.workspaceGeneration,
        range,
        selectedDate,
      ])}
      label="usage-analysis"
      fallback={<p role="status">{labels.failed}</p>}
    >
      <UsageAnalysis
        id={`${id}-custom`}
        refreshing={refreshing && Boolean(dashboard)}
        request={host.request}
        page={
          dashboard
            ? { ...host, usage: { dashboard, range, date: dashboard.date } }
            : null
        }
      />
    </ErrorBoundary>
  );
  if (!dashboard)
    return (
      <section id={id} aria-label={labels.title} hidden>
        {custom}
      </section>
    );
  const { inputTokens, outputTokens, cachedTokens } = dashboard.summary;
  const cached = Math.min(inputTokens, cachedTokens);
  const complete = dashboard.recentDaily?.slice(-8, -1);
  const average =
    complete?.length === 7
      ? complete.reduce((sum, day) => sum + day.tokens, 0) / 7
      : undefined;
  const price = (key: 'input' | 'cached' | 'output') =>
    values[key] === '' ? NaN : Number(values[key]);
  const days = Number(values.days);
  const growth = Number(values.growth);
  const target = Number(values.target);
  const format = (value: number) =>
    value.toLocaleString(language, { maximumSignificantDigits: 9 });
  const result = () => {
    if (activeMode === 'forecast') {
      if (average === undefined) return labels.noHistory;
      const projected = Math.round(average * days * (1 + growth / 100));
      if (
        !Number.isInteger(days) ||
        days < 1 ||
        days > 365 ||
        !values.growth ||
        growth < -100 ||
        !Number.isSafeInteger(projected)
      )
        return labels.invalid;
      return `${labels.forecast}: ${projected.toLocaleString(language)} ${labels.tokensUnit}`;
    }
    const input = price('input'),
      read = price('cached'),
      output = price('output');
    const prices =
      activeMode === 'cache' ? [input, read] : [input, read, output];
    if (prices.some((value) => value < 0)) return labels.invalid;
    if (prices.some(Number.isNaN)) return labels.enterPrices;
    if (
      activeMode === 'cache' &&
      (!values.target || target < 0 || target > 100)
    )
      return labels.invalid;
    const amount =
      activeMode === 'cost'
        ? ((inputTokens - cached) * input +
            cached * read +
            outputTokens * output) /
          1_000_000
        : (((inputTokens * target) / 100 - cached) * (input - read)) /
          1_000_000;
    if (!Number.isFinite(amount)) return labels.invalid;
    return `${activeMode === 'cost' ? labels.cost : amount < 0 ? labels.extra : labels.cache}: ${format(Math.abs(amount))}`;
  };
  function field(key: keyof typeof values, min = 0, max?: number) {
    return (
      <label
        key={key}
        className="flex min-w-0 flex-col justify-end gap-1 text-xs text-muted-foreground"
      >
        {labels[key]}
        <Input
          className="text-foreground pointer-coarse:min-h-11"
          type="number"
          min={min}
          max={max}
          step={key === 'days' ? 1 : 'any'}
          value={values[key]}
          onChange={(event) =>
            setValues({ ...values, [key]: event.currentTarget.value })
          }
        />
      </label>
    );
  }
  return (
    <section
      id={id}
      aria-label={labels.title}
      className="flex min-w-0 flex-col gap-3 rounded-xl border bg-background p-3 text-sm"
    >
      <div className="flex flex-wrap gap-1">
        {modes.map((key) =>
          key === 'custom' && !host ? null : (
            <Button
              key={key}
              type="button"
              size="sm"
              variant={key === activeMode ? 'default' : 'ghost'}
              aria-pressed={key === activeMode}
              className="pointer-coarse:min-h-11"
              onClick={() => setMode(key)}
            >
              {labels[key]}
            </Button>
          ),
        )}
      </div>
      {custom || (
        <>
          <p className="text-xs text-muted-foreground">
            {activeMode === 'forecast'
              ? `${labels.average}: ${average === undefined ? '—' : `${format(average)} ${labels.tokensUnit}`}`
              : labels.prices}
          </p>
          <div className="grid grid-cols-2 gap-2 md:grid-cols-3">
            {activeMode === 'forecast' ? (
              <>
                {field('days', 1, 365)}
                {field('growth', -100)}
              </>
            ) : (
              <>
                {field('input')}
                {field('cached')}
                {activeMode === 'cost'
                  ? field('output')
                  : field('target', 0, 100)}
              </>
            )}
          </div>
          <output className="break-words font-medium tabular-nums">
            {result()}
          </output>
        </>
      )}
    </section>
  );
}
