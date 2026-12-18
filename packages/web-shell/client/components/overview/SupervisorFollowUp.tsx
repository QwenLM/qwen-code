/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useRef, useState } from 'react';
import type { SessionSupervisorItem } from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { Checkbox } from '../ui/checkbox';
import { Textarea } from '../ui/textarea';
import { SupervisorIdentity } from './SupervisorIdentity';

interface Target {
  workspaceId: string;
  sessionId: string;
  version: string;
}

export type SupervisorFollowUpItem = SessionSupervisorItem;

export type SupervisorFollowUpResult =
  | 'sent'
  | 'stale'
  | 'busy'
  | 'watched'
  | 'unavailable'
  | 'failed';

export interface SupervisorFollowUpProps {
  workspaceId: string;
  items: readonly SupervisorFollowUpItem[];
  names?: ReadonlyMap<string, string>;
  recheckAndFollowUp?: (
    request: Target & { prompt: string },
  ) => Promise<SupervisorFollowUpResult>;
}

const statuses = [
  'pending',
  'sent',
  'stale',
  'busy',
  'watched',
  'unavailable',
  'failed',
  'unknown',
] as const;
type FollowUpStatus = (typeof statuses)[number];

function keyOf({ workspaceId, sessionId, version }: Target) {
  return JSON.stringify([workspaceId, sessionId, version]);
}

export function SupervisorFollowUp({
  workspaceId,
  items,
  names,
  recheckAndFollowUp,
}: SupervisorFollowUpProps) {
  const { t } = useI18n();
  const [results, setResults] = useState(
    new Map<string, Target & { status: FollowUpStatus }>(),
  );
  const attempted = useRef(new Set<string>());
  const local = new Map<string, SupervisorFollowUpItem | null>();
  for (const item of items) {
    if (
      item.workspaceId === workspaceId &&
      workspaceId.trim() &&
      item.sessionId.trim()
    ) {
      local.set(item.sessionId, local.has(item.sessionId) ? null : item);
    }
  }
  for (const row of results.values()) {
    if (row.workspaceId === workspaceId && row.status === 'pending') {
      local.delete(row.sessionId);
    }
  }
  const candidates = [...local.values()].filter(
    (item): item is SupervisorFollowUpItem =>
      item?.category === 'followup' &&
      item.canFollowUp === true &&
      !!item.version.trim() &&
      !results.has(keyOf(item)),
  );
  const feedback = [...results.values()].filter(
    (row) => row.workspaceId === workspaceId,
  );

  async function submit({ sessionId, version }: Target, prompt: string) {
    const target = { workspaceId, sessionId, version };
    const key = keyOf(target);
    if (!recheckAndFollowUp || attempted.current.has(key)) return;
    attempted.current.add(key);
    function report(status: FollowUpStatus) {
      setResults((previous) =>
        new Map(previous).set(key, { ...target, status }),
      );
    }
    report('pending');
    try {
      report(await recheckAndFollowUp({ ...target, prompt }));
    } catch {
      report('unknown');
    }
  }

  return (
    <section className="grid min-w-0 grid-cols-1 gap-2 text-sm [overflow-wrap:anywhere]">
      {candidates.length > 0 &&
        (recheckAndFollowUp ? (
          <Draft
            key={workspaceId}
            items={candidates}
            names={names}
            submit={submit}
          />
        ) : (
          <p>{t('supervisor.followUp.unavailable')}</p>
        ))}
      <div role="status">
        {feedback.map((row) => (
          <SupervisorIdentity
            key={keyOf(row)}
            workspaceId={workspaceId}
            sessionId={row.sessionId}
            version={row.version}
          >
            <bdi>{names?.get(row.sessionId) ?? row.sessionId.slice(0, 8)}</bdi>:{' '}
            {t(`supervisor.followUp.${row.status}`)}
          </SupervisorIdentity>
        ))}
      </div>
    </section>
  );
}

function selectionKey(item: SupervisorFollowUpItem) {
  return JSON.stringify([keyOf(item), item.reason, item.followUpIntent]);
}

function suggestionFor(
  intent: SupervisorFollowUpItem['followUpIntent'],
  t: ReturnType<typeof useI18n>['t'],
) {
  switch (intent) {
    case 'clarify_blocker':
      return t('supervisor.followUp.blocker');
    case 'check_delivery':
      return t('supervisor.followUp.delivery');
    default:
      return undefined;
  }
}

function Draft({
  items,
  names,
  submit,
}: {
  items: SupervisorFollowUpItem[];
  names: SupervisorFollowUpProps['names'];
  submit: (target: Target, prompt: string) => Promise<void>;
}) {
  const { t } = useI18n();
  const [selected, setSelected] = useState<string[]>([]);
  const [instruction, setInstruction] = useState<string | null>(null);
  const preview = instruction !== null;
  const keys = new Set(selected);
  const targets = items.filter((item) => keys.has(selectionKey(item)));
  const suggestion =
    targets.length === 1
      ? suggestionFor(targets[0].followUpIntent, t)
      : undefined;
  const stale = targets.length !== selected.length;
  if (stale) {
    setSelected(targets.map(selectionKey));
    setInstruction(null);
  }
  return (
    <>
      {(preview ? targets : items).map((item) => {
        const key = selectionKey(item);
        return (
          <SupervisorIdentity
            key={key}
            workspaceId={item.workspaceId}
            sessionId={item.sessionId}
            version={item.version}
          >
            <label className="flex min-h-10 items-center gap-2">
              {!preview && (
                <Checkbox
                  aria-label={names?.get(item.sessionId) ?? item.sessionId}
                  checked={keys.has(key)}
                  onCheckedChange={(checked) =>
                    setSelected(
                      checked
                        ? [...selected, key]
                        : selected.filter((value) => value !== key),
                    )
                  }
                />
              )}
              <bdi>
                {names?.get(item.sessionId) ?? item.sessionId.slice(0, 8)}
              </bdi>
            </label>
          </SupervisorIdentity>
        );
      })}
      {preview ? (
        <>
          {suggestion && instruction === '' && (
            <div className="flex flex-wrap items-center gap-2">
              <p>
                {t('supervisor.followUp.suggestion')}
                {suggestion}
              </p>
              <Button
                type="button"
                variant="outline"
                onClick={() =>
                  setInstruction((text) => (text === '' ? suggestion : text))
                }
              >
                {t('supervisor.followUp.useSuggestion')}
              </Button>
            </div>
          )}
          <label>
            {t('supervisor.followUp.instruction')}
            <Textarea
              value={instruction}
              maxLength={4000}
              onChange={(event) => setInstruction(event.target.value)}
            />
          </label>
          <p>{t('supervisor.followUp.warning')}</p>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="outline"
              onClick={() => setInstruction(null)}
            >
              {t('supervisor.followUp.cancel')}
            </Button>
            <Button
              type="button"
              disabled={stale || !instruction.trim()}
              onClick={() => {
                setInstruction(null);
                setSelected([]);
                const prompt = instruction.trim();
                for (const target of targets) void submit(target, prompt);
              }}
            >
              {t('supervisor.followUp.confirm')} ({targets.length})
            </Button>
          </div>
        </>
      ) : (
        <Button
          type="button"
          disabled={!targets.length}
          onClick={() => setInstruction('')}
        >
          {t('supervisor.followUp.preview')} ({targets.length})
        </Button>
      )}
    </>
  );
}
