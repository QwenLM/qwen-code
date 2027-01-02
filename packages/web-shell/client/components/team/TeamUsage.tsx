/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, useState } from 'react';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { getTeamCopy } from './team-copy';

interface Props {
  token: string;
  admin: boolean;
  onUnauthorized: () => void;
}

interface Counts {
  tokens: number;
  unknown: number;
  requests: number;
}

interface Row extends Counts {
  actorId: string;
  modelId: string;
  workspaceId: string;
}

interface Usage {
  month: string;
  rows: Row[];
  budgets: Array<{ actorId: string | null; tokens: number }>;
}

interface User {
  role: 'ADMIN' | 'MEMBER';
  actorId: string;
  username: string;
}

function sum(rows: Row[]): Counts {
  const total = { tokens: 0, unknown: 0, requests: 0 };
  for (const row of rows) {
    total.tokens += row.tokens;
    total.unknown += row.unknown;
    total.requests += row.requests;
  }
  return total;
}

export function TeamUsage(props: Props) {
  return <UsagePanel key={`${props.admin}:${props.token}`} {...props} />;
}

function UsagePanel({ token, admin, onUnauthorized }: Props) {
  const { language } = useI18n();
  const { usage: copy, members: labels, workspace } = getTeamCopy(language);
  const currentMonth = new Date().toISOString().slice(0, 7);
  const [selectedMonth, setMonth] = useState<string>();
  const month = selectedMonth ?? currentMonth;
  const [monthDraft, setMonthDraft] = useState(month);
  useEffect(() => {
    setMonthDraft(month);
  }, [month, currentMonth]);
  const [revision, setRevision] = useState(0);
  const [data, setData] = useState<Usage & { users: User[] }>();
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [target, setTarget] = useState('');
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const write = useRef<AbortController | null>(null);
  const unauthorized = useRef(onUnauthorized);
  useEffect(() => {
    unauthorized.current = onUnauthorized;
  }, [onUnauthorized]);

  function refresh() {
    setRevision((n) => n + 1);
  }

  useEffect(() => {
    window.addEventListener('qwen-team-usage', refresh);
    return () => {
      window.removeEventListener('qwen-team-usage', refresh);
      write.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (saving) return;
    const controller = new AbortController();
    const { signal } = controller;
    async function get<T>(url: string): Promise<T> {
      const response = await fetch(url, {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
        // Keep the default fetch mode: under Referrer-Policy: no-referrer,
        // WebKit sends Origin: null for mode: 'same-origin' and team auth
        // rejects null origins.
        redirect: 'error',
        cache: 'no-store',
        signal,
      });
      if (response.status === 401 && !signal.aborted) {
        controller.abort();
        unauthorized.current();
      }
      if (!response.ok) throw new Error();
      return response.json();
    }
    setLoading(true);
    setFailed(false);
    void Promise.all([
      get<Usage>(`/team/usage?month=${month}`),
      admin ? get<{ users: User[] }>('/team/users') : { users: [] },
    ])
      .then(([usage, { users }]) => {
        if (
          usage.month !== month ||
          !Array.isArray(usage.rows) ||
          !Array.isArray(usage.budgets) ||
          !Array.isArray(users)
        )
          throw new Error();
        if (!signal.aborted)
          setData({
            ...usage,
            users: users.filter((u) => u.role === 'MEMBER'),
          });
      })
      .catch(() => {
        if (!signal.aborted) {
          setData(undefined);
          setFailed(true);
        }
      })
      .finally(() => {
        if (!signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [admin, token, month, revision, saving]);

  async function save(tokens: number | null) {
    if (write.current || missingTarget) return;
    const controller = new AbortController();
    write.current = controller;
    setSaving(true);
    setSaveFailed(false);
    try {
      const response = await fetch('/team/usage/budget', {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ actorId: target || null, tokens }),
        redirect: 'error',
        cache: 'no-store',
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (response.status === 401) return unauthorized.current();
      if (!response.ok) throw new Error();
      setDraft('');
    } catch {
      if (!controller.signal.aborted) setSaveFailed(true);
    } finally {
      write.current = null;
      if (!controller.signal.aborted) setSaving(false);
    }
  }

  const usage = data?.month === month ? data : undefined;
  const names = new Map(usage?.users.map((u) => [u.actorId, u.username]));
  const budgets = new Map(usage?.budgets.map((b) => [b.actorId, b.tokens]));
  const groups = new Map<string, Row[]>();
  for (const row of usage?.rows ?? []) {
    if (!groups.has(row.actorId)) groups.set(row.actorId, []);
    groups.get(row.actorId)?.push(row);
  }
  for (const id of budgets.keys()) {
    if (id !== null && !groups.has(id)) groups.set(id, []);
  }
  const format = new Intl.NumberFormat(language);
  function counts({ tokens, unknown, requests }: Counts, budget?: number) {
    return (
      <div className="flex flex-wrap gap-x-3">
        <span>
          {copy.knownTokens(
            requests > 0 && requests === unknown ? '—' : format.format(tokens),
          )}
        </span>
        <span>{copy.unknownUsage(format.format(unknown))}</span>
        <span>{copy.requests(format.format(requests))}</span>
        {budget !== undefined && (
          <strong>
            {copy.monthlyBudget(format.format(budget))}
            {tokens >= budget && ` · ${copy.limitReached}`}
          </strong>
        )}
      </div>
    );
  }

  const title = admin ? copy.teamHeading : copy.myHeading;
  const validMonth = /^\d{4}-(0[1-9]|1[0-2])$/.test(monthDraft);
  function commitMonth() {
    if (validMonth)
      setMonth(monthDraft === currentMonth ? undefined : monthDraft);
    else setMonthDraft(month);
  }
  const missingTarget = !!target && !names.has(target);
  const valid =
    /^\d+$/.test(draft) &&
    Number.isSafeInteger(Number(draft)) &&
    Number(draft) > 0;
  return (
    <section
      aria-label={title}
      className="grid min-w-0 grid-cols-1 gap-3 p-4 text-sm text-foreground tabular-nums wrap-anywhere"
    >
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="me-auto text-base font-semibold">{title}</h2>
        <label className="flex min-w-0 items-center gap-2">
          <span className="shrink-0 whitespace-nowrap">UTC</span>
          <Input
            type="text"
            autoComplete="off"
            aria-label={copy.monthLabel}
            value={monthDraft}
            onChange={(e) => {
              const value = e.target.value;
              setMonthDraft(value);
              if (/^\d{4}-(0[1-9]|1[0-2])$/.test(value))
                setMonth(value === currentMonth ? undefined : value);
            }}
            onBlur={commitMonth}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                commitMonth();
              }
            }}
          />
        </label>
        <Button
          type="button"
          variant="outline"
          onClick={refresh}
          disabled={loading || saving}
        >
          {labels.refresh}
        </Button>
      </div>
      <div role="status">
        {loading && copy.loading}
        {usage && admin && counts(sum(usage.rows), budgets.get(null))}
        {usage && !usage.rows.length && copy.empty}
      </div>
      {failed && (
        <p role="alert" className="text-destructive">
          {copy.loadFailed}
        </p>
      )}
      {Array.from(groups, ([id, rows]) => (
        <div
          key={id}
          className="grid grid-cols-1 gap-1 border-t border-border pt-2"
        >
          {admin && <h3 className="font-semibold">{names.get(id) ?? id}</h3>}
          {counts(sum(rows), budgets.get(id))}
          {rows.map((row) => (
            <div
              key={JSON.stringify([row.workspaceId, row.modelId])}
              className="border-s-2 border-border ps-2 text-xs"
            >
              <div>{copy.rowScope(row.modelId, row.workspaceId)}</div>
              {counts(row)}
            </div>
          ))}
        </div>
      ))}
      {admin && usage && (
        <form
          className="flex flex-wrap items-end gap-2 border-t border-border pt-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (valid) void save(Number(draft));
          }}
        >
          <p className="w-full">{copy.budgetHint}</p>
          <label className="grid min-w-0 flex-1 basis-36 gap-1">
            {copy.budgetFor}
            <select
              className="h-8 min-w-0 rounded-lg border border-input bg-background px-2 text-foreground focus-visible:outline-ring"
              disabled={saving}
              value={target}
              onChange={(e) => {
                setTarget(e.target.value);
                setDraft('');
                setSaveFailed(false);
              }}
            >
              <option value="">{copy.team}</option>
              {missingTarget && (
                <option value={target} disabled>
                  {target}
                </option>
              )}
              {usage.users.map((u) => (
                <option key={u.actorId} value={u.actorId}>
                  {u.username}
                </option>
              ))}
            </select>
          </label>
          <label className="grid min-w-0 flex-1 basis-36 gap-1">
            {copy.monthlyTokensLabel}
            <Input
              inputMode="numeric"
              value={draft}
              disabled={saving}
              placeholder={budgets.get(target || null)?.toString()}
              aria-invalid={!!draft && !valid}
              onChange={(e) => setDraft(e.target.value)}
            />
          </label>
          <Button type="submit" disabled={saving || missingTarget || !valid}>
            {workspace.save}
          </Button>
          <Button
            type="button"
            variant="outline"
            disabled={saving || missingTarget || !budgets.has(target || null)}
            onClick={() => void save(null)}
          >
            {copy.removeBudget}
          </Button>
          {saveFailed && <p role="alert">{copy.saveFailed}</p>}
        </form>
      )}
    </section>
  );
}
