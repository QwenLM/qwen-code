/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useI18n } from '../../i18n';
import { analyzeTrajectory } from '../../trajectory/trajectory-analysis';
import type { TrajectoryRow } from '../../trajectory/types';
import { Button } from '../ui/button';

const modes = ['time', 'tokens', 'context'] as const;

export function TrajectoryTrends({
  rows,
  onSelect,
  selectedKey,
  children,
}: {
  rows: readonly TrajectoryRow[] | undefined;
  onSelect: (key: string) => void;
  selectedKey: string | undefined;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const [mode, setMode] = useState<(typeof modes)[number]>('time');
  const [expanded, setExpanded] = useState(false);
  const selectedPoint = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    selectedPoint.current?.scrollIntoView({
      block: 'nearest',
      inline: 'nearest',
    });
  }, [mode, selectedKey]);
  const analysis = useMemo(() => analyzeTrajectory(rows), [rows]);
  const { insights } = analysis;
  const points = mode === 'time' ? [] : analysis[mode];
  const max = points.reduce(
    (peak, point) => Math.max(peak, point.value ?? 0),
    1,
  );
  const missing = t('trajectory.trend.missing');

  return (
    <>
      <div className="flex shrink-0 items-center gap-1 overflow-x-auto px-1 py-0.5">
        {modes.map((item) => (
          <Button
            key={item}
            size="xs"
            variant={mode === item ? 'secondary' : 'ghost'}
            className="px-1 text-[11px]"
            aria-pressed={mode === item}
            onClick={() => setMode(item)}
          >
            {t(`trajectory.trend.${item}`)}
          </Button>
        ))}
        <Button
          size="xs"
          variant="ghost"
          className="ms-auto px-1 text-[11px]"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? '▾' : '▸'} {t('trajectory.trend.insights')} (
          {insights.length})
        </Button>
      </div>
      {expanded && (
        <div className="max-h-28 shrink-0 overflow-auto border-b px-2 py-1 text-xs">
          <div className="text-muted-foreground">
            {t('trajectory.trend.scope')}
          </div>
          {insights.map(({ key, kind, evidence }) => (
            <Button
              key={`${kind}:${key}`}
              variant="ghost"
              size="xs"
              className="h-auto min-h-6 w-full flex-wrap justify-start gap-x-2 gap-y-0 px-1 text-start whitespace-normal"
              onClick={() => onSelect(key)}
            >
              <span className="text-muted-foreground font-normal">
                {t(`trajectory.trend.${kind}`)}
              </span>
              <span className="min-w-0 wrap-anywhere tabular-nums">
                {evidence}
              </span>
            </Button>
          ))}
        </div>
      )}
      {mode === 'time' ? (
        children
      ) : (
        <div className="flex h-[128px] shrink-0 flex-col border-b px-2 py-1 text-[11px]">
          <div className="text-muted-foreground">
            {t(`trajectory.trend.${mode}Source`)}
          </div>
          <div className="flex min-h-0 flex-1 items-stretch gap-1 overflow-x-auto">
            {!points.some((point) => point.value !== undefined)
              ? missing
              : points.map(({ key, value, label, compression }) => (
                  <button
                    type="button"
                    key={key}
                    ref={selectedKey === key ? selectedPoint : undefined}
                    aria-current={selectedKey === key}
                    className="flex min-w-10 shrink-0 cursor-pointer flex-col items-center rounded px-1 whitespace-nowrap tabular-nums hover:bg-muted focus-visible:outline-offset-[-2px] aria-current:bg-muted"
                    onClick={() => onSelect(key)}
                  >
                    <span>
                      {compression ?? value ?? (
                        <span aria-label={missing}>—</span>
                      )}
                    </span>
                    <span
                      className={`flex w-full flex-1 items-end justify-center ${
                        compression
                          ? 'border-s border-dashed border-border'
                          : ''
                      }`}
                      aria-hidden="true"
                    >
                      {value !== undefined && (
                        <span
                          className={`w-4 rounded-t-sm bg-[var(--agent-blue-500,var(--primary))] ${
                            selectedKey === key ? 'opacity-100' : 'opacity-80'
                          }`}
                          style={{ height: `${(value / max) * 100}%` }}
                        />
                      )}
                    </span>
                    <span>
                      {compression
                        ? `${label} ${t('trajectory.trend.compression')}`
                        : label}
                    </span>
                  </button>
                ))}
          </div>
        </div>
      )}
    </>
  );
}
