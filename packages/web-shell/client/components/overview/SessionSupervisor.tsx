/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import {
  SESSION_SUPERVISOR_LIMIT,
  type DaemonWorkspaceCapability,
  type SessionSupervisorItem,
} from '@qwen-code/sdk/daemon';
import { useWorkspace } from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import type { SessionCard } from './overview-model';
import { SupervisorFollowUp } from './SupervisorFollowUp';
import {
  SupervisorIdentity,
  supervisorNames,
  workspaceSuffix,
} from './SupervisorIdentity';
import { SupervisorResults } from './SupervisorResults';
import {
  readSupervisorModel,
  rememberSupervisorModel,
  supervisorModelKey,
  supervisorModels,
  type SupervisorModel,
} from './supervisor-model';

interface Props {
  cards: SessionCard[];
  onOpen: (card: SessionCard) => void;
}

const selectionLimit = 100;
const selectStyle =
  'min-h-10 w-full min-w-0 rounded-md border bg-background px-2';

export function SessionSupervisor({
  workspaces,
  cards,
  onOpen,
  unavailable,
}: Props & {
  workspaces: readonly DaemonWorkspaceCapability[];
  unavailable: boolean;
}) {
  const { t } = useI18n();
  const [id, setId] = useState('');
  const local = cards.filter(
    (card) =>
      card.sourceType !== 'standalone' &&
      card.worktree?.worktreeRemoved === undefined,
  );
  const choices = workspaces.filter(
    (ws) =>
      ws.trusted === true &&
      !ws.kind &&
      ws.id &&
      (ws.id === id || local.some((card) => card.workspaceCwd === ws.cwd)),
  );
  const selected = choices.find((ws) => ws.id === id);
  if (unavailable || !choices.length)
    return <p role="status">{t('supervisor.unavailable')}</p>;
  return (
    <>
      <SupervisorIdentity
        workspaceId={selected ? `${selected.cwd} · ${selected.id}` : ''}
      >
        <select
          className={selectStyle}
          style={{ contain: 'paint' }}
          aria-label={t('supervisor.workspace')}
          value={selected?.id ?? ''}
          onChange={(e) => setId(e.target.value)}
        >
          <option value="">{t('supervisor.workspace')}</option>
          {choices.map((ws) => (
            <option key={ws.id} value={ws.id}>
              {workspaceSuffix(ws.cwd, choices)}
            </option>
          ))}
        </select>
      </SupervisorIdentity>
      {selected && (
        <WorkspaceTriage
          key={JSON.stringify([
            selected.id,
            selected.cwd,
            selected.workspaceGeneration,
          ])}
          workspace={selected}
          cards={local.filter((card) => card.workspaceCwd === selected.cwd)}
          onOpen={onOpen}
        />
      )}
    </>
  );
}

function evidence(card: SessionCard) {
  return JSON.stringify([
    card.updatedAt,
    card.status,
    card.hasActivePrompt === true,
    card.pendingPromptCount,
    card.hasRunningBackgroundTasks,
    card.prs?.map((pr) => [pr.url, pr.state]),
  ]);
}

function WorkspaceTriage({
  workspace,
  cards,
  onOpen,
}: Props & { workspace: DaemonWorkspaceCapability }) {
  const { client, baseUrl } = useWorkspace();
  const { t } = useI18n();
  const preferenceKey = useMemo(
    () => supervisorModelKey(baseUrl, workspace.id, workspace.cwd),
    [baseUrl, workspace.id, workspace.cwd],
  );
  const [models, setModels] = useState<SupervisorModel[]>();
  const [choice, setChoice] = useState<string | null>(null);
  const model = models?.find((m) => m.fingerprint === choice);
  const [ids, setIds] = useState<string[]>([]);
  const [result, setResult] = useState<SessionSupervisorItem[]>();
  const [snapshot, setSnapshot] = useState<Map<string, string>>();
  const [pending, setPending] = useState(false);
  const [progress, setProgress] = useState<{
    roundId?: string;
    failed: Map<
      string,
      'rateLimited' | 'timeout' | 'unavailable' | 'invalid' | 'request'
    >;
    done: number;
    cancelled: boolean;
    incompatible?: boolean;
  }>();
  const request = useRef<AbortController | null>(null);
  useEffect(() => {
    let active = true;
    setModels(undefined);
    setChoice(null);
    setIds([]);
    setResult(undefined);
    setPending(false);
    setProgress(undefined);
    void client
      .workspaceById(workspace.id)
      .workspaceProviders()
      .then((data) => {
        if (!active) return;
        const available = supervisorModels(data, workspace.cwd);
        setModels(available);
        if (available.length) setChoice(readSupervisorModel(preferenceKey));
      })
      .catch(() => {
        if (active) setModels([]);
      });
    return () => {
      active = false;
      request.current?.abort();
      request.current = null;
    };
  }, [client, workspace.id, workspace.cwd, preferenceKey]);

  function reset() {
    request.current?.abort();
    request.current = null;
    setPending(false);
    setResult(undefined);
    setSnapshot(undefined);
    setProgress(undefined);
  }
  const byId = new Map(cards.map((card) => [card.sessionId, card]));
  const missing = ids.filter((id) => !byId.has(id));
  // Once changed, evidence stays invalid even if activity returns to idle.
  if (snapshot) {
    const current = new Map(
      [...snapshot].filter(([id, value]) => {
        const card = byId.get(id);
        return card && evidence(card) === value;
      }),
    );
    if (current.size !== snapshot.size) setSnapshot(current);
  }
  function cancel() {
    request.current?.abort();
    request.current = null;
    setPending(false);
    setProgress((prev) => prev && { ...prev, cancelled: true });
  }
  async function run(retry = false) {
    if (request.current || !model || !ids.length || (!retry && missing.length))
      return;
    const previous = retry ? progress : undefined;
    const targets = previous ? [...previous.failed.keys()] : ids;
    if (!previous) setResult(undefined);
    else
      setResult((prev) =>
        prev?.filter((item) => !previous.failed.has(item.sessionId)),
      );
    const nextSnapshot = new Map(previous ? snapshot : undefined);
    for (const id of targets) nextSnapshot.set(id, evidence(byId.get(id)!));
    setSnapshot(nextSnapshot);
    const controller = new AbortController();
    request.current = controller;
    setPending(true);
    let roundId =
      previous?.roundId ??
      (ids.length > SESSION_SUPERVISOR_LIMIT ? 'new' : undefined);
    let done = previous?.done ?? 0;
    const failed = new Map(previous?.failed);
    const cancelled = previous?.cancelled ?? false;
    const update = () =>
      setProgress({ roundId, done, failed: new Map(failed), cancelled });
    update();
    for (
      let start = 0;
      start < targets.length;
      start += SESSION_SUPERVISOR_LIMIT
    ) {
      const sessionIds = targets.slice(start, start + SESSION_SUPERVISOR_LIMIT);
      let limited = false;
      try {
        const response = await client.triageSessions(
          workspace.id,
          {
            modelServiceId: model.id,
            registryRouteKey: model.registryRouteKey,
            sessionIds,
            ...(roundId && { roundId }),
          },
          controller.signal,
        );
        if (controller.signal.aborted) return;
        // Embedded shells may receive a legacy SDK that drops roundId.
        const failures = response.items.flatMap(({ sessionId, diagnostic }) =>
          diagnostic &&
          diagnostic !== 'insufficient' &&
          diagnostic !== 'uncertain'
            ? [{ sessionId, diagnostic }]
            : [],
        );
        if (
          (roundId || failures.length) &&
          (!response.roundId ||
            response.roundId === 'new' ||
            (roundId && roundId !== 'new' && response.roundId !== roundId))
        ) {
          setProgress({ done, failed, cancelled, incompatible: true });
          break;
        }
        roundId = response.roundId;
        setResult((prev) => [...(prev ?? []), ...response.items]);
        done += sessionIds.length - failures.length;
        for (const id of sessionIds) failed.delete(id);
        for (const { sessionId, diagnostic } of failures) {
          failed.set(sessionId, diagnostic);
          if (diagnostic === 'rateLimited') limited = true;
        }
      } catch (error) {
        if (controller.signal.aborted) return;
        const status =
          error && typeof error === 'object' && 'status' in error
            ? error.status
            : undefined;
        const body =
          error && typeof error === 'object' && 'body' in error
            ? error.body
            : undefined;
        limited =
          status === 429 ||
          !!(
            body &&
            typeof body === 'object' &&
            'diagnostic' in body &&
            body.diagnostic === 'rateLimited'
          );
        const code = limited
          ? 'rateLimited'
          : status === 504 ||
              status === 408 ||
              (error instanceof DOMException && error.name === 'TimeoutError')
            ? 'timeout'
            : status === 502 || status === 503 || error instanceof TypeError
              ? 'unavailable'
              : 'request';
        for (const id of sessionIds) failed.set(id, code);
      }
      if (limited) {
        for (const id of targets.slice(start + sessionIds.length))
          failed.set(id, 'rateLimited');
        update();
        break;
      }
      update();
    }
    request.current = null;
    setPending(false);
  }
  const failedIds = [...(progress?.failed.keys() ?? [])];
  function pick(filter: 'recent' | 'idle' | 'openPr' | 'clear') {
    const now = Date.now();
    reset();
    setIds(
      [...byId.values()]
        .filter((card) => {
          if (filter === 'recent') {
            const age = now - Date.parse(card.updatedAt ?? '');
            return age >= 0 && age <= 86_400_000;
          }
          if (filter === 'idle')
            return (
              card.status === 'idle' &&
              !card.hasActivePrompt &&
              !card.hasRunningBackgroundTasks &&
              !card.pendingPromptCount
            );
          return (
            filter === 'openPr' && card.prs?.some((pr) => pr.state === 'open')
          );
        })
        .slice(0, selectionLimit)
        .map((card) => card.sessionId),
    );
  }
  if (!models?.length)
    return (
      <p role="status">
        {t(models ? 'supervisor.noModels' : 'supervisor.loading')}
      </p>
    );
  const names = supervisorNames(byId, missing, t('supervisor.stale'));
  return (
    <>
      <select
        className={selectStyle}
        style={{ contain: 'paint' }}
        aria-label={t('supervisor.model')}
        value={model?.registryRouteKey ?? ''}
        onChange={(e) => {
          const next = models.find(
            (m) => m.registryRouteKey === e.target.value,
          );
          reset();
          setChoice(next?.fingerprint ?? null);
          rememberSupervisorModel(preferenceKey, next);
        }}
      >
        <option value="">{t('supervisor.model')}</option>
        {models.map((m) => (
          <option key={m.registryRouteKey} value={m.registryRouteKey}>
            {m.label}
          </option>
        ))}
      </select>
      {choice !== null && !model && (
        <p role="status" className="text-sm text-muted-foreground">
          {t('supervisor.modelUnavailable')}
        </p>
      )}
      <p>
        {t('supervisor.coverage')}: {byId.size}
      </p>
      <div className="flex flex-wrap gap-1">
        {(['recent', 'idle', 'openPr', 'clear'] as const).map((filter) => (
          <Button
            key={filter}
            type="button"
            variant="outline"
            disabled={pending}
            onClick={() => pick(filter)}
          >
            {t(`supervisor.${filter}`)}
          </Button>
        ))}
      </div>
      <div className="max-h-[30vh] overflow-y-auto rounded-md border px-2">
        {[...byId.keys(), ...missing].map((id) => {
          const checked = ids.includes(id);
          return (
            <SupervisorIdentity
              key={id}
              workspaceId={workspace.id}
              sessionId={id}
            >
              <label className="flex min-h-10 items-center gap-2">
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={
                    pending || (!checked && ids.length >= selectionLimit)
                  }
                  onChange={() => {
                    reset();
                    setIds(
                      checked
                        ? ids.filter((other) => other !== id)
                        : [...ids, id],
                    );
                  }}
                />
                <bdi>{names.get(id)}</bdi>
              </label>
            </SupervisorIdentity>
          );
        })}
      </div>
      <p>{t('supervisor.notice')}</p>
      <Button
        type="button"
        disabled={pending || !model || !ids.length || !!missing.length}
        onClick={() => run()}
      >
        {t(pending ? 'supervisor.loading' : 'supervisor.run')} ({ids.length}/
        {selectionLimit})
      </Button>
      {progress && (
        <p role="status">
          {t('supervisor.progress')} {progress.done}/{ids.length}
          {progress.cancelled &&
            ` · ${t('supervisor.cancelled')} ${ids.length - progress.done - failedIds.length}`}
        </p>
      )}
      {pending && (
        <Button type="button" variant="outline" onClick={cancel}>
          {t('supervisor.cancel')}
        </Button>
      )}
      {progress?.incompatible && (
        <p role="alert">{t('supervisor.incompatible')}</p>
      )}
      {!pending && !progress?.incompatible && failedIds.length > 0 && (
        <>
          <p role="alert">
            {[...new Set(progress?.failed.values())]
              .map((code) =>
                t(
                  code === 'request'
                    ? 'supervisor.failure'
                    : `supervisor.diagnostic.${code}`,
                ),
              )
              .join(' · ')}
          </p>
          <Button
            type="button"
            variant="outline"
            disabled={failedIds.some((id) => !byId.has(id))}
            onClick={() => run(true)}
          >
            {t('supervisor.retry')} ({failedIds.length})
          </Button>
        </>
      )}
      {result && (
        <SupervisorResults
          workspaceId={workspace.id}
          names={names}
          cards={byId}
          ids={ids}
          result={result}
          snapshot={snapshot}
          onOpen={onOpen}
        />
      )}
      {result && (
        <fieldset className="min-w-0" disabled={pending}>
          <SupervisorFollowUp
            names={names}
            workspaceId={workspace.id}
            items={result.filter((item) => snapshot?.has(item.sessionId))}
            recheckAndFollowUp={({ workspaceId, sessionId, version, prompt }) =>
              client.followUpSession(workspaceId, {
                sessionId,
                version,
                prompt,
                confirmed: true,
              })
            }
          />
        </fieldset>
      )}
    </>
  );
}
