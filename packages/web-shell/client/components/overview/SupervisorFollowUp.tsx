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

const labels = {
  pending: ['Checking…', '复核中…'],
  sent: ['Sent', '已发送'],
  stale: ['Out of date', '已过期'],
  busy: ['Busy', '忙碌中'],
  watched: ['Already watched', '已看守'],
  unavailable: ['Recheck unavailable', '无法复核'],
  failed: ['Failed', '失败'],
  unknown: ['Delivery unknown', '投递结果未知'],
};

function keyOf({ workspaceId, sessionId, version }: Target) {
  return JSON.stringify([workspaceId, sessionId, version]);
}

export function SupervisorFollowUp({
  workspaceId,
  items,
  names,
  recheckAndFollowUp,
}: SupervisorFollowUpProps) {
  const { language } = useI18n();
  const zh = language === 'zh-CN';
  const [results, setResults] = useState(
    new Map<string, Target & { status: keyof typeof labels }>(),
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
    function report(status: keyof typeof labels) {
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
            zh={zh}
            submit={submit}
          />
        ) : (
          <p>{labels.unavailable[zh ? 1 : 0]}</p>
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
            {labels[row.status]?.[zh ? 1 : 0] ?? labels.unknown[zh ? 1 : 0]}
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
  zh: boolean,
) {
  switch (intent) {
    case 'clarify_blocker':
      return zh
        ? '请说明当前阻碍和需要我补充的信息，不要做任何更改。'
        : 'Describe the current blocker and what input you need. Do not make changes.';
    case 'check_delivery':
      return zh
        ? '请对照原目标列出已交付和未完成的事项，不要做任何更改。'
        : 'List what was delivered and what remains against the original goal. Do not make changes.';
    default:
      return undefined;
  }
}

function Draft({
  items,
  names,
  zh,
  submit,
}: {
  items: SupervisorFollowUpItem[];
  names: SupervisorFollowUpProps['names'];
  zh: boolean;
  submit: (target: Target, prompt: string) => Promise<void>;
}) {
  const [selected, setSelected] = useState<string[]>([]);
  const [instruction, setInstruction] = useState<string | null>(null);
  const preview = instruction !== null;
  const warning = zh
    ? '跟进使用原会话的工具权限，并非只读。'
    : 'Follow-up uses the original session’s tool permissions and is not read-only.';
  const keys = new Set(selected);
  const targets = items.filter((item) => keys.has(selectionKey(item)));
  const suggestion =
    targets.length === 1
      ? suggestionFor(targets[0].followUpIntent, zh)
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
                {zh ? '建议：' : 'Suggestion: '}
                {suggestion}
              </p>
              <Button
                type="button"
                variant="outline"
                onClick={() =>
                  setInstruction((text) => (text === '' ? suggestion : text))
                }
              >
                {zh ? '采用建议' : 'Use suggestion'}
              </Button>
            </div>
          )}
          <label>
            {zh ? '发送给以上会话的指令' : 'Instruction for the sessions above'}
            <Textarea
              value={instruction}
              maxLength={4000}
              onChange={(event) => setInstruction(event.target.value)}
            />
          </label>
          <p>{warning}</p>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="outline"
              onClick={() => setInstruction(null)}
            >
              {zh ? '取消' : 'Cancel'}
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
              {zh ? '确认复核并跟进' : 'Confirm recheck and follow-up'} (
              {targets.length})
            </Button>
          </div>
        </>
      ) : (
        <Button
          type="button"
          disabled={!targets.length}
          onClick={() => setInstruction('')}
        >
          {zh
            ? '预览勾选会话的跟进指令'
            : 'Preview follow-up for selected sessions'}{' '}
          ({targets.length})
        </Button>
      )}
    </>
  );
}
