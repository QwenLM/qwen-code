/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { getTeamCopy } from './team-copy';
import styles from './TeamWorkspaces.module.css';

interface Props {
  token: string;
  onUnauthorized: () => void;
}

interface Model {
  id: string;
  model: string;
  legacy: boolean;
  actorIds: string[];
}

interface User {
  actorId: string;
  username: string;
  role: 'ADMIN' | 'MEMBER';
  enabled: boolean;
}

export function TeamModels(props: Props) {
  return <ModelPanel key={props.token} {...props} />;
}

function ModelPanel({ token, onUnauthorized }: Props) {
  const {
    models: copy,
    members: labels,
    workspace,
  } = getTeamCopy(useI18n().language);
  const id = useId();
  const [models, setModels] = useState<Model[]>();
  const [members, setMembers] = useState<User[]>([]);
  const [busy, setBusy] = useState(true);
  const [failed, setFailed] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [saved, setSaved] = useState('');
  const request = useRef<AbortController | null>(null);
  const unauthorized = useRef(onUnauthorized);
  useEffect(() => {
    unauthorized.current = onUnauthorized;
  }, [onUnauthorized]);

  const run = useCallback(
    async (grant?: {
      user: User;
      modelIds: string[];
      expectedModelIds: string[];
    }) => {
      request.current?.abort();
      const controller = new AbortController();
      request.current = controller;
      const { signal } = controller;
      setBusy(true);
      setFailed(false);
      setConflict(false);
      setSaved('');
      async function send(path: string, body?: object) {
        const response = await fetch(path, {
          method: body ? 'PUT' : 'GET',
          headers: {
            Authorization: `Bearer ${token}`,
            ...(body && { 'Content-Type': 'application/json' }),
          },
          body: JSON.stringify(body),
          signal,
          // Keep the default fetch mode: under Referrer-Policy: no-referrer,
          // WebKit sends Origin: null for mode: 'same-origin' and team auth
          // rejects null origins.
          redirect: 'error',
          cache: 'no-store',
        });
        signal.throwIfAborted();
        if (response.status === 401) unauthorized.current();
        if (!response.ok && !(body && response.status === 409))
          throw new Error();
        return response;
      }
      async function readModels() {
        const { models }: { models: Model[] } = await (
          await send('/team/models')
        ).json();
        signal.throwIfAborted();
        if (!Array.isArray(models)) throw new Error();
        return models;
      }
      try {
        if (grant) {
          const response = await send('/team/models', {
            actorId: grant.user.actorId,
            modelIds: grant.modelIds,
            expectedModelIds: grant.expectedModelIds,
          });
          if (response.status === 409) {
            setModels(await readModels());
            setConflict(true);
            return;
          }
          if (response.status !== 204) throw new Error();
          signal.throwIfAborted();
          setModels((current) =>
            current?.map((model) => {
              if (model.legacy) return model;
              const actorIds = model.actorIds.filter(
                (actorId) => actorId !== grant.user.actorId,
              );
              if (grant.modelIds.includes(model.id))
                actorIds.push(grant.user.actorId);
              return { ...model, actorIds };
            }),
          );
          setSaved(grant.user.username);
        } else {
          setModels(undefined);
          const models = await readModels();
          const { users }: { users: User[] } = await (
            await send('/team/users')
          ).json();
          signal.throwIfAborted();
          if (!Array.isArray(users)) throw new Error();
          setMembers(users.filter((user) => user.role === 'MEMBER'));
          setModels(models);
        }
      } catch {
        if (!signal.aborted) setFailed(true);
      } finally {
        if (!signal.aborted) setBusy(false);
      }
    },
    [token],
  );

  useEffect(() => {
    void run();
    return () => request.current?.abort();
  }, [run]);

  const catalog = models?.filter((model) => !model.legacy);
  const { save } = workspace;
  return (
    <section className={styles.panel} aria-labelledby={id}>
      <div className={styles.row}>
        <h2 id={id} className="text-base font-semibold">
          {copy.heading}
        </h2>
        <Button
          type="button"
          variant="outline"
          disabled={busy}
          onClick={() => void run()}
        >
          {labels.refresh}
        </Button>
      </div>
      <div role="status">
        {busy ? labels.working : saved && copy.saved(saved)}
      </div>
      {failed && (
        <p role="alert" className="text-destructive">
          {labels.failure}
        </p>
      )}
      {conflict && (
        <p role="alert" className="text-destructive">
          {copy.conflict}
        </p>
      )}
      {models
        ?.filter((model) => model.legacy)
        .map(({ id, model }) => (
          <p key={id}>
            {model} ({id}) · {copy.legacyFixed}
          </p>
        ))}
      {catalog?.length === 0 && <p>{copy.emptyCatalog}</p>}
      {!!catalog?.length && !members.length && <p>{labels.noMembers}</p>}
      {!!catalog?.length &&
        members.map((user) => {
          const expectedModelIds = catalog
            .filter(({ actorIds }) => actorIds.includes(user.actorId))
            .map(({ id }) => id);
          return (
            <form
              key={user.actorId}
              className={styles.row}
              onChange={() => setSaved('')}
              onSubmit={(event) => {
                event.preventDefault();
                if (busy) return;
                const modelIds = new FormData(event.currentTarget)
                  .getAll('model')
                  .map(String);
                void run({ user, modelIds, expectedModelIds });
              }}
            >
              <fieldset
                key={JSON.stringify(expectedModelIds)}
                className="min-w-0 flex-1"
                disabled={busy}
              >
                <legend className="font-semibold">
                  {user.username}
                  {!user.enabled && ` (${labels.disabled})`}
                </legend>
                {catalog.map(({ id, model, actorIds }) => (
                  <label key={id} className="flex min-h-10 items-center gap-2">
                    <input
                      type="checkbox"
                      name="model"
                      value={id}
                      defaultChecked={actorIds.includes(user.actorId)}
                    />
                    <span>
                      {model} ({id})
                    </span>
                  </label>
                ))}
              </fieldset>
              <Button
                type="submit"
                variant="outline"
                disabled={busy}
                aria-label={`${save}: ${user.username}`}
              >
                {save}
              </Button>
            </form>
          );
        })}
    </section>
  );
}
