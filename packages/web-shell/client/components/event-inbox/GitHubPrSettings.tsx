/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useState } from 'react';
import type { DaemonClient } from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { Input } from '../ui/input';

type Settings = Awaited<ReturnType<DaemonClient['inboxPrSettings']>>;
export function GitHubPrSettings({
  client,
  workspaces,
  lockedCwd,
}: {
  client: Pick<DaemonClient, 'inboxPrSettings'>;
  workspaces: readonly { id: string; cwd: string }[];
  lockedCwd?: string;
}) {
  const [result, setResult] = useState<{
    client: typeof client;
    value: Settings;
  }>();
  useEffect(() => {
    let live = true;
    setResult(undefined);
    if (client.inboxPrSettings)
      void client.inboxPrSettings().then(
        (value) => {
          if (live) setResult({ client, value });
        },
        () => {},
      );
    return () => {
      live = false;
    };
  }, [client]);
  return result?.client === client ? (
    <ReviewForm
      client={client}
      initial={result.value}
      workspaces={workspaces}
      lockedCwd={lockedCwd}
    />
  ) : null;
}

function ReviewForm({
  client,
  initial,
  workspaces,
  lockedCwd,
}: Parameters<typeof GitHubPrSettings>[0] & { initial: Settings }) {
  const { t } = useI18n();
  const [draft, setDraft] = useState(initial);
  const editable = workspaces.filter((w) => !lockedCwd || w.cwd === lockedCwd);
  const canEdit = (id: string) => editable.some((w) => w.id === id);
  const preserved = Object.entries(draft.repositories).filter(
    ([, id]) => lockedCwd && !canEdit(id),
  );
  const editableRows = (value: Settings) =>
    Object.entries(value.repositories).filter(
      ([, id]) => !lockedCwd || canEdit(id),
    );
  const [rows, setRows] = useState(() => editableRows(initial));
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const allRows = [...preserved, ...rows];
  const repositories = Object.fromEntries(
    allRows.map(([name, id]) => [name.trim().toLowerCase(), id]),
  );
  const invalid =
    (lockedCwd && !editable.length) ||
    rows.some(([, id]) => !canEdit(id)) ||
    Object.keys(repositories).length !== allRows.length ||
    allRows.some(
      ([repo, id]) =>
        !/^github\.com\/[a-z0-9][a-z0-9-]*\/(?!\.{1,2}$)[a-z0-9_.-]+$/i.test(
          repo.trim(),
        ) || !workspaces.some((w) => w.id === id),
    ) ||
    (draft.enabled &&
      (!allRows.length || !draft.models.includes(draft.modelServiceId)));
  return (
    <details className="rounded-md border p-2 text-sm">
      <summary className="cursor-pointer">
        {t('eventInbox.prTasks.title')} · /review
      </summary>
      <form
        onChange={() => setStatus('')}
        onSubmit={async (e) => {
          e.preventDefault();
          if (invalid || busy) return;
          setBusy(true);
          try {
            const { revision, enabled, modelServiceId, maxConcurrentTasks } =
              draft;
            const value = await client.inboxPrSettings({
              revision,
              enabled,
              modelServiceId,
              maxConcurrentTasks,
              repositories,
            });
            setDraft(value);
            setRows(editableRows(value));
            setStatus(t('eventInbox.prSettings.saved'));
          } catch {
            setStatus(t('eventInbox.prSettings.error'));
          } finally {
            setBusy(false);
          }
        }}
      >
        <fieldset
          disabled={busy}
          className="grid min-w-0 grid-cols-1 gap-2 py-2 [overflow-wrap:anywhere]"
        >
          <label>
            <input
              type="checkbox"
              checked={draft.enabled}
              onChange={(e) =>
                setDraft({ ...draft, enabled: e.target.checked })
              }
            />{' '}
            {t('eventInbox.prSettings.enable')}
          </label>
          <label>
            Flash{' '}
            <select
              className="max-w-full min-h-9 bg-background border rounded-md"
              value={draft.modelServiceId}
              onChange={(e) =>
                setDraft({ ...draft, modelServiceId: e.target.value })
              }
            >
              <option value="">—</option>
              {draft.models.map((id) => (
                <option key={id}>{id}</option>
              ))}
            </select>
          </label>
          {!draft.models.length && (
            <p>github-pr-operator.json · flashCatalog ∅</p>
          )}
          <label>
            {t('eventInbox.prSettings.limit')}
            <Input
              type="number"
              min={1}
              max={16}
              required
              value={draft.maxConcurrentTasks || ''}
              onChange={(e) =>
                setDraft({
                  ...draft,
                  maxConcurrentTasks: Number(e.target.value),
                })
              }
            />
          </label>
          {rows.map(([repo, id], i) => (
            <div key={i} className="flex flex-wrap gap-1">
              <Input
                required
                aria-label="GitHub"
                placeholder="github.com/owner/repo"
                value={repo}
                onChange={(e) =>
                  setRows(
                    rows.map((r, j) => (i === j ? [e.target.value, id] : r)),
                  )
                }
              />
              <select
                required
                aria-label={t('eventInbox.prTasks.workspace')}
                className="max-w-full bg-background border rounded-md"
                value={id}
                onChange={(e) =>
                  setRows(
                    rows.map((r, j) => (i === j ? [repo, e.target.value] : r)),
                  )
                }
              >
                <option value="">—</option>
                {editable.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.cwd}
                  </option>
                ))}
              </select>
              <Button
                type="button"
                variant="outline"
                aria-label={`− ${repo}`}
                onClick={() => setRows(rows.filter((_, j) => i !== j))}
              >
                −
              </Button>
            </div>
          ))}
          <Button
            type="button"
            variant="outline"
            onClick={() => setRows([...rows, ['', '']])}
          >
            + GitHub → {t('eventInbox.prTasks.workspace')}
          </Button>
          <Button
            className="h-auto whitespace-normal"
            type="submit"
            disabled={invalid}
          >
            {t('eventInbox.prSettings.save')}
          </Button>
        </fieldset>
        <span role="status">{status}</span>
      </form>
    </details>
  );
}
