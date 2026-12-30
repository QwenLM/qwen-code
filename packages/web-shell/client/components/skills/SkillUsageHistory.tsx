/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Message, ToolCallStatus } from '../../adapters/types';
import { useI18n } from '../../i18n';
import { isSkillToolName } from '../messages/toolFormatting';
import { Button } from '../ui/button';

interface SkillCall {
  id: string;
  name: string;
  status: ToolCallStatus | 'cancelled';
  kind?: 'loaded' | 'reused';
  duration?: number;
}

export function skillCalls(activity: readonly Message[]) {
  const calls = new Map<string, SkillCall | null>();
  let turn = 0;
  for (const message of activity) {
    if (message.role === 'user') turn++;
    if (message.role !== 'tool_group') continue;
    for (const tool of message.tools) {
      const id = `${turn}:${tool.callId}`;
      const name = tool.args?.['skill'];
      const kind = tool.skillActivation?.kind;
      if (
        !isSkillToolName(tool.toolName) ||
        tool.parentToolCallId ||
        !tool.callId.trim()
      )
        continue;
      const previous = calls.get(id);
      const status = tool.wasCancelled ? 'cancelled' : tool.status;
      if (
        previous === null ||
        tool.args?.['query'] !== undefined ||
        kind === 'query' ||
        kind === 'command'
      ) {
        calls.set(id, null);
        continue;
      }
      if (typeof name !== 'string' || !name.trim()) continue;
      if (previous && previous.name !== name) {
        calls.set(id, null);
        continue;
      }
      if (
        previous &&
        previous.status !== 'pending' &&
        previous.status !== 'in_progress'
      ) {
        if (
          status !== 'pending' &&
          status !== 'in_progress' &&
          previous.status !== status
        )
          calls.set(id, null);
        continue;
      }
      calls.set(id, {
        id,
        name,
        status,
        kind: status === 'completed' ? kind : undefined,
        duration: tool.skillDurationMs,
      });
    }
  }
  return [...calls.values()].filter((call) => call !== null).reverse();
}

export function SkillUsageHistory({
  calls,
  onClose,
}: {
  calls: SkillCall[];
  onClose: () => void;
}) {
  const { t } = useI18n();
  return (
    <section
      aria-label={t('skills.history')}
      className="flex min-w-0 flex-col gap-2 text-sm tabular-nums"
    >
      <h3 className="font-medium">{t('skills.history')}</h3>
      <p className="text-muted-foreground">{t('skills.history.scope')}</p>
      {calls.length ? (
        <>
          <p>
            {t('skills.history.counts', {
              total: calls.length,
              ok: calls.filter((c) => c.status === 'completed').length,
              failed: calls.filter((c) => c.status === 'failed').length,
            })}
          </p>
          <ol className="max-h-60 overflow-y-auto divide-y">
            {calls.map(({ id, status, kind, duration }, index) => (
              <li key={id} className="flex flex-wrap items-center gap-2 py-2">
                <span className="text-muted-foreground">
                  #{calls.length - index}
                </span>
                <span>
                  {status === 'completed'
                    ? kind
                      ? t(`tool.skill.${kind}`)
                      : t('hooks.status.success')
                    : status === 'failed'
                      ? t('tool.status.failed')
                      : status === 'cancelled'
                        ? t('hooks.status.cancelled')
                        : t('skills.history.unfinished')}
                </span>
                <span className="ms-auto text-muted-foreground">
                  {duration === undefined
                    ? t('skills.history.untimed')
                    : `${duration} ms`}
                </span>
              </li>
            ))}
          </ol>
          <Button className="self-start" variant="outline" onClick={onClose}>
            {t('plugins.backToChat')}
          </Button>
        </>
      ) : (
        <p>{t('skills.history.empty')}</p>
      )}
    </section>
  );
}
